import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { ProviderCircuitBreaker } from '../runtime/src/kernel/failover.ts'
import { enqueueGitOp, gitQueueStats } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { runRestoreDrill } from '../runtime/src/kernel/passport.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { buildRecordManifest, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { commitLeftoverRoomMemory, memoryCommitTestHooks, memoryJournalTestHooks, MEMORY_JOURNAL_DIR, noteRoomWrite, runTool, simulateProcessRestartForTests } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const moduleUrl = (rel) => pathToFileURL(path.join(REPO_ROOT, rel)).href

const USER_WORDS = 'Listen closely: marigold lanterns drift across quiet harbor water.'
const REPLY_WORDS = 'Understood, the marigold lanterns stay with me tonight.'
const NOTE_WORDS = 'Lanterns across the harbor at dusk, remembered once.'
const SPOKEN = `${USER_WORDS} ${REPLY_WORDS} ${NOTE_WORDS}`.toLowerCase().match(/[a-z]{4,}/g)

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

const head = (dir) => git(dir, ['rev-parse', 'HEAD']).trim()
const commitCount = (dir) => Number(git(dir, ['rev-list', '--count', 'HEAD']).trim())
const filesIn = (dir, sha) => git(dir, ['show', '--name-only', '--format=', sha]).split('\n').filter(Boolean).sort()
const today = () => new Date().toISOString().slice(0, 10)

/** Porcelain status lines, minus the disposable `.cache/` index (never part of the record). */
function dirtyPaths(dir) {
  return git(dir, ['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean)
    .filter((line) => !line.slice(3).startsWith('.cache/'))
}

async function waitForGitQueue(dir) {
  for (let i = 0; i < 1000; i++) {
    const s = gitQueueStats(dir)
    if (s.pending === 0 && !s.running) {
      await new Promise((resolve) => setImmediate(resolve))
      return s
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('git queue did not go idle')
}

function birth(outDir, id, extra = {}) {
  const res = birthBeing({
    agentId: id,
    displayName: 'Memory Test Being',
    outDir,
    coCreatorName: 'Jordan Rivera',
    coCreatorConsent: '2026-12-11: Consenting to a memory commit test.',
    collaborators: [{ id: 'jordan', displayName: 'Jordan Rivera', role: 'steward' }],
    ...extra,
  })
  assert.equal(res.ok, true)
  return {
    recordDir: path.join(outDir, `${id}-record`),
    sealedDir: path.join(outDir, `${id}-sealed`),
    keysDir: path.join(outDir, `${id}-keys`),
  }
}

function toolCtx(params) {
  const agent = loadAgentManifest(params.recordDir)
  return {
    room: params.room,
    scope: scopeForAgentRoom(params.room, agent),
    modelId: 'stand-in',
    trial: Boolean(params.trial),
    recordDir: params.recordDir,
  }
}

/**
 * Stand-in model: optionally calls tools the way a model would, then replies (or throws).
 * No network, no model call.
 */
function standInSpeak({ remember = null, makeWork = null, throwAfterTools = false, calls = [] } = {}) {
  return async (params) => {
    const tools = []
    if (remember) {
      const out = await runTool('remember', { text: remember }, toolCtx(params))
      tools.push({ name: 'remember', ok: out.ok, summary: out.summary, data: out.data })
    }
    if (makeWork) {
      const out = await runTool('make_work', makeWork, toolCtx(params))
      tools.push({ name: 'make_work', ok: out.ok, summary: out.summary, data: out.data })
    }
    calls.push({ room: params.room, tools })
    if (throwAfterTools) throw new Error('stand-in provider outage')
    return {
      reply: REPLY_WORDS,
      modelId: 'stand-in',
      provider: 'local',
      room: params.room,
      trial: Boolean(params.trial),
      composed: null,
      tools,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 },
    }
  }
}

function turn(recordDir, room, speakOpts = {}) {
  return runTurn(
    { room, history: [{ role: 'user', text: USER_WORDS }], recordDir, breaker: new ProviderCircuitBreaker() },
    standInSpeak(speakOpts)
  )
}

const checkSummary = (result) => result.checks.map((c) => `${c.name}:${c.ok}`)

/**
 * Clone the record once and check out every commit after `baseSha` in turn: each one must verify at
 * the same level as `baseline`. Returns the clone directory (left at HEAD).
 */
function verifyEveryCommitSince(t, recordDir, baseSha, { sealedDir, keysDir }, baseline) {
  const shas = git(recordDir, ['rev-list', '--reverse', `${baseSha}..HEAD`]).split('\n').filter(Boolean)
  assert.ok(shas.length > 0, 'expected new commits')
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-clone-'))
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }))
  execFileSync('git', ['clone', '--quiet', recordDir, cloneDir], { stdio: 'pipe' })
  for (const sha of shas) {
    git(cloneDir, ['checkout', '--quiet', sha])
    const res = verifySpiritRecord({ recordDir: cloneDir, sealedDir, keysDir })
    assert.deepEqual(checkSummary(res), checkSummary(baseline), `commit ${sha}: ${JSON.stringify(res.checks)}`)
    assert.equal(res.ok, true, `commit ${sha} must verify`)
    const message = git(recordDir, ['log', '-1', '--format=%B', sha]).toLowerCase()
    for (const word of SPOKEN) {
      assert.equal(message.includes(word), false, `commit ${sha} message contains spoken word "${word}"`)
    }
  }
  git(cloneDir, ['checkout', '--quiet', shas.at(-1)])
  return { cloneDir, shas }
}

function setupBeing(t, prefix, id) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const dirs = birth(tmp, id)
  const baseline = verifySpiritRecord({ recordDir: dirs.recordDir, sealedDir: dirs.sealedDir, keysDir: dirs.keysDir })
  assert.equal(baseline.ok, true, JSON.stringify(baseline.checks))
  return { tmp, ...dirs, baseline, base: head(dirs.recordDir) }
}

test('a private-room turn commits what it wrote; a fresh clone holds it and still verifies', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-commit-', 'memo')
  const calls = []
  const res = await turn(recordDir, 'studio', { remember: NOTE_WORDS, calls })
  assert.equal(res.persisted, true)
  assert.equal(calls[0].tools[0].ok, true, calls[0].tools[0].summary)
  const stats = await waitForGitQueue(recordDir)
  assert.equal(stats.failed, 0)

  // Exactly one new commit for the turn, and nothing of studio's memory left uncommitted.
  assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), base)
  assert.deepEqual(dirtyPaths(recordDir), [])
  // The agent is both author and committer, so the commit does not lean on the machine's Git identity.
  const [author, committer] = git(recordDir, ['log', '-1', '--format=%an <%ae>%n%cn <%ce>']).trim().split('\n')
  assert.equal(committer, author)
  const committed = filesIn(recordDir, 'HEAD')
  assert.ok(committed.includes('rooms/studio/notes.jsonl'), committed.join(', '))
  assert.ok(committed.includes(`rooms/studio/transcripts/${today()}.jsonl`), committed.join(', '))
  assert.ok(committed.includes('MANIFEST.json'), committed.join(', '))
  for (const f of committed) {
    assert.ok(f === 'MANIFEST.json' || f.startsWith('rooms/studio/') || f === `receipts/${today()}.jsonl`, f)
  }

  const { cloneDir } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  const transcript = fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'transcripts', `${today()}.jsonl`), 'utf8')
  assert.ok(transcript.includes(USER_WORDS) && transcript.includes(REPLY_WORDS), 'clone holds both conversation lines')
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))

  const drill = runRestoreDrill({ recordDir, sealedDir, keysDir })
  assert.equal(drill.ok, true, JSON.stringify(drill.verifyResult.checks))
})

test('a turn in one private room never commits another room\'s uncommitted file', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline } = setupBeing(t, 'sol27-memory-rooms-', 'roommemo')
  // First private turn of the process for this record runs the leftover check; do it before the hand file.
  await turn(recordDir, 'studio')
  await waitForGitQueue(recordDir)
  const before = head(recordDir)

  const otherRoomFile = path.join(recordDir, 'rooms', 'jordan', 'loose-notes.md')
  fs.writeFileSync(otherRoomFile, 'left here by hand, not committed\n', 'utf8')
  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  await waitForGitQueue(recordDir)

  assert.equal(commitCount(recordDir), Number(git(recordDir, ['rev-list', '--count', before]).trim()) + 1)
  assert.deepEqual(dirtyPaths(recordDir), ['?? rooms/jordan/loose-notes.md'])
  assert.equal(filesIn(recordDir, 'HEAD').some((f) => f.startsWith('rooms/jordan/')), false)
  const { cloneDir } = verifyEveryCommitSince(t, recordDir, before, { sealedDir, keysDir }, baseline)
  assert.equal(fs.existsSync(path.join(cloneDir, 'rooms', 'jordan', 'loose-notes.md')), false)
})

test('(a) turns in two rooms queued behind each other: every commit verifies on a clone', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-race-a-', 'racea')
  // Hold the record's git queue so both turns finish writing before either commit runs.
  let release
  const gate = enqueueGitOp(recordDir, () => new Promise((resolve) => (release = resolve)))
  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  await turn(recordDir, 'jordan', { remember: 'A second note in the other room.' })
  // Later writes land before the queued commits run: more lines in a shared file and a transcript.
  fs.appendFileSync(path.join(recordDir, 'receipts', `${today()}.jsonl`), '{"kind":"late_line","status":"ran"}\n')
  fs.appendFileSync(path.join(recordDir, 'rooms', 'studio', 'transcripts', `${today()}.jsonl`), '{"role":"user","text":"late"}\n')
  assert.ok(gitQueueStats(recordDir).pending >= 3, 'both memory commits are waiting behind the gate')
  release()
  await gate
  const stats = await waitForGitQueue(recordDir)
  assert.equal(stats.failed, 0)

  const { shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(shas.length, 2, 'one commit per turn')
  assert.equal(filesIn(recordDir, shas[0]).some((f) => f.startsWith('rooms/jordan/')), false)
  assert.equal(filesIn(recordDir, shas[1]).some((f) => f.startsWith('rooms/studio/')), false)
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), git(recordDir, ['show', 'HEAD:MANIFEST.json']))
})

test('(b) a line appended between snapshot and commit is not claimed by the committed manifest', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-race-b-', 'raceb')
  const receipts = path.join(recordDir, 'receipts', `${today()}.jsonl`)
  const transcript = path.join(recordDir, 'rooms', 'studio', 'transcripts', `${today()}.jsonl`)
  let fired = 0
  memoryCommitTestHooks.afterSnapshot = () => {
    fired++
    fs.appendFileSync(receipts, '{"kind":"mid_commit_line","status":"ran"}\n')
    fs.appendFileSync(transcript, '{"role":"user","text":"mid"}\n')
  }
  t.after(() => delete memoryCommitTestHooks.afterSnapshot)
  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  await waitForGitQueue(recordDir)
  delete memoryCommitTestHooks.afterSnapshot
  assert.equal(fired, 1)

  const { cloneDir } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(fs.readFileSync(path.join(cloneDir, 'receipts', `${today()}.jsonl`), 'utf8').includes('mid_commit_line'), false)
  // The late lines stay as working-tree changes for a later commit; the manifest equals the committed one.
  assert.ok(dirtyPaths(recordDir).includes(` M receipts/${today()}.jsonl`), dirtyPaths(recordDir).join(', '))
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), git(recordDir, ['show', 'HEAD:MANIFEST.json']))

  // The next turn in the room carries the transcript's late line, and that commit verifies too.
  await turn(recordDir, 'studio')
  await waitForGitQueue(recordDir)
  verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
})

test('(c) a failed commit does not fail the turn, is visible, leaves no stale manifest, and is retried', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-fail-', 'failmemo')
  const manifestBefore = fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')
  const failedBefore = gitQueueStats(recordDir).failed
  memoryCommitTestHooks.beforeUpdateRef = () => {
    throw new Error('forced failure before HEAD moves')
  }
  t.after(() => delete memoryCommitTestHooks.beforeUpdateRef)
  const originalWrite = process.stderr.write.bind(process.stderr)
  const stderrLines = []
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk))
    return originalWrite(chunk, ...rest)
  }
  t.after(() => (process.stderr.write = originalWrite))

  const res = await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  assert.equal(res.persisted, true)
  assert.equal(res.reply, REPLY_WORDS)
  const stats = await waitForGitQueue(recordDir)
  process.stderr.write = originalWrite
  delete memoryCommitTestHooks.beforeUpdateRef

  assert.equal(stats.failed, failedBefore + 1)
  assert.equal(head(recordDir), base, 'HEAD did not move')
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), manifestBefore, 'working manifest untouched')
  const line = stderrLines.find((l) => l.includes('memory commit failed for room "studio"'))
  assert.ok(line, 'one stderr line reports the failed commit')
  assert.equal(SPOKEN.some((w) => line.toLowerCase().includes(w)), false)

  // The next turn's commit carries the note the failed commit could not land.
  await turn(recordDir, 'studio')
  assert.equal((await waitForGitQueue(recordDir)).failed, failedBefore + 1)
  const { cloneDir, shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(shas.length, 1)
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))
})

test('a process that died after HEAD moved but before the working manifest was set: the next start sets it, and the tree verifies', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-torn-', 'tornmemo')
  memoryCommitTestHooks.afterUpdateRef = () => {
    throw new Error('stand-in for a crash just after HEAD moved')
  }
  t.after(() => delete memoryCommitTestHooks.afterUpdateRef)
  const quiet = process.stderr.write.bind(process.stderr)
  process.stderr.write = () => true
  t.after(() => (process.stderr.write = quiet))
  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  await waitForGitQueue(recordDir)
  process.stderr.write = quiet
  delete memoryCommitTestHooks.afterUpdateRef

  const landed = head(recordDir)
  assert.notEqual(landed, base, 'the commit landed')
  const committedManifest = git(recordDir, ['show', 'HEAD:MANIFEST.json'])
  assert.notEqual(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), committedManifest, 'the working manifest is the old one')
  assert.equal(verifySpiritRecord({ recordDir, sealedDir, keysDir }).ok, false, 'the working tree does not verify in this state')

  // A new process starts on the same record and sweeps what the dead one left pending.
  simulateProcessRestartForTests()
  const results = await commitLeftoverRoomMemory(recordDir)
  await waitForGitQueue(recordDir)
  assert.ok(results.every((r) => r === null), 'nothing new to commit')
  assert.equal(head(recordDir), landed, 'no second commit')
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), committedManifest)
  const res = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.deepEqual(checkSummary(res), checkSummary(baseline), JSON.stringify(res.checks))
  assert.deepEqual(dirtyPaths(recordDir), [])
  // No temporary manifest is left behind.
  assert.deepEqual(fs.readdirSync(path.join(recordDir, '.cache')).filter((f) => f.startsWith('MANIFEST.json.tmp-')), [])
})

test('a committed manifest that cannot be read fails the commit instead of landing without it', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-manifest-read-', 'mreadmemo')
  const manifestBefore = fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')
  const failedBefore = gitQueueStats(recordDir).failed
  // The read of HEAD's MANIFEST.json overflows its output limit, as a very large one used to.
  memoryCommitTestHooks.manifestMaxBuffer = 10
  t.after(() => delete memoryCommitTestHooks.manifestMaxBuffer)
  const originalWrite = process.stderr.write.bind(process.stderr)
  const stderrLines = []
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk))
    return originalWrite(chunk, ...rest)
  }
  t.after(() => (process.stderr.write = originalWrite))

  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  const stats = await waitForGitQueue(recordDir)
  process.stderr.write = originalWrite
  delete memoryCommitTestHooks.manifestMaxBuffer
  assert.equal(stats.failed, failedBefore + 1)
  assert.equal(head(recordDir), base, 'nothing landed without its manifest')
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), manifestBefore)
  assert.ok(stderrLines.some((l) => l.includes('memory commit failed for room "studio"')))

  // The paths stayed pending: the next commit carries them, with the manifest, and a clone verifies.
  await turn(recordDir, 'studio')
  await waitForGitQueue(recordDir)
  const { cloneDir, shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(shas.length, 1)
  assert.ok(filesIn(recordDir, shas[0]).includes('MANIFEST.json'))
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))
})

test('make_work is part of the turn\'s one commit, and the clone verifies with the work in it', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline } = setupBeing(t, 'sol27-memory-work-', 'workmemo')
  // Enable make_work in studio, then reseal and commit that setup change.
  const practicePath = path.join(recordDir, 'practice.json')
  const practice = JSON.parse(fs.readFileSync(practicePath, 'utf8'))
  practice.capabilities.push('make_work')
  practice.roomCapabilities.studio.push('make_work')
  fs.writeFileSync(practicePath, `${JSON.stringify(practice, null, 2)}\n`, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['commit', '--quiet', '-m', 'test setup: enable make_work', '--', 'practice.json', 'MANIFEST.json'])
  const base = head(recordDir)
  const worksBefore = JSON.parse(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')).counts.works

  const calls = []
  await turn(recordDir, 'studio', {
    makeWork: { title: 'Field study at the pier', kind: 'writing', text: 'Gulls, rope, a long low tone.' },
    calls,
  })
  await waitForGitQueue(recordDir)
  const made = calls[0].tools[0]
  assert.equal(made.ok, true, made.summary)
  const workId = made.data.workId

  const { cloneDir, shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(shas.length, 1, 'the made work rides in the turn\'s one commit')
  const files = filesIn(recordDir, shas[0])
  for (const f of [`works/new/${workId}.json`, 'works/works.jsonl', `receipts/${today()}.jsonl`, 'MANIFEST.json']) {
    assert.ok(files.includes(f), `${f} in ${files.join(', ')}`)
  }
  assert.ok(fs.existsSync(path.join(cloneDir, 'works', 'new', `${workId}.json`)))
  const cloneManifest = JSON.parse(fs.readFileSync(path.join(cloneDir, 'MANIFEST.json'), 'utf8'))
  const rows = fs.readFileSync(path.join(cloneDir, 'works', 'works.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).length
  assert.equal(cloneManifest.counts.works, rows)
  assert.equal(cloneManifest.counts.works, worksBefore + 1)
  assert.deepEqual(dirtyPaths(recordDir), [])
})

test('make_work refuses a work the record\'s own check would refuse, and writes nothing', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline } = setupBeing(t, 'sol27-memory-paraphrase-', 'paramemo')
  const practicePath = path.join(recordDir, 'practice.json')
  const practice = JSON.parse(fs.readFileSync(practicePath, 'utf8'))
  practice.capabilities.push('make_work')
  practice.roomCapabilities.studio.push('make_work')
  fs.writeFileSync(practicePath, `${JSON.stringify(practice, null, 2)}\n`, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['commit', '--quiet', '-m', 'test setup: enable make_work', '--', 'practice.json', 'MANIFEST.json'])
  const before = head(recordDir)
  const worksIndexBefore = fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8')
  const receipts = path.join(recordDir, 'receipts', `${today()}.jsonl`)
  const receiptsBefore = fs.existsSync(receipts) ? fs.readFileSync(receipts, 'utf8') : null
  const ctx = toolCtx({ recordDir, room: 'studio' })
  for (const input of [
    { title: 'Notes on what the author believes', kind: 'writing', text: 'Plain words.' },
    { title: 'Harbor', kind: 'writing', text: 'The author argues for the tide.' },
    // A line break in the title: the file holds "\\n" (no match as written), but the index row's title
    // is read decoded, where it is a break before "the author".
    { title: 'First\nthe author', kind: 'writing', text: 'Plain words.' },
  ]) {
    const out = await runTool('make_work', input, ctx)
    assert.equal(out.ok, false)
    assert.match(out.summary, /^make_work refused: .*Reword it and try again\.$/)
    assert.equal(out.summary.includes('tide') || out.summary.includes('believes'), false, 'the refusal does not echo the text')
  }
  assert.equal(fs.existsSync(path.join(recordDir, 'works', 'new')), false)
  assert.equal(fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8'), worksIndexBefore)
  assert.equal(fs.existsSync(receipts) ? fs.readFileSync(receipts, 'utf8') : null, receiptsBefore)
  await waitForGitQueue(recordDir)
  assert.equal(head(recordDir), before)
  const v = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.deepEqual(checkSummary(v), checkSummary(baseline))
})

test('make_work on an index whose last line has no newline keeps both rows whole', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline } = setupBeing(t, 'sol27-memory-nonl-', 'nonlmemo')
  const practicePath = path.join(recordDir, 'practice.json')
  const practice = JSON.parse(fs.readFileSync(practicePath, 'utf8'))
  practice.capabilities.push('make_work')
  practice.roomCapabilities.studio.push('make_work')
  fs.writeFileSync(practicePath, `${JSON.stringify(practice, null, 2)}\n`, 'utf8')
  // A keeper's hand edit left the index without its final newline.
  const indexPath = path.join(recordDir, 'works', 'works.jsonl')
  const handRow = JSON.stringify({ id: 'hand-row', title: 'Kept by hand', kind: 'writing', telling: 'private_self', written_by: 'self', ratified: true })
  fs.writeFileSync(indexPath, fs.readFileSync(indexPath, 'utf8') + handRow, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['commit', '--quiet', '-m', 'test setup: make_work, hand row', '--', 'practice.json', 'MANIFEST.json', 'works/works.jsonl'])
  const base = head(recordDir)

  const out = await runTool('make_work', { title: 'Tide table', kind: 'writing', text: 'Low water at six.' }, toolCtx({ recordDir, room: 'studio' }))
  assert.equal(out.ok, true, out.summary)
  const rows = fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  assert.deepEqual(rows.slice(-2).map((r) => r.id), ['hand-row', out.data.workId])
  const { commitRoomMemory } = await import('../runtime/src/kernel/tools.ts')
  await commitRoomMemory(recordDir, 'studio')
  await waitForGitQueue(recordDir)
  verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
})

test('a transcript, a note and a receipt whose last line was cut short each get the next line whole', async (t) => {
  const { recordDir } = setupBeing(t, 'sol27-memory-cutline-', 'cutmemo')
  const { appendTranscriptTurn, appendReceipt } = await import('../runtime/src/kernel/tools.ts')
  const agent = loadAgentManifest(recordDir)
  const torn = '{"id":"cut-short","text":"half a li'
  const lastRow = (file) => JSON.parse(fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).at(-1))

  // A transcript whose last write was cut short (the process was killed mid-line).
  const first = appendTranscriptTurn({ recordDir, room: 'studio', scope: scopeForAgentRoom('studio', agent), role: 'user', text: 'the first words' })
  fs.appendFileSync(first.file, torn, 'utf8')
  appendTranscriptTurn({ recordDir, room: 'studio', scope: scopeForAgentRoom('studio', agent), role: 'user', text: 'the words after the cut' })
  assert.equal(lastRow(first.file).text, 'the words after the cut')

  const notes = path.join(recordDir, 'rooms', 'studio', 'notes.jsonl')
  fs.mkdirSync(path.dirname(notes), { recursive: true })
  fs.appendFileSync(notes, torn, 'utf8')
  const out = await runTool('remember', { text: 'kept after the cut' }, toolCtx({ recordDir, room: 'studio' }))
  assert.equal(out.ok, true, out.summary)
  assert.equal(lastRow(notes).text, 'kept after the cut')

  const receipts = appendReceipt(recordDir, { event: 'test_first' })
  fs.appendFileSync(receipts, torn, 'utf8')
  appendReceipt(recordDir, { event: 'test_after_cut' })
  assert.equal(lastRow(receipts).event, 'test_after_cut')
})

test('propose_page_edit refuses a proposal the record\'s own check would refuse, and writes nothing', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline } = setupBeing(t, 'sol27-memory-proposal-', 'propmemo')
  const ctx = toolCtx({ recordDir, room: 'studio' })
  const proposals = path.join(recordDir, 'self', 'page-proposals.jsonl')
  const receipts = path.join(recordDir, 'receipts', `${today()}.jsonl`)
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)
  const before = { proposals: read(proposals), receipts: read(receipts) }
  for (const input of [
    { proposal: 'Add a line on what the author believes about tides.' },
    { proposal: 'Plain first-person words.', summary: 'The author argues for change' },
    { proposal: 'Plain first-person words.', rationale: 'because the author said so' },
    { proposal: 'Plain first-person words.', summary: 'First\nthe author' },
  ]) {
    const out = await runTool('propose_page_edit', input, ctx)
    assert.equal(out.ok, false)
    assert.match(out.summary, /^propose_page_edit refused: .*Reword it and try again\.$/)
    assert.equal(/tides|change|said so/.test(out.summary), false, 'the refusal does not echo the text')
  }
  assert.deepEqual({ proposals: read(proposals), receipts: read(receipts) }, before)
  // A proposal in the agent's own words is still logged, and the record still verifies once committed.
  const ok = await runTool('propose_page_edit', { proposal: 'I would add a line about the harbor at dusk.' }, ctx)
  assert.equal(ok.ok, true, ok.summary)
  const { commitRoomMemory } = await import('../runtime/src/kernel/tools.ts')
  await commitRoomMemory(recordDir, 'studio')
  await waitForGitQueue(recordDir)
  const v = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.deepEqual(checkSummary(v), checkSummary(baseline))
})

test('a provider error after a tool wrote still commits what was written', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-throw-', 'throwmemo')
  await assert.rejects(turn(recordDir, 'studio', { remember: NOTE_WORDS, throwAfterTools: true }), /stand-in provider outage/)
  assert.equal((await waitForGitQueue(recordDir)).failed, 0)
  const { cloneDir, shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(shas.length, 1)
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))
  assert.deepEqual(dirtyPaths(recordDir), [])
})

test('leftovers an earlier life noted are committed at the next private turn, one commit per room; a hand file is not', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-leftover-', 'leftmemo')
  const leftover = (room, rel, line) => {
    const abs = path.join(recordDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    noteRoomWrite(recordDir, room, abs)
    fs.appendFileSync(abs, `${line}\n`, 'utf8')
  }
  leftover('studio', 'rooms/studio/notes.jsonl', '{"id":"note-left-1","written_by":"self","text":"studio leftover"}')
  leftover('jordan', 'rooms/jordan/notes.jsonl', '{"id":"note-left-2","written_by":"self","text":"jordan leftover"}')
  leftover('jordan', `rooms/jordan/transcripts/${today()}.jsonl`, '{"role":"user","text":"jordan leftover line"}')
  // Left by hand, never noted by the runtime: never committed, whatever room it is in.
  const byHand = {
    'rooms/studio/letter-by-hand.md': 'a person left this here\n',
    'rooms/stranger/notes.jsonl': '{"text":"public leftover"}\n',
    'works/drafts/scratch.txt': 'draft\n',
  }
  for (const [rel, text] of Object.entries(byHand)) {
    fs.mkdirSync(path.dirname(path.join(recordDir, rel)), { recursive: true })
    fs.writeFileSync(path.join(recordDir, rel), text, 'utf8')
  }
  // The process dies before its commit; a new one starts.
  simulateProcessRestartForTests()

  await turn(recordDir, 'studio')
  assert.equal((await waitForGitQueue(recordDir)).failed, 0)

  const { cloneDir, shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  const subjects = shas.map((sha) => git(recordDir, ['log', '-1', '--format=%s', sha]).trim())
  const jordanSha = shas[subjects.indexOf('memory(jordan): leftovers from an unclean stop')]
  const studioSha = shas[subjects.indexOf('memory(studio): leftovers from an unclean stop')]
  assert.ok(jordanSha && studioSha && jordanSha !== studioSha, subjects.join(' | '))
  assert.deepEqual(filesIn(recordDir, jordanSha), ['MANIFEST.json', 'rooms/jordan/notes.jsonl', `rooms/jordan/transcripts/${today()}.jsonl`])
  assert.deepEqual(filesIn(recordDir, studioSha), ['MANIFEST.json', 'rooms/studio/notes.jsonl'])
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'jordan', 'notes.jsonl'), 'utf8').includes('jordan leftover'))
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes('studio leftover'))
  for (const rel of Object.keys(byHand)) {
    assert.equal(fs.existsSync(path.join(cloneDir, rel)), false, `${rel} must not be committed`)
  }
  // What is left uncommitted is exactly what was left by hand.
  for (const line of dirtyPaths(recordDir)) assert.ok(Object.keys(byHand).includes(line.slice(3)), line)
  assert.ok(dirtyPaths(recordDir).includes('?? rooms/studio/letter-by-hand.md'))
  // Every journal entry is committed: no journal file is left.
  assert.deepEqual(fs.readdirSync(path.join(recordDir, '.cache', 'pending-memory-writes')), [])
})

/** Plant a journal file as a dead (or unreadable) owner left it, with entries for files already written. */
function plantJournal(recordDir, name, ownerLine, entries) {
  const dir = path.join(recordDir, MEMORY_JOURNAL_DIR)
  fs.mkdirSync(dir, { recursive: true })
  for (const { rel, line } of entries) {
    fs.mkdirSync(path.dirname(path.join(recordDir, rel)), { recursive: true })
    fs.appendFileSync(path.join(recordDir, rel), `${line}\n`, 'utf8')
  }
  const file = path.join(dir, name)
  fs.writeFileSync(file, ownerLine + entries.map(({ room, rel }) => `${JSON.stringify({ room, rel })}\n`).join(''), 'utf8')
  return file
}

test('a journal whose owner line cannot be read is left alone for a minute, then swept', async (t) => {
  const { recordDir, base } = setupBeing(t, 'sol27-memory-journal-torn-', 'jtornmemo')
  const file = plantJournal(recordDir, '424242-torn.jsonl', '{"owner":{"pid":42\n', [
    { room: 'studio', rel: 'rooms/studio/notes.jsonl', line: '{"id":"note-torn","written_by":"self","text":"left by a torn journal"}' },
  ])
  simulateProcessRestartForTests()
  await commitLeftoverRoomMemory(recordDir)
  await waitForGitQueue(recordDir)
  assert.equal(head(recordDir), base, 'a fresh journal with an unreadable owner is not taken')
  assert.ok(fs.existsSync(file))

  const twoMinutesAgo = new Date(Date.now() - 120_000)
  fs.utimesSync(file, twoMinutesAgo, twoMinutesAgo)
  simulateProcessRestartForTests()
  await commitLeftoverRoomMemory(recordDir)
  await waitForGitQueue(recordDir)
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(studio): leftovers from an unclean stop')
  assert.equal(fs.existsSync(file), false)
  assert.deepEqual(dirtyPaths(recordDir), [])
})

test('a sweep that cannot write its own journal keeps the dead process\'s journal for the next start', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-journal-fail-', 'jfailmemo')
  const deadOwner = `${JSON.stringify({ owner: { pid: 999_999_999, host: os.hostname(), token: 'dead' } })}\n`
  const file = plantJournal(recordDir, '999999999-dead.jsonl', deadOwner, [
    { room: 'studio', rel: 'rooms/studio/notes.jsonl', line: '{"id":"note-dead","written_by":"self","text":"left by a dead process"}' },
  ])
  simulateProcessRestartForTests()
  memoryJournalTestHooks.beforeWrite = () => {
    throw new Error('stand-in for an unwritable journal folder')
  }
  t.after(() => delete memoryJournalTestHooks.beforeWrite)
  const quiet = process.stderr.write.bind(process.stderr)
  const warned = []
  process.stderr.write = (chunk) => (warned.push(String(chunk)), true)
  t.after(() => (process.stderr.write = quiet))
  await commitLeftoverRoomMemory(recordDir)
  // The process "exits" before its commit settles: the dead journal must still be there.
  assert.ok(fs.existsSync(file), 'the original journal is kept when an entry could not be persisted')
  await waitForGitQueue(recordDir)
  process.stderr.write = quiet
  delete memoryJournalTestHooks.beforeWrite
  assert.ok(warned.some((l) => l.includes('pending-write journal not updated')), warned.join(''))

  // Even if that commit landed, the next start finds the journal and leaves the record clean.
  simulateProcessRestartForTests()
  await commitLeftoverRoomMemory(recordDir)
  await waitForGitQueue(recordDir)
  assert.equal(fs.existsSync(file), false)
  verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.deepEqual(dirtyPaths(recordDir), [])
})

/** A child that runs one private turn making a work (stand-in model), then dies before any commit. */
const DYING_CHILD = `
  const { runTurn } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/turn.ts'))})
  const { runTool } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/tools.ts'))})
  const { loadAgentManifest, scopeForAgentRoom } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/protocol.ts'))})
  const recordDir = process.argv[1]
  let workId = null
  const speakImpl = async (p) => {
    const agent = loadAgentManifest(recordDir)
    const ctx = { room: p.room, scope: scopeForAgentRoom(p.room, agent), modelId: 'stand-in', trial: false, recordDir }
    const out = await runTool('make_work', { title: 'Field study at the pier', kind: 'writing', text: 'Gulls, rope, a long low tone.' }, ctx)
    workId = out.data?.workId ?? null
    return { reply: 'I kept it as a work.', modelId: 'stand-in', provider: 'openai-compat', room: p.room, trial: false,
      composed: null, tools: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 } }
  }
  await runTurn({ room: 'studio', history: [{ role: 'user', text: 'make something' }], recordDir, deferMemoryCommit: true }, speakImpl)
  process.stdout.write(JSON.stringify({ workId }))
  process.exit(0) // dies with the turn's writes uncommitted
`

test('a turn that made a work, then the process died: the next brain start commits all of it; a hand file stays out', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline } = setupBeing(t, 'sol27-memory-died-', 'diedmemo')
  const practicePath = path.join(recordDir, 'practice.json')
  const practice = JSON.parse(fs.readFileSync(practicePath, 'utf8'))
  practice.capabilities.push('make_work')
  practice.roomCapabilities.studio.push('make_work')
  fs.writeFileSync(practicePath, `${JSON.stringify(practice, null, 2)}\n`, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['commit', '--quiet', '-m', 'test setup: enable make_work', '--', 'practice.json', 'MANIFEST.json'])
  const base = head(recordDir)

  const { out } = await runChild(DYING_CHILD, [recordDir])
  assert.ok(out.workId)
  assert.equal(head(recordDir), base, 'nothing was committed before the process died')
  const handFile = path.join(recordDir, 'rooms', 'studio', 'left-by-hand.md')
  fs.writeFileSync(handFile, 'a person put this here before the start\n', 'utf8')

  // The next start: a real brain process. Its start-up commits the journal's paths; then it stops.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-died-cwd-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const brain = spawn(process.execPath, [path.join(REPO_ROOT, 'runtime/src/brain-service.ts')], {
    cwd,
    env: offlineEnv({ PATH: process.env.PATH || '/usr/bin:/bin', HOME: cwd, SOL27_RECORD_DIR: recordDir, SOL27_BRAIN_HOST: '127.0.0.1', SOL27_BRAIN_PORT: '0' }, {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (brain.exitCode === null && brain.signalCode === null) brain.kill('SIGKILL')
  })
  let stdout = ''
  let stderr = ''
  brain.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
  brain.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
  const exited = new Promise((resolve) => brain.once('exit', (code) => resolve(code)))
  const startedAt = Date.now()
  while (!/listening on/.test(stdout)) {
    if (Date.now() - startedAt > 10_000 || brain.exitCode !== null) throw new Error(`brain did not start: ${stderr}`)
    await new Promise((r) => setTimeout(r, 25))
  }
  brain.kill('SIGTERM')
  assert.equal(await exited, 0, stderr)

  const { cloneDir, shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.equal(shas.length, 1)
  assert.equal(git(recordDir, ['log', '-1', '--format=%s']).trim(), 'memory(studio): leftovers from an unclean stop')
  const files = filesIn(recordDir, shas[0])
  for (const f of [`works/new/${out.workId}.json`, 'works/works.jsonl', `receipts/${today()}.jsonl`, `rooms/studio/transcripts/${today()}.jsonl`, 'MANIFEST.json']) {
    assert.ok(files.includes(f), `${f} in ${files.join(', ')}`)
  }
  assert.ok(fs.existsSync(path.join(cloneDir, 'works', 'new', `${out.workId}.json`)))
  assert.equal(fs.existsSync(path.join(cloneDir, 'rooms', 'studio', 'left-by-hand.md')), false)
  assert.deepEqual(dirtyPaths(recordDir), ['?? rooms/studio/left-by-hand.md'])
})

test('a public-room turn creates no commit and writes nothing to the record', async (t) => {
  const { recordDir } = setupBeing(t, 'sol27-memory-public-', 'pubmemo')
  const commitsBefore = commitCount(recordDir)
  const dirtyBefore = dirtyPaths(recordDir)
  const completedBefore = gitQueueStats(recordDir).completed
  const calls = []
  const res = await turn(recordDir, 'stranger', { remember: NOTE_WORDS, calls })
  assert.equal(res.persisted, false)
  assert.equal(calls[0].tools[0].ok, false, 'remember is refused in public rooms')
  assert.equal((await waitForGitQueue(recordDir)).completed, completedBefore)
  assert.equal(commitCount(recordDir), commitsBefore)
  assert.deepEqual(dirtyPaths(recordDir), dirtyBefore)
  assert.equal(fs.existsSync(path.join(recordDir, 'rooms', 'stranger')), false)
})

test('a record directory that is not a Git repository still completes the turn', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-nogit-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { recordDir } = birth(tmp, 'nogitmemo', { noGit: true })
  assert.equal(fs.existsSync(path.join(recordDir, '.git')), false)
  const manifestBefore = fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')
  const res = await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  assert.equal(res.persisted, true)
  assert.equal((await waitForGitQueue(recordDir)).failed, 0)
  assert.ok(fs.readFileSync(path.join(recordDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))
  assert.equal(fs.existsSync(path.join(recordDir, '.git')), false)
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), manifestBefore, 'manifest left as today')
  closeSharedDb(recordDir)
})

// ── Two processes committing to one record ──────────────────────────────────────────────────────

/** Run `code` (an ES module body) in a child process with `args`; resolves with its parsed stdout. */
function runChild(code, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: offlineEnv(),
    })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve({ out: JSON.parse(stdout), stderr }) : reject(new Error(`child exit ${code}: ${stderr}`))))
  })
}

/** A child that runs one private turn (stand-in model) and commits it, pausing inside the commit. */
const COMMITTING_CHILD = `
  const { execFileSync } = await import('node:child_process')
  const { runTurn } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/turn.ts'))})
  const { memoryCommitTestHooks } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/tools.ts'))})
  const { drainGitQueues, gitQueueStats } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/git-queue.ts'))})
  const { closeSharedDb } = await import(${JSON.stringify(moduleUrl('runtime/src/kernel/index.ts'))})
  const [recordDir, room, goAt] = process.argv.slice(1)
  const seen = []
  memoryCommitTestHooks.afterSnapshot = async () => {
    seen.push(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: recordDir, encoding: 'utf8' }).trim())
    await new Promise((r) => setTimeout(r, 400))
  }
  const speakImpl = async (p) => ({ reply: 'a stand-in answer in ' + room, modelId: 'stand-in', provider: 'openai-compat',
    room: p.room, trial: false, composed: null, tools: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 } })
  while (Date.now() < Number(goAt)) await new Promise((r) => setTimeout(r, 1))
  await runTurn({ room, history: [{ role: 'user', text: 'hello from ' + room }], recordDir }, speakImpl)
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: recordDir, encoding: 'utf8' }).trim()
  process.stdout.write(JSON.stringify({ seen, failed: gitQueueStats(recordDir).failed, head }))
`

test('two processes committing to one record at once: both turns land, one after the other; tree and clone verify', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-two-procs-', 'twoprocs')
  const goAt = String(Date.now() + 1500)
  const [a, b] = await Promise.all([
    runChild(COMMITTING_CHILD, [recordDir, 'studio', goAt]),
    runChild(COMMITTING_CHILD, [recordDir, 'jordan', goAt]),
  ])
  assert.equal(a.out.failed, 0, a.stderr)
  assert.equal(b.out.failed, 0, b.stderr)

  const { shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  const subjects = shas.map((sha) => git(recordDir, ['log', '-1', '--format=%s', sha]).trim())
  assert.deepEqual([...subjects].sort(), ['memory(jordan): private-room turn', 'memory(studio): private-room turn'])
  // Serialized by the lock: the second snapshot was taken on the first commit, with no lost swap.
  const [first, second] = a.out.seen[0] === base ? [a, b] : [b, a]
  assert.deepEqual(first.out.seen, [base])
  assert.deepEqual(second.out.seen, [shas[0]])
  // The working record verifies too: its manifest is the committed one and nothing is left over.
  assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), git(recordDir, ['show', 'HEAD:MANIFEST.json']))
  assert.deepEqual(dirtyPaths(recordDir), [])
  const working = verifySpiritRecord({ recordDir, sealedDir, keysDir })
  assert.deepEqual(checkSummary(working), checkSummary(baseline))
  assert.equal(fs.existsSync(path.join(recordDir, '.cache', 'memory-commit.lock')), false)
})

test('a commit made by hand during a memory commit: the snapshot is rebuilt on the new HEAD and lands', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-swap-retry-', 'swapretry')
  let fired = 0
  memoryCommitTestHooks.beforeUpdateRef = () => {
    if (fired++ === 0) git(recordDir, ['commit', '--quiet', '--allow-empty', '-m', 'keeper: a commit by hand'])
  }
  t.after(() => delete memoryCommitTestHooks.beforeUpdateRef)
  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  assert.equal((await waitForGitQueue(recordDir)).failed, 0)
  delete memoryCommitTestHooks.beforeUpdateRef
  assert.equal(fired, 2, 'one lost swap, one rebuilt snapshot')
  const { shas } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.deepEqual(
    shas.map((sha) => git(recordDir, ['log', '-1', '--format=%s', sha]).trim()),
    ['keeper: a commit by hand', 'memory(studio): private-room turn']
  )
  assert.deepEqual(dirtyPaths(recordDir), [])
})

test('a commit that cannot get the lock fails plainly; the paths stay pending', async (t) => {
  const { recordDir, sealedDir, keysDir, baseline, base } = setupBeing(t, 'sol27-memory-lock-busy-', 'lockbusy')
  // A live process on this machine holds the commit lock.
  const lockPath = path.join(recordDir, '.cache', 'memory-commit.lock')
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  await new Promise((r) => sleeper.once('spawn', r))
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, JSON.stringify({ pid: sleeper.pid, host: os.hostname(), startedAt: '', processStartedAt: '', token: 'other' }))
  memoryCommitTestHooks.lockWaitMs = 200
  t.after(() => delete memoryCommitTestHooks.lockWaitMs)
  const originalWrite = process.stderr.write.bind(process.stderr)
  const stderrLines = []
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk))
    return originalWrite(chunk, ...rest)
  }
  t.after(() => (process.stderr.write = originalWrite))
  await turn(recordDir, 'studio', { remember: NOTE_WORDS })
  await waitForGitQueue(recordDir)
  process.stderr.write = originalWrite
  assert.equal(head(recordDir), base)
  assert.equal(stderrLines.filter((l) => l.includes('memory commit failed for room "studio"') && l.includes('memory commit lock')).length, 1)

  // Once the holder lets go, the next commit carries what was pending.
  fs.rmSync(lockPath)
  await turn(recordDir, 'studio')
  await waitForGitQueue(recordDir)
  const { cloneDir } = verifyEveryCommitSince(t, recordDir, base, { sealedDir, keysDir }, baseline)
  assert.ok(fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))
})
