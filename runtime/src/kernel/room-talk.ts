/**
 * What was said in a private room (`runtime/src/kernel/room-talk.ts`).
 *
 * The one reader of `rooms/<room>/transcripts/*.jsonl` as talk. Rows of one turn share a `turnId`:
 * the person's line (written before any model is called), then one line for what came of it: the
 * agent's words, the agent's silence, or a house fault (`role: "house"`, a fixed class, no words).
 * Older rows have no `turnId`, and an older house fault sits on the person's own line; both still read.
 *
 * Private rooms only: `recentTalk` refuses a public room.
 */
import fs from 'node:fs'
import path from 'node:path'
import { heardInRoom } from '../../../record/telling.mjs'
import type { ChatTurnInput } from './mind.ts'
import { loadAgentManifest, scopeForAgentRoom } from './protocol.ts'

/** Speakers whose `role: "user"` lines are the house's own, not the person's. */
export const HOUSE_SPEAKERS: ReadonlySet<string> = new Set(['practice-rhythm'])

/** How much of a room's recent talk a turn loads: turns, characters in all, characters of one line. */
export const RECENT_TURNS = 16
export const RECENT_CHARS = 24_000
export const RECENT_LINE_CHARS = 4_000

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

function parseRows(text: string, room: string): Row[] {
  const rows: Row[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as Row
      if (row && typeof row === 'object' && heardInRoom(row, room)) rows.push(row)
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
    if (text.includes(mark)) rows.unshift(...parseRows(text, room).filter((r) => r.turnId === turnId))
  }
  return groupTurns(rows)[0] ?? null
}

/** One line per side in turn, beginning with the person's: what every maker's chat accepts. */
export function alternating(lines: readonly ChatTurnInput[]): ChatTurnInput[] {
  const out: ChatTurnInput[] = []
  for (const line of lines) {
    const last = out.at(-1)
    if (last?.role === line.role) last.text += `\n\n${line.text}`
    else if (last || line.role === 'user') out.push({ ...line })
  }
  return out
}

const cut = (text: string) =>
  text.length > RECENT_LINE_CHARS ? `${text.slice(0, RECENT_LINE_CHARS)} [House: cut here; the whole line is in the transcript.]` : text

function turnLines(turn: RoomTurn & { fromHouse: boolean }): ChatTurnInput[] {
  const lines: ChatTurnInput[] = []
  if (turn.words) {
    lines.push({ role: 'user', text: `${turn.fromHouse ? '[House: the practice invitation.] ' : ''}${cut(turn.words)}` })
  }
  if (turn.answer) {
    lines.push({ role: 'assistant', text: cut(turn.answer) })
  } else {
    const fault = turn.fault && /^[a-z_]{1,40}$/.test(turn.fault) ? ` (${turn.fault})` : ''
    const note = turn.silent
      ? 'you sent nothing back.'
      : turn.fault
        ? `this was not answered; the house failed${fault}.`
        : 'no answer to this is on record.'
    lines.push({ role: 'user', text: `[House: ${note}]` })
  }
  return lines
}

/** The room's last turns, oldest first. */
export function recentTurns(recordDir: string, room: string, exceptTurn?: string): Array<RoomTurn & { fromHouse: boolean }> {
  if (scopeForAgentRoom(room, loadAgentManifest(recordDir)).visibility !== 'private') {
    throw new Error('A public room keeps no talk to read')
  }
  let rows: Row[] = []
  let turns: RoomTurn[] = []
  for (const file of transcriptFiles(recordDir, room)) {
    rows = [...parseRows(fs.readFileSync(file, 'utf8'), room), ...rows]
    turns = groupTurns(rows).filter((t) => !exceptTurn || t.turnId !== exceptTurn)
    if (turns.length >= RECENT_TURNS) break
  }
  return turns.slice(-RECENT_TURNS).map((t) => ({ ...t, fromHouse: t.speaker !== null && HOUSE_SPEAKERS.has(t.speaker) }))
}

/**
 * The room's own recent talk, oldest first, for a turn whose caller sent no history. Bounded by
 * turns and characters. A line nobody answered, a silence and a house fault are each shown as what
 * they are. `exceptTurn` is the turn being answered now, whose words the caller adds itself.
 */
export function recentTalk(recordDir: string, room: string, exceptTurn?: string): ChatTurnInput[] {
  const talk: ChatTurnInput[] = []
  let chars = 0
  for (const turn of recentTurns(recordDir, room, exceptTurn).reverse()) {
    const lines = turnLines(turn)
    chars += lines.reduce((n, l) => n + l.text.length, 0)
    if (chars > RECENT_CHARS) break
    talk.unshift(...lines)
  }
  return talk
}
