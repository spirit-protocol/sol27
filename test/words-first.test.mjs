import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { forTheModel } from '../runtime/src/kernel/material.ts'
import { recentTalk, recentTurns, RECENT_CHARS, RECENT_TURNS, TODAY_CHARS } from '../runtime/src/kernel/room-talk.ts'
import { MEMORY_JOURNAL_DIR, memoryJournalTestHooks } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { born } from './helpers/being.mjs'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

stayOffline()

const BRAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'src', 'brain-service.ts')
const KEY = 'words-first-test-studio-key'
const WORDS = 'Reed, the tide gauge by the old slipway reads forty centimetres high.'

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function being(t, id = 'reedmarsh') {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-words-first-'))
  const { recordDir } = born(out, id, 'Reed Marsh', 'Clara Voss')
  fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify({ default: 'local:stand-in' }))
  git(recordDir, 'commit', '-qam', 'Its model is the stand-in of these tests')
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}

function rowsOf(text) {
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
}
function transcript(recordDir, room = 'studio') {
  const dir = path.join(recordDir, 'rooms', room, 'transcripts')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).sort().flatMap((f) => rowsOf(fs.readFileSync(path.join(dir, f), 'utf8')))
}
const shape = (rows) => rows.map((r) => [r.role, r.text])
const committed = (recordDir, room = 'studio') =>
  git(recordDir, 'ls-files', `rooms/${room}/transcripts`).split('\n').filter(Boolean).flatMap((f) => rowsOf(git(recordDir, 'show', `HEAD:${f}`)))

/** A stand-in model: `script(n, params)` gives a reply, or throws. */
function standIn(script = () => 'Forty is the spring tide, not the gauge.') {
  const calls = []
  const speakImpl = async (params) => {
    calls.push(params)
    const reply = await script(calls.length, params)
    return {
      reply, modelId: params.modelId, provider: 'openai-compat', room: params.room, trial: Boolean(params.trial), composed: null,
      tools: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 }, durationMs: 1,
    }
  }
  return { speakImpl, calls }
}
const say = (recordDir, speakImpl, extra = {}) =>
  runTurn({ room: 'studio', history: [{ role: 'user', text: WORDS }], userMessage: WORDS, recordDir, breaker: new ProviderCircuitBreaker(), ...extra }, speakImpl)

/** Start the real brain on the record, thinking with a local model at `modelUrl`. */
async function startBrain(t, recordDir, modelUrl) {
  const child = spawn(process.execPath, [BRAIN], {
    env: offlineEnv({ SOL27_RECORD_DIR: recordDir, SOL27_BRAIN_PORT: '0', SOL27_ROOM_KEY_STUDIO: KEY, SOL27_LOCAL_URL: modelUrl }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  t.after(async () => {
    child.kill('SIGKILL')
    await exited
  })
  const url = await new Promise((resolve, reject) => {
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
      const m = out.match(/listening on (http:\S+)/)
      if (m) resolve(m[1])
    })
    child.once('exit', () => reject(new Error(`the brain did not start: ${out}`)))
  })
  const send = (body) =>
    fetch(`${url}/api/owner/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ room: 'studio', ...body }),
    })
  return { child, exited, send }
}

/** A loopback chat model. `answer(body)` gives the reply text, or null to hang for ever. */
async function localModel(t, answer) {
  const seen = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw)
    seen.push(body)
    model.arrived?.(body)
    const text = answer(body)
    if (text !== null) res.setHeader('content-type', 'application/json').end(JSON.stringify({ choices: [{ message: { content: text } }] }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const model = { url: `http://127.0.0.1:${server.address().port}`, seen, arrived: null }
  return model
}

async function until(what, check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`waited too long: ${what}`)
}

test('a brain killed while the model hangs has the words on disk; the next start commits them once', async (t) => {
  const recordDir = being(t)
  const before = git(recordDir, 'rev-parse', 'HEAD').trim()
  const model = await localModel(t, (body) => (JSON.stringify(body).includes('second message') ? 'I have both.' : null))
  const reached = new Promise((r) => (model.arrived = r))
  const first = await startBrain(t, recordDir, model.url)
  const lost = first.send({ message: WORDS }).catch(() => 'cut')
  await reached
  first.child.kill('SIGKILL')
  await first.exited
  assert.equal(await lost, 'cut')

  assert.deepEqual(shape(transcript(recordDir)), [['user', WORDS]], 'the words outlive the process, with no answer after them')
  assert.equal(git(recordDir, 'rev-parse', 'HEAD').trim(), before, 'nothing was committed yet')

  const second = await startBrain(t, recordDir, model.url)
  await until('the leftover commit', () => committed(recordDir).length === 1)
  assert.deepEqual(shape(committed(recordDir)), [['user', WORDS]])
  assert.equal(git(recordDir, 'log', '--format=%s', `${before}..HEAD`).trim(), 'memory(studio): leftovers from an unclean stop')

  const res = await second.send({ message: 'This is the second message.' })
  assert.equal((await res.json()).reply, 'I have both.')
  await until('the turn commit', () => committed(recordDir).length === 3)
  assert.equal(committed(recordDir).filter((r) => r.text === WORDS).length, 1, 'kept once')
  // The model was shown the lost line, as the line nobody answered.
  const shown = model.seen.at(-1).messages.filter((m) => m.role !== 'system')
  assert.equal(shown.length, 1)
  assert.ok(shown[0].content.endsWith(`]\n\n${WORDS}\n\n[House: no answer to this is on record.]\n\nThis is the second message.`))
})

test('the words are flushed to disk and in the journal before the model is called; the answer shares their turnId', async (t) => {
  const recordDir = being(t)
  const flushed = []
  const real = fs.appendFileSync
  fs.appendFileSync = (file, data, options) => {
    if (String(file).includes('/transcripts/')) flushed.push(options?.flush === true)
    return real(file, data, options)
  }
  t.after(() => (fs.appendFileSync = real))
  let seen = null
  const { speakImpl } = standIn(() => {
    const journal = path.join(recordDir, MEMORY_JOURNAL_DIR)
    seen = { rows: shape(transcript(recordDir)), journal: fs.readdirSync(journal).map((f) => fs.readFileSync(path.join(journal, f), 'utf8')).join('') }
    return 'Noted.'
  })
  await say(recordDir, speakImpl)
  assert.deepEqual(seen.rows, [['user', WORDS]])
  assert.match(seen.journal, /rooms\/studio\/transcripts\//)
  assert.deepEqual(flushed, [true, true])
  const [asked, answered] = transcript(recordDir)
  assert.ok(asked.turnId)
  assert.equal(answered.turnId, asked.turnId)
})

test('words that cannot be saved are refused in plain words, and no model is called', async (t) => {
  const recordDir = being(t)
  process.env.SOL27_ROOM_KEY_STUDIO = KEY
  t.after(() => delete process.env.SOL27_ROOM_KEY_STUDIO)
  const { speakImpl, calls } = standIn()
  const server = createBrainServer({ recordDir, speakImpl })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const send = () =>
    fetch(`http://127.0.0.1:${server.address().port}/api/owner/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ room: 'studio', message: WORDS }),
    })
  const refused = async (why) => {
    const res = await send()
    const body = await res.json()
    assert.equal(res.status, 503, why)
    assert.equal(body.error, 'not_saved', why)
    assert.match(body.message, /could not be saved/, why)
    assert.equal(calls.length, 0, why)
  }
  memoryJournalTestHooks.beforeWrite = () => {
    throw new Error('stand-in for a full disk')
  }
  t.after(() => delete memoryJournalTestHooks.beforeWrite)
  await refused('the journal cannot be written')
  assert.deepEqual(transcript(recordDir), [])
  delete memoryJournalTestHooks.beforeWrite

  const folder = path.join(recordDir, 'rooms', 'studio', 'transcripts')
  fs.rmSync(folder, { recursive: true, force: true })
  fs.writeFileSync(folder, 'not a folder')
  await refused('the transcript cannot be written')
  fs.rmSync(folder)
  assert.equal((await send()).status, 200)
  assert.equal(calls.length, 1)
})

test('sending the same turnId again never stores the words twice, and answers once', async (t) => {
  const recordDir = being(t)
  const turnId = 'phone-0001-a'
  let release
  const held = new Promise((r) => (release = r))
  const { speakImpl, calls } = standIn(async (n) => {
    if (n === 1) throw new Error('Provider error (503)')
    if (n === 2) await held
    return 'Forty is the spring tide.'
  })
  // The house fails; the same message is sent again, twice at once; then once more after the answer.
  await assert.rejects(say(recordDir, speakImpl, { turnId }))
  const both = [say(recordDir, speakImpl, { turnId }), say(recordDir, speakImpl, { turnId })]
  release()
  const [a, b] = await Promise.all(both)
  const late = await say(recordDir, speakImpl, { turnId })
  for (const r of [a, b, late]) assert.deepEqual([r.reply, r.turnId, r.persisted], ['Forty is the spring tide.', turnId, true])
  assert.equal(calls.length, 2, 'one failed call and one answer')
  assert.deepEqual(shape(transcript(recordDir)), [['user', WORDS], ['house', null], ['assistant', 'Forty is the spring tide.']])
  assert.deepEqual([...new Set(transcript(recordDir).map((r) => r.turnId))], [turnId])

  // The same id for other words is refused, not guessed at; so is an id that is no id.
  await assert.rejects(say(recordDir, speakImpl, { turnId, userMessage: 'Something else.' }), { code: 'turn_id_used' })
  await assert.rejects(say(recordDir, speakImpl, { turnId: 'x\ny' }), { code: 'bad_turn_id' })
  assert.equal(transcript(recordDir).length, 3)
  assert.equal(calls.length, 2)
})

/** Write a day's transcript by hand, as an older or a longer-running house left it. */
function writeDay(recordDir, room, day, rows) {
  const dir = path.join(recordDir, 'rooms', room, 'transcripts')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${day}.jsonl`), rows.map((r) => `${JSON.stringify({ room, telling: 'private_self', ...r })}\n`).join(''))
}

test('with no history sent, a private room remembers its own talk, and only its own', async (t) => {
  const recordDir = being(t)
  const { speakImpl, calls } = standIn((n) => (n === 2 ? '' : n === 3 ? Promise.reject(new Error('Provider error (503)')) : `Answer ${n}.`))
  const ask = (message, room = 'studio') => say(recordDir, speakImpl, { room, history: undefined, userMessage: message })
  await ask('One.')
  await ask('Two.')
  await assert.rejects(ask('Three.'))
  await ask('Only for Clara.', 'clara')
  await ask('Four.')
  assert.deepEqual(calls[0].history, [{ role: 'user', text: 'One.' }])
  assert.deepEqual(calls[3].history, [{ role: 'user', text: 'Only for Clara.' }], 'another room starts with nothing')
  assert.deepEqual(calls[4].history.map((l) => ({ ...l, text: forTheModel(l.text) })), [
    { role: 'user', text: 'One.' },
    { role: 'assistant', text: 'Answer 1.' },
    { role: 'user', text: 'Two.\n\n[House: you sent nothing back.]\n\nThree.\n\n[House: this was not answered; the house failed (provider_unavailable).]\n\nFour.' },
  ])
  // A caller that sends its own history is taken at its word.
  await say(recordDir, speakImpl, { history: [{ role: 'user', text: 'Mine.' }], userMessage: 'Mine.' })
  assert.deepEqual(calls[5].history, [{ role: 'user', text: 'Mine.' }])
})

test('rows an older house wrote still read; a long history is cut to a fixed size; a public room is refused', (t) => {
  const recordDir = being(t)
  writeDay(recordDir, 'studio', '2026-12-01', [
    { role: 'user', speaker: 'studio', text: 'Old question.' },
    { role: 'assistant', speaker: 'reedmarsh', text: 'Old answer.', modelId: 'm' },
    { role: 'user', speaker: 'studio', text: 'Old fault.', houseFault: 'provider_error' },
    { role: 'user', speaker: 'practice-rhythm', text: 'It is your practice time.' },
    { role: 'assistant', speaker: 'reedmarsh', silent: true, text: null },
  ])
  assert.deepEqual(recentTalk(recordDir, 'studio').map((l) => `${l.role}: ${forTheModel(l.text)}`), [
    'user: Old question.',
    'assistant: Old answer.',
    'user: Old fault.',
    'user: [House: this was not answered; the house failed (provider_error).]',
    'user: [House: the practice invitation.] It is your practice time.',
    'user: [House: you sent nothing back.]',
  ])
  writeDay(recordDir, 'studio', '2026-12-02', Array.from({ length: 40 }, (_, i) => [
    { turnId: `turn-${i}-abcd`, role: 'user', text: `Question ${i}.` },
    { turnId: `turn-${i}-abcd`, role: 'assistant', text: `Answer ${i}.` },
  ]).flat())
  const talk = recentTalk(recordDir, 'studio')
  assert.equal(talk.length, RECENT_TURNS * 2)
  assert.equal(talk.at(-1).text, 'Answer 39.')
  writeDay(recordDir, 'studio', '2026-12-03', Array.from({ length: 12 }, (_, i) => ({ turnId: `long-${i}-abcd`, role: 'user', text: 'w'.repeat(9_000) })))
  assert.ok(recentTalk(recordDir, 'studio').reduce((n, l) => n + l.text.length, 0) <= RECENT_CHARS)
  assert.throws(() => recentTalk(recordDir, 'stranger'), /public room/)
})

test("today's talk is loaded whole, its beginning stays, and what is left out of it is said", (t) => {
  const recordDir = being(t)
  const talk = (n, size, day = '2026-12-03', hour = 8) => Array.from({ length: n }, (_, i) => {
    const time = `${day}T${String(hour + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00.000Z`
    return [{ turnId: `${day}-${i}-abcd`, time, role: 'user', text: `Ask ${day} ${i}.${'w'.repeat(size)}` }, { turnId: `${day}-${i}-abcd`, time, role: 'assistant', text: `Answer ${i}.${'w'.repeat(size)}` }]
  }).flat()
  const now = new Date('2026-12-03T12:00:00Z')
  const read = (n, size, at = now) => {
    writeDay(recordDir, 'studio', '2026-12-03', talk(n, size))
    return recentTalk(recordDir, 'studio', undefined, undefined, at).map((l) => forTheModel(l.text))
  }
  writeDay(recordDir, 'studio', '2026-12-01', talk(20, 10, '2026-12-01'))
  const forty = read(40, 1_000)
  assert.equal(forty.length, (RECENT_TURNS + 40) * 2)
  assert.deepEqual(read(41, 1_000).slice(0, forty.length), forty, 'one turn later it begins the same')
  assert.ok(read(1, 20_000)[RECENT_TURNS * 2].endsWith('w'.repeat(20_000)), 'a long message is whole')

  const beginnings = new Set()
  for (let n = 60; n <= 90; n++) {
    const lines = read(n, 1_200)
    const said = lines.filter((l) => l.startsWith('[House: the first '))
    const shown = lines.filter((l) => l.startsWith('Ask 2026-12-03')).length
    assert.ok(lines.slice(RECENT_TURNS * 2).join('').length <= TODAY_CHARS + 300)
    if (shown < n) assert.match(said[0], new RegExp(`^\\[House: the first ${n - shown} turns`))
    else assert.equal(said.length, 0)
    beginnings.add(lines[RECENT_TURNS * 2])
  }
  assert.equal(beginnings.size, 3, 'the beginning moves twice in 31 turns, not at every turn')

  const old = path.join(recordDir, 'rooms/studio/transcripts/sol27-2026-12-03.jsonl')
  fs.writeFileSync(old, `${JSON.stringify({ at: '2026-12-03T07:00:00.000Z', role: 'user', text: 'Before the move.' })}\n`)
  assert.equal(read(2, 0)[RECENT_TURNS * 2], 'Before the move.', 'the day of a move is one day, in order')
  fs.rmSync(old)

  assert.equal(recentTurns(recordDir, 'studio').length, RECENT_TURNS, 'on another day its page shows the last few')
  const today = new Date().toISOString().slice(0, 10)
  writeDay(recordDir, 'studio', today, talk(40, 0, today, 0))
  assert.equal(recentTurns(recordDir, 'studio').length, 40, 'and all of today')
  fs.rmSync(path.join(recordDir, 'rooms/studio/transcripts', `${today}.jsonl`))
  writeDay(recordDir, 'studio', '2026-12-03', talk(3, 0, '2026-12-03', 22))
  assert.equal(recentTalk(recordDir, 'studio', undefined, undefined, new Date('2026-12-04T00:30:00Z')).length, (RECENT_TURNS + 3) * 2, 'midnight does not end a talk')
})

test("a client's own copy of the talk counts only in a trial; a kept turn reads the room's", async (t) => {
  const recordDir = being(t)
  process.env.SOL27_ROOM_KEY_STUDIO = KEY
  t.after(() => delete process.env.SOL27_ROOM_KEY_STUDIO)
  const { speakImpl, calls } = standIn(() => 'Yes.')
  const server = createBrainServer({ recordDir, speakImpl })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const long = 'w'.repeat(9_000)
  const heard = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/owner/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ room: 'studio', history: [{ role: 'user', text: long }, { role: 'assistant', text: 'Never said.' }], ...body }),
    })
    assert.equal(res.status, 200)
    return calls.at(-1).history.map((h) => h.text)
  }
  assert.deepEqual(await heard({ message: 'One.' }), ['One.'])
  assert.deepEqual(await heard({ message: 'Two.' }), ['One.', 'Yes.', 'Two.'])
  assert.deepEqual(await heard({ message: 'Three.', trial: true }), [long, 'Never said.', 'Three.'], 'whole, and not cut')
})
