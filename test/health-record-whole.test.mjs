import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { runPracticeRhythmCli } from '../runtime/scripts/practice-rhythm.ts'
import { createBrainServer, stopBrainServer } from '../runtime/src/brain-service.ts'
import { drainGitQueues, enqueueGitOp } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { DAYS_FILE, LOCK_FILE, RHYTHM_FILE } from '../runtime/src/kernel/practice-rhythm.ts'
import { checkRecordInChild, RECORD_CHECK_MAX_AGE_MS } from '../runtime/src/kernel/record-health.ts'
import { commitRoomMemory, noteRoomWrite } from '../runtime/src/kernel/tools.ts'
import { stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider.
stayOffline()

const ADMIN = 'health-record-whole-admin-token'
const ROOM_KEY = 'health-record-whole-room-key'

// Distinctive words that live in the record. None may ever appear in a health answer.
const PERSON = 'Zephyrine Quillfeather'
const ROOM = 'zephyrine'
const NOTE_TEXT = 'Saffron moths circle the observatory lamp at midnight.'
const TRANSCRIPT_TEXT = 'Tell me again about the drowned carillon beneath the harbor.'
const WORK_TITLE = 'Velvet Orrery Lament'
const WORK_ID = 'leak-2026-12-18-velvet-orrery-lament-a1b2c3'
const SECRET_FILE = 'marzipan-ledger-of-whispers.jsonl'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const PLAIN_TYPES = { ok: 'boolean', service: 'string', uptimeSec: 'number' }
const STOPPING_TYPES = { ok: 'boolean', service: 'string', stopping: 'boolean', uptimeSec: 'number' }

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setEnv(t, name, value) {
  const prev = process.env[name]
  process.env[name] = value
  t.after(() => {
    if (prev === undefined) delete process.env[name]
    else process.env[name] = prev
  })
}

// ── One born being, copied for each test ───────────────────────────────────────────────────────
let template = null
function templateBeing() {
  if (template) return template
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-health-template-'))
  const res = birthBeing({
    agentId: 'leak',
    displayName: 'Health Test Being',
    outDir: out,
    coCreatorName: PERSON,
    coCreatorConsent: '2026-12-11: Consenting to a record health test being.',
    collaborators: [{ id: ROOM, displayName: PERSON, role: 'steward' }],
  })
  assert.equal(res.ok, true)
  closeSharedDb(path.join(out, 'leak-record'))
  template = out
  return out
}
test.after(() => {
  if (template) fs.rmSync(template, { recursive: true, force: true })
})

function freshBeing(t) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-health-'))
  fs.cpSync(templateBeing(), out, { recursive: true })
  const recordDir = path.join(out, 'leak-record')
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return { out, recordDir }
}

async function startBrain(t, recordDir, opts = {}) {
  setEnv(t, 'SOL27_ADMIN_TOKEN', ADMIN)
  setEnv(t, `SOL27_ROOM_KEY_${ROOM.toUpperCase()}`, ROOM_KEY)
  const server = createBrainServer({
    recordDir,
    recordHealth: { maxAgeMs: 0, factsMaxAgeMs: 0, ...(opts.recordHealth ?? {}) },
    ...(opts.speakImpl ? { speakImpl: opts.speakImpl } : {}),
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  t.after(() => stopBrainServer(server, { graceMs: 2000 }))
  return { server, port }
}

async function health(port, token) {
  const res = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  const text = await res.text()
  return { status: res.status, text, body: JSON.parse(text) }
}

/** Poll the admin `/health` until `pred(record)` holds; returns that answer. */
async function waitRecord(port, pred, label, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs
  let last = null
  while (Date.now() < until) {
    last = await health(port, ADMIN)
    if (last.body.record && pred(last.body.record)) return last
    await sleep(20)
  }
  throw new Error(`timed out waiting for: ${label}; last answer ${last?.text}`)
}

function assertShape(body, types) {
  assert.deepEqual(Object.keys(body).sort(), Object.keys(types).sort())
  for (const [k, type] of Object.entries(types)) assert.equal(typeof body[k], type, k)
}

const ALLOWED_WORDS = new Set(['sol27-open-runtime', 'absent', 'off', 'on', 'malformed', 'made', 'declined', 'blank'])
/** The names of models and of the places everyone has; a person's room is a fingerprint, never its id. */
const MODEL_WORD = /^(agent\.json|any-failure|(claude|gpt|gemini)-[a-z0-9.-]+)$/
const PLACE = /^(studio|stranger|chamber|dreaming|room-[0-9a-f]{12})$/
const RECORD_KEYS = {
  verify: ['checkedAt', 'error', 'failedChecks', 'maxAgeSec', 'ok', 'running', 'waiting'],
  git: ['lastCommitAt', 'readAt', 'repository', 'uncommitted'],
  commitQueue: ['failed', 'pending'],
  rhythm: ['houseFault', 'lastDate', 'lastOutcome', 'running', 'state'],
}

/** Every leaf of a health answer is a count, a time, a fixed word, true/false or null. */
function assertNoWords(body, recordDir) {
  assert.deepEqual(Object.keys(body.record).sort(), Object.keys(RECORD_KEYS).sort())
  for (const [group, keys] of Object.entries(RECORD_KEYS)) assert.deepEqual(Object.keys(body.record[group]).sort(), keys)
  assert.deepEqual(Object.keys(body.models).sort(), ['from', 'ok', 'places', 'spares'])
  assert.ok(Object.keys(body.models.places).length >= 4)
  for (const place of Object.keys(body.models.places)) assert.match(place, PLACE)
  const walk = (v, where) => {
    if (v === null || typeof v === 'boolean') return
    if (typeof v === 'number') return assert.ok(Number.isFinite(v), where)
    if (typeof v === 'string') {
      assert.ok(
        ISO_RE.test(v) || /^\d{4}-\d{2}-\d{2}$/.test(v) || ALLOWED_WORDS.has(v) || (where.startsWith('body.models.') && MODEL_WORD.test(v)),
        `${where} holds a string that is not a time, a date or a fixed word: ${v}`
      )
      return
    }
    assert.equal(typeof v, 'object', where)
    for (const [k, child] of Object.entries(v)) walk(child, `${where}.${k}`)
  }
  walk(body, 'body')
  const text = JSON.stringify(body).toLowerCase()
  for (const needle of [
    PERSON,
    ...PERSON.split(' '),
    ROOM,
    NOTE_TEXT,
    'saffron',
    TRANSCRIPT_TEXT,
    'carillon',
    WORK_TITLE,
    'velvet',
    'orrery',
    WORK_ID,
    SECRET_FILE,
    'marzipan',
    recordDir,
    path.basename(recordDir),
    'rooms/',
    '.jsonl',
    'manifest',
    'unlisted',
    'error:',
  ]) {
    assert.ok(!text.includes(needle.toLowerCase()), `health answer leaks "${needle}": ${text}`)
  }
}

/** Make the being's public doors open (no longer sheltered), committed so the record stays settled. */
function openDoors(recordDir) {
  const file = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(file, 'utf8'))
  agent.publicDoorsEnabled = true
  agent.lifecycle = { ...agent.lifecycle, stage: 'live', publicDoorsEnabled: true }
  fs.writeFileSync(file, `${JSON.stringify(agent, null, 2)}\n`)
}

/** Open a raw connection and send only the request line, so it can be finished after a stop began. */
async function partialGet(port, pathname, token) {
  const socket = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  let raw = ''
  socket.setEncoding('utf8')
  socket.on('data', (c) => {
    raw += c
  })
  const response = new Promise((resolve) => {
    socket.once('close', () => resolve(raw))
    socket.once('error', () => resolve(raw))
  })
  socket.write(`GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\n`)
  await sleep(30)
  return {
    response,
    finish() {
      socket.write(`${token ? `Authorization: Bearer ${token}\r\n` : ''}Content-Length: 0\r\n\r\n`)
    },
  }
}

function parseRaw(raw) {
  const [head, body = ''] = raw.split('\r\n\r\n')
  const status = Number(head.split('\r\n')[0].split(' ')[1])
  return { status, body: JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)) }
}

function writeLedger(recordDir, entries) {
  const file = path.join(recordDir, DAYS_FILE)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''))
}

function dayEntry(date, extra) {
  return {
    schema: 'practice-day/1',
    date,
    attempt: 1,
    trigger: 'clock',
    room: ROOM,
    model: 'stand-in',
    startedAt: `${date}T09:00:00.000Z`,
    endedAt: `${date}T09:01:00.000Z`,
    ...extra,
  }
}

async function turnRhythmOn(recordDir) {
  const out = []
  const code = await runPracticeRhythmCli(
    ['on', `--record=${recordDir}`, '--at=09:00', '--timezone=UTC', `--by=${PERSON}`, `--room=${ROOM}`],
    { out: (s) => out.push(s), err: (s) => out.push(s) }
  )
  assert.equal(code, 0, out.join('\n'))
  await drainGitQueues(recordDir)
}

// ── The plain answer is unchanged ──────────────────────────────────────────────────────────────

test('unauthenticated /health keeps its exact shape: running, sheltered, stopping; /healthz is unchanged', async (t) => {
  // Sheltered (a newborn is in gestation).
  const sheltered = freshBeing(t)
  const a = await startBrain(t, sheltered.recordDir)
  const gated = await fetch(`http://127.0.0.1:${a.port}/.well-known/spirit-mind.json`)
  assert.equal(gated.status, 403, 'the test being is sheltered')
  for (const token of [undefined, 'wrong-token-of-enough-length', ROOM_KEY]) {
    const h = await health(a.port, token)
    assert.equal(h.status, 200)
    assertShape(h.body, PLAIN_TYPES)
    assert.equal(h.body.ok, true)
    assert.equal(h.body.service, 'sol27-open-runtime')
  }
  for (const token of [undefined, ADMIN]) {
    const res = await fetch(`http://127.0.0.1:${a.port}/healthz`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, service: 'sol27-open-runtime' })
  }

  // Running with open doors.
  const open = freshBeing(t)
  openDoors(open.recordDir)
  const b = await startBrain(t, open.recordDir)
  assert.notEqual((await fetch(`http://127.0.0.1:${b.port}/.well-known/spirit-mind.json`)).status, 403)
  const plain = await health(b.port)
  assert.equal(plain.status, 200)
  assertShape(plain.body, PLAIN_TYPES)

  // Stopping: a turn in flight keeps the stop open while late requests arrive.
  const release = deferred()
  const started = deferred()
  const speakImpl = async () => {
    started.resolve()
    await release.promise
    return { reply: 'ok', modelId: 'stand-in', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
  }
  const stopping = freshBeing(t)
  openDoors(stopping.recordDir)
  const c = await startBrain(t, stopping.recordDir, { speakImpl })
  const turn = fetch(`http://127.0.0.1:${c.port}/api/owner/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ROOM_KEY}` },
    body: JSON.stringify({ room: ROOM, message: 'hello' }),
  })
  await started.promise
  const latePlain = await partialGet(c.port, '/health')
  const lateWrong = await partialGet(c.port, '/health', 'wrong-token-of-enough-length')
  const lateAdmin = await partialGet(c.port, '/health', ADMIN)
  const lateHealthz = await partialGet(c.port, '/healthz', ADMIN)
  const stop = stopBrainServer(c.server, { graceMs: 5000 })
  await sleep(30)
  for (const p of [latePlain, lateWrong, lateAdmin, lateHealthz]) p.finish()
  const plainStop = parseRaw(await latePlain.response)
  assert.equal(plainStop.status, 503)
  assertShape(plainStop.body, STOPPING_TYPES)
  assert.equal(plainStop.body.stopping, true)
  const wrongStop = parseRaw(await lateWrong.response)
  assertShape(wrongStop.body, STOPPING_TYPES)
  const adminStop = parseRaw(await lateAdmin.response)
  assert.equal(adminStop.status, 503, 'the record state never changes the status')
  assert.equal(typeof adminStop.body.record, 'object')
  const hz = parseRaw(await lateHealthz.response)
  assert.equal(hz.status, 200)
  assert.deepEqual(hz.body, { ok: true, service: 'sol27-open-runtime' })
  release.resolve()
  assert.equal((await turn).status, 200)
  assert.equal((await stop).clean, true)
})

test('a wrong or missing token gets the plain answer, not an error', async (t) => {
  const { recordDir } = freshBeing(t)
  const { port } = await startBrain(t, recordDir)
  for (const token of [undefined, '', 'short', 'wrong-token-of-enough-length', `${ADMIN}x`, ROOM_KEY]) {
    const h = await health(port, token)
    assert.equal(h.status, 200)
    assertShape(h.body, PLAIN_TYPES)
  }
  // An admin token shorter than the minimum is not an admin token.
  setEnv(t, 'SOL27_ADMIN_TOKEN', 'too-short')
  const h = await health(port, 'too-short')
  assertShape(h.body, PLAIN_TYPES)
})

// ── What the admin sees ────────────────────────────────────────────────────────────────────────

test('a newborn record: the first answer says no check has finished, then verifies true with a last commit', async (t) => {
  const { recordDir } = freshBeing(t)
  // Default freshness here, as in production.
  setEnv(t, 'SOL27_ADMIN_TOKEN', ADMIN)
  const server = createBrainServer({ recordDir })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => stopBrainServer(server, { graceMs: 2000 }))
  const port = server.address().port

  const first = await health(port, ADMIN)
  assert.equal(first.status, 200)
  assert.equal(first.body.ok, true)
  assert.equal(first.body.record.verify.ok, null)
  assert.equal(first.body.record.verify.checkedAt, null)
  assert.equal(first.body.record.verify.maxAgeSec, RECORD_CHECK_MAX_AGE_MS / 1000)

  const done = await waitRecord(port, (r) => r.verify.ok !== null, 'first check')
  const r = done.body.record
  assert.equal(r.verify.ok, true)
  assert.equal(r.verify.failedChecks, 0)
  assert.match(r.verify.checkedAt, ISO_RE)
  assert.equal(r.verify.error, false)
  assert.equal(r.git.repository, true)
  assert.equal(r.git.uncommitted, 0)
  assert.match(r.git.lastCommitAt, ISO_RE)
  const ct = Number(git(recordDir, ['log', '-1', '--format=%ct']).trim())
  assert.equal(r.git.lastCommitAt, new Date(ct * 1000).toISOString())
  assert.deepEqual(r.commitQueue, { pending: 0, failed: 0 })
  assert.deepEqual(r.rhythm, { state: 'absent', running: false, lastDate: null, lastOutcome: null, houseFault: null })
  assertNoWords(done.body, recordDir)

  // Within the cache period the same answer comes back (no new check).
  const again = await health(port, ADMIN)
  assert.equal(again.body.record.verify.checkedAt, r.verify.checkedAt)
})

test('a hand-made uncommitted file in a private room is counted, never named, and does not fail verify', async (t) => {
  const { recordDir } = freshBeing(t)
  fs.writeFileSync(path.join(recordDir, 'rooms', ROOM, SECRET_FILE), `${JSON.stringify({ text: NOTE_TEXT })}\n`)
  const { port } = await startBrain(t, recordDir)
  const h = await waitRecord(port, (r) => r.git.uncommitted === 1, 'uncommitted counted')
  assert.equal(h.status, 200)
  const r = h.body.record
  assert.notEqual(r.verify.ok, false, 'an uncommitted file is not reported as a record that fails verify')
  assert.equal(r.verify.waiting, true)
  assertNoWords(h.body, recordDir)
  // Excluded paths (the disposable index, public transcripts) are not record files.
  fs.mkdirSync(path.join(recordDir, 'rooms', 'stranger', 'transcripts'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'rooms', 'stranger', 'transcripts', '2026-12-18.jsonl'), '{}\n')
  const h2 = await waitRecord(port, (r2) => r2.git.readAt > r.git.readAt, 'facts read again')
  assert.equal(h2.body.record.git.uncommitted, 1)
})

test('a record that fails verify reports false with a failed count, and /health still answers 200', async (t) => {
  const { recordDir } = freshBeing(t)
  // A committed file the manifest does not list, with a name that must not leak through the check's details.
  fs.writeFileSync(path.join(recordDir, 'rooms', ROOM, SECRET_FILE), `${JSON.stringify({ text: NOTE_TEXT })}\n`)
  // And a hashed file changed after the seal.
  fs.appendFileSync(path.join(recordDir, 'self', 'page.md'), '\nA line added outside the format.\n')
  git(recordDir, ['add', '-A', '--', 'rooms', 'self'])
  git(recordDir, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'outside change'])
  const { port } = await startBrain(t, recordDir)
  const h = await waitRecord(port, (r) => r.verify.ok !== null, 'check finished')
  assert.equal(h.status, 200)
  assert.equal(h.body.ok, true)
  assert.equal(h.body.record.verify.ok, false)
  assert.ok(h.body.record.verify.failedChecks >= 1)
  assert.equal(h.body.record.git.uncommitted, 0)
  assertNoWords(h.body, recordDir)
  // The plain answer is untouched by the record's state.
  const plain = await health(port)
  assert.equal(plain.status, 200)
  assertShape(plain.body, PLAIN_TYPES)
  // And nothing refuses work: an owner turn still runs.
  const res = await fetch(`http://127.0.0.1:${port}/api/manifest`, { headers: { authorization: `Bearer ${ADMIN}` } })
  assert.equal(res.status, 200)
})

// ── It must not lie under ordinary use ─────────────────────────────────────────────────────────

test('a line appended and a commit queued mid-turn never flip verifies to false', async (t) => {
  const { recordDir } = freshBeing(t)
  const { port } = await startBrain(t, recordDir)
  await waitRecord(port, (r) => r.verify.ok === true, 'settled answer')

  // A slow git operation holds the queue, as a commit in progress would.
  const hold = deferred()
  const held = enqueueGitOp(recordDir, () => hold.promise)
  // A turn appends a transcript line and queues its memory commit behind it.
  const transcript = path.join(recordDir, 'rooms', ROOM, 'transcripts', '2026-12-18.jsonl')
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  fs.appendFileSync(transcript, `${JSON.stringify({ role: 'user', text: TRANSCRIPT_TEXT })}\n`)
  noteRoomWrite(recordDir, ROOM, transcript)
  const commit = commitRoomMemory(recordDir, ROOM)

  let sawWaiting = false
  let sawPending = false
  const deadline = Date.now() + 600
  try {
    while (Date.now() < deadline) {
      const h = await health(port, ADMIN)
      assert.equal(h.status, 200)
      assert.equal(h.body.record.verify.ok, true, `mid-commit answer must keep the last settled result: ${h.text}`)
      sawWaiting ||= h.body.record.verify.waiting
      sawPending ||= h.body.record.commitQueue.pending >= 1
      assertNoWords(h.body, recordDir)
      await sleep(15)
    }
  } catch (err) {
    hold.resolve() // let the queue drain so cleanup does not hang on a failed assertion
    throw err
  }
  assert.ok(sawWaiting, 'a due check waits while the record is not settled')
  assert.ok(sawPending, 'the queued commit shows in the queue count')

  const releasedAt = new Date().toISOString()
  hold.resolve()
  await held
  assert.ok(await commit, 'the memory commit landed')
  const after = await waitRecord(port, (r) => r.verify.checkedAt > releasedAt && !r.verify.waiting, 'check after the commit')
  assert.equal(after.body.record.verify.ok, true)
  assert.equal(after.body.record.git.uncommitted, 0)
  assert.equal(after.body.record.commitQueue.pending, 0)
})

test('a check that overlapped a write is thrown away, not reported', async (t) => {
  const { recordDir } = freshBeing(t)
  const notes = path.join(recordDir, 'rooms', ROOM, 'notes.jsonl')
  let calls = 0
  // The first check runs while a turn appends a note (and then commits it), so what it read was
  // half-written: the real verifier says false. The mirror must not report that answer.
  const check = async (dir, signal) => {
    calls++
    if (calls === 1) {
      fs.appendFileSync(notes, `${JSON.stringify({ text: NOTE_TEXT })}\n`)
      const res = await checkRecordInChild(dir, signal)
      assert.equal(res.ok, false, 'the real verifier sees the half-written record')
      return res
    }
    if (calls === 2) {
      // Second attempt: another turn appends and commits while the check runs (HEAD moves). The
      // answer is forced to false so that reporting it would show.
      await checkRecordInChild(dir, signal)
      fs.appendFileSync(notes, `${JSON.stringify({ text: 'second line' })}\n`)
      noteRoomWrite(dir, ROOM, notes)
      await commitRoomMemory(dir, ROOM)
      return { ok: false, checks: 10, failed: 1 }
    }
    return checkRecordInChild(dir, signal)
  }
  const { port } = await startBrain(t, recordDir, { recordHealth: { check } })
  const first = await waitRecord(port, (r) => r.verify.waiting && calls >= 1 && !r.verify.running, 'first check discarded')
  assert.equal(first.body.record.verify.ok, null, 'a check that overlapped a write is not reported')
  assert.equal(first.body.record.git.uncommitted, 1)

  // Commit the note as the turn's end would; the next check runs, overlaps a commit, and is discarded too.
  noteRoomWrite(recordDir, ROOM, notes)
  assert.ok(await commitRoomMemory(recordDir, ROOM))
  await waitRecord(port, () => calls >= 2, 'second check ran')
  await drainGitQueues(recordDir)
  const settled = await waitRecord(port, (r) => r.verify.ok !== null, 'a settled check')
  assert.equal(settled.body.record.verify.ok, true, `only a settled answer is reported: ${settled.text}`)
  assert.ok(calls >= 3)
})

// ── It must not hurt the house ─────────────────────────────────────────────────────────────────

test('a probe during a slow check returns at once, and a stop kills the check', async (t) => {
  const { recordDir } = freshBeing(t)
  const started = deferred()
  const release = deferred()
  let aborted = false
  const check = (dir, signal) => {
    started.resolve()
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('aborted'))
      })
      release.promise.then(() => checkRecordInChild(dir, signal).then(resolve, reject))
    })
  }
  const { server, port } = await startBrain(t, recordDir, { recordHealth: { check } })
  await health(port, ADMIN)
  await started.promise
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    const h = await health(port, ADMIN)
    const ms = performance.now() - t0
    assert.ok(ms < 250, `probe took ${ms}ms during a slow check`)
    assert.equal(h.body.record.verify.running, true)
    assert.equal(h.body.record.verify.ok, null)
  }
  const t0 = performance.now()
  const res = await stopBrainServer(server, { graceMs: 5000 })
  assert.ok(performance.now() - t0 < 2000, 'the stop does not wait for a slow check')
  assert.equal(res.clean, true)
  assert.equal(aborted, true)
  release.resolve()
})

test('a check that cannot run is reported as an error, keeping ok unknown', async (t) => {
  const { recordDir } = freshBeing(t)
  const check = async () => {
    throw new Error(`could not run in ${recordDir}`)
  }
  const { port } = await startBrain(t, recordDir, { recordHealth: { check } })
  const h = await waitRecord(port, (r) => r.verify.error, 'error reported')
  assert.equal(h.body.record.verify.ok, null)
  assertNoWords(h.body, recordDir)
})

// ── The practice rhythm ────────────────────────────────────────────────────────────────────────

test('rhythm state and the last day: made, declined, blank, house fault; never a work id', async (t) => {
  const { recordDir } = freshBeing(t)
  const { port } = await startBrain(t, recordDir)
  const rhythmOf = async () => {
    const h = await health(port, ADMIN)
    assertNoWords(h.body, recordDir)
    return h.body.record.rhythm
  }
  assert.equal((await rhythmOf()).state, 'absent')

  await turnRhythmOn(recordDir)
  assert.deepEqual(await rhythmOf(), { state: 'on', running: false, lastDate: null, lastOutcome: null, houseFault: null })

  writeLedger(recordDir, [dayEntry('2026-12-17', { outcome: 'blank' }), dayEntry('2026-12-18', { outcome: 'made', workId: WORK_ID })])
  assert.deepEqual(await rhythmOf(), { state: 'on', running: false, lastDate: '2026-12-18', lastOutcome: 'made', houseFault: false })

  writeLedger(recordDir, [dayEntry('2026-12-18', { outcome: 'declined' })])
  assert.equal((await rhythmOf()).lastOutcome, 'declined')

  writeLedger(recordDir, [dayEntry('2026-12-18', { outcome: 'blank' })])
  assert.equal((await rhythmOf()).lastOutcome, 'blank')

  writeLedger(recordDir, [dayEntry('2026-12-18', { houseFault: 'provider_error' })])
  assert.deepEqual(await rhythmOf(), { state: 'on', running: false, lastDate: '2026-12-18', lastOutcome: null, houseFault: true })

  writeLedger(recordDir, [
    dayEntry('2026-12-18', { houseFault: 'turn_error' }),
    dayEntry('2026-12-18', { attempt: 2, outcome: 'made', workId: WORK_ID, houseFaultAfterWork: 'stopped' }),
  ])
  assert.deepEqual(await rhythmOf(), { state: 'on', running: false, lastDate: '2026-12-18', lastOutcome: 'made', houseFault: true })

  // A date that is not a date (a hand edit) is never echoed.
  writeLedger(recordDir, [dayEntry('2026-12-18', { outcome: 'blank' }), dayEntry(`${PERSON} day`, { outcome: 'made' })])
  assert.equal((await rhythmOf()).lastDate, '2026-12-18')

  // A run in flight (a live lock holder, here another live process on this machine).
  fs.mkdirSync(path.join(recordDir, '.cache'), { recursive: true })
  fs.writeFileSync(
    path.join(recordDir, LOCK_FILE),
    `${JSON.stringify({ pid: process.ppid, host: os.hostname(), startedAt: new Date().toISOString(), processStartedAt: 'x', token: 't' })}\n`
  )
  assert.equal((await rhythmOf()).running, true)
  fs.rmSync(path.join(recordDir, LOCK_FILE))

  // Off, and malformed (whose reason would name a room): fixed words only, no last day.
  const file = path.join(recordDir, RHYTHM_FILE)
  const on = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...on, enabled: false }))
  assert.deepEqual(await rhythmOf(), { state: 'off', running: false, lastDate: null, lastOutcome: null, houseFault: null })
  fs.writeFileSync(file, JSON.stringify({ ...on, room: `${ROOM}-unknown-room` }))
  assert.equal((await rhythmOf()).state, 'malformed')
  fs.writeFileSync(file, '{ not json')
  assert.equal((await rhythmOf()).state, 'malformed')
})

// ── No words from any room ─────────────────────────────────────────────────────────────────────

test('leak test: room id, person name, note, transcript, work title and id, file names never appear', async (t) => {
  const { recordDir } = freshBeing(t)
  await turnRhythmOn(recordDir)
  // Committed through the memory commit: a transcript, a note, a work and a made day.
  const roomDir = path.join(recordDir, 'rooms', ROOM)
  const transcript = path.join(roomDir, 'transcripts', '2026-12-18.jsonl')
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  fs.appendFileSync(transcript, `${JSON.stringify({ role: 'user', speaker: PERSON, text: TRANSCRIPT_TEXT })}\n`)
  fs.appendFileSync(path.join(roomDir, 'notes.jsonl'), `${JSON.stringify({ id: 'note-1', text: NOTE_TEXT })}\n`)
  const work = { id: WORK_ID, title: WORK_TITLE, kind: 'writing', date: '2026-12-18', written_by: 'self', ratified: false, text: NOTE_TEXT }
  fs.mkdirSync(path.join(recordDir, 'works', 'new'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'works', 'new', `${WORK_ID}.json`), JSON.stringify(work))
  fs.appendFileSync(path.join(recordDir, 'works', 'works.jsonl'), `${JSON.stringify(work)}\n`)
  writeLedger(recordDir, [dayEntry('2026-12-18', { outcome: 'made', workId: WORK_ID })])
  for (const f of [transcript, path.join(roomDir, 'notes.jsonl'), path.join(recordDir, 'works', 'new', `${WORK_ID}.json`), path.join(recordDir, 'works', 'works.jsonl'), path.join(recordDir, DAYS_FILE)]) {
    noteRoomWrite(recordDir, ROOM, f)
  }
  assert.ok(await commitRoomMemory(recordDir, ROOM))

  const { port } = await startBrain(t, recordDir)
  const clean = await waitRecord(port, (r) => r.verify.ok !== null, 'check finished')
  assert.equal(clean.body.record.verify.ok, true, clean.text)
  assert.equal(clean.body.record.rhythm.lastOutcome, 'made')
  assertNoWords(clean.body, recordDir)

  // Uncommitted, then committed outside the format (so the check fails and its details name the file).
  fs.writeFileSync(path.join(roomDir, SECRET_FILE), `${JSON.stringify({ text: TRANSCRIPT_TEXT })}\n`)
  const dirty = await waitRecord(port, (r) => r.git.uncommitted === 1, 'uncommitted')
  assertNoWords(dirty.body, recordDir)
  git(recordDir, ['add', '--', `rooms/${ROOM}/${SECRET_FILE}`])
  git(recordDir, ['-c', `user.name=${PERSON}`, '-c', 'user.email=z@example.invalid', 'commit', '-q', '-m', `${PERSON}: ${NOTE_TEXT}`])
  const failing = await waitRecord(port, (r) => r.verify.ok === false, 'check fails')
  assertNoWords(failing.body, recordDir)
})

// ── Records that are not quite records ─────────────────────────────────────────────────────────

test('a record directory that is not a Git repository answers without throwing', async (t) => {
  const { recordDir, out } = freshBeing(t)
  fs.rmSync(path.join(recordDir, '.git'), { recursive: true, force: true })
  const { port } = await startBrain(t, recordDir)
  const h = await waitRecord(port, (r) => r.verify.ok !== null, 'check finished')
  assert.equal(h.status, 200)
  const r = h.body.record
  assert.equal(r.git.repository, false)
  assert.equal(r.git.lastCommitAt, null)
  assert.equal(r.git.uncommitted, null)
  assert.equal(r.verify.ok, true)
  assert.equal(r.rhythm.state, 'absent')
  assertNoWords(h.body, recordDir)

  // Not a record at all: an empty directory.
  const empty = path.join(out, 'empty-dir')
  fs.mkdirSync(empty)
  const e = await startBrain(t, empty)
  const eh = await waitRecord(e.port, (r2) => r2.verify.ok !== null, 'check finished on an empty directory')
  assert.equal(eh.status, 200)
  assert.equal(eh.body.record.verify.ok, false)
  assert.equal(eh.body.record.git.repository, false)
  assert.equal(eh.body.record.rhythm.state, 'absent')
})
