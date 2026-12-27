/** It makes a picture, looks at it, changes it and keeps it as a work, with the model its keeper gave it for that. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runWorkCli } from '../runtime/scripts/work.ts'
import { runModelsCli } from '../runtime/scripts/models.ts'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { roomKey } from '../runtime/src/doors/talk.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { standInFetch } from '../runtime/stand-ins/makers.mjs'
import { born } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_AI_API_KEY']

function reed(t) {
  const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-pictures-')))
  const { recordDir } = born(out, 'reed', 'Reed Marsh', 'Clara Voss')
  for (const k of KEYS) process.env[k] = 'made-up'
  t.after(async () => {
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    for (const k of [...KEYS, 'SOL27_DAILY_MAX_DOLLARS']) delete process.env[k]
    fs.rmSync(out, { recursive: true, force: true })
  })
  const models = async (...args) => {
    const said = []
    const io = { out: (s) => said.push(s), err: (s) => said.push(s) }
    return { code: await runModelsCli([`--record=${recordDir}`, ...args], io, async () => null), text: said.join('\n') }
  }
  const drawn = []
  const asked = []
  /** One turn in which the agent does these calls, one after the other, and then speaks. */
  const turn = async (steps, { room = 'clara', draw, down } = {}) => {
    const results = []
    const fetchImpl = standInFetch({
      down,
      draw: draw && ((r) => (drawn.push(r), draw(r))),
      log: (e) => e.request?.prompt && !draw && drawn.push(e.request),
      mind: (r) => {
        asked.push(r)
        if (r.messages.at(-1).role === 'tools') results.push(...r.messages.at(-1).results)
        const step = steps[results.length]
        return step && r.mayCall ? { calls: [typeof step === 'function' ? step(results) : step] } : 'Here it is.'
      },
    })
    const result = await runTurn({ room, userMessage: 'Go on.', recordDir, fetchImpl }, speak)
    return { ...result, results }
  }
  return { recordDir, models, turn, drawn, asked }
}
const make = (prompt, more) => ({ name: 'make_picture', input: { prompt, ...more } })
/** What a tool said, without the lines that go before its pictures. */
const told = (result) => JSON.parse(result.content.split('\n')[0])
const offered = (asked) => asked.at(-1).tools.map((tool) => tool.name)

test('its keeper lets it make pictures by giving that job a model, and takes it back the same way', async (t) => {
  const { models, turn, asked } = reed(t)
  assert.match((await models()).text, /picture +off, no model +makes its pictures/)
  assert.equal((await turn([make('A jetty')])).results[0].ok, false)
  assert.ok(!offered(asked).includes('make_picture'))

  assert.match((await models('--set=picture=claude-opus-5-5', '--apply')).text, /Refused, picture: picture needs a model that makes pictures, and claude-opus-5-5 does not/)
  assert.match((await models('--set=clara=gpt-image-2.6-flare', '--apply')).text, /Refused, clara: clara needs a model that writes, and gpt-image-2\.6-flare only makes pictures/)
  const set = await models('--set=picture=gpt-image-2.6-flare', '--apply')
  assert.equal(set.code, 0, set.text)
  assert.match(set.text, /picture: off, no model -> gpt-image-2\.6-flare/)
  await turn([])
  assert.ok(offered(asked).includes('make_picture') && offered(asked).includes('look_at'))

  assert.equal((await models('--set=everything=gemini-4-neon', '--apply')).code, 0)
  assert.match((await models()).text, /picture +gpt-image-2\.6-flare/, 'a change to everything leaves it')
  assert.equal((await models('--set=picture=default', '--apply')).code, 0)
  await turn([])
  assert.ok(!offered(asked).includes('make_picture') && !offered(asked).includes('look_at'))
})

test('it makes one, sees it, changes it, and keeps it as a work, with either maker', async (t) => {
  const { recordDir, models, turn, drawn, asked } = reed(t)
  for (const painter of ['gpt-image-2.6-sunburst', 'gemini-nano-banana-3']) {
    assert.equal((await models(`--set=picture=${painter}`, '--apply')).code, 0)
    const { results, made } = await turn([
      make(`A jetty for ${painter}`, { shape: 'wide' }),
      (r) => make('The same, at dusk', { from: [told(r[0]).data.file] }),
      (r) => ({ name: 'make_work', input: { title: `Dusk ${painter}`, kind: 'still', body: 'A jetty at dusk.', picture: told(r[1]).data.file } }),
    ])
    assert.deepEqual(results.map((r) => r.ok), [true, true, true], JSON.stringify(results.map((r) => r.content)))
    assert.deepEqual(drawn.slice(-2).map((d) => [d.model, d.shape, d.images.length]), [[painter, 'wide', 0], [painter, 'square', 1]])
    assert.equal(results[1].images.length, 1, 'it sees what came out')
    assert.equal(drawn.at(-1).images[0].data, results[0].images[0].data, 'and changes the one it made')
    assert.deepEqual(made.map((m) => [m.label, m.mediaType]), [[`A jetty for ${painter}`, 'image/png'], ['The same, at dusk', 'image/png']])
    assert.ok(fs.existsSync(path.join(recordDir, 'rooms/clara/shown', made[1].file)))

    await turn([])
    assert.ok(JSON.stringify(asked.at(-1).messages).includes(`made by you in that turn: \\"A jetty for ${painter}\\" (${made[0].file})`), 'and knows of it in the next turn')
    const row = fs.readFileSync(path.join(recordDir, 'works/works.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
    const [{ sha256, bytes, ...asset }] = row.assets
    assert.deepEqual(asset, { mime: 'image/png', width: 1, height: 1, role: 'primary' })
    assert.equal(fs.statSync(path.join(recordDir, 'cas/sha256', sha256.slice(0, 2), `${sha256}.png`)).size, bytes)
  }
  await drainGitQueues(recordDir)
  assert.equal(execFileSync('git', ['-C', recordDir, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'all of it committed')
})

test('nothing is made without money, a picture that is there, or the maker; and it is told in plain words', async (t) => {
  const { recordDir, models, turn, drawn } = reed(t)
  await models('--set=picture=gemini-nano-banana-3', '--apply')
  const says = async (steps, opts) => (await turn(steps, opts)).results.map((r) => told(r).summary)
  assert.match((await says([make('x', { from: ['../../agent.json'] })]))[0], /There is no picture "\.\.\/\.\.\/agent\.json" in this room/)
  assert.match((await says([{ name: 'make_work', input: { title: 'a', kind: 'still', body: 'b', picture: '0123456789ab.png' } }]))[0], /there is no picture .* Nothing was kept/)
  assert.match((await says([make('x')], { draw: () => 'refused' }))[0], /refused this one/)
  assert.match((await says([make('x')], { down: { 'gemini-nano-banana-3': 503 } }))[0], /No picture was made: Google API error \(503\)/)
  assert.equal((await turn([make('x')], { room: 'stranger' }).catch(() => ({ results: [{ ok: false }] }))).results[0].ok, false)

  drawn.length = 0
  const five = await says([1, 2, 3, 4, 5].map((n) => make(`Number ${n}`)))
  assert.match(five[4], /4 pictures were made in this turn/)
  assert.equal(drawn.length, 4)

  // A picture is counted at its price: this one takes the day past its ceiling, and the turn is given no more tools.
  process.env.SOL27_DAILY_MAX_DOLLARS = '0.04'
  const { results } = await turn([make('The last'), make('One more')])
  assert.equal(results.length, 1)
  const spent = fs.readFileSync(path.join(recordDir, '.cache/spent', `${new Date().toISOString().slice(0, 10)}.txt`), 'utf8').trim().split('\n').map(Number)
  assert.ok(spent.some((d) => d > 0.043 && d < 0.044), String(spent))
})

test('the person sees it on the page, in that room only; and the owner is shown where it lies before a yes, which holds for that picture', async (t) => {
  const { recordDir, models, turn } = reed(t)
  await models('--set=picture=gpt-image-2.6-flare', '--apply')
  const { made } = await turn([make('A jetty'), (r) => ({ name: 'make_work', input: { title: 'Jetty', kind: 'still', body: 'At dusk.', telling: 'public', picture: told(r[0]).data.file } })])

  process.env.SOL27_ADMIN_TOKEN = 'a-made-up-token-of-forty-letters-or-so-1'
  const server = createBrainServer({ recordDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => (server.close(), delete process.env.SOL27_ADMIN_TOKEN))
  const get = (at, room) => fetch(`http://127.0.0.1:${server.address().port}${at}`, room ? { headers: { authorization: `Bearer ${roomKey('page', room)}` } } : {})
  assert.deepEqual((await (await get('/talk/room', 'clara')).json()).turns[0].made, [{ file: made[0].file, label: 'A jetty' }])
  const at = `/talk/picture?file=${made[0].file}`
  const seen = await get(at, 'clara')
  assert.deepEqual([seen.status, seen.headers.get('content-type')], [200, 'image/png'])
  assert.deepEqual(Buffer.from(await seen.arrayBuffer()), fs.readFileSync(path.join(recordDir, 'rooms/clara/shown', made[0].file)))
  for (const [where, room, status] of [[at, undefined, 401], [at, 'studio', 404], [at, 'stranger', 401], ['/talk/picture?file=../../../agent.json', 'clara', 404], ['/talk/picture', 'clara', 404]]) assert.equal((await get(where, room)).status, status, `${where} ${room}`)

  await drainGitQueues(recordDir)
  const work = async (...args) => {
    const said = []
    const code = await runWorkCli([...args, `--record=${recordDir}`], { out: (s) => said.push(s), err: (s) => said.push(s) })
    return { code, text: said.join('\n') }
  }
  const { text } = await work('list', '--unratified')
  const lies = text.match(/picture: +(\S+)/)[1]
  assert.deepEqual(fs.readFileSync(lies), fs.readFileSync(path.join(recordDir, 'rooms/clara/shown', made[0].file)))
  const [id] = text.match(/^reed-\S+/m)
  const digest = text.match(/digest: +(\w+)/)[1]
  const file = path.join(recordDir, 'works/works.jsonl')
  const before = fs.readFileSync(file, 'utf8')
  const works = fs.readdirSync(path.join(recordDir, 'works/new')).map((f) => path.join(recordDir, 'works/new', f))
  const whole = works.map((f) => fs.readFileSync(f, 'utf8'))
  const other = (words) => words.replaceAll(path.basename(lies, '.png'), 'b'.repeat(64))
  for (const [i, f] of works.entries()) fs.writeFileSync(f, other(whole[i]))
  fs.writeFileSync(file, other(before))
  assert.match((await work('ratify', id, '--by=Clara Voss', `--digest=${digest}`)).text, /are not the ones with digest/)
  for (const [i, f] of works.entries()) fs.writeFileSync(f, whole[i])
  fs.writeFileSync(file, before)
  assert.equal((await work('ratify', id, '--by=Clara Voss', `--digest=${digest}`)).code, 0)
})
