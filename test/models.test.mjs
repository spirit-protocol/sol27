/**
 * Which model plays where: the agent's table, and the one command that changes it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runModelsCli, SWITCHES_FILE } from '../runtime/scripts/models.ts'
import { createBrainServer, stopBrainServer } from '../runtime/src/brain-service.ts'
import { defaultDreamModel, DREAMING_SCHEMA } from '../runtime/src/kernel/dreaming.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { makers } from '../runtime/src/kernel/makers/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { jobs, modelFor, modelsHealth, placesOf, readTable, registerJob } from '../runtime/src/kernel/models.ts'
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { born } from './helpers/being.mjs'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

stayOffline()
const OPUS = 'claude-opus-5-6'
const SONNET = 'claude-sonnet-5-5'
const GPT = 'gpt-6.3-astra'
const GEMINI = 'gemini-4-neon'
const RUNTIME = fileURLToPath(new URL('../runtime/', import.meta.url))

/** A job of a private add-on, checking the studio's work. Switched on by a file in the record. */
registerJob({
  id: 'proofreader',
  what: 'reads the work again',
  checks: 'studio',
  needs: { images: true },
  active: (recordDir) => fs.existsSync(path.join(recordDir, 'proofreader-on')),
})

function reed(t, keys = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_AI_API_KEY']) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-models-'))
  const { recordDir } = born(out, 'reed', 'Reed Marsh', 'Clara Voss')
  for (const k of keys) process.env[k] = `made-up-${k.toLowerCase()}`
  // A port nothing answers on, unless a test starts the agent.
  process.env.SOL27_BRAIN_PORT = '9'
  t.after(async () => {
    for (const m of makers()) delete process.env[m.key]
    for (const k of ['SOL27_BRAIN_PORT', 'SOL27_ADMIN_TOKEN']) delete process.env[k]
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}
const file = (recordDir) => path.join(recordDir, 'models.json')
const table = (recordDir) => JSON.parse(fs.readFileSync(file(recordDir), 'utf8'))
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
const switches = (recordDir) => fs.readFileSync(path.join(recordDir, SWITCHES_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const nowPlaying = (recordDir) => Object.fromEntries(['studio', 'clara', 'stranger', 'chamber'].map((p) => [p, modelFor(recordDir, p).model.id]))

async function models(recordDir, ...args) {
  const lines = []
  const io = { out: (s) => lines.push(s), err: (s) => lines.push(s) }
  const code = await runModelsCli([`--record=${recordDir}`, ...args], io)
  const text = lines.join('\n')
  assert.ok(!text.includes('made-up'), 'a key is never shown')
  return { code, text }
}

test('an old record opens as it was: its agent.json lines are the table until the first change writes one', async (t) => {
  const recordDir = reed(t)
  fs.rmSync(file(recordDir))
  const agentFile = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  Object.assign(agent, { defaultModel: OPUS, chamberModel: OPUS, publicChatModel: SONNET })
  fs.writeFileSync(agentFile, JSON.stringify(agent))
  assert.deepEqual(nowPlaying(recordDir), { studio: OPUS, clara: OPUS, stranger: SONNET, chamber: OPUS })
  assert.equal((await models(recordDir, `--set=studio=${GPT}`, '--apply')).code, 0)
  assert.deepEqual(table(recordDir).places, { stranger: SONNET, chamber: OPUS, studio: GPT })
  fs.rmSync(file(recordDir))
  for (const k of ['defaultModel', 'chamberModel', 'publicChatModel']) delete agent[k]
  fs.writeFileSync(agentFile, JSON.stringify(agent))
  assert.deepEqual(new Set(Object.values(nowPlaying(recordDir))), new Set([OPUS]), 'with neither, the first model listed')
})

test('the command: a dry run writes nothing; --apply writes, commits, and reads back; --back returns', async (t) => {
  const recordDir = reed(t)
  const start = git(recordDir, 'rev-parse', 'HEAD')
  const born = table(recordDir)
  const show = await models(recordDir)
  assert.equal(show.code, 0)
  for (const line of [/studio +claude-opus-5-6 +the default/, /stranger +claude-sonnet-5-5 +its own line/, /Spares: none/]) assert.match(show.text, line)
  assert.ok(!show.text.includes('dreaming'), 'a job that is off is not a place')

  const dry = await models(recordDir, `--set=studio=${GPT}`, '--spares', `${SONNET},${GPT}@maker-down`)
  assert.equal(dry.code, 0)
  assert.match(dry.text, /Would move:\n {2}studio: claude-opus-5-6 -> gpt-6\.3-astra\n/)
  assert.match(dry.text, /Nothing was written/)
  assert.deepEqual(table(recordDir), born)
  assert.equal(git(recordDir, 'rev-parse', 'HEAD'), start)

  const done = await models(recordDir, `--set=studio=${GPT}`, '--spares', `${SONNET},${GPT}@maker-down`, '--apply')
  assert.equal(done.code, 0, done.text)
  assert.match(done.text, /Read back from disk:[\s\S]*studio +gpt-6\.3-astra/)
  assert.match(done.text, /The agent is not running/)
  assert.deepEqual(table(recordDir), {
    default: OPUS,
    places: { stranger: SONNET, studio: GPT },
    spares: [SONNET, { model: GPT, when: 'maker-down' }],
    namedAlone: [],
  })
  assert.deepEqual(git(recordDir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['MANIFEST.json', 'models.json', SWITCHES_FILE])
  assert.deepEqual(switches(recordDir).map((s) => [s.event, s.moved]), [['set', [{ place: 'studio', from: OPUS, to: GPT }]]])
  const verified = verifySpiritRecord({ recordDir })
  assert.ok(verified.checks.filter((c) => /manifest/i.test(c.name)).every((c) => c.ok), JSON.stringify(verified.checks))

  assert.match((await models(recordDir, `--set=studio=${GPT}`, '--apply')).text, /so already/)
  const own = await models(recordDir, '--set', 'studio=default', '--apply')
  assert.equal(own.code, 0)
  assert.equal(modelFor(recordDir, 'studio').model.id, OPUS)
  const back = await models(recordDir, '--back')
  assert.match(back.text, /studio: claude-opus-5-6 -> gpt-6\.3-astra/)
  assert.equal(modelFor(recordDir, 'studio').model.id, OPUS, 'a dry --back writes nothing')
  assert.equal((await models(recordDir, '--back', '--apply')).code, 0)
  assert.equal(modelFor(recordDir, 'studio').model.id, GPT)
  assert.equal(switches(recordDir).at(-1).event, 'back')
})

test('one word moves everything, except what is named alone', async (t) => {
  const recordDir = reed(t)
  fs.writeFileSync(file(recordDir), JSON.stringify({ default: OPUS, places: { stranger: SONNET }, namedAlone: ['clara'] }))
  const all = await models(recordDir, `--set=everything=${GEMINI}`, '--apply')
  assert.equal(all.code, 0, all.text)
  assert.match(all.text, /Named alone, so not moved: clara/)
  assert.deepEqual(nowPlaying(recordDir), { studio: GEMINI, clara: OPUS, stranger: GEMINI, chamber: GEMINI })
  await models(recordDir, `--set=default=${GPT}`, '--apply')
  assert.deepEqual(nowPlaying(recordDir), { studio: GPT, clara: OPUS, stranger: GPT, chamber: GPT })
  // By its own name it moves.
  await models(recordDir, `--set=clara=${SONNET}`, '--apply')
  assert.equal(nowPlaying(recordDir).clara, SONNET)
})

test('what cannot work is refused in plain words, and nothing is written', async (t) => {
  const recordDir = reed(t, ['ANTHROPIC_API_KEY'])
  const born = table(recordDir)
  const refused = async (args, reason) => {
    const { code, text } = await models(recordDir, ...args, '--apply')
    assert.equal(code, 1, text)
    assert.match(text, reason)
    assert.deepEqual(table(recordDir), born)
  }
  await refused([`--set=studio=${GPT}`], /OPENAI_API_KEY is not set\. Put it in the home's secrets\.env first/)
  await refused(['--set=studio=orca-9'], /"orca-9" is not a model this program knows/)
  await refused(['--set=attic=' + OPUS], /no place called "attic"/)
  await refused(['--set=dreaming=' + SONNET], /no place called "dreaming"/)
  await refused(['--spares', `${SONNET},${SONNET}`], /named twice/)
  await refused(['--back'], /nothing to go back to/)
  await refused(['--sett=studio=x'], /not something this command knows/)
  // A key missing elsewhere does not stop a change that has nothing to do with it.
  fs.writeFileSync(file(recordDir), JSON.stringify({ default: OPUS, places: { chamber: GPT } }))
  const other = await models(recordDir, `--set=studio=${SONNET}`, '--apply')
  assert.equal(other.code, 0, other.text)
  assert.match(other.text, /Not working before this either: chamber\. OPENAI_API_KEY is not set/)
})

test('a model that is not in the list is asked for by its name, and an older record keeps the model it names', async (t) => {
  const recordDir = reed(t)
  for (const [id, maker] of [['claude-sonnet-4-5', 'anthropic'], ['gemini-9-argon', 'google'], ['gpt-7', 'openai'], ['local-mlx', 'local'], ['llama3.2', 'local'], ['Qwen3-8b', 'local'], ['mistral-small', 'local']]) {
    fs.writeFileSync(file(recordDir), JSON.stringify({ default: id }))
    assert.deepEqual([modelFor(recordDir, 'studio').maker.id, modelFor(recordDir, 'studio').model.id], [maker, id])
  }
  assert.equal((await models(recordDir, `--set=everything=${OPUS}`, '--apply')).code, 0)
  const newer = await models(recordDir, '--set=studio=claude-opus-9', '--apply')
  assert.equal(newer.code, 0, newer.text)
  assert.match(newer.text, /claude-opus-9 is not in this program's list\. .*Check the spelling/)
})

test('without a key that works the owner is told which one, and a stranger that it is resting', async (t) => {
  const recordDir = reed(t, [])
  const agentFile = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  Object.assign(agent, { publicDoorsEnabled: true, operatingState: 'active', lifecycle: { stage: 'active', publicDoorsEnabled: true } })
  fs.writeFileSync(agentFile, JSON.stringify(agent))
  process.env.SOL27_ADMIN_TOKEN = 'an-admin-token-for-this-test'
  const server = createBrainServer({ recordDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => stopBrainServer(server, { graceMs: 2000 }))
  const post = async (door, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${door}/chat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer an-admin-token-for-this-test' }, body: JSON.stringify(body) })
    return [res.status, JSON.stringify(await res.json())]
  }
  const [status, told] = await post('owner', { room: 'studio', message: 'Hello' })
  assert.equal(status, 503)
  assert.match(told, /no_model.*ANTHROPIC_API_KEY/)
  const [outside, said] = await post('public', { message: 'Hello' })
  assert.equal(outside, 503)
  assert.match(said, /resting/)
  assert.doesNotMatch(said, /ANTHROPIC/)

  // Nor with a key its maker does not know.
  process.env.ANTHROPIC_API_KEY = 'made-up'
  const real = globalThis.fetch
  globalThis.fetch = standInFetch({ mind: () => '{}', down: { anthropic: 401 } })
  t.after(() => {
    globalThis.fetch = real
    delete process.env.ANTHROPIC_API_KEY
  })
  assert.deepEqual(await post('owner', { room: 'studio', message: 'Hello again' }), [503, '{"error":"no_model","message":"Anthropic does not accept the key it was given (401)."}'])
  const [shut, rests] = await post('public', { message: 'Hello again' })
  assert.deepEqual([shut, rests.includes('resting'), rests.includes('Anthropic')], [503, true, false])
})

test('a stranger\'s turn that fails half way still counts what it used against the day', async (t) => {
  const recordDir = reed(t)
  const agentFile = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  Object.assign(agent, { publicDoorsEnabled: true, operatingState: 'active', lifecycle: { stage: 'active', publicDoorsEnabled: true } })
  fs.writeFileSync(agentFile, JSON.stringify(agent))
  let calls = 0
  const fetchImpl = standInFetch({ mind: () => ({ calls: [{ name: 'recall', input: { query: 'tide' } }] }), down: () => (++calls > 1 ? 500 : undefined) })
  const server = createBrainServer({ recordDir, speakImpl: (params) => speak({ ...params, fetchImpl }) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => stopBrainServer(server, { graceMs: 2000 }))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/public/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"message":"Hello"}' })
  assert.equal(res.status, 500)
  const budget = JSON.parse(fs.readFileSync(path.join(recordDir, '.cache/public-daily-budget.json'), 'utf8'))
  assert.equal(calls, 2)
  assert.deepEqual([budget.calls, budget.tokens > 0], [1, true])
})

test('a job that is off has no say; one that is on is held to what it needs', async (t) => {
  const recordDir = reed(t)
  assert.ok(jobs().some((j) => j.id === 'proofreader') && !placesOf(recordDir).some((p) => p.id === 'proofreader'))
  assert.equal((await models(recordDir, `--set=everything=${OPUS}`, '--apply')).code, 0)

  fs.writeFileSync(path.join(recordDir, 'proofreader-on'), '')
  // The default is the studio's own maker: an error in plain words, never another model in its place.
  assert.throws(() => modelFor(recordDir, 'proofreader'), /proofreader checks the work of studio, so it needs a model of another maker than claude-opus-5-6/)
  assert.match((await models(recordDir, '--set=proofreader=local:small')).text, /Refused, proofreader: proofreader needs a model that sees images/)
  assert.equal((await models(recordDir, `--set=proofreader=${GPT}`, '--apply')).code, 0)
  // Moving the studio onto the checker's maker is refused too, and so is moving everything.
  assert.match((await models(recordDir, '--set=studio=gpt-6.2-sol', '--apply')).text, /Refused, proofreader: .*another maker than gpt-6\.2-sol/)
  assert.equal((await models(recordDir, `--set=everything=${GEMINI}`, '--apply')).code, 1)
  assert.equal(modelFor(recordDir, 'studio').model.id, OPUS)

  // A room may not take a job's name.
  const agentFile = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  agent.personRooms.push({ id: 'proofreader', displayName: 'Someone', role: 'friend' })
  fs.writeFileSync(agentFile, JSON.stringify(agent))
  assert.match((await models(recordDir)).text, /a room and a job both called "proofreader"/)
})

test('dreaming is a place once it is on: each room on its own model, until it is given one', async (t) => {
  const recordDir = reed(t)
  fs.writeFileSync(file(recordDir), JSON.stringify({ default: OPUS, places: { clara: GPT } }))
  const now = { schema: DREAMING_SCHEMA, enabled: true, at: '03:00', timezone: 'UTC', enabledBy: 'Clara', enabledAt: new Date().toISOString() }
  fs.mkdirSync(path.join(recordDir, 'practice'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'practice', 'dreaming.json'), JSON.stringify(now))
  assert.match((await models(recordDir)).text, /dreaming +each room's own model/)
  assert.equal(modelFor(recordDir, 'dreaming', 'studio').model.id, OPUS)
  assert.equal(modelFor(recordDir, 'dreaming', 'clara').model.id, GPT)
  assert.equal((await models(recordDir, `--set=dreaming=${GEMINI}`, '--spares', SONNET, '--apply')).code, 0)
  assert.equal(modelFor(recordDir, 'dreaming', 'clara').model.id, GEMINI)

  // Its call uses the agent's spares too.
  const real = globalThis.fetch
  globalThis.fetch = standInFetch({ mind: () => '{}', down: { google: 500 } })
  try {
    const answer = await defaultDreamModel({ recordDir, room: 'clara', modelId: GEMINI, system: 's', prompt: 'p', signal: new AbortController().signal })
    assert.equal(answer.modelId, SONNET)
  } finally {
    globalThis.fetch = real
  }
})

test('a broken table: the last good one stands and health says so; with none kept, no maker is called', async (t) => {
  const recordDir = reed(t)
  fs.writeFileSync(file(recordDir), JSON.stringify({ default: GPT }))
  assert.equal(modelFor(recordDir, 'studio').model.id, GPT)
  assert.deepEqual([modelsHealth(recordDir).ok, modelsHealth(recordDir).from], [true, 'models.json'])
  for (const broken of ['{"default": "gpt', '{"defualt": "x"}', '{"default":"x","spares":[{"model":"x","when":"tuesday"}]}']) {
    fs.writeFileSync(file(recordDir), broken)
    assert.equal(modelFor(recordDir, 'studio').model.id, GPT)
    assert.deepEqual([modelsHealth(recordDir).ok, modelsHealth(recordDir).from], [false, 'last good copy'])
  }
  assert.match(readTable(recordDir).problem, /each spare must be a model id/)

  fs.rmSync(path.join(recordDir, '.cache', 'models-last-good.json'))
  fs.writeFileSync(file(recordDir), 'not a table')
  let called = 0
  const fetchImpl = async () => called++
  await assert.rejects(speak({ room: 'studio', recordDir, history: [{ role: 'user', text: 'Hello' }], fetchImpl }), /models\.json cannot be used: it is not valid JSON.*no model is called/)
  assert.equal(called, 0)
  assert.equal(modelsHealth(recordDir).ok, false)
  // The command mends it with a whole table.
  assert.equal((await models(recordDir, `--set=studio=${OPUS}`, '--apply')).code, 1)
  assert.equal((await models(recordDir, `--set=everything=${OPUS}`, '--apply')).code, 0)
  assert.equal(modelFor(recordDir, 'studio').model.id, OPUS)
})

test('the command asks the running agent, and says so when it cannot use the model yet', async (t) => {
  const recordDir = reed(t)
  process.env.SOL27_ADMIN_TOKEN = 'an-admin-token-for-this-test'
  const server = createBrainServer({ recordDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => stopBrainServer(server, { graceMs: 2000 }))
  process.env.SOL27_BRAIN_PORT = String(server.address().port)
  const ok = await models(recordDir, `--set=clara=${GPT}`, '--apply')
  assert.equal(ok.code, 0, ok.text)
  assert.match(ok.text, /The running agent has these models now/)
  const health = await (await fetch(`http://127.0.0.1:${process.env.SOL27_BRAIN_PORT}/health`, { headers: { authorization: 'Bearer an-admin-token-for-this-test' } })).json()
  assert.deepEqual(health.models.places.studio, { model: OPUS, ready: true })
  assert.ok(!JSON.stringify(health).includes('clara'), 'a person\'s room is not named')

  await stopBrainServer(server, { graceMs: 2000 })

  // An agent that was started before the key was there.
  const stale = async () => {
    const places = Object.fromEntries(Object.entries(health.models.places).map(([k, v]) => [k, { ...v, ready: false }]))
    return { status: 200, body: { models: { places: { ...places, studio: { model: GEMINI, ready: false } } } } }
  }
  const lines = []
  const code = await runModelsCli([`--record=${recordDir}`, `--set=studio=${GEMINI}`, '--apply'], { out: () => {}, err: (s) => lines.push(s) }, stale)
  assert.equal(code, 1)
  assert.match(lines.join('\n'), /cannot call gemini-4-neon for studio yet: it has not read the key\. Restart it/)
})

test('a change made by someone else meanwhile is not overwritten', async (t) => {
  const recordDir = reed(t)
  fs.writeFileSync(file(recordDir), JSON.stringify({ default: OPUS }))
  const theirs = JSON.stringify({ default: SONNET })
  // They write while this command is showing what moves.
  const io = { out: (s) => s === 'Moves:' && fs.writeFileSync(file(recordDir), theirs), err: () => {} }
  assert.equal(await runModelsCli([`--record=${recordDir}`, `--set=default=${GPT}`, '--apply'], io), 1)
  assert.equal(fs.readFileSync(file(recordDir), 'utf8'), theirs)
  assert.equal(fs.existsSync(path.join(recordDir, SWITCHES_FILE)), false)
})

test('the whole program runs against the stand-ins, and a swap reaches it without a restart', async (t) => {
  const recordDir = reed(t)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-stand-ins-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.writeFileSync(path.join(cwd, 'mind.mjs'), 'export default (r) => `${r.maker} heard: ${r.messages.at(-1).text.split("]").at(-1).trim()}`\n')
  const child = spawn(process.execPath, ['--import', path.join(RUNTIME, 'stand-ins', 'preload.mjs'), path.join(RUNTIME, 'src', 'brain-service.ts')], {
    cwd,
    env: offlineEnv(
      {
        PATH: process.env.PATH,
        HOME: cwd,
        STAND_IN_MIND: path.join(cwd, 'mind.mjs'),
        SOL27_RECORD_DIR: recordDir,
        SOL27_BRAIN_HOST: '127.0.0.1',
        SOL27_BRAIN_PORT: '0',
        SOL27_ROOM_KEY_STUDIO: 'a-studio-key-for-this-test',
        ANTHROPIC_API_KEY: 'made-up',
        OPENAI_API_KEY: 'made-up',
      },
      {}
    ),
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  let out = ''
  const listening = new Promise((resolve, reject) => {
    void exited.then(() => reject(new Error('the brain did not start')))
    child.stdout.setEncoding('utf8').on('data', (c) => {
      const m = (out += c).match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)
      if (m) resolve(m[1])
    })
  })
  // It is stopped, and gone, before any clean-up: it may still be committing its last turn, and a
  // clean-up that fails would leave it running for ever.
  try {
    const port = await listening
    const say = async (body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/owner/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer a-studio-key-for-this-test' },
        body: JSON.stringify({ room: 'studio', message: 'Hello', ...body }),
      })
      return (await res.json()).reply
    }
    assert.equal(await say({}), 'anthropic heard: Hello')
    assert.equal((await models(recordDir, `--set=studio=${GPT}`, '--apply')).code, 0)
    assert.equal(await say({}), 'openai heard: Hello')
    assert.equal(await say({ modelId: OPUS }), 'openai heard: Hello', "a request cannot override the agent's own choice")
  } finally {
    child.kill('SIGTERM')
    const kill = setTimeout(() => child.kill('SIGKILL'), 10_000)
    await exited
    clearTimeout(kill)
  }
})
