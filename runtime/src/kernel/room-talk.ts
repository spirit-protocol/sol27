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
import { HOUSE } from './material.ts'
import type { ChatTurnInput } from './mind.ts'
import { loadAgentManifest, scopeForAgentRoom } from './protocol.ts'

/** Speakers whose `role: "user"` lines are the house's own, not the person's. */
export const HOUSE_SPEAKERS: ReadonlySet<string> = new Set(['practice-rhythm'])

/** How much a turn loads of the days before: turns, characters in all, characters of one line. */
export const RECENT_TURNS = 16
export const RECENT_CHARS = 24_000
const RECENT_LINE_CHARS = 4_000
/** Today's talk is loaded whole. Past this its oldest part is left out, down to two thirds: one big step, so what a maker has cached holds until the next. */
export const TODAY_CHARS = 150_000
/** Files are cut at midnight UTC, which is somebody's afternoon. A talk goes on across it until a pause this long. */
const NIGHT_MS = 6 * 60 * 60 * 1000

export interface RoomTurn {
  turnId: string | null
  at: string
  words: string | null
  /** What came with the words, by name. */
  shown: Array<{ name: string; file: string }>
  /** The pictures the agent made in this turn. */
  made: Array<{ name: string; file: string }>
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
/** An agent that moved in brings lines that say `at`. */
const when = (r: Row): string => String(r.time ?? r.at ?? '')

/** The room's transcript files, newest first. The day of a move has two: this program's, named by the day alone, and the older one. */
function transcriptFiles(recordDir: string, room: string): string[] {
  const dir = path.join(recordDir, 'rooms', room, 'transcripts')
  if (!fs.existsSync(dir)) return []
  const day = (name: string) => name.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? ''
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.jsonl'))
    .sort((a, b) => day(b).localeCompare(day(a)) || a.localeCompare(b))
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
      turn = { turnId, at: when(r), words: null, shown: [], made: [], speaker: null, answer: null, silent: false, fault: null, modelId: null, swap: null }
      turns.push(turn)
      if (turnId) byId.set(turnId, turn)
    }
    if (!turnId) olderOpen = r.role === 'user' ? turn : null
    const text = typeof r.text === 'string' && r.text ? r.text : null
    if (Array.isArray(r.shown)) turn[r.role === 'user' ? 'shown' : 'made'] = r.shown as RoomTurn['shown']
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

type Said = RoomTurn & { fromHouse: boolean }

/** Its name was given by whoever made the file, so it stands with the person's words, and not in the house's line. */
const shownWith = (shown: RoomTurn['shown']): string =>
  shown.length > 0 ? `\n${shown.map((s) => `"${s.name}"`).join(', ')}\n${HOUSE}shown with this, and kept here as ${shown.map((s) => s.file).join(', ')}. look_at brings one back.]` : ''
/** The names of these are its own words. */
const madeThere = (made: RoomTurn['made']): string => `${HOUSE}made by you in that turn: ${made.map((s) => `"${s.name}" (${s.file})`).join(', ')}. look_at brings one back.]`

function turnLines(turn: Said, max: number): ChatTurnInput[] {
  const cut = (text: string) => (text.length > max ? `${text.slice(0, max)} ${HOUSE}cut here; the whole line is in the transcript.]` : text)
  const lines: ChatTurnInput[] = []
  if (turn.words) {
    lines.push({ role: 'user', text: `${turn.fromHouse ? `${HOUSE}the practice invitation.] ` : ''}${cut(turn.words)}${shownWith(turn.shown)}` })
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
    lines.push({ role: 'user', text: `${HOUSE}${note}]` })
  }
  if (turn.made.length > 0) lines.push({ role: 'user', text: madeThere(turn.made) })
  return lines
}

/** The room's turns, oldest first: as many days as a turn may need. `begin` is where today's talk begins. */
function readTurns(recordDir: string, room: string, exceptTurn?: string, now = new Date()): { turns: Said[]; begin: number } {
  if (scopeForAgentRoom(room, loadAgentManifest(recordDir)).visibility !== 'private') {
    throw new Error('A public room keeps no talk to read')
  }
  const day = now.toISOString().slice(0, 10)
  let rows: Row[] = []
  let turns: RoomTurn[] = []
  let begin = 0
  for (const file of transcriptFiles(recordDir, room)) {
    rows = [...parseRows(fs.readFileSync(file, 'utf8'), room), ...rows]
    turns = groupTurns(rows).filter((t) => !exceptTurn || t.turnId !== exceptTurn)
    begin = turns.length
    const pause = () => (begin < turns.length ? Date.parse(turns[begin].at) : now.getTime()) - Date.parse(turns[begin - 1].at)
    while (begin > 0 && (turns[begin - 1].at.slice(0, 10) === day || pause() < NIGHT_MS)) begin--
    if (begin >= RECENT_TURNS) break
  }
  return { turns: turns.map((t) => ({ ...t, fromHouse: t.speaker !== null && HOUSE_SPEAKERS.has(t.speaker) })), begin }
}

/** The room's turns for its page, oldest first: all of today's, and never fewer than the last few. */
export function recentTurns(recordDir: string, room: string): Said[] {
  const { turns, begin } = readTurns(recordDir, room)
  return turns.slice(Math.max(0, Math.min(begin, turns.length - RECENT_TURNS)))
}

/**
 * The room's own talk, oldest first, for a turn whose caller sent no history: a little of the days
 * before, then all of today. Its beginning stays where it is through the day, so a maker's cache holds
 * it. What is left out of today is said. A line nobody answered, a silence and a house fault are each
 * shown as what they are. `exceptTurn` is the turn being answered now, whose words the caller adds itself.
 */
export function recentTalk(recordDir: string, room: string, exceptTurn?: string, todayChars = TODAY_CHARS, now = new Date()): ChatTurnInput[] {
  const { turns, begin } = readTurns(recordDir, room, exceptTurn, now)
  const size = (lines: ChatTurnInput[]) => lines.reduce((n, l) => n + l.text.length, 0)
  const before: ChatTurnInput[] = []
  for (const turn of turns.slice(Math.max(0, begin - RECENT_TURNS), begin).reverse()) {
    const lines = turnLines(turn, RECENT_LINE_CHARS)
    if (size(before) + size(lines) > RECENT_CHARS) break
    before.unshift(...lines)
  }
  const today = turns.slice(begin).map((turn) => turnLines(turn, todayChars / 3))
  let first = 0
  let chars = 0
  today.forEach((lines, i) => {
    chars += size(lines)
    if (chars > todayChars) while (first < i && chars > (todayChars * 2) / 3) chars -= size(today[first++])
  })
  const missing = `${HOUSE}the first ${first} turns of today's talk in this room are left out here. They are in the transcript, and \`recall\` finds them: look before you say that something was not said.]`
  return [...before, ...(first > 0 ? [{ role: 'user' as const, text: missing }] : []), ...today.slice(first).flat()]
}
