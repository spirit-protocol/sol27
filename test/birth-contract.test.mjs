// Birth-contract acceptance tests: what this repo must accept from a newly conceived (non-artist) being.
// Run: node --test test/birth-contract.test.mjs
//
// The sample is test/fixtures/conceived-researcher/, a verbatim snapshot of the kernel's conception output
// (see its README). Tests tagged with `todo` pin known gaps and are EXPECTED to fail until the named PR lands:
//   'PR2 contract'    schema / scaffolder accept the kernel's runtime agent.json keys
//   'PR3 kernel-side' fixed in the kernel, then the fixture is re-snapshotted
//   'PR2 compiler'    compiler routes non-visual work and reads venue frontmatter correctly
//   'PR5 vocabulary'  no hardcoded artist vocabulary for every being
//   'PR5 gestation'   sheltered gestation blocks public static export
//   'pending decision: scaffolder'  whether scaffold-agent.mjs should write the kernel boot keys
// Untagged tests are regression guards and must pass now and after.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadGitAgentRecord } from '../tools/record-adapter.mjs'
import { VISUAL_WORK_MODALITIES, normalizeWorkModality } from '../tools/record/normalizers.mjs'
import { validateAgainstSchema, validateRecordDir } from '../record/validate.mjs'

const ROOT = join(import.meta.dirname, '..')
const EXAMPLE_RECORD = join(ROOT, 'example-record')
const FIXTURE = join(ROOT, 'test', 'fixtures', 'conceived-researcher')
const TODAY = '2026-12-11'

const agentSchema = JSON.parse(readFileSync(join(ROOT, 'schemas', 'agent.schema.json'), 'utf8'))
const layoutSchema = JSON.parse(readFileSync(join(ROOT, 'schemas', 'spatial-layout.schema.json'), 'utf8'))
const workRowSchema = JSON.parse(readFileSync(join(ROOT, 'schemas', 'work-row.schema.json'), 'utf8'))

// Keys the kernel writes into agent.json at conception (all rejected by agent.schema.json today).
const KERNEL_RUNTIME_KEYS = [
  'protocolVersion', 'defaultModel', 'chamberModel', 'publicChatModel', 'activeVenue', 'personRooms',
  'commercialPosture', 'operatingState', 'publicDoorsEnabled', 'weightsAtBirth', 'lifecycle',
]
// Keys the kernel's AgentManifest type marks as required to boot a being.
const KERNEL_BOOT_KEYS = [
  'protocolVersion', 'defaultModel', 'chamberModel', 'publicChatModel', 'activeVenue', 'personRooms', 'commercialPosture',
]

// ── temp-dir helpers (never operate on the checked-in fixture in place) ──────────
const tempDirs = []
function makeTemp(prefix = 'sol27-birth-') {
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

function editJson(file, fn) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify(fn(parsed) ?? parsed, null, 2) + '\n', 'utf8')
}

function editJsonl(file, fn) {
  const rows = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  writeFileSync(file, rows.map((r) => JSON.stringify(fn(r) ?? r)).join('\n') + '\n', 'utf8')
}

function listFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...listFiles(full))
    else out.push(full)
  }
  return out
}

function runNode(args) {
  const res = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 30_000 })
  return { code: res.status, out: `${res.stdout ?? ''}\n${res.stderr ?? ''}` }
}

function compile(recordDir, extra = {}) {
  return loadGitAgentRecord({ recordDir, includeStewards: false, today: TODAY, ...extra })
}

// Walk every object in a compiled record and collect those with a given modality.
function findByModality(value, modality, out = [], path = '$') {
  if (Array.isArray(value)) value.forEach((v, i) => findByModality(v, modality, out, `${path}[${i}]`))
  else if (value && typeof value === 'object') {
    if (value.modality === modality) out.push(`${path}${value.id ? ` (${value.id})` : ''}`)
    for (const [k, v] of Object.entries(value)) findByModality(v, modality, out, `${path}.${k}`)
  }
  return out
}

// One validator run over a temp copy of the fixture, shared by the contract tests below.
let fixtureValidation = null
function validateFixture() {
  if (!fixtureValidation) fixtureValidation = validateRecordDir(copyFixture(), 'fixture')
  return fixtureValidation
}

// ── A. Baseline ─────────────────────────────────────────────────────────────────

test('baseline: example-record still validates PASS via record/validate.mjs', () => {
  const { code, out } = runNode([join(ROOT, 'record/validate.mjs'), EXAMPLE_RECORD])
  assert.equal(code, 0, out)
  assert.match(out, /PASS/)
})

test('baseline: fixture carries no Agent #1 identity strings', () => {
  // Tokens are split so this file never trips the repo-wide hardcoding guard.
  const forbidden = new RegExp(
    ['sol' + 'ienne', 'kri' + 'sti', 'paris' + ' photo', 'rented' + ' gaze', '\\bse' + 'th\\b'].join('|'),
    'i',
  )
  const files = listFiles(FIXTURE)
  assert.ok(files.length >= 27, `expected >= 27 fixture files, got ${files.length}`)
  const hits = files.filter((f) => forbidden.test(readFileSync(f, 'utf8')))
  assert.deepEqual(hits, [], `identity strings found in: ${hits.join(', ')}`)
})

// ── B. Contract ─────────────────────────────────────────────────────────────────

test('contract: validate.mjs reports zero agent.json schema errors on the fixture', () => {
  const agentErrors = validateFixture().errors.filter((e) => e.includes('/agent.json'))
  assert.deepEqual(agentErrors, [])
})

for (const key of KERNEL_RUNTIME_KEYS) {
  test(`contract: agent.json kernel key '${key}' is accepted by validate.mjs`, () => {
    const keyErrors = validateFixture().errors.filter((e) => e.includes('/agent.json') && e.includes(`$.${key}`))
    assert.deepEqual(keyErrors, [])
  })
}

test('contract: a work row with written_by "system" is accepted', () => {
  const rows = readFileSync(join(FIXTURE, 'works', 'works.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const systemRow = rows.find((r) => r.written_by === 'system')
  assert.ok(systemRow, 'fixture must contain the conception row written_by "system"')
  assert.deepEqual(validateAgainstSchema(systemRow, workRowSchema), [])
})

// Scaffold once into a temp dir with a non-artist practice, shared by the two scaffold tests.
let scaffolded = null
function scaffoldNonArtist() {
  if (scaffolded) return scaffolded
  const dir = join(makeTemp(), 'harbor-noise-survey-record')
  const res = runNode([
    join(ROOT, 'tools/scaffold-agent.mjs'),
    '--id', 'harbor-noise-survey',
    '--name', 'Harbor Noise Survey',
    '--tagline', 'Field research on harbor and shipping-lane underwater noise.',
    '--dir', dir,
  ])
  assert.equal(res.code, 0, res.out)
  scaffolded = dir
  return dir
}

test('contract: scaffold-agent.mjs writes every kernel boot key into agent.json', { todo: 'pending decision: scaffolder' }, () => {
  const agent = JSON.parse(readFileSync(join(scaffoldNonArtist(), 'agent.json'), 'utf8'))
  const missing = KERNEL_BOOT_KEYS.filter((k) => !(k in agent))
  assert.deepEqual(missing, [], `scaffolded agent.json is missing kernel keys: ${missing.join(', ')}`)
})

test('contract: scaffold-agent.mjs output passes record/validate.mjs', () => {
  const { code, out } = runNode([join(ROOT, 'record/validate.mjs'), scaffoldNonArtist()])
  assert.equal(code, 0, out)
  assert.match(out, /PASS/)
})

test('contract: agent schema still rejects an unknown key (schema stays strict)', () => {
  const errors = validateAgainstSchema({ agentId: 'strict-check', displayName: 'Strict Check', notARealKey: 1 }, agentSchema)
  assert.ok(
    errors.some((e) => e.includes('notARealKey') && /additionalProperties/.test(e)),
    `expected notARealKey to be rejected, got: ${JSON.stringify(errors)}`,
  )
})

test('contract: kernel keys are typed, not just allowed (wrong types are rejected)', () => {
  const agent = JSON.parse(readFileSync(join(FIXTURE, 'agent.json'), 'utf8'))
  assert.deepEqual(validateAgainstSchema(agent, agentSchema), [], 'the fixture agent.json itself must validate')
  const cases = {
    publicDoorsEnabled: 'no',
    personRooms: {},
    operatingState: 'asleep',
    commercialPosture: 'gated',
    lifecycle: { publicDoorsEnabled: false },
    weightsAtBirth: 42,
  }
  for (const [key, bad] of Object.entries(cases)) {
    const errors = validateAgainstSchema({ ...agent, [key]: bad }, agentSchema)
    assert.ok(errors.some((e) => e.startsWith(`$.${key}`)), `${key}=${JSON.stringify(bad)} must be rejected, got: ${JSON.stringify(errors)}`)
  }
})

test('contract: fixture spatial/layout.json validates against spatial-layout.schema.json', { todo: 'PR3 kernel-side' }, () => {
  const layout = JSON.parse(readFileSync(join(FIXTURE, 'spatial', 'layout.json'), 'utf8'))
  assert.deepEqual(validateAgainstSchema(layout, layoutSchema), [])
})

test('contract: fixture MANIFEST.json produces no git_head warning', { todo: 'PR3 kernel-side' }, () => {
  const gitHeadWarnings = validateFixture().warnings.filter((w) => w.includes('git_head'))
  assert.deepEqual(gitHeadWarnings, [])
})

// ── C. Compiler correctness ────────────────────────────────────────────────────

test('compiler: venue frontmatter never becomes an exhibition title, venue, or timeline summary', () => {
  const { rec } = compile(copyFixture())
  const badExhibitions = rec.exhibitions
    .filter((ex) => ex.title === '---' || ex.venue === '---')
    .map((ex) => `${ex.id}: title=${JSON.stringify(ex.title)} venue=${JSON.stringify(ex.venue)}`)
  assert.deepEqual(badExhibitions, [])
  const badTimeline = rec.timeline.filter((t) => String(t.summary ?? '').includes('---')).map((t) => t.summary)
  assert.deepEqual(badTimeline, [])
})

test('compiler: VISUAL_WORK_MODALITIES does not contain audio', () => {
  assert.equal(VISUAL_WORK_MODALITIES.has('audio'), false, `VISUAL_WORK_MODALITIES = ${[...VISUAL_WORK_MODALITIES].join(', ')}`)
})

test('compiler: a public audio work with no visual asset compiles outside the visual works[]', () => {
  const dir = copyFixture()
  editJsonl(join(dir, 'works', 'works.jsonl'), (r) => (r.id === 'sim-acoustics-work-02' ? { ...r, telling: 'public' } : r))
  const { rec } = compile(dir)
  const inVisual = rec.works.filter((w) => w.id === 'sim-acoustics-work-02')
  assert.equal(inVisual.length, 0, `audio log was routed into visual works[] as ${JSON.stringify(inVisual.map((w) => w.modality))}`)
  const homes = Object.entries(rec)
    .filter(([k, v]) => k !== 'works' && Array.isArray(v) && v.some((x) => x?.id === 'sim-acoustics-work-02'))
    .map(([k]) => k)
  assert.ok(homes.length > 0, 'public audio work must appear in some non-visual collection of the compiled record')
})

for (const kind of ['field-note', 'policy-memo']) {
  test(`compiler: normalizeWorkModality('${kind}') does not fall back to artwork`, () => {
    assert.notEqual(normalizeWorkModality(kind), 'artwork')
  })
}

test('compiler: a public audio work with a visual asset stays in works[]', () => {
  const dir = copyFixture()
  editJsonl(join(dir, 'works', 'works.jsonl'), (r) => (r.id === 'sim-acoustics-work-02'
    ? { ...r, telling: 'public', assets: [{ role: 'poster', mime: 'image/jpeg', url: 'https://example.org/cover.jpg' }] }
    : r))
  const { rec } = compile(dir)
  const inWorks = rec.works.filter((w) => w.id === 'sim-acoustics-work-02')
  assert.equal(inWorks.length, 1, 'audio work with a cover image must stay in works[]')
  assert.equal(inWorks[0].modality, 'audio')
  assert.equal(rec.texts.some((t) => t.id === 'sim-acoustics-work-02'), false)
})

test('compiler: a row with visual assets and an unrecognised kind still compiles as artwork', () => {
  assert.equal(normalizeWorkModality('field-note', '', { hasVisualAsset: true }), 'artwork')
  assert.equal(normalizeWorkModality(undefined, '', { hasVisualAsset: true }), 'artwork')
  const dir = copyFixture()
  editJsonl(join(dir, 'works', 'works.jsonl'), (r) => {
    if (r.id !== 'sim-acoustics-work-01') return r
    const { modality, ...rest } = r
    return { ...rest, kind: 'field-note', assets: [{ role: 'primary', mime: 'image/jpeg', url: 'https://example.org/plate.jpg' }] }
  })
  const { rec } = compile(dir)
  const compiled = rec.works.filter((w) => w.id === 'sim-acoustics-work-01')
  assert.equal(compiled.length, 1, 'visual row with an unrecognised kind must stay in works[]')
  assert.equal(compiled[0].modality, 'artwork')
})

test('compiler: a venue file without frontmatter keeps the title it had before', () => {
  const dir = copyFixture()
  const md = '# Harbour Hall\n\nOpens 2026-11-02. A plain venue note with no frontmatter.\n'
  writeFileSync(join(dir, 'venues', 'harbour-hall.md'), md, 'utf8')
  const { rec } = compile(dir)
  const ex = rec.exhibitions.find((e) => e.id === 'harbour-hall')
  assert.ok(ex, 'venue without frontmatter must compile')
  assert.equal(ex.title, 'Harbour Hall')
  assert.equal(ex.venue, 'Harbour Hall')
  assert.equal(ex.opens, '2026-11-02')
  assert.ok(ex.description.startsWith('# Harbour Hall'), `description = ${JSON.stringify(ex.description)}`)
})

test('compiler: a frontmatter venue heading "VENUE — <Name>" yields <Name>, and an empty body falls back to the slug', () => {
  const dir = copyFixture()
  writeFileSync(join(dir, 'venues', 'civic-hall.md'), '---\nopener: null\nwarm_hours: 09-20\n---\n\n## VENUE — Civic Hall\n\nSpeak with visitors.\n', 'utf8')
  writeFileSync(join(dir, 'venues', 'blank-room.md'), '---\nopener: null\n---\n\nNo heading here, only a line.\n', 'utf8')
  const { rec } = compile(dir)
  const civic = rec.exhibitions.find((e) => e.id === 'civic-hall')
  assert.equal(civic?.title, 'Civic Hall')
  assert.equal(civic?.venue, 'Civic Hall')
  assert.doesNotMatch(civic?.description ?? '', /opener|warm_hours|---/)
  assert.equal(rec.exhibitions.find((e) => e.id === 'blank-room')?.title, 'blank-room')
})

test('compiler: the fixture public essay and dataset compile under their own modalities, none as artwork', () => {
  const rows = readFileSync(join(FIXTURE, 'works', 'works.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const publicRows = rows.filter((r) => r.telling === 'public')
  assert.deepEqual(publicRows.map((r) => r.kind).sort(), ['dataset', 'essay'])
  const { rec } = compile(copyFixture())
  const all = [...rec.works, ...rec.texts]
  for (const row of publicRows) {
    const compiled = all.filter((x) => x.id === row.id)
    assert.equal(compiled.length, 1, `${row.id} (${row.kind}) must appear exactly once in the public record`)
    assert.equal(compiled[0].modality, row.modality, `${row.id} compiled as ${compiled[0].modality}, declared ${row.modality}`)
  }
  assert.notEqual(publicRows[0].modality, publicRows[1].modality)
  assert.deepEqual(findByModality(rec, 'artwork'), [])
})

// ── D. Vocabulary ──────────────────────────────────────────────────────────────

test('vocabulary: the agent person entry is not labelled Artist / Cultural Agent for a non-artist', { todo: 'PR5 vocabulary' }, () => {
  const { rec } = compile(copyFixture())
  const self = rec.people.find((p) => p.id === rec.agent.id)
  assert.ok(self, 'agent must appear in people[]')
  assert.equal(self.roles.includes('Artist / Cultural Agent'), false, `roles = ${JSON.stringify(self.roles)}`)
})

test('vocabulary: agent.json roleLabel is the role shown for the agent', { todo: 'PR5 vocabulary' }, () => {
  const dir = copyFixture()
  editJson(join(dir, 'agent.json'), (a) => ({ ...a, roleLabel: 'Field Researcher' }))
  const { rec } = compile(dir)
  const self = rec.people.find((p) => p.id === rec.agent.id)
  assert.deepEqual(self?.roles, ['Field Researcher'])
})

test('vocabulary: UI and compiler sources carry no hardcoded artist fallback strings', { todo: 'PR5 vocabulary' }, () => {
  // Every source file known to hardcode artist vocabulary as a label or fallback.
  const files = [
    'tools/record/universal-compiler.mjs',
    'src/card-view.js',
    'src/inspector.js',
    'src/campus-layout.js',
    'src/flat-view.js',
    'src/record-store.js',
    'src/encounter-pavilion.js',
    'src/live-encounter.js',
    'src/reading-room.js',
  ]
  // Phrases count in any string form (quoted or template literal); the bare 'Artist' only as a ?? / || fallback
  // or as a hardcoded role value (compiler work-contributor role).
  const patterns = [
    /Artist Statement/gi,
    /Artist Rulings?/gi,
    /(?:\?\?|\|\|)\s*['"`]Artist['"`]/g,
    /['"`]Artist \/ Cultural Agent['"`]/g,
    /\brole:\s*['"`]Artist['"`]/g,
  ]
  const counts = {}
  for (const rel of files) {
    const src = readFileSync(join(ROOT, rel), 'utf8')
    const n = patterns.reduce((sum, re) => sum + (src.match(re)?.length ?? 0), 0)
    if (n > 0) counts[rel] = n
  }
  assert.deepEqual(counts, {}, `artist fallback strings per file: ${JSON.stringify(counts)}`)
})

// ── E. Gestation ───────────────────────────────────────────────────────────────

test('gestation: static export of a gestating record is refused and writes no bundle', { todo: 'PR5 gestation' }, () => {
  const out = join(makeTemp(), 'bundle')
  const res = runNode([join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', copyFixture(), '--out', out, '--clean'])
  assert.notEqual(res.code, 0, `export exited 0:\n${res.out}`)
  assert.match(res.out, /gestation/i)
  const written = existsSync(out) ? listFiles(out) : []
  assert.equal(written.length, 0, `refused export still wrote ${written.length} files`)
})

test('gestation: --allow-gestation-preview lets the export run', { todo: 'PR5 gestation' }, () => {
  const out = join(makeTemp(), 'bundle')
  const res = runNode([
    join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', copyFixture(), '--out', out, '--clean', '--allow-gestation-preview',
  ])
  assert.equal(res.code, 0, res.out)
})

test('gestation: example-record (no gestation keys) still exports a static bundle', () => {
  const out = join(makeTemp(), 'bundle')
  const res = runNode([join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', EXAMPLE_RECORD, '--out', out, '--clean'])
  assert.equal(res.code, 0, res.out)
  assert.ok(existsSync(join(out, 'DEPLOY-MANIFEST.json')), 'expected DEPLOY-MANIFEST.json in the bundle')
})
