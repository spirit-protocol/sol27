/** The paths a person types: `~` is their home folder, and nothing private goes into the program's own checkout. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { typedPath } from '../record/typed-path.mjs'
import { readHouse, setHouseFact } from '../runtime/src/kernel/house.ts'
import { birth } from '../runtime/src/kernel/birth.ts'

const RUNTIME = path.join(import.meta.dirname, '..', 'runtime')
const REED = ['--id=reed', '--name=Reed Marsh', '--practice=Tide tables.', '--co-creator=Jordan Rivera', '--co-creator-consent=2026-12-27: I consent to this birth.']

/** A person's home folder, and in it a checkout of the program that every command is run from. */
function person(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-typed-')))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const kit = path.join(home, 'kit')
  fs.mkdirSync(path.join(kit, '.git'), { recursive: true })
  fs.mkdirSync(path.join(kit, 'runtime/src/kernel'), { recursive: true })
  fs.writeFileSync(path.join(kit, 'runtime/src/kernel/house.ts'), '')
  // A new server: Git knows nobody there, and makes no name up.
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tuseConfigOnly = true\n')
  const run = (script, ...args) => {
    const input = Array.isArray(args.at(-1)) ? args.pop().join('\n') : undefined
    const res = spawnSync(process.execPath, [path.join(RUNTIME, script), ...args], { cwd: kit, input, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir() } })
    return { ok: res.status === 0, said: `${res.stdout}${res.stderr}` }
  }
  const untouched = () => assert.deepEqual(fs.readdirSync(kit).sort(), ['.git', 'runtime'], 'nothing was made in the checkout')
  return { home, kit, run, untouched }
}

test('a leading ~ is the home folder, and no other ~ is', () => {
  const home = os.homedir()
  assert.equal(typedPath('~'), home)
  assert.equal(typedPath('~/a b/c'), path.join(home, 'a b/c'))
  assert.equal(typedPath('~/a', '/srv/agent'), path.join(home, 'a'))
  assert.equal(typedPath('~reed/a', '/srv'), '/srv/~reed/a')
  assert.equal(typedPath('a~/~', '/srv'), '/srv/a~/~')
  assert.equal(typedPath('/srv/~', '/x'), '/srv/~')
})

test('an agent is born, copied, restored and shown where ~ says, and the checkout stays as it was', (t) => {
  const { home, run, untouched } = person(t)
  const born = run('scripts/birth.ts', ...REED, '--house=~/agents/reed')
  assert.ok(born.ok, born.said)
  const backup = run('scripts/house.ts', 'backup', '--to=~/Backups', '--by=Mara Lind', '--house=~/agents/reed')
  assert.ok(backup.ok, backup.said)
  const [set] = fs.readdirSync(path.join(home, 'Backups/reed')).filter((n) => /^2\d{3}/.test(n))
  const restored = run('scripts/house.ts', 'restore', `--from=~/Backups/reed/${set}`, '--by=Mara Lind', '--house=~/again')
  assert.ok(restored.ok, restored.said)
  assert.ok(fs.existsSync(path.join(home, 'again/record/agent.json')))
  const opened = run('scripts/door.ts', 'open', '--by=Mara Lind', '--why=It is ready.', '--house=~/again')
  assert.ok(opened.ok, opened.said)
  const moved = run('scripts/house.ts', 'move-in', '--from=~/again/record', '--sealed=~/again/sealed', '--keys=~/again/keys', '--by=Mara Lind', '--house=~/third')
  assert.ok(moved.ok, moved.said)
  assert.ok(run('scripts/house.ts', 'set', 'backupDir', '~/Backups', '--by=Mara Lind', '--house=~/third').ok)
  assert.match(run('scripts/house.ts', 'status', '--house=~/third').said, new RegExp(`backup folder: +${home}/Backups\\n`))
  const open = run('scripts/door.ts', 'open', '--by=Mara Lind', '--why=It is ready.', '--house=~/agents/reed')
  assert.ok(open.ok, open.said)
  const show = run('scripts/show.ts', '--out=~/site/reed', '--no-open', '--house=~/agents/reed')
  assert.ok(show.ok, show.said)
  assert.ok(fs.existsSync(path.join(home, 'site/reed/index.html')))
  untouched()
})

test('the folder a birth asks for may begin with ~', (t) => {
  const { kit, run, untouched } = person(t)
  // It ends before the yes: enough to see that nothing is made here either way.
  assert.ok(!run('scripts/birth.ts', ['reed', 'Reed Marsh', 'Tide tables.', 'Jordan Rivera', '~/agents/reed', '']).ok)
  untouched()
  const home = process.env.HOME
  process.env.HOME = path.dirname(kit)
  try {
    const made = birth({ id: 'reed', name: 'Reed Marsh', practice: 'Tide tables.', coCreator: 'Jordan Rivera', consent: '2026-12-27: I consent to this birth.', house: '~/agents/reed' })
    assert.equal(made.house, path.join(path.dirname(kit), 'agents/reed'))
  } finally {
    process.env.HOME = home
  }
  untouched()
})

test('no home and no backup is made in a checkout of the program, however the way there is written', (t) => {
  const { home, kit, run, untouched } = person(t)
  assert.ok(run('scripts/birth.ts', ...REED, '--house=~/reed').ok)
  assert.ok(run('scripts/house.ts', 'backup', '--to=~/Backups', '--by=Mara Lind', '--house=~/reed').ok)
  const [set] = fs.readdirSync(path.join(home, 'Backups/reed')).filter((n) => /^2\d{3}/.test(n))
  fs.symlinkSync(kit, path.join(home, 'way'))
  const house = path.join(home, 'reed')
  const facts = fs.readFileSync(path.join(house, 'house.json'), 'utf8')
  const why = /lies in the checkout of this program .*a push from there would publish what is private\. Choose a folder outside it\./
  for (const to of ['new', './a/b/new', '~/kit/new', '~/way/new', kit]) {
    for (const args of [
      ['scripts/birth.ts', ...REED, `--house=${to}`],
      ['scripts/house.ts', 'init', `--house=${to}`],
      ['scripts/house.ts', 'move-in', '--from=~/reed/record', '--by=Mara Lind', `--house=${to}`],
      ['scripts/house.ts', 'restore', `--from=~/Backups/reed/${set}`, '--by=Mara Lind', `--house=${to}`],
      ['scripts/house.ts', 'backup', `--to=${to}`, '--by=Mara Lind', '--house=~/reed'],
    ]) {
      const res = run(...args)
      assert.ok(!res.ok && why.test(res.said), `${args.join(' ')}: ${res.said}`)
      untouched()
    }
  }
  assert.match(run('scripts/house.ts', 'init', '--record=~/kit/record', '--house=~/other').said, why)
  assert.ok(!fs.existsSync(path.join(home, 'other')))
  assert.throws(() => setHouseFact(house, 'backupDir', path.join(kit, 'copies'), 'Mara Lind'), why)
  assert.equal(fs.readFileSync(path.join(house, 'house.json'), 'utf8'), facts)
  // One that already stands there still starts and can be copied out of it.
  fs.renameSync(house, path.join(kit, 'reed'))
  assert.equal(readHouse(path.join(kit, 'reed')).paths.backupDir, null)
  assert.ok(run('scripts/house.ts', 'backup', '--to=~/Backups', '--by=Mara Lind', '--house=reed').ok)
})
