import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { createDreaming } from '../runtime/src/kernel/dreaming.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { getModel } from '../runtime/src/kernel/makers/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { costOf, dayOfMoney, isSpent, spend } from '../runtime/src/kernel/money.ts'
import { counted } from '../runtime/src/kernel/paid.ts'
import { createPracticeRhythm } from '../runtime/src/kernel/practice-rhythm.ts'
import { HouseStopped } from '../runtime/src/kernel/stop.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()

/** A newborn with a ceiling of one dollar, and a stand-in maker that answers and charges what it is told. */
function home(t, dollars = '1') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-money-')))
  const { recordDir } = born(root, 'home', 'Reed Marsh')
  const before = { ...process.env }
  process.env.ANTHROPIC_API_KEY = 'a-made-up-key-for-this-test'
  if (dollars) process.env.SOL27_DAILY_MAX_DOLLARS = dollars
  t.after(async () => {
    for (const k of ['ANTHROPIC_API_KEY', 'SOL27_DAILY_MAX_DOLLARS']) if (before[k] === undefined) delete process.env[k]
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(root, { recursive: true, force: true })
  })
  const asked = []
  const maker = (...answers) => async (_url, init) => {
    asked.push(JSON.parse(init.body))
    const { out, ...a } = answers.shift()
    return new Response(JSON.stringify({ type: 'message', role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: out }, ...a }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { recordDir, asked, maker }
}
const says = (text, out) => ({ content: [{ type: 'text', text }], out })
const looksUp = (out) => ({ content: [{ type: 'tool_use', id: 'one', name: 'recall', input: { query: 'slipway' } }], stop_reason: 'tool_use', out })
const talk = (recordDir) =>
  fs.readdirSync(path.join(recordDir, 'rooms', 'studio', 'transcripts')).flatMap((f) => fs.readFileSync(path.join(recordDir, 'rooms', 'studio', 'transcripts', f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)))

test('without a ceiling nothing is counted and nothing is written', async (t) => {
  const { recordDir, maker } = home(t, '')
  await runTurn({ room: 'studio', userMessage: 'Is it open?', recordDir, fetchImpl: maker(says('It is.', 90_000)) })
  assert.equal(dayOfMoney(recordDir), null)
  assert.equal(isSpent(recordDir), false)
  assert.equal(fs.existsSync(path.join(recordDir, '.cache', 'spent')), false)
})

test('a turn that has begun is finished without more tools; the next is saved and not answered', async (t) => {
  const { recordDir, asked, maker } = home(t)
  const price = getModel('claude-opus-5-5').model.price.out
  const all = (1_000_000 / price) * 1.1 // a little more than a dollar's worth
  const first = await runTurn({ room: 'studio', userMessage: 'Is it open?', modelId: 'claude-opus-5-5', recordDir, fetchImpl: maker(looksUp(all), says('It is.', 10)) })
  assert.equal(first.reply, 'It is.')
  assert.equal(asked.length, 2)
  assert.notDeepEqual(asked[1].tool_choice, asked[0].tool_choice, 'the last call may use no tool')
  assert.ok(dayOfMoney(recordDir).spent > 1.1 && dayOfMoney(recordDir).spent < 1.11)

  await assert.rejects(
    runTurn({ room: 'studio', userMessage: 'And tomorrow?', recordDir, fetchImpl: maker() }),
    (err) => err instanceof HouseStopped && err.saved && /^The \$1 it may cost in a day is spent, so nobody answered\. Your message is saved\. It answers again after midnight UTC\./.test(err.message)
  )
  assert.equal(asked.length, 2, 'no maker was called')
  assert.deepEqual(talk(recordDir).map((r) => r.text ?? r.houseFault), ['Is it open?', 'It is.', 'And tomorrow?', 'stopped'])
})

test('strangers are answered until half the day is spent, its people until the end of it; then the clock waits too', async (t) => {
  const { recordDir, asked, maker } = home(t)
  const agentFile = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  fs.writeFileSync(agentFile, JSON.stringify({ ...agent, publicDoorsEnabled: true, operatingState: 'active', lifecycle: { ...agent.lifecycle, stage: 'active', publicDoorsEnabled: true } }))
  fs.mkdirSync(path.join(recordDir, 'practice'), { recursive: true })
  const on = { enabled: true, at: '00:00', timezone: 'UTC', enabledBy: 'Clara Voss', enabledAt: '2026-12-26T10:00:00.000Z' }
  fs.writeFileSync(path.join(recordDir, 'practice', 'rhythm.json'), JSON.stringify({ schema: 'practice-rhythm/1', room: 'studio', ...on }))
  fs.writeFileSync(path.join(recordDir, 'practice', 'dreaming.json'), JSON.stringify({ schema: 'dreaming/1', ...on }))

  const answers = maker(says('Hello.', 0), says('It is.', 0))
  const server = createBrainServer({ recordDir, speakImpl: (p) => speak({ ...p, fetchImpl: answers }) })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const stranger = async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/public/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Hello?' }) })
    return [res.status, (await res.json()).error]
  }
  const owner = () => runTurn({ room: 'studio', userMessage: 'Is it open?', modelId: 'claude-opus-5-5', recordDir, fetchImpl: answers })
  spend(recordDir, 0.49)
  assert.deepEqual(await stranger(), [200, undefined])
  // Half of the day is gone: strangers wait for the next one, its own people do not.
  spend(recordDir, 0.01)
  assert.deepEqual(await stranger(), [503, 'resting'])
  assert.equal((await owner()).reply, 'It is.')
  assert.equal(asked.length, 2)

  spend(recordDir, 0.5)
  assert.deepEqual(await stranger(), [503, 'resting'])
  await assert.rejects(owner(), HouseStopped)
  assert.deepEqual(await createPracticeRhythm({ recordDir }).tick(), { action: 'none', reason: 'stopped' })
  assert.deepEqual(await createDreaming({ recordDir }).tick(), { action: 'none', reason: 'stopped' })
  assert.equal(asked.length, 2, 'no maker was called')
})

test('a picture or a search that was paid for is counted when nothing usable came of it, and one that was not paid for is not', async (t) => {
  const { recordDir } = home(t, '100')
  for (const k of ['OPENAI_API_KEY', 'GOOGLE_AI_API_KEY']) process.env[k] = 'made-up'
  t.after(() => ['OPENAI_API_KEY', 'GOOGLE_AI_API_KEY'].forEach((k) => delete process.env[k]))
  const FULL = 1
  const costs = async (model, answers, signal) => {
    const before = dayOfMoney(recordDir).spent
    const by = getModel(model)
    const fetchImpl = async () => {
      const next = answers.shift()
      if (next instanceof Error) throw next
      return typeof next === 'number' ? new Response('{}', { status: next }) : new Response(typeof next === 'string' ? next : JSON.stringify(next))
    }
    const ask = { model: by.model, prompt: 'A jetty', question: 'A jetty?', from: [], shape: 'square', signal }
    await assert.rejects(counted(recordDir, by, FULL, fetchImpl, (paying) => (by.maker.draw && by.model.draws ? by.maker.draw : by.maker.search)({ ...ask, ...paying })))
    return Number((dayOfMoney(recordDir).spent - before).toFixed(6))
  }
  const [flare, banana, haiku, luna] = ['gpt-image-2.6-flare', 'gemini-nano-banana-3', 'claude-haiku-5-5', 'gpt-6-luna']
  assert.equal(await costs(flare, [{ data: [], usage: { input_tokens: 0, output_tokens: 1_000 } }]), 0.03, 'at what the maker says')
  assert.equal(await costs(banana, [{ candidates: [{ finishReason: 'IMAGE_SAFETY' }], usageMetadata: { candidatesTokenCount: 1_000 } }]), 0.03)
  assert.equal(await costs(banana, [{ promptFeedback: {} }]), FULL, 'it does not say')
  assert.equal(await costs(flare, ['not an answer']), FULL)
  assert.equal(await costs(flare, [400]), FULL, 'a refusal')
  for (const status of [401, 429, 500, 503]) assert.equal(await costs(flare, [status]), 0, `${status}`)
  assert.equal(await costs(flare, [new TypeError('fetch failed')]), 0, 'it was never reached')
  assert.equal(await costs(flare, [new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })]), 0)
  assert.equal(await costs(flare, [new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } })]), FULL, 'the line broke after it was asked')
  assert.equal(await costs(flare, [{ data: [], usage: { input_tokens: 0, output_tokens: -1_000 } }]), FULL, 'nothing takes from what was spent')
  assert.equal(await costs(flare, [new Error('given up')], AbortSignal.abort()), FULL, 'the maker may be at it still')

  const usage = { input_tokens: 0, output_tokens: 1_000_000, server_tool_use: { web_search_requests: 2 } }
  assert.equal(await costs(haiku, [{ stop_reason: 'refusal', usage }]), 0.52, 'with its searches')
  assert.equal(await costs(haiku, [{ stop_reason: 'pause_turn', content: [], usage }, 'not an answer']), 0.52 + FULL, 'each answer by itself')
  assert.equal(await costs(luna, [{ output: [{ type: 'web_search_call' }], usage: { output_tokens: 1_000_000 } }]), 0.51)
})

test('what is counted: the cache at its own price, an unknown model as the dearest, a local one as nothing, a torn count as spent', (t) => {
  const { recordDir } = home(t)
  const used = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const opus = getModel('claude-opus-5-5')
  assert.equal(costOf(opus, used), opus.model.price.in)
  assert.equal(costOf(opus, { ...used, inputTokens: 0, cacheReadTokens: 1_000_000 }), opus.model.price.in / 10)
  const small = getModel('claude-haiku-5-5')
  const { price } = small.model
  const reads = (inputTokens, cacheReadTokens) => costOf(small, { ...used, inputTokens, cacheReadTokens })
  assert.equal(reads(price.long.over, 0), (price.long.over * price.in) / 1_000_000)
  assert.equal(reads(1_000, price.long.over), ((1_000 + price.long.over * 0.1) * price.long.in) / 1_000_000, 'a long request costs more, also where it reads from the cache')
  assert.ok(costOf(getModel('claude-not-listed-yet'), used) > opus.model.price.in)
  assert.equal(costOf({ maker: { keyOptional: true }, model: { price: null } }, used), 0)
  spend(recordDir, 0.01)
  assert.equal(isSpent(recordDir), false)
  const [file] = fs.readdirSync(path.join(recordDir, '.cache', 'spent'))
  fs.appendFileSync(path.join(recordDir, '.cache', 'spent', file), 'x\n')
  assert.equal(isSpent(recordDir), true)
})
