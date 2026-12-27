/**
 * A private room's long-term memory (`runtime/src/kernel/room-memory.ts`).
 *
 * `rooms/<room>/memory.jsonl` is append-only and written only by dreaming (`dreaming.ts`). Two
 * kinds of row:
 *
 *   - `memory`: `id`, `at`, `room`, `telling`, `written_by: "self"`, `ratified: false`, `topic`,
 *     `text`, `notes` (the note ids it rests on), optional `quote` + `quoteFrom`, optional
 *     `replaces` (ids of earlier memory rows it corrects or merges).
 *   - `passed`: `id`, `at`, `room`, `notes` (note ids looked at and not kept).
 *
 * A memory row is live while no row names it in `replaces`. A note is dealt with once its id is in
 * any `memory` or `passed` row. Nothing here writes; this module only reads and shapes.
 *
 * Dreamed rows are not ratified, and this change builds no way to ratify them: they load only into
 * their own private room, are recalled only in their own room, and never reach a public room.
 */
import fs from 'node:fs'
import path from 'node:path'
import { heardInRoom, keptForInRoom } from '../../../record/telling.mjs'
import type { IndexItem } from './index.ts'

export const MEMORY_FILE_NAME = 'memory.jsonl'
/** Recall kind of an indexed memory row. */
export const DREAMED_MEMORY_KIND = 'dreamed_memory'
/** The room's memory block is cut at about this many characters. */
export const MEMORY_BLOCK_MAX_CHARS = 6000

export interface MemoryRow {
  kind: 'memory'
  id: string
  at: string
  room: string
  telling: string
  written_by: 'self'
  ratified: boolean
  topic: string
  text: string
  notes: string[]
  quote?: string
  quoteFrom?: { file: string; time: string }
  replaces?: string[]
  /** A note it was filed from was written in a turn that had read words from outside. */
  heard_outside?: true
}

export interface PassedRow {
  kind: 'passed'
  id: string
  at: string
  room: string
  notes: string[]
}

export type RoomMemoryRow = MemoryRow | PassedRow

export function memoryFileRel(room: string): string {
  return `rooms/${room}/${MEMORY_FILE_NAME}`
}

export function memoryFilePath(recordDir: string, room: string): string {
  return path.join(recordDir, 'rooms', room, MEMORY_FILE_NAME)
}

/** The memory file exists but cannot be read (as opposed to absent, or with a torn line). */
export class RoomMemoryUnreadable extends Error {
  constructor(room: string, detail: string) {
    super(`rooms/${room}/${MEMORY_FILE_NAME} exists but cannot be read (${detail})`)
    this.name = 'RoomMemoryUnreadable'
  }
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

function shapeRow(raw: unknown, room: string): RoomMemoryRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id || typeof r.at !== 'string') return null
  if (typeof r.room === 'string' && r.room !== room) return null
  if (!isStringList(r.notes)) return null
  if (r.kind === 'passed') return { kind: 'passed', id: r.id, at: r.at, room, notes: r.notes }
  if (r.kind !== 'memory') return null
  if (typeof r.text !== 'string' || typeof r.topic !== 'string') return null
  const row: MemoryRow = {
    kind: 'memory',
    id: r.id,
    at: r.at,
    room,
    telling: keptForInRoom(r, room),
    written_by: 'self',
    // Anything but an explicit `true` is not ratified.
    ratified: r.ratified === true,
    topic: r.topic,
    text: r.text,
    notes: r.notes,
  }
  if (typeof r.quote === 'string') row.quote = r.quote
  const qf = r.quoteFrom as Record<string, unknown> | undefined
  if (qf && typeof qf === 'object' && typeof qf.file === 'string' && typeof qf.time === 'string') {
    row.quoteFrom = { file: qf.file, time: qf.time }
  }
  if (isStringList(r.replaces)) row.replaces = r.replaces
  if (r.heard_outside === true) row.heard_outside = true
  return row
}

/**
 * The room's memory rows in file order. A missing file is empty and a torn or foreign line is
 * skipped. A file that exists but cannot be read is empty too, unless `strict`, when it throws
 * `RoomMemoryUnreadable` (dreaming must not take an unreadable file for a room with no memory).
 */
export function readRoomMemory(recordDir: string, room: string, opts: { strict?: boolean } = {}): RoomMemoryRow[] {
  let text: string
  try {
    text = fs.readFileSync(memoryFilePath(recordDir, room), 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || !opts.strict) return []
    throw new RoomMemoryUnreadable(room, code ?? 'read failed')
  }
  const out: RoomMemoryRow[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const row = shapeRow(parsed, room)
    if (row) out.push(row)
  }
  return out
}

/** Memory rows of the room that no row names in `replaces`, in file order. */
export function liveMemoryRows(rows: readonly RoomMemoryRow[]): MemoryRow[] {
  const replaced = new Set<string>()
  for (const r of rows) if (r.kind === 'memory') for (const id of r.replaces ?? []) replaced.add(id)
  return rows.filter((r): r is MemoryRow => r.kind === 'memory' && !replaced.has(r.id) && heardInRoom(r, r.room))
}

/** Note ids named by any memory or passed row: out of the pile for good. */
export function dealtNoteIds(rows: readonly RoomMemoryRow[]): Set<string> {
  const out = new Set<string>()
  for (const r of rows) for (const id of r.notes) out.add(id)
  return out
}

const oneLine = (v: string) => v.replace(/\s+/g, ' ').trim()

const byNewest = (a: { at: string }, b: { at: string }) => b.at.localeCompare(a.at)

/**
 * The block a private room loads: its live memory rows grouped by topic, newest first, cut at
 * `maxChars` with a plain last line when anything was left out. Null when there is nothing to show.
 * Never call it for a public room.
 */
export function roomMemoryBlock(room: string, rows: readonly RoomMemoryRow[], maxChars = MEMORY_BLOCK_MAX_CHARS): string | null {
  const live = liveMemoryRows(rows).sort(byNewest)
  if (live.length === 0) return null
  const groups = new Map<string, { topic: string; rows: MemoryRow[] }>()
  for (const r of live) {
    const key = r.topic.trim().toLowerCase()
    let g = groups.get(key)
    if (!g) {
      g = { topic: r.topic.trim() || 'other', rows: [] }
      groups.set(key, g)
    }
    g.rows.push(r)
  }
  const heading =
    `## OWN FILED MEMORY (${room})\n` +
    'Your own notes from this room, filed while you dreamed. They are not yet ratified.'
  const more = 'More of what was filed in this room can be found with recall.'
  const lines: string[] = [heading]
  let size = heading.length
  let cut = false
  outer: for (const g of groups.values()) {
    const groupLines = [`### ${oneLine(g.topic)}`]
    for (const r of g.rows) {
      // One row, one line: a line break in a row must not pass for a heading of the block.
      groupLines.push(`- ${oneLine(r.text)}${r.quote ? ` ("${oneLine(r.quote)}")` : ''} (${oneLine(r.at).slice(0, 10)})`)
    }
    for (const [i, line] of groupLines.entries()) {
      // Room for this line, and for the last line should anything after it be left out.
      if (size + 1 + line.length + 1 + more.length > maxChars) {
        cut = true
        // A topic heading with none of its rows under it says nothing.
        if (i === 1) lines.pop()
        break outer
      }
      lines.push(line)
      size += 1 + line.length
    }
  }
  if (lines.length === 1) return null
  if (cut) lines.push(more)
  return lines.join('\n')
}

/** The recall item for a memory row, in the room it belongs to. */
export function memoryIndexItem(room: string, row: MemoryRow): IndexItem {
  return {
    id: memoryIndexId(room, row.id),
    shelf: 'rooms',
    kind: DREAMED_MEMORY_KIND,
    title: `${room} · filed memory · ${row.topic}`,
    subtitle: 'not yet ratified',
    date: row.at.slice(0, 10),
    telling: row.telling,
    source: memoryFileRel(room),
    body: row.quote ? `${row.text}\n\n"${row.quote}"` : row.text,
    meta_json: JSON.stringify({ ratified: false, room, memory_id: row.id, ...(row.heard_outside ? { heard_outside: true } : {}) }),
  }
}

export function memoryIndexId(room: string, rowId: string): string {
  return `room:${room}:mem:${rowId}`
}

/**
 * True when a dreamed memory item belongs to `room` on every count: its id, its source file, its
 * kind and the room in its metadata all agree. An item that disagrees with itself is nobody's.
 */
export function dreamedItemBelongsTo(
  item: { id?: unknown; kind?: unknown; source?: unknown },
  meta: Record<string, unknown> | null,
  room: string
): boolean {
  return (
    item.kind === DREAMED_MEMORY_KIND &&
    typeof item.id === 'string' &&
    item.id.startsWith(`room:${room}:mem:`) &&
    item.source === memoryFileRel(room) &&
    meta?.room === room
  )
}

const MEMORY_SOURCE_RE = /^rooms\/[^/]+\/memory\.jsonl$/

/** True when an index row (or recall hit) is a dreamed memory row, by kind, source or id. */
export function isDreamedMemoryItem(item: { id?: unknown; kind?: unknown; source?: unknown }): boolean {
  return (
    item.kind === DREAMED_MEMORY_KIND ||
    (typeof item.source === 'string' && MEMORY_SOURCE_RE.test(item.source)) ||
    (typeof item.id === 'string' && /^room:[^:]+:mem:/.test(item.id))
  )
}
