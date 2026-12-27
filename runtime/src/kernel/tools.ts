/**
 * Universal Record Tools (`runtime/src/kernel/tools.ts`).
 *
 * Pure Node + Git + SQLite FTS5 tool executors for any cultural or autonomous being:
 *   - `recall`           (scoped FTS5 search over the agent's record)
 *   - `remember`         (append dated note/claim/fact inside active ScopeToken)
 *   - `make_work`        (commit text/audio/dataset/specification/note/etc. work to works/new/ + works.jsonl)
 *   - `propose_page_edit`(append staged page edit proposal for steward review)
 *   - `appendTranscriptTurn`, `appendReceipt`, `gitCommitRecord`, `getGitHead`, `getGitCommitDiff`
 *   - `commitRoomMemory`  (one end-of-turn commit of what a private room's turn wrote)
 *   - `commitLeftoverRoomMemory` (once per record per process: commit what dead processes noted and never committed)
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { mayBeShown, RECORD_DIR, todayIso, utcNow, type RoomId, type ScopeToken } from './config.ts'
import { acquireFileLock, acquireFileLockSync, pidAlive, type HeldLock } from './file-lock.ts'
import { enqueueGitOp } from './git-queue.ts'
import { writeFileAtomic } from './house.ts'
import { draftItem, indexItemIncremental, noteItem, reindex, scopedRecall, type Shelf, spokenItem, workItem } from './index.ts'
import type { Picture } from './makers/index.ts'
import { asMaterial, oneLine } from './material.ts'
import { modelNameFor } from './models.ts'
import { loadAgentManifest, ORIGIN_LETTER, roomHasCapability, standsAsOwner, waitsForItsWriters, type PracticeCapability } from './protocol.ts'
import {
  defaultGitAuthorForAgent,
  getGitCommitDiff as getGitCommitDiffIo,
  getGitHead as getGitHeadIo,
  gitCommitRecord as gitCommitRecordIo,
} from './record-io.ts'
import { normalizeWorkModality } from './relations.ts'
import { countRecordFacts, isCountedPath, isManifestTrackedPath, jsonTripsParaphraseCheck, sha256Hex, tripsParaphraseCheck, worksRowTripsParaphraseCheck } from './spirit-record.ts'
import { isStopped } from './stop.ts'
import { logStamp } from './stamp.ts'
import { TOOL_DEFINITIONS } from './tool-schemas.ts'
import { afterWorkMade } from './work-ratification.ts'

export { TOOL_DEFINITIONS }
export const getGitHead = getGitHeadIo
export const getGitCommitDiff = getGitCommitDiffIo
export const gitCommitRecord = gitCommitRecordIo

export interface ToolContext {
  room: RoomId
  scope: ScopeToken
  modelId: string
  trial: boolean
  recordDir: string
  /**
   * This turn has heard words from outside the house: true from the start in a public room, and from
   * the moment a tool brings some back, or `recall` finds what was written in such a turn.
   * `runTool` acts on it, for every tool that sends.
   */
  heardOutside: boolean
  /** Ends with the turn. */
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  /** How many pictures were made in this turn, how many times it searched, and how many pages it opened. */
  drawn?: number
  searched?: number
  opened?: number
  /** What the person said in this talk. */
  said?: readonly string[]
  /** The web addresses it may open (`web.ts`). */
  addresses?: Set<string>
}

export interface ToolOutcome {
  ok: boolean
  summary: string
  data?: Record<string, unknown>
  /** Pictures the tool brought back, shown to a model that sees. */
  images?: Picture[]
  /** What the tool brought back is somebody else's words. */
  outside?: boolean
}

export interface HouseTool {
  run(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome | Promise<ToolOutcome>
  /** It sends something out of the house, or writes what later turns will follow, so it is refused once the turn has heard outside words... */
  sends?: boolean
  /** ...unless its definition says it may be used even then. */
  sendsAfterOutsideWords?: boolean
  /** Only on a tool that is not built in (`addTool` in `addons.ts`): what the model is told of it, and the rooms that have it. */
  added?: { description: string; input_schema: Record<string, unknown>; rooms: readonly string[]; more?(room: string): string }
}

export function appendReceipt(
  recordDir: string,
  entry: Record<string, unknown>,
  /** When given, the receipt file is noted for this room's commit before the line is written. */
  room?: string
): string {
  const dir = path.join(recordDir, 'receipts')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${todayIso()}.jsonl`)
  if (room !== undefined) noteRoomWrite(recordDir, room, file)
  const stamped = { ...logStamp('tool'), ...entry }
  appendJsonlLine(file, JSON.stringify(stamped))
  return file
}

// ── Works made inside one watched call ──────────────────────────────────────────────────────────
// The watcher travels with the async context of `fn`, so a turn running at the same time in another
// request (another context) never reports its works to this watcher.
const workWatch = new AsyncLocalStorage<(workId: string) => void>()

/**
 * Run `fn`, calling `onWork(workId)` each time `make_work` inside it (and only inside it) has written
 * a work to disk. Used by the practice rhythm to tie a work to the attempt that made it.
 */
export function watchMadeWorks<T>(onWork: (workId: string) => void, fn: () => Promise<T>): Promise<T> {
  return workWatch.run(onWork, fn)
}

// ── Per-room record writes awaiting the end-of-turn commit ──────────────────────────────────────
// Keyed by resolved record dir + room, so a commit for one room never picks up another room's files.
const pendingRoomWrites = new Map<string, Set<string>>()

function roomWritesKey(recordDir: string, room: string): string {
  return `${path.resolve(recordDir)}\u0000${room}`
}

// ── The write-ahead journal of those writes ─────────────────────────────────────────────────────
// What this process has written to a record and not yet committed is also kept on disk, so a commit
// that fails or a process that exits loses nothing: the next start commits exactly those paths
// (`commitLeftoverRoomMemory`). One file per process under `.cache/` (outside the manifest), so a
// process only ever rewrites its own file and never clears another process's not-yet-committed
// entries, and appends need no lock. Line 1 names the owner; each further line is `{room, rel}`.
export const MEMORY_JOURNAL_DIR = '.cache/pending-memory-writes'

let journalToken = crypto.randomUUID()
/** Per record: the `room\0rel` entries this process's journal file holds now. */
const journaled = new Map<string, Set<string>>()
/** Per record: paths taken by commits that are queued or running, by commit id. */
const inCommit = new Map<string, Map<number, { room: string; paths: string[] }>>()
let nextCommitId = 1
const gitRecords = new Map<string, boolean>()

function isGitRecord(recordDir: string): boolean {
  const key = path.resolve(recordDir)
  let yes = gitRecords.get(key)
  if (yes === undefined) {
    yes = fs.existsSync(path.join(recordDir, '.git'))
    gitRecords.set(key, yes)
  }
  return yes
}

function journalPath(recordDir: string): string {
  return path.join(recordDir, MEMORY_JOURNAL_DIR, `${process.pid}-${journalToken}.jsonl`)
}

function journalOwnerLine(): string {
  return `${JSON.stringify({ owner: { pid: process.pid, host: os.hostname(), token: journalToken } })}\n`
}

function journalWarn(err: unknown): void {
  const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
  process.stderr.write(`[record] pending-write journal not updated: ${detail}\n`)
}

/** TEST-ONLY: runs before each write to this process's journal; throwing stands in for a failed write. */
export const memoryJournalTestHooks: { beforeWrite?: (file: string) => void } = {}

/** A journal file whose owner line cannot be read is left alone until it is older than this. */
const JOURNAL_UNREADABLE_OWNER_GRACE_MS = 60_000

/**
 * Add `{room, rel}` to this process's journal. The file is created whole (owner line and first entry
 * written to a temporary file, then linked into place), so a sweeper never sees a journal without its
 * owner. Returns whether the entry is on disk.
 */
function journalAppend(recordDir: string, room: string, rel: string): boolean {
  if (!isGitRecord(recordDir)) return true // nothing will ever commit it
  const key = path.resolve(recordDir)
  let held = journaled.get(key)
  if (!held) {
    held = new Set()
    journaled.set(key, held)
  }
  const entry = `${room}\u0000${rel}`
  if (held.has(entry)) return true
  try {
    const file = journalPath(recordDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const line = `${JSON.stringify({ room, rel })}\n`
    memoryJournalTestHooks.beforeWrite?.(file)
    if (fs.existsSync(file)) {
      fs.appendFileSync(file, line, { encoding: 'utf8', flush: true })
    } else {
      const tmp = `${file}.new-${crypto.randomUUID().slice(0, 8)}`
      try {
        fs.writeFileSync(tmp, journalOwnerLine() + line, { encoding: 'utf8', flag: 'wx', flush: true })
        fs.linkSync(tmp, file)
        flushFolder(path.dirname(file))
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    }
    held.add(entry)
    return true
  } catch (err) {
    journalWarn(err)
    return false
  }
}

/** Put a folder's own list of names on disk, so a new file in it outlives a power cut. */
export function flushFolder(dir: string): void {
  const fd = fs.openSync(dir, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** Rewrite this process's journal file for `recordDir` to what is still pending or being committed. */
function journalRewrite(recordDir: string): void {
  if (!isGitRecord(recordDir)) return
  const key = path.resolve(recordDir)
  const want = new Set<string>()
  for (const [k, set] of pendingRoomWrites) {
    const [dir, room] = k.split('\u0000')
    if (dir === key) for (const rel of set) want.add(`${room}\u0000${rel}`)
  }
  for (const c of inCommit.get(key)?.values() ?? []) for (const rel of c.paths) want.add(`${c.room}\u0000${rel}`)
  const file = journalPath(recordDir)
  try {
    if (want.size === 0) {
      fs.rmSync(file, { force: true })
    } else {
      const tmp = `${file}.tmp`
      const lines = [...want].sort().map((e) => {
        const [room, rel] = e.split('\u0000')
        return `${JSON.stringify({ room, rel })}\n`
      })
      fs.writeFileSync(tmp, journalOwnerLine() + lines.join(''), 'utf8')
      fs.renameSync(tmp, file)
    }
    journaled.set(key, want)
  } catch (err) {
    journalWarn(err)
  }
}

/** Note a pending write in memory and in the journal; returns whether the journal holds it. */
function addPendingRoomWrite(recordDir: string, room: string, rel: string): boolean {
  if (!isManifestTrackedPath(rel)) return true // never committed, so nothing to keep
  const key = roomWritesKey(recordDir, room)
  let set = pendingRoomWrites.get(key)
  if (!set) {
    set = new Set()
    pendingRoomWrites.set(key, set)
  }
  set.add(rel)
  return journalAppend(recordDir, room, rel)
}

/**
 * Mark `absFile` (inside `recordDir`) as written for `room`, so the room's next `commitRoomMemory`
 * carries it. Paths the format excludes from MANIFEST.json are ignored. Call it before writing the
 * file where possible: the path is then in the on-disk journal even if the process dies mid-write
 * (a commit skips a path that does not exist). Returns whether the journal holds it.
 */
export function noteRoomWrite(recordDir: string, room: string, absFile: string): boolean {
  const rel = path.relative(path.resolve(recordDir), path.resolve(absFile)).split(path.sep).join('/')
  return addPendingRoomWrite(recordDir, room, rel)
}

/**
 * TEST-ONLY: forget everything this process holds in memory about pending writes (as if it had died
 * and a new process started on the same machine). Files on disk, journal files included, are left.
 */
export function simulateProcessRestartForTests(): void {
  pendingRoomWrites.clear()
  journaled.clear()
  inCommit.clear()
  gitRecords.clear()
  leftoverSweptRecords.clear()
  journalToken = crypto.randomUUID()
}

const execFileAsync = promisify(execFile)

async function gitOut(
  recordDir: string,
  args: string[],
  env?: Record<string, string>,
  input?: Buffer,
  maxBuffer = 16 * 1024 * 1024
): Promise<string> {
  const pending = execFileAsync('git', args, {
    cwd: recordDir,
    encoding: 'utf8',
    maxBuffer,
    env: env ? { ...process.env, ...env } : process.env,
  })
  pending.child.stdin?.end(input ?? undefined)
  const { stdout } = await pending
  return stdout.trim()
}

function authorEnv(recordDir: string): Record<string, string> {
  const m = defaultGitAuthorForAgent(recordDir).match(/^(.*?)\s*<([^>]*)>\s*$/)
  if (!m) return {}
  const name = m[1] || 'agent'
  // Committer too: a restored clone has no repository-local identity, and a commit must not depend on the machine's.
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: m[2], GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: m[2] }
}

/**
 * TEST-ONLY injection points for the memory commit. Unset in production. `afterSnapshot` runs after
 * the files' bytes are read and stored as blobs; `beforeUpdateRef` runs just before HEAD moves.
 */
export const memoryCommitTestHooks: {
  afterSnapshot?: (recordDir: string) => void | Promise<void>
  beforeUpdateRef?: (recordDir: string) => void | Promise<void>
  /** Runs just after HEAD moved, before the working tree is set; throwing here stands in for a crash. */
  afterUpdateRef?: (recordDir: string) => void | Promise<void>
  /** Output limit for reading HEAD's MANIFEST.json (to force a read failure). */
  manifestMaxBuffer?: number
  /** How long to wait for the cross-process commit lock. */
  lockWaitMs?: number
} = {}

/** Output limit for reading a committed MANIFEST.json: room for a very large record. */
const MANIFEST_READ_MAX_BUFFER = 512 * 1024 * 1024

/** Read these files as commit `head` holds them into `into`, with one git process. */
async function readCommittedFiles(recordDir: string, head: string, rels: string[], into: Map<string, Buffer>): Promise<void> {
  if (rels.length === 0) return
  const pending = execFileAsync('git', ['cat-file', '--batch'], {
    cwd: recordDir,
    encoding: 'buffer',
    maxBuffer: MANIFEST_READ_MAX_BUFFER,
  })
  pending.child.stdin?.end(rels.map((rel) => `${head}:${rel}\n`).join(''))
  const { stdout } = await pending
  let at = 0
  for (const rel of rels) {
    const eol = stdout.indexOf(0x0a, at)
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(stdout.toString('utf8', at, eol))?.[1]
    if (size !== undefined) into.set(rel, stdout.subarray(eol + 1, eol + 1 + Number(size)))
    at = size === undefined ? eol + 1 : eol + 1 + Number(size) + 1
  }
}

/**
 * Runs inside the record's git queue. Reads each path's bytes once, stores them as blobs, and derives
 * MANIFEST.json from HEAD's committed manifest plus the SHA-256 of exactly those bytes, counting again
 * (as the seal does) when one of them is a file the counts are read from. The tree is
 * built in a temporary index from HEAD (the real index and other staged files are never used), and
 * HEAD moves by compare-and-swap. Only after HEAD has moved is the working-tree MANIFEST.json set to
 * the committed one and the real index entries of these paths reset to the new commit.
 *
 * If the tree would not change (these bytes are already committed: a retry after a process died
 * between moving HEAD and setting the working tree), nothing is committed, but the working tree is
 * still set to HEAD's manifest and the index entries refreshed, so the record verifies again.
 */
async function commitMemorySnapshot(recordDir: string, paths: string[], subject: string): Promise<string | null> {
  const head = await gitOut(recordDir, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const entries: Array<{ rel: string; blob: string; bytes: Buffer }> = []
  /** Only a skill may be taken out of use; any other path that is not there is one never written. */
  const gone = paths.filter((rel) => rel.startsWith('skills/') && !fs.existsSync(path.join(recordDir, rel)))
  for (const rel of paths) {
    const abs = path.join(recordDir, rel)
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) continue
    const bytes = fs.readFileSync(abs)
    const blob = await gitOut(recordDir, ['hash-object', '-w', '--no-filters', '--stdin'], undefined, bytes)
    entries.push({ rel, blob, bytes })
  }
  if (entries.length + gone.length === 0) return null
  await memoryCommitTestHooks.afterSnapshot?.(recordDir)

  let manifestBytes: Buffer | null = null
  // Presence is decided by listing that one path, which cannot be mistaken for a failed read. A
  // record without a committed manifest commits the files alone; a manifest that is present but
  // cannot be read or parsed fails the commit (the paths stay pending), never lands without it.
  const hasManifest = (await gitOut(recordDir, ['ls-tree', '--name-only', head, '--', 'MANIFEST.json'])) === 'MANIFEST.json'
  if (hasManifest) {
    const prevManifest = await gitOut(
      recordDir,
      ['cat-file', 'blob', `${head}:MANIFEST.json`],
      undefined,
      undefined,
      memoryCommitTestHooks.manifestMaxBuffer ?? MANIFEST_READ_MAX_BUFFER
    )
    const manifest = JSON.parse(prevManifest) as Record<string, unknown>
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('committed MANIFEST.json is not an object')
    const files = (manifest.files && typeof manifest.files === 'object' ? manifest.files : {}) as Record<string, string>
    for (const e of entries) files[e.rel] = sha256Hex(e.bytes)
    for (const rel of gone) delete files[rel]
    manifest.files = files
    if (entries.some((e) => isCountedPath(e.rel))) {
      const held = new Map(entries.map((e) => [e.rel, e.bytes]))
      await readCommittedFiles(recordDir, head, Object.keys(files).filter((rel) => isCountedPath(rel) && !held.has(rel)), held)
      try {
        const { counts, works } = countRecordFacts(Object.keys(files), (rel) => held.get(rel)?.toString('utf8') ?? '')
        manifest.counts = { ...(manifest.counts as Record<string, number>), ...counts }
        manifest.works = works
      } catch {
        // A file that cannot be read as the format says must not stop these words from being kept: the
        // counts stay as they were, and the verifier names the broken file.
      }
    }
    manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    const blob = await gitOut(recordDir, ['hash-object', '-w', '--no-filters', '--stdin'], undefined, manifestBytes)
    entries.push({ rel: 'MANIFEST.json', blob, bytes: manifestBytes })
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-memory-index-'))
  let commit: string
  try {
    const indexEnv = { GIT_INDEX_FILE: path.join(tmpDir, 'index') }
    await gitOut(recordDir, ['read-tree', head], indexEnv)
    await gitOut(
      recordDir,
      ['update-index', '--add', ...entries.flatMap((e) => ['--cacheinfo', `100644,${e.blob},${e.rel}`])],
      indexEnv
    )
    if (gone.length > 0) await gitOut(recordDir, ['update-index', '--force-remove', '--', ...gone], indexEnv)
    const tree = await gitOut(recordDir, ['write-tree'], indexEnv)
    if (tree === (await gitOut(recordDir, ['rev-parse', `${head}^{tree}`]))) {
      // Same tree, so `manifestBytes` is HEAD's committed manifest byte for byte.
      await settleWorkingTree(recordDir, head, [...entries, ...gone.map((rel) => ({ rel }))], manifestBytes)
      return null
    }
    commit = await gitOut(recordDir, ['commit-tree', tree, '-p', head, '-m', subject], authorEnv(recordDir))
    await memoryCommitTestHooks.beforeUpdateRef?.(recordDir)
    try {
      await gitOut(recordDir, ['update-ref', '-m', `commit: ${subject}`, 'HEAD', commit, head])
    } catch (err) {
      // The compare-and-swap lost: HEAD moved under us (a commit made by hand). Say so, so the caller
      // can rebuild the snapshot on the new HEAD.
      const now = await gitOut(recordDir, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => head)
      if (now !== head) throw Object.assign(new Error('HEAD moved during the memory commit'), { headMoved: true })
      throw err
    }
    await memoryCommitTestHooks.afterUpdateRef?.(recordDir)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  await settleWorkingTree(recordDir, commit, [...entries, ...gone.map((rel) => ({ rel }))], manifestBytes)
  return commit.slice(0, 7)
}

/**
 * After HEAD holds `commit`: set the working-tree MANIFEST.json to the committed one (whole, by a
 * temporary file and a rename, so a reader never sees half of it) and reset the real index entries
 * of these paths to `commit`.
 */
async function settleWorkingTree(
  recordDir: string,
  commit: string,
  entries: Array<{ rel: string }>,
  manifestBytes: Buffer | null
): Promise<void> {
  if (manifestBytes) {
    const cacheDir = path.join(recordDir, '.cache')
    fs.mkdirSync(cacheDir, { recursive: true })
    const tmp = path.join(cacheDir, `MANIFEST.json.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`)
    try {
      fs.writeFileSync(tmp, manifestBytes)
      fs.renameSync(tmp, path.join(recordDir, 'MANIFEST.json'))
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  try {
    await gitOut(recordDir, ['reset', '-q', commit, '--', ...entries.map((e) => e.rel)])
  } catch {
    // Index refresh only; the commit itself has landed.
  }
}

/**
 * Append one line to a JSON-lines file. If the file's last line has no newline (a hand edit, or a
 * write cut short), a newline goes first, so the new line is never joined onto it. With `flush` the
 * line is on the disk itself when this returns.
 */
export function appendJsonlLine(file: string, line: string, opts: { flush?: boolean } = {}): void {
  let lead = ''
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const last = Buffer.alloc(1)
      if (size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) lead = '\n'
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // no file yet
  }
  fs.appendFileSync(file, `${lead}${line}\n`, { encoding: 'utf8', flush: opts.flush === true })
}

/** The works index lock (`works/works.jsonl` is appended to by `make_work` and rewritten by a ratification). */
export const WORKS_INDEX_LOCK = '.cache/works-index.lock'
/** How long a writer of the works index waits (synchronously) for another process's write. */
const WORKS_INDEX_LOCK_WAIT_MS = 3_000

/** TEST-ONLY: runs inside the works index lock, between the writer's read or first write and its last. */
export const worksIndexTestHooks: { insideLock?: (who: string) => void; lockWaitMs?: number } = {}

/** Take the works index lock with a short bounded synchronous wait, or null. */
export function acquireWorksIndexLock(recordDir: string): HeldLock | null {
  return acquireFileLockSync(path.join(recordDir, WORKS_INDEX_LOCK), worksIndexTestHooks.lockWaitMs ?? WORKS_INDEX_LOCK_WAIT_MS)
}

/** The cross-process memory commit lock, outside the manifest (`.cache/`). */
export const MEMORY_COMMIT_LOCK = '.cache/memory-commit.lock'
/** How long a memory commit waits for another process's commit to the same record. */
const MEMORY_COMMIT_LOCK_WAIT_MS = 10_000
/** Snapshots rebuilt on a new HEAD after a lost compare-and-swap, before the commit fails. */
const MEMORY_COMMIT_SWAP_RETRIES = 3

/**
 * `commitMemorySnapshot` under the record's cross-process commit lock, held from reading HEAD to the
 * final index refresh, so two processes (brain, rhythm command, chat, MCP door) never interleave a
 * memory commit. If the lock cannot be had in time the commit fails (its paths stay pending). A lost
 * compare-and-swap (a hand-made commit) rebuilds the snapshot on the new HEAD a few times.
 */
async function commitMemorySnapshotLocked(recordDir: string, paths: string[], subject: string): Promise<string | null> {
  const lock = await acquireFileLock(
    path.join(recordDir, MEMORY_COMMIT_LOCK),
    memoryCommitTestHooks.lockWaitMs ?? MEMORY_COMMIT_LOCK_WAIT_MS
  )
  if (!lock) throw new Error('another process held the record\'s memory commit lock for too long')
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return await commitMemorySnapshot(recordDir, paths, subject)
      } catch (err) {
        if ((err as { headMoved?: boolean }).headMoved && attempt < MEMORY_COMMIT_SWAP_RETRIES) continue
        throw err
      }
    }
  } finally {
    lock.release()
  }
}

/**
 * Commit what turns in `room` wrote into the record (transcript lines, notes, made works, and the
 * shared record files those tools appended to) as one commit, with a manifest that matches exactly
 * the bytes in that commit (see `commitMemorySnapshot`). Fire-and-forget: never throws and never
 * rejects. A failure is counted by the git queue (`gitQueueStats`), reported as one stderr line, and
 * its paths are kept pending so the room's next commit carries them. A record directory that is not
 * a Git repository is left exactly as before. The message holds only the room id and a fixed label.
 */
export function commitRoomMemory(
  recordDir: string,
  room: string,
  label = 'private-room turn'
): Promise<string | null> {
  const key = roomWritesKey(recordDir, room)
  const written = pendingRoomWrites.get(key)
  pendingRoomWrites.delete(key)
  if (!written || written.size === 0) return Promise.resolve(null)
  if (!fs.existsSync(path.join(recordDir, '.git'))) return Promise.resolve(null)
  const paths = [...written].sort()
  // Until this commit settles its paths stay in the journal; afterwards only what is pending again.
  const recordKey = path.resolve(recordDir)
  const id = nextCommitId++
  let mine = inCommit.get(recordKey)
  if (!mine) {
    mine = new Map()
    inCommit.set(recordKey, mine)
  }
  mine.set(id, { room, paths })
  const settle = () => {
    inCommit.get(recordKey)?.delete(id)
    journalRewrite(recordDir)
  }
  return enqueueGitOp(recordDir, () => commitMemorySnapshotLocked(recordDir, paths, `memory(${room}): ${label}`)).then(
    (sha) => {
      settle()
      return sha
    },
    (err: unknown) => {
      for (const rel of paths) void addPendingRoomWrite(recordDir, room, rel)
      settle()
      const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
      process.stderr.write(`[record] memory commit failed for room "${room}": ${detail}\n`)
      return null
    }
  )
}

const leftoverSweptRecords = new Set<string>()

/** Whether a journal file's owner may still commit it itself (alive here, or on another host). */
function journalOwnerIsLive(owner: { pid?: unknown; host?: unknown; token?: unknown } | null): boolean {
  if (!owner || typeof owner.pid !== 'number') return false
  if (owner.host !== os.hostname()) return true // cannot check another machine's processes
  if (owner.pid === process.pid) return owner.token === journalToken // same pid, earlier life = dead
  return pidAlive(owner.pid)
}

/**
 * Once per record per process: commit exactly the paths that processes which have since died (or
 * this process in an earlier life) wrote and noted in the journal but never committed, one commit
 * per room, and nothing else: a file left in the record by hand is never picked up. Covers every
 * path the runtime notes (rooms, works, the works index, receipts, `practice/`). A live process's
 * journal is left to that process. A dead process's entries move into this process's own journal
 * before its file is removed, and the file is removed only if every entry reached this process's
 * journal, so a failed commit or a failed journal write here still loses nothing. A journal whose
 * owner line cannot be read is left alone until it is a minute old (it may still be being written).
 */
export function commitLeftoverRoomMemory(recordDir: string): Promise<Array<string | null>> {
  const key = path.resolve(recordDir)
  if (leftoverSweptRecords.has(key)) return Promise.resolve([])
  leftoverSweptRecords.add(key)
  if (!isGitRecord(recordDir)) return Promise.resolve([])
  const dir = path.join(recordDir, MEMORY_JOURNAL_DIR)
  const rooms = new Set<string>()
  try {
    const own = path.basename(journalPath(recordDir))
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== own).sort() : []
    for (const name of names) {
      const file = path.join(dir, name)
      let lines: string[]
      let mtimeMs: number
      try {
        mtimeMs = fs.statSync(file).mtimeMs
        lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
      } catch {
        continue // removed by another sweeper
      }
      let owner: { pid?: unknown; host?: unknown; token?: unknown } | null = null
      try {
        owner = (JSON.parse(lines[0] ?? '') as { owner?: typeof owner }).owner ?? null
      } catch {
        owner = null
      }
      if (!owner || typeof owner.pid !== 'number') {
        if (Date.now() - mtimeMs <= JOURNAL_UNREADABLE_OWNER_GRACE_MS) continue
      } else if (journalOwnerIsLive(owner)) {
        continue
      }
      // Read again now that the owner is known to be gone: it may have added entries between the
      // first read and its death, and a dead process adds no more.
      try {
        lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
      } catch {
        continue // removed by another sweeper
      }
      let allKept = true
      for (const line of lines.slice(1)) {
        let row: { room?: unknown; rel?: unknown }
        try {
          row = JSON.parse(line) as typeof row
        } catch {
          continue // a torn last line: its file was never written either
        }
        const room = typeof row.room === 'string' ? row.room : ''
        const rel = typeof row.rel === 'string' ? row.rel : ''
        if (!/^[A-Za-z0-9._-]+$/.test(room) || !rel || rel.startsWith('/') || rel.split('/').includes('..')) continue
        if (!addPendingRoomWrite(recordDir, room, rel)) allKept = false
        rooms.add(room)
      }
      // Removed only once every entry is in this process's journal; otherwise a later start retries.
      if (allKept) fs.rmSync(file, { force: true })
    }
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
    process.stderr.write(`[record] leftover memory check failed: ${detail}\n`)
  }
  return Promise.all([...rooms].sort().map((room) => commitRoomMemory(recordDir, room, 'leftovers from an unclean stop')))
}

/**
 * Append one line of a private room's talk and flush it to disk. Throws if the line, or its place in
 * the journal the next commit reads, could not be written. Lines are only ever added.
 */
export function appendTranscriptTurn(opts: {
  recordDir: string
  room: RoomId
  scope: ScopeToken
  /** Shared by every line of one turn. */
  turnId: string
  /** `house`: the house failed the turn. The line carries `houseFault` and never any words. */
  role: 'user' | 'assistant' | 'house'
  /** The words. None on a silence or a house line: such a row says `text: null` and is not indexed. */
  text?: string
  /** The turn ended with nothing sent, by the agent's choice. */
  silent?: boolean
  speaker?: string | null
  modelId?: string
  /** The house swapped models inside this turn: which was asked, which spoke, and a reason class. */
  swap?: { asked: string; spoke: string; reason: string } | null
  /** What the person showed with these words, or the pictures the agent made in its turn (`shown.ts`). */
  shown?: Array<{ name: string; file: string }>
  /** Why the house failed the turn: a fixed class word, never error text. */
  houseFault?: string
}): { file: string } {
  const dir = path.join(opts.recordDir, 'rooms', opts.room, 'transcripts')
  fs.mkdirSync(dir, { recursive: true })
  const day = todayIso()
  const file = path.join(dir, `${day}.jsonl`)
  const text = opts.silent || opts.role === 'house' ? null : (opts.text ?? '')
  const row = {
    ...logStamp(`room-${opts.room}`),
    turnId: opts.turnId,
    role: opts.role,
    speaker: opts.speaker ?? { user: opts.room, assistant: 'agent', house: 'house' }[opts.role],
    room: opts.room,
    telling: opts.scope.defaultWriteTelling,
    modelId: opts.modelId ?? null,
    ...(opts.swap ? { swap: { asked: opts.swap.asked, spoke: opts.swap.spoke, reason: opts.swap.reason } } : {}),
    ...(opts.houseFault ? { houseFault: opts.houseFault } : {}),
    ...(opts.silent ? { silent: true } : {}),
    ...(opts.shown?.length ? { shown: opts.shown.map(({ name, file }) => ({ name, file })) } : {}),
    text,
  }
  if (!noteRoomWrite(opts.recordDir, opts.room, file)) throw new Error('the pending-write journal could not be written')
  const isNew = !fs.existsSync(file)
  appendJsonlLine(file, JSON.stringify(row), { flush: true })
  if (isNew) flushFolder(dir)
  // A line with no words has nothing to recall.
  if (!text) return { file }
  try {
    indexItemIncremental(spokenItem(opts.room, day, row), opts.recordDir)
  } catch {
    // Non-fatal incremental index failure
  }
  return { file }
}

async function executeRecall(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const query = String(input.query ?? '').trim()
  const rulingRef = typeof input.ruling_ref === 'string' && input.ruling_ref.trim() ? input.ruling_ref : undefined
  const workIds = Array.isArray(input.work_ids) && input.work_ids.length > 0 ? input.work_ids.map(String) : undefined
  const asked = Array.isArray(input.shelves) ? (input.shelves.filter((s) => typeof s === 'string') as Shelf[]) : []
  const shelves = asked.length > 0 ? asked : undefined
  if (!query && !rulingRef && !workIds && !shelves) return { ok: false, summary: 'recall needs something to look for: a query, shelves, a ruling_ref or work_ids.' }
  const limit = Math.max(1, Math.min(20, Number(input.limit) || 8))
  const result = scopedRecall(
    ctx.scope,
    {
      query,
      shelves,
      rulingRef,
      workIds,
      limit,
    },
    ctx.recordDir || RECORD_DIR
  )
  // What the agent wrote after reading outside words may hold them, so a turn that looks it up has heard them too.
  if (result.hits.some((h) => h.meta?.heard_outside === true)) ctx.heardOutside = true
  // Works asked for by their ids come with their pictures.
  const seen = workIds && ctx.scope.visibility === 'private' && mayBeShown() ? result.hits.filter((h) => h.id.startsWith('work:')).map((h) => h.id.slice(5)) : []
  const images = seen.length > 0 ? (await import('./shown.ts')).picturesOf(ctx.recordDir, seen) : []
  return {
    ok: true,
    summary: `Found ${result.hits.length} that this room may see.`,
    data: { count: result.hits.length, hits: result.hits },
    ...(images.length > 0 ? { images } : {}),
  }
}

function executeRemember(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const text = String(input.text ?? input.note ?? '').trim()
  if (!text) return { ok: false, summary: 'remember requires non-empty text' }
  const kind = input.kind === 'handoff' ? 'handoff' : 'journal'
  const telling = ctx.scope.defaultWriteTelling
  if (ctx.trial) {
    return { ok: true, summary: '[trial] remember dry-run accepted', data: { trial: true, telling } }
  }
  const day = todayIso()
  const dir = path.join(ctx.recordDir, 'rooms', ctx.room)
  fs.mkdirSync(dir, { recursive: true })
  const noteFile = path.join(dir, 'notes.jsonl')
  const id = `note-${day}-${crypto.randomUUID().slice(0, 8)}`
  const row = {
    id,
    date: day,
    at: utcNow(),
    room: ctx.room,
    telling,
    written_by: 'self',
    kind,
    text,
    ...(ctx.heardOutside ? { heard_outside: true } : {}),
  }
  noteRoomWrite(ctx.recordDir, ctx.room, noteFile)
  appendJsonlLine(noteFile, JSON.stringify(row))
  try {
    indexItemIncremental(noteItem(ctx.room, row), ctx.recordDir)
  } catch {
    // Non-fatal
  }
  appendReceipt(ctx.recordDir, { tool: 'remember', room: ctx.room, id, telling }, ctx.room)
  return { ok: true, summary: `Saved note ${id} (telling: ${telling}).`, data: { id, telling } }
}

/** It makes pictures where it may make works, once its table names what makes them. */
const mayDraw = (room: string, recordDir: string): boolean => modelNameFor(recordDir, 'picture') !== undefined && roomHasCapability(room, 'make_work', { recordDir })

const wakesWithLetter = (recordDir: string): boolean => {
  const letter = path.join(recordDir, ORIGIN_LETTER)
  return Boolean(loadAgentManifest(recordDir).wakesWith?.includes(ORIGIN_LETTER)) && fs.existsSync(letter) && !waitsForItsWriters(fs.readFileSync(letter, 'utf8'))
}

/** Whether a private room has this built-in tool. Those not named here go by `practice.json`. */
export function mayUse(name: string, room: string, recordDir: string): boolean {
  // Every private room may read its skills, which are the agent's, like its page, and look at what was shown there.
  if (name === 'recall' || name === 'read_skill') return true
  if (name === 'make_picture') return mayDraw(room, recordDir)
  if (name === 'search_web' || name === 'open_page') return modelNameFor(recordDir, 'search') !== undefined
  if (name === 'look_at') return mayBeShown() || mayDraw(room, recordDir)
  // Somebody who has a room and no say in its affairs has none in this either.
  if (name === 'put_away_letter') return wakesWithLetter(recordDir) && loadAgentManifest(recordDir).personRooms.every((p) => p.id !== room || standsAsOwner(p))
  return roomHasCapability(room, name as PracticeCapability, { recordDir })
}

async function executeMakeWork(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const title = oneLine(input.title)
  const rawKind = String(input.kind ?? 'writing').trim().toLowerCase()
  const text = String(input.text ?? input.body ?? '').trim()
  if (!title) return { ok: false, summary: 'make_work requires a title' }
  const modality = normalizeWorkModality(rawKind)
  const meant =
    typeof input.telling === 'string' && ctx.scope.allowedTellings.includes(input.telling)
      ? input.telling
      : ctx.scope.defaultWriteTelling
  if (ctx.trial) {
    return { ok: true, summary: `[trial] make_work dry-run for "${title}" (${modality})`, data: { trial: true, modality } }
  }

  const day = todayIso()
  const agent = loadAgentManifest(ctx.recordDir)
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'work'
  const workId = `${agent.agentId}-${day}-${slug}-${crypto.randomUUID().slice(0, 6)}`
  const shown = input.picture ? await import('./shown.ts') : null
  const asset = shown?.asAsset(ctx.recordDir, ctx.room, String(input.picture))
  if (input.picture && !asset) return { ok: false, summary: `make_work: there is no picture "${String(input.picture)}" in this room. Nothing was kept.` }
  // A picture somebody showed it stays in that room, whatever the work is meant for, until whoever showed it says yes.
  const waits = Boolean(shown) && meant !== ctx.scope.defaultWriteTelling && !shown!.isItsOwn(ctx.recordDir, ctx.room, String(input.picture))
  const telling = waits ? ctx.scope.defaultWriteTelling : meant
  const newDir = path.join(ctx.recordDir, 'works', 'new')
  const workRecord = {
    id: workId,
    title,
    kind: rawKind,
    modality,
    date: day,
    telling,
    ...(waits ? { meant_for: meant, shown_in: ctx.room } : {}),
    written_by: 'self',
    ratified: false,
    text,
    ...(asset ? { assets: [asset] } : {}),
    createdAt: utcNow(),
    ...(ctx.heardOutside ? { heard_outside: true } : {}),
  }
  const workFile = path.join(newDir, `${workId}.json`)
  const worksIndex = path.join(ctx.recordDir, 'works', 'works.jsonl')
  const stored = `${JSON.stringify(workRecord, null, 2)}\n`
  // The record's own check refuses third-person summaries in a work file (scanned as written) and in
  // the index row's title (read decoded); such a work would make every clone fail to verify, so it
  // is refused before anything is written.
  if (tripsParaphraseCheck(stored) || worksRowTripsParaphraseCheck(workRecord)) {
    return {
      ok: false,
      summary: 'make_work refused: the title or text uses a third-person phrase the record does not accept (such as "the author"). Reword it and try again.',
    }
  }
  // The works index is also rewritten whole by a ratification (another process, perhaps): append
  // only under its lock, so neither write loses the other's row.
  const indexLock = acquireWorksIndexLock(ctx.recordDir)
  if (!indexLock) {
    return { ok: false, summary: 'make_work could not write just now: the works index is busy. Nothing was written; try again.' }
  }
  try {
    // Committed with the rest of the turn by `commitRoomMemory` (one commit per turn).
    noteRoomWrite(ctx.recordDir, ctx.room, workFile)
    noteRoomWrite(ctx.recordDir, ctx.room, worksIndex)
    fs.mkdirSync(newDir, { recursive: true })
    fs.writeFileSync(workFile, stored, 'utf8')
    worksIndexTestHooks.insideLock?.('make_work')
    appendJsonlLine(worksIndex, JSON.stringify(workRecord))
  } finally {
    indexLock.release()
  }
  try {
    indexItemIncremental(workItem(workRecord), ctx.recordDir) // so that it finds what it just made
  } catch {
    // Non-fatal: the next rebuild of the index has it.
  }
  try {
    workWatch.getStore()?.(workId)
  } catch {
    // A watcher's failure never fails the tool.
  }
  appendReceipt(ctx.recordDir, { tool: 'make_work', room: ctx.room, workId, modality, telling }, ctx.room)
  // Made works stay out of public surfaces until ratified; a second reader, if the record names one,
  // runs in the background.
  afterWorkMade(ctx.recordDir, workId)
  return { ok: true, summary: `Committed ${modality} work "${title}" (${workId}).${waits ? ' Somebody showed you its picture here, or what it was made from: until they say yes to it, it stays in this room.' : ''}`, data: { workId, modality, telling } }
}

/** The same title in the same room is the same draft. */
export const draftIdOf = (room: string, title: string): string => `draft-${crypto.createHash('sha256').update(`${room}\0${title.toLowerCase()}`).digest('hex').slice(0, 8)}`

function executeKeepDraft(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const title = oneLine(input.title)
  const words = String(input.body ?? '').trim()
  if (!title || !words) return { ok: false, summary: 'keep_draft needs a title and a body.' }
  if (ctx.trial) return { ok: true, summary: `[trial] keep_draft dry-run for "${title}"`, data: { trial: true } }
  const id = draftIdOf(ctx.room, title)
  const row = { id, title, date: todayIso(), at: utcNow(), room: ctx.room, telling: ctx.scope.defaultWriteTelling, written_by: 'self', text: words, ...(ctx.heardOutside ? { heard_outside: true } : {}) }
  const file = path.join(ctx.recordDir, 'rooms', ctx.room, 'drafts.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  noteRoomWrite(ctx.recordDir, ctx.room, file)
  appendJsonlLine(file, JSON.stringify(row))
  try {
    indexItemIncremental(draftItem(ctx.room, row), ctx.recordDir)
  } catch {
    // Non-fatal: the next rebuild of the index has it.
  }
  appendReceipt(ctx.recordDir, { tool: 'keep_draft', room: ctx.room, id }, ctx.room)
  return { ok: true, summary: `The draft "${title}" is kept in this room (${id}).`, data: { id } }
}

function executeProposePageEdit(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const proposal = String(input.proposed_content ?? input.proposal ?? input.text ?? '').trim()
  const summary = String(input.summary ?? '').trim()
  const rationale = String(input.rationale ?? '').trim()
  if (!proposal) return { ok: false, summary: 'propose_page_edit requires proposal text' }
  if (ctx.trial) {
    return { ok: true, summary: '[trial] page edit proposal dry-run accepted', data: { trial: true } }
  }
  const dir = path.join(ctx.recordDir, 'self')
  const file = path.join(dir, 'page-proposals.jsonl')
  const id = `prop-${todayIso()}-${crypto.randomUUID().slice(0, 8)}`
  const line = JSON.stringify({ id, at: utcNow(), room: ctx.room, status: 'pending', summary, rationale, proposal, ...(ctx.heardOutside ? { heard_outside: true } : {}) })
  // `self/` is scanned by the record's own check, which refuses third-person summaries; such a line
  // would make every clone fail to verify, so it is refused before anything is written (its decoded
  // fields too, as a reader of the proposal sees them).
  if (jsonTripsParaphraseCheck(line, { summary, rationale, proposal })) {
    return {
      ok: false,
      summary: 'propose_page_edit refused: the proposal uses a third-person phrase the record does not accept (such as "the author"). Reword it and try again.',
    }
  }
  fs.mkdirSync(dir, { recursive: true })
  noteRoomWrite(ctx.recordDir, ctx.room, file)
  appendJsonlLine(file, line)
  appendReceipt(ctx.recordDir, { tool: 'propose_page_edit', room: ctx.room, id }, ctx.room)
  return { ok: true, summary: `Logged page edit proposal ${id} for steward ratification.`, data: { id } }
}

/** The letter stays where it is; only the list of what it wakes with changes, and stays there when empty. */
function executePutAwayLetter(_: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  if (ctx.trial) return { ok: true, summary: '[trial] put_away_letter dry-run', data: { trial: true } }
  reindex(ctx.recordDir) // it was written by hand, after the index was built, and is to be found from now on
  const file = path.join(ctx.recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(file, 'utf8'))
  agent.wakesWith = agent.wakesWith.filter((page: string) => page !== ORIGIN_LETTER)
  noteRoomWrite(ctx.recordDir, ctx.room, file)
  writeFileAtomic(file, `${JSON.stringify(agent, null, 2)}\n`, 0o644)
  appendReceipt(ctx.recordDir, { tool: 'put_away_letter', room: ctx.room }, ctx.room)
  return { ok: true, summary: 'The letter is put away: from your next turn you no longer wake with it. It can be looked up in your studio.' }
}

/**
 * Tools that come from elsewhere may still be on their way when a turn begins. Whoever fetches them sets
 * this: it waits a little, and says in one line which of a room's tools are not there.
 */
export const onTheWay: { look: ((room: string, signal?: AbortSignal) => Promise<string>) | null } = { look: null }

/** The house's tools by name. What each asks of the model is in `tool-schemas.ts`. */
export const HOUSE_TOOLS = new Map<string, HouseTool>([
  ['recall', { run: executeRecall }],
  ['remember', { run: executeRemember }],
  ['make_work', { run: executeMakeWork }],
  ['keep_draft', { run: executeKeepDraft }],
  ['propose_page_edit', { run: executeProposePageEdit }],
  ['put_away_letter', { sends: true, run: async (input, ctx) => executePutAwayLetter(input, ctx) }],
  ['read_skill', { run: async (input, ctx) => (await import('./skills.ts')).readSkill(input, ctx) }],
  ['make_picture', { run: async (input, ctx) => (await import('./pictures.ts')).makePicture(input, ctx) }],
  ['look_at', { run: async (input, ctx) => (await import('./shown.ts')).lookAt(input, ctx) }],
  ['search_web', { run: async (input, ctx) => (await import('./web.ts')).searchWeb(input, ctx) }],
  ['open_page', { run: async (input, ctx) => (await import('./web.ts')).openPage(input, ctx) }],
  ['write_skill', { sends: true, run: async (input, ctx) => (await import('./skills.ts')).writeSkill(input, ctx) }],
])

/**
 * Run a tool the model asked for, if the room may use it. A public room may only recall. Words a tool
 * brings from outside reach the model as material, and from then on the turn may send nothing out.
 */
export async function runTool(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const tool = HOUSE_TOOLS.get(name)
  if (name !== 'recall') {
    if (ctx.scope.visibility === 'public') return { ok: false, summary: `${name} is refused in public rooms` }
    const added = tool?.added
    if (added ? ctx.trial || !added.rooms.includes(ctx.room) : !mayUse(name, ctx.room, ctx.recordDir || RECORD_DIR)) {
      return { ok: false, summary: `Tool "${name}" is not enabled for room "${ctx.room}".` }
    }
  }
  // In a stopped house nothing acts; looking things up is left to the keeper.
  if (name !== 'recall' && isStopped(ctx.recordDir || RECORD_DIR)) return { ok: false, summary: `${name} was not used: this house is stopped.` }
  if (!tool) return { ok: false, summary: `Unsupported tool "${name}" in open runtime.` }
  if (tool.sends && ctx.heardOutside && !tool.sendsAfterOutsideWords) {
    return {
      ok: false,
      summary: `${name} was not used: this turn has read words from outside, or a note made from them. Nothing was sent or written. It can be used in a turn that has not.`,
    }
  }
  const out = await tool.run(input, ctx)
  if (!out.outside) return out
  ctx.heardOutside = true
  const words = out.data ? `${out.summary}\n${JSON.stringify(out.data)}` : out.summary
  return { ok: out.ok, outside: true, summary: asMaterial(words, `what the tool ${name} brought back`), ...(out.images ? { images: out.images } : {}) }
}
