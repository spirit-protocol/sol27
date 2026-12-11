// Non-visual works get their own rooms (second half of PR 5).
// Run: node --test test/non-visual-rooms.test.mjs
//
// A being whose practice is not visual (the conceived acoustics researcher fixture) should walk into rooms that
// match its practice: datasets, specifications and media-less audio logs each get a hall and a modality pavilion,
// and Writing counts only writing. A visual artist's world (example-record) must not change.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadGitAgentRecord } from '../tools/record-adapter.mjs'
import { buildWalkManifestFromRecord } from '../tools/record/query-engine.mjs'
import { buildLlmsTxt, buildRoomView } from '../tools/room-view.mjs'
import { computeCampusLayout, projectPlacesForAxis } from '../src/campus-layout.js'
import { practicePlaceForText, textsForPlace } from '../src/text-rooms.js'
import { labelsFor, VOCABULARY_PRESETS } from '../src/vocabulary.js'

const ROOT = join(import.meta.dirname, '..')
const FIXTURE = join(ROOT, 'test', 'fixtures', 'conceived-researcher')
const EXAMPLE_RECORD = join(ROOT, 'example-record')
const TODAY = '2026-12-11'

const tempDirs = []
function makeTemp(prefix = 'sol27-nonvisual-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
})

function copyFixture() {
  const dest = join(makeTemp(), 'conceived-researcher-record')
  cpSync(FIXTURE, dest, { recursive: true })
  return dest
}

function editJsonl(file, fn) {
  const rows = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  writeFileSync(file, rows.map((r) => JSON.stringify(fn(r) ?? r)).join('\n') + '\n', 'utf8')
}

function compile(recordDir, extra = {}) {
  return loadGitAgentRecord({ recordDir, includeStewards: false, today: TODAY, ...extra })
}

// Fixture copy with the steward-scoped audio log and specification rows flipped to public.
function fixtureWithPublicAudioAndSpec() {
  const dir = copyFixture()
  editJsonl(join(dir, 'works', 'works.jsonl'), (r) =>
    r.id === 'sim-acoustics-work-02' || r.id === 'sim-acoustics-work-04' ? { ...r, telling: 'public' } : r)
  return dir
}

function modalityCounts(rec) {
  const pavs = computeCampusLayout(rec, { axis: 'modality' }).pavilions
  return Object.fromEntries(pavs.map((p) => [p.id, p.countLabel]))
}

test('fixture as shipped: Writing counts 1, Datasets counts 1, no Audio/Specification/Artworks pavilion', () => {
  const { rec } = compile(FIXTURE)
  const counts = modalityCounts(rec)
  assert.equal(counts['mod-writing'], '1 text')
  assert.equal(counts['mod-dataset'], '1 dataset')
  for (const id of ['mod-audio', 'mod-specification', 'mod-artwork', 'mod-edition', 'mod-film', 'mod-generations']) {
    assert.equal(id in counts, false, `${id} must not appear: ${JSON.stringify(counts)}`)
  }
  // The dataset pavilion routes into the dataset hall, never the Studio Archive vault.
  const ds = projectPlacesForAxis(rec, 'modality').find((p) => p.id === 'mod-dataset')
  assert.equal(ds.targetPlaceId, 'dataset-hall')
  assert.deepEqual(
    rec.places.filter((p) => p.kind === 'practice-hall').map((p) => [p.id, p.title, p.textModality ?? null]),
    [['practice-hall', 'Writing', null], ['dataset-hall', 'Datasets', 'dataset']],
  )
  assert.deepEqual(textsForPlace(rec, rec.places.find((p) => p.id === 'practice-hall')).map((t) => t.id), ['sim-acoustics-work-01'])
  assert.deepEqual(textsForPlace(rec, rec.places.find((p) => p.id === 'dataset-hall')).map((t) => t.id), ['sim-acoustics-work-03'])
})

test('audio and specification flipped to public: Audio & Sound and Specifications each count 1, Writing still 1', () => {
  const { rec } = compile(fixtureWithPublicAudioAndSpec())
  const counts = modalityCounts(rec)
  assert.equal(counts['mod-writing'], '1 text')
  assert.equal(counts['mod-dataset'], '1 dataset')
  assert.equal(counts['mod-audio'], '1 recording')
  assert.equal(counts['mod-specification'], '1 specification')
  const pavs = projectPlacesForAxis(rec, 'modality')
  assert.equal(pavs.find((p) => p.id === 'mod-audio').targetPlaceId, 'audio-hall')
  assert.equal(pavs.find((p) => p.id === 'mod-specification').targetPlaceId, 'specification-hall')
  // Body axis lists one hall per kind, each counting only its own entries.
  const body = Object.fromEntries(computeCampusLayout(rec, { axis: 'body' }).pavilions.map((p) => [p.id, p.countLabel]))
  assert.equal(body['practice-hall'], '1 text')
  assert.equal(body['audio-hall'], '1 recording')
  assert.equal(body['dataset-hall'], '1 dataset')
  assert.equal(body['specification-hall'], '1 specification')
  // The media-less audio log stays a text (no player) and every text has exactly one hall.
  const log = rec.texts.find((t) => t.id === 'sim-acoustics-work-02')
  assert.ok(log, 'media-less audio log is in texts')
  assert.equal(log.audioUrl, undefined)
  assert.equal(rec.works.some((w) => w.id === 'sim-acoustics-work-02'), false)
  assert.equal(practicePlaceForText(rec, log).id, 'audio-hall')

  // Walk manifest, room views and llms.txt follow the same split.
  const manifest = buildWalkManifestFromRecord(rec, 'local')
  const rooms = Object.fromEntries(manifest.rooms.map((r) => [r.id, r]))
  assert.equal(rooms['practice-hall'].itemCount, 1)
  assert.equal(rooms['audio-hall'].itemCount, 1)
  assert.equal(rooms['specification-hall'].itemCount, 1)
  assert.equal(rooms['dataset-hall'].itemCount, 1)
  const specView = buildRoomView(rec, 'specification-hall')
  const specItems = Object.values(specView.walls).flat()
  assert.deepEqual(specItems.map((i) => [i.id, i.textKind]), [['sim-acoustics-work-04', 'Specification']])
  const writingItems = Object.values(buildRoomView(rec, 'practice-hall').walls).flat()
  assert.deepEqual(writingItems.map((i) => i.id), ['sim-acoustics-work-01'])
  assert.equal('textKind' in writingItems[0], false, 'writing items keep their existing shape')
  const llms = buildLlmsTxt(rec, { env: {} })
  for (const slug of ['writing', 'audio-logs', 'datasets', 'specifications']) {
    assert.match(llms, new RegExp(`api/room-view/${slug}\\.json`), `llms.txt lists ${slug}`)
  }
})

test('steward compile holds the steward-scoped audio and specification entries; the public compile does not', () => {
  const stewards = compile(FIXTURE, { includeStewards: true }).rec
  const pub = compile(FIXTURE).rec
  for (const id of ['sim-acoustics-work-02', 'sim-acoustics-work-04']) {
    assert.ok(stewards.texts.some((t) => t.id === id), `${id} present for stewards`)
    assert.equal(pub.texts.some((t) => t.id === id), false, `${id} absent from the public compile`)
  }
  assert.ok(stewards.places.some((p) => p.id === 'audio-hall'))
  assert.ok(stewards.places.some((p) => p.id === 'specification-hall'))
  assert.equal(pub.places.some((p) => p.id === 'audio-hall' || p.id === 'specification-hall'), false)
  const counts = modalityCounts(stewards)
  assert.equal(counts['mod-audio'], '1 recording')
  assert.equal(counts['mod-specification'], '1 specification')
  // The steward-only conception note is writing, so Writing counts 2 for stewards.
  assert.equal(counts['mod-writing'], '2 texts')
})

test('static export of the fixture (preview flag) has a room view per non-visual room, lists it, omits llms.txt', () => {
  const recDir = copyFixture()
  const out = join(makeTemp(), 'bundle')
  const res = spawnSync(process.execPath, [
    join(ROOT, 'tools', 'export-static-bundle.mjs'), '--record-dir', recDir, '--out', out, '--clean', '--allow-gestation-preview',
  ], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(readdirSync(join(out, 'api', 'room-view')).sort(), ['datasets.json', 'self.json', 'writing.json'])
  const manifest = JSON.parse(readFileSync(join(out, 'api', 'walk-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.rooms.map((r) => [r.slug, r.id, r.itemCount]), [
    ['writing', 'practice-hall', 1],
    ['datasets', 'dataset-hall', 1],
    ['self', 'reading-room', 4],
  ])
  assert.equal(existsSync(join(out, 'llms.txt')), false, 'gestation preview never ships llms.txt')
  assert.ok(existsSync(join(out, 'src', 'text-rooms.js')), 'the shared room module ships with the viewer')
})

test('a playable audio work and a media-less audio log both count in Audio & Sound', () => {
  const dir = fixtureWithPublicAudioAndSpec()
  const mp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(300, 0x44)])
  const hash = createHash('sha256').update(mp3).digest('hex')
  mkdirSync(join(dir, 'cas', 'sha256', hash.slice(0, 2)), { recursive: true })
  writeFileSync(join(dir, 'cas', 'sha256', hash.slice(0, 2), `${hash}.mp3`), mp3)
  const rows = readFileSync(join(dir, 'works', 'works.jsonl'), 'utf8')
  writeFileSync(join(dir, 'works', 'works.jsonl'), rows + JSON.stringify({
    id: 'sim-acoustics-recording-01',
    kind: 'audio',
    modality: 'audio',
    title: 'Platform B Impulse Response',
    date: '2026-12-10',
    medium: 'Stereo field recording',
    assets: [{ role: 'audio', sha256: hash, mime: 'audio/mpeg', bytes: mp3.length, duration_s: 42 }],
    telling: 'public',
    written_by: 'self',
    ratified: true,
  }) + '\n')
  const { rec } = compile(dir)
  const playable = rec.works.find((w) => w.id === 'sim-acoustics-recording-01')
  assert.ok(playable?.audioUrl, 'playable audio stays in works[] with its player')
  assert.ok(rec.texts.some((t) => t.id === 'sim-acoustics-work-02'), 'media-less log stays in texts[]')
  assert.equal(modalityCounts(rec)['mod-audio'], '2 recordings')
})

test('example-record: no text halls, the single Writing hall keeps every text', () => {
  const { rec } = compile(EXAMPLE_RECORD)
  assert.equal(rec.places.some((p) => p.textModality), false)
  const hall = rec.places.find((p) => p.kind === 'practice-hall')
  assert.equal(textsForPlace(rec, hall).length, rec.texts.filter((t) => t.kind !== 'self-canon').length)
  const ids = projectPlacesForAxis(rec, 'modality').map((p) => p.id)
  for (const id of ['mod-audio', 'mod-dataset', 'mod-specification']) assert.equal(ids.includes(id), false)
})

test('labelsFor infers the vocabulary for records compiled before agent.vocabulary existed', () => {
  const { rec } = compile(EXAMPLE_RECORD)
  const { vocabulary, ...agentWithout } = rec.agent
  assert.ok(vocabulary, 'current compiles carry agent.vocabulary')
  const older = { ...rec, agent: agentWithout }
  assert.deepEqual(labelsFor(older), VOCABULARY_PRESETS.artist, 'visual works -> artist preset')
  assert.deepEqual(labelsFor({ ...older, works: [{ id: 'a' }] }), VOCABULARY_PRESETS.artist, 'a work with no modality counts as visual')
  assert.deepEqual(labelsFor({ ...older, works: [{ id: 'a', modality: 'audio' }] }), VOCABULARY_PRESETS.neutral)
  assert.deepEqual(labelsFor({ ...older, works: [] }), VOCABULARY_PRESETS.neutral)
  assert.equal(labelsFor({ ...older, agent: { ...agentWithout, roleLabel: 'Field Researcher' }, works: [] }).agentRole, 'Field Researcher')
  assert.deepEqual(labelsFor(null), VOCABULARY_PRESETS.neutral)
  assert.deepEqual(labelsFor(rec), { ...VOCABULARY_PRESETS.neutral, ...vocabulary }, 'compiled vocabulary still wins')
})

test('deploy-aws-static.sh refuses a gestation preview bundle before any AWS call', () => {
  const bundle = join(makeTemp(), 'bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(bundle, 'index.html'), '<!doctype html>')
  writeFileSync(join(bundle, 'DEPLOY-MANIFEST.json'), JSON.stringify({ gestationPreview: true }))
  // PATH holds only node and a fake aws that leaves a marker, so a missed refusal cannot reach AWS.
  const bin = makeTemp('sol27-fakebin-')
  symlinkSync(process.execPath, join(bin, 'node'))
  const marker = join(bin, 'aws-was-called')
  writeFileSync(join(bin, 'aws'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
  chmodSync(join(bin, 'aws'), 0o755)
  const run = (args, env = {}) => spawnSync('bash', [join(ROOT, 'tools', 'deploy-aws-static.sh'), '--bundle', bundle, ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
  })
  for (const args of [[], ['--apply']]) {
    const r = run(args)
    assert.equal(r.status, 1, `refuses with ${JSON.stringify(args)}`)
    assert.match(r.stderr, /Refusing to deploy: .* is a gestation preview/)
    assert.match(r.stderr, /--allow-gestation-preview/)
  }
  assert.equal(existsSync(marker), false, 'aws was never invoked')
  // Explicit opt-in (flag or env) passes the guard; dry-run (no --apply) then stops before AWS.
  assert.equal(run(['--allow-gestation-preview']).status, 0)
  assert.equal(run([], { SOL27_ALLOW_GESTATION_PREVIEW: '1' }).status, 0)
  // A normal bundle is unaffected.
  writeFileSync(join(bundle, 'DEPLOY-MANIFEST.json'), JSON.stringify({ gestationPreview: false }))
  assert.equal(run([]).status, 0)
  assert.equal(existsSync(marker), false)
})
