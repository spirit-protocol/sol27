#!/usr/bin/env node
// The exam for any program that says it keeps `spirit-record/1.0` (`npm run exam`).
//
//   npm run exam                                      this repository's own commands
//   npm run exam -- --verify '<command with {record}>' [--seal '<command with {record}>']
//
// For each invented record: seal it with the program under test and compare the manifest's facts with
// the ones written here; have the program verify it; then damage it five ways and expect a refusal
// (exit code other than 0). Without --seal the exam writes the manifest itself. The expected facts are
// written down or worked out in this file on purpose: it must not ask the program for the answers.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { writeNewbornRecord } from '../runtime/src/kernel/birth.ts'

const ROOT = resolve(import.meta.dirname, '..')
const OWN = `"${process.execPath}" "${join(ROOT, 'runtime/scripts/spirit-record.ts')}"`

function option(name) {
  const i = process.argv.findIndex((a) => a === name || a.startsWith(`${name}=`))
  if (i < 0) return undefined
  const value = process.argv[i] === name ? process.argv[i + 1] : process.argv[i].slice(name.length + 1)
  if (!value?.includes('{record}')) {
    console.error(`${name} needs a command that contains {record}, where the exam puts the folder of the record.`)
    process.exit(2)
  }
  return value
}

let seal = option('--seal')
let verify = option('--verify')
if (seal && !verify) {
  console.error('Give --verify as well: a program that seals records must also be able to check them.')
  process.exit(2)
}
if (!verify) {
  seal = `${OWN} manifest --record={record}`
  verify = `${OWN} verify --record={record}`
}

const tmp = mkdtempSync(join(tmpdir(), 'spirit-record-exam-'))
const run = (command, record) =>
  spawnSync('/bin/sh', ['-c', command.replaceAll('{record}', `'${record}'`)], { encoding: 'utf8', timeout: 120_000 })
const write = (record, rel, text) => {
  mkdirSync(dirname(join(record, rel)), { recursive: true })
  writeFileSync(join(record, rel), text)
}
const addRows = (record, rel, rows) => {
  mkdirSync(dirname(join(record, rel)), { recursive: true })
  appendFileSync(join(record, rel), rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
}
const git = (record, ...args) =>
  execFileSync('git', ['-c', 'user.name=Exam', '-c', 'user.email=exam@example.invalid', ...args], { cwd: record, encoding: 'utf8', stdio: 'pipe' }).trim()

// ── The invented records ─────────────────────────────────────────────────────────────────────────

const newborn = join(tmp, 'newborn')
function makeNewborn() {
  writeNewbornRecord(newborn, {
    id: 'reed',
    name: 'Reed Marsh',
    practice: 'Reads rivers.',
    consent: { date: '2026-12-27', statement: 'I consent to this invented birth.' },
    people: [],
  }, { git: false })
  rmSync(join(newborn, 'MANIFEST.json'))
}

const NEWBORN_COUNTS = {
  works: 1, verbatim_work_files: 1,
  rulings: 4, standing_rulings: 4, superseded_rulings: 0, retired_rulings: 0,
  claims: 1, active_claims: 1,
  external_attestations: 0, sealed_people: 0, human_readings: 0, active_relations: 0,
}

/** A Markdown work with a header, whose body hash the format checks. */
const titledPiece = (title, body) =>
  `---\ntitle: ${JSON.stringify(title)}\ndate: "2026-12-27"\nsource: "studio"\nwritten_by: "self"\nratified: true\n` +
  `body_sha256: "${createHash('sha256').update(body).digest('hex')}"\n---\n${body}`

const CASES = [
  {
    name: 'the example record',
    from: join(ROOT, 'example-record'),
    agent: 'clara-voss',
    counts: {
      works: 15, verbatim_work_files: 0,
      rulings: 5, standing_rulings: 4, superseded_rulings: 1, retired_rulings: 0,
      claims: 7, active_claims: 6,
      external_attestations: 0, sealed_people: 0, human_readings: 0, active_relations: 5,
    },
  },
  { name: 'a newborn', from: newborn, agent: 'reed', counts: NEWBORN_COUNTS },
  {
    name: 'a newborn after its first works',
    from: newborn,
    agent: 'reed',
    build(record) {
      const made = {
        id: 'reed-made-1', kind: 'note', title: 'Low Water', text: 'The bank shows what the river kept.', date: '2026-12-27',
        telling: 'public', written_by: 'self', ratified: true, ratifiedBy: 'keeper',
      }
      write(record, 'works/new/reed-made-1.json', `${JSON.stringify(made, null, 2)}\n`)
      addRows(record, 'works/works.jsonl', [made])
      // Two pieces that stand in the folder only: with the birth note that makes three, more than the two rows.
      write(record, 'works/essay/2026-12-27-reeds.md', titledPiece('Reeds', 'They bend and stay.\n'))
      write(record, 'works/poem/2026-12-27-silt.md', titledPiece('Silt', 'Slow gold.\n'))
      // Not a titled work, so hashed but not counted.
      write(record, 'works/reading-list.md', '# Reading list\n')
      // Outside the record by the format's rule: neither hashed nor counted.
      write(record, 'works/drafts/unfinished.md', titledPiece('Unfinished', 'Not yet.\n'))
      write(record, 'rooms/stranger/transcripts/2026-12-27.jsonl', '{"role":"user","text":"hello"}\n')
      write(record, '.cache/brain.db', 'not part of the record')
    },
    outside: ['works/drafts/unfinished.md', 'rooms/stranger/transcripts/2026-12-27.jsonl', '.cache/brain.db'],
    works: ['works/essay/2026-12-27-reeds.md', 'works/poem/2026-12-27-silt.md'],
    counts: { ...NEWBORN_COUNTS, works: 3, verbatim_work_files: 3 },
  },
  {
    name: 'superseded claims and rulings',
    from: newborn,
    agent: 'reed',
    build(record) {
      const claim = (id, value, more = {}) => ({
        claim_id: id, subject: 'reed', attribute: 'studio', value, status: 'settled', telling: 'public', date: '2026-12-27', ...more,
      })
      addRows(record, 'claims/claims.jsonl', [
        claim('studio-1', 'by the weir'),
        claim('studio-2', 'above the mill', { supersedes: 'studio-1' }),
        claim('studio-3', 'on the far bank', { superseded_by: 'studio-2' }),
      ])
      const ruling = (id, more) => ({
        id, date: '2026-12-27', telling: 'stewards', public: false, written_by: 'steward', ratified: true, status: 'active', standing: true,
        fact: `Ruling ${id}.`, ...more,
      })
      addRows(record, 'rulings/register.jsonl', [
        ruling('hours-1', { status: 'superseded', standing: false, superseded_by: 'hours-2' }),
        ruling('hours-2', { supersedes: 'hours-1' }),
        ruling('salt-1', { status: 'retired', standing: false }),
        ruling('salt-2', { corrects: 'salt-1' }),
      ])
      const relation = (id, more = {}) => ({
        id, entityType: 'human', displayName: 'Ada Quill', role: 'steward', telling: 'stewards', status: 'active',
        written_by: 'steward', ratified: true, ...more,
      })
      addRows(record, 'relations/relations.jsonl', [relation('ada-1'), relation('ada-2', { supersedes: 'ada-1' })])
      addRows(record, 'readings/readings.jsonl', [{ id: 'reading-1', date: '2026-12-27', reader: 'an invented reader' }])
      write(record, 'attestations/page.ots', 'invented proof')
    },
    counts: {
      ...NEWBORN_COUNTS,
      rulings: 8, standing_rulings: 6, superseded_rulings: 1, retired_rulings: 1,
      claims: 4, active_claims: 2,
      external_attestations: 1, human_readings: 1, active_relations: 1,
    },
  },
  {
    name: 'a record in git',
    from: newborn,
    agent: 'reed',
    build(record) {
      git(record, 'init', '-q', '-b', 'main')
      git(record, 'add', '-A')
      git(record, 'commit', '-q', '-m', 'an invented record')
    },
    inGit: true,
    counts: NEWBORN_COUNTS,
  },
]

// ── Facts and damage ─────────────────────────────────────────────────────────────────────────────

function hashes(record, outside) {
  const files = {}
  const skip = new Set([...outside, 'MANIFEST.json'])
  for (const entry of readdirSync(record, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const rel = join(entry.parentPath, entry.name).slice(record.length + 1)
    if (skip.has(rel) || rel.startsWith('.git/')) continue
    files[rel] = createHash('sha256').update(readFileSync(join(record, rel))).digest('hex')
  }
  return files
}

function expectedFacts(c, record) {
  const births = c.agent === 'reed' ? readdirSync(join(record, 'works/note')).map((f) => `works/note/${f}`) : []
  return {
    format: 'spirit-record/1.0',
    agent_id: c.agent,
    counts: c.counts,
    works: [...births, ...(c.works ?? [])].sort(),
    files: hashes(record, c.outside ?? []),
    git_head: c.inGit ? git(record, 'rev-parse', 'HEAD') : null,
  }
}

function factProblems(expected, manifest) {
  const problems = []
  const same = (what, want, got) => {
    if (want !== got) problems.push(`${what} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`)
  }
  same('format', expected.format, manifest.format)
  same('agent_id', expected.agent_id, manifest.agent_id)
  for (const key of Object.keys(expected.counts)) {
    // Sealed people are kept outside the record, so a program may leave their count out.
    if (key === 'sealed_people' && manifest.counts?.[key] === undefined) continue
    same(`counts.${key}`, expected.counts[key], manifest.counts?.[key])
  }
  same('the list of works', expected.works.join(', '), (manifest.works ?? []).map((w) => w?.file).sort().join(', '))
  for (const rel of new Set([...Object.keys(expected.files), ...Object.keys(manifest.files ?? {})])) {
    if (!manifest.files?.[rel]) problems.push(`${rel} has no hash`)
    else if (!expected.files[rel]) problems.push(`${rel} is listed but is not part of the record`)
    else if (expected.files[rel] !== manifest.files[rel]) problems.push(`the hash of ${rel} is wrong`)
  }
  if (expected.git_head) same('git_head', expected.git_head, manifest.git_head)
  else if (/^[0-9a-f]{40}$/i.test(String(manifest.git_head))) problems.push('git_head names a commit, but this record is not in git')
  return problems
}

const editCounts = (change) => (record) => {
  const file = join(record, 'MANIFEST.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  change(manifest.counts)
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
}
const DAMAGE = [
  ['a changed file', (record) => appendFileSync(join(record, 'self/page.md'), 'One more line.\n')],
  ['a wrong count', editCounts((counts) => counts.rulings++)],
  ['a missing file', (record) => rmSync(join(record, 'practice.json'))],
  ['an extra file', (record) => write(record, 'self/extra.md', 'Not in the manifest.\n')],
  ['a superseded claim counted active', editCounts((counts) => counts.active_claims++)],
]

function sit(c, n) {
  const record = join(tmp, `case-${n}`)
  cpSync(c.from, record, { recursive: true })
  c.build?.(record)
  const expected = expectedFacts(c, record)
  const problems = []
  const manifestFile = join(record, 'MANIFEST.json')
  if (seal) {
    rmSync(manifestFile, { force: true })
    const res = run(seal, record)
    if (res.status !== 0) return [`the seal command failed (exit ${res.status ?? res.signal})`]
    if (!existsSync(manifestFile)) return ['the seal command wrote no MANIFEST.json']
    try {
      problems.push(...factProblems(expected, JSON.parse(readFileSync(manifestFile, 'utf8'))))
    } catch {
      return ['the seal command wrote a MANIFEST.json that is not JSON']
    }
  } else {
    writeFileSync(manifestFile, `${JSON.stringify({
      portable_memory_compat: 'portable-memory/0.1',
      being: 'Exam',
      built_at: '2026-12-27T00:00:00Z',
      instance: { number: 1, date: '2026-12-27', description: 'Written by the exam.' },
      ...expected,
      works: expected.works.map((file, i) => ({ file, kind: file.split('/')[1], source_key: `works[${i}]` })),
      git_head: expected.git_head ?? 'uninitialized',
    }, null, 2)}\n`)
  }
  if (run(verify, record).status !== 0) problems.push('the verify command refuses the whole record')
  for (const [what, damage] of DAMAGE) {
    const damaged = join(tmp, 'damaged')
    cpSync(record, damaged, { recursive: true })
    damage(damaged)
    if (run(verify, damaged).status === 0) problems.push(`the verify command accepts ${what}`)
    rmSync(damaged, { recursive: true, force: true })
  }
  return problems
}

let failed = 0
try {
  makeNewborn()
  CASES.forEach((c, n) => {
    const problems = sit(c, n)
    if (problems.length) failed++
    const more = problems.length > 4 ? `; and ${problems.length - 4} more` : ''
    console.log(problems.length ? `FAIL  ${c.name}: ${problems.slice(0, 4).join('; ')}${more}` : `PASS  ${c.name}`)
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? `${failed} of ${CASES.length} cases failed.` : `All ${CASES.length} cases passed${seal ? '' : ' (verify only)'}.`)
process.exitCode = failed ? 1 : 0
