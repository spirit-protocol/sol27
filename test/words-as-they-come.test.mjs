/**
 * Words as they come: every maker's answer in pieces is the same answer, a spare never begins an answer
 * a second time, a stop cuts one short, and a public room is told nothing private, not even its first
 * letter. Stand-ins only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { makers } from '../runtime/src/kernel/makers/index.ts'
import { PUBLIC_HOLD, speak } from '../runtime/src/kernel/mind.ts'
import { recentTalk } from '../runtime/src/kernel/room-talk.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const THREE = ['claude-opus-5-5', 'gemini-4-neon', 'gpt-6.3-astra']
const [CLAUDE, GEMINI, GPT] = THREE

function reed(t, table) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-words-'))
  const { recordDir } = born(out, 'reed', 'Reed Marsh', 'Clara Voss')
  fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify(table))
  for (const m of makers()) process.env[m.key] = 'made-up'
  t.after(async () => {
    for (const m of makers()) delete process.env[m.key]
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}
async function ask(recordDir, mind, more = {}, say = speak) {
  const heard = []
  const log = []
  const fetchImpl = standInFetch({ mind, down: more.down, log: (e) => log.push(e) })
  const listen = { onText: (w) => heard.push(w) }
  const given = say === speak ? { history: [{ role: 'user', text: 'Good morning.' }] } : { userMessage: 'Good morning.' }
  const done = await say({ room: 'studio', recordDir, breaker: new ProviderCircuitBreaker(), fetchImpl, ...given, ...listen, ...more }).catch((error) => ({ error }))
  return { ...done, heard, log }
}
const afterNull = (heard) => heard.slice(heard.lastIndexOf(null) + 1).join('')
const LONG = 'The heron stood in the culvert all morning – grey, wet, un­moved. Süß.'

for (const model of THREE) {
  test(`${model}: in pieces it says, calls and costs the same`, async (t) => {
    const recordDir = reed(t, { default: model })
    const mind = (r) => (r.messages.at(-1).role === 'tools' ? { text: LONG } : { text: 'Let me look.', calls: [{ name: 'recall', input: { query: 'heron – "grey"' } }] })
    const pieces = await ask(recordDir, mind)
    assert.deepEqual(pieces.log.filter((e) => e.problem), [], 'what the maker needs back came back untouched')
    assert.equal(pieces.reply, LONG)
    assert.equal(afterNull(pieces.heard), LONG)
    assert.equal(pieces.heard.slice(0, pieces.heard.indexOf(null)).join(''), 'Let me look.')
    assert.ok(pieces.heard.length > 6)
    const whole = await ask(recordDir, mind, { onText: undefined })
    assert.deepEqual(pieces.tools.map((x) => [x.name, x.input, x.ok]), whole.tools.map((x) => [x.name, x.input, x.ok]))
    assert.deepEqual([pieces.usage.calls, pieces.usage.outputTokens], [whole.usage.calls, whole.usage.outputTokens])
  })

  test(`${model}: an answer that breaks off is no answer, and no spare begins it again`, async (t) => {
    const recordDir = reed(t, { default: model, spares: [{ model: model === CLAUDE ? GPT : CLAUDE }] })
    for (const breaks of ['error', 'end']) {
      const { error, heard, log } = await ask(recordDir, () => ({ text: LONG, breaks }))
      assert.ok(heard.length > 1 && LONG.startsWith(heard.join('')))
      assert.match(error.message, breaks === 'error' ? /broke off its answer/ : /unreadable answer/)
      assert.equal(log.length, 1)
    }
    // Not a word was out yet: the spare answers.
    const other = await ask(recordDir, () => LONG, { down: { [model]: 503 } })
    assert.deepEqual([other.reply, other.heard.join(''), other.swap.reason], [LONG, LONG, 'provider_unavailable'])
  })
}

test('a model on your own machine answers in pieces, or whole when it knows no pieces', async (t) => {
  let whole = false
  const bodies = []
  const server = http.createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await req.toArray()).toString())
    bodies.push(body)
    const first = body.messages.at(-1).role === 'user'
    const call = { id: 'c1', type: 'function', function: { name: 'recall', arguments: '{"query":"heron"}' } }
    if (whole) return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: LONG }, finish_reason: 'stop' }] }))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const say = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (first) {
      say({ role: 'assistant', content: null, tool_calls: [{ index: 0, ...call, function: { name: 'recall', arguments: '' } }] })
      for (const a of ['{"query"', ':"heron"}']) say({ tool_calls: [{ index: 0, function: { arguments: a } }] })
      say({}, 'tool_calls')
    } else {
      for (const w of LONG.split(/(?= )/)) say({ content: w })
      say({}, 'stop')
    }
    res.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  process.env.SOL27_LOCAL_URL = `http://127.0.0.1:${server.address().port}`
  t.after(() => delete process.env.SOL27_LOCAL_URL)
  const recordDir = reed(t, { default: 'local:small' })
  const pieces = await ask(recordDir, null, { fetchImpl: fetch })
  assert.deepEqual([pieces.reply, afterNull(pieces.heard), pieces.usage.inputTokens], [LONG, LONG, 18])
  assert.deepEqual(bodies[1].messages.at(-2).tool_calls[0].function, { name: 'recall', arguments: '{"query":"heron"}' })
  whole = true
  assert.equal((await ask(recordDir, null, { fetchImpl: fetch })).reply, LONG)
})

test('a stop ends an answer in the middle of it: no answer is kept', async (t) => {
  const recordDir = reed(t, { default: CLAUDE, spares: [{ model: GPT }] })
  let pieces = 0
  const onText = () => {
    if (++pieces === 2) fs.writeFileSync(path.join(recordDir, 'stop.json'), JSON.stringify({ stopped: true, at: 'now', by: null }))
  }
  const { error, log } = await ask(recordDir, () => LONG, { onText }, runTurn)
  assert.equal(error.name, 'AbortError')
  assert.deepEqual([pieces, error.saved, log.length], [2, true, 1])
  const kept = JSON.stringify(recentTalk(recordDir, 'studio'))
  assert.ok(kept.includes('Good morning.') && !kept.includes('heron'))
})

test('a public room hears words a little late, and nothing private begins', async (t) => {
  const recordDir = reed(t, { default: GEMINI })
  fs.mkdirSync(path.join(recordDir, 'privacy'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'privacy', 'markers.json'), JSON.stringify({ markers: ['Osier Cottage by the weir'] }))
  const lead = 'It is a quiet place, and I go there to look at the water. '.repeat(12)
  const { error, heard, log } = await ask(recordDir, () => `${lead}She lives at Osier Cottage by the weir. ${lead}`, { room: 'stranger' })
  assert.match(error.message, /egress blocked/)
  assert.equal(log.length, 1)
  assert.ok(heard.length > 1)
  assert.ok(!/Osier|lives/.test(heard.join('')))
  const clean = await ask(recordDir, () => lead, { room: 'stranger' })
  assert.equal(clean.reply, lead.trim())
  assert.ok(lead.startsWith(clean.heard.join('')))
  assert.ok(lead.length - clean.heard.join('').length >= PUBLIC_HOLD - 1)
})
