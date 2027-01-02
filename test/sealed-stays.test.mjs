/** `move-in --sealed-stays`: sealed people who do not come along are written down, and that number is never lowered. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runHouseCli } from '../runtime/scripts/house.ts'
import { writeNewbornRecord } from '../runtime/src/kernel/birth.ts'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { openDoor } from '../runtime/src/kernel/door.ts'
import { closeSharedDb, scopedRecall } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { checkRecordCounts } from '../runtime/src/kernel/record-verify-child.ts'
import { buildRecordManifest, hashRecordFiles, sealPersonRecord, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { appendTranscriptTurn, commitRoomMemory } from '../runtime/src/kernel/tools.ts'
import { homeDirs } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const WHERE = 'the encrypted disk in the green box'
const VISITOR = `${'ef'.repeat(32)}.enc`
const today = () => new Date().toISOString().slice(0, 10)
const sealed = (text) => ({ written_by: 'person', ratified: true, entries: [{ text, written_by: 'person', ratified: true }] })
const countOf = (recordDir) => JSON.parse(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')).counts.sealed_people
const counts = (dirs) => verifySpiritRecord(dirs).checks.find((c) => c.name === 'counts')
const receiptsFile = (recordDir) => path.join(recordDir, 'receipts', `${today()}.jsonl`)
const receipts = (recordDir) => fs.readdirSync(path.join(recordDir, 'receipts')).flatMap((f) => fs.readFileSync(path.join(recordDir, 'receipts', f), 'utf8').split('\n')).filter((l) => l.includes('sealed_stays_receipt'))
const commit = (recordDir) => {
  execFileSync('git', ['add', '-A'], { cwd: recordDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '--allow-empty', '-qm', 'a day'], { cwd: recordDir, stdio: 'pipe' })
}
const mendCounts = (recordDir, change) => {
  const file = path.join(recordDir, 'MANIFEST.json')
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  change(manifest.counts)
  fs.writeFileSync(file, JSON.stringify(manifest))
}

async function house(...args) {
  const said = []
  const code = await runHouseCli(args, { out: (s) => said.push(s), err: (s) => said.push(s) }).catch((err) => (said.push(err.message), 1))
  return { code, said: said.join('\n') }
}
const moveIn = (record, home, ...more) => house('move-in', `--from=${record}`, `--house=${home}`, '--by=Clara Voss', ...more)

/** Reed with sealed people, whose files and keys lie in `box`, apart from the record. */
function oldHome(t, people = ['nell', 'omar']) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-stays-')))
  const record = path.join(top, 'old', 'reed')
  writeNewbornRecord(record, { id: 'reed', name: 'Reed Marsh', practice: 'Tide tables.', people: [], consent: { date: '2026-12-11', statement: 'I consent to this test being.', by: 'Clara Voss' } })
  const box = { sealedDir: path.join(top, 'box', 'sealed'), keysDir: path.join(top, 'box', 'keys') }
  for (const personId of people) sealPersonRecord({ ...box, recordDir: record, personId, record: sealed(`quince ${personId}`) })
  commit(record)
  const homes = ['first', 'second', 'third', 'fourth'].map((name) => path.join(top, name))
  t.after(() => {
    for (const home of homes) closeSharedDb(homeDirs(home).recordDir)
    fs.rmSync(top, { recursive: true, force: true })
  })
  return { top, record, box, homes, named: [`--sealed=${box.sealedDir}`, `--keys=${box.keysDir}`] }
}

/** The same Reed in a first home here, with the two elsewhere. */
async function away(t) {
  const old = oldHome(t)
  const moved = await moveIn(old.record, old.homes[0], `--sealed-stays=${WHERE}`)
  assert.equal(moved.code, 0, moved.said)
  return { ...old, moved, dirs: homeDirs(old.homes[0]) }
}

/** Two elsewhere by the one receipt, as first written, and `here` more in the home: nobody is missing. */
function nobodyMissing(home, here, receipt) {
  const dirs = homeDirs(home)
  assert.deepEqual(receipts(dirs.recordDir), [receipt])
  assert.equal(countOf(dirs.recordDir), 2 + here)
  assert.deepEqual(verifySpiritRecord(dirs).checks.filter((c) => !c.ok), [])
}

async function refused(moved, home, why) {
  const { code, said } = await moved
  assert.notEqual(code, 0, said)
  assert.match(said, why)
  assert.match(said, /Nothing was moved\.$/)
  assert.ok(!fs.existsSync(home))
}

test('without the flag the refusal is the old one, to the letter', async (t) => {
  const { record, homes } = oldHome(t)
  await refused(moveIn(record, homes[0]), homes[0], /^Its record says that 2 people are sealed outside it\. Say where they are, with --sealed=<folder> and --keys=<folder>\. Nothing was moved\.$/)
})

test('the flag wants a place on one line, and nothing beside it', async (t) => {
  const { record, homes, named } = oldHome(t)
  for (const where of ['', '  ', 'a box\nin a room', 'a box\n', '\ta box', 'a box\u2028', 'x'.repeat(201)]) await refused(moveIn(record, homes[0], `--sealed-stays=${where}`), homes[0], /on one line/)
  await refused(moveIn(record, homes[0], '--sealed-stays'), homes[0], /on one line/)
  for (const other of [...named, '--sealed', '--keys=']) await refused(moveIn(record, homes[0], `--sealed-stays=${WHERE}`, other), homes[0], /not both/)
})

test('the flag is refused when nobody is counted, or when sealed files or keys lie with the record', async (t) => {
  const stays = `--sealed-stays=${WHERE}`
  const none = oldHome(t, [])
  await refused(moveIn(none.record, none.homes[0], stays), none.homes[0], /counts nobody/)
  const { record, homes, box } = oldHome(t)
  for (const [from, to] of [[box.sealedDir, `${record}-sealed`], [box.keysDir, `${record}-keys`], [path.join(box.sealedDir, 'people'), path.join(record, 'people')]]) {
    fs.cpSync(from, to, { recursive: true })
    await refused(moveIn(record, homes[0], stays), homes[0], /put them where they stay first/)
    fs.rmSync(to, { recursive: true })
  }
  fs.writeFileSync(`${record}-sealed`, 'a plain file')
  await refused(moveIn(record, homes[0], stays), homes[0], /put them where they stay first/)
})

test('the record keeps how many, where, who said so and when; output, status and verify repeat it and say that nobody checked', async (t) => {
  const { record, homes } = oldHome(t)
  // The key of a visitor in the old cache stays too. And today's receipts were left without the end of their last line.
  fs.mkdirSync(path.join(record, '.cache', 'person-keys'), { recursive: true })
  fs.writeFileSync(path.join(record, '.cache', 'person-keys', VISITOR.replace('.enc', '.key')), '00')
  fs.writeFileSync(receiptsFile(record), fs.readFileSync(receiptsFile(record), 'utf8').trimEnd())
  const before = hashRecordFiles(record)
  const { code, said } = await moveIn(record, homes[0], '--sealed-stays', WHERE)
  assert.equal(code, 0, said)
  assert.deepEqual(hashRecordFiles(record), before, 'the old home is only read')
  const words = `2 people are sealed elsewhere: "${WHERE}". Clara Voss said so on ${today()}; nobody checked.`
  assert.ok(said.includes(`- ${words} Neither their files nor their keys were moved, and they cannot be brought in later yet.`), said)
  assert.ok((await house('status', `--house=${homes[0]}`)).said.includes(words))
  const dirs = homeDirs(homes[0])
  assert.equal(counts(dirs).detail, `counts match the files. ${words}`)
  const { sealed_people, kept_at, said_by, files_moved, keys_moved } = JSON.parse(receipts(dirs.recordDir)[0])
  assert.deepEqual({ sealed_people, kept_at, said_by, files_moved, keys_moved }, { sealed_people: 2, kept_at: WHERE, said_by: 'Clara Voss', files_moved: false, keys_moved: false })
  assert.deepEqual([dirs.sealedDir, dirs.keysDir].flatMap((d) => Object.keys(hashRecordFiles(d))), [])
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dirs.recordDir, encoding: 'utf8' }), '', 'all of it is committed')
  nobodyMissing(homes[0], 0, receipts(dirs.recordDir)[0])
})

test('the number holds when the manifest is built again, and verify and health fail below it', async (t) => {
  const { dirs, homes } = await away(t)
  const [receipt] = receipts(dirs.recordDir)
  const healthy = () => checkRecordCounts(dirs.recordDir, { SOL27_SEALED_DIR: dirs.sealedDir, SOL27_KEYS_DIR: dirs.keysDir }).ok
  for (const build of [dirs, { recordDir: dirs.recordDir }]) {
    fs.rmSync(path.join(dirs.recordDir, 'MANIFEST.json'))
    buildRecordManifest(build)
    nobodyMissing(homes[0], 0, receipt)
    assert.equal(healthy(), true)
  }
  for (const change of [(c) => { c.sealed_people = 1 }, (c) => delete c.sealed_people]) {
    mendCounts(dirs.recordDir, change)
    assert.equal(counts(dirs).ok, false)
    assert.equal(healthy(), false)
  }
  sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
  nobodyMissing(homes[0], 1, receipt)
  fs.rmSync(path.join(dirs.sealedDir, 'people', 'ines.enc'))
  assert.match(counts(dirs).detail, /sealed_people says 3, the sealed folder holds 0\. 2 people are sealed elsewhere/)
})

test('a receipt that says too little is never nobody: the last whole one stands, and verify names the line', async (t) => {
  const { dirs, homes } = await away(t)
  const file = receiptsFile(dirs.recordDir)
  const whole = fs.readFileSync(file, 'utf8')
  const row = JSON.parse(receipts(dirs.recordDir)[0])
  const bad = [{ sealed_people: -1 }, { sealed_people: 0 }, { sealed_people: 1.5 }, { sealed_people: '2' }, { kept_at: undefined }, { kept_at: ' ' }, { said_by: undefined }, { time: undefined }].map((less) => JSON.stringify({ ...row, ...less }))
  for (const line of [...bad, '{"kind":"sealed_stays_receipt","sealed_people":9, cut off']) {
    fs.writeFileSync(file, `${whole}${line}\n`)
    assert.equal(buildRecordManifest(dirs).counts.sealed_people, 2, line)
    assert.equal(counts(dirs).ok, false, line)
    assert.ok(counts(dirs).detail.includes(`a line in receipts/${today()}.jsonl about people sealed elsewhere says too little`))
  }
  // With no whole one left, nothing moves on.
  fs.writeFileSync(file, `${bad[0]}\n`)
  await refused(moveIn(dirs.recordDir, homes[1]), homes[1], /^In its record, a line in .* says too little: mend it by hand first\./)
  // Another line that only mentions it is no receipt.
  fs.writeFileSync(file, `${whole}{"kind":"note","text":"sealed_stays_receipt"}\n`)
  buildRecordManifest(dirs)
  assert.equal(counts(dirs).ok, true)
})

test('a later move says that sealed people came only when files did, and that it means those of the old home', async (t) => {
  const { dirs, homes } = await away(t)
  const none = await moveIn(dirs.recordDir, homes[1])
  assert.equal(none.code, 0, none.said)
  assert.doesNotMatch(none.said, /sealed came from|came along, from/)
  const second = homeDirs(homes[1])
  sealPersonRecord({ ...second, personId: 'ines', record: sealed('a boathouse') })
  const one = await moveIn(second.recordDir, homes[2])
  assert.doesNotMatch(one.said, /The people it has sealed came from/)
  assert.ok(one.said.includes(`- Those sealed in the old home itself came along, from ${second.sealedDir}.`), one.said)
})

test('verify says of a leak check that those elsewhere were not looked at, with keys and without', async (t) => {
  const { dirs } = await away(t)
  const { recordDir, sealedDir } = dirs
  const noLeak = (opts) => verifySpiritRecord(opts).checks.find((c) => c.name === 'no-leak').detail
  assert.equal(noLeak(dirs), '0 of 0 sealed person records opened and checked; 0 leaks; the 2 sealed elsewhere were not looked at')
  sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
  assert.equal(noLeak({ recordDir, sealedDir, allowPublicKeyless: true }), 'public marker fence clean (sealed keys offline); the 2 sealed elsewhere were not looked at')
})

test('status names the file of a damaged receipt line', async (t) => {
  const { dirs: { recordDir }, homes } = await away(t)
  const bad = `a line in receipts/${today()}.jsonl about people sealed elsewhere says too little: mend it by hand`
  assert.ok(!(await house('status', `--house=${homes[0]}`)).said.includes(bad))
  fs.appendFileSync(receiptsFile(recordDir), '{"kind":"sealed_stays_receipt", cut off\n')
  const { said } = await house('status', `--house=${homes[0]}`)
  assert.ok(said.includes(bad), said)
  assert.match(said, /2 people are sealed elsewhere/)
})

test('verify does not say that sealing mends a receipt line, and says so when the number is missing', async (t) => {
  const { dirs } = await away(t)
  mendCounts(dirs.recordDir, (c) => delete c.sealed_people)
  assert.match(counts(dirs).detail, /^sealed_people is missing\. 2 people are sealed elsewhere: .* \(npm run seal writes them again\)$/)
  fs.appendFileSync(receiptsFile(dirs.recordDir), '{"kind":"sealed_stays_receipt", cut off\n')
  buildRecordManifest(dirs)
  assert.equal(counts(dirs).ok, false)
  assert.equal(counts(dirs).detail, `a line in receipts/${today()}.jsonl about people sealed elsewhere says too little: mend it by hand`)
})

test('the refusal to bring them in says that they, not others, stay where they are', async (t) => {
  const { dirs, homes, named } = await away(t)
  await refused(moveIn(dirs.recordDir, homes[1], ...named), homes[1], /--sealed-stays: they stay where they are\./)
})

test('a record kept outside its home: the refusal names two ways, and both work', async (t) => {
  const { top, dirs, homes } = await away(t)
  const [receipt] = receipts(dirs.recordDir)
  sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
  commit(dirs.recordDir)
  const outside = path.join(top, 'apart', 'reed')
  fs.mkdirSync(path.dirname(outside))
  fs.renameSync(dirs.recordDir, outside)
  const facts = path.join(homes[0], 'house.json')
  fs.writeFileSync(facts, JSON.stringify({ ...JSON.parse(fs.readFileSync(facts, 'utf8')), record: outside }))
  const { said } = await moveIn(outside, homes[1])
  assert.ok(said.includes(`Copy that folder to ${outside}-sealed and its keys/ to ${outside}-keys first, or back its home up and restore it into a new one.`), said)
  assert.ok(!fs.existsSync(homes[1]))

  const backup = await house('backup', `--to=${path.join(top, 'backups')}`, '--by=Clara Voss', `--house=${homes[0]}`)
  assert.equal(backup.code, 0, backup.said)
  const sets = path.join(top, 'backups', 'reed')
  const restored = await house('restore', `--from=${path.join(sets, fs.readFileSync(path.join(sets, 'LATEST'), 'utf8').trim())}`, '--by=Clara Voss', `--house=${homes[2]}`)
  assert.equal(restored.code, 0, restored.said)
  fs.cpSync(dirs.keysDir, homeDirs(homes[2]).keysDir, { recursive: true }) // a backup never holds keys
  nobodyMissing(homes[2], 1, receipt)

  fs.cpSync(dirs.sealedDir, `${outside}-sealed`, { recursive: true })
  fs.cpSync(dirs.keysDir, `${outside}-keys`, { recursive: true })
  const moved = await moveIn(outside, homes[1])
  assert.equal(moved.code, 0, moved.said)
  nobodyMissing(homes[1], 1, receipt)
  assert.ok(fs.existsSync(path.join(homeDirs(homes[1]).keysDir, 'ines.key')))
})

test('no room is told of them or where they are', async (t) => {
  const { dirs: { recordDir } } = await away(t)
  for (const room of ['studio', 'stranger']) {
    const woken = composeContext({ room, modelId: 'local:x', recordDir }).systemPrompt
    const found = ['quince', 'nell', 'green box', 'sealed_stays_receipt'].map((query) => scopedRecall(scopeForAgentRoom(room, loadAgentManifest(recordDir)), { query, limit: 50 }, recordDir).hits)
    assert.doesNotMatch(woken + JSON.stringify(found), /quince|nell|green box/, room)
  }
})

test('a home with such a receipt does not bring them in yet, nor say they are somewhere else', async (t) => {
  const { dirs, homes, named } = await away(t)
  for (const more of [named, [named[0]], [named[1]], ['--sealed-stays=a drawer']]) await refused(moveIn(dirs.recordDir, homes[1], ...more), homes[1], /cannot be brought in yet/)
})

test('a second and a third move carry the receipt as it was, and whoever is sealed in the home comes along', async (t) => {
  const { dirs, homes } = await away(t)
  const [receipt] = receipts(dirs.recordDir)
  sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
  for (const n of [1, 2]) {
    const { code, said } = await house('move-in', `--from=${homeDirs(homes[n - 1]).recordDir}`, `--house=${homes[n]}`, '--by=Bram Oak')
    assert.equal(code, 0, said)
    assert.match(said, /- 2 people are sealed elsewhere: .* Clara Voss said so.* came along as it was\./)
    nobodyMissing(homes[n], 1, receipt)
  }
  assert.ok(fs.existsSync(path.join(homeDirs(homes[2]).keysDir, 'ines.key')))
})

/** A turn in a private room: it commits the manifest of the last commit, with the number that stood there. */
async function aTurn({ recordDir }) {
  appendTranscriptTurn({ recordDir, room: 'studio', scope: scopeForAgentRoom('studio', loadAgentManifest(recordDir)), role: 'user', text: 'Good morning.' })
  await commitRoomMemory(recordDir, 'studio')
}

test('somebody sealed here and a private turn before the commit: the next move still has everybody', async (t) => {
  const { dirs, homes } = await away(t)
  const [receipt] = receipts(dirs.recordDir)
  sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
  await aTurn(dirs)
  assert.equal(countOf(dirs.recordDir), 2, 'the turn wrote the number of the last commit')
  assert.equal(counts(dirs).ok, true, 'one more than it says is somebody sealed since, as in every home')
  assert.equal((await moveIn(dirs.recordDir, homes[1])).code, 0)
  nobodyMissing(homes[1], 1, receipt)
})

for (const turn of [false, true]) {
  test(`somebody sealed here${turn ? ', a private turn' : ''}, a backup, a restore and a move: everybody is still there`, async (t) => {
    const { top, dirs, homes } = await away(t)
    const [receipt] = receipts(dirs.recordDir)
    sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
    if (turn) await aTurn(dirs)
    const backup = await house('backup', `--to=${path.join(top, 'backups')}`, '--by=Clara Voss', `--house=${homes[0]}`)
    assert.equal(backup.code, 0, backup.said)
    const sets = path.join(top, 'backups', 'reed')
    const restored = await house('restore', `--from=${path.join(sets, fs.readFileSync(path.join(sets, 'LATEST'), 'utf8').trim())}`, '--by=Clara Voss', `--house=${homes[1]}`)
    assert.equal(restored.code, 0, restored.said)
    const moved = await moveIn(homeDirs(homes[1]).recordDir, homes[2])
    assert.equal(moved.code, 0, moved.said)
    nobodyMissing(homes[2], 1, receipt)
  })
}

test('a copied record: nobody elsewhere drops out, and one who was counted and is missing stops the move', async (t) => {
  const { top, dirs, homes, named } = await away(t)
  const [receipt] = receipts(dirs.recordDir)
  const copy = path.join(top, 'copy', 'reed')
  sealPersonRecord({ ...dirs, personId: 'ines', record: sealed('a boathouse') })
  fs.cpSync(dirs.recordDir, copy, { recursive: true })
  fs.mkdirSync(`${copy}-sealed`)
  await refused(moveIn(copy, homes[1]), homes[1], /counts 3 sealed, and only 0 would come\. 2 people are sealed elsewhere/)
  fs.rmdirSync(`${copy}-sealed`)
  await refused(moveIn(copy, homes[1], ...named), homes[1], /cannot be brought in yet/)
  await aTurn({ recordDir: copy })
  await refused(moveIn(copy, homes[1], ...named), homes[1], /cannot be brought in yet/)
  assert.equal(countOf(copy), 2, 'the number no longer tells of the one sealed since')
  await refused(moveIn(copy, homes[1]), homes[1], /sealed\/ folder of its home is not beside it/)
  // With the sealed folder of its home beside it, it is whole.
  fs.cpSync(dirs.sealedDir, `${copy}-sealed`, { recursive: true })
  fs.cpSync(dirs.keysDir, `${copy}-keys`, { recursive: true })
  assert.equal((await moveIn(copy, homes[1])).code, 0)
  nobodyMissing(homes[1], 1, receipt)
})

test('without that receipt a home with a visitor\'s file, or one person in both places, is whole as it always was', async (t) => {
  for (const more of ['a visitor', 'in both places', 'both']) {
    const { top, record, box, homes, named } = oldHome(t, ['nell'])
    assert.equal((await moveIn(record, homes[0], ...named)).code, 0)
    const dirs = homeDirs(homes[0])
    if (more !== 'in both places') fs.writeFileSync(path.join(dirs.sealedDir, 'people', VISITOR), '{}')
    if (more !== 'a visitor') fs.cpSync(path.join(box.sealedDir, 'people', 'nell.enc'), path.join(dirs.recordDir, 'people', 'nell.enc'))
    const all = more === 'both' ? 3 : 2
    assert.equal(buildRecordManifest(dirs).counts.sealed_people, all)
    commit(dirs.recordDir)
    assert.deepEqual(verifySpiritRecord(dirs).checks.filter((c) => !c.ok), [])
    assert.equal(counts(dirs).detail, 'counts match the files')
    assert.equal(checkRecordCounts(dirs.recordDir, { SOL27_SEALED_DIR: dirs.sealedDir }).ok, true)
    const backup = await house('backup', `--to=${path.join(top, 'backups')}`, '--by=Clara Voss', `--house=${homes[0]}`)
    assert.equal(backup.code, 0, backup.said)
    const sets = path.join(top, 'backups', 'reed')
    const restored = await house('restore', `--from=${path.join(sets, fs.readFileSync(path.join(sets, 'LATEST'), 'utf8').trim())}`, '--by=Clara Voss', `--house=${homes[1]}`)
    assert.equal(restored.code, 0, restored.said)
    assert.equal(countOf(homeDirs(homes[1]).recordDir), all)
    await openDoor({ ...dirs, by: 'Clara Voss', why: 'It is ready.' })
    const moved = await moveIn(homeDirs(homes[1]).recordDir, homes[2])
    assert.equal(moved.code, 0, moved.said)
  }
})
