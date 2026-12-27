import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runWorkCli } from '../runtime/scripts/work.ts'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb, reindex, scopedRecall } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { buildRecordManifest, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { runTool } from '../runtime/src/kernel/tools.ts'
import {
  isUnratifiedWork,
  ratifyWork,
  readMadeWork,
  registerWorkReader,
  unregisterWorkReader,
  workDigest,
  workReadersIdle,
} from '../runtime/src/kernel/work-ratification.ts'
import { isExcludedWork } from '../tools/record/privacy-fence.mjs'
import { loadGitAgentRecord } from '../tools/record/universal-compiler.mjs'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'
import { born } from './helpers/being.mjs'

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
  const { recordDir, sealedDir, keysDir } = born(out, id, 'Ratification Test Being')
  t.after(async () => {
    await workReadersIdle()
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  // Any ratification policy, resealed and committed as setup.
  const practicePath = path.join(recordDir, 'practice.json')
  const practice = { ...JSON.parse(fs.readFileSync(practicePath, 'utf8')), ...practiceExtra }
  fs.writeFileSync(practicePath, `${JSON.stringify(practice, null, 2)}\n`, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['commit', '--quiet', '-m', 'test setup', '--', 'practice.json', 'MANIFEST.json'])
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
  assert.doesNotMatch(out.join('\n'), /still not shown outside/)
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(works): work ratified')
  assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), base)

  // The file and the row say who and when; nothing else changed, the text included.
  const fileAfter = JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${workId}.json`), 'utf8'))
  assert.deepEqual({ ...fileAfter, ratified: false, ratifiedBy: undefined, ratifiedAt: undefined }, { ...fileBefore, ratifiedBy: undefined, ratifiedAt: undefined })
  assert.equal(fileAfter.ratified, true)
  // The record says a keeper ratified it; the keeper's name is in the receipt only.
  assert.equal(fileAfter.ratifiedBy, 'keeper')
  assert.equal(JSON.stringify(fileAfter).includes('Jordan'), false)
  assert.equal(fileAfter.text, WORK_TEXT)
  const row = fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.id === workId)
  assert.equal(row.ratified, true)
  assert.equal(row.ratifiedBy, 'keeper')
  assert.equal(JSON.stringify(row).includes('Jordan'), false)
  assert.equal(row.ratifiedAt, fileAfter.ratifiedAt)
  assert.equal(row.text, WORK_TEXT)
  const receipt = receipts(recordDir).find((r) => r.event === 'work_ratified')
  assert.deepEqual({ workId: receipt.workId, by: receipt.by, keeper: receipt.keeper }, { workId, by: 'keeper', keeper: 'Jordan Rivera' })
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
  let answer = { ok: true, reason: 'approved' }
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
  // A word-shaped reason that is not on the kit's list is dropped as well.
  answer = { ok: false, reason: 'subtly_derivative' }
  const offListId = await makePublicWork(recordDir)
  await workReadersIdle()
  answer = { ok: false, reason: 'declined' }
  const declinedId = await makePublicWork(recordDir)
  await workReadersIdle()
  await commitStudio(recordDir)
  const noFile = JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${noId}.json`), 'utf8'))
  assert.equal(noFile.ratified, false)
  const verdicts = receipts(recordDir).filter((r) => r.event === 'work_reader_verdict')
  assert.deepEqual(
    verdicts.map((r) => ({ workId: r.workId, reader: r.reader, verdict: r.verdict, reason: r.reason })),
    [
      { workId: yesId, reader: 'test-second-reader', verdict: 'ratified', reason: 'approved' },
      { workId: noId, reader: 'test-second-reader', verdict: 'not_ratified', reason: undefined },
      { workId: offListId, reader: 'test-second-reader', verdict: 'not_ratified', reason: undefined },
      { workId: declinedId, reader: 'test-second-reader', verdict: 'not_ratified', reason: 'declined' },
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

// ── A ratification and new works at the same time, in two processes ────────────────────────────

const moduleUrl = (rel) => JSON.stringify(pathToFileURL(path.join(REPO_ROOT, rel)).href)

function runChild(code, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: offlineEnv() })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('error', reject)
    p.on('close', (c) => (c === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`child exit ${c}: ${stderr}`))))
  })
}

/** Ratifies one work, pausing inside the works index lock after reading the index. */
const RATIFYING_CHILD = `
  const fs = await import('node:fs')
  const { ratifyWork, readMadeWork, workDigest } = await import(${moduleUrl('runtime/src/kernel/work-ratification.ts')})
  const { worksIndexTestHooks } = await import(${moduleUrl('runtime/src/kernel/tools.ts')})
  const { sleepSync } = await import(${moduleUrl('runtime/src/kernel/file-lock.ts')})
  const { drainGitQueues } = await import(${moduleUrl('runtime/src/kernel/git-queue.ts')})
  const { closeSharedDb } = await import(${moduleUrl('runtime/src/kernel/index.ts')})
  const [recordDir, workId, marker] = process.argv.slice(1)
  worksIndexTestHooks.insideLock = (who) => {
    if (who !== 'ratify') return
    fs.writeFileSync(marker, String(Date.now()))
    sleepSync(800)
  }
  const res = ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper' }, workDigest(readMadeWork(recordDir, workId)))
  const commit = res.ok ? await res.commit : null
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  process.stdout.write(JSON.stringify({ ok: res.ok, reason: res.reason ?? null, commit, endedAt: Date.now() }))
`

/** Once the ratifier is inside its lock, makes three works in the studio and commits them. */
const MAKING_CHILD = `
  const fs = await import('node:fs')
  const { runTool, commitRoomMemory } = await import(${moduleUrl('runtime/src/kernel/tools.ts')})
  const { loadAgentManifest, scopeForAgentRoom } = await import(${moduleUrl('runtime/src/kernel/protocol.ts')})
  const { drainGitQueues } = await import(${moduleUrl('runtime/src/kernel/git-queue.ts')})
  const { closeSharedDb } = await import(${moduleUrl('runtime/src/kernel/index.ts')})
  const [recordDir, marker] = process.argv.slice(1)
  while (!fs.existsSync(marker)) await new Promise((r) => setTimeout(r, 2))
  const startedAt = Date.now()
  const scope = scopeForAgentRoom('studio', loadAgentManifest(recordDir))
  const ids = []
  for (const n of [1, 2, 3]) {
    const out = await runTool('make_work', { title: 'Tide note ' + n, kind: 'writing', text: 'Low water, mark ' + n + '.' },
      { room: 'studio', scope, modelId: 'stand-in', trial: false, recordDir })
    if (!out.ok) throw new Error(out.summary)
    ids.push(out.data.workId)
  }
  await commitRoomMemory(recordDir, 'studio')
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  process.stdout.write(JSON.stringify({ ids, startedAt }))
`

test('a ratification and new works written at once by two processes: every row stays, the flag is set, a clone verifies', async (t) => {
  const being = setup(t, 'ratifyrace')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  const marker = path.join(path.dirname(recordDir), 'ratifier-inside-lock')

  const [ratified, made] = await Promise.all([
    runChild(RATIFYING_CHILD, [recordDir, workId, marker]),
    runChild(MAKING_CHILD, [recordDir, marker]),
  ])
  assert.equal(ratified.ok, true, ratified.reason)
  assert.ok(ratified.commit)
  assert.ok(made.startedAt < ratified.endedAt, 'the works were made while the ratification was in progress')

  const rows = fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  for (const id of [workId, ...made.ids]) assert.equal(rows.filter((r) => r.id === id).length, 1, `row ${id} present once`)
  assert.equal(rows.find((r) => r.id === workId).ratified, true)
  for (const id of made.ids) {
    assert.equal(rows.find((r) => r.id === id).ratified, false)
    assert.ok(fs.existsSync(path.join(recordDir, 'works', 'new', `${id}.json`)))
  }
  assert.equal(git(recordDir, ['status', '--porcelain', '--', 'works', 'receipts', 'MANIFEST.json']), '')
  const cloneDir = verifyClone(t, being)
  const cloned = fs.readFileSync(path.join(cloneDir, 'works', 'works.jsonl'), 'utf8')
  for (const id of [workId, ...made.ids]) assert.ok(cloned.includes(id))
})

test('a writer that cannot get the works index lock in time writes nothing and says so', async (t) => {
  const being = setup(t, 'ratifybusy')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  const { acquireWorksIndexLock, worksIndexTestHooks } = await import('../runtime/src/kernel/tools.ts')
  const { tryAcquireFileLock } = await import('../runtime/src/kernel/file-lock.ts')
  // A live holder in another process.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  await new Promise((r) => sleeper.once('spawn', r))
  const lockPath = path.join(recordDir, '.cache', 'works-index.lock')
  fs.writeFileSync(lockPath, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), startedAt: '', processStartedAt: '', token: 'other' }))
  worksIndexTestHooks.lockWaitMs = 100
  t.after(() => delete worksIndexTestHooks.lockWaitMs)
  assert.equal(acquireWorksIndexLock(recordDir), null)
  assert.equal(tryAcquireFileLock(lockPath), null)

  const indexBefore = fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8')
  const newBefore = fs.readdirSync(path.join(recordDir, 'works', 'new')).sort()
  const agent = loadAgentManifest(recordDir)
  const out = await runTool('make_work', { title: 'Another', kind: 'writing', text: 'Plain words.' },
    { room: 'studio', scope: scopeForAgentRoom('studio', agent), modelId: 'stand-in', trial: false, recordDir })
  assert.equal(out.ok, false)
  assert.match(out.summary, /works index is busy\. Nothing was written; try again\./)
  const err = []
  assert.equal(await runWorkCli(['ratify', workId, `--record=${recordDir}`, '--by=Jordan Rivera'], { out: () => {}, err: (s) => err.push(s) }), 1)
  assert.match(err.join('\n'), /works index is busy .*try again/)
  assert.equal(fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8'), indexBefore)
  assert.deepEqual(fs.readdirSync(path.join(recordDir, 'works', 'new')).sort(), newBefore)
  assert.equal(JSON.parse(fs.readFileSync(path.join(recordDir, 'works', 'new', `${workId}.json`), 'utf8')).ratified, false)
  fs.rmSync(lockPath)
})

test('public recall never rests on the index alone: an index without the ratified flag still keeps the work out', async (t) => {
  const being = setup(t, 'ratifyoldindex')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  const { DatabaseSync } = await import('node:sqlite')
  const { INDEX_SCHEMA_VERSION } = await import('../runtime/src/kernel/index.ts')
  const stranger = () => scopeForAgentRoom('stranger', loadAgentManifest(recordDir))
  const publicWorkHits = (opts) => scopedRecall(stranger(), opts, recordDir).hits.filter((h) => h.shelf === 'works')

  for (const version of [0, INDEX_SCHEMA_VERSION]) {
    closeSharedDb(recordDir)
    reindex(recordDir)
    closeSharedDb(recordDir)
    // The shape an older runtime left: no ratified flag on the work's row (and, first, an older version).
    const db = new DatabaseSync(path.join(recordDir, '.cache', 'brain.db'))
    db.exec("UPDATE items SET meta_json = json_remove(meta_json, '$.ratified') WHERE shelf = 'works'")
    db.exec(`PRAGMA user_version = ${version}`)
    const stripped = db.prepare('SELECT meta_json FROM items WHERE id = ?').get(`work:${workId}`)
    assert.equal(JSON.parse(stripped.meta_json).ratified, undefined)
    db.close()
    assert.deepEqual(publicWorkHits({ query: 'cormorants breakwater' }), [], `full-text recall, index version ${version}`)
    assert.deepEqual(publicWorkHits({ workIds: [workId] }), [], `lookup by id, index version ${version}`)
    assert.deepEqual(publicWorkHits({ sourceId: `work:${workId}` }), [], `lookup by source id, index version ${version}`)
    assert.deepEqual(publicWorkHits({ shelves: ['works'] }), [], `browse, index version ${version}`)
  }
  // A private room still finds it.
  const priv = scopedRecall(scopeForAgentRoom('studio', loadAgentManifest(recordDir)), { workIds: [workId] }, recordDir).hits
  assert.equal(priv.length, 1)
})

test('a yes is bound to the words read: changed words, a missing, doubled or different index row are each refused, nothing written', async (t) => {
  const being = setup(t, 'ratifydigest')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  const workFile = path.join(recordDir, 'works', 'new', `${workId}.json`)
  const indexFile = path.join(recordDir, 'works', 'works.jsonl')
  const originalFile = fs.readFileSync(workFile, 'utf8')
  const originalIndex = fs.readFileSync(indexFile, 'utf8')
  const digestRead = workDigest(readMadeWork(recordDir, workId))
  const ratify = () => ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper' }, digestRead)
  const rowLine = originalIndex.split('\n').find((l) => l.includes(workId))
  const withText = (line, text) => JSON.stringify({ ...JSON.parse(line), text })

  const cases = {
    'the file changed after it was read': () => fs.writeFileSync(workFile, JSON.stringify({ ...JSON.parse(originalFile), text: 'Other words.' }, null, 2) + '\n'),
    'the telling changed after it was read': () => fs.writeFileSync(workFile, JSON.stringify({ ...JSON.parse(originalFile), telling: 'public_marked' }, null, 2) + '\n'),
    'the index row is missing': () => fs.writeFileSync(indexFile, originalIndex.replace(`${rowLine}\n`, '')),
    'the index has two rows with the id': () => fs.writeFileSync(indexFile, `${originalIndex}${rowLine}\n`),
    'the index row has other words': () => fs.writeFileSync(indexFile, originalIndex.replace(rowLine, withText(rowLine, 'Other words.'))),
  }
  for (const [name, tamper] of Object.entries(cases)) {
    tamper()
    const fileBefore = fs.readFileSync(workFile, 'utf8')
    const indexBefore = fs.readFileSync(indexFile, 'utf8')
    const res = ratify()
    assert.deepEqual(res, { ok: false, reason: 'changed_since_read' }, name)
    assert.equal(fs.readFileSync(workFile, 'utf8'), fileBefore, `${name}: the file is untouched`)
    assert.equal(fs.readFileSync(indexFile, 'utf8'), indexBefore, `${name}: the index is untouched`)
    fs.writeFileSync(workFile, originalFile)
    fs.writeFileSync(indexFile, originalIndex)
  }
  assert.equal(receipts(recordDir).some((r) => r.event === 'work_ratified'), false)

  // The keeper's command: show and list print the words and the digest; ratify with a digest that is
  // no longer the words' digest refuses.
  const shown = []
  assert.equal(await runWorkCli(['show', workId, `--record=${recordDir}`], { out: (s) => shown.push(s), err: () => {} }), 0)
  assert.ok(shown.some((l) => l.includes(WORK_TEXT)), shown.join('\n'))
  assert.ok(shown.some((l) => l.includes(`digest:   ${digestRead}`)), shown.join('\n'))
  const listed = []
  await runWorkCli(['list', `--record=${recordDir}`, '--unratified'], { out: (s) => listed.push(s), err: () => {} })
  assert.ok(listed.some((l) => l.includes(WORK_TEXT)) && listed.some((l) => l.includes(digestRead)), listed.join('\n'))
  fs.writeFileSync(workFile, JSON.stringify({ ...JSON.parse(originalFile), text: 'Other words.' }, null, 2) + '\n')
  fs.writeFileSync(indexFile, originalIndex.replace(rowLine, withText(rowLine, 'Other words.')))
  const err = []
  assert.equal(await runWorkCli(['ratify', workId, `--record=${recordDir}`, '--by=keeper', `--digest=${digestRead.slice(0, 12)}`], { out: () => {}, err: (s) => err.push(s) }), 1)
  assert.match(err.join('\n'), /not the ones with digest/)
  assert.equal(JSON.parse(fs.readFileSync(workFile, 'utf8')).ratified, false)
  fs.writeFileSync(workFile, originalFile)
  fs.writeFileSync(indexFile, originalIndex)
  // With the words as shown, the same command ratifies.
  assert.equal(await runWorkCli(['ratify', workId, `--record=${recordDir}`, '--by=keeper', `--digest=${digestRead.slice(0, 12)}`], { out: () => {}, err: () => {} }), 0)
  assert.equal(JSON.parse(fs.readFileSync(workFile, 'utf8')).ratified, true)
  verifyClone(t, being)
})

test('a reader\'s yes is not written when the words changed while it read', async (t) => {
  const being = setup(t, 'ratifyreaderdigest', { ratification: { by: 'reader', reader: 'test-slow-reader' } })
  const { recordDir } = being
  registerWorkReader('test-slow-reader', async (work, ctx) => {
    const f = path.join(ctx.recordDir, 'works', 'new', `${work.id}.json`)
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), text: 'Changed while read.' }, null, 2) + '\n')
    return { ok: true }
  })
  t.after(() => unregisterWorkReader('test-slow-reader'))
  const workId = await makePublicWork(recordDir)
  await workReadersIdle()
  assert.equal(readMadeWork(recordDir, workId).ratified, false)
  const verdict = receipts(recordDir).find((r) => r.event === 'work_reader_verdict')
  assert.deepEqual({ verdict: verdict.verdict, refused: verdict.refused }, { verdict: 'approved_not_written', refused: 'changed_since_read' })
})

test('a ratification that stopped after the file and before the index is completed by a retry; a missing index refuses first', async (t) => {
  const being = setup(t, 'ratifyrepair')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  const { worksIndexTestHooks } = await import('../runtime/src/kernel/tools.ts')
  const workFile = path.join(recordDir, 'works', 'new', `${workId}.json`)
  const indexFile = path.join(recordDir, 'works', 'works.jsonl')
  const rowOf = () => fs.readFileSync(indexFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.id === workId)
  const digest = workDigest(readMadeWork(recordDir, workId))

  // No index: refused, and the file is not touched.
  const indexText = fs.readFileSync(indexFile, 'utf8')
  const fileText = fs.readFileSync(workFile, 'utf8')
  fs.rmSync(indexFile)
  assert.deepEqual(ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper' }, digest), { ok: false, reason: 'index_unreadable' })
  assert.equal(fs.readFileSync(workFile, 'utf8'), fileText)
  fs.writeFileSync(indexFile, indexText)

  // The process stops after writing the file, before the index.
  worksIndexTestHooks.insideLock = (who) => {
    if (who === 'ratify:file-written') throw new Error('stand-in for a stop between the two writes')
  }
  t.after(() => delete worksIndexTestHooks.insideLock)
  assert.throws(() => ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper' }, digest), /stand-in/)
  delete worksIndexTestHooks.insideLock
  assert.equal(readMadeWork(recordDir, workId).ratified, true)
  assert.equal(rowOf().ratified, false)
  assert.deepEqual(publicSurfaces(recordDir), { context: false, recall: false, site: false }, 'half a ratification is not a ratification')
  assert.deepEqual(fs.readdirSync(path.join(recordDir, 'works')).filter((n) => n.includes('.tmp')), [], 'no temporary file in works/')

  // The keeper runs the command again: the index is completed with the file's own stamp.
  const err = []
  assert.equal(await runWorkCli(['ratify', workId, `--record=${recordDir}`, '--by=keeper'], { out: () => {}, err: (s) => err.push(s) }), 0, err.join('\n'))
  const file = readMadeWork(recordDir, workId)
  assert.deepEqual([rowOf().ratified, rowOf().ratifiedBy, rowOf().ratifiedAt], [true, file.ratifiedBy, file.ratifiedAt])
  assert.deepEqual(publicSurfaces(recordDir), { context: true, recall: true, site: true })
  // A third run finds both ratified.
  assert.deepEqual(ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper' }, digest), { ok: false, reason: 'already_ratified' })
  await drainGitQueues(recordDir)
  verifyClone(t, being)
})

test('ratification refuses a work whose index title the record\'s own check would refuse once decoded', async (t) => {
  const being = setup(t, 'ratifybroken')
  const { recordDir } = being
  const workId = await makePublicWork(recordDir)
  await commitStudio(recordDir)
  // Both copies hand-edited to a title with a line break before the phrase (as an older kit could write).
  const workFile = path.join(recordDir, 'works', 'new', `${workId}.json`)
  const indexFile = path.join(recordDir, 'works', 'works.jsonl')
  const title = 'First\nthe author'
  fs.writeFileSync(workFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(workFile, 'utf8')), title }, null, 2) + '\n')
  fs.writeFileSync(
    indexFile,
    fs.readFileSync(indexFile, 'utf8').split('\n').map((l) => (l.includes(workId) ? JSON.stringify({ ...JSON.parse(l), title }) : l)).join('\n')
  )
  const fileBefore = fs.readFileSync(workFile, 'utf8')
  const indexBefore = fs.readFileSync(indexFile, 'utf8')
  const res = ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper' }, workDigest(readMadeWork(recordDir, workId)))
  assert.deepEqual(res, { ok: false, reason: 'refused_words' })
  assert.equal(fs.readFileSync(workFile, 'utf8'), fileBefore)
  assert.equal(fs.readFileSync(indexFile, 'utf8'), indexBefore)
})

test('a brain\'s stop waits for a reader run in its grace period, and cuts one that outlasts it by aborting its signal', async (t) => {
  const { createBrainServer, stopBrainServer } = await import('../runtime/src/brain-service.ts')
  const being = setup(t, 'ratifystop', { ratification: { by: 'reader', reader: 'test-stop-reader' } })
  const { recordDir } = being
  let mode = 'slow-yes'
  const signals = []
  registerWorkReader('test-stop-reader', async (_work, ctx) => {
    signals.push(ctx.signal)
    if (mode === 'slow-yes') {
      await new Promise((r) => setTimeout(r, 300))
      return { ok: true, reason: 'approved' }
    }
    // Hangs until the stop aborts it.
    await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }))
    return { ok: true, reason: 'approved' }
  })
  t.after(() => unregisterWorkReader('test-stop-reader'))
  const startServer = async () => {
    const server = createBrainServer({ recordDir })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    return server
  }

  // Within the grace period: the stop waits, and the reader's yes is written before it resolves.
  let server = await startServer()
  const slowId = await makePublicWork(recordDir)
  const first = await stopBrainServer(server, { graceMs: 5_000 })
  assert.equal(first.cutRuns, 0)
  assert.equal(readMadeWork(recordDir, slowId).ratified, true)
  assert.equal(signals[0].aborted, false)

  // Past the grace period: the reader's signal is aborted, nothing is written, the stop says so.
  mode = 'hang'
  const dir2 = setup(t, 'ratifystop2', { ratification: { by: 'reader', reader: 'test-stop-reader' } }).recordDir
  server = createBrainServer({ recordDir: dir2 })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const hungId = await makePublicWork(dir2)
  await new Promise((r) => setTimeout(r, 50)) // the run has started
  const second = await stopBrainServer(server, { graceMs: 200 })
  assert.equal(second.cutRuns, 1)
  assert.equal(second.clean, false)
  assert.equal(signals.at(-1).aborted, true)
  await workReadersIdle()
  assert.equal(readMadeWork(dir2, hungId).ratified, false)
  assert.equal(receipts(dir2).some((r) => r.event === 'work_reader_verdict'), false)
  // A work made while that record's brain is stopped starts no new reader run.
  const before = signals.length
  await makePublicWork(dir2)
  await workReadersIdle()
  assert.equal(signals.length, before)
})

test('a yes to a work the agent kept for its room says that nobody outside sees it', async (t) => {
  const { recordDir } = setup(t, 'keptwork')
  const made = await runTool(
    'make_work',
    { title: WORK_TITLE, kind: 'writing', text: WORK_TEXT },
    { room: 'studio', scope: scopeForAgentRoom('studio', loadAgentManifest(recordDir)), modelId: 'stand-in', trial: false, recordDir }
  )
  await commitStudio(recordDir)
  const out = []
  assert.equal(await runWorkCli(['ratify', made.data.workId, `--record=${recordDir}`, '--by=keeper'], { out: (s) => out.push(s), err: (s) => out.push(s) }), 0, out.join('\n'))
  assert.match(out.join('\n'), /Ratified .*\nIt is still not shown outside: the agent kept it for its own room or for one person\./)
})
