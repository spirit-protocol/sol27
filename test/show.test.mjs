/** One command makes an agent's public place, and one more a World of places. */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveFolder } from '../tools/open-folder.mjs'
import { born } from './helpers/being.mjs'
import { makeReed } from './helpers/reed-marsh.mjs'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

stayOffline()
const ROOT = path.resolve(import.meta.dirname, '..')
const CANARY = 'CANARY the heron keeps this to itself'
let tmp, reed, wren
const at = (...p) => path.join(tmp, ...p)
const read = (...p) => fs.readFileSync(at(...p), 'utf8')
const json = (...p) => JSON.parse(read(...p))
/** As a person runs it, standing in `tmp`. */
function npm(script, ...args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, script), ...args], { cwd: tmp, env: offlineEnv(), encoding: 'utf8', timeout: 60_000 })
  // Node before 26 says of its own that SQLite is new.
  const err = r.stderr.replace(/^\(.*(ExperimentalWarning|trace-warnings).*\n/gm, '')
  return { code: r.status, out: r.stdout, err, all: r.stdout + err }
}
const show = (...args) => npm('runtime/scripts/show.ts', ...args)
const world = (...args) => npm('tools/world.mjs', ...args)
const door = (what, home) => npm('runtime/scripts/door.ts', what, '--by=Ada Quill', '--why=It is ready.', `--house=${home}`)

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-show-')))
  reed = await makeReed(at('reed-home'), { secret: CANARY })
  reed.home = path.dirname(reed.recordDir)
  if (!fs.existsSync(path.join(reed.home, 'house.json'))) npm('runtime/scripts/house.ts', 'init', `--house=${reed.home}`)
  wren = born(at('homes'), 'wren', 'Wren Tidewater', 'Ada Quill').house
})
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test('from a running agent to its public place in two commands, and two places into one World in one more', () => {
  const closed = show(`--house=${wren}`)
  assert.equal(closed.code, 1)
  assert.match(closed.err, /^Nothing of Wren Tidewater is public yet\. Open its public door, then run this again: npm run door -- open .*\n$/)
  assert.equal(fs.existsSync(at('places')), false)

  assert.equal(door('open', wren).code, 0)
  const made = show(`--house=${wren}`)
  assert.equal(made.code, 0, made.all)
  assert.match(made.out, /^Wren Tidewater's place is ready: places\/wren \(/)
  assert.match(made.out, /None of its work is in it yet, because it has made none\./)
  assert.match(read('places/wren/index.html'), /<title>Wren Tidewater<\/title>[\s\S]*Made with sol27\. Raise your own\./)

  assert.equal(show(`--house=${reed.home}`).code, 0)
  const walk = world()
  assert.equal(walk.code, 0, walk.all)
  assert.equal(read('places/agents.txt'), '# World\nreed-marsh\nwren\n')
  assert.deepEqual(json('places/world.json').entrances.map((e) => e.place), ['reed-marsh/', 'wren/'])
  // The World links to every place, by a road that stays when the folder is put somewhere else.
  assert.match(read('places/index.html'), /href="wren\/"[\s\S]*Made with sol27\. Raise your own\./)
  // All of it is public, and nothing private is in any of it.
  const all = fs.readdirSync(at('places'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name)))
  assert.ok(all.some((b) => b.includes('Cormorants dry their wings')), 'Reed published this')
  for (const secret of [CANARY, tmp, 'SOL27_ADMIN_TOKEN']) assert.ok(all.every((b) => !b.includes(secret)), secret)
})

test('a line in the list joins, taking it out leaves, and the name is on the first line', () => {
  fs.writeFileSync(at('places/agents.txt'), '# Low water\nwren\n')
  assert.match(world().out, /^Low water: one walk through 1 agent /)
  assert.match(world('places/reed-marsh', 'https://user:hunter2@reed.example/', 'places/nobody').err, /Left out: https:\/\/reed\.example\/\. .*\nLeft out: .*nobody/)
  assert.equal(read('places/agents.txt'), '# Low water\nwren\nreed-marsh\n', 'only who could be entered is written down')
  assert.match(world('--title=High water').out, /^High water: one walk through 2 agents/)
  assert.equal(read('places/agents.txt'), '# High water\nwren\nreed-marsh\n')
  // Somewhere else, the same places stand in another World.
  assert.match(world('--out=other', 'places/wren').out, /wren stands in another folder/)
  assert.equal(read('other/agents.txt'), '# World\n../places/wren\n')
  // An agent's home is never a place, and nothing is written.
  const home = world('--out=wrong', wren)
  assert.equal(home.code, 1)
  assert.match(home.err, /private folder/)
  assert.equal(fs.existsSync(at('wrong')), false)
  assert.match(world('--out=empty').err, /^There is no place to walk to yet\. Make one: npm run show/)
})

test('whoever is taken out of the list is told of until their folder is gone too', () => {
  fs.writeFileSync(at('places/agents.txt'), '# World\nwren\n')
  assert.match(world('--check').out, /reed-marsh: taken out\. It is no longer in the list\.\n[\s\S]*Run npm run world again/)
  const beside = /Not in this World, but in the same folder, so everyone could still open it there: reed-marsh\. Take that folder out of places, or add a line for it\./
  assert.match(world().out, beside)
  fs.appendFileSync(at('places/agents.txt'), './reed-marsh/\n')
  assert.match(world('--check').out, /^wren: same\nreed-marsh: new\. /)
  assert.doesNotMatch(world().out, beside)
  assert.equal(world('--check').code, 0)
})

test('it says why none of its work is there: none made, or kept for a room', () => {
  const works = path.join(wren, 'record/works/works.jsonl')
  const before = fs.readFileSync(works, 'utf8')
  const work = { id: 'w-kept', kind: 'writing', title: 'Kept', text: 'For the studio.', date: '2026-12-27', telling: 'private_self', written_by: 'wren', source: 'test', sha256: '0'.repeat(64) }
  for (const ratified of [true, false]) {
    fs.writeFileSync(works, `${before}${JSON.stringify({ ...work, ratified })}\n`)
    const made = show(`--house=${wren}`)
    assert.equal(made.code, 0, made.all)
    assert.match(made.out, /None of its work is in it: all it has made so far is kept for a room, or for one person\./)
  }
  fs.writeFileSync(works, before)
})

test('its place links to the World it was told of, from then on', () => {
  assert.equal(show(`--house=${wren}`, '--world=https://world.example/').code, 0)
  assert.equal(json('places/wren/api/pack-info.json').world, 'https://world.example/')
  assert.match(read('places/wren/llms.txt'), /In a World with other agents: https:\/\/world\.example\//)
  assert.equal(show(`--house=${wren}`).code, 0)
  assert.equal(json('places/wren/api/pack-info.json').world, 'https://world.example/')
  assert.equal(show(`--house=${wren}`, '--world=').code, 0)
  assert.equal(json('places/wren/api/pack-info.json').world, undefined)
  assert.equal(show(`--house=${wren}`, '--world=javascript:alert(1)').code, 1)
  assert.equal(show(`--house=${wren}`, '--talk=https://wren.example/talk').code, 0)
  assert.equal(json('places/wren/record/wren.json').agent.encounterUrl, 'https://wren.example/talk')
  assert.equal(show(`--house=${wren}`, '--talk=').code, 0)
  assert.equal(json('places/wren/record/wren.json').agent.encounterUrl, undefined)
})

test('it never writes over what is not its own place, nor into its home', () => {
  fs.mkdirSync(at('mine'))
  fs.writeFileSync(at('mine/letter.txt'), 'Keep me.')
  assert.match(show(`--house=${wren}`, '--out=mine').err, /holds something else\. Nothing was changed/)
  assert.match(show(`--house=${wren}`, '--out=places/reed-marsh').err, /holds something else/)
  assert.equal(read('mine/letter.txt'), 'Keep me.')
  fs.symlinkSync(wren, at('road'))
  for (const out of [path.join(wren, 'public'), wren, at('road/public')]) assert.match(show(`--house=${wren}`, `--out=${out}`).err, /its home is private/, out)
  // When it cannot be made, the place that stands stays.
  const before = read('places/wren/DEPLOY-MANIFEST.json')
  const file = path.join(wren, 'record/privacy/markers.json')
  const markers = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(markers), markers: ['three'] }))
  const failed = show(`--house=${wren}`)
  fs.writeFileSync(file, markers)
  if (failed.code !== 0) assert.equal(read('places/wren/DEPLOY-MANIFEST.json'), before)
  assert.deepEqual(fs.readdirSync(at('places')).filter((n) => n.startsWith('.')), [])
  // With the door closed again, nothing new goes out.
  assert.equal(door('close', wren).code, 0)
  assert.equal(show(`--house=${wren}`).code, 1)
})

test('what opens on this machine is the folder and nothing beside it', async (t) => {
  fs.mkdirSync(at('site/room'), { recursive: true })
  fs.writeFileSync(at('site/room/index.html'), 'A room.')
  fs.writeFileSync(at('site/.hidden'), 'no')
  fs.symlinkSync(at('mine/letter.txt'), at('site/out.txt'))
  const { server, address } = await serveFolder(at('site'), 0)
  t.after(() => server.close())
  assert.equal(server.address().address, '127.0.0.1')
  const get = (p, init) => fetch(address + p, { headers: { connection: 'close' }, ...init })
  assert.equal(await (await get('room')).text(), 'A room.')
  for (const p of ['.hidden', 'out.txt', '%2e%2e/mine/letter.txt', 'nothing', '%']) assert.equal((await get(p)).status, 404, p)
  assert.equal((await get('room/', { method: 'POST' })).status, 405)
})

test('the old command still works, and says the new name', () => {
  const old = npm('tools/export-static-bundle.mjs', '--record-dir', path.join(ROOT, 'example-record'), '--out', at('old'), '--skip-thumbs')
  assert.equal(old.code, 0, old.all)
  assert.match(old.err, /npm run show -- --house=<home> is the new name/)
})
