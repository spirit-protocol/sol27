import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { runWorkCli } from '../runtime/scripts/work.ts'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, reindex, scopedRecall } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { buildRecordManifest, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { runTool } from '../runtime/src/kernel/tools.ts'
import {
  isUnratifiedWork,
  registerWorkReader,
  unregisterWorkReader,
  workReadersIdle,
} from '../runtime/src/kernel/work-ratification.ts'
import { isExcludedWork } from '../tools/record/privacy-fence.mjs'
import { loadGitAgentRecord } from '../tools/record/universal-compiler.mjs'
import { stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// The work's words: they may reach a public surface only after ratification, and never a receipt.
const WORK_TEXT = 'Cormorants dry their wings on the breakwater; the ledger of low water.'
const WORK_TITLE = 'Breakwater ledger'

const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const head = (dir) => git(dir, ['rev-parse', 'HEAD']).trim()
const today = () => new Date().toISOString().slice(0, 10)
const checkSummary = (r) => r.checks.map((c) => `${c.name}:${c.ok}`)

function setup(t, id, practiceExtra = {}) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-ratify-'))
  const res = birthBeing({
    agentId: id,
    displayName: 'Ratification Test Being',
    outDir: out,
    coCreatorName: 'Jordan Rivera',
    coCreatorConsent: '2026-12-19: Consenting to a work ratification test being.',
    collaborators: [{ id: 'jordan', displayName: 'Jordan Rivera', role: 'steward' }],
  })
  assert.equal(res.ok, true)
  const recordDir = path.join(out, `${id}-record`)
  const sealedDir = path.join(out, `${id}-sealed`)
  const keysDir = path.join(out, `${id}-keys`)
  t.after(async () => {
    await workReadersIdle()
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  // make_work in the studio, plus any ratification policy; resealed and committed as setup.
  const practicePath = path.join(recordDir, 'practice.json')
  const practice = { ...JSON.parse(fs.readFileSync(practicePath, 'utf8')), ...practiceExtra }
  practice.capabilities.push('make_work')
  practice.roomCapabilities.studio.push('make_work')
  fs.writeFileSync(practicePath, `${JSON.stringify(practice, null, 2)}\n`, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['commit', '--quiet', '-m', 'test setup: enable make_work', '--', 'practice.json', 'MANIFEST.json'])
  const baseline = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.equal(baseline.ok, true, JSON.stringify(baseline.checks))
  return { recordDir, sealedDir, keysDir, baseline }
}

async function makePublicWork(recordDir) {
  const agent = loadAgentManifest(recordDir)
  const scope = scopeForAgentRoom('studio', agent)
  assert.ok(scope.allowedTellings.includes('public'), 'the studio may give a work the telling "public"')
  const out = await runTool(
    'make_work',
    { title: WORK_TITLE, kind: 'writing', text: WORK_TEXT, telling: 'public' },
    { room: 'studio', scope, modelId: 'stand-in', trial: false, recordDir }
  )
  assert.equal(out.ok, true, out.summary)
  assert.equal(out.data.telling, 'public')
  return out.data.workId
}

async function commitStudio(recordDir) {
  const { commitRoomMemory } = await import('../runtime/src/kernel/tools.ts')
  await commitRoomMemory(recordDir, 'studio')
  await drainGitQueues(recordDir)
}

function verifyClone(t, being) {
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-ratify-clone-'))
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }))
  execFileSync('git', ['clone', '--quiet', being.recordDir, cloneDir], { stdio: 'pipe' })
  const res = verifySpiritRecord({ recordDir: cloneDir, sealedDir: being.sealedDir, keysDir: being.keysDir })
  assert.deepEqual(checkSummary(res), checkSummary(being.baseline), JSON.stringify(res.checks))
  assert.equal(res.ok, true)
  return cloneDir
}

/** Where the work could reach a stranger: public context, public recall, the site's public compilation. */
function publicSurfaces(recordDir) {
  closeSharedDb(recordDir)
  reindex(recordDir)
  const agent = loadAgentManifest(recordDir)
  const context = composeContext({ room: 'stranger', recordDir }).systemPrompt
  const recall = scopedRecall(scopeForAgentRoom('stranger', agent), { query: 'cormorants breakwater' }, recordDir).hits
  const site = JSON.stringify(loadGitAgentRecord({ recordDir, includeStewards: false }).rec)
  return {
    context: context.includes(WORK_TEXT.slice(0, 40)),
    recall: recall.some((h) => h.shelf === 'works'),
    site: site.includes('Cormorants dry their wings'),
  }
}

function receipts(recordDir) {
  const f = path.join(recordDir, 'receipts', `${today()}.jsonl`)
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
}

test('a made work with telling "public" stays off every public surface until a keeper ratifies it', async (t) => {
  const being = setup(t, 'ratifykeeper')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  verifyClone(t, being)

  assert.deepEqual(publicSurfaces(recordDir), { context: false, recall: false, site: false })
  // A private room that may read it still does, marked as not yet ratified.
  const priv = composeContext({ room: 'studio', recordDir }).systemPrompt
  assert.ok(priv.includes(WORK_TEXT.slice(0, 40)))
  assert.match(priv, new RegExp(`${workId} · not yet ratified\\)`))
  const studioRecall = scopedRecall(scopeForAgentRoom('studio', loadAgentManifest(recordDir)), { query: 'cormorants breakwater' }, recordDir).hits
  assert.ok(studioRecall.some((h) => h.shelf === 'works'))

  const listed = []
  assert.equal(await runWorkCli(['list', `--record=${recordDir}`, '--unratified'], { out: (s) => listed.push(s), err: () => {} }), 0)
  assert.ok(listed.some((l) => l.startsWith(`${workId}  public  unratified`)), listed.join('\n'))

  const fileBefore = JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${workId}.json`), 'utf8'))
  const base = head(recordDir)
  const out = []
  const err = []
  const code = await runWorkCli(['ratify', workId, `--record=${recordDir}`, '--by=Jordan Rivera'], { out: (s) => out.push(s), err: (s) => err.push(s) })
  assert.equal(code, 0, err.join('\n'))
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(works): work ratified')
  assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), base)

  // The file and the row say who and when; nothing else changed, the text included.
  const fileAfter = JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${workId}.json`), 'utf8'))
  assert.deepEqual({ ...fileAfter, ratified: false, ratifiedBy: undefined, ratifiedAt: undefined }, { ...fileBefore, ratifiedBy: undefined, ratifiedAt: undefined })
  assert.equal(fileAfter.ratified, true)
  assert.equal(fileAfter.ratifiedBy, 'Jordan Rivera')
  assert.equal(fileAfter.text, WORK_TEXT)
  const row = fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.id === workId)
  assert.equal(row.ratified, true)
  assert.equal(row.ratifiedBy, 'Jordan Rivera')
  assert.equal(row.ratifiedAt, fileAfter.ratifiedAt)
  assert.equal(row.text, WORK_TEXT)
  const receipt = receipts(recordDir).find((r) => r.event === 'work_ratified')
  assert.deepEqual({ workId: receipt.workId, by: receipt.by }, { workId, by: 'keeper' })
  assert.equal(JSON.stringify(receipt).includes('Cormorants'), false)

  assert.deepEqual(publicSurfaces(recordDir), { context: true, recall: true, site: true })
  verifyClone(t, being)

  // The command refuses a work that is already ratified, or that does not exist.
  const again = []
  assert.equal(await runWorkCli(['ratify', workId, `--record=${recordDir}`, '--by=Jordan Rivera'], { out: () => {}, err: (s) => again.push(s) }), 1)
  assert.match(again.join('\n'), /already ratified/)
  const unknown = []
  assert.equal(await runWorkCli(['ratify', 'no-such-work', `--record=${recordDir}`, '--by=Jordan Rivera'], { out: () => {}, err: (s) => unknown.push(s) }), 2)
  assert.match(unknown.join('\n'), /no made work "no-such-work"/)
  assert.equal(head(recordDir), git(recordDir, ['rev-parse', 'HEAD']).trim())
})

test('a reader the keeper chose ratifies on yes and leaves the work out on no; each verdict is one receipt with no work text', async (t) => {
  const being = setup(t, 'ratifyreader', { ratification: { by: 'reader', reader: 'test-second-reader' } })
  const { recordDir } = being
  const seen = []
  let answer = { ok: true, reason: 'clear' }
  registerWorkReader('test-second-reader', async (work, ctx) => {
    seen.push({ id: work.id, recordDir: ctx.recordDir, hasSignal: ctx.signal instanceof AbortSignal })
    return answer
  })
  t.after(() => unregisterWorkReader('test-second-reader'))

  const yesId = await makePublicWork(recordDir)
  await workReadersIdle()
  await commitStudio(recordDir)
  assert.deepEqual(seen, [{ id: yesId, recordDir, hasSignal: true }])
  const yesFile = JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${yesId}.json`), 'utf8'))
  assert.equal(yesFile.ratified, true)
  assert.equal(yesFile.ratifiedBy, 'reader:test-second-reader')
  assert.equal(yesFile.text, WORK_TEXT)
  assert.deepEqual(publicSurfaces(recordDir), { context: true, recall: true, site: true })

  answer = { ok: false, reason: 'Contains a free sentence the reader wrote, which must not be kept' }
  const noId = await makePublicWork(recordDir)
  await workReadersIdle()
  await commitStudio(recordDir)
  const noFile = JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${noId}.json`), 'utf8'))
  assert.equal(noFile.ratified, false)
  const verdicts = receipts(recordDir).filter((r) => r.event === 'work_reader_verdict')
  assert.deepEqual(
    verdicts.map((r) => ({ workId: r.workId, reader: r.reader, verdict: r.verdict, reason: r.reason })),
    [
      { workId: yesId, reader: 'test-second-reader', verdict: 'ratified', reason: 'clear' },
      { workId: noId, reader: 'test-second-reader', verdict: 'not_ratified', reason: undefined },
    ]
  )
  for (const r of verdicts) {
    assert.equal(JSON.stringify(r).includes('Cormorants'), false, 'no work text in a verdict receipt')
    assert.equal(JSON.stringify(r).includes('free sentence'), false, 'no free text from the reader')
  }
  // The refused work is still off the public surfaces (the first one, ratified, is on them).
  closeSharedDb(recordDir)
  reindex(recordDir)
  const hits = scopedRecall(scopeForAgentRoom('stranger', loadAgentManifest(recordDir)), { query: 'cormorants breakwater' }, recordDir).hits
  assert.equal(hits.filter((h) => h.shelf === 'works').length, 1)
  assert.equal(JSON.stringify(loadGitAgentRecord({ recordDir, includeStewards: false }).rec).includes(noId), false)
  assert.equal(git(recordDir, ['status', '--porcelain', '--', 'works', 'receipts']), '')
  verifyClone(t, being)
})

test('a reader the record names but nobody registered: the work stays unratified, and the house says so', async (t) => {
  const being = setup(t, 'ratifymissing', { ratification: { by: 'reader', reader: 'absent-reader' } })
  const { recordDir } = being
  const lines = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk, ...rest) => {
    lines.push(String(chunk))
    return original(chunk, ...rest)
  }
  t.after(() => (process.stderr.write = original))
  const workId = await makePublicWork(recordDir)
  await workReadersIdle()
  process.stderr.write = original
  await commitStudio(recordDir)
  assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${workId}.json`), 'utf8')).ratified, false)
  assert.ok(lines.some((l) => l.includes('work reader "absent-reader", which is not registered')), lines.join(''))
  assert.equal(lines.join('').includes('Cormorants'), false)
  const listed = []
  await runWorkCli(['list', `--record=${recordDir}`], { out: (s) => listed.push(s), err: () => {} })
  assert.match(listed[0], /reader "absent-reader" \(not registered in this process/)
  assert.deepEqual(publicSurfaces(recordDir), { context: false, recall: false, site: false })
  verifyClone(t, being)
})

test('hand-curated works with no ratified field are public exactly as before; the runtime and site rules agree', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-ratify-example-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const withField = path.join(tmp, 'as-is')
  const withoutField = path.join(tmp, 'no-ratified-field')
  fs.cpSync(path.join(REPO_ROOT, 'example-record'), withField, { recursive: true })
  fs.cpSync(path.join(REPO_ROOT, 'example-record'), withoutField, { recursive: true })
  const worksPath = (dir) => path.join(dir, 'works', 'works.jsonl')
  const rows = fs.readFileSync(worksPath(withField), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  fs.writeFileSync(
    worksPath(withoutField),
    rows.map((r) => {
      const { ratified, ...rest } = r
      return JSON.stringify(rest)
    }).join('\n') + '\n'
  )
  const ids = (dir) => {
    const rec = loadGitAgentRecord({ recordDir: dir, includeStewards: false }).rec
    return { works: rec.works.map((w) => w.id).sort(), texts: rec.texts.map((x) => x.id).sort() }
  }
  const asIs = ids(withField)
  assert.ok(asIs.works.length > 0)
  assert.deepEqual(asIs, ids(withoutField), 'the gate changes nothing for the example record')
  // The runtime rule and the site rule give the same answer on every row, and on made-work rows.
  for (const row of [...rows, { id: 'a', telling: 'public', ratified: false }, { id: 'b', telling: 'public', ratified: true }, { id: 'c', telling: 'public' }]) {
    if (isUnratifiedWork(row)) assert.equal(isExcludedWork(row), true, row.id)
    assert.equal(isUnratifiedWork(row), row.ratified === false, row.id)
  }
  assert.equal(isExcludedWork({ id: 'c', telling: 'public' }), false)
  assert.equal(isExcludedWork({ id: 'b', telling: 'public', ratified: true }), false)
})
