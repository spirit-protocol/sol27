import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { gitQueueStats } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { runRestoreDrill } from '../runtime/src/kernel/passport.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { runTool } from '../runtime/src/kernel/tools.ts'
import { runTurn } from '../runtime/src/kernel/turn.ts'

const USER_WORDS = 'Listen closely: marigold lanterns drift across quiet harbor water.'
const REPLY_WORDS = 'Understood, the marigold lanterns stay with me tonight.'
const NOTE_WORDS = 'Lanterns across the harbor at dusk, remembered once.'

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function commitCount(dir) {
  return Number(git(dir, ['rev-list', '--count', 'HEAD']).trim())
}

/** Porcelain status lines, minus the disposable `.cache/` index (never part of the record). */
function dirtyPaths(dir) {
  return git(dir, ['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean)
    .filter((line) => !line.slice(3).startsWith('.cache/'))
}

async function waitForGitQueue(dir) {
  for (let i = 0; i < 500; i++) {
    const s = gitQueueStats(dir)
    if (s.pending === 0 && !s.running) return s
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

/** Stand-in model: optionally calls a tool the way a model would, then replies. No network. */
function standInSpeak({ remember = null, calls = [] } = {}) {
  return async (params) => {
    const tools = []
    if (remember) {
      const agent = loadAgentManifest(params.recordDir)
      const out = await runTool(
        'remember',
        { text: remember },
        {
          room: params.room,
          scope: scopeForAgentRoom(params.room, agent),
          modelId: 'stand-in',
          trial: Boolean(params.trial),
          recordDir: params.recordDir,
        }
      )
      tools.push({ name: 'remember', input: { text: remember }, ok: out.ok, summary: out.summary })
    }
    calls.push({ room: params.room, tools })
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

function checkSummary(result) {
  return result.checks.map((c) => `${c.name}:${c.ok}`)
}

test('a private-room turn commits what it wrote; a fresh clone holds it and still verifies', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-commit-'))
  try {
    const { recordDir, sealedDir, keysDir } = birth(tmp, 'memo')
    const before = verifySpiritRecord({ recordDir, sealedDir, keysDir })
    assert.equal(before.ok, true, JSON.stringify(before.checks))
    const commitsBefore = commitCount(recordDir)
    const headBefore = git(recordDir, ['rev-parse', 'HEAD']).trim()

    // An uncommitted file in another private room, made by hand.
    const otherRoomFile = path.join(recordDir, 'rooms', 'jordan', 'loose-notes.md')
    fs.mkdirSync(path.dirname(otherRoomFile), { recursive: true })
    fs.writeFileSync(otherRoomFile, 'left here by hand, not committed\n', 'utf8')

    const calls = []
    const res = await runTurn(
      { room: 'studio', history: [{ role: 'user', text: USER_WORDS }], recordDir },
      standInSpeak({ remember: NOTE_WORDS, calls })
    )
    assert.equal(res.persisted, true)
    assert.equal(calls[0].tools[0].ok, true, calls[0].tools[0].summary)

    const stats = await waitForGitQueue(recordDir)
    assert.equal(stats.failed, 0)

    // Exactly one new commit for the turn.
    assert.equal(commitCount(recordDir), commitsBefore + 1)
    assert.equal(git(recordDir, ['rev-parse', 'HEAD~1']).trim(), headBefore)

    // Nothing left uncommitted for studio's memory; the other room's hand-made file is untouched.
    const dirty = dirtyPaths(recordDir)
    assert.deepEqual(dirty, ['?? rooms/jordan/loose-notes.md'])

    const committed = git(recordDir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()
    assert.ok(committed.includes('rooms/studio/notes.jsonl'), committed.join(', '))
    assert.ok(committed.some((f) => /^rooms\/studio\/transcripts\/\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)), committed.join(', '))
    assert.ok(committed.includes('MANIFEST.json'), committed.join(', '))
    assert.equal(committed.some((f) => f.startsWith('rooms/jordan/')), false, 'another room must not be committed')
    for (const f of committed) {
      assert.ok(
        f === 'MANIFEST.json' || f.startsWith('rooms/studio/') || /^receipts\/\d{4}-\d{2}-\d{2}\.jsonl$/.test(f),
        `unexpected path in turn commit: ${f}`
      )
    }

    // The commit message carries none of the words spoken or remembered.
    const message = git(recordDir, ['log', '-1', '--format=%B']).toLowerCase()
    const spokenWords = `${USER_WORDS} ${REPLY_WORDS} ${NOTE_WORDS}`
      .toLowerCase()
      .match(/[a-z]{4,}/g)
    for (const word of spokenWords) {
      assert.equal(message.includes(word), false, `commit message contains spoken word "${word}": ${message}`)
    }

    // A fresh clone has the conversation lines and the note, and verifies at the same level.
    const cloneDir = path.join(tmp, 'clone')
    execFileSync('git', ['clone', '--quiet', recordDir, cloneDir], { stdio: 'pipe' })
    const transcriptDir = path.join(cloneDir, 'rooms', 'studio', 'transcripts')
    const transcriptText = fs
      .readdirSync(transcriptDir)
      .map((f) => fs.readFileSync(path.join(transcriptDir, f), 'utf8'))
      .join('')
    assert.ok(transcriptText.includes(USER_WORDS), 'clone holds the user line')
    assert.ok(transcriptText.includes(REPLY_WORDS), 'clone holds the reply line')
    const notesText = fs.readFileSync(path.join(cloneDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8')
    assert.ok(notesText.includes(NOTE_WORDS), 'clone holds the remembered note')
    assert.equal(fs.existsSync(path.join(cloneDir, 'rooms', 'jordan', 'loose-notes.md')), false)

    const after = verifySpiritRecord({ recordDir: cloneDir, sealedDir, keysDir })
    assert.deepEqual(checkSummary(after), checkSummary(before), JSON.stringify(after.checks))
    assert.equal(after.ok, true)

    const drill = runRestoreDrill({ recordDir, sealedDir, keysDir })
    assert.equal(drill.ok, true, JSON.stringify(drill.verifyResult.checks))
    closeSharedDb(cloneDir)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a public-room turn creates no commit and writes nothing to the record', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-public-'))
  try {
    const { recordDir } = birth(tmp, 'pubmemo')
    const commitsBefore = commitCount(recordDir)
    const dirtyBefore = dirtyPaths(recordDir)
    const completedBefore = gitQueueStats(recordDir).completed

    const calls = []
    const res = await runTurn(
      { room: 'stranger', history: [{ role: 'user', text: USER_WORDS }], recordDir },
      standInSpeak({ remember: NOTE_WORDS, calls })
    )
    assert.equal(res.persisted, false)
    assert.equal(calls[0].tools[0].ok, false, 'remember is refused in public rooms')

    const stats = await waitForGitQueue(recordDir)
    assert.equal(stats.completed, completedBefore)
    assert.equal(commitCount(recordDir), commitsBefore)
    assert.deepEqual(dirtyPaths(recordDir), dirtyBefore)
    assert.equal(fs.existsSync(path.join(recordDir, 'rooms', 'stranger')), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a record directory that is not a Git repository still completes the turn', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-nogit-'))
  try {
    const { recordDir } = birth(tmp, 'nogitmemo', { noGit: true })
    assert.equal(fs.existsSync(path.join(recordDir, '.git')), false)
    const manifestBefore = fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')

    const res = await runTurn(
      { room: 'studio', history: [{ role: 'user', text: USER_WORDS }], recordDir },
      standInSpeak({ remember: NOTE_WORDS })
    )
    assert.equal(res.persisted, true)
    const stats = await waitForGitQueue(recordDir)
    assert.equal(stats.failed, 0)
    assert.ok(fs.readFileSync(path.join(recordDir, 'rooms', 'studio', 'notes.jsonl'), 'utf8').includes(NOTE_WORDS))
    assert.equal(fs.existsSync(path.join(recordDir, '.git')), false)
    assert.equal(fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8'), manifestBefore, 'manifest left as today')
    closeSharedDb(recordDir)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a failed memory commit does not fail the turn and is visible to an operator', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-memory-fail-'))
  const originalWrite = process.stderr.write.bind(process.stderr)
  const stderrLines = []
  try {
    const { recordDir } = birth(tmp, 'failmemo')
    const failedBefore = gitQueueStats(recordDir).failed
    const commitsBefore = commitCount(recordDir)
    // Hold the index lock so every commit attempt fails after the bounded retries.
    fs.writeFileSync(path.join(recordDir, '.git', 'index.lock'), '', 'utf8')

    process.stderr.write = (chunk, ...rest) => {
      stderrLines.push(String(chunk))
      return originalWrite(chunk, ...rest)
    }
    const res = await runTurn(
      { room: 'studio', history: [{ role: 'user', text: USER_WORDS }], recordDir },
      standInSpeak()
    )
    assert.equal(res.persisted, true)
    assert.equal(res.reply, REPLY_WORDS)

    const stats = await waitForGitQueue(recordDir)
    await new Promise((resolve) => setImmediate(resolve))
    process.stderr.write = originalWrite
    assert.equal(stats.failed, failedBefore + 1)
    assert.equal(commitCount(recordDir), commitsBefore)
    const line = stderrLines.find((l) => l.includes('memory commit failed'))
    assert.ok(line, 'one stderr line reports the failed commit')
    assert.equal(line.includes('marigold'), false)
  } finally {
    process.stderr.write = originalWrite
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
