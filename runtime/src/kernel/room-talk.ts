/**
 * What was said in a private room (`runtime/src/kernel/room-talk.ts`).
 *
 * The one reader of `rooms/<room>/transcripts/*.jsonl` as talk. Rows of one turn share a `turnId`:
 * the person's line (written before any model is called), then one line for what came of it: the
 * agent's words, the agent's silence, or a house fault (`role: "house"`, a fixed class, no words).
 * Older rows have no `turnId`, and an older house fault sits on the person's own line; both still read.
 */
import fs from 'node:fs'
import path from 'node:path'

export interface RoomTurn {
  turnId: string | null
  words: string | null
  speaker: string | null
  /** The agent's words, or null when it sent none. */
  answer: string | null
  silent: boolean
  /** Why the house failed the turn, while it is still unanswered. */
  fault: string | null
  modelId: string | null
  swap: { asked: string; spoke: string; reason: string } | null
}

type Row = Record<string, unknown>

/** The room's transcript files, newest day first. */
function transcriptFiles(recordDir: string, room: string): string[] {
  const dir = path.join(recordDir, 'rooms', room, 'transcripts')
  if (!fs.existsSync(dir)) return []
  const day = (name: string) => name.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? ''
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.jsonl'))
    .sort((a, b) => day(b).localeCompare(day(a)) || b.localeCompare(a))
    .map((n) => path.join(dir, n))
}

function parseRows(text: string): Row[] {
  const rows: Row[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as Row
      if (row && typeof row === 'object') rows.push(row)
    } catch {
      // a torn line was never a whole row
    }
  }
  return rows
}

function groupTurns(rows: Row[]): RoomTurn[] {
  const turns: RoomTurn[] = []
  const byId = new Map<string, RoomTurn>()
  let olderOpen: RoomTurn | null = null // the last person's line without a turnId, still waiting
  for (const r of rows) {
    const turnId = typeof r.turnId === 'string' ? r.turnId : null
    let turn = turnId ? byId.get(turnId) : r.role === 'user' ? undefined : olderOpen
    if (!turn) {
      turn = { turnId, words: null, speaker: null, answer: null, silent: false, fault: null, modelId: null, swap: null }
      turns.push(turn)
      if (turnId) byId.set(turnId, turn)
    }
    if (!turnId) olderOpen = r.role === 'user' ? turn : null
    const text = typeof r.text === 'string' && r.text ? r.text : null
    if (r.role === 'user') {
      turn.words = text
      turn.speaker = typeof r.speaker === 'string' ? r.speaker : null
    } else if (r.role === 'assistant') {
      turn.answer = text
      turn.silent = !text
      turn.fault = null
      turn.modelId = typeof r.modelId === 'string' ? r.modelId : null
      turn.swap = (r.swap as RoomTurn['swap']) ?? null
    }
    if (r.role !== 'assistant' && typeof r.houseFault === 'string') turn.fault = r.houseFault
  }
  return turns
}

/** The turn a client's `turnId` names in this room, or null when nothing of it was ever written. */
export function findTurn(recordDir: string, room: string, turnId: string): RoomTurn | null {
  const mark = JSON.stringify(turnId)
  const rows: Row[] = []
  for (const file of transcriptFiles(recordDir, room)) {
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes(mark)) rows.unshift(...parseRows(text).filter((r) => r.turnId === turnId))
  }
  return groupTurns(rows)[0] ?? null
}
