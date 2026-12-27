import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { composeContext, houseModelLines, scanPublicEgress } from '../runtime/src/kernel/compose.ts'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, ensureIndexed, reindex } from '../runtime/src/kernel/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { loadAgentManifest, matchRecordPrivacyMarkers, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { MEMORY_JOURNAL_DIR, runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider.
stayOffline()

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
const NO_KEYS = { ANTHROPIC_API_KEY: undefined, GOOGLE_AI_API_KEY: undefined, OPENAI_API_KEY: undefined, SOL27_LOCAL_URL: undefined }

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

test('a thrown provider is not a silent turn: it still fails, writes no silence, and keeps the person\'s words', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'quiett')
  const { speakImpl, calls } = standIn(() => ({ throw: 'stand-in provider outage' }))
  await assert.rejects(turn(recordDir, 'studio', speakImpl), /stand-in provider outage/)
  await drainGitQueues(recordDir)
  assert.equal(calls.length, 1, 'no fallback is configured')
  assert.equal(transcriptRows(recordDir).some((r) => r.silent === true || 'silent' in r), false)
  assert.deepEqual(transcriptRows(recordDir).map((r) => [r.role, r.text, r.houseFault]), [
    ['user', USER_WORDS, undefined],
    ['house', null, 'provider_error'],
  ])

  // An answered turn is unchanged: words, no silent flag, no house fault.
  const answered = await turn(recordDir, 'studio', standIn().speakImpl)
  assert.equal(answered.silent, false)
  assert.equal(answered.persisted, true)
  const rows = transcriptRows(recordDir)
  assert.deepEqual(rows.map((r) => [r.role, r.text, 'silent' in r, 'houseFault' in r]), [
    ['user', USER_WORDS, false, false],
    ['house', null, false, true],
    ['user', USER_WORDS, false, false],
    ['assistant', REPLY_WORDS, false, false],
  ])
})

// ── Change 1b: a turn the house fails keeps the person's words ──────────────────────────────────

const OUTAGE_TEXT = 'Anthropic API error (503): upstream 10.20.30.40 said token=private-abc123 is invalid'
const OUTAGE_PROBES = ['10.20.30.40', 'private-abc123', 'upstream', 'invalid', 'Anthropic API error']

test('a house fault in a private room: the error still propagates; the person\'s line is kept, the house says it failed, committed, recallable; no agent row', async (t) => {
  withEnv(t, NO_KEYS)
  const being = freshBeing(t, 'faultp')
  const { recordDir } = being
  const { speakImpl, calls } = standIn(() => ({ throw: OUTAGE_TEXT }))
  await assert.rejects(turn(recordDir, 'studio', speakImpl, { modelId: 'claude-opus-5-5' }), (err) => err.message === OUTAGE_TEXT)
  assert.equal(calls.length, 1)
  await drainGitQueues(recordDir)

  const rows = transcriptRows(recordDir)
  assert.equal(rows.length, 2, 'the person\'s line and the house\'s; no line for the agent')
  const [row, fault] = rows
  assert.equal(row.role, 'user')
  assert.equal(row.text, USER_WORDS)
  assert.equal('houseFault' in row, false, 'the person\'s line is never written again to mark it')
  assert.equal(fault.role, 'house')
  assert.equal(fault.text, null, 'the house\'s line holds no words')
  assert.equal(fault.turnId, row.turnId)
  assert.equal(fault.houseFault, 'provider_unavailable', 'the class is the fixed word for a 5xx')
  assert.equal(fault.modelId, 'claude-opus-5-5', 'the model the turn asked')
  assert.equal(rows.some((r) => 'silent' in r), false, 'never a silence of the agent\'s choosing')
  assert.equal(rows.some((r) => r.role === 'assistant'), false)

  // Committed by the turn's own commit; a clone verifies there and holds the line.
  const sha = head(recordDir)
  assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), being.base, 'one commit for the turn')
  assert.deepEqual(filesIn(recordDir, sha), ['MANIFEST.json', `rooms/studio/transcripts/${today()}.jsonl`])
  assert.equal(git(recordDir, ['status', '--porcelain', '--', 'rooms']), '')
  const cloneDir = verifyCloneAt(t, being, sha)
  assert.deepEqual(transcriptRows(cloneDir), rows)

  // No error text anywhere in the record or its history.
  const everything = [recordText(recordDir), git(recordDir, ['log', '-p', '--format=%B', `${being.base}..HEAD`])].join('\n')
  for (const probe of OUTAGE_PROBES) assert.equal(everything.includes(probe), false, `"${probe}" leaked`)

  // The words are recallable, from the live index and after a rebuild.
  const agent = loadAgentManifest(recordDir)
  const ctx = { room: 'studio', scope: scopeForAgentRoom('studio', agent), modelId: 'x', trial: false, recordDir }
  for (const pass of ['incremental', 'rebuilt']) {
    if (pass === 'rebuilt') reindex(recordDir)
    const out = await runTool('recall', { query: 'heron culvert' }, ctx)
    const hits = out.data.hits.filter((h) => h.kind === 'live_turn')
    assert.equal(hits.length, 1, pass)
    assert.equal(hits[0].snippet, USER_WORDS, pass)
  }
})

test('a house fault in a public room or a trial: nothing is written', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'faultq')
  graduate(recordDir)
  const status = () => git(recordDir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter((l) => l && !l.slice(3).startsWith('.cache/'))
  const before = status()
  const headBefore = head(recordDir)
  const { speakImpl } = standIn(() => ({ throw: OUTAGE_TEXT }))
  await assert.rejects(turn(recordDir, 'stranger', speakImpl), (err) => err.message === OUTAGE_TEXT)
  await assert.rejects(turn(recordDir, 'studio', speakImpl, { trial: true }), (err) => err.message === OUTAGE_TEXT)
  await drainGitQueues(recordDir)
  assert.equal(head(recordDir), headBefore, 'no commit')
  assert.deepEqual(status(), before, 'no file written to the record')
  assert.equal(fs.existsSync(path.join(recordDir, 'rooms', 'stranger', 'transcripts')), false)
  assert.deepEqual(transcriptRows(recordDir), [])
})

test('a house fault with no words from the person writes nothing', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'faulte')
  const headBefore = head(recordDir)
  const { speakImpl } = standIn(() => ({ throw: OUTAGE_TEXT }))
  await assert.rejects(turn(recordDir, 'studio', speakImpl, { history: [{ role: 'user', text: '   ' }], userMessage: '' }))
  await drainGitQueues(recordDir)
  assert.deepEqual(transcriptRows(recordDir), [])
  assert.equal(head(recordDir), headBefore)
})

/** A stand-in that waits until the turn's signal is aborted, then rejects with the abort. */
function hangingStandIn() {
  const calls = []
  const speakImpl = (params) => {
    calls.push({ modelId: params.modelId })
    return new Promise((_, reject) => {
      const cut = () => reject(params.signal.reason)
      if (params.signal?.aborted) return cut()
      params.signal?.addEventListener('abort', cut, { once: true })
    })
  }
  return { speakImpl, calls }
}

test('a turn cut by a stop keeps the person\'s words with class "stopped"', async (t) => {
  withEnv(t, NO_KEYS)
  const { recordDir } = freshBeing(t, 'faults')
  const { speakImpl } = hangingStandIn()
  const controller = new AbortController()
  const running = turn(recordDir, 'studio', speakImpl, { signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(running, (err) => err.name === 'AbortError')
  await drainGitQueues(recordDir)
  assert.deepEqual(transcriptRows(recordDir).map((r) => [r.role, r.text, r.houseFault, 'silent' in r]), [
    ['user', USER_WORDS, undefined, false],
    ['house', null, 'stopped', false],
  ])
  assert.equal(git(recordDir, ['status', '--porcelain', '--', 'rooms']), '')
})

test('a turn cut by a stop does not fail over and counts nothing against the provider', async (t) => {
  withEnv(t, { ...NO_KEYS, GOOGLE_AI_API_KEY: 'test-placeholder-not-a-key' })
  const { recordDir } = freshBeing(t, 'faultf')
  const breaker = new ProviderCircuitBreaker(1) // one counted failure would open the provider
  for (const when of ['during', 'before']) {
    const { speakImpl, calls } = hangingStandIn()
    const controller = new AbortController()
    if (when === 'before') controller.abort()
    const running = turn(recordDir, 'studio', speakImpl, { modelId: 'claude-opus-5-5', signal: controller.signal, breaker })
    if (when === 'during') setTimeout(() => controller.abort(), 20)
    await assert.rejects(running, (err) => err.name === 'AbortError')
    assert.deepEqual(calls.map((c) => c.modelId), ['claude-opus-5-5'], `${when}: the fallback was never called`)
    assert.equal(breaker.isOpen('anthropic'), false, `${when}: no failure counted against the provider`)
  }
  await drainGitQueues(recordDir)
  assert.deepEqual(transcriptRows(recordDir).map((r) => r.houseFault), [undefined, 'stopped', undefined, 'stopped'])
})

// ── Change 2: the house tells the truth about who played the turn ───────────────────────────────

const PRIMARY = 'claude-opus-5-5'
const FALLBACK = 'gemini-4-neon' // the house's fallback for an anthropic primary (failover.ts)
// Provider error text with things that must never be copied anywhere.
const PROVIDER_ERROR_TEXT = 'Anthropic API error (503): upstream 10.20.30.40 said token=private-abc123 is invalid'
const LEAK_PROBES = ['10.20.30.40', 'private-abc123', 'upstream', 'invalid']
/** A key for the fallback provider so the house may fail over; never used for a real call. */
const FALLBACK_KEYS = { ...NO_KEYS, GOOGLE_AI_API_KEY: 'test-placeholder-not-a-key' }

/** The first call (the turn's own model) throws the provider error; the fallback answers with `reply`. */
function swappingStandIn(reply = REPLY_WORDS) {
  return standIn((n) => (n === 0 ? { throw: PROVIDER_ERROR_TEXT } : { reply }))
}

function captureStderr(t) {
  const lines = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk, ...rest) => {
    lines.push(String(chunk))
    return original(chunk, ...rest)
  }
  t.after(() => (process.stderr.write = original))
  return lines
}

function recordText(dir) {
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === '.cache') continue
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(fs.readFileSync(p, 'utf8'))
    }
  }
  walk(dir)
  return out.join('\n')
}

test('a swap in a private room: transcript row, receipt and response carry asked, spoke and reason; no error text; committed; clone verifies', async (t) => {
  withEnv(t, { ...FALLBACK_KEYS, SOL27_ROOM_KEY_STUDIO: STUDIO_KEY })
  const being = freshBeing(t, 'swapp')
  const { recordDir } = being
  const stderr = captureStderr(t)
  const { speakImpl, calls } = swappingStandIn()
  const server = createBrainServer({ recordDir, speakImpl })
  const url = await listen(server)
  // When the swap receipt's line is written, its file must already be in the pending-write journal
  // (so a process that dies right after the write still commits it at the next start).
  const receiptRel = `receipts/${new Date().toISOString().slice(0, 10)}.jsonl`
  const journalHolds = () => {
    const dir = path.join(recordDir, MEMORY_JOURNAL_DIR)
    return fs.existsSync(dir) && fs.readdirSync(dir).some((n) => fs.readFileSync(path.join(dir, n), 'utf8').includes(JSON.stringify(receiptRel)))
  }
  const swapWrites = []
  const originalAppend = fs.appendFileSync
  fs.appendFileSync = (file, data, ...rest) => {
    if (String(file).endsWith(receiptRel) && String(data).includes('"model_swap"')) swapWrites.push(journalHolds())
    return originalAppend(file, data, ...rest)
  }
  t.after(() => (fs.appendFileSync = originalAppend))

  const res = await postJson(`${url}/api/owner/chat`, { room: 'studio', message: USER_WORDS, modelId: PRIMARY }, {
    authorization: `Bearer ${STUDIO_KEY}`,
  })
  fs.appendFileSync = originalAppend
  assert.deepEqual(swapWrites, [true], 'the swap receipt is noted before its line is written')
  assert.equal(res.status, 200)
  assert.equal(res.json.reply, REPLY_WORDS)
  assert.equal(res.json.silent, false)
  assert.equal(res.json.persisted, true)
  assert.equal(res.json.modelId, FALLBACK)
  assert.deepEqual(res.json.swap, { asked: PRIMARY, spoke: FALLBACK, reason: 'provider_unavailable' })
  assert.deepEqual(calls.map((c) => c.modelId), [PRIMARY, FALLBACK])
  await drainGitQueues(recordDir)

  const rows = transcriptRows(recordDir)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].swap, undefined, 'the person\'s line carries no swap')
  assert.equal(rows[1].modelId, FALLBACK)
  assert.deepEqual(rows[1].swap, { asked: PRIMARY, spoke: FALLBACK, reason: 'provider_unavailable' })
  const receipts = fs.readFileSync(path.join(recordDir, 'receipts', `${today()}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const swapReceipt = receipts.find((r) => r.event === 'model_swap')
  assert.ok(swapReceipt, 'the swap is a receipt of the turn')
  assert.deepEqual([swapReceipt.room, swapReceipt.asked, swapReceipt.spoke, swapReceipt.reason], ['studio', PRIMARY, FALLBACK, 'provider_unavailable'])

  // One stderr line, with no error text.
  const swapLines = stderr.filter((l) => l.includes('model swap'))
  assert.equal(swapLines.length, 1)
  assert.equal(swapLines[0], `[sol27] model swap in room "studio": asked ${PRIMARY}, spoke ${FALLBACK} (provider_unavailable)\n`)

  // Committed with the turn; a clone verifies there; the provider's error text is nowhere.
  const sha = head(recordDir)
  assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), being.base)
  const files = filesIn(recordDir, sha)
  assert.ok(files.includes(`rooms/studio/transcripts/${today()}.jsonl`) && files.includes(`receipts/${today()}.jsonl`), files.join(', '))
  const cloneDir = verifyCloneAt(t, being, sha)
  assert.deepEqual(transcriptRows(cloneDir)[1].swap, rows[1].swap)
  const everything = [recordText(recordDir), JSON.stringify(res.json), git(recordDir, ['log', '-p', '--format=%B', `${being.base}..HEAD`]), swapLines.join('')].join('\n')
  for (const probe of LEAK_PROBES) assert.equal(everything.includes(probe), false, `"${probe}" leaked`)
})

test('a swap in a public room: nothing written to the record, the response carries the fact', async (t) => {
  withEnv(t, FALLBACK_KEYS)
  const { recordDir } = freshBeing(t, 'swapq')
  graduate(recordDir)
  const status = () => git(recordDir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter((l) => l && !l.slice(3).startsWith('.cache/'))
  const before = status()
  const headBefore = head(recordDir)
  const stderr = captureStderr(t)
  const { speakImpl, calls } = swappingStandIn()
  const server = createBrainServer({ recordDir, speakImpl })
  const url = await listen(server)

  const res = await postJson(`${url}/api/public/chat`, { message: USER_WORDS })
  assert.equal(res.status, 200)
  // The public room's own model was asked; the house's fallback for it spoke.
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].modelId, calls[1].modelId)
  assert.deepEqual(res.json.swap, { asked: calls[0].modelId, spoke: calls[1].modelId, reason: 'provider_unavailable' })
  assert.equal(res.json.modelId, calls[1].modelId)
  assert.equal(res.json.silent, false)
  for (const probe of LEAK_PROBES) assert.equal(JSON.stringify(res.json).includes(probe), false)
  await drainGitQueues(recordDir)
  assert.equal(head(recordDir), headBefore)
  assert.deepEqual(status(), before, 'nothing written to the record')
  assert.equal(stderr.filter((l) => l.includes('model swap in room "stranger"')).length, 1)
})

test('the public door does not name a model the record marks private; the private door still does', async (t) => {
  withEnv(t, { ...FALLBACK_KEYS, SOL27_ROOM_KEY_STUDIO: STUDIO_KEY })
  const { recordDir } = freshBeing(t, 'swapn')
  graduate(recordDir)
  const server = createBrainServer({
    recordDir,
    // The public room's model fails; the fallback answers and reports a marker-named model.
    speakImpl: standIn((n) => (n % 2 === 0 ? { throw: 'Anthropic API error (503)' } : { reply: REPLY_WORDS })).speakImpl,
  })
  const url = await listen(server)
  // Without a marker the public door names both models, as before.
  let res = await postJson(`${url}/api/public/chat`, { message: USER_WORDS })
  assert.equal(res.status, 200)
  const { asked, spoke } = res.json.swap
  assert.ok(asked && spoke)
  assert.equal(res.json.modelId, spoke)

  // The keeper marks the fallback's name private.
  fs.writeFileSync(path.join(recordDir, 'privacy', 'markers.json'), `${JSON.stringify({ markers: [spoke] })}\n`)
  res = await postJson(`${url}/api/public/chat`, { message: USER_WORDS })
  assert.equal(res.status, 200)
  assert.equal(res.json.modelId, null)
  assert.deepEqual(res.json.swap, { reason: 'provider_unavailable' })
  assert.equal(JSON.stringify(res.json).includes(spoke), false)

  // The private door is unchanged: it names both.
  res = await postJson(
    `${url}/api/owner/chat`,
    { room: 'studio', message: USER_WORDS, modelId: asked },
    { authorization: `Bearer ${STUDIO_KEY}` }
  )
  assert.equal(res.status, 200)
  assert.equal(res.json.modelId, spoke)
  assert.deepEqual(res.json.swap, { asked, spoke, reason: 'provider_unavailable' })
  await drainGitQueues(recordDir)
})

test('the context names the model playing the turn; the fallback is told it took over and from which model', async (t) => {
  withEnv(t, FALLBACK_KEYS)
  const { recordDir } = freshBeing(t, 'swapc')

  // What the stand-in receives: the primary is asked plainly, the fallback gets the takeover.
  const { speakImpl, calls } = swappingStandIn()
  await turn(recordDir, 'studio', speakImpl, { modelId: PRIMARY })
  assert.equal(calls[0].takeover, null)
  assert.deepEqual(calls[1].takeover, { from: PRIMARY, reason: 'provider_unavailable' })
  // The context `speak` builds from exactly those parameters.
  const primaryCtx = composeContext({ room: 'studio', modelId: calls[0].modelId, takeover: calls[0].takeover ?? undefined, recordDir })
  const fallbackCtx = composeContext({ room: 'studio', modelId: calls[1].modelId, takeover: calls[1].takeover, recordDir })
  assert.match(primaryCtx.systemPrompt, /House: this turn is played by model claude-opus-5-5\./)
  assert.doesNotMatch(primaryCtx.systemPrompt, /took over/)
  assert.match(fallbackCtx.systemPrompt, /House: this turn is played by model gemini-4-neon\./)
  assert.match(fallbackCtx.systemPrompt, /House: model gemini-4-neon took over this turn from model claude-opus-5-5 \(provider_unavailable\)\./)
  assert.deepEqual(fallbackCtx.manifestMeta.volatileBlockIds, ['clock', 'model'])

  // End to end through the real `speak`, with a stand-in fetch (no network): the system prompts the
  // providers would have received.
  withEnv(t, { ANTHROPIC_API_KEY: 'test-placeholder-not-a-key' })
  const sent = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    if (String(url).includes('anthropic')) {
      sent.push({ provider: 'anthropic', system: body.system })
      return new Response(PROVIDER_ERROR_TEXT, { status: 503 })
    }
    sent.push({ provider: 'google', system: body.systemInstruction.parts[0].text })
    return Response.json({ candidates: [{ content: { parts: [{ text: REPLY_WORDS }] } }] })
  }
  const res = await turn(recordDir, 'studio', speak, { modelId: PRIMARY, fetchImpl })
  assert.equal(res.reply, REPLY_WORDS)
  assert.deepEqual(res.swap, { asked: PRIMARY, spoke: FALLBACK, reason: 'provider_unavailable' })
  assert.deepEqual(sent.map((s) => s.provider), ['anthropic', 'google'])
  assert.match(sent[0].system, /House: this turn is played by model claude-opus-5-5\./)
  assert.doesNotMatch(sent[0].system, /took over/)
  assert.match(sent[1].system, /House: this turn is played by model gemini-4-neon\./)
  assert.match(sent[1].system, /House: model gemini-4-neon took over this turn from model claude-opus-5-5 \(provider_unavailable\)\./)
  for (const probe of LEAK_PROBES) assert.equal(sent[1].system.includes(probe), false, 'no error text in the fallback\'s context')
  await drainGitQueues(recordDir)
})

test('the house lines trip neither the egress scan nor the restore drill\'s marker scan, even when a model name is a marker', async (t) => {
  const { recordDir } = freshBeing(t, 'swapm')
  for (const line of houseModelLines(FALLBACK, { from: PRIMARY, reason: 'provider_error' }, true, recordDir)) {
    assert.equal(scanPublicEgress(line, recordDir).clean, true, line)
  }
  // A keeper marks a (local) model name private: a public room does not name it; a private room does.
  fs.writeFileSync(path.join(recordDir, 'privacy', 'markers.json'), `${JSON.stringify({ markers: ['local-quiet-model'] })}\n`)
  const pub = composeContext({ room: 'stranger', modelId: 'local-quiet-model', takeover: { from: PRIMARY, reason: 'provider_error' }, recordDir })
  assert.deepEqual(matchRecordPrivacyMarkers(pub.systemPrompt, recordDir, { includeGeneric: false }), [])
  assert.match(pub.systemPrompt, /House: this turn is played by a model this room does not name\./)
  assert.match(pub.systemPrompt, /House: the model playing this turn took over from another model \(provider_error\)\./)
  const priv = composeContext({ room: 'studio', modelId: 'local-quiet-model', recordDir })
  assert.match(priv.systemPrompt, /House: this turn is played by model local-quiet-model\./)
})

test('recall in a private room shows which model spoke a past turn, and when the house swapped', async (t) => {
  withEnv(t, FALLBACK_KEYS)
  const { recordDir } = freshBeing(t, 'swapr')
  await turn(recordDir, 'studio', swappingStandIn('Lichen grows a millimetre a year on the north wall.').speakImpl, { modelId: PRIMARY })
  await turn(recordDir, 'studio', standIn(() => ({ reply: 'Moths gather at the porch lamp after rain.' })).speakImpl, { modelId: PRIMARY })
  await drainGitQueues(recordDir)
  const agent = loadAgentManifest(recordDir)
  const ctx = { room: 'studio', scope: scopeForAgentRoom('studio', agent), modelId: PRIMARY, trial: false, recordDir }
  const recallOne = async (query) => {
    const out = await runTool('recall', { query }, ctx)
    assert.equal(out.ok, true)
    const hits = out.data.hits.filter((h) => h.kind === 'live_turn' && h.subtitle)
    assert.equal(hits.length, 1, JSON.stringify(out.data.hits))
    return hits[0]
  }
  for (const pass of ['incremental', 'rebuilt']) {
    if (pass === 'rebuilt') reindex(recordDir)
    const swapped = await recallOne('lichen millimetre')
    assert.equal(swapped.subtitle, `model ${FALLBACK}, took over from ${PRIMARY} (provider_unavailable)`, pass)
    const plain = await recallOne('moths porch lamp')
    assert.equal(plain.subtitle, `model ${PRIMARY}`, pass)
  }
  // The person's lines name no model.
  const people = liveTurnRows(recordDir).filter((r) => r.body === USER_WORDS)
  assert.equal(people.length, 2)
  assert.equal(people.every((r) => r.subtitle === null), true)
})

test('a privacy or egress refusal still does not fail over; in a private room the person\'s words are kept as turn_error', async (t) => {
  withEnv(t, FALLBACK_KEYS)
  const { recordDir } = freshBeing(t, 'swapx')
  const messages = ['Public egress blocked by record privacy markers: marker_1', 'privacy fence refused this room']
  for (const message of messages) {
    const { speakImpl, calls } = standIn(() => ({ throw: message }))
    await assert.rejects(turn(recordDir, 'studio', speakImpl, { modelId: PRIMARY }), (err) => err.message === message)
    assert.deepEqual(calls.map((c) => c.modelId), [PRIMARY], 'no fallback call')
  }
  await drainGitQueues(recordDir)
  const rows = transcriptRows(recordDir)
  assert.deepEqual(rows.map((r) => [r.role, r.text, r.houseFault]), [
    ['user', USER_WORDS, undefined],
    ['house', null, 'turn_error'],
    ['user', USER_WORDS, undefined],
    ['house', null, 'turn_error'],
  ])
  for (const probe of ['marker_1', 'fence', 'egress']) assert.equal(JSON.stringify(rows).includes(probe), false)
})

// ── Provider error bodies never reach a message, a log or the record ────────────────────────────

const PLANTED_SECRET = 'sk-planted-7f3a9c2e1b-do-not-copy'
const PROVIDER_ERROR_BODY = `{"error":{"message":"bad key ${PLANTED_SECRET} from 10.9.8.7"}}`

function allRecordHistory(recordDir) {
  return git(recordDir, ['log', '--all', '-p', '--format=%H%n%B'])
}

test('a provider error body is in no thrown message and nothing in the record, for every provider', async (t) => {
  const { recordDir } = freshBeing(t, 'errbody')
  const fetchImpl = async () => new Response(PROVIDER_ERROR_BODY, { status: 500 })
  const cases = [
    { modelId: 'claude-opus-5-5', env: { ANTHROPIC_API_KEY: 'test-placeholder-not-a-key' }, label: 'Anthropic' },
    { modelId: 'gemini-4-neon', env: { GOOGLE_AI_API_KEY: 'test-placeholder-not-a-key' }, label: 'Gemini' },
    { modelId: 'gpt-6.3-astra', env: { OPENAI_API_KEY: 'test-placeholder-not-a-key' }, label: 'OpenAI' },
    { modelId: 'local-stand-in', env: { SOL27_LOCAL_URL: 'http://127.0.0.1:9' }, label: 'OpenAI-compat' },
  ]
  for (const c of cases) {
    withEnv(t, { ...NO_KEYS, ...c.env })
    const stderr = captureStderr(t)
    await assert.rejects(turn(recordDir, 'studio', speak, { modelId: c.modelId, fetchImpl }), (err) => {
      assert.equal(err.message, `${c.label} API error (500)`)
      assert.equal(String(err.stack).includes(PLANTED_SECRET), false)
      return true
    })
    assert.equal(stderr.join('').includes(PLANTED_SECRET), false)
    withEnv(t, NO_KEYS)
  }
  await drainGitQueues(recordDir)
  assert.equal(recordText(recordDir).includes(PLANTED_SECRET), false)
  assert.equal(allRecordHistory(recordDir).includes(PLANTED_SECRET), false)
})

test('a 200 answer that is not JSON is an error naming the provider and status, never quoting the body', async (t) => {
  const { recordDir } = freshBeing(t, 'badanswer')
  const fetchImpl = async () => new Response(`not json: ${PROVIDER_ERROR_BODY}`, { status: 200, headers: { 'content-type': 'application/json' } })
  const cases = [
    { modelId: 'claude-opus-5-5', env: { ANTHROPIC_API_KEY: 'test-placeholder-not-a-key' }, label: 'Anthropic' },
    { modelId: 'gemini-4-neon', env: { GOOGLE_AI_API_KEY: 'test-placeholder-not-a-key' }, label: 'Gemini' },
    { modelId: 'gpt-6.3-astra', env: { OPENAI_API_KEY: 'test-placeholder-not-a-key' }, label: 'OpenAI' },
    { modelId: 'local-stand-in', env: { SOL27_LOCAL_URL: 'http://127.0.0.1:9' }, label: 'OpenAI-compat' },
  ]
  for (const c of cases) {
    withEnv(t, { ...NO_KEYS, ...c.env })
    const stderr = captureStderr(t)
    await assert.rejects(turn(recordDir, 'studio', speak, { modelId: c.modelId, fetchImpl }), (err) => {
      assert.equal(err.message, `${c.label} API error (200): unreadable answer`)
      assert.equal(String(err.stack).includes(PLANTED_SECRET), false)
      return true
    })
    assert.equal(stderr.join('').includes(PLANTED_SECRET), false)
    withEnv(t, NO_KEYS)
  }
  await drainGitQueues(recordDir)
  assert.equal(recordText(recordDir).includes(PLANTED_SECRET), false)
})

test('the brain logs a provider failure by name and status only: the error body is not on its stderr', async (t) => {
  const { recordDir } = freshBeing(t, 'errlog')
  // A loopback stand-in for a local model server that refuses with a body holding a secret.
  const model = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(PROVIDER_ERROR_BODY)
    })
  })
  const modelUrl = await listen(model)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-honest-turns-brain-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'src', 'brain-service.ts')
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: offlineEnv(
      {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: cwd,
        SOL27_LOCAL_URL: modelUrl,
        SOL27_RECORD_DIR: recordDir,
        SOL27_BRAIN_HOST: '127.0.0.1',
        SOL27_BRAIN_PORT: '0',
        SOL27_ROOM_KEY_STUDIO: STUDIO_KEY,
      },
      {}
    ),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
  child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
  const startedAt = Date.now()
  while (!/listening on http:\/\/127\.0\.0\.1:(\d+)/.test(stdout)) {
    if (Date.now() - startedAt > 10_000 || child.exitCode !== null) throw new Error(`brain did not start: ${stderr}`)
    await new Promise((r) => setTimeout(r, 25))
  }
  const port = Number(stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)[1])
  const res = await postJson(
    `http://127.0.0.1:${port}/api/owner/chat`,
    { room: 'studio', message: USER_WORDS, modelId: 'local-stand-in' },
    { authorization: `Bearer ${STUDIO_KEY}` }
  )
  assert.equal(res.status, 500)
  assert.equal(JSON.stringify(res.json).includes(PLANTED_SECRET), false)
  child.kill('SIGTERM')
  assert.equal(await exited, 0, stderr)
  assert.match(stderr, /request error: Error: OpenAI-compat API error \(500\)/)
  assert.equal(stderr.includes(PLANTED_SECRET), false, stderr)
  assert.equal(stdout.includes(PLANTED_SECRET), false)
  assert.equal(recordText(recordDir).includes(PLANTED_SECRET), false)
  assert.equal(allRecordHistory(recordDir).includes(PLANTED_SECRET), false)
})
