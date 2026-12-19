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
 *   - `commitLeftoverRoomMemory` (once per record per process: commit private-room leftovers)
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { RECORD_DIR, todayIso, utcNow, type RoomId, type ScopeToken } from './config.ts'
import { acquireFileLock } from './file-lock.ts'
import { enqueueGitOp } from './git-queue.ts'
import { indexItemIncremental, liveTurnSubtitle, scopedRecall, type Shelf } from './index.ts'
import { loadAgentManifest, roomHasCapability, scopeForAgentRoom, type PracticeCapability } from './protocol.ts'
import {
  defaultGitAuthorForAgent,
  getGitCommitDiff as getGitCommitDiffIo,
  getGitHead as getGitHeadIo,
  gitCommitRecord as gitCommitRecordIo,
} from './record-io.ts'
import { normalizeWorkModality } from './relations.ts'
import { isManifestTrackedPath, sha256Hex, tripsParaphraseCheck } from './spirit-record.ts'
import { logStamp } from './stamp.ts'
import { TOOL_DEFINITIONS } from './tool-schemas.ts'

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
}

export interface ToolOutcome {
  ok: boolean
  summary: string
  data?: Record<string, unknown>
}

export function appendReceipt(
  recordDir: string,
  entry: Record<string, unknown>
): string {
  const dir = path.join(recordDir, 'receipts')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${todayIso()}.jsonl`)
  const stamped = { ...logStamp('tool'), ...entry }
  fs.appendFileSync(file, `${JSON.stringify(stamped)}\n`, 'utf8')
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

function addPendingRoomWrite(recordDir: string, room: string, rel: string): void {
  if (!isManifestTrackedPath(rel)) return
  const key = roomWritesKey(recordDir, room)
  let set = pendingRoomWrites.get(key)
  if (!set) {
    set = new Set()
    pendingRoomWrites.set(key, set)
  }
  set.add(rel)
}

/**
 * Mark `absFile` (inside `recordDir`) as written for `room`, so the room's next `commitRoomMemory`
 * carries it. Paths the format excludes from MANIFEST.json are ignored.
 */
export function noteRoomWrite(recordDir: string, room: string, absFile: string): void {
  const rel = path.relative(path.resolve(recordDir), path.resolve(absFile)).split(path.sep).join('/')
  addPendingRoomWrite(recordDir, room, rel)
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
  /** Output limit for reading HEAD's MANIFEST.json (to force a read failure). */
  manifestMaxBuffer?: number
  /** How long to wait for the cross-process commit lock. */
  lockWaitMs?: number
} = {}

/** Output limit for reading a committed MANIFEST.json: room for a very large record. */
const MANIFEST_READ_MAX_BUFFER = 512 * 1024 * 1024

/**
 * Runs inside the record's git queue. Reads each path's bytes once, stores them as blobs, and derives
 * MANIFEST.json from HEAD's committed manifest plus the SHA-256 of exactly those bytes. The tree is
 * built in a temporary index from HEAD (the real index and other staged files are never used), and
 * HEAD moves by compare-and-swap. Only after HEAD has moved is the working-tree MANIFEST.json set to
 * the committed one and the real index entries of these paths reset to the new commit.
 */
async function commitMemorySnapshot(recordDir: string, paths: string[], subject: string): Promise<string | null> {
  const head = await gitOut(recordDir, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const entries: Array<{ rel: string; blob: string; bytes: Buffer }> = []
  for (const rel of paths) {
    const abs = path.join(recordDir, rel)
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) continue
    const bytes = fs.readFileSync(abs)
    const blob = await gitOut(recordDir, ['hash-object', '-w', '--no-filters', '--stdin'], undefined, bytes)
    entries.push({ rel, blob, bytes })
  }
  if (entries.length === 0) return null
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
    manifest.files = files
    const works = entries.find((e) => e.rel === 'works/works.jsonl')
    if (works && manifest.counts && typeof manifest.counts === 'object') {
      const counts = manifest.counts as Record<string, number>
      const rows = works.bytes.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).length
      counts.works = Math.max(rows, Number(counts.verbatim_work_files) || 0)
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
    const tree = await gitOut(recordDir, ['write-tree'], indexEnv)
    if (tree === (await gitOut(recordDir, ['rev-parse', `${head}^{tree}`]))) return null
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  if (manifestBytes) fs.writeFileSync(path.join(recordDir, 'MANIFEST.json'), manifestBytes)
  try {
    await gitOut(recordDir, ['reset', '-q', commit, '--', ...entries.map((e) => e.rel)])
  } catch {
    // Index refresh only; the commit itself has landed.
  }
  return commit.slice(0, 7)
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
  return enqueueGitOp(recordDir, () => commitMemorySnapshotLocked(recordDir, paths, `memory(${room}): ${label}`)).catch(
    (err: unknown) => {
      for (const rel of paths) addPendingRoomWrite(recordDir, room, rel)
      const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
      process.stderr.write(`[record] memory commit failed for room "${room}": ${detail}\n`)
      return null
    }
  )
}

const leftoverSweptRecords = new Set<string>()

/**
 * Once per record per process: commit memory files under private rooms that an unclean stop left
 * uncommitted (manifest-tracked paths only), one commit per room. Public rooms, rooms the agent does
 * not declare, deletions, and paths the format excludes are never touched.
 */
export function commitLeftoverRoomMemory(recordDir: string): Promise<Array<string | null>> {
  const key = path.resolve(recordDir)
  if (leftoverSweptRecords.has(key)) return Promise.resolve([])
  leftoverSweptRecords.add(key)
  if (!fs.existsSync(path.join(recordDir, '.git'))) return Promise.resolve([])
  try {
    const out = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all', '--', 'rooms'], {
      cwd: recordDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const agent = loadAgentManifest(recordDir)
    const rooms = new Set<string>()
    const items = out.split('\0')
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item.length < 4) continue
      const xy = item.slice(0, 2)
      const rel = item.slice(3)
      if (xy[0] === 'R' || xy[0] === 'C') i++ // the next item is the original path
      if (xy.includes('D') || !isManifestTrackedPath(rel)) continue
      const m = rel.match(/^rooms\/([^/]+)\//)
      if (!m) continue
      let isPrivate = false
      try {
        isPrivate = scopeForAgentRoom(m[1], agent).visibility === 'private'
      } catch {
        isPrivate = false
      }
      if (!isPrivate) continue
      addPendingRoomWrite(recordDir, m[1], rel)
      rooms.add(m[1])
    }
    return Promise.all([...rooms].sort().map((room) => commitRoomMemory(recordDir, room, 'leftovers from an unclean stop')))
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
    process.stderr.write(`[record] leftover memory check failed: ${detail}\n`)
    return Promise.resolve([])
  }
}

export function appendTranscriptTurn(opts: {
  recordDir: string
  room: RoomId
  scope: ScopeToken
  role: 'user' | 'assistant'
  text: string
  /**
   * The turn ended with nothing sent: the row is a silence (`silent: true`, `text: null`), `text` is
   * ignored, and nothing is indexed for recall.
   */
  silent?: boolean
  speaker?: string | null
  modelId?: string
  /** The house swapped models inside this turn: which was asked, which spoke, and a reason class. */
  swap?: { asked: string; spoke: string; reason: string } | null
}): { file: string } {
  const dir = path.join(opts.recordDir, 'rooms', opts.room, 'transcripts')
  fs.mkdirSync(dir, { recursive: true })
  const day = todayIso()
  const file = path.join(dir, `${day}.jsonl`)
  const row = {
    ...logStamp(`room-${opts.room}`),
    role: opts.role,
    speaker: opts.speaker ?? (opts.role === 'assistant' ? 'agent' : opts.room),
    room: opts.room,
    telling: opts.scope.defaultWriteTelling,
    modelId: opts.modelId ?? null,
    ...(opts.swap ? { swap: { asked: opts.swap.asked, spoke: opts.swap.spoke, reason: opts.swap.reason } } : {}),
    ...(opts.silent ? { silent: true, text: null } : { text: opts.text }),
  }
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
  noteRoomWrite(opts.recordDir, opts.room, file)
  // A silence holds no words, so there is nothing to recall.
  if (opts.silent) return { file }
  try {
    indexItemIncremental(
      {
        id: `room:${opts.room}:turn:${crypto.randomUUID().slice(0, 12)}`,
        shelf: 'rooms',
        kind: 'live_turn',
        title: `${opts.room} (${day})`,
        subtitle: liveTurnSubtitle(row),
        date: day,
        telling: opts.scope.defaultWriteTelling,
        source: `rooms/${opts.room}/transcripts/${day}.jsonl`,
        body: opts.text.slice(0, 4000),
      },
      opts.recordDir
    )
  } catch {
    // Non-fatal incremental index failure
  }
  return { file }
}

function executeRecall(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const query = String(input.query ?? '').trim()
  if (!query) return { ok: false, summary: 'recall requires a non-empty query' }
  const shelfRaw = typeof input.shelf === 'string' && input.shelf !== 'all' ? (input.shelf as Shelf) : undefined
  const shelvesRaw = Array.isArray(input.shelves)
    ? (input.shelves.filter((s): s is Shelf => typeof s === 'string' && s !== 'all') as Shelf[])
    : undefined
  const shelves = shelvesRaw && shelvesRaw.length > 0 ? shelvesRaw : shelfRaw ? [shelfRaw] : undefined
  const limit = Math.max(1, Math.min(20, Number(input.limit) || 8))
  const result = scopedRecall(
    ctx.scope,
    {
      query,
      shelves,
      rulingRef: typeof input.ruling_ref === 'string' ? input.ruling_ref : undefined,
      workIds: Array.isArray(input.work_ids) ? input.work_ids.map(String) : undefined,
      limit,
    },
    ctx.recordDir || RECORD_DIR
  )
  return {
    ok: true,
    summary: `Found ${result.hits.length} scoped matches for "${query}".`,
    data: { count: result.hits.length, hits: result.hits },
  }
}

function executeRemember(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  if (ctx.scope.visibility === 'public') {
    return { ok: false, summary: 'remember is refused in public rooms' }
  }
  const text = String(input.text ?? input.note ?? '').trim()
  if (!text) return { ok: false, summary: 'remember requires non-empty text' }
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
    text,
  }
  fs.appendFileSync(noteFile, `${JSON.stringify(row)}\n`, 'utf8')
  noteRoomWrite(ctx.recordDir, ctx.room, noteFile)
  try {
    indexItemIncremental(
      {
        id,
        shelf: 'rooms',
        kind: 'note',
        title: `Note (${day})`,
        subtitle: null,
        date: day,
        telling,
        source: `rooms/${ctx.room}/notes.jsonl`,
        body: text,
      },
      ctx.recordDir
    )
  } catch {
    // Non-fatal
  }
  noteRoomWrite(ctx.recordDir, ctx.room, appendReceipt(ctx.recordDir, { tool: 'remember', room: ctx.room, id, telling }))
  return { ok: true, summary: `Saved note ${id} (telling: ${telling}).`, data: { id, telling } }
}

function executeMakeWork(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  if (ctx.scope.visibility === 'public') {
    return { ok: false, summary: 'make_work is refused in public rooms' }
  }
  const title = String(input.title ?? '').trim()
  const rawKind = String(input.kind ?? 'writing').trim().toLowerCase()
  const text = String(input.text ?? input.body ?? '').trim()
  if (!title) return { ok: false, summary: 'make_work requires a title' }
  const modality = normalizeWorkModality(rawKind)
  const telling =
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
  const newDir = path.join(ctx.recordDir, 'works', 'new')
  const workRecord = {
    id: workId,
    title,
    kind: rawKind,
    modality,
    date: day,
    telling,
    written_by: 'self',
    ratified: false,
    text,
    createdAt: utcNow(),
  }
  const workFile = path.join(newDir, `${workId}.json`)
  const worksIndex = path.join(ctx.recordDir, 'works', 'works.jsonl')
  const stored = `${JSON.stringify(workRecord, null, 2)}\n`
  // The record's own check refuses third-person summaries in a work file; such a work would make
  // every clone fail to verify, so it is refused before anything is written.
  if (tripsParaphraseCheck(stored)) {
    return {
      ok: false,
      summary: 'make_work refused: the title or text uses a third-person phrase the record does not accept (such as "the author"). Reword it and try again.',
    }
  }
  fs.mkdirSync(newDir, { recursive: true })
  fs.writeFileSync(workFile, stored, 'utf8')
  fs.appendFileSync(worksIndex, `${JSON.stringify(workRecord)}\n`, 'utf8')
  // Committed with the rest of the turn by `commitRoomMemory` (one commit per turn).
  noteRoomWrite(ctx.recordDir, ctx.room, workFile)
  noteRoomWrite(ctx.recordDir, ctx.room, worksIndex)
  try {
    workWatch.getStore()?.(workId)
  } catch {
    // A watcher's failure never fails the tool.
  }
  noteRoomWrite(ctx.recordDir, ctx.room, appendReceipt(ctx.recordDir, { tool: 'make_work', room: ctx.room, workId, modality, telling }))
  return { ok: true, summary: `Committed ${modality} work "${title}" (${workId}).`, data: { workId, modality, telling } }
}

function executeProposePageEdit(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  if (ctx.scope.visibility === 'public') {
    return { ok: false, summary: 'propose_page_edit is refused in public rooms' }
  }
  const proposal = String(input.proposed_content ?? input.proposal ?? input.text ?? '').trim()
  const summary = String(input.summary ?? '').trim()
  const rationale = String(input.rationale ?? '').trim()
  if (!proposal) return { ok: false, summary: 'propose_page_edit requires proposal text' }
  if (ctx.trial) {
    return { ok: true, summary: '[trial] page edit proposal dry-run accepted', data: { trial: true } }
  }
  const dir = path.join(ctx.recordDir, 'self')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'page-proposals.jsonl')
  const id = `prop-${todayIso()}-${crypto.randomUUID().slice(0, 8)}`
  fs.appendFileSync(
    file,
    `${JSON.stringify({ id, at: utcNow(), room: ctx.room, status: 'pending', summary, rationale, proposal })}\n`,
    'utf8'
  )
  noteRoomWrite(ctx.recordDir, ctx.room, file)
  noteRoomWrite(ctx.recordDir, ctx.room, appendReceipt(ctx.recordDir, { tool: 'propose_page_edit', room: ctx.room, id }))
  return { ok: true, summary: `Logged page edit proposal ${id} for steward ratification.`, data: { id } }
}

export async function runTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolOutcome> {
  if (name === 'recall') {
    return executeRecall(input, ctx)
  }
  if (!roomHasCapability(ctx.room, name as PracticeCapability, { recordDir: ctx.recordDir || RECORD_DIR })) {
    return { ok: false, summary: `Tool "${name}" is not enabled for room "${ctx.room}".` }
  }
  if (name === 'remember') return executeRemember(input, ctx)
  if (name === 'make_work') return executeMakeWork(input, ctx)
  if (name === 'propose_page_edit') return executeProposePageEdit(input, ctx)
  return { ok: false, summary: `Unsupported tool "${name}" in open runtime.` }
}
