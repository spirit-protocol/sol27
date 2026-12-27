import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runPracticeRhythmCli } from '../runtime/scripts/practice-rhythm.ts'
import { attachBrainWork, createBrainServer, stopBrainServer } from '../runtime/src/brain-service.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import {
  createPracticeRhythm,
  DAYS_FILE,
  defaultInvitation,
  LOCK_FILE,
  localMoment,
  RHYTHM_FILE,
} from '../runtime/src/kernel/practice-rhythm.ts'
import { buildRecordManifest, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { memoryCommitTestHooks, runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'
import { born, homeDirs } from './helpers/being.mjs'

// No test in this file may reach a real model provider.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RHYTHM_MODULE = pathToFileURL(path.join(REPO_ROOT, 'runtime/src/kernel/practice-rhythm.ts')).href
const CLI = path.join(REPO_ROOT, 'runtime/scripts/practice-rhythm.ts')

// The agent's own words in these tests. None may appear in a commit message or in the ledger.
const DECLINE_WORDS = 'Not today; the quiet weather of this morning asks nothing of me.'
const MADE_REPLY = 'Something small arrived and I kept it as a writing.'
const WORK_TEXT = 'Seven drafts of lichen against an unlit window.'
const AGENT_WORDS = `${DECLINE_WORDS} ${MADE_REPLY} ${WORK_TEXT}`.toLowerCase().match(/[a-z]{5,}/g)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const head = (dir) => git(dir, ['rev-parse', 'HEAD']).trim()
const filesIn = (dir, sha) => git(dir, ['show', '--name-only', '--format=', sha]).split('\n').filter(Boolean).sort()
const readLedger = (dir) =>
  fs.existsSync(path.join(dir, DAYS_FILE))
    ? fs.readFileSync(path.join(dir, DAYS_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []

// ── One born being, copied for each test ───────────────────────────────────────────────────────
let template = null
function templateBeing() {
  if (template) return template
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-rhythm-template-'))
  born(out, 'rhythm', 'Rhythm Test Being')
  closeSharedDb(path.join(out, 'rhythm', 'record'))
  template = out
  return out
}
test.after(() => {
  if (template) fs.rmSync(template, { recursive: true, force: true })
})

/** A record whose keeper has taken make_work out of the studio. */
function withoutMakeWork(recordDir) {
  const file = path.join(recordDir, 'practice.json')
  const practice = JSON.parse(fs.readFileSync(file, 'utf8'))
  practice.roomCapabilities.studio = practice.roomCapabilities.studio.filter((c) => c !== 'make_work')
  fs.writeFileSync(file, `${JSON.stringify(practice, null, 2)}\n`)
  buildRecordManifest({ recordDir })
  git(recordDir, ['commit', '-qam', 'test setup: no make_work'])
}

function freshBeing(t) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-rhythm-'))
  fs.cpSync(templateBeing(), out, { recursive: true })
  const { recordDir, sealedDir, keysDir } = homeDirs(path.join(out, 'rhythm'))
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  const baseline = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.equal(baseline.ok, true, JSON.stringify(baseline.checks))
  return { recordDir, sealedDir, keysDir, baseline, base: head(recordDir) }
}

/** Run the command in-process; returns { code, out, err }. */
async function cli(args, opts = {}) {
  const out = []
  const err = []
  const code = await runPracticeRhythmCli(args, { out: (s) => out.push(s), err: (s) => err.push(s) }, opts)
  return { code, out: out.join('\n'), err: err.join('\n') }
}

async function turnOn(recordDir, { at = '09:00', timezone = 'Europe/Paris', by = 'Jordan Rivera', extra = [] } = {}) {
  const res = await cli(['on', `--record=${recordDir}`, `--at=${at}`, `--timezone=${timezone}`, `--by=${by}`, ...extra])
  assert.equal(res.code, 0, res.err)
  return res
}

function toolCtx(params) {
  const agent = loadAgentManifest(params.recordDir)
  return { room: params.room, scope: scopeForAgentRoom(params.room, agent), modelId: 'stand-in', trial: false, recordDir: params.recordDir }
}

/**
 * Stand-in model (no network). `mode` is a fixed string or a function of the call number:
 * `make` (calls make_work, then replies), `decline` (replies, makes nothing), `blank` (empty reply),
 * `claim` (says it made something but calls no tool), `throw` (provider error),
 * `make-then-throw` / `make-then-hang` (make_work succeeds, then the provider fails or hangs),
 * `hang` (waits until aborted), or `{ delayMs, then }`.
 */
function standIn(mode) {
  const calls = []
  const speakImpl = async (params) => {
    const n = calls.length
    calls.push({ room: params.room, invitation: params.history.at(-1)?.text })
    let m = typeof mode === 'function' ? mode(n) : mode
    if (m && typeof m === 'object') {
      await sleep(m.delayMs)
      m = m.then
    }
    const tools = []
    let reply = ''
    if (m === 'make-then-throw' || m === 'make-then-hang') {
      const out = await runTool('make_work', { title: 'Study', kind: 'writing', text: WORK_TEXT }, toolCtx(params))
      assert.equal(out.ok, true, out.summary)
      calls.at(-1).workId = out.data.workId
      m = m === 'make-then-throw' ? 'throw' : 'hang'
    }
    if (m === 'throw') throw new Error('stand-in provider outage')
    if (m === 'hang') {
      await new Promise((_, reject) => {
        if (params.signal?.aborted) return reject(new Error('aborted'))
        params.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    if (m === 'make') {
      // The work id carries a slug of the title by design (works/works.jsonl), so the title is kept out of AGENT_WORDS.
      const out = await runTool('make_work', { title: 'Study', kind: 'writing', text: WORK_TEXT }, toolCtx(params))
      tools.push({ name: 'make_work', input: {}, ok: out.ok, summary: out.summary, data: out.data })
      reply = MADE_REPLY
    }
    if (m === 'decline') reply = DECLINE_WORDS
    if (m === 'claim') reply = 'I made a work today and committed it.'
    return {
      reply,
      modelId: 'stand-in-model',
      provider: 'openai-compat',
      room: params.room,
      trial: false,
      composed: null,
      tools,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 },
      durationMs: 1,
    }
  }
  return { speakImpl, calls }
}

/** A controllable clock plus a scheduler on it. */
function scheduler(recordDir, speakImpl, opts = {}) {
  const clock = { ms: Date.parse(opts.start ?? '2026-12-14T06:00:00Z') }
  const warnings = []
  const rhythm = createPracticeRhythm({
    recordDir,
    speakImpl,
    clock: () => new Date(clock.ms),
    log: (line, kind) => {
      if (kind === 'warn') warnings.push(line)
    },
    ...opts.rhythm,
  })
  const at = async (iso) => {
    clock.ms = Date.parse(iso)
    const res = await rhythm.tick()
    await drainGitQueues(recordDir)
    return res
  }
  return { rhythm, clock, at, warnings }
}

/** Clone once; every commit after `baseSha` must verify like the baseline and hold no agent words. */
function verifyEveryCommitSince(t, { recordDir, sealedDir, keysDir, baseline }, baseSha) {
  const shas = git(recordDir, ['rev-list', '--reverse', `${baseSha}..HEAD`]).split('\n').filter(Boolean)
  assert.ok(shas.length > 0, 'expected new commits')
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-rhythm-clone-'))
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }))
  execFileSync('git', ['clone', '--quiet', recordDir, cloneDir], { stdio: 'pipe' })
  const summary = (r) => r.checks.map((c) => `${c.name}:${c.ok}`)
  for (const sha of shas) {
    git(cloneDir, ['checkout', '--quiet', sha])
    const res = verifySpiritRecord({ recordDir: cloneDir, sealedDir, keysDir })
    assert.deepEqual(summary(res), summary(baseline), `commit ${sha}: ${JSON.stringify(res.checks)}`)
    assert.equal(res.ok, true, `commit ${sha} must verify`)
    const message = git(recordDir, ['log', '-1', '--format=%B', sha]).toLowerCase()
    for (const word of AGENT_WORDS) assert.equal(message.includes(word), false, `commit ${sha} message holds "${word}"`)
  }
  return shas
}

function assertLedgerHoldsNoAgentWords(recordDir) {
  const text = fs.readFileSync(path.join(recordDir, DAYS_FILE), 'utf8').toLowerCase()
  for (const word of AGENT_WORDS) assert.equal(text.includes(word), false, `ledger holds "${word}"`)
}

// ── Tests ──────────────────────────────────────────────────────────────────────────────────────

test('a newborn: ticks across several days write nothing at all (no ledger, no lock, no commit)', async (t) => {
  const { recordDir, base } = freshBeing(t)
  const { speakImpl, calls } = standIn('decline')
  const { at, warnings } = scheduler(recordDir, speakImpl)
  const cacheBefore = fs.readdirSync(path.join(recordDir, '.cache')).sort()
  const startMs = Date.parse('2026-12-14T00:00:00Z')
  for (let m = 0; m < 4 * 24 * 60; m += 17) {
    const res = await at(new Date(startMs + m * 60_000).toISOString())
    assert.deepEqual(res, { action: 'none', reason: 'absent' })
  }
  assert.equal(calls.length, 0)
  assert.equal(warnings.length, 0)
  assert.equal(fs.existsSync(path.join(recordDir, RHYTHM_FILE)), false)
  assert.equal(fs.existsSync(path.join(recordDir, DAYS_FILE)), false)
  assert.equal(fs.existsSync(path.join(recordDir, LOCK_FILE)), false)
  assert.deepEqual(fs.readdirSync(path.join(recordDir, '.cache')).sort(), cacheBefore, 'nothing new in the cache either')
  assert.equal(head(recordDir), base)
  assert.equal(git(recordDir, ['status', '--porcelain', '--untracked-files=all']), '')
})

test('rhythm on at 09:00: 08:59 nothing, 09:00 runs once, later ticks that day nothing, next day runs again', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir) // 09:00 Europe/Paris = 08:00Z in December
  const { speakImpl, calls } = standIn('decline')
  const { at } = scheduler(recordDir, speakImpl)

  assert.equal((await at('2026-12-14T07:59:00Z')).reason, 'before-time')
  const first = await at('2026-12-14T08:00:00Z')
  assert.equal(first.action, 'ran')
  assert.equal(first.entry.date, '2026-12-14')
  assert.equal(first.entry.outcome, 'declined')
  for (const iso of ['2026-12-14T08:01:00Z', '2026-12-14T12:00:00Z', '2026-12-14T22:59:00Z']) {
    assert.deepEqual(await at(iso), { action: 'none', reason: 'has-outcome' })
  }
  // 23:00Z is already the 15th in Paris, but before 09:00 there.
  assert.equal((await at('2026-12-14T23:00:00Z')).reason, 'before-time')
  const second = await at('2026-12-15T08:00:00Z')
  assert.equal(second.action, 'ran')
  assert.equal(second.entry.date, '2026-12-15')
  assert.equal(calls.length, 2)
  assert.deepEqual(readLedger(recordDir).map((e) => [e.date, e.outcome, e.attempt]), [
    ['2026-12-14', 'declined', 1],
    ['2026-12-15', 'declined', 1],
  ])
  assert.equal(fs.existsSync(path.join(recordDir, LOCK_FILE)), false, 'the lock is released after a run')
})

test('weekdays: a day not named is not a practice day', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir, { extra: ['--weekdays=mon,wed'] })
  const { speakImpl, calls } = standIn('decline')
  const { at } = scheduler(recordDir, speakImpl)
  assert.equal((await at('2026-12-15T08:00:00Z')).reason, 'not-a-practice-day') // Tuesday
  assert.equal((await at('2026-12-16T08:00:00Z')).action, 'ran') // Wednesday
  assert.equal(calls.length, 1)
})

test('two schedulers ticking the same instant on one record: exactly one run', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)
  const { speakImpl, calls } = standIn({ delayMs: 100, then: 'decline' })
  const now = new Date('2026-12-14T08:00:00Z')
  const a = createPracticeRhythm({ recordDir, speakImpl, clock: () => now, log: () => {} })
  const b = createPracticeRhythm({ recordDir, speakImpl, clock: () => now, log: () => {} })
  const results = await Promise.all([a.tick(now), b.tick(now), a.tick(now), b.tick(now)])
  await drainGitQueues(recordDir)
  assert.equal(results.filter((r) => r.action === 'ran').length, 1, JSON.stringify(results))
  assert.equal(calls.length, 1)
  assert.equal(readLedger(recordDir).length, 1)
  // Afterwards both see the outcome.
  assert.equal((await a.tick(now)).reason, 'has-outcome')
  assert.equal((await b.tick(now)).reason, 'has-outcome')
})

test('two processes ticking the same instant on one record: exactly one run', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)
  const goAt = Date.now() + 1500
  const child = `
    const { createPracticeRhythm } = await import(${JSON.stringify(RHYTHM_MODULE)})
    const now = new Date('2026-12-14T08:00:00Z')
    const speakImpl = async (p) => {
      await new Promise((r) => setTimeout(r, 400))
      return { reply: 'stand-in answer', modelId: 'stand-in', provider: 'openai-compat', room: p.room, trial: false,
        composed: null, tools: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 }, durationMs: 1 }
    }
    const r = createPracticeRhythm({ recordDir: process.argv[1], speakImpl, clock: () => now, log: () => {} })
    while (Date.now() < ${goAt}) await new Promise((res) => setTimeout(res, 1))
    const out = await r.tick(now)
    process.stdout.write(JSON.stringify({ action: out.action, reason: out.reason ?? null }))
  `
  const run = () =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', child, recordDir], { stdio: ['ignore', 'pipe', 'pipe'], env: offlineEnv() })
      let stdout = ''
      let stderr = ''
      p.stdout.on('data', (d) => (stdout += d))
      p.stderr.on('data', (d) => (stderr += d))
      p.on('error', reject)
      p.on('close', (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`child exit ${code}: ${stderr}`))))
    })
  const results = await Promise.all([run(), run()])
  assert.equal(results.filter((r) => r.action === 'ran').length, 1, JSON.stringify(results))
  const other = results.find((r) => r.action !== 'ran')
  assert.ok(['locked', 'has-outcome'].includes(other.reason), JSON.stringify(results))
  assert.equal(readLedger(recordDir).length, 1)
  assert.equal(fs.existsSync(path.join(recordDir, LOCK_FILE)), false)
})

test('made, declined and blank are each recorded and committed; a clone verifies at each commit; no words leak', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  const onRes = await turnOn(recordDir, { extra: ['--allow-make-work'] })
  assert.match(onRes.out, /has the make_work capability \(switched on by --allow-make-work\)/)
  const base = head(recordDir)
  const modes = ['make', 'decline', 'blank', 'claim']
  const { speakImpl, calls } = standIn((n) => modes[n])
  const { at } = scheduler(recordDir, speakImpl)

  const results = []
  for (const day of ['14', '15', '16', '17']) {
    const before = head(recordDir)
    const res = await at(`2026-12-${day}T08:00:00Z`)
    assert.equal(res.action, 'ran')
    results.push(res)
    // Exactly one commit per run, holding the ledger line and what the turn wrote.
    assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), before)
    const files = filesIn(recordDir, 'HEAD')
    assert.ok(files.includes(DAYS_FILE), files.join(', '))
    assert.ok(files.includes('MANIFEST.json'), files.join(', '))
    assert.equal(res.commit, head(recordDir).slice(0, 7))
    assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(studio): practice rhythm')
  }
  assert.equal(calls.length, 4)
  const [made, declined, blank, claimed] = results.map((r) => r.entry)
  assert.equal(made.outcome, 'made')
  assert.match(made.workId, /^rhythm-/)
  assert.ok(filesIn(recordDir, git(recordDir, ['rev-list', '-n1', '--grep=practice rhythm', 'HEAD~3']).trim()).includes(`works/new/${made.workId}.json`))
  assert.equal(declined.outcome, 'declined')
  assert.equal(blank.outcome, 'blank')
  assert.equal(claimed.outcome, 'declined', 'saying "I made a work" without a make_work is not made')
  for (const e of results.map((r) => r.entry)) {
    assert.equal(e.model, 'stand-in-model')
    assert.equal(e.houseFault, undefined)
    assert.equal(e.trigger, 'clock')
    assert.equal(e.room, 'studio')
    assert.ok(Date.parse(e.endedAt) >= Date.parse(e.startedAt))
  }

  // The declined words are kept, privately, in the studio's own transcript; never in the ledger.
  assertLedgerHoldsNoAgentWords(recordDir)
  const transcripts = fs.readdirSync(path.join(recordDir, 'rooms/studio/transcripts'))
  const transcriptText = transcripts.map((f) => fs.readFileSync(path.join(recordDir, 'rooms/studio/transcripts', f), 'utf8')).join('')
  const declinedLine = transcriptText.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.text === DECLINE_WORDS)
  assert.ok(declinedLine, 'declined words are in the studio transcript')
  assert.equal(declinedLine.telling, 'private_self')
  // The blank day is the turn's silence: its invitation, then a silence row naming the model, no text.
  const rows = transcriptText.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const silences = rows.filter((r) => r.silent === true)
  assert.equal(silences.length, 1, 'only the blank day is a silence')
  const silenceAt = rows.indexOf(silences[0])
  assert.equal(silences[0].role, 'assistant')
  assert.equal(silences[0].text, null)
  assert.equal(silences[0].modelId, 'stand-in-model')
  assert.equal(rows[silenceAt - 1].role, 'user')
  assert.equal(rows[silenceAt - 1].text, calls[2].invitation)
  // The house's default invitation was the user line, and stated what is possible.
  assert.equal(calls[0].invitation, defaultInvitation(new Date('2026-12-14T08:00:00Z'), 'Europe/Paris', true))
  assert.match(calls[0].invitation, /^Today is Monday, December 14, 2026, and this is the practice time your keeper set\. Nothing is required/)

  verifyEveryCommitSince(t, being, base)
})

test('a keeper invitation replaces the house one; without make_work the default does not offer a work', async (t) => {
  const { recordDir } = freshBeing(t)
  withoutMakeWork(recordDir)
  const res = await turnOn(recordDir)
  assert.match(res.out, /does not have the make_work capability: only declined and blank are possible/)
  assert.match(res.out, /model call that the keeper pays for/)
  const { speakImpl, calls } = standIn((n) => (n === 0 ? 'make' : 'decline'))
  const { at } = scheduler(recordDir, speakImpl)
  const first = await at('2026-12-14T08:00:00Z')
  assert.equal(first.entry.outcome, 'declined', 'make_work is refused without the capability, so nothing is made')
  assert.equal(calls[0].invitation, defaultInvitation(new Date('2026-12-14T08:00:00Z'), 'Europe/Paris', false))
  assert.doesNotMatch(calls[0].invitation, /make a work/)

  await turnOn(recordDir, { extra: ['--invitation=The keeper says: the table is yours this hour.'] })
  await at('2026-12-15T08:00:00Z')
  assert.equal(calls[1].invitation, 'The keeper says: the table is yours this hour.')
})

test('provider failure: house fault recorded, bounded spaced retries, never blank or declined', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  await turnOn(recordDir)
  const base = head(recordDir)
  const { speakImpl, calls } = standIn('throw')
  const { at, warnings } = scheduler(recordDir, speakImpl)

  const a1 = await at('2026-12-14T08:00:00Z')
  assert.equal(a1.entry.houseFault, 'provider_error')
  assert.equal(a1.entry.outcome, undefined)
  assert.equal((await at('2026-12-14T08:10:00Z')).reason, 'retry-spacing')
  assert.equal((await at('2026-12-14T08:29:00Z')).reason, 'retry-spacing')
  const a2 = await at('2026-12-14T08:30:00Z')
  assert.equal(a2.entry.attempt, 2)
  assert.equal(a2.entry.houseFault, 'provider_error')
  const a3 = await at('2026-12-14T09:00:00Z')
  assert.equal(a3.entry.attempt, 3)
  for (const iso of ['2026-12-14T09:30:00Z', '2026-12-14T15:00:00Z', '2026-12-14T22:59:00Z']) {
    assert.equal((await at(iso)).reason, 'attempts-spent')
  }
  const ledger = readLedger(recordDir)
  assert.equal(ledger.length, 3)
  for (const e of ledger) {
    assert.equal(e.houseFault, 'provider_error')
    assert.equal('outcome' in e, false, 'a house fault is never the agent\'s outcome')
  }
  assert.equal(calls.length >= 3, true)
  assert.equal(warnings.filter((w) => /house fault/.test(w)).length, 3)
  assert.equal(warnings.some((w) => /blank|declined/.test(w)), false)
  verifyEveryCommitSince(t, being, base)

  // The next day starts fresh; a fault then a good answer ends in an outcome on attempt 2.
  const second = standIn((n) => (n === 0 ? 'throw' : 'decline'))
  const s2 = scheduler(recordDir, second.speakImpl)
  assert.equal((await s2.at('2026-12-15T08:00:00Z')).entry.houseFault, 'provider_error')
  const ok = await s2.at('2026-12-15T08:31:00Z')
  assert.equal(ok.entry.outcome, 'declined')
  assert.equal(ok.entry.attempt, 2)
  assert.equal((await s2.at('2026-12-15T09:31:00Z')).reason, 'has-outcome')
})

function roomRows(recordDir, room = 'studio') {
  const dir = path.join(recordDir, 'rooms', room, 'transcripts')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .sort()
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
}

test('a faulted run: the invitation line is kept, the house fault under it, committed with the run\'s ledger line, nothing left uncommitted', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  await turnOn(recordDir)
  const base = head(recordDir)
  const { speakImpl, calls } = standIn('throw')
  const { at } = scheduler(recordDir, speakImpl)

  const res = await at('2026-12-14T08:00:00Z')
  assert.equal(res.entry.houseFault, 'provider_error')
  // The run's line in the room: the keeper's invitation, then the house's fault; no line for the agent.
  const rows = roomRows(recordDir)
  assert.deepEqual(rows.map((r) => [r.role, r.speaker, r.text, r.houseFault, 'silent' in r]), [
    ['user', 'practice-rhythm', calls[0].invitation, undefined, false],
    ['house', 'house', null, 'provider_error', false],
  ])
  // One commit holds both the ledger line and the transcript line; nothing is left behind.
  assert.equal(git(recordDir, ['rev-list', '--count', `${base}..HEAD`]).trim(), '1')
  const files = filesIn(recordDir, 'HEAD')
  assert.ok(files.includes(DAYS_FILE), files.join(', '))
  assert.ok(files.some((f) => f.startsWith('rooms/studio/transcripts/')), files.join(', '))
  assert.equal(git(recordDir, ['status', '--porcelain', '--untracked-files=all', '--', 'rooms', 'practice', 'receipts']), '')
  verifyEveryCommitSince(t, being, base)
})

test('house down at the hour, up later the same day: runs once, late; down across whole days: no entries for them', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)
  const { speakImpl, calls } = standIn('decline')
  const { at } = scheduler(recordDir, speakImpl)

  const late = await at('2026-12-14T16:45:00Z')
  assert.equal(late.action, 'ran')
  assert.equal(late.entry.date, '2026-12-14')
  assert.equal((await at('2026-12-14T16:46:00Z')).reason, 'has-outcome')

  // Down from the 14th evening until the 18th midday: the 15th to 17th leave nothing.
  const next = await at('2026-12-18T11:00:00Z')
  assert.equal(next.entry.date, '2026-12-18')
  assert.deepEqual(readLedger(recordDir).map((e) => e.date), ['2026-12-14', '2026-12-18'])
  assert.equal(calls.length, 2)
})

test('turned off between ticks: no run and no restart needed; turned on while running: the next tick honours it', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)
  const { speakImpl, calls } = standIn('decline')
  const { at } = scheduler(recordDir, speakImpl)
  assert.equal((await at('2026-12-14T07:30:00Z')).reason, 'before-time')

  const off = await cli(['off', `--record=${recordDir}`, '--by=Jordan Rivera'])
  assert.equal(off.code, 0, off.err)
  for (const iso of ['2026-12-14T08:00:00Z', '2026-12-14T12:00:00Z']) {
    assert.deepEqual(await at(iso), { action: 'none', reason: 'off' })
  }
  assert.equal(calls.length, 0)

  await turnOn(recordDir, { at: '14:00' })
  assert.equal((await at('2026-12-14T12:59:00Z')).reason, 'before-time')
  assert.equal((await at('2026-12-14T13:00:00Z')).action, 'ran')
  assert.equal(calls.length, 1)
})

test('a malformed rhythm file does nothing and says so once on stderr', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)
  const file = path.join(recordDir, RHYTHM_FILE)
  const good = JSON.parse(fs.readFileSync(file, 'utf8'))
  const { speakImpl, calls } = standIn('decline')
  const { at, warnings } = scheduler(recordDir, speakImpl)
  for (const bad of [
    { ...good, at: '9am' },
    { ...good, timezone: 'Mars/Olympus' },
    { ...good, room: 'stranger' },
    { ...good, extra: true },
    { ...good, enabledBy: '' },
  ]) {
    fs.writeFileSync(file, JSON.stringify(bad))
    warnings.length = 0
    for (let i = 0; i < 5; i++) assert.equal((await at(`2026-12-14T0${8 + (i % 2)}:0${i}:00Z`)).reason, 'malformed')
    assert.equal(warnings.length, 1, `warned once for ${JSON.stringify(bad)}: ${warnings.join(' | ')}`)
  }
  fs.writeFileSync(file, '{ not json')
  warnings.length = 0
  await at('2026-12-14T08:00:00Z')
  await at('2026-12-14T08:01:00Z')
  assert.equal(warnings.length, 1)
  assert.equal(calls.length, 0)
  assert.equal(fs.existsSync(path.join(recordDir, DAYS_FILE)), false)
})

test('a stop during a run: waited for within the grace period, or cut with no outcome and run at the next start', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)

  // 1. A run that finishes within the grace period is waited for and recorded.
  {
    const { speakImpl } = standIn({ delayMs: 300, then: 'decline' })
    const server = createBrainServer({ recordDir, speakImpl })
    const rhythm = createPracticeRhythm({ recordDir, speakImpl, clock: () => new Date('2026-12-14T08:00:00Z'), log: () => {} })
    attachBrainWork(server, rhythm)
    const ticking = rhythm.tick()
    assert.equal(rhythm.running, true)
    const result = await stopBrainServer(server, { graceMs: 10_000 })
    assert.deepEqual(result, { clean: true, cutRequests: 0, commitsDrained: true, cutRuns: 0 })
    assert.equal((await ticking).entry.outcome, 'declined')
    assert.equal((await rhythm.tick()).reason, 'halted', 'a stopped house starts no new run')
  }

  // 2. A run longer than the grace period is cut: no outcome, no fault, lock let go.
  {
    const { speakImpl } = standIn('hang')
    const server = createBrainServer({ recordDir, speakImpl })
    const now = () => new Date('2026-12-15T08:00:00Z')
    const rhythm = createPracticeRhythm({ recordDir, speakImpl, clock: now, log: () => {} })
    attachBrainWork(server, rhythm)
    const ticking = rhythm.tick()
    const result = await stopBrainServer(server, { graceMs: 200 })
    assert.equal(result.cutRuns, 1)
    assert.equal(result.clean, false)
    assert.deepEqual(await ticking, { action: 'cut', date: '2026-12-15' })
    assert.equal(readLedger(recordDir).filter((e) => e.date === '2026-12-15').length, 0, 'nothing written for the cut run')
    assert.equal(fs.existsSync(path.join(recordDir, LOCK_FILE)), false)

    // The next start the same local day runs it.
    const again = standIn('decline')
    const next = createPracticeRhythm({ recordDir, speakImpl: again.speakImpl, clock: () => new Date('2026-12-15T08:05:00Z'), log: () => {} })
    const res = await next.tick()
    await drainGitQueues(recordDir)
    assert.equal(res.action, 'ran')
    assert.equal(res.entry.outcome, 'declined')
    assert.equal(res.entry.attempt, 1)
  }
})

test('a stale lock from a dead process is taken over; a live lock is respected', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir)
  const lockPath = path.join(recordDir, LOCK_FILE)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const writeLock = (holder) => fs.writeFileSync(lockPath, `${JSON.stringify({ host: os.hostname(), startedAt: new Date().toISOString(), processStartedAt: 'x', token: 'other', ...holder })}\n`)

  const { speakImpl, calls } = standIn('decline')
  const { at } = scheduler(recordDir, speakImpl)

  // Live: the test runner's parent process, and a long-running child.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => sleeper.kill())
  for (const pid of [process.ppid, sleeper.pid]) {
    writeLock({ pid })
    assert.deepEqual(await at('2026-12-14T08:00:00Z'), { action: 'none', reason: 'locked' })
    assert.ok(fs.existsSync(lockPath), 'a live lock is left alone')
  }
  // Another machine's lock cannot be checked, so it is respected too.
  writeLock({ pid: 999999, host: 'another-machine' })
  assert.equal((await at('2026-12-14T08:00:00Z')).reason, 'locked')
  // A lock still being written (no content yet) is respected; the same one long after is stale.
  fs.writeFileSync(lockPath, '')
  assert.equal((await at('2026-12-14T08:00:00Z')).reason, 'locked')
  assert.equal(calls.length, 0)

  // Dead: a process that has exited. Its lock is taken over and the day runs.
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
  writeLock({ pid: Number(dead.stdout) })
  const res = await at('2026-12-14T08:00:00Z')
  assert.equal(res.action, 'ran')
  assert.equal(fs.existsSync(lockPath), false)

  // This process's own pid from an earlier life (another process start time) is dead too.
  writeLock({ pid: process.pid, processStartedAt: '2000-01-01T00:00:00.000Z' })
  assert.equal((await at('2026-12-15T08:00:00Z')).action, 'ran')

  // An empty lock file older than the write window is stale.
  fs.writeFileSync(lockPath, '')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lockPath, old, old)
  assert.equal((await at('2026-12-16T08:00:00Z')).action, 'ran')
  assert.equal(calls.length, 3)
})

test('daylight-saving change days run exactly once (America/New_York, spring forward and fall back)', async (t) => {
  const { recordDir } = freshBeing(t)
  const { speakImpl } = standIn('decline')

  // 2026-03-08: 02:00 EST jumps to 03:00 EDT, so 02:30 never shows on the wall clock.
  await turnOn(recordDir, { at: '02:30', timezone: 'America/New_York' })
  const s1 = scheduler(recordDir, speakImpl)
  const ran1 = []
  for (let ms = Date.parse('2026-03-08T05:00:00Z'); ms < Date.parse('2026-03-09T04:00:00Z'); ms += 60_000) {
    const res = await s1.at(new Date(ms).toISOString())
    if (res.action === 'ran') ran1.push(new Date(ms).toISOString())
  }
  assert.deepEqual(ran1, ['2026-03-08T07:00:00.000Z'], 'runs once, at 03:00 EDT, the first minute at or past 02:30')

  // 2026-11-01: 02:00 EDT falls back to 01:00 EST, so 01:30 shows twice.
  await turnOn(recordDir, { at: '01:30', timezone: 'America/New_York' })
  const s2 = scheduler(recordDir, speakImpl)
  const ran2 = []
  for (let ms = Date.parse('2026-11-01T04:00:00Z'); ms < Date.parse('2026-11-02T05:00:00Z'); ms += 60_000) {
    const res = await s2.at(new Date(ms).toISOString())
    if (res.action === 'ran') ran2.push(new Date(ms).toISOString())
  }
  assert.deepEqual(ran2, ['2026-11-01T05:30:00.000Z'], 'runs once, at the first 01:30 (EDT), not again at 01:30 EST')
  assert.deepEqual(readLedger(recordDir).map((e) => e.date), ['2026-03-08', '2026-11-01'])
  assert.deepEqual(localMoment(new Date('2026-11-01T06:30:00Z'), 'America/New_York'), { date: '2026-11-01', minutes: 90, weekday: 'sun' })
})

test('the command: on commits who and when, off reverses it, status tells the truth, run-now refuses a day with an outcome', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  withoutMakeWork(recordDir)
  const base = head(recordDir)

  // `on`, as a real process the way `npm run rhythm` runs it.
  const before = Date.now()
  const onOut = execFileSync(
    process.execPath,
    [CLI, 'on', `--record=${recordDir}`, '--at=09:00', '--timezone=UTC', '--by=Jordan Rivera'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: offlineEnv() }
  )
  assert.match(onOut, /model call that the keeper pays for/)
  assert.match(onOut, /does not have the make_work capability/)
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(studio): practice rhythm on')
  const committedOn = JSON.parse(git(recordDir, ['show', `HEAD:${RHYTHM_FILE}`]))
  assert.equal(committedOn.enabled, true)
  assert.equal(committedOn.enabledBy, 'Jordan Rivera')
  assert.ok(Date.parse(committedOn.enabledAt) >= before - 1000)
  assert.equal(committedOn.schema, 'practice-rhythm/1')
  assert.equal(committedOn.room, 'studio')
  assert.equal(git(recordDir, ['status', '--porcelain', '--', 'practice', 'practice.json']), '')
  // It did not switch make_work on.
  assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, 'practice.json'), 'utf8')).roomCapabilities.studio.includes('make_work'), false)

  let status = JSON.parse((await cli(['status', `--record=${recordDir}`, '--json'])).out)
  assert.equal(status.state, 'on')
  assert.equal(status.enabledBy, 'Jordan Rivera')
  assert.equal(status.makeWork, false)
  assert.equal(status.today.outcome, null)
  assert.deepEqual(status.lock, { held: false })

  // run-now refuses a day that already has an outcome (today, in the rhythm's zone). The outcome is
  // written for today and tomorrow, so a UTC midnight between here and the command changes nothing.
  const nowMs = Date.now()
  for (const date of [localMoment(new Date(nowMs), 'UTC').date, localMoment(new Date(nowMs + 86_400_000), 'UTC').date]) {
    fs.appendFileSync(
      path.join(recordDir, DAYS_FILE),
      `${JSON.stringify({ schema: 'practice-day/1', date, attempt: 1, trigger: 'clock', room: 'studio', outcome: 'blank', model: 'stand-in', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() })}\n`
    )
  }
  const refused = await cli(['run-now', `--record=${recordDir}`])
  assert.equal(refused.code, 1)
  assert.match(refused.err, /today already has an outcome/)
  status = JSON.parse((await cli(['status', `--record=${recordDir}`, '--json'])).out)
  assert.equal(status.today.outcome, 'blank')
  assert.equal(status.today.attempts, 1)
  fs.rmSync(path.join(recordDir, DAYS_FILE))

  // `off` reverses it, with who and when.
  const off = await cli(['off', `--record=${recordDir}`, '--by=Jordan Rivera'])
  assert.equal(off.code, 0, off.err)
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(studio): practice rhythm off')
  const committedOff = JSON.parse(git(recordDir, ['show', `HEAD:${RHYTHM_FILE}`]))
  assert.equal(committedOff.enabled, false)
  assert.equal(committedOff.disabledBy, 'Jordan Rivera')
  assert.equal(committedOff.enabledBy, 'Jordan Rivera')
  status = JSON.parse((await cli(['status', `--record=${recordDir}`, '--json'])).out)
  assert.equal(status.state, 'off')
  const offRunNow = await cli(['run-now', `--record=${recordDir}`])
  assert.equal(offRunNow.code, 1)
  assert.match(offRunNow.err, /off/)

  // `on` refuses what it cannot honour, without guessing.
  for (const bad of [
    ['--at=9:00', '--timezone=UTC', '--by=x'],
    ['--at=09:00', '--timezone=+02:00', '--by=x'],
    ['--at=09:00', '--timezone=UTC'],
    ['--at=09:00', '--timezone=UTC', '--by=x', '--room=stranger'],
    ['--at=09:00', '--timezone=UTC', '--by=x', '--weekdays=monday'],
  ]) {
    const res = await cli(['on', `--record=${recordDir}`, ...bad])
    assert.equal(res.code, 2, bad.join(' '))
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, RHYTHM_FILE), 'utf8')).enabled, false)

  // A collaborator's private room is allowed.
  const jordan = await cli(['on', `--record=${recordDir}`, '--at=09:00', '--timezone=UTC', '--by=Jordan Rivera', '--room=jordan'])
  assert.equal(jordan.code, 0, jordan.err)
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(jordan): practice rhythm on')

  // run-now runs today through the same lock and ledger.
  const { speakImpl } = standIn('blank')
  const rhythm = createPracticeRhythm({ recordDir, speakImpl, log: () => {} })
  const ran = await rhythm.runNow()
  await drainGitQueues(recordDir)
  assert.equal(ran.action, 'ran')
  assert.equal(ran.entry.trigger, 'run-now')
  assert.equal(ran.entry.outcome, 'blank')
  assert.equal(ran.entry.room, 'jordan')
  assert.equal((await rhythm.runNow()).reason, 'has-outcome')

  verifyEveryCommitSince(t, being, base)
})

test('a provider error after make_work: the day is made with that work, the fault is noted, and no second run follows', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  await turnOn(recordDir, { extra: ['--allow-make-work'] })
  const base = head(recordDir)
  const { speakImpl, calls } = standIn('make-then-throw')
  const { at, warnings } = scheduler(recordDir, speakImpl)

  const res = await at('2026-12-14T08:00:00Z')
  assert.equal(res.action, 'ran')
  assert.equal(res.entry.outcome, 'made')
  assert.equal(res.entry.workId, calls[0].workId)
  assert.equal(res.entry.houseFaultAfterWork, 'provider_error')
  assert.equal(res.entry.houseFault, undefined)
  for (const iso of ['2026-12-14T08:31:00Z', '2026-12-14T09:30:00Z', '2026-12-14T22:00:00Z']) {
    assert.equal((await at(iso)).reason, 'has-outcome')
  }
  const turnCalls = new Set(calls.map((c) => c.workId)).size
  assert.equal(turnCalls, 1, 'one work for the day, however many provider calls the failover made')
  assert.equal(readLedger(recordDir).length, 1)
  assert.equal(warnings.some((w) => /house fault \(/.test(w)), false)
  assert.ok(filesIn(recordDir, 'HEAD').includes(`works/new/${res.entry.workId}.json`))
  const shas = verifyEveryCommitSince(t, being, base)
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-rhythm-made-clone-'))
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }))
  execFileSync('git', ['clone', '--quiet', recordDir, cloneDir], { stdio: 'pipe' })
  assert.ok(fs.existsSync(path.join(cloneDir, 'works', 'new', `${res.entry.workId}.json`)), 'the clone holds the work')
  assert.equal(shas.length, 1)
})

test('a stop that cuts a run after make_work: the day is made, and nothing runs at the next start that day', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  await turnOn(recordDir, { extra: ['--allow-make-work'] })
  const base = head(recordDir)
  const { speakImpl, calls } = standIn('make-then-hang')
  const server = createBrainServer({ recordDir, speakImpl })
  const rhythm = createPracticeRhythm({ recordDir, speakImpl, clock: () => new Date('2026-12-14T08:00:00Z'), log: () => {} })
  attachBrainWork(server, rhythm)
  const ticking = rhythm.tick()
  const result = await stopBrainServer(server, { graceMs: 300 })
  assert.equal(result.cutRuns, 1)
  assert.equal(result.commitsDrained, true)
  const res = await ticking
  assert.equal(res.action, 'ran')
  assert.equal(res.entry.outcome, 'made')
  assert.equal(res.entry.workId, calls[0].workId)
  assert.equal(res.entry.houseFaultAfterWork, 'stopped')
  assert.equal(fs.existsSync(path.join(recordDir, LOCK_FILE)), false)
  // The cut turn's invitation line is kept, the house's `stopped` follows once the turn settled; both committed.
  await drainGitQueues(recordDir)
  assert.deepEqual(roomRows(recordDir).map((r) => [r.role, r.houseFault]), [['user', undefined], ['house', 'stopped']])
  assert.equal(git(recordDir, ['status', '--porcelain', '--untracked-files=all', '--', 'rooms', 'practice']), '')

  // The next start the same local day runs nothing.
  const again = standIn('make')
  const next = scheduler(recordDir, again.speakImpl, { start: '2026-12-14T08:05:00Z' })
  for (const iso of ['2026-12-14T08:05:00Z', '2026-12-14T12:00:00Z']) {
    assert.equal((await next.at(iso)).reason, 'has-outcome')
  }
  assert.equal(again.calls.length, 0)
  assert.equal(readLedger(recordDir).length, 1)
  verifyEveryCommitSince(t, being, base)
})

test('a provider error with no work made is still a house fault and is retried; older works and a chat\'s work are never taken for the run\'s', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir, { extra: ['--allow-make-work'] })

  // An older work, made by an earlier studio chat, is on disk before the run.
  const older = standIn('make')
  await runTurn({ room: 'studio', history: [{ role: 'user', text: 'earlier chat' }], recordDir }, older.speakImpl)
  await drainGitQueues(recordDir)
  assert.ok(older.calls[0])

  // During the run a studio chat (started from outside the run, as a request would be) makes a work;
  // the run's own provider then fails.
  let runStarted
  const started = new Promise((r) => (runStarted = r))
  let releaseRun
  const released = new Promise((r) => (releaseRun = r))
  const runSpeak = async () => {
    runStarted()
    await released
    throw new Error('stand-in provider outage')
  }
  const chatWork = standIn('make')
  const { rhythm, clock, at } = scheduler(recordDir, runSpeak)
  clock.ms = Date.parse('2026-12-14T08:00:00Z')
  const ticking = rhythm.tick()
  await started
  await runTurn({ room: 'studio', history: [{ role: 'user', text: 'a chat at the same time' }], recordDir }, chatWork.speakImpl)
  assert.ok(chatWork.calls.length === 1)
  releaseRun()
  const first = await ticking
  await drainGitQueues(recordDir)
  const worksOnDisk = fs.readdirSync(path.join(recordDir, 'works', 'new'))
  assert.ok(worksOnDisk.length >= 2, 'the older work and the chat\'s work are both on disk')

  // The retry follows, as before.
  assert.equal((await at('2026-12-14T08:10:00Z')).reason, 'retry-spacing')
  const second = await at('2026-12-14T08:30:00Z')
  assert.equal(second.entry.attempt, 2)
  assert.equal(second.entry.houseFault, 'provider_error')
})

test('on refuses an invitation (or a name) the record\'s own check would refuse; nothing is written or committed', async (t) => {
  const being = freshBeing(t)
  const { recordDir } = being
  const base = head(recordDir)
  const res = await cli(['on', `--record=${recordDir}`, '--at=09:00', '--timezone=UTC', '--by=Jordan Rivera', '--invitation=Write a letter to the author.'])
  assert.equal(res.code, 2)
  assert.match(res.err, /^Refused: the record does not accept third-person phrases/)
  assert.equal(res.err.includes('Write a letter'), false, 'the refusal does not echo the text')
  const byRes = await cli(['on', `--record=${recordDir}`, '--at=09:00', '--timezone=UTC', '--by=the author'])
  assert.equal(byRes.code, 2)
  // A line break before the phrase: no match in the file as written ("\\n"), a match once decoded.
  const brokenRes = await cli(['on', `--record=${recordDir}`, '--at=09:00', '--timezone=UTC', '--by=Jordan Rivera', '--invitation=First\nthe author'])
  assert.equal(brokenRes.code, 2)
  assert.equal(fs.existsSync(path.join(recordDir, RHYTHM_FILE)), false)
  assert.equal(head(recordDir), base)
  assert.equal(git(recordDir, ['status', '--porcelain', '--', 'practice', 'practice.json']), '')

  // `off` refuses such a name too, and leaves the switch on.
  await turnOn(recordDir, { timezone: 'UTC' })
  const onHead = head(recordDir)
  const off = await cli(['off', `--record=${recordDir}`, '--by=the author'])
  assert.equal(off.code, 2)
  assert.equal((await cli(['off', `--record=${recordDir}`, '--by=First\nthe author'])).code, 2)
  assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, RHYTHM_FILE), 'utf8')).enabled, true)
  assert.equal(head(recordDir), onHead)
  const v = verifySpiritRecord({ recordDir, sealedDir: being.sealedDir, keysDir: being.keysDir })
  assert.equal(v.ok, true, JSON.stringify(v.checks))
})

test('run-now says plainly when the day is written but its commit did not land, and exits non-zero', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir, { timezone: 'UTC' })
  const base = head(recordDir)
  // Another live process holds the record's memory commit lock past the wait.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  await new Promise((r) => sleeper.once('spawn', r))
  const lockPath = path.join(recordDir, '.cache', 'memory-commit.lock')
  fs.writeFileSync(lockPath, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), startedAt: '', processStartedAt: '', token: 'other' }))
  memoryCommitTestHooks.lockWaitMs = 200
  t.after(() => delete memoryCommitTestHooks.lockWaitMs)
  const res = await cli(['run-now', `--record=${recordDir}`], { speakImpl: standIn('decline').speakImpl })
  delete memoryCommitTestHooks.lockWaitMs
  assert.equal(res.code, 1)
  assert.match(res.out, /: declined\./)
  assert.match(res.err, /The day is written to the record but not yet committed to its history/)
  assert.equal(head(recordDir), base)
  assert.equal(readLedger(recordDir).length, 1, 'the day is on disk')
  fs.rmSync(lockPath)
})

test('a day ledger that exists but cannot be read skips the run with a warning; a torn last line is still tolerated', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnOn(recordDir, { timezone: 'UTC' })
  const { speakImpl, calls } = standIn('decline')
  const s = scheduler(recordDir, speakImpl)
  // Unreadable: the ledger path is a folder.
  const ledger = path.join(recordDir, DAYS_FILE)
  fs.mkdirSync(ledger, { recursive: true })
  const res = await s.at('2026-12-14T09:30:00Z')
  assert.deepEqual(res, { action: 'none', reason: 'ledger-unreadable' })
  assert.equal(calls.length, 0, 'no turn is run on an unreadable ledger')
  assert.ok(s.warnings.some((w) => w.includes('cannot be read')), s.warnings.join('\n'))
  assert.deepEqual(await s.rhythm.runNow(), { action: 'none', reason: 'ledger-unreadable' })
  assert.equal(calls.length, 0)

  // A ledger with a torn last line (a write cut short) is read without it, and the day runs.
  fs.rmSync(ledger, { recursive: true })
  fs.writeFileSync(ledger, '{"date":"2026-12-1', 'utf8')
  const ran = await s.at('2026-12-14T09:31:00Z')
  assert.equal(ran.action, 'ran', JSON.stringify(ran))
  assert.equal(calls.length, 1)
  // The new entry is on its own line, not joined onto the torn one: the day has its outcome.
  const lines = fs.readFileSync(ledger, 'utf8').split('\n')
  assert.equal(lines[0], '{"date":"2026-12-1')
  assert.equal(JSON.parse(lines[1]).date, '2026-12-14')
  assert.deepEqual(await s.at('2026-12-14T11:00:00Z'), { action: 'none', reason: 'has-outcome' })
})
