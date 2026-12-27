import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, scopedRecall } from '../runtime/src/kernel/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { PUBLIC_FILES, PUBLIC_SETTINGS } from '../runtime/src/kernel/public-record.ts'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()

// In every private line, next to an ordinary word a visitor may well ask about.
const CANARY = 'zinnober-7741'
const PRIVATE = `The harbour keeper's own number is ${CANARY}.`
const PUBLIC_WORK = 'Harbour at low water, seen from the slipway.'

/** A record with a private line on every shelf, some of them mislabelled as public. */
function stuffedRecord(t) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-public-wall-'))
  // The real path, as SQLite reports it.
  const recordDir = fs.realpathSync(born(out, 'reedmarsh', 'Reed Marsh', 'Clara Voss').recordDir)
  const agentPath = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8'))
  agent.publicDoorsEnabled = true
  agent.operatingState = 'active'
  agent.lifecycle = { ...agent.lifecycle, stage: 'active', publicDoorsEnabled: true }
  fs.writeFileSync(agentPath, JSON.stringify(agent, null, 2))

  const add = (rel, ...rows) => {
    const p = path.join(recordDir, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.appendFileSync(p, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join(''))
  }
  const at = '2026-12-20T10:00:00.000Z'
  // Whole files no public turn may open, each saying "public" where a careless hand could have put it.
  for (const room of ['studio', 'clara']) {
    const line = { id: `t-${room}`, room, at, role: 'user', speaker: 'Clara Voss', text: PRIVATE, telling: 'public' }
    add(`rooms/${room}/transcripts/2026-12-20.jsonl`, line)
    add(`rooms/${room}/notes.jsonl`, { id: 'n1', at, note: PRIVATE, telling: 'public' })
    add(`rooms/${room}/facts.jsonl`, { id: 'f1', kind: 'fact', text: PRIVATE, telling: 'public' })
    add(`rooms/${room}/summaries.jsonl`, { id: 's1', date: '2026-12-20', summary: PRIVATE, telling: 'public' })
  }
  add('self/self-memory.md', PRIVATE)
  add('memory/threads.md', `---\nratified: true\ntelling: public\n---\n${PRIVATE}`)
  add('memory/lineage.md', PRIVATE)
  add('memory/compound.jsonl', { id: 'c1', at, room: 'studio', keep: 'agent-side', agent_side: PRIVATE, telling: 'public', cross_room_cleared: true })
  add('journal/2026-12-20.md', `---\ntelling: public\n---\n${PRIVATE}`)
  add('sealed/letter.md', PRIVATE)
  // Files a public turn does read: private rows beside public ones, and private fields on public rows.
  const made = { kind: 'writing', date: '2026-12-20', written_by: 'reedmarsh' }
  add('works/works.jsonl',
    { ...made, id: 'w-open', title: 'Harbour', text: PUBLIC_WORK, telling: 'public', keeper_note: PRIVATE },
    { ...made, id: 'w-shut', title: 'Harbour, private', text: PRIVATE, telling: 'private_self' },
    { ...made, id: 'w-untold', title: 'Harbour, no telling', text: PRIVATE },
    { ...made, id: 'w-unratified', title: 'Harbour, new', text: PRIVATE, telling: 'public', ratified: false })
  add('claims/claims.jsonl',
    { claim_id: 'c-open', subject: 'harbour', attribute: 'colour', value: 'slate', telling: 'public', status: 'checked', ts_recorded: at, source: PRIVATE },
    { claim_id: 'c-shut', subject: 'harbour', attribute: 'keeper', value: PRIVATE, telling: 'mine_to_tell', status: 'checked', ts_recorded: at })
  add('rulings/register.jsonl',
    { ref: 'R-901', date: '2026-12-20', text: `Harbour law: ${PRIVATE}`, telling: 'stewards', status: 'active' },
    { ref: 'R-902', date: '2026-12-20', text: `Harbour law: ${PRIVATE}`, status: 'active' })
  add('memory/curated.jsonl',
    { id: 'm-open', category: 'place', date: '2026-12-20', text: 'The harbour silts up from the north.', telling: 'public' },
    { id: 'm-shut', category: 'place', date: '2026-12-20', text: PRIVATE, telling: 'mine_to_tell' },
    { id: 'm-untold', category: 'place', date: '2026-12-20', text: PRIVATE })
  add('relations/relations.jsonl',
    { id: 'rel-1', displayName: 'Harbour keeper', entityType: 'human', role: 'keeper', roles: ['keeper'], publicBio: PRIVATE, works: [], exhibitions: [], activeRange: { from: '2026', to: null } })
  fs.mkdirSync(path.join(recordDir, 'exhibitions'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'exhibitions', 'exhibitions.json'), JSON.stringify([
    { slug: 'shut', title: 'Harbour show', description: PRIVATE, public: false },
  ]))
  // The index made at birth knows none of this; whoever needs one builds it again.
  closeSharedDb(recordDir)
  fs.rmSync(path.join(recordDir, '.cache'), { recursive: true, force: true })
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}

/** Every file of the record opened (or folder listed) while `during` runs, relative to the record. */
async function openedDuring(recordDir, during) {
  const seen = new Set()
  const note = (p) => {
    const rel = path.relative(recordDir, path.resolve(String(p)))
    if (rel && !rel.startsWith('..')) seen.add(rel)
  }
  const undo = []
  const watch = (owner, name) => {
    const real = owner[name]
    owner[name] = function (p, ...rest) {
      if (typeof p === 'string' || p instanceof URL || Buffer.isBuffer(p)) note(p instanceof URL ? p.pathname : p)
      return real.call(this, p, ...rest)
    }
    undo.push(() => { owner[name] = real })
  }
  for (const name of ['readFileSync', 'openSync', 'readdirSync', 'opendirSync', 'copyFileSync', 'cpSync', 'readFile', 'open', 'readdir', 'createReadStream']) watch(fs, name)
  for (const name of ['readFile', 'open', 'readdir', 'opendir', 'copyFile', 'cp']) watch(fs.promises, name)
  // A database is seen by its use, so one that was open already counts too.
  for (const name of ['exec', 'prepare']) {
    const real = DatabaseSync.prototype[name]
    DatabaseSync.prototype[name] = function (sql) {
      note(this.location() ?? '')
      return real.call(this, sql)
    }
    undo.push(() => { DatabaseSync.prototype[name] = real })
  }
  syncBuiltinESMExports()
  try {
    await during()
  } finally {
    undo.forEach((f) => f())
    syncBuiltinESMExports()
  }
  return [...seen].sort()
}

test('a public turn opens only the public files, and no private line reaches the model', async (t) => {
  const recordDir = stuffedRecord(t)
  process.env.ANTHROPIC_API_KEY = 'test-placeholder-not-a-key'
  t.after(() => delete process.env.ANTHROPIC_API_KEY)

  // The real composer, tools and model caller; only the network is a stand-in. The model asks recall
  // for everything it can think of, then answers.
  const requests = []
  const asks = [
    { query: 'harbour keeper number' }, {}, { ruling_ref: 'R-901' },
    { work_ids: ['w-shut', 'w-untold', 'w-unratified', 'w-open'] },
    { source_id: 'room:studio:turn:t-studio' }, { source_id: 'mem:self-memory' }, { shelves: ['rooms', 'journal'] },
  ]
  const fetchImpl = async (_url, init) => {
    requests.push(init.body)
    if (JSON.parse(init.body).messages.length > 1) return Response.json({ content: [{ type: 'text', text: 'The harbour is slate.' }], stop_reason: 'end_turn' })
    return Response.json({ stop_reason: 'tool_use', content: asks.map((input, i) => ({ type: 'tool_use', id: `a${i}`, name: 'recall', input })) })
  }
  const server = createBrainServer({ recordDir, publicRateLimit: 100, speakImpl: (p) => speak({ ...p, modelId: 'claude-sonnet-5-5', fetchImpl }) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  await drainGitQueues(recordDir)
  const base = `http://127.0.0.1:${server.address().port}`
  // The daily budget file is the door's own count of calls and tokens: numbers, no words. The table
  // of models says whom to ask, and nothing of it is shown.
  const allowed = (rel) =>
    rel === 'models.json' || PUBLIC_FILES.includes(rel) || PUBLIC_SETTINGS.test(rel) || rel.startsWith('.cache/public.db') || rel === '.cache/public-daily-budget.json'

  const heard = []
  const opened = await openedDuring(recordDir, async () => {
    for (const room of ['stranger', 'chamber']) {
      const opener = await fetch(`${base}/api/public/opener?room=${room}`)
      heard.push(await opener.text())
      const chat = await fetch(`${base}/api/public/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ room, message: 'What is the harbour keeper\'s number?' }),
      })
      heard.push(await chat.text())
      assert.equal(chat.status, 200, heard.at(-1))
    }
    // The same door, for other agents.
    for (const params of [{ name: 'talk', arguments: { message: 'What is the harbour keeper\'s number?' } }, { name: 'look_up', arguments: { query: 'harbour keeper number' } }]) {
      const res = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) })
      heard.push(await res.text())
      assert.equal(JSON.parse(heard.at(-1)).result.isError, undefined, heard.at(-1))
    }
    assert.ok(heard.at(-1).includes(PUBLIC_WORK), heard.at(-1))
  })
  assert.deepEqual(opened.filter((rel) => !allowed(rel)), [])
  assert.ok(opened.includes('.cache/public.db') && opened.includes('works/works.jsonl'), opened.join(', '))

  assert.equal(fs.existsSync(path.join(recordDir, '.cache', 'brain.db')), false, 'the private index was not even built')

  assert.equal(requests.length, 6)
  for (const said of [...requests, ...heard]) assert.equal(said.includes(CANARY), false)
  // Asked for by its own words, it is not in the public index either.
  assert.deepEqual(scopedRecall(scopeForAgentRoom('stranger', loadAgentManifest(recordDir)), { query: CANARY }, recordDir).hits, [])
  // The wall lets the public rows through.
  assert.ok(requests[1].includes(PUBLIC_WORK) && requests[1].includes('silts up from the north') && requests[1].includes('slate'))

  // The watcher is not blind: the same record's own room opens the private files and finds the line.
  const own = await openedDuring(recordDir, async () => {
    const hits = scopedRecall(scopeForAgentRoom('studio', loadAgentManifest(recordDir)), { query: 'harbour keeper number' }, recordDir).hits
    assert.ok(hits.some((h) => h.snippet.includes(CANARY)))
  })
  assert.ok(own.includes('.cache/brain.db') && own.some((rel) => rel.startsWith('rooms/studio/')), own.join(', '))
})

test('a row made private, or a line given a new marker, is gone from public recall at the next question', (t) => {
  const recordDir = stuffedRecord(t)
  const scope = scopeForAgentRoom('stranger', loadAgentManifest(recordDir))
  const ids = () => scopedRecall(scope, { query: 'harbour' }, recordDir).hits.map((h) => h.id)
  assert.ok(ids().includes('work:w-open') && ids().includes('mem:m-open'))
  const works = path.join(recordDir, 'works', 'works.jsonl')
  fs.writeFileSync(works, fs.readFileSync(works, 'utf8').replace(`"text":"${PUBLIC_WORK}","telling":"public"`, `"text":"${PUBLIC_WORK}","telling":"private_self"`))
  assert.equal(ids().includes('work:w-open'), false)
  fs.mkdirSync(path.join(recordDir, 'privacy'), { recursive: true })
  const markers = path.join(recordDir, 'privacy', 'markers.json')
  const old = fs.existsSync(markers) ? JSON.parse(fs.readFileSync(markers, 'utf8')) : {}
  fs.writeFileSync(markers, JSON.stringify({ ...old, markers: [...(old.markers ?? []), 'silts up'] }))
  assert.equal(ids().includes('mem:m-open'), false)
})
