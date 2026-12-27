/**
 * One agent, any maker's model: the same day on all three makers and on an invented fourth, against
 * stand-ins that answer (and refuse) in each maker's own wire format. No real model is called.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { secretNames } from '../runtime/src/kernel/house.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { findModel, listedModels, makers, registerMaker } from '../runtime/src/kernel/makers/index.ts'
import { MAX_ROUNDS, speak } from '../runtime/src/kernel/mind.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const CLAUDE = 'claude-opus-5-5'
const SONNET = 'claude-sonnet-5-5'
const GPT = 'gpt-6.3-astra'
const GEMINI = 'gemini-4-neon'
const THREE = [CLAUDE, GEMINI, GPT]

function reed(t, table = { default: CLAUDE }) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-makers-'))
  const { recordDir } = born(out, 'reed', 'Reed Marsh', 'Clara Voss')
  setTable(recordDir, table)
  for (const m of makers()) process.env[m.key] = 'made-up'
  t.after(async () => {
    for (const m of makers()) delete process.env[m.key]
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return recordDir
}
const setTable = (recordDir, table) => fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify(table))
const worksIn = (recordDir) => {
  const dir = path.join(recordDir, 'works', 'new')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : []
}
const notesIn = (recordDir) => {
  const file = path.join(recordDir, 'rooms', 'studio', 'notes.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text) : []
}

/** A mind that takes one step after another within a turn, whichever model is asked. */
const steps = (...list) => (request) => {
  const said = request.messages.findLastIndex((m) => m.role === 'person')
  const step = list[request.messages.slice(said + 1).filter((m) => m.role === 'tools').length] ?? 'Done.'
  return typeof step === 'function' ? step(request) : step
}
const RECALL = { name: 'recall', input: { query: 'heron' } }
const REMEMBER = { name: 'remember', input: { kind: 'journal', note: 'The heron came back.' } }
const WORK = { name: 'make_work', input: { kind: 'poem', title: 'Culvert', body: 'It waits.' } }
const UNTITLED = { name: 'make_work', input: { kind: 'poem' } }
const DAY = steps({ text: 'Let me look.', calls: [RECALL, REMEMBER] }, { calls: [WORK] }, { calls: [UNTITLED] }, 'I wrote one poem.')

async function turn(recordDir, { mind, down, log = [], text = 'Good morning.', ...more }) {
  const fetchImpl = standInFetch({ mind, down, log: (e) => log.push(e) })
  const result = await speak({ room: 'studio', recordDir, history: [{ role: 'user', text }], breaker: new ProviderCircuitBreaker(), fetchImpl, ...more })
  return { result, log }
}
const spoken = (log) => log.map((e) => `${e.model} ${e.status}`)

for (const model of THREE) {
  test(`the same day on ${model}: two tools at once, a work, a failed tool, and the last word`, async (t) => {
    const recordDir = reed(t, { default: model })
    const { result, log } = await turn(recordDir, { mind: DAY })
    assert.deepEqual(log.filter((e) => e.problem), [])
    assert.equal(result.reply, 'I wrote one poem.')
    assert.equal(result.modelId, model)
    assert.deepEqual(result.tools.map((x) => [x.name, x.ok]), [['recall', true], ['remember', true], ['make_work', true], ['make_work', false]])
    assert.equal(result.usage.calls, 4)
    assert.equal(worksIn(recordDir).length, 1)
    assert.deepEqual(notesIn(recordDir), ['The heron came back.'])
    // The failure reached the model as a failure, with its reason.
    const last = log.at(-1).request.messages.at(-1).results[0]
    assert.equal(last.ok, false)
    assert.match(last.content, /requires a title/)
    // What was left out never reaches a tool as a null.
    assert.ok(!JSON.stringify(result.tools).includes('null'))
  })
}

test('the stand-ins hold each maker to its rules, so the day above proves something', async () => {
  const mind = () => ({ calls: [RECALL] })
  process.env.ANTHROPIC_API_KEY = process.env.OPENAI_API_KEY = process.env.GOOGLE_AI_API_KEY = 'made-up'
  try {
    for (const id of THREE) {
      const { maker, model } = findModel(id)
      const problems = []
      const fetchImpl = standInFetch({ mind, log: (e) => e.problem && problems.push(e.problem) })
      const tools = [{ name: 'recall', description: 'd', schema: { type: 'object', properties: { query: { type: 'string' } } } }]
      const base = { model, system: 's', tools, mayCall: true, maxTokens: 1000, fetchImpl }
      const hello = { role: 'person', text: 'hello' }
      const first = await maker.ask({ ...base, messages: [hello] })
      const [call] = first.calls
      const result = { role: 'tools', results: [{ id: call.id, name: 'recall', ok: true, content: '{"ok":true}' }] }
      const kept = { role: 'agent', text: '', calls: first.calls, carry: first.carry }
      await maker.ask({ ...base, messages: [hello, kept, result] })
      assert.deepEqual(problems, [], id)
      // The maker's own content lost, or altered.
      if (id !== GPT) await assert.rejects(maker.ask({ ...base, messages: [hello, { ...kept, carry: undefined }, result] }), /\(400\)/, id)
      const altered = JSON.parse(JSON.stringify(first.carry).replace(/("(?:signature|thoughtSignature|encrypted_content)":")../, '$1zz'))
      await assert.rejects(maker.ask({ ...base, messages: [hello, { ...kept, carry: altered }, result] }), /\(400\)/, id)
      // A result nobody asked for, a call nobody answered, an unknown setting.
      await assert.rejects(maker.ask({ ...base, messages: [hello, result] }), /\(400\)/, id)
      await assert.rejects(maker.ask({ ...base, messages: [hello, kept] }), /\(400\)/, id)
      const withSetting = (url, init) => fetchImpl(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), temperature: 1 }) })
      await assert.rejects(maker.ask({ ...base, messages: [hello], fetchImpl: withSetting }), /\(400\)/, id)
      assert.ok(problems.length >= 4, id)
    }
    // A reasoning item left out while its call goes back.
    const { maker, model } = findModel(GPT)
    const fetchImpl = standInFetch({ mind })
    const base = { model, system: 's', tools: [{ name: 'recall', description: 'd', schema: { type: 'object', properties: {} } }], mayCall: true, maxTokens: 1000, fetchImpl }
    const first = await maker.ask({ ...base, messages: [{ role: 'person', text: 'hello' }] })
    const carry = first.carry.filter((i) => i.type !== 'reasoning')
    const results = [{ id: first.calls[0].id, name: 'recall', ok: true, content: '{}' }]
    await assert.rejects(maker.ask({ ...base, messages: [{ role: 'person', text: 'hello' }, { role: 'agent', text: '', calls: first.calls, carry }, { role: 'tools', results }] }), /\(400\)/)
    await assert.rejects(fetchImpl('https://example.com/'), /let nothing out/)
  } finally {
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_AI_API_KEY']) delete process.env[k]
  }
})

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('a picture from a person or a tool reaches every maker, and is told in words to a model that does not see', async () => {
  const image = { label: 'The jetty at noon', mediaType: 'image/png', data: PIXEL }
  const messages = [
    { role: 'person', text: 'What is this?', images: [image] },
    { role: 'agent', text: '', calls: [{ id: 'c1', name: 'recall', input: {} }] },
    { role: 'tools', results: [{ id: 'c1', name: 'recall', ok: true, content: '{"ok":true}', images: [image] }] },
  ]
  process.env.ANTHROPIC_API_KEY = process.env.OPENAI_API_KEY = process.env.GOOGLE_AI_API_KEY = 'made-up'
  try {
    for (const id of THREE) {
      const { maker, model } = findModel(id)
      const log = []
      const fetchImpl = standInFetch({ mind: () => 'A jetty.', log: (e) => log.push(e) })
      const tools = [{ name: 'recall', description: 'd', schema: { type: 'object', properties: {} } }]
      assert.equal((await maker.ask({ model, system: 's', messages, tools, mayCall: true, maxTokens: 1000, fetchImpl })).text, 'A jetty.', JSON.stringify(log[0].problem))
      const [asked, , brought] = log[0].request.messages
      for (const [text, images] of [[asked.text, asked.images], [brought.results[0].content, brought.results[0].images]]) {
        assert.ok(text.includes('The jetty at noon'), id)
        assert.deepEqual(images, [{ mediaType: 'image/png', data: PIXEL }], id)
      }
    }
  } finally {
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_AI_API_KEY']) delete process.env[k]
  }
})

test('Claude is told what to cache: what stays from turn to turn, and in a turn with tools all of it', async (t) => {
  const recordDir = reed(t)
  const { log } = await turn(recordDir, { mind: DAY })
  const steady = log.map((e) => e.body.system.filter((b) => b.cache_control).map((b) => b.text))
  assert.ok(log.every((e) => e.body.cache_control?.type === 'ephemeral'))
  assert.equal(steady[0].length, 1)
  assert.ok(steady[0][0].includes('Reed Marsh') && !steady[0][0].includes('Current date'), 'the clock is outside what is cached')
  const lastWords = (e) => e.body.messages.findLast((m) => typeof m.content === 'string' && m.role === 'user').content
  assert.match(lastWords(log[0]), /^\[House: Current date\/time: /, 'it comes with the message, after what is cached')
  const day = ['One.', 'Yes.', 'Two.', 'Yes.', 'Three.'].map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text }))
  const later = await turn(recordDir, { mind: () => 'Yes.', history: day.slice(0, 3) })
  const third = await turn(recordDir, { mind: () => 'Yes.', history: day })
  const held = (e) => e.body.messages.findIndex((m) => Array.isArray(m.content) && m.content.some((b) => b.cache_control))
  const [one, two] = [later.log[0], third.log[0]]
  assert.equal(one.body.messages[held(one)].role, 'assistant', 'the talk before this message is held too')
  assert.deepEqual(two.body.messages.slice(0, held(one)), one.body.messages.slice(0, held(one)), 'and the next turn begins with the same')
  assert.ok(held(two) > held(one))
})

test('the talk goes on from one maker to the next, turn after turn', async (t) => {
  const recordDir = reed(t)
  const history = []
  const seen = []
  for (const model of [CLAUDE, GPT, GEMINI, CLAUDE]) {
    setTable(recordDir, { default: model })
    history.push({ role: 'user', text: `Question ${history.length}` })
    const { result, log } = await turn(recordDir, {
      history,
      mind: steps({ calls: [RECALL] }, (r) => `Answer ${r.messages.filter((m) => m.role === 'person').length}`),
    })
    assert.deepEqual(log.filter((e) => e.problem), [])
    history.push({ role: 'assistant', text: result.reply })
    seen.push(result.modelId)
  }
  assert.deepEqual(seen, [CLAUDE, GPT, GEMINI, CLAUDE])
  assert.equal(history.at(-1).text, 'Answer 4', 'the fourth turn was given all four questions')
})

for (const [from, to] of [[CLAUDE, GPT], [GPT, GEMINI], [GEMINI, CLAUDE], [CLAUDE, SONNET]]) {
  test(`${from} fails between two rounds: ${to} goes on, and no tool runs twice`, async (t) => {
    const recordDir = reed(t, { default: from, spares: [to] })
    let calls = 0
    const down = ({ model }) => (model === from && ++calls > 2 ? 503 : undefined)
    const { result, log } = await turn(recordDir, { mind: DAY, down })
    assert.deepEqual(spoken(log), [`${from} 200`, `${from} 200`, `${from} 503`, `${to} 200`, `${to} 200`])
    assert.equal(result.reply, 'I wrote one poem.')
    assert.deepEqual(result.swap, { asked: from, spoke: to, reason: 'provider_unavailable' })
    assert.equal(worksIn(recordDir).length, 1, 'the work made before the swap is not made again')
    assert.equal(notesIn(recordDir).length, 1)
    // The new model was told what was already said and done, and whom it took over from.
    const { request } = log[3]
    assert.equal(request.messages.filter((m) => m.role === 'tools').length, 2)
    assert.match(request.messages.find((m) => m.role === 'person').text, new RegExp(`model ${to} took over this turn from model ${from} \\(provider_unavailable\\)`))
  })
}

test('spares are taken in the agent\'s own order; "maker-down" only when that maker is down', async (t) => {
  const recordDir = reed(t, { default: CLAUDE, spares: [SONNET, { model: GPT, when: 'maker-down' }] })
  const mind = () => 'Here.'
  const ask = async (down) => {
    const log = []
    const out = await turn(recordDir, { mind, down, log }).then(({ result }) => result.modelId, (err) => err.message)
    return [out, spoken(log)]
  }
  assert.deepEqual(await ask({}), [CLAUDE, [`${CLAUDE} 200`]])
  assert.deepEqual(await ask({ [CLAUDE]: 400 }), [SONNET, [`${CLAUDE} 400`, `${SONNET} 200`]])
  assert.deepEqual(await ask({ anthropic: 503 }), [GPT, [`${CLAUDE} 503`, `${SONNET} 503`, `${GPT} 200`]])
  assert.deepEqual(await ask({ anthropic: 'unreachable' }), [GPT, [`${CLAUDE} 0`, `${SONNET} 0`, `${GPT} 200`]])
  // Refused, not down: the other maker is not asked, and the turn fails with a plain error.
  assert.deepEqual(await ask({ anthropic: 400 }), ['Anthropic API error (400)', [`${CLAUDE} 400`, `${SONNET} 400`]])
  // A missing key is not the maker being down either.
  delete process.env.ANTHROPIC_API_KEY
  assert.deepEqual(await ask({}), ['ANTHROPIC_API_KEY is not set.', []])
  // Nor is a key it does not know: each maker's own way of saying so becomes one plain sentence, and nothing of its answer is passed on.
  process.env.ANTHROPIC_API_KEY = 'made-up'
  const knows = [[CLAUDE, 'Anthropic', 401], [GPT, 'OpenAI', 401], [GEMINI, 'Google', 400]]
  for (const [id, name, status] of knows) {
    const { maker, model } = findModel(id)
    const fetchImpl = async () => new Response('{"error":{"message":"made-up is wrong","details":[{"reason": "API_KEY_INVALID"}]}}', { status })
    await assert.rejects(maker.ask({ model, system: 's', messages: [{ role: 'person', text: 'Hello' }], tools: [], mayCall: false, maxTokens: 1000, fetchImpl }),
      { message: `${name} does not accept the key it was given (${status}).`, reason: 'not_configured' })
  }
  // Nobody named: nobody takes over.
  process.env.ANTHROPIC_API_KEY = 'made-up'
  setTable(recordDir, { default: CLAUDE })
  assert.deepEqual(await ask({ anthropic: 503 }), ['Anthropic API error (503)', [`${CLAUDE} 503`]])
})

test('a maker that does not answer in time is down; a stop is not', async (t) => {
  const recordDir = reed(t, { default: CLAUDE, spares: [{ model: GPT, when: 'maker-down' }] })
  const down = { [CLAUDE]: 'hang' }
  const { result } = await turn(recordDir, { mind: () => 'Here.', down, callTimeoutMs: 40 })
  assert.deepEqual(result.swap, { asked: CLAUDE, spoke: GPT, reason: 'timeout' })

  const log = []
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 30)
  await assert.rejects(turn(recordDir, { mind: () => 'Here.', down, log, signal: stop.signal }), { name: 'AbortError' })
  assert.deepEqual(spoken(log), [`${CLAUDE} 0`], 'nobody takes over a turn that was stopped')
})

test('a maker that keeps failing is left alone for a while, when a spare can speak', async (t) => {
  const recordDir = reed(t, { default: CLAUDE, spares: [{ model: GEMINI, when: 'maker-down' }] })
  const breaker = new ProviderCircuitBreaker(2, 60_000)
  const log = []
  for (let i = 0; i < 3; i++) await turn(recordDir, { mind: () => 'Here.', down: { anthropic: 500 }, breaker, log })
  assert.deepEqual(spoken(log), [`${CLAUDE} 500`, `${GEMINI} 200`, `${CLAUDE} 500`, `${GEMINI} 200`, `${GEMINI} 200`])
  setTable(recordDir, { default: CLAUDE })
  const { result } = await turn(recordDir, { mind: () => 'Back.', breaker })
  assert.equal(result.modelId, CLAUDE, 'with no spare it is still asked')
})

for (const model of THREE) {
  test(`refused, cut and garbled answers of ${model} are never taken for words or acts`, async (t) => {
    const other = model === GPT ? GEMINI : GPT
    const sibling = listedModels().find((f) => f.maker === findModel(model).maker && f.model.id !== model).model.id
    const recordDir = reed(t, { default: model, spares: [other] })
    const only = (does) => (r) => (r.model === model ? does : 'The spare speaks.')
    // Another maker is not asked to answer what this one refused; a sibling is.
    await assert.rejects(turn(recordDir, { mind: only({ stop: 'refused' }) }), /refused this request/)
    setTable(recordDir, { default: model, spares: [other, sibling] })
    const refused = await turn(recordDir, { mind: only({ stop: 'refused' }) })
    assert.deepEqual(refused.result.swap, { asked: model, spoke: sibling, reason: 'refused' })
    // Cut in the middle of a call: the call is not run. Its words, if any, are kept.
    const cut = await turn(recordDir, { mind: only({ calls: [WORK], stop: 'length' }) })
    assert.equal(cut.result.swap.reason, 'cut_short')
    const half = await turn(recordDir, { mind: only({ text: 'I was going to', calls: [WORK], stop: 'length' }) })
    assert.equal(half.result.reply, 'I was going to')
    assert.equal(worksIn(recordDir).length, 0)
    const garbled = await turn(recordDir, { mind: only({ garbled: true }) })
    assert.equal(garbled.result.swap.reason, 'provider_error')
    setTable(recordDir, { default: model })
    await assert.rejects(turn(recordDir, { mind: only({ garbled: true }) }), (e) => /unreadable answer/.test(e.message) && !e.message.includes('half'))
  })

  test(`${model} that only ever calls tools still gets to speak, and is asked no more than ${MAX_ROUNDS} times`, async (t) => {
    const recordDir = reed(t, { default: model })
    const { result, log } = await turn(recordDir, { mind: (r) => (r.mayCall ? { calls: [RECALL] } : 'Enough looking.') })
    assert.equal(result.reply, 'Enough looking.')
    assert.equal(log.length, MAX_ROUNDS)
    assert.deepEqual(log.filter((e) => e.problem), [])
  })
}

test('a public answer has a smaller room to write in than a private one', async (t) => {
  const recordDir = reed(t)
  const priv = await turn(recordDir, { mind: () => 'Hi.' })
  const pub = await turn(recordDir, { mind: () => 'Hi.', room: 'stranger' })
  assert.deepEqual([priv.log[0].request.maxTokens, pub.log[0].request.maxTokens], [16_000, 4_096])
  assert.deepEqual(pub.log[0].request.tools.map((x) => x.name), ['recall'])
})

test('the takeover is written into the transcript, and a turn keeps the model it began with', async (t) => {
  const recordDir = reed(t, { default: CLAUDE, spares: [GPT] })
  const mind = steps((r) => {
    setTable(recordDir, { default: GEMINI })
    return { calls: [RECALL] }
  }, 'Same voice.')
  const out = await runTurn({ room: 'studio', recordDir, history: [{ role: 'user', text: 'Hello' }], fetchImpl: standInFetch({ mind }), breaker: new ProviderCircuitBreaker() })
  assert.equal(out.modelId, CLAUDE)
  const next = await runTurn({ room: 'studio', recordDir, history: [{ role: 'user', text: 'And now?' }], fetchImpl: standInFetch({ mind: () => 'New voice.' }), breaker: new ProviderCircuitBreaker() })
  assert.equal(next.modelId, GEMINI, 'the next turn reads the changed table, with no restart')
  setTable(recordDir, { default: CLAUDE, spares: [GPT] })
  await runTurn({ room: 'studio', recordDir, history: [{ role: 'user', text: 'Still there?' }], fetchImpl: standInFetch({ mind: () => 'Yes.', down: { anthropic: 502 } }), breaker: new ProviderCircuitBreaker() })
  const dir = path.join(recordDir, 'rooms', 'studio', 'transcripts')
  const rows = fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l))
  assert.deepEqual(rows.at(-1).swap, { asked: CLAUDE, spoke: GPT, reason: 'provider_unavailable' })
})

test('a model on this machine works with the same tools', async (t) => {
  const seen = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    seen.push({ url: req.url, auth: req.headers.authorization, body })
    const message = body.messages.some((m) => m.role === 'tool')
      ? { role: 'assistant', content: 'From here.' }
      : { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'remember', arguments: JSON.stringify(REMEMBER.input) } }] }
    res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: {} }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const recordDir = reed(t, { default: 'local:small' })
  process.env.SOL27_LOCAL_URL = `http://127.0.0.1:${server.address().port}`
  delete process.env.SOL27_LOCAL_API_KEY
  t.after(() => delete process.env.SOL27_LOCAL_URL)
  const { result } = await turn(recordDir, { mind: () => assert.fail('not a stand-in') })
  assert.equal(result.reply, 'From here.')
  assert.deepEqual(notesIn(recordDir), ['The heron came back.'])
  assert.deepEqual([seen[0].url, seen[0].auth, seen[0].body.model], ['/v1/chat/completions', undefined, 'small'])
  assert.equal(seen[1].body.messages.at(-1).tool_call_id, 'c1')
})

test('a maker this program never heard of works with tools once it is registered', async (t) => {
  const asked = []
  registerMaker({
    id: 'marshlight',
    label: 'Marshlight',
    key: 'MARSHLIGHT_API_KEY',
    models: [{ id: 'reedmace-1', label: 'Reedmace', maxOutput: 9_000, seesImages: false, takesTools: true, price: { in: 1, out: 1 }, notes: '' }],
    async ask(request) {
      asked.push(request)
      const done = request.messages.some((m) => m.role === 'tools')
      return {
        text: done ? 'Kept.' : '',
        calls: done ? [] : [{ id: 'one', ...REMEMBER }],
        carry: { mine: asked.length },
        stop: done ? 'end' : 'tools',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }
    },
  })
  assert.throws(() => registerMaker({ id: 'other', label: 'Other', key: 'MARSHLIGHT_API_KEY', models: [] }), /already a maker/)
  assert.ok(secretNames().includes('MARSHLIGHT_API_KEY'), 'its key may be in secrets.env')
  const recordDir = reed(t, { default: 'reedmace-1' })
  const history = [{ role: 'user', text: 'Look.', images: [{ label: 'The jetty', mediaType: 'image/png', data: PIXEL }] }]
  const { result } = await turn(recordDir, { mind: () => assert.fail('not a stand-in'), history })
  assert.equal(result.reply, 'Kept.')
  assert.equal(asked[0].messages.length, 1)
  assert.ok(asked[0].messages[0].text.endsWith(']\n\nLook.\n[A picture you cannot see: The jetty]') && !asked[0].messages[0].images, 'it does not see, so it is told')
  assert.equal(result.provider, 'marshlight')
  assert.deepEqual(notesIn(recordDir), ['The heron came back.'])
  assert.equal(asked[0].maxTokens, 9_000, "never more than the model's own limit")
  assert.deepEqual(asked[1].messages[1].carry, { mine: 1 }, 'its own content comes back untouched')
})

test('no model id and no maker is named in the program outside makers/', () => {
  const runtime = fileURLToPath(new URL('../runtime/', import.meta.url))
  const files = ['src', 'scripts'].flatMap((d) =>
    fs.readdirSync(path.join(runtime, d), { recursive: true }).filter((f) => f.endsWith('.ts')).map((f) => path.join(d, f))
  )
  const own = path.join('src', 'kernel', 'makers')
  const ids = listedModels().map((f) => f.model.id)
  const names = /anthropic|openai|google|gemini|claude|\bgpt\b|\bgpt-/i
  const found = files
    .filter((f) => !f.startsWith(own + path.sep))
    .flatMap((f) => fs.readFileSync(path.join(runtime, f), 'utf8').split('\n').map((line, i) => ({ at: `${f}:${i + 1}`, line })))
    .filter(({ line }) => names.test(line) || ids.some((id) => line.includes(id)))
    .map((x) => x.at)
  assert.ok(files.length > 40 && ids.length >= 12, 'the scan sees the program and the models')
  assert.deepEqual(found, [])
})
