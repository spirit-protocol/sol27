// What a model is told about the house's own tools is what they do.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runWorkCli } from '../runtime/scripts/work.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, reindex, scopedRecall } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { TOOL_DEFINITIONS } from '../runtime/src/kernel/tool-schemas.ts'
import { HOUSE_TOOLS, runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()

function house(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-house-tools-'))
  const { recordDir } = born(root, 'reedmarsh', 'Reed Marsh', 'Clara Voss')
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(root, { recursive: true, force: true })
  })
  const scope = (room) => scopeForAgentRoom(room, loadAgentManifest(recordDir))
  const use = (room, name, input, trial = false) => runTool(name, input, { room, scope: scope(room), modelId: 'stand-in', trial, recordDir, fetchImpl: standInFetch({ mind: () => '' }) })
  const finds = (room, query) => scopedRecall(scope(room), { query }, recordDir).hits.length > 0
  return { recordDir, use, finds }
}

test('every tool a model is told of is there, and works with only what it is told to give', async (t) => {
  const { recordDir, use } = house(t)
  // What a newborn's keeper has to turn on first.
  const practice = path.join(recordDir, 'practice.json')
  const p = JSON.parse(fs.readFileSync(practice, 'utf8'))
  for (const list of [p.capabilities, p.roomCapabilities.clara]) list.push('keep_draft')
  fs.writeFileSync(practice, JSON.stringify(p))
  process.env.SOL27_PICTURES = '1'
  fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify({ default: 'claude-opus-5-5', places: { picture: 'gpt-image-2.6-flare', search: 'gpt-6-luna' } }))
  process.env.OPENAI_API_KEY = 'made-up'
  t.after(() => ['SOL27_PICTURES', 'OPENAI_API_KEY'].forEach((k) => delete process.env[k]))
  const shown = '0123456789ab.txt'
  fs.mkdirSync(path.join(recordDir, 'rooms/clara/shown'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, 'rooms/clara/shown', shown), 'High water at noon.')
  fs.writeFileSync(path.join(recordDir, 'self/chapter-1-origin-letter.md'), 'We do not know what the tide wants of you.')
  assert.deepEqual(TOOL_DEFINITIONS.map((d) => d.name).sort(), [...HOUSE_TOOLS.keys()].sort())
  for (const { name, input_schema } of TOOL_DEFINITIONS) {
    const required = input_schema.required ?? (name === 'read_skill' ? ['name'] : ['query'])
    // A skill is asked for by its name, which has a shape, and a picture by its file.
    const input = Object.fromEntries(required.map((k) => [k, k === 'name' ? 'low-water' : k === 'file' ? shown : k === 'address' ? 'https://harbour.example/' : input_schema.properties[k].enum?.[0] ?? `The slipway at low water (${k}).`]))
    // No page can be opened here (`web.test.mjs` opens some of its own).
    const out = await use('clara', name, input, name === 'open_page')
    assert.equal(out.ok, true, `${name}: ${out.summary}`)
    // Reading no skill in particular gives the list of them.
    assert.equal((await use('clara', name, {})).ok, name === 'read_skill', `${name} with nothing given`)
  }
})

test('a work reaches strangers only when the agent meant it for anyone and the keeper ratified it', async (t) => {
  const { recordDir, use, finds } = house(t)
  const make = async (title, word, more) => (await use('clara', 'make_work', { title, kind: 'poem', body: `A line about the ${word}.`, ...more })).data.workId
  const open = await make('For anyone', 'cormorant', { telling: 'public' })
  const kept = await make('For Clara', 'dunlin')
  assert.ok(finds('clara', 'cormorant') && finds('clara', 'dunlin'))
  assert.ok(!finds('stranger', 'cormorant') && !finds('stranger', 'dunlin'), 'nothing before it is ratified')

  const quiet = { out() {}, err() {} }
  for (const id of [open, kept]) assert.equal(await runWorkCli(['ratify', id, `--record=${recordDir}`, '--by=Clara Voss'], quiet), 0)
  assert.ok(finds('stranger', 'cormorant'), 'meant for anyone, and ratified')
  assert.ok(!finds('stranger', 'dunlin'), 'ratified, but never meant for anyone')
  assert.ok(!finds('studio', 'dunlin'), 'nor for another room')
})

test('its notes and its talk are found in its journal and its room, and still once each when the index is built anew', async (t) => {
  const { recordDir, use } = house(t)
  await runTurn({ room: 'clara', userMessage: 'The sluice gate sticks in winter.', recordDir }, async ({ room }) => ({
    reply: 'Then the sluice is a clock.', modelId: 'stand-in', room, trial: false, tools: [], usage: { inputTokens: 0, outputTokens: 0, calls: 1 }, durationMs: 1,
  }))
  await use('clara', 'remember', { kind: 'journal', note: 'The sluice sticks when it freezes.' })
  const found = async () => (await use('clara', 'recall', { query: 'sluice' })).data.hits.map((h) => h.shelf).sort()
  assert.deepEqual(await found(), ['journal', 'rooms', 'rooms'])
  assert.equal((await use('clara', 'recall', { shelves: ['journal'] })).data.hits[0].source, 'rooms/clara/notes.jsonl', 'the newest, when no words are given')
  reindex(recordDir)
  assert.deepEqual(await found(), ['journal', 'rooms', 'rooms'], 'as in a copy of the record that came without its index')
  assert.equal((await use('studio', 'recall', { query: 'sluice' })).data.count, 0, 'another room finds none of it')
})

test('a tool that breaks is told to the model, and the turn goes on', async (t) => {
  const { recordDir } = house(t)
  const own = HOUSE_TOOLS.get('recall')
  HOUSE_TOOLS.set('recall', { ...own, run: () => { throw Object.assign(new Error('the shelf fell: private words'), { code: 'EIO' }) } })
  const [real, log, said] = [globalThis.fetch, console.error, []]
  console.error = (...a) => said.push(a.join(' '))
  process.env.ANTHROPIC_API_KEY = 'made-up'
  globalThis.fetch = standInFetch({
    mind: ({ messages }) => {
      const last = messages.at(-1)
      return last.role === 'tools' ? `I heard: ${last.results[0].content}` : { calls: [{ name: 'recall', input: { query: 'x' } }] }
    },
  })
  t.after(() => {
    HOUSE_TOOLS.set('recall', own)
    globalThis.fetch = real
    console.error = log
    delete process.env.ANTHROPIC_API_KEY
  })
  const { reply } = await runTurn({ room: 'clara', recordDir, userMessage: 'Look it up.' })
  assert.match(reply, /recall broke while it worked/)
  assert.doesNotMatch(reply + said.join(), /shelf fell/)
  assert.ok(said.some((l) => l.includes('recall broke: EIO')))
})
