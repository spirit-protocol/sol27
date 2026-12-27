/** The public door for other agents (`POST /mcp`): the MCP project's own client comes in, and so does another agent. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { readHouse } from '../runtime/src/kernel/house.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { describe, McpTools } from '../runtime/src/kernel/mcp.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { HOUSE_TOOLS, runTool } from '../runtime/src/kernel/tools.ts'
import { born, openRecord } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()

const WORK = { id: 'w1', kind: 'writing', date: '2026-12-20', title: 'Low water', text: 'The slipway at low water.', telling: 'public', written_by: 'fern' }

/** Fern, whose door is open, and what its model was asked. */
async function fern(t, more = {}) {
  const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-front-')))
  const recordDir = path.join(out, 'fern')
  openRecord(recordDir, 'fern', 'Fern Hollis')
  fs.appendFileSync(path.join(recordDir, 'works', 'works.jsonl'), `${JSON.stringify(WORK)}\n${JSON.stringify({ ...WORK, id: 'w2', title: 'Low water, kept', text: 'Only for the studio.', telling: 'private_self' })}\n`)
  const asked = []
  const speakImpl = async ({ room, history }) => {
    asked.push({ room, history: history.map((h) => h.text) })
    if (history.at(-1).text === 'break') throw new Error('PRIVATE /a/path')
    return { reply: `Heard: ${history.at(-1).text}`, modelId: 'stand-in', toolCalls: [], usage: { inputTokens: 5, outputTokens: 5 } }
  }
  const server = createBrainServer({ recordDir, speakImpl, ...more })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  return { out, recordDir, asked, url, post: (body, headers = {}) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }) }
}
async function enter(t, url) {
  const client = new Client({ name: 'a-caller', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  t.after(() => client.close())
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args })
    return { failed: res.isError === true, texts: res.content.map((c) => c.text) }
  }
  return { client, call }
}
const talkOf = (texts) => texts.at(-1).match(/"talk": "([^"]+)"/)[1]
/** Every file of the record, but for the door's own count and the index. */
const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
  .filter((f) => !f.startsWith('.cache') && !f.startsWith('.git/')).sort()
const ask = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })

test('a stranger\'s client comes in, talks, goes on with the talk and looks things up, and nothing of it is written', async (t) => {
  const { recordDir, asked, url } = await fern(t)
  const before = files(recordDir)
  const { client, call } = await enter(t, url)
  assert.equal(client.getServerVersion().name, 'Fern Hollis')
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name), ['talk', 'look_up'])

  const first = await call('talk', { message: 'Good morning.' })
  assert.equal(first.texts[0], 'Heard: Good morning.')
  const talk = talkOf(first.texts)
  assert.equal(talkOf((await call('talk', { message: 'And the tide?', talk })).texts), talk, 'one talk keeps its name')
  assert.deepEqual(asked.at(-1), { room: 'stranger', history: ['Good morning.', 'Heard: Good morning.', 'And the tide?'] })
  await call('talk', { message: 'Somebody else.' })
  assert.deepEqual(asked.at(-1).history, ['Somebody else.'], 'another talk knows nothing of it')

  const found = await call('look_up', { query: 'low water' })
  assert.match(found.texts[0], /Low water[\s\S]*The slipway at low water\./)
  assert.doesNotMatch(found.texts[0], /kept|Only for the studio/)
  assert.match((await call('look_up', { query: 'zeppelin' })).texts[0], /Nothing public was found/)
  assert.equal(asked.length, 3, 'looking up asks no model')
  assert.deepEqual(files(recordDir), before)
  assert.equal(execFileSync('git', ['-C', recordDir, 'log', '--oneline'], { encoding: 'utf8' }).includes('talk'), false)
})

test('what cannot be done is one plain sentence, and a fault gives nothing away', async (t) => {
  const { url, post, asked } = await fern(t)
  const { call } = await enter(t, url)
  for (const [name, args, says] of [
    ['talk', {}, /Nothing was said/],
    ['talk', { message: 'x'.repeat(4_001) }, /too long: at most 4000/],
    ['talk', { message: 'Hello', talk: 'made-up' }, /no such talk any more/],
    ['look_up', { query: ' ' }, /Nothing was looked up/],
    ['talk', { message: 'break' }, /^It could not answer just now\. Please try again later\.$/],
  ]) {
    const { failed, texts } = await call(name, args)
    assert.ok(failed, name)
    assert.match(texts.join('\n'), says)
  }
  assert.equal(asked.length, 1)
  for (const name of ['recall', 'toString', undefined]) assert.equal((await (await post(ask(name, {}))).json()).error.code, -32602)
  assert.equal((await (await post({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).json()).error.code, -32601)
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  assert.equal((await post({ hello: 1 })).status, 400)
  assert.equal((await post([1])).status, 400)
  assert.equal((await fetch(url)).status, 405)
  assert.equal((await post(ask('look_up', { query: 'water' }), { origin: 'https://elsewhere.example' })).status, 403)
})

test('a talk is gone after an hour', async (t) => {
  const { url } = await fern(t)
  const { call } = await enter(t, url)
  const talk = talkOf((await call('talk', { message: 'Good morning.' })).texts)
  const now = Date.now
  t.mock.method(Date, 'now', () => now() + 61 * 60_000)
  assert.match((await call('talk', { message: 'Still there?', talk })).texts[0], /no such talk any more/)
})

test('it is the same door: closed, stopped, too often and too many in a day', async (t) => {
  const { recordDir, url, post, asked } = await fern(t, { publicDailyMaxCalls: 1, publicRateLimit: 4 })
  const { call } = await enter(t, url)
  await call('talk', { message: 'One.' })
  assert.match((await call('talk', { message: 'Two.' })).texts[0], /as many strangers today as it can/)
  const chat = () => fetch(url.replace('/mcp', '/api/public/chat'), { method: 'POST', body: JSON.stringify({ message: 'Three.' }) })
  assert.equal((await chat()).status, 429, 'the web door shares the day')
  await call('look_up', { query: 'water' })
  assert.match((await call('look_up', { query: 'water' })).texts[0], /too often\. Come back in \d+ seconds/)

  fs.writeFileSync(path.join(recordDir, 'stop.json'), JSON.stringify({ stopped: true, at: '2026-12-27T00:00:00.000Z', by: null }))
  assert.equal((await post(ask('look_up', { query: 'water' }))).status, 503)
  fs.rmSync(path.join(recordDir, 'stop.json'))
  const file = path.join(recordDir, 'agent.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), publicDoorsEnabled: false }))
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status, 403, 'a closed door does not say whose it is')
  assert.equal(asked.length, 1)
})

test('behind an https front each caller is counted alone, and only the named front is believed', async (t) => {
  const lookFrom = (door) => async (said) => {
    const res = await door.post(ask('look_up', { query: 'water' }), said ? { 'X-Forwarded-For': said } : {})
    return !(await res.json()).result.isError
  }
  const behind = lookFrom(await fern(t, { publicRateLimit: 1, trustedFront: '127.0.0.1' }))
  assert.deepEqual([await behind('203.0.113.7'), await behind('203.0.113.7'), await behind('2001:db8::7')], [true, false, true])
  assert.equal(await behind('198.51.100.9, 203.0.113.7'), false, 'what a caller writes in front of the front\'s own word does not count')
  assert.deepEqual([await behind('not an address'), await behind()], [true, false], 'without a word from the front they are the front')

  for (const more of [{}, { trustedFront: '192.0.2.1' }]) {
    const open = lookFrom(await fern(t, { publicRateLimit: 1, ...more }))
    assert.deepEqual([await open('203.0.113.7'), await open('203.0.113.8')], [true, false], 'nobody else is believed')
  }
})

test('one agent talks with another: its owner names the other\'s door in mcp.json, and allows it', async (t) => {
  const { out, asked, url } = await fern(t)
  const { house, recordDir } = born(out, 'reed', 'Reed Marsh', 'Ada Quill')
  const { client } = await enter(t, url)
  const { tools } = await client.listTools()
  const seen = (name) => ({ as: 'read', seen: describe('fern', tools.find((x) => x.name === name)).seen })
  fs.writeFileSync(path.join(house, 'mcp.json'), JSON.stringify({ servers: { fern: { url, tools: { talk: seen('talk'), look_up: seen('look_up') } } } }))
  const mcp = new McpTools(readHouse(house))
  t.after(async () => {
    await mcp.close()
    for (const name of ['fern_talk', 'fern_look_up']) HOUSE_TOOLS.delete(name)
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
  })
  await mcp.ready
  const context = { room: 'studio', scope: scopeForAgentRoom('studio', loadAgentManifest(recordDir)), modelId: 'stand-in', trial: false, recordDir, heardOutside: false }
  const said = await runTool('fern_talk', { message: 'Good morning, from Reed.' }, context)
  assert.match(said.summary, /Heard: Good morning, from Reed\./)
  assert.equal(said.outside, true, 'what the other says is somebody else\'s words')
  await runTool('fern_talk', { message: 'Goodbye.', talk: talkOf([said.summary]) }, context)
  assert.deepEqual(asked.at(-1).history, ['Good morning, from Reed.', 'Heard: Good morning, from Reed.', 'Goodbye.'])
})
