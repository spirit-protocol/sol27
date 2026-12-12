// Birth-contract acceptance tests: what this repo must accept from a newly conceived (non-artist) being.
// Run: node --test test/birth-contract.test.mjs
//
// The sample is test/fixtures/conceived-researcher/, a verbatim snapshot of the kernel's conception output
// (see its README). Tests tagged with `todo` pin known gaps and are EXPECTED to fail until the named PR lands:
//   'PR2 contract'    schema / scaffolder accept the kernel's runtime agent.json keys
//   'PR3 kernel-side' fixed in the kernel, then the fixture is re-snapshotted
//   'PR2 compiler'    compiler routes non-visual work and reads venue frontmatter correctly
// Untagged tests are regression guards and must pass now and after.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadGitAgentRecord } from '../tools/record-adapter.mjs'
import { VISUAL_WORK_MODALITIES, normalizeWorkModality } from '../tools/record/normalizers.mjs'
import { validateAgainstSchema, validateRecordDir } from '../record/validate.mjs'
import { labelsFor, resolveVocabulary, VOCABULARY_KEYS, VOCABULARY_PRESETS } from '../src/vocabulary.js'
import { isShelteredGestation } from '../tools/record/gestation.mjs'
import { createSpatialPackServer } from '../src/pack-handler.mjs'
import { createExtraAgentSource } from '../tools/monograph-adapter.mjs'
import { exportAgentWalkPacket } from '../tools/export-agent-walk-packet.mjs'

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

// Decision (project owner): scaffold-agent.mjs is a model-agnostic public template. It never writes model names;
// the kernel writes its own boot keys at conception.
test('contract: scaffold-agent.mjs stays model-agnostic (no model keys, no model identifiers)', () => {
  const dir = scaffoldNonArtist()
  const agent = JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8'))
  const modelKeys = ['defaultModel', 'chamberModel', 'publicChatModel', 'ttsModel'].filter((k) => k in agent)
  assert.deepEqual(modelKeys, [], `scaffolded agent.json carries model keys: ${modelKeys.join(', ')}`)
  // Vendor model ids look like <family>-<...digit...> (e.g. a claude-, gpt-, gemini- or llama- id with a version).
  const modelId = /\b(?:claude|gpt|gemini|llama|mistral|mixtral|codestral|grok|deepseek|qwen|command-r|sonnet|opus|haiku)-[a-z0-9.-]*\d/i
  const hits = listFiles(dir).filter((f) => modelId.test(readFileSync(f, 'utf8')))
  assert.deepEqual(hits, [], `model identifiers found in scaffolded files: ${hits.join(', ')}`)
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

test('contract: fixture spatial/layout.json validates against spatial-layout.schema.json', () => {
  const layout = JSON.parse(readFileSync(join(FIXTURE, 'spatial', 'layout.json'), 'utf8'))
  assert.deepEqual(validateAgainstSchema(layout, layoutSchema), [])
})

test('contract: fixture MANIFEST.json produces no git_head warning', () => {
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

test('vocabulary: the agent person entry is not labelled Artist / Cultural Agent for a non-artist', () => {
  const { rec } = compile(copyFixture())
  const self = rec.people.find((p) => p.id === rec.agent.id)
  assert.ok(self, 'agent must appear in people[]')
  assert.equal(self.roles.includes('Artist / Cultural Agent'), false, `roles = ${JSON.stringify(self.roles)}`)
})

test('vocabulary: agent.json roleLabel is the role shown for the agent', () => {
  const dir = copyFixture()
  editJson(join(dir, 'agent.json'), (a) => ({ ...a, roleLabel: 'Field Researcher' }))
  const { rec } = compile(dir)
  const self = rec.people.find((p) => p.id === rec.agent.id)
  assert.deepEqual(self?.roles, ['Field Researcher'])
})

test('vocabulary: UI and compiler sources carry no hardcoded artist fallback strings', () => {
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

test('vocabulary: the artist preset is exactly the wording used before vocabulary existed', () => {
  // Compatibility contract: existing artist records render and compile with these exact strings.
  assert.deepEqual(VOCABULARY_PRESETS.artist, {
    agentRole: 'Artist / Cultural Agent',
    workContributorRole: 'Artist',
    nameFallback: 'Artist',
    selfLabel: 'Artist / Agent',
    statementLabel: 'Artist Statement',
    rulingLabel: 'Artist Ruling',
    rulingsLabel: 'Artist Rulings',
    talkEventLabel: 'Artist Talk',
  })
  assert.deepEqual(resolveVocabulary({}, { hasVisualWorks: true }), VOCABULARY_PRESETS.artist)
  assert.deepEqual(resolveVocabulary({ category: 'artist' }), VOCABULARY_PRESETS.artist)
})

test('vocabulary: the neutral preset carries no artist wording and covers every key', () => {
  assert.deepEqual(Object.keys(VOCABULARY_PRESETS.neutral).sort(), [...VOCABULARY_KEYS].sort())
  assert.deepEqual(Object.keys(VOCABULARY_PRESETS.artist).sort(), [...VOCABULARY_KEYS].sort())
  for (const [k, v] of Object.entries(VOCABULARY_PRESETS.neutral)) assert.doesNotMatch(v, /artist/i, `neutral.${k} = ${v}`)
  assert.deepEqual(resolveVocabulary({}, { hasVisualWorks: false }), VOCABULARY_PRESETS.neutral)
  assert.deepEqual(resolveVocabulary({ category: 'neutral' }, { hasVisualWorks: true }), VOCABULARY_PRESETS.neutral)
  // A free-form category that is not a preset name falls through to inference.
  assert.deepEqual(resolveVocabulary({ category: 'urban acoustics' }, { hasVisualWorks: false }), VOCABULARY_PRESETS.neutral)
  assert.deepEqual(labelsFor(null), VOCABULARY_PRESETS.neutral)
  assert.deepEqual(labelsFor({ agent: { vocabulary: { statementLabel: 'Field Notes' } } }).statementLabel, 'Field Notes')
})

test('vocabulary: roleLabel drives the role and derived labels; a vocabulary key overrides both', () => {
  const v = resolveVocabulary({ roleLabel: 'Field Researcher' }, { hasVisualWorks: true })
  assert.equal(v.agentRole, 'Field Researcher')
  assert.equal(v.workContributorRole, 'Field Researcher')
  assert.equal(v.statementLabel, 'Field Researcher Statement')
  assert.equal(v.rulingLabel, 'Field Researcher Ruling')
  assert.equal(v.talkEventLabel, 'Field Researcher Talk')
  const o = resolveVocabulary(
    { category: 'artist', roleLabel: 'Field Researcher', vocabulary: { statementLabel: 'Field Notes', notAKey: 'x', rulingLabel: '' } },
    { hasVisualWorks: true },
  )
  assert.equal(o.statementLabel, 'Field Notes')
  assert.equal(o.agentRole, 'Field Researcher')
  assert.equal(o.rulingLabel, 'Field Researcher Ruling', 'empty overrides are ignored')
  assert.equal('notAKey' in o, false, 'unknown keys are ignored')
})

test('vocabulary: inference picks artist for a record with visual works and neutral for one without', () => {
  const plain = compile(copyFixture()).rec
  assert.deepEqual(plain.agent.vocabulary, VOCABULARY_PRESETS.neutral)
  const dir = copyFixture()
  editJsonl(join(dir, 'works', 'works.jsonl'), (r) => (r.id === 'sim-acoustics-work-01'
    ? { ...r, telling: 'public', modality: 'artwork', assets: [{ role: 'primary', mime: 'image/jpeg', url: 'https://example.org/plate.jpg' }] }
    : r))
  const visual = compile(dir).rec
  assert.ok(visual.works.length > 0, 'edited fixture must have a public visual work')
  assert.deepEqual(visual.agent.vocabulary, VOCABULARY_PRESETS.artist)
})

test('vocabulary: example-record (artist, visual works, no new keys) compiles exactly as before', () => {
  for (const includeStewards of [false, true]) {
    const { rec } = compile(EXAMPLE_RECORD, { includeStewards })
    const self = rec.people.find((p) => p.id === rec.agent.id)
    assert.deepEqual(self.roles, ['Artist / Cultural Agent'])
    assert.deepEqual(rec.agent.vocabulary, VOCABULARY_PRESETS.artist)
    for (const w of rec.works) {
      const own = (w.contributors ?? w.credits ?? []).filter((c) => c.personId === rec.agent.id)
      for (const c of own) assert.equal(c.role, 'Artist')
    }
  }
})

// ── E. Gestation ───────────────────────────────────────────────────────────────

test('gestation: static export of a gestating record is refused and writes no bundle', () => {
  const out = join(makeTemp(), 'bundle')
  const res = runNode([join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', copyFixture(), '--out', out, '--clean'])
  assert.notEqual(res.code, 0, `export exited 0:\n${res.out}`)
  assert.match(res.out, /gestation/i)
  const written = existsSync(out) ? listFiles(out) : []
  assert.equal(written.length, 0, `refused export still wrote ${written.length} files`)
})

test('gestation: --allow-gestation-preview lets the export run', () => {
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

// Truth table: any signal shelters; disagreeing signals fail closed; no signals = not sheltered.
test('gestation: isShelteredGestation truth table', () => {
  const cases = [
    [{}, false],
    [null, false],
    [{ publicDoorsEnabled: true }, false],
    [{ publicDoorsEnabled: true, lifecycle: { stage: 'born' }, operatingState: 'live' }, false],
    [{ publicDoorsEnabled: false }, true],
    [{ lifecycle: { stage: 'gestation' } }, true],
    [{ lifecycle: { stage: 'born', publicDoorsEnabled: false } }, true],
    [{ operatingState: 'gestating' }, true],
    [{ publicDoorsEnabled: true, lifecycle: { stage: 'gestation' } }, true],
    [{ publicDoorsEnabled: false, operatingState: 'live' }, true],
    [JSON.parse(readFileSync(join(EXAMPLE_RECORD, 'agent.json'), 'utf8')), false],
    [JSON.parse(readFileSync(join(FIXTURE, 'agent.json'), 'utf8')), true],
  ]
  for (const [agent, expected] of cases) assert.equal(isShelteredGestation(agent), expected, JSON.stringify(agent))
})

// A copy of the fixture whose doors are open (born), for tests that flip it back into gestation.
function openedFixture() {
  const dir = copyFixture()
  editJson(join(dir, 'agent.json'), (a) => ({ ...a, publicDoorsEnabled: true, lifecycle: { ...a.lifecycle, stage: 'born', publicDoorsEnabled: true } }))
  return dir
}
function shelter(dir) {
  editJson(join(dir, 'agent.json'), (a) => ({ ...a, publicDoorsEnabled: false, lifecycle: { ...a.lifecycle, stage: 'gestation' } }))
}

test('gestation: a bundle exported with the override is marked as a preview and is not indexable', () => {
  const out = join(makeTemp(), 'bundle')
  const res = runNode([
    join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', copyFixture(), '--out', out, '--clean', '--allow-gestation-preview',
  ])
  assert.equal(res.code, 0, res.out)
  const manifest = JSON.parse(readFileSync(join(out, 'DEPLOY-MANIFEST.json'), 'utf8'))
  assert.equal(manifest.gestationPreview, true)
  assert.equal(JSON.parse(readFileSync(join(out, 'api', 'pack-info.json'), 'utf8')).gestationPreview, true)
  assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /<meta name="robots" content="noindex,nofollow">/)
  assert.match(readFileSync(join(out, 'robots.txt'), 'utf8'), /^User-agent: \*\nDisallow: \/\n?$/)
  assert.match(readFileSync(join(out, '_headers'), 'utf8'), /X-Robots-Tag: noindex, nofollow/)
  assert.equal(existsSync(join(out, 'llms.txt')), false, 'llms.txt invites crawlers and is omitted from a preview')
})

test('gestation: example-record static bundle carries no preview marker', () => {
  const out = join(makeTemp(), 'bundle')
  const res = runNode([join(ROOT, 'tools/export-static-bundle.mjs'), '--record-dir', EXAMPLE_RECORD, '--out', out, '--clean', '--skip-thumbs'])
  assert.equal(res.code, 0, res.out)
  assert.equal('gestationPreview' in JSON.parse(readFileSync(join(out, 'DEPLOY-MANIFEST.json'), 'utf8')), false)
  assert.doesNotMatch(readFileSync(join(out, 'index.html'), 'utf8'), /name="robots"/)
  assert.ok(existsSync(join(out, 'llms.txt')))
})

test('gestation: cloud snapshot of a gestating record is refused before writing; the override marks a preview', () => {
  const refusedOut = join(makeTemp(), 'snap')
  const refused = runNode([join(ROOT, 'tools/export-cloud-snapshot.mjs'), '--record-dir', copyFixture(), '--out', refusedOut, '--clean', '--skip-manifesto-cache'])
  assert.notEqual(refused.code, 0, refused.out)
  assert.match(refused.out, /gestation/i)
  assert.match(refused.out, /--allow-gestation-preview/)
  assert.equal(existsSync(refusedOut), false, 'refused snapshot must not create its output directory')

  const previewOut = join(makeTemp(), 'snap')
  const preview = runNode([
    join(ROOT, 'tools/export-cloud-snapshot.mjs'), '--record-dir', copyFixture(), '--out', previewOut, '--clean', '--skip-manifesto-cache',
    '--allow-gestation-preview',
  ])
  assert.equal(preview.code, 0, preview.out)
  assert.equal(JSON.parse(readFileSync(join(previewOut, 'CLOUD-SNAPSHOT-MANIFEST.json'), 'utf8')).gestationPreview, true)
  // The shelter travels with the snapshot, so a server running it still refuses without the override.
  assert.equal(isShelteredGestation(JSON.parse(readFileSync(join(previewOut, 'record', 'agent.json'), 'utf8'))), true)

  const exampleOut = join(makeTemp(), 'snap')
  const example = runNode([join(ROOT, 'tools/export-cloud-snapshot.mjs'), '--record-dir', EXAMPLE_RECORD, '--out', exampleOut, '--clean', '--skip-manifesto-cache'])
  assert.equal(example.code, 0, example.out)
  assert.equal('gestationPreview' in JSON.parse(readFileSync(join(exampleOut, 'CLOUD-SNAPSHOT-MANIFEST.json'), 'utf8')), false)
})

async function withPackServer(options, fn) {
  const { server } = createSpatialPackServer({ palaceRoot: ROOT, enableLegacyRoutes: false, publicOnly: true, authorizeStewards: () => false, ...options })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

test('gestation: the pack server refuses a sheltered record on every route, per request, and previews with noindex', async () => {
  const dir = openedFixture()
  await withPackServer({ recordDir: dir }, async (base) => {
    const open = await fetch(`${base}/api/pack-info.json`)
    assert.equal(open.status, 200)
    assert.doesNotMatch(open.headers.get('x-robots-tag') ?? '', /noindex/)
    shelter(dir) // returns to gestation while the server runs: it must close without a restart
    for (const path of ['/', '/api/pack-info.json', '/records.json', '/record/sim-field-acoustics.json', '/llms.txt', '/src/main.js']) {
      const res = await fetch(`${base}${path}`)
      assert.equal(res.status, 503, `${path} must be refused`)
      assert.match(await res.text(), /gestation/i)
    }
    const mcp = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
    assert.equal(mcp.status, 503)
  })
  await withPackServer({ recordDir: copyFixture(), allowGestationPreview: true }, async (base) => {
    for (const path of ['/', '/api/pack-info.json', '/record/sim-field-acoustics.json']) {
      const res = await fetch(`${base}${path}`)
      assert.equal(res.status, 200, path)
      assert.match(res.headers.get('x-robots-tag') ?? '', /noindex, nofollow/, path)
    }
    assert.equal((await (await fetch(`${base}/api/pack-info.json`)).json()).gestationPreview, true)
  })
  await withPackServer({ recordDir: EXAMPLE_RECORD }, async (base) => {
    const res = await fetch(`${base}/api/pack-info.json`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-robots-tag'), 'noai, noimageai')
    assert.equal('gestationPreview' in (await res.json()), false)
  })
})

test('gestation: a sheltered extra agent is not served unless previewed', async () => {
  const extraDir = copyFixture()
  const extraAgents = () => ({ 'sim-field-acoustics': createExtraAgentSource('sim-field-acoustics', { recordDir: extraDir }) })
  await withPackServer({ recordDir: EXAMPLE_RECORD, extraAgents: extraAgents() }, async (base) => {
    assert.deepEqual(await (await fetch(`${base}/records.json`)).json(), ['clara-voss'])
    // The primary source answers unknown ids with its own record (existing behaviour); the sheltered one is absent.
    const asked = await fetch(`${base}/record/sim-field-acoustics.json`)
    assert.notEqual(asked.status === 200 ? (await asked.json()).agent?.id : null, 'sim-field-acoustics')
    assert.equal((await fetch(`${base}/record/clara-voss.json`)).status, 200)
  })
  await withPackServer({ recordDir: EXAMPLE_RECORD, extraAgents: extraAgents(), allowGestationPreview: true }, async (base) => {
    const res = await fetch(`${base}/record/sim-field-acoustics.json`)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).agent?.id, 'sim-field-acoustics')
    assert.match(res.headers.get('x-robots-tag') ?? '', /noindex, nofollow/)
  })
})

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolvePort(port))
    })
  })
}

// Start server.mjs, wait for its listening line, run fn, then stop it.
async function withServerProcess(args, fn) {
  const port = await freePort()
  const child = spawn(process.execPath, [join(ROOT, 'server.mjs'), '--host', '127.0.0.1', '--port', String(port), ...args], {
    cwd: ROOT,
    env: { ...process.env, SOL27_ALLOW_GESTATION_PREVIEW: '' },
  })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
  try {
    await new Promise((resolveReady, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 20_000)
      child.stdout.on('data', () => { if (out.includes('sol27 museum:')) { clearTimeout(timer); resolveReady() } })
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}:\n${out}`)) })
    })
    return await fn(`http://127.0.0.1:${port}`, () => out)
  } finally {
    child.kill('SIGTERM')
  }
}

test('gestation: server.mjs refuses to start a sheltered record; the flag starts a noindex preview; example-record unaffected', async () => {
  const refused = spawnSync(process.execPath, [join(ROOT, 'server.mjs'), '--port', '0', '--record-dir', copyFixture()], {
    cwd: ROOT, encoding: 'utf8', timeout: 20_000, env: { ...process.env, SOL27_ALLOW_GESTATION_PREVIEW: '' },
  })
  assert.notEqual(refused.status, 0, refused.stdout + refused.stderr)
  assert.match(refused.stderr, /gestation/i)
  assert.match(refused.stderr, /--allow-gestation-preview/)

  await withServerProcess(['--record-dir', copyFixture(), '--allow-gestation-preview'], async (base, log) => {
    assert.match(log(), /GESTATION PREVIEW/)
    const res = await fetch(`${base}/api/pack-info.json`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('x-robots-tag') ?? '', /noindex, nofollow/)
  })
  await withServerProcess(['--record-dir', EXAMPLE_RECORD], async (base, log) => {
    assert.doesNotMatch(log(), /GESTATION/)
    const res = await fetch(`${base}/api/pack-info.json`)
    assert.equal(res.status, 200)
    assert.doesNotMatch(res.headers.get('x-robots-tag') ?? '', /noindex/)
  })
})

// Drive mcp-server.mjs over stdio: send one JSON-RPC line, wait for the reply with that id.
function startMcp(args) {
  const child = spawn(process.execPath, [join(ROOT, 'mcp-server.mjs'), ...args], {
    cwd: ROOT,
    env: { ...process.env, SOL27_ALLOW_GESTATION_PREVIEW: '' },
  })
  let buf = ''
  let stderr = ''
  const waiters = new Map()
  child.stderr.on('data', (d) => { stderr += d })
  child.stdout.on('data', (d) => {
    buf += d
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      try {
        const msg = JSON.parse(line)
        waiters.get(msg.id)?.(msg)
      } catch { /* not JSON */ }
    }
  })
  const request = (id, method, params = {}) => new Promise((resolveMsg, reject) => {
    const timer = setTimeout(() => reject(new Error(`no MCP reply for ${id}; stderr:\n${stderr}`)), 20_000)
    waiters.set(id, (msg) => { clearTimeout(timer); resolveMsg(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return { child, request, stderr: () => stderr }
}

test('gestation: mcp-server.mjs refuses a sheltered record at start and per request; the flag previews', async () => {
  const refused = spawnSync(process.execPath, [join(ROOT, 'mcp-server.mjs'), '--record-dir', copyFixture()], {
    cwd: ROOT, encoding: 'utf8', timeout: 20_000, input: '', env: { ...process.env, SOL27_ALLOW_GESTATION_PREVIEW: '' },
  })
  assert.notEqual(refused.status, 0, refused.stdout + refused.stderr)
  assert.match(refused.stderr, /gestation/i)
  assert.match(refused.stderr, /--allow-gestation-preview/)

  const dir = openedFixture()
  const live = startMcp(['--record-dir', dir])
  try {
    const first = await live.request(1, 'tools/list')
    assert.ok(first.result, JSON.stringify(first))
    shelter(dir)
    const second = await live.request(2, 'tools/list')
    assert.match(second.error?.message ?? '', /gestation/i)
  } finally {
    live.child.kill()
  }

  const preview = startMcp(['--record-dir', copyFixture(), '--allow-gestation-preview'])
  try {
    assert.ok((await preview.request(1, 'tools/list')).result)
    assert.match(preview.stderr(), /GESTATION PREVIEW/)
  } finally {
    preview.child.kill()
  }

  const example = startMcp(['--record-dir', EXAMPLE_RECORD])
  try {
    assert.ok((await example.request(1, 'tools/list')).result)
  } finally {
    example.child.kill()
  }
})

test('gestation: export-agent-walk-packet refuses a sheltered record before writing; the flag exports', async () => {
  await withPackServer({ recordDir: copyFixture() }, async (base) => {
    const outDir = join(makeTemp(), 'packet')
    await assert.rejects(exportAgentWalkPacket({ url: base, outDir }), /gestation/i)
    assert.equal(existsSync(outDir), false)
  })
  await withPackServer({ recordDir: copyFixture(), allowGestationPreview: true }, async (base) => {
    const outDir = join(makeTemp(), 'packet')
    await assert.rejects(exportAgentWalkPacket({ url: base, outDir }), /--allow-gestation-preview/)
    assert.equal(existsSync(outDir), false)
    const res = await exportAgentWalkPacket({ url: base, outDir, allowGestationPreview: true })
    assert.equal(res.audit.packInfo.gestationPreview, true)
  })
  await withPackServer({ recordDir: EXAMPLE_RECORD }, async (base) => {
    const res = await exportAgentWalkPacket({ url: base, outDir: join(makeTemp(), 'packet') })
    assert.ok(res.roomViews.length > 0)
  })
})

test('search overlay: splits datasets, specifications, and audio logs into dedicated modality tabs', async () => {
  const { textSearchBucket, visibleTextModalityTabs } = await import('../src/search-overlay.js')
  const { rec } = compile(copyFixture())
  const essay = rec.texts.find((t) => t.id === 'sim-acoustics-work-01')
  const dataset = rec.texts.find((t) => t.id === 'sim-acoustics-work-03')
  assert.equal(textSearchBucket(essay), 'text')
  assert.equal(textSearchBucket(dataset), 'text:dataset')
  assert.deepEqual(visibleTextModalityTabs(rec), [['text:dataset', 'Datasets']])
  // Artist example-record with no dataset/specification/audio texts gets no extra tabs
  const { rec: exampleRec } = compile(EXAMPLE_RECORD)
  assert.deepEqual(visibleTextModalityTabs(exampleRec), [])
})
