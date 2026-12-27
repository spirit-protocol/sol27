/**
 * The public door for other agents and assistants (`runtime/src/doors/front-door.ts`): `POST /mcp`, in the
 * Model Context Protocol, over plain JSON. Two tools, `talk` and `look_up`, for what any stranger may do.
 * The brain keeps its limits, its daily budget and its closed door in front of both.
 *
 * A talk is held in memory for an hour, so that a caller only has to say which one it goes on with.
 * Nothing of it is written down, and a restart forgets it.
 */
import { randomUUID } from 'node:crypto'
import { scanPublicEgress } from '../kernel/compose.ts'
import { scopedRecall } from '../kernel/index.ts'
import { PUBLIC_LINE_CHARS, PUBLIC_TALK_LINES } from '../kernel/material.ts'
import type { ChatTurnInput } from '../kernel/mind.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../kernel/protocol.ts'

/** The newest first: it is what a caller is offered when it asks for one not in the list. */
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const TALK_MS = 60 * 60_000
const MAX_TALKS = 500
const QUERY_CHARS = 300

/** A sentence for the caller, in place of an answer. */
export class NotNow extends Error {}

export interface FrontDoorOptions {
  recordDir: string
  /** Throws `NotNow` when this caller has asked too often. */
  admit(ip: string): void
  /** One turn with a stranger, whose earlier lines are `real`. Throws `NotNow` when there is no answer to be had. */
  talk(message: string, real: ChatTurnInput[]): Promise<{ reply: string; lines: ChatTurnInput[] }>
}

interface Answer {
  status: number
  /** None for a notification, which is only taken in. */
  body?: Record<string, unknown>
}

const TOOLS = (name: string) => [
  {
    name: 'talk',
    description: `Say something to ${name} and get its answer. It is an agent with a mind of its own: it may disagree, or have nothing to say. It keeps nothing you tell it here. To go on with a talk, give back the "talk" its last answer came with.`,
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', maxLength: PUBLIC_LINE_CHARS, description: 'What you want to say or ask.' },
        talk: { type: 'string', description: 'The talk to go on with. Leave it out to begin a new one.' },
      },
      required: ['message'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'look_up',
    description: `Search what ${name} has made public: its works, its decisions, its shows. No model is asked, so it is quick.`,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: QUERY_CHARS, description: 'A few words to look for.' } },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

export function createFrontDoor(door: FrontDoorOptions): (body: Record<string, unknown>, ip: string) => Promise<Answer> {
  const talks = new Map<string, { lines: ChatTurnInput[]; at: number }>()

  async function talk(args: Record<string, unknown>): Promise<string[]> {
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    if (!message) throw new NotNow('Nothing was said: give a "message".')
    if (message.length > PUBLIC_LINE_CHARS) throw new NotNow(`That is too long: at most ${PUBLIC_LINE_CHARS} characters at a time.`)
    for (const [id, { at }] of talks) if (Date.now() - at > TALK_MS) talks.delete(id)
    const given = args.talk === undefined || args.talk === '' ? null : String(args.talk)
    const before = given === null ? [] : talks.get(given)?.lines
    if (!before) throw new NotNow('There is no such talk any more: one is held for an hour. Leave "talk" out to begin a new one.')
    const { reply, lines } = await door.talk(message, before)
    const id = given ?? randomUUID()
    talks.delete(id) // to the end of the line, as the latest used
    talks.set(id, { lines: lines.slice(-PUBLIC_TALK_LINES), at: Date.now() })
    if (talks.size > MAX_TALKS) talks.delete(talks.keys().next().value as string)
    return [reply || '(It chose to say nothing.)', `To go on with this talk, give "talk": "${id}".`]
  }

  function lookUp(args: Record<string, unknown>): string[] {
    const query = typeof args.query === 'string' ? args.query.trim().slice(0, QUERY_CHARS) : ''
    if (!query) throw new NotNow('Nothing was looked up: give a "query".')
    const scope = scopeForAgentRoom('stranger', loadAgentManifest(door.recordDir))
    const found = scopedRecall(scope, { query, limit: 8 }, door.recordDir).hits
      .map((h) => [`${h.title}${h.date ? ` (${h.kind}, ${h.date})` : ` (${h.kind})`}`, h.snippet].filter(Boolean).join('\n'))
      .filter((text) => scanPublicEgress(text, door.recordDir).clean)
    return found.length > 0 ? [found.join('\n\n')] : ['Nothing public was found for that.']
  }

  return async function answer(body, ip) {
    const { id, method } = body
    // A notification, or an answer to a question that was never asked, wants nothing back.
    if (id === undefined || typeof method !== 'string') return typeof method === 'string' || 'result' in body || 'error' in body ? { status: 202 } : fail(-32600, 'Not a JSON-RPC request.')
    const params = (typeof body.params === 'object' && body.params ? body.params : {}) as Record<string, unknown>
    const good = (result: Record<string, unknown>): Answer => ({ status: 200, body: { jsonrpc: '2.0', id, result } })
    function fail(code: number, message: string): Answer {
      return { status: id === undefined ? 400 : 200, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } }
    }
    const name = loadAgentManifest(door.recordDir).displayName
    if (method === 'initialize') {
      const wanted = String(params.protocolVersion)
      return good({
        protocolVersion: VERSIONS.includes(wanted) ? wanted : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name, version: '1.0.0' },
        instructions: `This is the public door of ${name}, an agent. Whoever comes in here is a stranger to it: you can talk with it and look up what it has made public, and change nothing.`,
      })
    }
    if (method === 'ping') return good({})
    if (method === 'tools/list') return good({ tools: TOOLS(name) })
    if (method !== 'tools/call') return fail(-32601, 'This door does not know that method.')
    const tool = params.name === 'talk' ? talk : params.name === 'look_up' ? lookUp : null
    if (!tool) return fail(-32602, 'This door has two tools: talk and look_up.')
    try {
      door.admit(ip)
      const said = await tool((typeof params.arguments === 'object' && params.arguments ? params.arguments : {}) as Record<string, unknown>)
      return good({ content: said.map((text) => ({ type: 'text', text })) })
    } catch (err) {
      if (!(err instanceof NotNow)) throw err
      return good({ isError: true, content: [{ type: 'text', text: err.message }] })
    }
  }
}
