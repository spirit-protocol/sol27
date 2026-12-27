// The seal has one writer and one way of counting, the verifier counts again, and `npm run exam`
// passes this repository's commands and fails a program that gets the facts wrong.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { closeSharedDb, reindex } from '../runtime/src/kernel/index.ts'
import {
  buildRecordManifest,
  formatVerbatimWorkFile,
  sealPersonRecord,
  verifySpiritRecord,
  withdrawPersonRecord,
} from '../runtime/src/kernel/spirit-record.ts'
import { commitRoomMemory, noteRoomWrite } from '../runtime/src/kernel/tools.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(ROOT, 'runtime/scripts/spirit-record.ts')
const manifestOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8'))
const check = (dir, name, opts = {}) => verifySpiritRecord({ recordDir: dir, ...opts }).checks.find((c) => c.name === name)

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-seal-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function newborn(t) {
  const outDir = tempDir(t)
  const { conception } = birthBeing({
    agentId: 'reed',
    displayName: 'Reed Marsh',
    outDir,
    coCreatorName: 'Ada Quill',
    coCreatorConsent: '2026-12-27: I consent to this test.',
    skipDrill: true,
  })
  t.after(() => closeSharedDb(conception.recordDir))
  return { recordDir: conception.recordDir, sealedDir: conception.sealedDir, keysDir: conception.keysDir }
}

const exam = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools/exam.mjs'), ...args], { encoding: 'utf8' })

test('the example record is sealed with the right counts, and sealing it again changes no fact', (t) => {
  const dir = path.join(tempDir(t), 'example')
  fs.cpSync(path.join(ROOT, 'example-record'), dir, { recursive: true })
  const before = manifestOf(dir)
  assert.equal(before.counts.active_claims, 6)
  assert.equal(verifySpiritRecord({ recordDir: dir }).ok, true)
  execFileSync('npm', ['run', '-s', 'seal', '--', dir], { cwd: ROOT, stdio: 'pipe' })
  const after = manifestOf(dir)
  for (const key of ['format', 'agent_id', 'being', 'synthetic', 'git_head', 'counts', 'works', 'files']) {
    assert.deepEqual(after[key], before[key], key)
  }
})

test('a record inside another repository does not take that repository\'s commit as its own', (t) => {
  const outer = tempDir(t)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: outer, stdio: 'pipe' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'outer')
  fs.cpSync(path.join(ROOT, 'example-record'), path.join(outer, 'record'), { recursive: true })
  assert.equal(buildRecordManifest({ recordDir: path.join(outer, 'record') }).git_head, 'uninitialized')
})

test('the verifier refuses a wrong or missing count, but lets an old record lack the two later ones', (t) => {
  const { recordDir, sealedDir } = newborn(t)
  const file = path.join(recordDir, 'MANIFEST.json')
  const good = manifestOf(recordDir)
  const withCounts = (counts) => fs.writeFileSync(file, JSON.stringify({ ...good, counts }))

  for (const key of Object.keys(good.counts)) {
    if (key === 'sealed_people') continue
    withCounts({ ...good.counts, [key]: good.counts[key] + 1 })
    assert.match(check(recordDir, 'counts').detail, new RegExp(`${key} says ${good.counts[key] + 1}, the files hold ${good.counts[key]}`))
  }
  for (const key of Object.keys(good.counts)) {
    const { [key]: _gone, ...rest } = good.counts
    withCounts(rest)
    assert.equal(check(recordDir, 'counts').ok, ['human_readings', 'active_relations'].includes(key), key)
  }
  // A sealed person the manifest counts and the sealed folder has lost.
  withCounts({ ...good.counts, sealed_people: 1 })
  assert.equal(check(recordDir, 'counts', { sealedDir }).ok, false)
  // A verbatim work that is left off the list would escape the check of its body.
  fs.writeFileSync(file, JSON.stringify({ ...good, works: [] }))
  assert.equal(check(recordDir, 'counts').ok, false)
})

test('sealing without the sealed folder keeps the number of sealed people; withdrawing a person works on an indexed record', (t) => {
  const { recordDir, sealedDir, keysDir } = newborn(t)
  sealPersonRecord({
    recordDir, sealedDir, keysDir, personId: 'p_ada',
    record: { written_by: 'steward', ratified: true, entries: [{ text: 'keeps bees', written_by: 'steward', ratified: true }] },
  })
  assert.equal(buildRecordManifest({ recordDir }).counts.sealed_people, 1)
  assert.equal(verifySpiritRecord({ recordDir, sealedDir, keysDir }).ok, true)
  reindex(recordDir)
  assert.equal(withdrawPersonRecord({ recordDir, sealedDir, keysDir, personId: 'p_ada' }).key_destroyed, true)
  assert.equal(verifySpiritRecord({ recordDir, sealedDir, keysDir }).ok, true)
})

test('a memory commit counts as the seal does: claims, rulings and titled works, from the committed bytes', async (t) => {
  const { recordDir } = newborn(t)
  const before = manifestOf(recordDir).counts
  const claims = path.join(recordDir, 'claims/claims.jsonl')
  const first = JSON.parse(fs.readFileSync(claims, 'utf8').split('\n')[0])
  fs.appendFileSync(claims, `${JSON.stringify({ ...first, claim_id: 'later', supersedes: first.claim_id })}\n`)
  const essay = path.join(recordDir, 'works/essay/2026-12-27-reeds.md')
  fs.mkdirSync(path.dirname(essay), { recursive: true })
  fs.writeFileSync(essay, formatVerbatimWorkFile({
    kind: 'essay', title: 'Reeds', date: '2026-12-27', source: 'studio', written_by: 'self', ratified: true, body: 'They bend.\n',
  }))
  // On disk but not part of this commit: it must not be counted.
  fs.appendFileSync(path.join(recordDir, 'rulings/register.jsonl'), `${JSON.stringify({ id: 'by-hand', written_by: 'steward', ratified: true, fact: 'Not committed yet.' })}\n`)
  noteRoomWrite(recordDir, 'studio', claims)
  noteRoomWrite(recordDir, 'studio', essay)
  assert.ok(await commitRoomMemory(recordDir, 'studio'))

  const clone = path.join(tempDir(t), 'clone')
  execFileSync('git', ['clone', '-q', recordDir, clone], { stdio: 'pipe' })
  const { counts, works } = manifestOf(clone)
  assert.deepEqual(counts, { ...before, claims: before.claims + 1, works: 2, verbatim_work_files: 2 })
  assert.ok(works.some((w) => w.file === 'works/essay/2026-12-27-reeds.md'))
  assert.deepEqual(verifySpiritRecord({ recordDir: clone }).checks.filter((c) => !c.ok), [])
})

test('npm run exam passes this repository and fails a wrong sealer and a verifier that always says yes', (t) => {
  const own = exam()
  assert.equal(own.status, 0, own.stdout + own.stderr)
  assert.equal(own.stdout.match(/^PASS/gm).length, 5)

  // Counts active claims by their status label, and says so with a straight face.
  const wrong = path.join(tempDir(t), 'wrong.mjs')
  fs.writeFileSync(wrong, `
    import { execFileSync } from 'node:child_process'
    import fs from 'node:fs'
    const dir = process.argv[2]
    execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'manifest', dir], { stdio: 'ignore' })
    const m = JSON.parse(fs.readFileSync(dir + '/MANIFEST.json', 'utf8'))
    m.counts.active_claims = m.counts.claims
    fs.writeFileSync(dir + '/MANIFEST.json', JSON.stringify(m))
  `)
  const node = JSON.stringify(process.execPath)
  const bad = exam('--seal', `${node} ${JSON.stringify(wrong)} {record}`, '--verify', `${node} ${JSON.stringify(CLI)} verify {record}`)
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /^FAIL {2}the example record: counts\.active_claims is 7, expected 6; the verify command refuses/m)
  assert.match(bad.stdout, /^PASS {2}a newborn$/m)

  const yes = exam('--verify=test -d {record}')
  assert.equal(yes.status, 1)
  assert.equal(yes.stdout.match(/accepts a changed file/g).length, 5)
  assert.equal(exam('--verify', 'true').status, 2)
})
