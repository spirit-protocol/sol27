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
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { RECORD_DIR, todayIso, utcNow, type RoomId, type ScopeToken } from './config.ts'
import { gitCommitRecordAsync } from './git-queue.ts'
import { indexItemIncremental, scopedRecall, type Shelf } from './index.ts'
import { loadAgentManifest, roomHasCapability, type PracticeCapability } from './protocol.ts'
import {
  getGitCommitDiff as getGitCommitDiffIo,
  getGitHead as getGitHeadIo,
  gitCommitRecord as gitCommitRecordIo,
} from './record-io.ts'
import { normalizeWorkModality } from './relations.ts'
import { isManifestTrackedPath, refreshManifestEntries } from './spirit-record.ts'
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

// ── Per-room record writes awaiting the end-of-turn commit ──────────────────────────────────────
// Keyed by resolved record dir + room, so a commit for one room never picks up another room's files.
const pendingRoomWrites = new Map<string, Set<string>>()

function roomWritesKey(recordDir: string, room: string): string {
  return `${path.resolve(recordDir)}\u0000${room}`
}

function noteRoomWrite(recordDir: string, room: string, absFile: string): void {
  const rel = path.relative(path.resolve(recordDir), path.resolve(absFile)).split(path.sep).join('/')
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
 * Commit what turns in `room` wrote into the record (transcript lines, notes, and the shared record
 * files those tools appended to), as one commit, staging only those paths plus MANIFEST.json with
 * just their hashes refreshed. Fire-and-forget: never throws and never rejects. A failure is
 * counted by the git queue (`gitQueueStats`) and reported as one stderr line. A record directory
 * that is not a Git repository is left exactly as before. The commit message holds only the room id
 * and a fixed label, never conversation text.
 */
export function commitRoomMemory(recordDir: string, room: string): Promise<string | null> {
  const key = roomWritesKey(recordDir, room)
  const written = pendingRoomWrites.get(key)
  pendingRoomWrites.delete(key)
  if (!written || written.size === 0) return Promise.resolve(null)
  if (!fs.existsSync(path.join(recordDir, '.git'))) return Promise.resolve(null)
  const report = (err: unknown): null => {
    const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
    process.stderr.write(`[record] memory commit failed for room "${room}": ${detail}\n`)
    return null
  }
  try {
    const paths = [...written].filter((rel) => fs.existsSync(path.join(recordDir, rel))).sort()
    if (paths.length === 0) return Promise.resolve(null)
    if (refreshManifestEntries(recordDir, paths)) paths.push('MANIFEST.json')
    return gitCommitRecordAsync(recordDir, paths, `memory(${room}): private-room turn`, {}).catch(report)
  } catch (err) {
    return Promise.resolve(report(err))
  }
}

export function appendTranscriptTurn(opts: {
  recordDir: string
  room: RoomId
  scope: ScopeToken
  role: 'user' | 'assistant'
  text: string
  speaker?: string | null
  modelId?: string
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
    text: opts.text,
  }
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
  noteRoomWrite(opts.recordDir, opts.room, file)
  try {
    indexItemIncremental(
      {
        id: `room:${opts.room}:turn:${crypto.randomUUID().slice(0, 12)}`,
        shelf: 'rooms',
        kind: 'live_turn',
        title: `${opts.room} (${day})`,
        subtitle: null,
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
  fs.mkdirSync(newDir, { recursive: true })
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
  fs.writeFileSync(path.join(newDir, `${workId}.json`), `${JSON.stringify(workRecord, null, 2)}\n`, 'utf8')
  fs.appendFileSync(path.join(ctx.recordDir, 'works', 'works.jsonl'), `${JSON.stringify(workRecord)}\n`, 'utf8')
  appendReceipt(ctx.recordDir, { tool: 'make_work', room: ctx.room, workId, modality, telling })
  void gitCommitRecordAsync(
    ctx.recordDir,
    ['works/works.jsonl', `works/new/${workId}.json`],
    `work(${modality}): ${title.slice(0, 60)}`
  ).catch(() => {
    // Non-git temp record is fine
  })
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
