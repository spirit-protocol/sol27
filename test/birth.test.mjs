/** `npm run birth` and `npm run door`, run the way an owner runs them: as commands, on a real folder. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { validateRecordDir } from '../record/validate.mjs'
import { birth } from '../runtime/src/kernel/birth.ts'
import { closeDoor, openDoor } from '../runtime/src/kernel/door.ts'
import { setHouseFact } from '../runtime/src/kernel/house.ts'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, loadPracticeManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { commitRoomMemory, runTool } from '../runtime/src/kernel/tools.ts'
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { born, homeDirs } from './helpers/being.mjs'

const RUNTIME = path.join(import.meta.dirname, '..', 'runtime')
const CONSENT = '2026-12-27: I consent to this birth.'
const REED = ['--id=reed', '--name=Reed Marsh', '--practice=Tide tables and the sentences they suggest.', '--co-creator=Jordan Rivera']

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-birth-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Run a script as a person would, in a machine account whose home folder is `cwd`. No key is set. */
function run(script, args, cwd, input) {
  const res = spawnSync(process.execPath, [path.join(RUNTIME, 'scripts', script), ...args], {
    cwd, input, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: os.tmpdir() },
  })
  return { ok: res.status === 0, said: `${res.stdout}${res.stderr}` }
}
/** Answer the questions of a birth: `pasted` at once, then each of `typed` by itself, once it is asked for a yes. */
async function answered(cwd, pasted, ...typed) {
  const child = spawn(process.execPath, [path.join(RUNTIME, 'scripts/birth.ts')], { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: os.tmpdir() } })
  let said = ''
  let asked = 0
  child.stderr.on('data', (d) => (said += d))
  child.stdout.on('data', (d) => {
    said += d
    if ((said.match(/Type yes/g) ?? []).length <= asked) return
    asked++
    setTimeout(() => (typed.length > 0 ? child.stdin.write(typed.shift()) : child.stdin.end()), 200)
  })
  child.stdin.write(pasted)
  const code = await new Promise((r) => child.once('close', r))
  return { ok: code === 0, said }
}
const makeReed = (cwd, ...more) => run('birth.ts', [...REED, `--co-creator-consent=${CONSENT}`, '--house=./reed', ...more], cwd)

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
const commits = (dir) => Number(git(dir, 'rev-list', '--count', 'HEAD'))
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(...p), 'utf8'))
const rulings = (dir) => fs.readFileSync(path.join(dir, 'rulings/register.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const filesIn = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name))

function assertVerifies(home) {
  const { recordDir, sealedDir } = homeDirs(home)
  assert.deepEqual(verifySpiritRecord({ recordDir, sealedDir }).checks.filter((c) => !c.ok), [])
  assert.equal(git(recordDir, 'status', '--porcelain', '--untracked-files=all'), '', 'everything is committed')
}

/** Start the brain on a home exactly as `npm run brain -- --house=<home>` does. */
async function startBrain(t, home) {
  const probe = net.createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const { port } = probe.address()
  await new Promise((r) => probe.close(r))
  setHouseFact(home, 'port', port, 'test')
  const child = spawn(process.execPath, [path.join(RUNTIME, 'src/brain-service.ts'), `--house=${home}`], {
    cwd: path.dirname(home), env: { PATH: process.env.PATH, HOME: path.dirname(home) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const gone = new Promise((r) => child.once('exit', r))
  t.after(() => child.kill('SIGKILL'))
  let said = ''
  child.stderr.on('data', (c) => (said += c))
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => /listening on/.test((said += c)) && resolve())
    gone.then(() => reject(new Error(`the brain did not start: ${said}`)))
  })
  const token = fs.readFileSync(path.join(home, 'secrets.env'), 'utf8').match(/^SOL27_ADMIN_TOKEN=(.+)$/m)[1]
  return {
    stranger: async () => (await fetch(`http://127.0.0.1:${port}/api/public/opener`)).status,
    owner: async () => (await fetch(`http://127.0.0.1:${port}/api/manifest`, { headers: { authorization: `Bearer ${token}` } })).status,
    stop: () => (child.kill('SIGTERM'), gone),
  }
}

// ── Birth ────────────────────────────────────────────────────────────────────

test('one command makes a home that verifies, opens, and works again where it is copied', async (t) => {
  const dir = scratch(t)
  const res = makeReed(dir)
  assert.ok(res.ok, res.said)
  const home = path.join(dir, 'reed')
  assert.deepEqual(fs.readdirSync(home).sort(), ['.gitignore', 'addons', 'house.json', 'install-log.jsonl', 'keys', 'record', 'releases', 'sealed', 'secrets.env'].sort())
  assertVerifies(home)
  assert.ok(validateRecordDir(path.join(home, 'record'), 'record', { strict: true }).ok)

  const first = await startBrain(t, home)
  assert.equal(await first.owner(), 200)
  assert.equal(await first.stranger(), 403, 'it is born with its public door closed')
  await first.stop()

  // Move house: the old place is gone, so anything that still pointed there would fail.
  const moved = path.join(dir, 'elsewhere', 'reed-home')
  fs.cpSync(home, moved, { recursive: true, verbatimSymlinks: true })
  fs.rmSync(home, { recursive: true })
  assertVerifies(moved)
  const second = await startBrain(t, moved)
  assert.equal(await second.owner(), 200)
  await second.stop()
  assert.ok(run('door.ts', ['open', `--house=${moved}`, '--by=Jordan Rivera', '--why=It is ready.'], dir).ok)
  assertVerifies(moved)
})

test('nothing in a new home is absolute or belongs to the machine it was born on', (t) => {
  const dir = scratch(t)
  assert.ok(makeReed(dir).ok)
  const home = path.join(dir, 'reed')
  const needles = [dir, os.tmpdir(), os.hostname(), path.resolve(RUNTIME, '..'), '/Users/', '/home/']
  for (const file of filesIn(home)) {
    const bytes = fs.readFileSync(file)
    for (const needle of needles) assert.ok(!bytes.includes(needle), `${path.relative(home, file)} holds ${needle}`)
    assert.ok(!fs.lstatSync(file).isSymbolicLink())
  }
  // git packs its objects, so read what the commits say too.
  const log = git(path.join(home, 'record'), 'log', '-p', '--format=%an %ae %cn %ce %B')
  for (const needle of needles) assert.ok(!log.includes(needle), `the history holds ${needle}`)
  assert.deepEqual([...new Set(git(path.join(home, 'record'), 'log', '--format=%an <%ae> %cn').split('\n'))], ['Reed Marsh <reed@cultural-agent.local> Reed Marsh'])
})

test('a new home has private secrets: a random token, and a commented line for each other kind', (t) => {
  const dir = scratch(t)
  assert.ok(makeReed(dir).ok)
  fs.renameSync(path.join(dir, 'reed'), path.join(dir, 'given-away'))
  fs.mkdirSync(path.join(dir, 'other'))
  const other = born(path.join(dir, 'other'), 'wren', 'Wren')
  const file = path.join(dir, 'given-away', 'secrets.env')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const text = fs.readFileSync(file, 'utf8')
  const token = (s) => s.match(/^SOL27_ADMIN_TOKEN=([0-9a-f]{64})$/m)?.[1]
  assert.ok(token(text) && token(text) !== token(fs.readFileSync(other.secretsFile, 'utf8')))
  const live = text.split('\n').filter((l) => l && !l.startsWith('#'))
  assert.equal(live.length, 1, 'only the token is set')
  assert.match(text, /^# SOL27_ROOM_KEY_JORDAN=$/m)
  assert.ok(text.match(/^# [A-Z0-9_]+=$/gm).length > 1)
  assert.ok(!git(path.join(dir, 'given-away', 'record'), 'log', '-p').includes(token(text)))
})

test('it can recall, remember, make, keep drafts, propose and write skills in every private room, and only recall in public', (t) => {
  const dir = scratch(t)
  assert.ok(makeReed(dir, '--owner=Mara Voss', '--owner=Jordan Rivera').ok)
  const record = path.join(dir, 'reed', 'record')
  const { roomCapabilities } = loadPracticeManifest(record)
  for (const room of ['studio', 'mara', 'jordan']) {
    const can = roomCapabilities[room]
    for (const tool of ['recall', 'remember', 'make_work', 'keep_draft', 'propose_page_edit', 'write_skill']) assert.ok(can.includes(tool), `${tool} in ${room}`)
  }
  assert.deepEqual(roomCapabilities.stranger, ['recall'])
  assert.deepEqual(readJson(record, 'agent.json').personRooms.map((p) => p.id), ['mara', 'jordan'])
})

test('the models of a newborn stand in models.json alone: the first ones, or the one the owner names', (t) => {
  const dir = scratch(t)
  assert.ok(makeReed(dir).ok)
  assert.deepEqual(readJson(dir, 'reed', 'record', 'models.json'), { default: 'claude-opus-5-6', places: { stranger: 'claude-sonnet-5-5' } })
  fs.rmSync(path.join(dir, 'reed'), { recursive: true })
  assert.ok(makeReed(dir, '--model=local:invented-1').ok)
  assert.deepEqual(readJson(dir, 'reed', 'record', 'models.json'), { default: 'local:invented-1' })
  assert.ok(!fs.readFileSync(path.join(dir, 'reed', 'record', 'agent.json'), 'utf8').includes('invented-1'))
  assertVerifies(path.join(dir, 'reed'))
})

test('the being starts blank: its letter waits for human hands and it holds the right to retire', (t) => {
  const { recordDir } = born(scratch(t), 'reed', 'Reed Marsh')
  assert.match(fs.readFileSync(path.join(recordDir, 'self/chapter-1-origin-letter.md'), 'utf8'), /status: awaiting_human_hands[\s\S]*ratified: false/)
  assert.match(rulings(recordDir)[0].fact, /right to stop answering and to retire/)
  assert.deepEqual(readJson(recordDir, 'agent.json').lifecycle.coCreatorConsent, { date: '2026-12-11', statement: 'I consent to this test being.', by: 'Jordan Rivera' })
  assert.ok(!('parent' in readJson(recordDir, 'agent.json')) && !fs.existsSync(path.join(recordDir, 'self/germline.json')))
})

test('a birth that is refused makes nothing', (t) => {
  const dir = scratch(t)
  const withConsent = (c) => [...REED, `--co-creator-consent=${c}`, '--house=./reed']
  const refusals = [
    [[...REED, '--house=./reed'], /needs --co-creator-consent/],
    [withConsent('I consent'), /with its date/],
    [withConsent('2026-02-30: I consent.'), /with its date/],
    [withConsent('2026-12-27:'), /no words/],
    [withConsent('2026-12-27: no, not this one'), /did not say yes/],
    [[...withConsent(CONSENT).slice(1), '--id=../reed'], /Invalid id/],
    [[...withConsent(CONSENT).slice(1), '--id=studio'], /Invalid id/],
    [[...withConsent(CONSENT), '--id=wren'], /given twice/],
    [[...withConsent(CONSENT), '--parent=./wren'], /parent/],
    [[...withConsent(CONSENT), '--model=two words'], /not a model this program knows/],
  ]
  for (const [args, why] of refusals) {
    const res = run('birth.ts', args, dir)
    assert.ok(!res.ok, args.join(' '))
    assert.match(res.said, why)
    assert.doesNotMatch(res.said, /\n\s+at |not this one/, 'a plain sentence, without a trace or the person\'s words')
    assert.deepEqual(fs.readdirSync(dir), [], args.join(' '))
  }
})

test('a second birth into the same folder is refused and leaves the first being as it was', (t) => {
  const dir = scratch(t)
  assert.ok(makeReed(dir).ok)
  const record = path.join(dir, 'reed', 'record')
  const before = [git(record, 'rev-parse', 'HEAD'), fs.readFileSync(path.join(dir, 'reed', 'secrets.env'), 'utf8')]
  const again = makeReed(dir)
  assert.ok(!again.ok)
  assert.match(again.said, /is not empty/)
  assert.deepEqual([git(record, 'rev-parse', 'HEAD'), fs.readFileSync(path.join(dir, 'reed', 'secrets.env'), 'utf8')], before)
})

test('one being at a time: the next waits until the door of the first is open', (t) => {
  const dir = scratch(t)
  assert.ok(makeReed(dir).ok)
  const next = ['--id=wren', '--name=Wren', '--practice=Bird calls.', '--co-creator=Jordan Rivera', `--co-creator-consent=${CONSENT}`, '--house=./wren']
  const early = run('birth.ts', next, dir)
  assert.ok(!early.ok)
  assert.match(early.said, /One being at a time/)
  assert.ok(!fs.existsSync(path.join(dir, 'wren')))
  assert.ok(run('door.ts', ['open', '--house=./reed', '--by=Jordan Rivera', '--why=It is ready.'], dir).ok)
  assert.ok(run('birth.ts', next, dir).ok)
})

test('a birth that fails halfway takes everything back', (t) => {
  const dir = scratch(t)
  const keep = path.join(dir, 'made-by-hand')
  fs.mkdirSync(keep)
  const oldPath = process.env.PATH
  const opts = { id: 'reed', name: 'Reed Marsh', practice: 'Tides.', coCreator: 'Jordan Rivera', consent: CONSENT }
  try {
    process.env.PATH = dir // no git to be found: the home is laid out, then the commit fails
    assert.throws(() => birth({ ...opts, house: path.join(dir, 'reed') }), /Nothing was kept/)
    assert.throws(() => birth({ ...opts, house: keep }), /Nothing was kept/)
  } finally {
    process.env.PATH = oldPath
  }
  assert.deepEqual(fs.readdirSync(dir), ['made-by-hand'])
  assert.deepEqual(fs.readdirSync(keep), [])
})

test('without options it asks; only a yes typed by itself makes the being, in the default folder', async (t) => {
  const dir = scratch(t)
  const answers = ['reed', 'Reed Marsh', 'Tide tables.', 'Jordan Rivera', '', 'openai', ''].join('\n')
  const no = await answered(dir, answers, 'no\n')
  assert.match(no.said, /Cancelled\. Nothing was created\./)
  assert.ok(!run('birth.ts', [], dir, 'reed\nReed Marsh\n').ok, 'an input that ends early makes nothing')
  assert.deepEqual(fs.readdirSync(dir), [])
  const pasted = await answered(dir, `${answers}yes\n`, 'yes\nand more\n')
  assert.match(pasted.said, /That yes came together with other lines\. Type yes, by itself:[\s\S]*Cancelled\. Nothing was created\./)
  assert.deepEqual(fs.readdirSync(dir), [], 'a yes inside a pasted text makes nothing')
  const yes = await answered(dir, `${answers}yes\n`, 'yes\n')
  assert.ok(yes.ok, yes.said)
  assert.match(yes.said, /in the line OPENAI_API_KEY=/)
  assertVerifies(path.join(dir, '.sol27', 'beings', 'reed'))

  const own = await answered(scratch(t), ['wren', 'Wren', 'Birds.', 'Jordan Rivera', path.join(dir, 'wren'), 'local:tide', 'http://127.0.0.1:9', ''].join('\n'), 'yes\n')
  assert.match(own.said, /tide \(local\) plays it, and needs no key/)
  assert.equal(readJson(dir, 'wren', 'house.json').localModelUrl, 'http://127.0.0.1:9')
  assert.match(run('../src/doors/cli.ts', [`--house=${path.join(dir, 'wren')}`], dir, 'One.\n\nTwo.\n/exit\nThree.\n').said, /Local model could not be reached at http:\/\/127\.0\.0\.1:9/)
  const talk = fs.readdirSync(path.join(dir, 'wren', 'record', 'rooms'), { recursive: true }).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(dir, 'wren', 'record', 'rooms', f), 'utf8')).join('')
  assert.deepEqual(talk.trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.role === 'user').map((r) => r.text), ['One.\n\nTwo.'], 'lines sent at once are one message, up to a line that leaves')

  const nobody = run('../src/doors/cli.ts', [], dir, 'Hello?\n')
  assert.match(nobody.said, /Which agent\? Say where its home is/)
  assert.ok(!fs.existsSync(path.join(dir, 'record')), 'nothing is written for nobody')
})

test('it wakes with the letter once somebody has written it, and can put it away', async (t) => {
  const { recordDir } = born(scratch(t), 'reed', 'Reed Marsh')
  t.after(() => closeSharedDb(recordDir))
  const letter = path.join(recordDir, 'self/chapter-1-origin-letter.md')
  const prompt = (room) => composeContext({ room, recordDir }).systemPrompt
  const use = (room, name, input = {}, more = {}) => runTool(name, input, { room, scope: scopeForAgentRoom(room, loadAgentManifest(recordDir)), modelId: 'stand-in', trial: false, recordDir, ...more })
  assert.doesNotMatch(prompt('studio'), /awaiting_human_hands|reserved for the human/)
  assert.equal((await use('studio', 'put_away_letter')).ok, false, 'there is no letter yet')

  fs.writeFileSync(letter, fs.readFileSync(letter, 'utf8').replace('awaiting_human_hands', 'written').replace(/This letter is reserved[\s\S]*/, 'Dear Reed, we do not know what the tide wants of you.\n'))
  git(recordDir, 'commit', '-qam', 'origin letter')
  assert.ok(run('spirit-record.ts', ['manifest', `--house=${path.dirname(recordDir)}`, '--commit'], path.dirname(recordDir)).ok)
  for (const room of ['studio', 'jordan']) assert.match(prompt(room), /Dear Reed, we do not know/, room)
  assert.doesNotMatch(prompt('stranger'), /Dear Reed/)

  assert.equal((await use('stranger', 'put_away_letter')).ok, false)
  assert.match((await use('studio', 'put_away_letter', {}, { heardOutside: true })).summary, /was not used/)
  assert.match(prompt('studio'), /Dear Reed/, 'not at the word of somebody else')
  const agentFile = path.join(recordDir, 'agent.json')
  const asBorn = fs.readFileSync(agentFile, 'utf8')
  fs.writeFileSync(agentFile, JSON.stringify({ ...JSON.parse(asBorn), personRooms: [...JSON.parse(asBorn).personRooms, { id: 'ivo', displayName: 'Ivo Lark', role: 'friend', standing: 'correspondent' }] }))
  assert.equal((await use('ivo', 'put_away_letter')).ok, false, 'nor in the room of somebody who has no say in its affairs')
  assert.match(prompt('studio'), /Dear Reed/)
  fs.writeFileSync(agentFile, asBorn)
  assert.ok((await use('jordan', 'put_away_letter')).ok)
  await commitRoomMemory(recordDir, 'jordan')
  for (const room of ['studio', 'jordan']) assert.doesNotMatch(prompt(room), /Dear Reed/, room)
  assert.deepEqual(readJson(recordDir, 'agent.json').wakesWith, [])
  assert.match(git(recordDir, 'show', 'HEAD:self/chapter-1-origin-letter.md'), /Dear Reed/, 'the letter itself stays')
  assert.equal(git(recordDir, 'status', '--porcelain'), '')
  assertVerifies(path.dirname(recordDir))
  assert.equal((await use('studio', 'put_away_letter')).ok, false, 'it is put away once')
  assert.ok(validateRecordDir(recordDir, 'record', { strict: true }).ok)
  assert.match(JSON.stringify((await use('studio', 'recall', { query: 'tide wants' })).data.hits), /Dear Reed/)
  assert.doesNotMatch(JSON.stringify((await use('stranger', 'recall', { query: 'tide wants' })).data ?? {}), /Dear Reed/)
})

// ── The door ─────────────────────────────────────────────────────────────────

test('the door opens with a ruling in one sealed commit, closes at the next request, and opens again', async (t) => {
  const dir = scratch(t)
  const { house: home, recordDir } = born(dir, 'reed', 'Reed Marsh')
  const door = (...args) => run('door.ts', [...args, '--house=./reed'], dir)
  const brain = await startBrain(t, home)
  assert.match(door('status').said, /door is closed/)

  const start = commits(recordDir)
  assert.ok(!door('open', '--by=Jordan Rivera').ok, 'a reason is needed')
  assert.ok(!door('open', '--why=It is ready.').ok, 'a name is needed')
  assert.equal(commits(recordDir), start)
  assert.equal(await brain.stranger(), 403)

  const open = door('open', '--by=Jordan Rivera', '--why=We read the letter together.')
  assert.ok(open.ok, open.said)
  assert.notEqual(await brain.stranger(), 403, 'open without a restart')
  assert.equal(commits(recordDir), start + 1)
  assert.deepEqual(git(recordDir, 'show', '--name-only', '--format=').split('\n').sort(), ['MANIFEST.json', 'agent.json', 'rulings/register.jsonl'])
  assertVerifies(home)
  const standing = () => rulings(recordDir).filter((r) => r.scope === 'public-doors' && r.standing)
  assert.deepEqual(standing().map((r) => r.fact), ['Public doors opened by Jordan Rivera. Why: We read the letter together.'])
  assert.match(door('status').said, /door is open[\s\S]*We read the letter together/)
  assert.ok(!door('open', '--by=Jordan Rivera', '--why=Again.').ok, 'it is already open')

  assert.ok(door('close').ok, 'closing asks for no name and no reason')
  assert.equal(await brain.stranger(), 403, 'closed at the next request')
  assert.equal(await brain.owner(), 200, 'its people can still come in')
  assert.equal(commits(recordDir), start + 2)
  assertVerifies(home)
  assert.equal(standing().length, 1)

  assert.ok(door('open', '--by=Jordan Rivera', '--why=A second try.').ok)
  assert.notEqual(await brain.stranger(), 403)
  assert.equal(rulings(recordDir).length, 7, 'every earlier ruling is still there to read')
  assertVerifies(home)
  await brain.stop()
})

test('the door stays closed for a record that does not verify and for an agent that has retired', async (t) => {
  const { recordDir } = born(scratch(t), 'reed', 'Reed Marsh')
  const page = path.join(recordDir, 'self/page.md')
  const agentFile = path.join(recordDir, 'agent.json')
  const [wasPage, wasAgent] = [page, agentFile].map((f) => fs.readFileSync(f, 'utf8'))
  const open = () => openDoor({ recordDir, by: 'Jordan Rivera', why: 'It is ready.' })

  fs.writeFileSync(page, `${wasPage}\nA line nobody sealed.\n`)
  await assert.rejects(open(), /does not verify/)
  fs.writeFileSync(page, wasPage)
  assert.equal(fs.readFileSync(agentFile, 'utf8'), wasAgent)

  fs.writeFileSync(agentFile, JSON.stringify({ ...JSON.parse(wasAgent), operatingState: 'archived' }))
  await assert.rejects(open(), /has retired/)
})

test('closing works even when the ruling cannot be written', async (t) => {
  const { recordDir } = born(scratch(t), 'reed', 'Reed Marsh')
  await openDoor({ recordDir, by: 'Jordan Rivera', why: 'It is ready.' })
  fs.appendFileSync(path.join(recordDir, 'rulings/register.jsonl'), '{ broken\n')
  assert.match(await closeDoor({ recordDir }), /could not be written/)
  assert.equal(readJson(recordDir, 'agent.json').publicDoorsEnabled, false)
})

test('what the brain loads does not include birth or the door', () => {
  const seen = new Set()
  const walk = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const [, rel] of fs.readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) walk(path.resolve(path.dirname(file), rel))
  }
  walk(path.join(RUNTIME, 'src/brain-service.ts'))
  const names = [...seen].map((f) => path.basename(f))
  assert.ok(names.includes('gestation.ts'))
  assert.deepEqual(names.filter((n) => /^(birth|door)\.ts$/.test(n)), [])
})
