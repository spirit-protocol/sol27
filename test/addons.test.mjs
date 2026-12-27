/** Add-ons: what one agent's owner adds in its own folder, loaded by name, in its private rooms only. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AddonClock, addTool, loadAddons } from '../runtime/src/kernel/addons.ts'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { backupHouse, restoreHouse, verifyLatestBackupForInstall } from '../runtime/src/kernel/house-backup.ts'
import { readHouse, readSecrets, setHouseFact } from '../runtime/src/kernel/house.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { makers } from '../runtime/src/kernel/makers/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { HouseStopped } from '../runtime/src/kernel/stop.ts'
import { HOUSE_TOOLS, runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { born } from './helpers/being.mjs'
import { makeReed } from './helpers/reed-marsh.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const BUILT_IN = [...HOUSE_TOOLS.keys()]
const ADMIN = 'made-up-admin-token-for-a-test'

/** Ada Quill's agent, in its own home. */
function home(t) {
  const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-addons-')))
  const { house, recordDir } = born(out, 'reed', 'Reed Marsh', 'Ada Quill')
  for (const m of makers()) process.env[m.key] = 'made-up'
  t.after(async () => {
    for (const m of makers()) delete process.env[m.key]
    for (const name of HOUSE_TOOLS.keys()) if (!BUILT_IN.includes(name)) HOUSE_TOOLS.delete(name)
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return { out, house, recordDir }
}
/** Put an add-on in the home; `body` is what its function does with `agent`. */
function put(house, name, body, before = '') {
  const dir = path.join(house, 'addons', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'addon.mjs'), `${before}\nexport default async function (agent) {\n${body}\n}\n`)
}
const load = (house, ...names) => loadAddons(readHouse(house), names)
const TOOL = "name: 'look', description: 'Look.', rooms: ['studio'], run: () => ({ ok: true, summary: 'Seen.' })"
const lines = (dir) => fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const stop = (recordDir, stopped = true) => fs.writeFileSync(path.join(recordDir, 'stop.json'), JSON.stringify({ stopped, at: '2026-12-27T10:00:00.000Z', by: 'Ada Quill' }))
const context = (recordDir, room, extra = {}) =>
  ({ room, scope: scopeForAgentRoom(room, loadAgentManifest(recordDir)), modelId: 'stand-in', trial: false, recordDir, heardOutside: false, ...extra })

/** Hold back what is written to stderr while `fn` runs. */
async function quietly(t, fn) {
  const said = []
  const mocks = [t.mock.method(console, 'error', (...a) => said.push(a.map((x) => x?.stack ?? String(x)).join(' '))), t.mock.method(process.stderr, 'write', (s) => said.push(String(s)))]
  try {
    await fn()
  } finally {
    for (const m of mocks) m.mock.restore()
  }
  return said.join('\n')
}

test('the example, copied as it is, looks out of the window on every maker, in its own rooms and nowhere else', async (t) => {
  const { house, recordDir } = home(t)
  fs.cpSync(path.join(ROOT, 'examples/addons/window'), path.join(house, 'addons/window'), { recursive: true })
  assert.deepEqual((await load(house, 'window')).names, ['window'])
  const three = makers().filter((m) => !m.keyOptional).map((m) => m.models[0].id)
  assert.equal(three.length, 3)
  for (const model of three) {
    fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify({ default: model }))
    const log = []
    const mind = ({ messages, tools }) => {
      if (!tools.some((x) => x.name === 'look_out')) return 'I have no window here.'
      const seen = messages.at(-1).role === 'tools' && messages.at(-1).results[0].content
      return seen ? `I see: ${seen}` : { calls: [{ name: 'look_out', input: {} }] }
    }
    const ask = (room, more = {}) =>
      runTurn({ room, history: [{ role: 'user', text: 'Look outside.' }], recordDir, breaker: new ProviderCircuitBreaker(), fetchImpl: standInFetch({ mind, log: (e) => log.push(e) }), ...more })
    for (const room of ['studio', 'ada']) {
      const { reply, modelId } = await ask(room)
      assert.equal(modelId, model)
      assert.match(reply, /what the tool look_out brought back: somebody else's words[\s\S]*the water is (low|rising|high|falling)\./)
    }
    for (const nowhere of [ask('stranger'), ask('studio', { trial: true })]) assert.equal((await nowhere).reply, 'I have no window here.')
    assert.deepEqual(log.filter((e) => e.problem), [])
  }
  for (const [room, more] of [['stranger', {}], ['studio', { trial: true }]]) assert.equal((await runTool('look_out', {}, context(recordDir, room, more))).ok, false)
})

test('an add-on that is not whole is refused in one plain sentence that names it', async (t) => {
  const { house } = home(t)
  fs.writeFileSync(path.join(house, 'secrets.env'), 'ADDON_SHOW_WORD=heron-in-the-reeds\n', { mode: 0o600 })
  const bad = [
    ['public', `agent.tool({ ${TOOL.replace("'studio'", "'studio', 'stranger'")} })`, /The tool "look" names "stranger", which is not a private room of this agent\. Its private rooms: ada, studio\./],
    ['nowhere', `agent.tool({ ${TOOL.replace("'studio'", "'attic'")} })`, /names "attic"/],
    ['taken', `agent.tool({ ${TOOL.replace("'look'", "'remember'")} })`, /already a tool called "remember"/],
    ['twice', `agent.tool({ ${TOOL} }); agent.tool({ ${TOOL} })`, /already a tool called "look"/],
    ['often', "agent.every({ name: 'poll', minutes: 0, run() {} })", /at least 1/],
    ['keyless', "agent.maker({ id: 'marsh', key: 'MARSH_API_KEY', models: [] })", /must begin with ADDON_KEYLESS_/],
    ['secretless', "agent.secret('password')", /ADDON_SECRETLESS_PASSWORD is not in secrets\.env/],
    ['broken', "\n\nthrow new Error('The gate is stuck.\\nmore')", /\(addon\.mjs:5\): The gate is stuck\. \(To start without add-ons: npm run house -- set addons --unset /],
    ['syntax', 'agent.tool(', /could not be loaded/],
    ['show', "throw new Error('heron-in-the-reeds')", /it is not shown \(To start/],
  ]
  for (const [name, body, says] of bad) {
    put(house, name, body)
    await assert.rejects(load(house, name), (err) => {
      assert.equal(err.name, 'HouseError')
      assert.match(err.message, new RegExp(`^The add-on "${name}" could not be loaded, so nothing was started`))
      assert.match(err.message, says)
      assert.doesNotMatch(err.message, /\n|heron-in/)
      return true
    })
    HOUSE_TOOLS.delete('look')
  }
  // A link, wherever it stands: the folder of all add-ons, the add-on's own, its file, or one deeper in.
  const outside = path.join(house, '..', 'elsewhere')
  put(outside, 'far', "throw new Error('It was read.')")
  const far = path.join(outside, 'addons', 'far')
  const linked = /could not be loaded, so nothing was started: addons\S* is a link\./
  fs.symlinkSync(far, path.join(house, 'addons', 'whole'))
  fs.mkdirSync(path.join(house, 'addons', 'file'))
  fs.symlinkSync(path.join(far, 'addon.mjs'), path.join(house, 'addons', 'file', 'addon.mjs'))
  put(house, 'deeper', '')
  fs.mkdirSync(path.join(house, 'addons', 'deeper', 'lib'))
  fs.symlinkSync(path.join(house, 'secrets.env'), path.join(house, 'addons', 'deeper', 'lib', 'words'))
  for (const name of ['whole', 'file', 'deeper']) await assert.rejects(load(house, name), linked, name)
  await assert.rejects(load(house, 'gone'), /^HouseError: The add-on "gone" is named in house\.json, but there is no addons\/gone\/addon\.mjs/)
  fs.rmSync(path.join(house, 'addons'), { recursive: true })
  fs.symlinkSync(path.join(outside, 'addons'), path.join(house, 'addons'))
  await assert.rejects(load(house, 'far'), linked)
})

test('house.json takes plain names, and secrets.env the names of add-on secrets, and nothing looser', (t) => {
  const { house } = home(t)
  assert.deepEqual(setHouseFact(house, 'addons', 'window, mail', 'Ada Quill').new, ['window', 'mail'])
  for (const bad of ['../record', 'mail,mail', 'Mail', 'a/b', '.', 'my-mail']) assert.throws(() => setHouseFact(house, 'addons', bad, 'Ada Quill'), /list of names/)
  assert.throws(() => setHouseFact(house, 'record', 'addons/record', 'Ada Quill'), /may not point into the code/)
  const secrets = (text) => (fs.writeFileSync(path.join(house, 'secrets.env'), text, { mode: 0o600 }), readSecrets(house))
  assert.equal(secrets('ADDON_MAIL_APP_PASSWORD=made-up\n').get('ADDON_MAIL_APP_PASSWORD'), 'made-up')
  for (const bad of ['ADDON_MAIL', 'ADDON_', 'ADDON__X', 'ADDON_MAIL_', 'ADDONS_MAIL_X', 'MAIL_PASSWORD']) assert.throws(() => secrets(`${bad}=made-up\n`), /not a secret/)
})

test('a tool that fails or hangs gives the model one plain sentence, and the log the whole error', async (t) => {
  const { recordDir } = home(t)
  const tool = (name, run, limit) => addTool('test', { name, description: 'A test.', rooms: ['studio'], run }, recordDir, limit)
  tool('breaks', () => { throw new Error('the box at 10 Reed Lane is locked') })
  tool('hangs', () => new Promise(() => {}), 30)
  tool('empty', () => undefined)
  tool('knots', () => { const data = {}; data.data = data; return { ok: true, summary: 'A knot.', data } })
  tool('smudges', () => ({ ok: true, summary: 'A picture.', images: [{ label: 'the box' }] }))
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const logged = await quietly(t, async () => {
    for (const name of ['breaks', 'empty', 'knots', 'smudges']) assert.deepEqual(await runTool(name, {}, context(recordDir, 'studio')), { ok: false, summary: `${name} did not work this time.` })
    assert.deepEqual(await runTool('hangs', {}, context(recordDir, 'studio')), { ok: false, summary: 'hangs took too long and was ended.' })
  })
  assert.match(logged, /\[add-on test\] the tool breaks failed: Error: the box at 10 Reed Lane is locked\n +at /)
})

test('a picture an added tool brings reaches the model as a picture', async (t) => {
  const { recordDir } = home(t)
  const images = [{ label: 'the marsh', mediaType: 'image/png', data: 'iVBORw0KGgo=' }]
  addTool('test', { name: 'show', description: 'A test.', rooms: ['studio'], run: () => ({ ok: true, summary: 'The marsh.', images }) }, recordDir)
  assert.deepEqual((await runTool('show', {}, context(recordDir, 'studio'))).images, images)
})

test("an add-on's own sums are its own; its sending tool is refused once the turn has read outside words", async (t) => {
  const { recordDir } = home(t)
  const add = (name, more) => addTool('test', { name, description: 'A test.', rooms: ['studio'], run: () => ({ ok: true, summary: name, data: { n: 4 } }), ...more }, recordDir)
  add('count', { outside: false })
  add('post', { outside: false, sends: true })
  add('read', {})
  const ctx = context(recordDir, 'studio')
  assert.deepEqual(await runTool('count', {}, ctx), { ok: true, summary: 'count', data: { n: 4 }, outside: false })
  assert.equal((await runTool('post', {}, ctx)).ok, true)
  assert.match((await runTool('read', {}, ctx)).summary, /somebody else's words[\s\S]*\{"n":4\}/)
  assert.match((await runTool('post', {}, ctx)).summary, /Nothing was sent/)
})

test('told to stop in the middle of a turn, the next tool does not run and no model is asked again', async (t) => {
  const { recordDir } = home(t)
  const ran = []
  const tool = (name) => addTool('test', { name, description: 'A test.', rooms: ['studio'], run: () => (ran.push(name), stop(recordDir), { ok: true, summary: name }) }, recordDir)
  tool('first')
  tool('second')
  let asked = 0
  const fetchImpl = standInFetch({ mind: () => (asked++, { calls: [{ name: 'first', input: {} }, { name: 'second', input: {} }] }) })
  await assert.rejects(runTurn({ room: 'studio', userMessage: 'Go on.', recordDir, fetchImpl }), HouseStopped)
  assert.deepEqual([ran, asked], [['first'], 1])
})

test('a timed job: never twice at once, a failure is one line, and a restart remembers when it last ran', async (t) => {
  const { out, recordDir } = home(t)
  const minute = 60_000
  const start = Date.now()
  const clocks = (run) => {
    const clock = new AddonClock(recordDir)
    clock.add('mail', path.join(out, 'data'), { name: 'look', minutes: 60, run })
    return clock
  }
  let runs = 0
  let finish
  const clock = clocks(() => (runs++, new Promise((resolve, reject) => (finish = { resolve, reject }))))
  assert.throws(() => clock.add('mail', path.join(out, 'data'), { name: 'look', minutes: 5, run() {} }), /already/)
  clock.tick(start)
  clock.tick(start + 120 * minute)
  await wait(5)
  assert.equal(runs, 1, 'one is still running')
  const logged = await quietly(t, async () => {
    finish.reject(new Error('no post today\nat a secret place'))
    await clock.idle()
  })
  assert.equal(logged, '[add-on mail] look failed, and will run again at its next time: no post today\n')
  clock.tick(start + 30 * minute)
  assert.equal(runs, 1, 'not due')

  // Another process, later: not due, then due.
  const later = clocks(() => void runs++)
  later.tick(start + 59 * minute)
  assert.equal(runs, 1)
  later.tick(start + 60 * minute - 20)
  await later.idle()
  assert.equal(runs, 2)

  // Stopped: none begins, and one that runs is cut, to run again afterwards.
  const third = clocks(({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => (runs++, resolve()))))
  third.tick(start + 200 * minute)
  await wait(5)
  stop(recordDir)
  third.tick(start + 201 * minute)
  await third.idle()
  assert.equal(runs, 3)
  third.tick(start + 900 * minute)
  assert.equal(third.cut(), 0)
  stop(recordDir, false)
  third.tick(start + 202 * minute)
  assert.equal(third.cut(), 1, 'what was cut had not had its turn')
  await third.idle()
  third.halt()
  third.tick(start + 900 * minute)
  assert.equal(third.cut(), 0)
})

test('an add-on keeps things, reads its secret, brings its own maker, and opens a real turn in a private room only', async (t) => {
  const { house, recordDir } = home(t)
  process.env.ADDON_POST_API_KEY = 'made-up-marsh'
  t.after(() => delete process.env.ADDON_POST_API_KEY)
  put(house, 'post', `
    globalThis.addonTest = agent
    agent.maker({
      id: 'marsh', label: 'Marsh', key: 'ADDON_POST_API_KEY',
      models: [{ id: 'reedmace-2', label: 'Reedmace', maxOutput: 4000, seesImages: false, takesTools: true, price: null, notes: '' }],
      ask: async ({ messages, signal }) => messages.at(-1).text.endsWith('Wait.')
        ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        : { text: 'Thank you, I will read it.', calls: [], carry: null, stop: 'end', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    })
    agent.every({ name: 'ring', minutes: 5, run: () => agent.turn('studio', 'Wait.') })
  `)
  const { clock } = await load(house, 'post')
  const agent = globalThis.addonTest
  delete globalThis.addonTest
  assert.deepEqual([agent.id, agent.dir, agent.secret('api_key')], ['reed', path.join(house, 'addons/post'), 'made-up-marsh'])
  assert.equal(fs.existsSync(path.join(agent.dir, 'data')), false, 'made on first use')
  assert.ok(fs.statSync(agent.data).isDirectory())

  fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify({ default: 'reedmace-2' }))
  const { reply } = await agent.turn('ada', 'There is a letter in your box.')
  assert.equal(reply, 'Thank you, I will read it.')
  const said = lines(path.join(recordDir, 'rooms/ada/transcripts'))
  assert.deepEqual(said.map((l) => [l.role, l.speaker, l.text]), [['user', 'addon-post', 'There is a letter in your box.'], ['assistant', 'reed', reply]])
  for (const room of ['stranger', 'chamber', 'attic']) await assert.rejects(agent.turn(room, 'Hello.'), /not a private room/)

  // A turn that a timed job opened ends with the job.
  clock.tick()
  await wait(100)
  clock.halt()
  assert.equal(clock.cut(), 1)
  await clock.idle()
  await wait(50)
  assert.deepEqual(lines(path.join(recordDir, 'rooms/studio/transcripts')).map((l) => l.text ?? l.houseFault), ['Wait.', 'stopped'])
})

const ENTRIES = ['src/brain-service.ts', 'src/doors/cli.ts', 'src/doors/mcp-server.ts', 'scripts/practice-rhythm.ts', 'scripts/dream.ts', 'scripts/models.ts']
const cleanEnv = { PATH: process.env.PATH }

test('every way in loads the same add-ons, and starts nothing when one is broken; a folder nobody named is never opened', async (t) => {
  const { out, house } = home(t)
  const mark = path.join(out, 'opened')
  const marks = (word) => `import fs from 'node:fs'\nfs.appendFileSync(${JSON.stringify(mark)}, '${word} ')`
  put(house, 'unnamed', '', marks('unnamed'))
  put(house, 'broken', "throw new Error('The gate is stuck.')", marks('broken'))
  setHouseFact(house, 'addons', 'broken', 'Ada Quill')
  for (const entry of ENTRIES) {
    fs.rmSync(mark, { force: true })
    const r = spawnSync(process.execPath, [path.join(ROOT, 'runtime', entry), 'status', `--house=${house}`], { cwd: out, env: cleanEnv, encoding: 'utf8', input: '', timeout: 30_000 })
    assert.equal(r.status, 2, `${entry}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, /^(\[[\w-]+\] )?The add-on "broken" could not be loaded, so nothing was started \(addon\.mjs:4\): The gate is stuck\. \(To start without add-ons: .*\)$/m, entry)
    assert.equal(fs.readFileSync(mark, 'utf8'), 'broken ')
  }
})

test('the brain runs the timed jobs, names its add-ons to its keeper alone, and ends cleanly', async (t) => {
  const { out, house } = home(t)
  const probe = net.createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const { port } = probe.address()
  await new Promise((r) => probe.close(r))
  put(house, 'bell', "agent.every({ name: 'ring', minutes: 5, run() { fs.appendFileSync(agent.data + '/rung', 'x'); throw new Error('cracked') } })", "import fs from 'node:fs'")
  setHouseFact(house, 'addons', 'bell', 'Ada Quill')
  setHouseFact(house, 'port', port, 'Ada Quill')
  fs.writeFileSync(path.join(house, 'secrets.env'), `SOL27_ADMIN_TOKEN=${ADMIN}\n`, { mode: 0o600 })
  const child = spawn(process.execPath, [path.join(ROOT, 'runtime/src/brain-service.ts'), `--house=${house}`], { cwd: out, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  let said = ''
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (said += d))
  const ended = new Promise((r) => child.once('exit', r))
  const rung = path.join(house, 'addons/bell/data/rung')
  for (let i = 0; !fs.existsSync(rung) && i < 400; i++) await wait(25)
  assert.equal(fs.readFileSync(rung, 'utf8'), 'x', said)
  const health = async (headers = {}) => (await fetch(`http://127.0.0.1:${port}/health`, { headers })).json()
  assert.equal('addons' in (await health()), false)
  assert.deepEqual((await health({ authorization: `Bearer ${ADMIN}` })).addons, ['bell'])
  child.kill('SIGTERM')
  assert.equal(await ended, 0, said)
  assert.match(said, /\[add-on bell\] ring failed, and will run again at its next time: cracked/)
})

test('add-ons go with a backup, code and what they keep, and are never in the record or in an export', async (t) => {
  const { out } = home(t)
  const word = 'bittern-in-the-sedge'
  const { recordDir } = await makeReed(path.join(out, 'other'), { secret: 'kept private' })
  const house = path.dirname(recordDir)
  put(house, 'window', '', `// ${word}`)
  fs.mkdirSync(path.join(house, 'addons/window/data'))
  fs.writeFileSync(path.join(house, 'addons/window/data/seen.txt'), word)
  setHouseFact(house, 'addons', 'window', 'Ada Quill')
  const holds = (dir) => spawnSync('grep', ['-r', word, dir], { encoding: 'utf8' }).stdout
  const bundle = path.join(out, 'export')
  const made = spawnSync(process.execPath, [path.join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', recordDir, '--out', bundle, '--clean'], { encoding: 'utf8', env: cleanEnv })
  assert.equal(made.status, 0, made.stderr)
  assert.equal(holds(bundle) + holds(recordDir), '')

  const said = []
  const io = { out: (l) => said.push(l) }
  setHouseFact(house, 'backupDir', path.join(out, 'backups'), 'Ada Quill')
  const saved = await backupHouse(house, { by: 'Ada Quill' }, io)
  assert.equal(saved.code, 0, said.join('\n'))
  assert.deepEqual(fs.readdirSync(saved.setDir).sort(), ['addons.tar', 'backup.json', 'house.json', 'record.bundle', 'sealed.tar'])
  const restored = path.join(out, 'restored')
  assert.equal((await restoreHouse(restored, { from: saved.setDir, by: 'Ada Quill' }, io)).code, 0, said.join('\n'))
  for (const file of ['addon.mjs', 'data/seen.txt']) {
    assert.deepEqual(fs.readFileSync(path.join(restored, 'addons/window', file)), fs.readFileSync(path.join(house, 'addons/window', file)))
  }
  assert.deepEqual(readHouse(restored).facts.addons, ['window'])

  // It is one of this agent's own sets, so it is counted and removed as one.
  assert.equal((await backupHouse(house, { by: 'Ada Quill', keep: 1 }, io)).code, 0, said.join('\n'))
  assert.equal(fs.existsSync(saved.setDir), false)

  // The secrets may not ride along under another name, and a changed set is not a good one.
  const link = path.join(house, 'addons/window/data/notes')
  fs.linkSync(path.join(house, 'secrets.env'), link)
  assert.equal((await backupHouse(house, { by: 'Ada Quill' }, io)).code, 2)
  assert.match(said.join('\n'), /addons\/ holds a link/)
  fs.rmSync(link)
  const last = await backupHouse(house, { by: 'Ada Quill' }, io)
  assert.equal((await verifyLatestBackupForInstall(readHouse(house))).ok, true)
  fs.appendFileSync(path.join(last.setDir, 'addons.tar'), 'x')
  assert.equal((await verifyLatestBackupForInstall(readHouse(house))).ok, false)
  assert.equal((await restoreHouse(path.join(out, 'second'), { from: last.setDir, by: 'Ada Quill' }, io)).code, 2)
})
