import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { runDreamCli } from '../runtime/scripts/dream.ts'
import { runPracticeRhythmCli } from '../runtime/scripts/practice-rhythm.ts'
import { runStopCli } from '../runtime/scripts/stop.ts'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { createDreaming, DREAMS_FILE } from '../runtime/src/kernel/dreaming.ts'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { initHouse } from '../runtime/src/kernel/house.ts'
import { backupHouse, restoreHouse } from '../runtime/src/kernel/house-backup.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { createPracticeRhythm, DAYS_FILE } from '../runtime/src/kernel/practice-rhythm.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { HouseStopped, isStopped, STOP_FILE } from '../runtime/src/kernel/stop.ts'
import { commitRoomMemory, runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

stayOffline()

const STOP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'scripts', 'stop.ts')
const KEY = 'stop-test-studio-key'
const WORDS = 'Reed, is the slipway open today?'
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const silentIo = { out() {}, err() {} }

/** A house with a newborn in it, its public doors open. */
function house(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-stop-')))
  assert.equal(birthBeing({
    agentId: 'reedmarsh',
    displayName: 'Reed Marsh',
    outDir: root,
    coCreatorName: 'Clara Voss',
    coCreatorConsent: '2026-12-26: Consenting to a stop test being.',
  }).ok, true)
  const home = path.join(root, 'home')
  initHouse(home)
  const recordDir = path.join(home, 'record')
  closeSharedDb(path.join(root, 'reedmarsh-record'))
  fs.rmSync(recordDir, { recursive: true, force: true })
  fs.renameSync(path.join(root, 'reedmarsh-record'), recordDir)
  const agentPath = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'))
  agent.publicDoorsEnabled = true
  agent.operatingState = 'active'
  agent.lifecycle = { ...agent.lifecycle, stage: 'active', publicDoorsEnabled: true }
  fs.writeFileSync(agentPath, `${JSON.stringify(agent, null, 2)}\n`)
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, home, recordDir }
}

const stopFile = (recordDir) => JSON.parse(fs.readFileSync(path.join(recordDir, STOP_FILE), 'utf8'))
/** As the command writes it, from inside a running turn. */
const pull = (recordDir) => fs.writeFileSync(path.join(recordDir, STOP_FILE), '{"stopped":true,"at":"2026-12-26T10:00:00.000Z","by":"Clara Voss"}\n')

function talk(recordDir) {
  const dir = path.join(recordDir, 'rooms', 'studio', 'transcripts')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).sort()
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    .map((r) => [r.role, r.text ?? r.houseFault ?? null])
}

/** A stand-in model that counts its calls. */
function standIn(reply = async () => 'It is open.') {
  const calls = []
  return {
    calls,
    speakImpl: async (p) => {
      calls.push(p)
      return { reply: await reply(p), modelId: p.modelId, provider: 'openai-compat', room: p.room, trial: false, composed: null, tools: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 }, durationMs: 1 }
    },
  }
}

test('stop and resume are written to the record, committed, and hold in a copy and in a restore', async (t) => {
  const { root, home, recordDir } = house(t)
  const run = (...args) => {
    const r = spawnSync(process.execPath, [STOP_SCRIPT, ...args], { encoding: 'utf8', env: offlineEnv({ SOL27_HOUSE: '', SOL27_RECORD_DIR: '' }) })
    return { code: r.status, text: r.stdout + r.stderr }
  }
  // Nobody named, or no house named: nothing happens.
  assert.equal(run('stop', `--house=${home}`).code, 2)
  assert.equal(run('stop', '--by=Clara Voss').code, 2)
  assert.equal(isStopped(recordDir), false)

  // Broken secrets do not get in the way of a stop.
  fs.chmodSync(path.join(home, 'secrets.env'), 0o644)
  const stopped = run('stop', `--house=${home}`, '--by=Clara Voss', '--why=The tide gauge is being repaired.')
  assert.equal(stopped.code, 0, stopped.text)
  assert.match(stopped.text, /^Stopped\. No model is called/)
  fs.chmodSync(path.join(home, 'secrets.env'), 0o600)
  assert.equal(isStopped(recordDir), true)
  const { at, ...said } = stopFile(recordDir)
  assert.deepEqual(said, { stopped: true, by: 'Clara Voss', why: 'The tide gauge is being repaired.' })
  assert.ok(Date.parse(at) > 0)
  assert.deepEqual(JSON.parse(git(recordDir, 'show', `HEAD:${STOP_FILE}`)), stopFile(recordDir))
  const hashes = verifySpiritRecord({ recordDir, sealedDir: path.join(home, 'sealed'), allowPublicKeyless: true }).checks.filter((c) => /manifest|paraphrase/.test(c.name))
  assert.ok(hashes.length > 0 && hashes.every((c) => c.ok), JSON.stringify(hashes))
  // A second stop keeps who stopped it first.
  assert.match(run('stop', `--house=${home}`, '--by=Somebody Else').text, /^Already stopped by Clara Voss at /)
  assert.equal(stopFile(recordDir).by, 'Clara Voss')

  // A plain copy of the folder is stopped, and so is a restore.
  fs.cpSync(home, path.join(root, 'copy'), { recursive: true })
  assert.equal(isStopped(path.join(root, 'copy', 'record')), true)
  git(recordDir, 'add', '-A')
  git(recordDir, '-c', 'user.name=T', '-c', 'user.email=t@example.org', 'commit', '-qm', 'test setup')
  const lines = []
  const io = { out: (l) => lines.push(l) }
  const saved = await backupHouse(home, { by: 'Clara Voss', to: path.join(root, 'backups') }, io)
  assert.equal(saved.code, 0, lines.join('\n'))
  const restored = path.join(root, 'restored')
  assert.equal((await restoreHouse(restored, { from: saved.setDir, by: 'Clara Voss' }, io)).code, 0, lines.join('\n'))
  assert.equal(isStopped(path.join(restored, 'record')), true)

  const resumed = run('resume', '--house', home, '--by', 'Clara Voss')
  assert.equal(resumed.code, 0, resumed.text)
  assert.equal(isStopped(recordDir), false)
  assert.equal(stopFile(recordDir).stopped, false)
  assert.equal(JSON.parse(git(recordDir, 'show', `HEAD:${STOP_FILE}`)).stopped, false)
})

test('a stop file that cannot be read means stopped, and words the record refuses do not stop a stop', async (t) => {
  const { recordDir } = house(t)
  const file = path.join(recordDir, STOP_FILE)
  for (const bad of ['', '{"stopped":', 'null', '[]', '{}', '{"stopped":"false"}', '{"stopped":0}']) {
    fs.writeFileSync(file, bad)
    assert.equal(isStopped(recordDir), true, bad)
  }
  fs.rmSync(file)
  fs.mkdirSync(file)
  assert.equal(isStopped(recordDir), true, 'a folder in its place')
  fs.rmdirSync(file)
  fs.symlinkSync('/nowhere/at/all', file)
  assert.equal(isStopped(recordDir), true, 'a link to nothing')
  fs.rmSync(file)
  assert.equal(isStopped(recordDir), false)

  // Resume makes a broken file whole.
  fs.writeFileSync(file, 'rubbish')
  assert.equal(await runStopCli(['resume', `--record=${recordDir}`, '--by=Clara Voss'], silentIo), 0)
  assert.equal(isStopped(recordDir), false)

  const heard = []
  assert.equal(await runStopCli(['stop', `--record=${recordDir}`, '--by=Clara Voss', '--why=The author is on leave.'], { out() {}, err: (s) => heard.push(s) }), 0)
  assert.equal(isStopped(recordDir), true)
  assert.equal('why' in stopFile(recordDir), false)
  assert.match(heard.join('\n'), /--why are left out/)
})

test('a stopped house: private words are saved and not answered, the public door rests, no model is called', async (t) => {
  const { recordDir } = house(t)
  process.env.SOL27_ROOM_KEY_STUDIO = KEY
  t.after(() => delete process.env.SOL27_ROOM_KEY_STUDIO)
  const model = standIn()
  const open = async () => {
    const server = createBrainServer({ recordDir, speakImpl: model.speakImpl })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    t.after(() => server.close())
    const base = `http://127.0.0.1:${server.address().port}`
    return async (pathname, body) => {
      const res = await fetch(base + pathname, body
        ? { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) }
        : { headers: { authorization: `Bearer ${KEY}` } })
      return { status: res.status, body: await res.json() }
    }
  }
  assert.equal(await runStopCli(['stop', `--record=${recordDir}`, '--by=Clara Voss', '--why=Harbour works.'], silentIo), 0)
  // Two brains, one after the other: the stop is not a thing of the process.
  await open()
  const ask = await open()

  const turnId = 'stop-test-turn-1'
  const mine = await ask('/api/owner/chat', { room: 'studio', message: WORDS, turnId })
  assert.equal(mine.status, 503)
  assert.deepEqual({ ...mine.body, message: null }, { error: 'stopped', saved: true, turnId, message: null })
  assert.match(mine.body.message, /^This house is stopped, so nobody answered\. Your message is saved\./)
  assert.deepEqual(talk(recordDir), [['user', WORDS], ['house', 'stopped']])
  await drainGitQueues(recordDir)
  assert.ok(git(recordDir, 'log', '-1', '-p', '--format=').includes(WORDS))

  for (const [where, body] of [['/api/public/chat', { message: 'Hello?' }], ['/api/public/opener']]) {
    const res = await ask(where, body)
    assert.equal(res.status, 503, where)
    assert.deepEqual(res.body, { error: 'resting', message: 'This agent is resting and is not answering now. Please come back another time.' })
  }
  // The owner can still look.
  const look = await ask('/api/manifest')
  assert.equal(look.status, 200)
  assert.equal(look.body.stopped, true)
  assert.equal(model.calls.length, 0)

  // Resumed, with the same brain still running: the same message sent again is answered, and stored once.
  assert.equal(await runStopCli(['resume', `--record=${recordDir}`, '--by=Clara Voss'], silentIo), 0)
  const again = await ask('/api/owner/chat', { room: 'studio', message: WORDS, turnId })
  assert.equal(again.status, 200)
  assert.equal(again.body.reply, 'It is open.')
  assert.deepEqual(talk(recordDir), [['user', WORDS], ['house', 'stopped'], ['assistant', 'It is open.']])
  assert.equal((await ask('/api/public/chat', { message: 'Hello?' })).status, 200)
})

test('a stop during a turn ends it: no tool acts, no further call, nothing is sent, the words are kept', async (t) => {
  const { recordDir } = house(t)
  process.env.ANTHROPIC_API_KEY = 'test-placeholder-not-a-key'
  process.env.GOOGLE_AI_API_KEY = 'test-placeholder-not-a-key' // a fallback is at hand, and must not be used
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.GOOGLE_AI_API_KEY
  })
  const notes = path.join(recordDir, 'rooms', 'studio', 'notes.jsonl')
  const notesBefore = fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8') : ''
  const turn = (extra) => runTurn({ room: 'studio', userMessage: WORDS, modelId: 'claude-sonnet-5-5', recordDir, breaker: new ProviderCircuitBreaker(), ...extra }, speak)
  const isStop = (saved) => (err) => err instanceof HouseStopped && err.saved === saved

  // The stop lands while the model is thinking; it answers with a tool to use.
  let calls = 0
  const wantsTool = async () => {
    calls++
    pull(recordDir)
    return Response.json({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'remember', input: { note: 'The slipway is open.' } }] })
  }
  await assert.rejects(turn({ fetchImpl: wantsTool }), isStop(true))
  assert.equal(calls, 1)
  assert.equal(fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8') : '', notesBefore)
  assert.deepEqual(talk(recordDir), [['user', WORDS], ['house', 'stopped']])

  // It lands while the last words are on their way: they are not handed out, here or in public.
  const answers = async () => {
    calls++
    pull(recordDir)
    return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is open.' }] })
  }
  fs.rmSync(path.join(recordDir, STOP_FILE))
  await assert.rejects(turn({ fetchImpl: answers }), isStop(true))
  fs.rmSync(path.join(recordDir, STOP_FILE))
  await assert.rejects(turn({ room: 'stranger', history: [{ role: 'user', text: WORDS }], fetchImpl: answers }), isStop(false))
  assert.equal(calls, 3)
  assert.equal(JSON.stringify(talk(recordDir)).includes('It is open.'), false)

  // Outside a turn too (the local tool door): nothing acts, and looking things up still works.
  const ctx = { room: 'studio', scope: scopeForAgentRoom('studio', loadAgentManifest(recordDir)), modelId: 'x', trial: false, recordDir, heardOutside: false }
  assert.match((await runTool('remember', { note: 'x' }, ctx)).summary, /this house is stopped/)
  assert.equal((await runTool('recall', { query: 'slipway' }, ctx)).ok, true)
})

test('the rhythm and dreaming make no call in a stopped house, and one cut by a stop leaves the day open', async (t) => {
  const { recordDir } = house(t)
  const setUp = ['on', '--at=00:00', '--timezone=UTC', '--by=Clara Voss', `--record=${recordDir}`]
  assert.equal(await runPracticeRhythmCli(setUp, silentIo), 0)
  assert.equal(await runDreamCli(setUp, silentIo), 0)
  const ctx = { room: 'studio', scope: scopeForAgentRoom('studio', loadAgentManifest(recordDir)), modelId: 'x', trial: false, recordDir, heardOutside: false }
  assert.equal((await runTool('remember', { note: 'Clara prefers the early tide.' }, ctx)).ok, true)
  await commitRoomMemory(recordDir, 'studio')
  const has = (rel) => fs.existsSync(path.join(recordDir, rel))

  let stopNow = false
  const model = standIn(async () => (stopNow && pull(recordDir), 'Nothing today.'))
  const dreams = []
  const dreamModel = async (req) => {
    dreams.push(req)
    if (stopNow) pull(recordDir)
    return { text: '{"memories":[],"passed":[],"left":[]}', modelId: 'stand-in' }
  }
  const log = () => {}
  const clock = () => new Date('2026-12-26T12:00:00Z')
  const rhythm = createPracticeRhythm({ recordDir, speakImpl: model.speakImpl, clock, log })
  const dreaming = createDreaming({ recordDir, dreamModel, clock, log })

  pull(recordDir)
  for (const w of [rhythm, dreaming]) {
    assert.deepEqual(await w.tick(), { action: 'none', reason: 'stopped' })
    assert.deepEqual(await w.runNow(), { action: 'none', reason: 'stopped' })
  }
  assert.equal(model.calls.length + dreams.length, 0)

  // Stopped while the model thinks: what it says is not taken, and the day is still to be done.
  stopNow = true
  for (const w of [rhythm, dreaming]) {
    fs.rmSync(path.join(recordDir, STOP_FILE))
    assert.equal((await w.tick()).action, 'cut')
  }
  assert.equal(model.calls.length, 1)
  assert.equal(dreams.length, 1)
  assert.equal(has(DAYS_FILE), false)
  assert.equal(has(DREAMS_FILE), false)

  stopNow = false
  fs.rmSync(path.join(recordDir, STOP_FILE))
  assert.equal((await rhythm.tick()).action, 'ran')
  assert.equal((await dreaming.tick()).action, 'ran')
})
