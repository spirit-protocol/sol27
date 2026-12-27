/** A row that names a person is that person's, whatever its `telling` says: on every shelf, on every road out. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { keptFor, NOBODY, tellingOfText } from '../record/telling.mjs'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { readRoomNotes } from '../runtime/src/kernel/dreaming.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, scopedRecall } from '../runtime/src/kernel/index.ts'
import { publicRows, publicSelfNote } from '../runtime/src/kernel/public-record.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { loadGitAgentRecord } from '../tools/record/universal-compiler.mjs'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const ROOT = path.resolve(import.meta.dirname, '..')
const KEPT = 'saffron-6120'
const UNTOLD = 'cobalt-3371'

/** Clara's and Bram's rooms, and on each shelf a line kept for Clara that also says it is public. */
function record(t) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-named-'))
  const { recordDir } = born(out, 'reed', 'Reed Marsh', 'Clara Voss')
  const agentFile = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  agent.personRooms.push({ ...agent.personRooms[0], id: 'bram', displayName: 'Bram Osier' })
  Object.assign(agent, { publicDoorsEnabled: true, operatingState: 'active' })
  agent.lifecycle = { ...agent.lifecycle, stage: 'active', publicDoorsEnabled: true }
  fs.writeFileSync(agentFile, JSON.stringify(agent, null, 2))
  const add = (rel, ...rows) => {
    fs.mkdirSync(path.dirname(path.join(recordDir, rel)), { recursive: true })
    fs.appendFileSync(path.join(recordDir, rel), rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  }
  const said = { date: '2026-12-20', telling: 'public', public: true, written_by: 'self', ratified: true, status: 'active', standing: true }
  const words = (shelf) => `Marigold ${shelf}: the word is ${KEPT}.`
  add('rulings/register.jsonl',
    { ...said, id: 'R-1', ref: 'R-1', fact: words('ruling one'), stays_with: 'clara' },
    { ...said, id: 'R-2', ref: 'R-2', fact: words('ruling two'), confided: ['Clara'], agentDissent: words('dissent') },
    { ...said, id: 'R-3', ref: 'R-3', fact: 'Marigold law that everyone may read.', stays_with: null })
  add('claims/claims.jsonl', { ...said, claim_id: 'c-1', subject: 'marigold', attribute: 'word', value: KEPT, status: 'checked', confided_to: 'clara' })
  add('works/works.jsonl', { ...said, id: 'w-1', title: 'Marigold', kind: 'writing', text: words('work'), stays_with: 'clara' })
  add('memory/curated.jsonl', { ...said, id: 'm-1', category: 'place', text: words('memory'), staysWith: 'clara' })
  add('relations/relations.jsonl', { ...said, id: 'rel-1', displayName: 'Marigold keeper', entityType: 'human', role: 'keeper', roles: ['keeper'], publicBio: words('relation'), stays_with: 'clara' })
  fs.writeFileSync(path.join(recordDir, 'memory', 'exhibitions.json'), JSON.stringify({ EXHIBITIONS: [{ slug: 'tide-room', title: 'Tide room', description: `A show not announced: ${UNTOLD}.`, embargo: '2027-02-01' }, { slug: 'low-water', title: 'Low water', description: `Another: ${UNTOLD}.`, unannounced: true }, { slug: 'marigold', title: 'Marigold show', description: words('exhibition'), public: true, telling: 'public', stays_with: 'clara' }] }))
  fs.mkdirSync(path.join(recordDir, 'journal'), { recursive: true })
  const front = '---\nratified: true\ntelling: public\nstays_with: clara\n---\n'
  fs.writeFileSync(path.join(recordDir, 'journal', '2026-12-20.md'), `${front}${words('journal')}`)
  fs.writeFileSync(path.join(recordDir, 'self', 'settled-conduct.md'), `${front}${words('conduct')}`)
  fs.writeFileSync(path.join(recordDir, 'self', 'settled.md'), `---\ntelling: stays_with:clara\n---\n${words('settled')}`)
  execFileSync('git', ['-C', recordDir, 'add', '-A'])
  execFileSync('git', ['-C', recordDir, 'commit', '-qm', 'rows for a test'])
  closeSharedDb(recordDir)
  fs.rmSync(path.join(recordDir, '.cache'), { recursive: true, force: true })
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}

/** Each place in a text that holds what was kept, with what stands before it. */
const holding = (text) => [...text.matchAll(new RegExp(`.{0,160}${KEPT}`, 'g'))].map((m) => m[0])

/** All a room is given at the start of a turn, and all it can find. */
function heardIn(recordDir, room) {
  const scope = scopeForAgentRoom(room, loadAgentManifest(recordDir))
  const found = ['marigold', 'teasel', 'word', KEPT, ''].map((query) => scopedRecall(scope, { query, limit: 50 }, recordDir).hits)
  const named = ['ruling:R-1', 'ruling:R-2', 'claim:c-1', 'work:w-1'].map((source_id) => scopedRecall(scope, { source_id }, recordDir).hits)
  return JSON.stringify([composeContext({ room, modelId: 'local:x', recordDir }).systemPrompt, found, named])
}

test('what is kept for one person is heard in no other room, and by no stranger', (t) => {
  const recordDir = record(t)
  for (const room of ['bram', 'studio', 'stranger', 'chamber']) {
    const heard = heardIn(recordDir, room)
    assert.deepEqual(holding(heard), [], `${room} heard it`)
    assert.ok(heard.includes('Marigold law that everyone may read'), `${room} keeps what names nobody`)
  }
  assert.ok(!['stranger', 'chamber'].some((room) => heardIn(recordDir, room).includes(UNTOLD)), 'a show under embargo, or not announced, is not told outside')
  const clara = heardIn(recordDir, 'clara')
  for (const shelf of ['ruling one', 'ruling two', 'work', 'memory', 'relation', 'exhibition', 'journal', 'conduct', 'settled']) {
    assert.ok(clara.includes(`Marigold ${shelf}: the word is ${KEPT}`), `Clara's own room has the ${shelf}`)
  }
  for (const shelf of ['rulings', 'claims', 'works', 'memory', 'relations', 'exhibitions']) {
    assert.ok(!JSON.stringify(publicRows(recordDir, shelf)).includes(KEPT), shelf)
  }
  assert.equal(publicSelfNote(recordDir, 'self/settled-conduct.md'), '')
})

test('it is in nothing that is exported, for the public or for stewards', (t) => {
  const recordDir = record(t)
  for (const includeStewards of [false, true]) {
    const rec = loadGitAgentRecord({ recordDir, includeStewards })
    const all = JSON.stringify(rec.rec ?? rec)
    assert.deepEqual(holding(all), [], `stewards: ${includeStewards}`)
    assert.ok(all.includes('Marigold law that everyone may read'))
  }
  const site = path.join(path.dirname(recordDir), 'site')
  const made = spawnSync(process.execPath, [path.join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', recordDir, '--out', site, '--clean'], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  for (const f of fs.readdirSync(site, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) assert.ok(!fs.readFileSync(path.join(f.parentPath, f.name)).includes(KEPT), f.name)
  }
})

test('two people, or a name that is no room, and it is nobody\'s; an empty name changes nothing', () => {
  const telling = (row) => keptFor(row).telling
  assert.equal(telling({ telling: 'public', stays_with: 'clara' }), 'stays_with:clara')
  assert.equal(telling({ telling: 'public', confided_by: 'clara', source: { stays_with: 'clara' } }), 'stays_with:clara')
  assert.equal(telling({ telling: 'public', source: { stays_with: 'bram' }, confided_to: 'clara' }), NOBODY)
  assert.equal(telling({ telling: 'stays_with:clara', confided: 'stays_with:clara' }), 'stays_with:clara')
  for (const row of [
    { telling: 'public', stays_with: ['clara', 'bram'] },
    { telling: 'stays_with:bram', stays_with: 'clara' },
    { telling: 'public', stays_with: 'Clara Voss' },
    { telling: 'public', confided: true },
    { telling: 'public', confided_to: { id: 'clara' } },
    { telling: 'public', confided_by: 'Clara Voss' },
    { telling: 'public', 'stays_with ': 'nobody here' },
  ]) assert.equal(telling(row), NOBODY, JSON.stringify(row))
  for (const row of [{ telling: 'public' }, { telling: 'public', stays_with: null }, { telling: 'public', confided: [] }, { telling: 'public', confided: false }]) assert.equal(keptFor(row), row)
  assert.equal(tellingOfText('---\ntelling: public\n---\nstays_with: clara'), 'public')
  assert.equal(tellingOfText('---\ntelling: public\nconfided_to: ["clara"]\n---\n'), 'stays_with:clara')
  assert.equal(tellingOfText('---\ntelling: public\nsource:\n  stays_with : clara\n---\n'), 'stays_with:clara')
  assert.equal(tellingOfText('---\nstays_with: clara\nstays_with: bram\n---\n'), NOBODY)
  assert.equal(tellingOfText('---\ntelling: stays_with:clara\n---\n'), 'stays_with:clara')
  assert.equal(tellingOfText('---\nstays_with:\n  - clara\n---\n'), NOBODY)
  // Case and spaces never decide who somebody is, and what cannot be read closes.
  for (const said of ['Stays_With:Clara', ' stays-with : clara ', 'STAYS WITH: CLARA']) assert.equal(telling({ telling: said }), 'stays_with:clara', said)
  assert.equal(telling({ telling: 'mine_to_tell', 'Stays-With': ' Clara ' }), 'stays_with:clara')
  for (const said of ['stays_with:', 'confided: Clara Voss', 'room:?', 7, ['public']]) assert.equal(telling({ telling: said }), NOBODY, String(said))
  assert.equal(telling({ telling: 'Public' }), 'Public', 'a slip never opens')
  assert.equal(tellingOfText('\uFEFF--- \r\nTelling: public\r\nStays-With: "Clara"\r\n---\r\n', 'public'), 'stays_with:clara')
  assert.equal(tellingOfText('No front matter.', 'mine_to_tell'), 'mine_to_tell')
})

test("what lies in one person's folder reaches no other room, whatever a row in it says", async (t) => {
  const recordDir = record(t)
  const day = '2026-12-20'
  const at = `${day}T10:00:00.000Z`
  const words = (shelf, telling) => `Teasel ${shelf} ${telling}: the word is ${KEPT}.`
  const tellings = [undefined, 'public', 'private_self', 'stays_with:clara', 'stays_with:bram', 'stays_with:studio']
  const put = (rel, row) => {
    const file = path.join(recordDir, 'rooms/clara', rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`)
  }
  tellings.forEach((telling, n) => {
    const said = { telling, date: day, at, room: 'clara' }
    put('summaries.jsonl', { ...said, id: `s-${n}`, summary: words('summary', telling) })
    put('history.jsonl', { ...said, session_id: `h-${n}`, turns: [{ role: 'user', text: words('history', telling) }] })
    put('facts.jsonl', { ...said, id: `f-${n}`, text: words('fact', telling) })
    put('notes.jsonl', { ...said, id: `n-${n}`, kind: 'handoff', text: words('note', telling) })
    put('memory.jsonl', { ...said, kind: 'memory', id: `mem-${n}`, topic: 'teasel', text: words('filed', telling), written_by: 'self', ratified: false, notes: ['elsewhere'] })
    put(`transcripts/${day}.jsonl`, { ...said, id: `t-${n}`, turnId: `t-${n}`, role: 'user', speaker: 'Clara Voss', time: at, text: words('spoken', telling) })
  })
  fs.writeFileSync(path.join(recordDir, 'rooms/clara/profile.md'), `---\ntelling: stays_with:bram\n---\n${words('profile', 'stays_with:bram')}`)
  for (const room of ['bram', 'studio', 'stranger', 'chamber']) assert.deepEqual(holding(heardIn(recordDir, room)), [], `${room} heard it`)
  const clara = heardIn(recordDir, 'clara')
  for (const shelf of ['summary', 'history', 'fact', 'note', 'filed', 'spoken']) {
    for (const telling of ['undefined', 'public', 'private_self', 'stays_with:clara']) assert.ok(clara.includes(words(shelf, telling)), `Clara's own room has the ${shelf}, ${telling}`)
  }
  // Marked for somebody else in Clara's folder: nobody's, until a person sets it right.
  assert.ok(!/Teasel \w+ stays_with:(bram|studio)/.test(clara), 'nor is it given to Clara')
  assert.deepEqual(readRoomNotes(recordDir, 'clara').map((n) => n.id), ['n-0', 'n-1', 'n-2', 'n-3'])
})
