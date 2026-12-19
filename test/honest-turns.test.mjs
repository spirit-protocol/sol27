import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, ensureIndexed, reindex } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'

// The person's words and the agent's words in these tests.
const USER_WORDS = 'Tell me about the heron that waits by the culvert every evening.'
const REPLY_WORDS = 'The heron keeps the same stone; patience is its whole method.'
const STUDIO_KEY = 'honest-turns-test-studio-key'

const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const head = (dir) => git(dir, ['rev-parse', 'HEAD']).trim()
const filesIn = (dir, sha) => git(dir, ['show', '--name-only', '--format=', sha]).split('\n').filter(Boolean).sort()
const today = () => new Date().toISOString().slice(0, 10)
const checkSummary = (result) => result.checks.map((c) => `${c.name}:${c.ok}`)

function transcriptRows(recordDir, room = 'studio') {
  const file = path.join(recordDir, 'rooms', room, 'transcripts', `${today()}.jsonl`)
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

/** Set environment variables for one test and put them back afterwards. */
function withEnv(t, vars) {
  const prev = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

/** No provider keys: a failed primary has no fallback to call. */
const NO_KEYS = { ANTHROPIC_API_KEY: undefined, GOOGLE_AI_API_KEY: undefined, SOL27_LOCAL_URL: undefined }

function freshBeing(t, id) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-honest-turns-'))
  const res = birthBeing({
    agentId: id,
    displayName: 'Honest Turns Test Being',
    outDir: out,
    coCreatorName: 'Jordan Rivera',
    coCreatorConsent: '2026-12-11: Consenting to an honest turns test being.',
    collaborators: [{ id: 'jordan', displayName: 'Jordan Rivera', role: 'steward' }],
  })
  assert.equal(res.ok, true)
  const recordDir = path.join(out, `${id}-record`)
  const sealedDir = path.join(out, `${id}-sealed`)
  const keysDir = path.join(out, `${id}-keys`)
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  const baseline = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.equal(baseline.ok, true, JSON.stringify(baseline.checks))
  return { out, recordDir, sealedDir, keysDir, baseline, base: head(recordDir) }
}

/** Open a being's public doors (it is born sheltered). Its record is no longer clean afterwards. */
function graduate(recordDir) {
  const p = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(p, 'utf8'))
  agent.publicDoorsEnabled = true
  agent.operatingState = 'active'
  agent.lifecycle = { ...agent.lifecycle, stage: 'active', publicDoorsEnabled: true }
  fs.writeFileSync(p, `${JSON.stringify(agent, null, 2)}\n`, 'utf8')
}

/**
 * Stand-in model (no network). Each call is described by `script(n, params)`, returning
 * `{ reply }`, `{ throw: message }`, or nothing for an empty reply. Every call is logged.
 */
function standIn(script = () => ({ reply: REPLY_WORDS })) {
  const calls = []
  const speakImpl = async (params) => {
    const n = calls.length
    calls.push({ room: params.room, modelId: params.modelId, takeover: params.takeover ?? null, history: params.history })
    const step = script(n, params) ?? {}
    if (step.throw) throw new Error(step.throw)
    return {
      reply: step.reply ?? '',
      modelId: params.modelId ?? 'stand-in-model',
      provider: 'openai-compat',
      room: params.room,
      trial: Boolean(params.trial),
      composed: null,
      tools: [],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 },
      durationMs: 1,
    }
  }
  return { speakImpl, calls }
}

function turn(recordDir, room, speakImpl, extra = {}) {
  return runTurn(
    {
      room,
      history: [{ role: 'user', text: USER_WORDS }],
      userMessage: USER_WORDS,
      recordDir,
      breaker: new ProviderCircuitBreaker(),
      ...extra,
    },
    speakImpl
  )
}

/** Clone the record, check out `sha`, and verify it at the baseline's level. Returns the clone dir. */
function verifyCloneAt(t, being, sha) {
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-honest-clone-'))
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }))
  execFileSync('git', ['clone', '--quiet', being.recordDir, cloneDir], { stdio: 'pipe' })
  git(cloneDir, ['checkout', '--quiet', sha])
  const res = verifySpiritRecord({ recordDir: cloneDir, sealedDir: being.sealedDir, keysDir: being.keysDir })
  assert.deepEqual(checkSummary(res), checkSummary(being.baseline), JSON.stringify(res.checks))
  assert.equal(res.ok, true, `commit ${sha} must verify`)
  return cloneDir
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t_servers.add(server)
  return `http://127.0.0.1:${server.address().port}`
}
const t_servers = new Set()
test.after(async () => {
  for (const s of t_servers) await new Promise((resolve) => s.close(() => resolve()))
})

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

function liveTurnRows(recordDir) {
  return ensureIndexed(recordDir)
    .prepare("SELECT body, subtitle, title FROM items WHERE kind = 'live_turn'")
    .all()
}

// ── Change 1: a silent turn is recorded ─────────────────────────────────────────────────────────

test('private silent turn: the words are kept, a silence row follows, the door says silent, committed, a clone verifies', async (t) => {
  withEnv(t, { ...NO_KEYS, SOL27_ROOM_KEY_STUDIO: STUDIO_KEY })
  const being = freshBeing(t, 'quietp')
  const { recordDir } = being
  const { speakImpl, calls } = standIn(() => ({ reply: '' }))
  const server = createBrainServer({ recordDir, speakImpl })
  const url = await listen(server)

  const res = await postJson(`${url}/api/owner/chat`, { room: 'studio', message: USER_WORDS, modelId: 'claude-opus-5-5' }, {
    authorization: `Bearer ${STUDIO_KEY}`,
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)
  assert.equal(res.json.silent, true)
  assert.equal(res.json.persisted, true)
  assert.equal(res.json.reply, '')
  assert.equal(calls.length, 1)
  await drainGitQueues(recordDir)

  const rows = transcriptRows(recordDir)
  assert.equal(rows.length, 2)
  const [user, silence] = rows
  assert.equal(user.role, 'user')
  assert.equal(user.text, USER_WORDS, 'the person\'s words are kept exactly')
  assert.equal(silence.role, 'assistant')
  assert.equal(silence.silent, true, 'the row says plainly that nothing was sent')
  assert.equal(silence.text, null, 'a silence is not an empty string and holds no invented text')
  assert.equal(silence.modelId, 'claude-opus-5-5', 'the silence names the model that played the turn')
  assert.equal(silence.speaker, 'quietp')
  // An answered turn's row has no `silent` field at all.
  assert.equal('silent' in user, false)

  // Committed with the turn, like any other turn; a clone verifies at that commit and holds both rows.
  const sha = head(recordDir)
  assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), being.base, 'one commit for the turn')
  assert.ok(filesIn(recordDir, sha).includes(`rooms/studio/transcripts/${today()}.jsonl`))
  const cloneDir = verifyCloneAt(t, being, sha)
  const cloned = transcriptRows(cloneDir)
  assert.deepEqual(cloned.map((r) => [r.role, r.silent ?? false, r.text]), [
    ['user', false, USER_WORDS],
    ['assistant', true, null],
  ])
})

test('a silence row is never indexed or recalled as if it were words', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'quietr')
  const { speakImpl } = standIn(() => ({ reply: '' }))
  await turn(recordDir, 'studio', speakImpl)
  await drainGitQueues(recordDir)

  const check = () => {
    const rows = liveTurnRows(recordDir)
    assert.equal(rows.length, 1, `only the person's words are indexed: ${JSON.stringify(rows)}`)
    assert.equal(rows[0].body, USER_WORDS)
    assert.equal(rows.some((r) => !String(r.body ?? '').trim()), false, 'no empty live turn in the index')
    const agent = loadAgentManifest(recordDir)
    const ctx = { room: 'studio', scope: scopeForAgentRoom('studio', agent), modelId: 'x', trial: false, recordDir }
    return runTool('recall', { query: 'heron culvert' }, ctx)
  }
  // Incremental index, then a full rebuild from the transcripts.
  let out = await check()
  assert.equal(out.data.hits.filter((h) => h.kind === 'live_turn').length, 1)
  reindex(recordDir)
  out = await check()
  const turns = out.data.hits.filter((h) => h.kind === 'live_turn')
  assert.equal(turns.length, 1)
  assert.equal(turns[0].snippet, USER_WORDS)
})

test('public silent turn: nothing is written to the record, the door still says silent', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'quietq')
  graduate(recordDir)
  const before = git(recordDir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter((l) => l && !l.slice(3).startsWith('.cache/'))
  const headBefore = head(recordDir)
  const { speakImpl } = standIn(() => ({ reply: '' }))
  const server = createBrainServer({ recordDir, speakImpl })
  const url = await listen(server)

  const res = await postJson(`${url}/api/public/chat`, { message: USER_WORDS })
  assert.equal(res.status, 200)
  assert.equal(res.json.silent, true)
  assert.equal(res.json.reply, '')

  const direct = await turn(recordDir, 'stranger', speakImpl)
  assert.equal(direct.silent, true)
  assert.equal(direct.persisted, false)
  await drainGitQueues(recordDir)

  assert.equal(head(recordDir), headBefore, 'no commit')
  const after = git(recordDir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter((l) => l && !l.slice(3).startsWith('.cache/'))
  assert.deepEqual(after, before, 'no file written to the record')
  assert.equal(fs.existsSync(path.join(recordDir, 'rooms', 'stranger', 'transcripts')), false)
})

test('a thrown provider is not a silent turn: it still fails and writes no silence', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'quiett')
  const { speakImpl, calls } = standIn(() => ({ throw: 'stand-in provider outage' }))
  await assert.rejects(turn(recordDir, 'studio', speakImpl), /stand-in provider outage/)
  await drainGitQueues(recordDir)
  assert.equal(calls.length, 1, 'no fallback is configured')
  assert.equal(transcriptRows(recordDir).some((r) => r.silent === true), false)
  assert.deepEqual(transcriptRows(recordDir), [], 'nothing of the failed turn is in the transcript (unchanged behaviour)')

  // An answered turn is unchanged: words, no silent flag.
  const answered = await turn(recordDir, 'studio', standIn().speakImpl)
  assert.equal(answered.silent, false)
  assert.equal(answered.persisted, true)
  const rows = transcriptRows(recordDir)
  assert.deepEqual(rows.map((r) => [r.role, r.text, 'silent' in r]), [
    ['user', USER_WORDS, false],
    ['assistant', REPLY_WORDS, false],
  ])
})
