import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, reindex } from '../runtime/src/kernel/index.ts'
import { askAlone } from '../runtime/src/kernel/mind.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { runTool } from '../runtime/src/kernel/tools.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { stayOffline } from './helpers/offline.mjs'
import { born } from './helpers/being.mjs'

stayOffline()

function being(t, id) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-waking-'))
  const { recordDir } = born(out, id, 'Waking Test Being')
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}
const wake = (recordDir, room = 'studio') => composeContext({ room, recordDir }).systemPrompt
const remember = (recordDir, room, input) =>
  runTool('remember', input, { room, scope: scopeForAgentRoom(room, loadAgentManifest(recordDir)), modelId: 'stand-in', trial: false, recordDir })
const rows = (recordDir, rel) => fs.readFileSync(path.join(recordDir, rel), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

test('a being wakes with the words of its rulings and claims', (t) => {
  const recordDir = being(t, 'wakewords')
  const prompt = wake(recordDir)
  const rulings = rows(recordDir, 'rulings/register.jsonl')
  assert.ok(rulings.length > 0)
  for (const r of rulings) assert.ok(prompt.includes(`- [${r.ref}] ${r.fact}`), r.ref)
  const claims = rows(recordDir, 'claims/claims.jsonl')
  assert.ok(claims.length > 0)
  for (const c of claims) assert.ok(prompt.includes(`${c.attribute}: ${c.value}`), c.attribute)
  assert.equal(prompt.includes('- undefined'), false)
})

test('every name the schema allows for a ruling\'s words is read; drafts and private rulings stay out of the public door', (t) => {
  const recordDir = being(t, 'wakenames')
  const base = { date: '2026-12-25', telling: 'public', written_by: 'self', ratified: true }
  fs.appendFileSync(path.join(recordDir, 'rulings', 'register.jsonl'), [
    { ...base, id: 'r-decision', status: 'standing', decision: 'Heron keeps the north wall.' },
    { ...base, id: 'r-ruling', status: 'active', ruling: 'Plover keeps the south wall.' },
    { ...base, id: 'r-draft', status: 'draft', fact: 'Nobody agreed to the west wall.' },
    { ...base, id: 'r-old', standing: false, fact: 'The old gate stays shut.' },
    { ...base, id: 'r-note', status: 'active', category: 'note', fact: 'Somebody mentioned a gate.' },
    { ...base, id: 'r-unratified', status: 'standing', ratified: false, fact: 'The tide table is unratified.' },
    { ...base, id: 'r-marked', status: 'standing', public: false, fact: 'The tide table is marked not public.' },
    { ...base, id: 'r-private', status: 'standing', telling: 'private_self', fact: 'The east wall is mine alone.' },
  ].map((r) => `${JSON.stringify(r)}\n`).join(''))
  const studio = wake(recordDir)
  const door = wake(recordDir, 'stranger')
  for (const words of ['Heron keeps the north wall.', 'Plover keeps the south wall.']) assert.ok(studio.includes(words) && door.includes(words), words)
  assert.ok(studio.includes('The east wall is mine alone.'))
  assert.equal(door.includes('The east wall is mine alone.'), false)
  for (const gone of ['west wall', 'The old gate', 'Somebody mentioned a gate']) assert.equal(studio.includes(gone) || door.includes(gone), false, gone)
  assert.equal(door.includes('The tide table'), false)
})

test('the last note left for next time is on waking, in its own room only', async (t) => {
  const recordDir = being(t, 'wakehandoff')
  fs.mkdirSync(path.join(recordDir, 'rooms', 'studio'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'rooms', 'studio', 'handoff.md'), 'Ready to begin studio work.\n')
  assert.ok(wake(recordDir).includes('Ready to begin studio work.'))
  await remember(recordDir, 'studio', { kind: 'handoff', note: 'Start with the green one.' })
  await remember(recordDir, 'studio', { kind: 'handoff', note: 'The green one is done. Start with the blue one.' })
  await remember(recordDir, 'studio', { kind: 'journal', note: 'An ordinary page about rain.' })
  const studio = wake(recordDir)
  assert.ok(studio.includes('The green one is done. Start with the blue one.'))
  for (const gone of ['Start with the green one.', 'about rain', 'Ready to begin studio work.']) assert.equal(studio.includes(gone), false, gone)
  assert.equal(wake(recordDir, 'jordan').includes('blue one'), false)
  assert.equal(wake(recordDir, 'stranger').includes('blue one'), false)
})

test('a stray line in a notes file cannot stop a waking or carry a handoff into another room', async (t) => {
  const recordDir = being(t, 'wakestray')
  await remember(recordDir, 'studio', { kind: 'handoff', note: 'Start with the green one.' })
  const line = fs.readFileSync(path.join(recordDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8')
  fs.appendFileSync(path.join(recordDir, 'rooms', 'studio', 'notes.jsonl'), 'null\n')
  fs.mkdirSync(path.join(recordDir, 'rooms', 'jordan'), { recursive: true })
  fs.appendFileSync(path.join(recordDir, 'rooms', 'jordan', 'notes.jsonl'), line)
  assert.ok(wake(recordDir).includes('Start with the green one.'))
  assert.equal(wake(recordDir, 'jordan').includes('green one'), false)
})

test('a claim made private since the last indexing, or holding an OpenAI key, never reaches the public door', (t) => {
  const recordDir = being(t, 'wakeclaims')
  const file = path.join(recordDir, 'claims', 'claims.jsonl')
  const claim = (id, attribute, value, telling = 'public') => ({ id, claim_id: id, subject: 'studio', attribute, value, fact: value, source: 'test', date: '2026-12-25', status: 'settled', telling, public: telling === 'public' })
  const born = fs.readFileSync(file, 'utf8')
  const write = (...cs) => fs.writeFileSync(file, born + cs.map((c) => `${JSON.stringify(c)}\n`).join(''))
  const key = `sk-proj-${'a1B2'.repeat(8)}`
  write(claim('c-window', 'window', 'faces the harbour'), claim('c-key', 'key', key))
  closeSharedDb(recordDir)
  reindex(recordDir)
  assert.ok(wake(recordDir, 'stranger').includes('faces the harbour'))
  assert.equal(wake(recordDir, 'stranger').includes(key), false)
  write(claim('c-window', 'window', 'faces the harbour', 'private_self'))
  assert.equal(wake(recordDir, 'stranger').includes('faces the harbour'), false)
})

test('a being that wakes with a long record has its open claims and its newest, and is told there are more', (t) => {
  const recordDir = being(t, 'wakelong')
  const row = (id, day, status = 'settled') => ({ claim_id: id, subject: 'tide', attribute: id, value: 'seen', status, telling: 'public', ts_recorded: `2027-01-${day}T09:00:00Z` })
  const days = Array.from({ length: 28 }, (_, i) => String(i + 1).padStart(2, '0'))
  const claims = [row('zz-open', '01', 'open'), row('aa-oldest', '01'), ...days.map((d) => row(`m-${d}`, d)), row('zz-newest', '31')]
  fs.appendFileSync(path.join(recordDir, 'claims', 'claims.jsonl'), claims.map((c) => `${JSON.stringify(c)}\n`).join(''))
  for (const room of ['studio', 'stranger']) {
    const prompt = wake(recordDir, room)
    assert.ok(prompt.includes('30 of 32'), room)
    assert.ok(prompt.indexOf('zz-open: seen') < prompt.indexOf('zz-newest: seen') && prompt.includes('zz-open: seen'), room)
    assert.equal(prompt.includes('aa-oldest'), false, room)
  }
})

test('a being wakes with its own notes on its voice and its refusals; a stranger has them only when they are ratified as public', (t) => {
  const recordDir = being(t, 'wakenotes')
  const write = (name, text) => fs.writeFileSync(path.join(recordDir, 'self', name), text)
  write('voice.md', 'Short sentences, and no weather.\n')
  write('refusal.md', 'I sign nothing I did not make.\n')
  for (const room of ['studio', 'jordan']) for (const words of ['no weather', 'I sign nothing']) assert.ok(wake(recordDir, room).includes(words), room)
  for (const words of ['no weather', 'I sign nothing']) assert.equal(wake(recordDir, 'stranger').includes(words), false)
  write('refusal.md', '---\nratified: true\ntelling: public\n---\nI sign nothing I did not make.\n')
  assert.ok(wake(recordDir, 'stranger').includes('I sign nothing'))
})

test('a being can think with a GPT model', async (t) => {
  t.after(() => delete process.env.OPENAI_API_KEY)
  const asked = []
  const fetchImpl = standInFetch({ mind: () => 'Good morning.', log: (e) => asked.push(e) })
  const ask = () => askAlone({ modelId: 'gpt-6.3-astra', system: 's', prompt: 'p', fetchImpl })
  await assert.rejects(ask, /OPENAI_API_KEY is not set/)
  assert.equal(asked.length, 0)
  process.env.OPENAI_API_KEY = 'test-placeholder-not-a-key'
  assert.equal((await ask()).text, 'Good morning.')
  assert.deepEqual(asked.map((e) => [e.model, e.status, e.request.system]), [['gpt-6.3-astra', 200, 's']])
})

test('the first sentence says where it is and who is there, and nothing in a private room reads like the public door', (t) => {
  const recordDir = being(t, 'whereami')
  fs.writeFileSync(path.join(recordDir, 'venues/public.md'), 'Speak directly with visitors about the work.\n')
  const people = loadAgentManifest(recordDir).personRooms
  assert.match(wake(recordDir, people[0].id), new RegExp(`^You are in your private room with ${people[0].displayName}, your owner\\. Nobody else can hear`))
  assert.match(wake(recordDir), /^You are in your studio, your own private room/)
  assert.match(wake(recordDir, 'stranger'), /^You are at your public door[\s\S]*Speak directly with visitors/)
  for (const room of ['studio', people[0].id]) assert.doesNotMatch(wake(recordDir, room), /visitor|VENUE|public room/i)
})
