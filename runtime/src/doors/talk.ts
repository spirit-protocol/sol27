/**
 * The page to talk in, `/talk` at the brain (`runtime/src/doors/talk.ts`, `talk.html`).
 *
 * One page, two ways in. Without a key it is the public door for people: the visitor is a stranger. With
 * a key it is one private room, that one and no other. `npm run talk` makes a link that opens once, within
 * ten minutes; the page swaps it for a key that lasts thirty days in that browser. Both are signed with the
 * home's SOL27_ADMIN_TOKEN and written down nowhere: a new token ends them all.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import type http from 'node:http'
import path from 'node:path'
import { mayBeShown } from '../kernel/config.ts'
import type { OnText } from '../kernel/mind.ts'
import { isStudioRoomForAgent, resolveRoomSpecForAgent, type AgentManifest } from '../kernel/protocol.ts'
import { recentTurns } from '../kernel/room-talk.ts'
import { extractBearer, sendJson, timingSafeEq } from './http-helpers.ts'

export const PAGE_PATH = '/talk'
const LASTS = { link: 10 * 60, page: 30 * 24 * 3600 }
type Kind = keyof typeof LASTS
/** Whoever has a link could try tokens against it on their own machine, so it must be one nobody can guess. */
const SIGNING_MIN_LENGTH = 32

const seconds = () => Math.floor(Date.now() / 1000)
function signed(kind: Kind, room: string, until: number): string | null {
  const token = (process.env.SOL27_ADMIN_TOKEN || '').trim()
  if (token.length < SIGNING_MIN_LENGTH) return null
  const mac = crypto.createHmac('sha256', token).update(JSON.stringify(['sol27 talk', kind, room, until]))
  return `${room}.${until}.${mac.digest('base64url')}`
}

/** A key to one private room, or null when the home has no token to sign it with. */
export const roomKey = (kind: Kind, room: string): string | null => signed(kind, room, seconds() + LASTS[kind])

/** The private room this request holds a key to, or null. */
export function roomOfKey(kind: Kind, req: http.IncomingMessage, agent: AgentManifest): string | null {
  const key = extractBearer(req)
  const [room, until] = key.split('.')
  const good = Number(until) > seconds() && isStudioRoomForAgent(room, agent) ? signed(kind, room, Number(until)) : null
  return good && timingSafeEq(key, good) ? room : null
}

const opened = new Set<string>()
const started = seconds()
/** The page's key for a link, the first time only. One made before this brain started may have been opened then. */
export function openLink(req: http.IncomingMessage, agent: AgentManifest): string | null {
  const room = roomOfKey('link', req, agent)
  const link = extractBearer(req)
  if (!room || opened.has(link) || Number(link.split('.')[1]) - LASTS.link < started) return null
  opened.add(link)
  return roomKey('page', room)
}

/**
 * The page and its own code, and nothing from anywhere else. It holds no name: who lives here, it asks.
 * Any page may show it in a frame, as an agent's place does: there it is only ever the public door.
 */
export function sendPage(res: http.ServerResponse): void {
  const html = fs.readFileSync(path.join(import.meta.dirname, 'talk.html'), 'utf8')
  const hash = (tag: string) => `'sha256-${crypto.createHash('sha256').update(html.split(`<${tag}>`)[1].split(`</${tag}>`)[0]).digest('base64')}'`
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': `default-src 'none'; connect-src 'self'; img-src blob:; script-src ${hash('script')}; style-src ${hash('style')}; base-uri 'none'; form-action 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  })
  res.end(html)
}

/** What the page shows when a private room is opened: with whom, and what was said there last. */
export function roomForPage(recordDir: string, room: string, agent: AgentManifest): Record<string, unknown> {
  const { personName, label } = resolveRoomSpecForAgent(room, agent)
  const turns = recentTurns(recordDir, room).map((t) => ({ id: t.turnId, you: t.fromHouse ? null : t.words, shown: t.shown.map((s) => s.name), it: t.answer, made: t.made.map((m) => ({ file: m.file, label: m.name })), silent: t.silent }))
  return { ok: true, room, displayName: agent.displayName, with: personName ?? null, label, pictures: mayBeShown(), turns }
}

/** A picture of that room, for the page that holds its key: the page asks for it by the name the room gave it. */
export function sendPicture(res: http.ServerResponse, picture: { mediaType: string; bytes: Buffer }): void {
  res.writeHead(200, { 'Content-Type': picture.mediaType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(picture.bytes)
}

/** How often a line that has nothing to say yet is kept open: some fronts hang up on a silent one. */
const STILL_HERE_MS = 15_000
/** Where somebody is talked with. Other callers may name the same `Accept` and mean something else by it. */
const TALKS = new Set(['/talk/say', '/api/public/chat', '/api/owner/chat', '/api/studio/chat'])

/**
 * The answer to a caller who may want it in pieces (`Accept: text/event-stream`). `send` gives the one
 * that counts, with its status: as plain JSON when nothing went before it, and as the last event when
 * something did.
 *
 *   {"words":"The heron "}   the next words
 *   {"again":true}           what came so far was said on the way to a tool, and is not the answer
 *   {"status":200,...}       the end: what a plain request gets
 */
export function inPieces(req: http.IncomingMessage, res: http.ServerResponse, pathname: string, headers: Record<string, string>) {
  const wanted = req.method === 'POST' && TALKS.has(pathname) && String(req.headers.accept ?? '').includes('text/event-stream')
  const write = (text: string) => {
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', ...headers })
    }
    res.write(text)
  }
  const event = (e: Record<string, unknown>) => write(`data: ${JSON.stringify(e)}\n\n`)
  const still = wanted ? setInterval(() => write(':\n\n'), STILL_HERE_MS) : undefined
  res.once('close', () => clearInterval(still))
  return {
    onText: wanted ? ((words) => event(words === null ? { again: true } : { words })) satisfies OnText : undefined,
    send(status: number, body: Record<string, unknown>, more: Record<string, string> = {}): void {
      clearInterval(still)
      if (!res.headersSent) return sendJson(res, status, body, { ...headers, ...more })
      event({ status, ...body })
      res.end()
    },
  }
}
