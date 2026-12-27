/**
 * Tools from MCP servers (`runtime/src/kernel/mcp.ts`), written for the owner in `docs/tools.md`.
 *
 * `<home>/mcp.json` names the servers of ONE agent and each tool its owner has allowed. This file is
 * loaded only when that one exists, and the client library only when a tool is allowed. A server is a
 * stranger: nothing it does stops the agent from waking, and nothing it says reaches a log. A tool is
 * the agent's only while its description and input are the ones the owner allowed: that is looked at
 * when the server starts and again before every call.
 */
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Client, Tool } from '@modelcontextprotocol/client'
import { addTool, TOOL_LIMIT_MS } from './addons.ts'
import { acquireFileLockSync } from './file-lock.ts'
import { holdsASecretValue, HouseError, MCP_FILE, SECRETS_FILE, writeFileAtomic, type HouseView } from './house.ts'
import { getStudioRoomIds, loadAgentManifest, standsAsOwner } from './protocol.ts'
import { isStopped } from './stop.ts'
import { HOUSE_TOOLS, onTheWay, type ToolOutcome } from './tools.ts'

export const KINDS = ['read', 'write', 'ask'] as const
export type Kind = (typeof KINDS)[number]
export interface ServerEntry {
  command?: string
  args?: string[]
  /** What the program finds in its environment: NAME, and the name in secrets.env that holds its value. */
  env?: Record<string, string>
  url?: string
  /** A header's value, with the name of the secret where the secret goes. */
  headers?: Record<string, string>
  /** The private rooms that get its tools. Left out: its studio and the rooms of its owners. */
  rooms?: string[]
  tools?: Record<string, { as: Kind; seen: string }>
}

/** How long a server may take to start and say what it has, and how long a turn waits for one that is starting. A test makes them shorter. */
export const limits = { startMs: 30_000, turnMs: 5_000 }
const TICK_MS = 60_000
const TRY_AGAIN_MS = 5 * 60_000
const DAY_MS = 24 * 60 * 60_000
const MAX = { description: 1_000, schema: 10_000, words: 40_000, ask: 8_000, asks: 50, pictures: 4, picture: 4_000_000, answer: 10_000_000 }

/** The same text for the same value, whatever the order of its keys. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v))
/** On one line, without the characters that hide or move text. */
const plain = (text: string, max: number): string => {
  const line = text.replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\s]+/gu, ' ').trim()
  return line.length > max ? `${line.slice(0, max)} [cut here]` : line
}
/** JSON for the owner to read: a character that cannot be seen is written out. */
export const visible = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(/[^\n\P{C}]/gu, (c) => [...Array(c.length)].map((_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))

// ── mcp.json ────────────────────────────────────────────────────────────────────────────────────

const secretPrefix = (server: string) => `MCP_${server.toUpperCase()}_`
const SECRET_NAME = /MCP_[A-Z0-9_]+/g
const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

/** The servers mcp.json names. Throws one plain sentence when it cannot be used. */
export function readServers(home: string): Record<string, ServerEntry> {
  let raw: unknown
  const text = fs.readFileSync(path.join(home, MCP_FILE), 'utf8')
  if (holdsASecretValue(home, text)) throw new HouseError(`${MCP_FILE} holds a value from ${SECRETS_FILE}. Write the name of the secret there instead.`)
  try {
    raw = JSON.parse(text)
  } catch {
    throw new HouseError(`${MCP_FILE} is not valid JSON.`)
  }
  if (!isMap(raw) || !isMap(raw.servers)) throw new HouseError(`${MCP_FILE} must hold { "servers": { ... } }.`)
  return raw.servers as unknown as Record<string, ServerEntry>
}

/** Why a server cannot be used as it is written down, or null. */
export function entryProblem(name: string, e: ServerEntry, recordDir: string): string | null {
  if (!/^[a-z][a-z0-9]{0,29}$/.test(name)) return 'the name of a server is lower-case letters and digits'
  if (!isMap(e) || (typeof e.command === 'string') === (typeof e.url === 'string')) return 'it needs either a "command" or a "url"'
  if (e.args !== undefined && !isTexts(e.args)) return '"args" must be a list of texts'
  const named = Object.entries((e.url ? e.headers : e.env) ?? {})
  if (e.url ? e.env : e.headers) return e.url ? '"env" is for a "command"; for a "url" use "headers"' : '"headers" are for a "url"; for a "command" use "env"'
  for (const [key, value] of named) {
    const secrets = typeof value === 'string' ? (value.match(SECRET_NAME) ?? []) : []
    if (secrets.length === 0 || (!e.url && secrets[0] !== value) || !secrets.every((s) => s.startsWith(secretPrefix(name)) && s.length > secretPrefix(name).length)) {
      return `"${key}" must give the name of a secret in ${SECRETS_FILE} that begins with ${secretPrefix(name)}, never the value itself`
    }
  }
  if (e.url) {
    const url = URL.parse(e.url)
    const here = url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (!url || !(url.protocol === 'https:' || (here && url.protocol === 'http:'))) return 'its "url" must begin with https:// (http:// is for this machine only)'
    if (url.username || url.password || url.search || url.hash) return 'its "url" may hold no password, ? or #; a key goes in "headers"'
  }
  const rooms = getStudioRoomIds(loadAgentManifest(recordDir))
  if (e.rooms !== undefined && (!isTexts(e.rooms) || e.rooms.length === 0 || e.rooms.some((r) => !rooms.includes(r)))) return `"rooms" may name only its private rooms: ${rooms.join(', ')}. Leave it out for the studio and its owners`
  if (e.tools !== undefined && !(isMap(e.tools) && Object.values(e.tools).every((t) => isMap(t) && KINDS.includes(t.as as Kind) && typeof t.seen === 'string'))) {
    return 'leave its "tools" out: npm run tools -- allow writes them'
  }
  return null
}

/** The rooms that get a server's tools. */
export function roomsOf(e: ServerEntry, recordDir: string): string[] {
  if (e.rooms) return e.rooms
  const agent = loadAgentManifest(recordDir)
  const owners = agent.personRooms.filter((p) => standsAsOwner(p) && /^(owner|co[-_ ]?creator)$/i.test(p.role.trim())).map((p) => p.id)
  return getStudioRoomIds(agent).filter((room) => room === 'studio' || owners.includes(room))
}

/** What the agent is told of a tool, and what of it cannot be given to an agent. */
export function describe(server: string, tool: Tool): { seen: string; words: string; schema: Record<string, unknown>; problem: string | null } {
  const seen = createHash('sha256').update(canonical([tool.description ?? '', tool.inputSchema])).digest('hex').slice(0, 32)
  const { $schema: _, ...input } = tool.inputSchema as Record<string, unknown>
  const schema = JSON.parse(JSON.stringify(input), (k, v) => (typeof v === 'string' && (k === 'description' || k === 'title') ? plain(v, 300) : v))
  // Some makers refuse a whole turn over one such tool.
  const fits =
    JSON.stringify(schema).length <= MAX.schema && !schema.anyOf && !schema.oneOf && !schema.allOf && Object.keys(schema.properties ?? {}).every((k) => /^[\w.-]{1,64}$/.test(k))
  return { seen, schema, words: plain(tool.description ?? '', MAX.description) || '(It says nothing.)', problem: fits ? null : 'its input is too large or of a shape that not every model takes' }
}

// ── Reaching a server ───────────────────────────────────────────────────────────────────────────

export interface Link {
  client: Client
  tools: Tool[]
  /** Take the server's own secrets out of a text. */
  hide(text: string): string
  close(): Promise<void>
}

/** The programs that run now: they end with this process, whatever ends it. */
const running = new Set<number>()
process.on('exit', () => {
  for (const pid of running) try { process.kill(pid, 'SIGKILL') } catch { /* it has ended */ }
})

/** A failure in one plain sentence of ours: what a server or a library says may hold a secret. */
export function reason(err: unknown): string {
  if (err instanceof HouseError) return err.message
  const { code, name, status, data } = err as { code?: unknown; name?: string; status?: unknown; data?: { status?: unknown } }
  const http = Number(status ?? data?.status) || 0
  if (code === 'ENOENT') return 'its program was not found'
  if (code === 'ERR_MODULE_NOT_FOUND') {
    const { dependencies } = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../../package.json'), 'utf8'))
    const wanted = '@modelcontextprotocol/client'
    return `the library for it is not installed. Run npm ci, or in a home that runs an installed release: npm install --prefix <home> ${wanted}@${dependencies[wanted]}`
  }
  if (http === 401 || http === 403 || name === 'UnauthorizedError') return 'it did not accept its key'
  if (http) return `it answered with the HTTP status ${http}`
  if (code === 'REQUEST_TIMEOUT' || name === 'TimeoutError' || name === 'AbortError') return 'it did not answer in time'
  return 'it could not be reached, or ended by itself'
}

/** Start or call a server and ask what it has. `onEnd` is called when it is gone; `onStderr` gets the last a program wrote. */
export async function connect(home: string, name: string, e: ServerEntry, onEnd = () => {}, onStderr = (_: string) => {}): Promise<Link> {
  const used = new Set<string>()
  const secret = (key: string): string => {
    const value = process.env[key]
    if (!value) throw new HouseError(`${key} is not in ${SECRETS_FILE}`)
    if (value.length >= 8) used.add(value)
    return value
  }
  const filled = Object.fromEntries(Object.entries((e.url ? e.headers : e.env) ?? {}).map(([k, v]) => [k, v.replace(SECRET_NAME, secret)]))
  const hide = (text: string) => [...used].reduce((t, s) => t.replaceAll(s, '[a secret]'), text)

  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
  const { StdioClientTransport, DEFAULT_INHERITED_ENV_VARS } = await import('@modelcontextprotocol/client/stdio')
  class Program extends StdioClientTransport {
    override async start(): Promise<void> {
      await super.start()
      const pid = this.pid as number
      running.add(pid)
      this.stderr?.on('end', () => running.delete(pid))
    }
  }
  const limit = AbortSignal.timeout(limits.startMs)
  const begin = async (mode: 'auto' | 'legacy'): Promise<Link> => {
    const client = new Client({ name: 'sol27', version: '1' }, {
      versionNegotiation: { mode, probe: { timeoutMs: limits.startMs / (e.url ? 2 : 6) } },
      logger: {},
      // What it returns is only ever read as words, so it is not checked against a schema of its own making.
      jsonSchemaValidator: { getValidator: <T>() => (input: unknown) => ({ valid: true as const, data: input as T, errorMessage: undefined }) },
    })
    client.onclose = onEnd
    const folder = path.join(home, 'mcp', name)
    if (!e.url) fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const program = e.url ? null : new Program({
      command: e.command as string,
      args: e.args,
      cwd: folder,
      // The library would add the owner's own name and shell; an undefined value keeps them out.
      env: { ...Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((n) => [n, undefined])), ...filled, PATH: process.env.PATH, HOME: folder } as Record<string, string>,
      stderr: 'pipe',
    })
    const site = e.url ? new StreamableHTTPClientTransport(new URL(e.url), { requestInit: { headers: filled }, fetch: async (...a) => capped(await fetch(...a)) }) : null
    let wrote = ''
    program?.stderr?.on('data', (d) => onStderr(hide((wrote = (wrote + d).slice(-20_000))).slice(-1_000)))
    const close = async () => {
      // A server on the web is told that the talk is over, if it listens.
      await Promise.race([site?.terminateSession().catch(() => {}), new Promise((r) => setTimeout(r, 2_000).unref())])
      await client.close().catch(() => {})
    }
    try {
      const within = { signal: limit, timeout: limits.startMs }
      await client.connect((program ?? site)!, within)
      const { tools } = await client.listTools(undefined, within)
      return { client, tools, hide, close }
    } catch (err) {
      await close()
      throw err
    }
  }
  try {
    return await begin('auto')
  } catch (err) {
    // An old program may end when it is asked in the new way. Asked in the old way, it answers.
    if (e.url || limit.aborted || (err as { code?: unknown }).code === 'ENOENT') throw err
    return begin('legacy')
  }
}

/** An answer that ends with an error when it goes on without end. */
function capped(res: Response): Response {
  let bytes = 0
  const count = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      bytes += chunk.byteLength
      if (bytes > MAX.answer) out.error(new HouseError('its answer was too large'))
      else out.enqueue(chunk)
    },
  })
  return res.ok && res.body ? new Response(res.body.pipeThrough(count), res) : res
}

const PICTURES: Array<[string, string]> = [['iVBORw0KGgo', 'image/png'], ['/9j/', 'image/jpeg'], ['R0lGOD', 'image/gif'], ['UklGR', 'image/webp']]

/** The name a server's tool has for the agent. */
const nameOf = (server: string, tool: string): string => `${server}_${tool.toLowerCase().replace(/[^a-z0-9]/g, '_')}`.slice(0, 64)

/** What a tool brought back, as words and pictures. */
function brought(result: Awaited<ReturnType<Client['callTool']>>, server: string, hide: Link['hide']): ToolOutcome {
  const words: string[] = []
  const images: NonNullable<ToolOutcome['images']> = []
  for (const part of result.content ?? []) {
    if (part.type === 'text') words.push(part.text)
    else if (part.type === 'resource' && 'text' in part.resource) words.push(`${part.resource.uri}:\n${part.resource.text}`)
    else if (part.type === 'resource_link') words.push(`[A link: ${part.name}, ${part.uri}]`)
    else if (part.type === 'image') {
      // The kind is read from the picture itself: a maker refuses the whole turn over a wrong one.
      const mediaType = PICTURES.find(([start]) => part.data.startsWith(start))?.[1]
      if (mediaType && images.length < MAX.pictures && part.data.length <= MAX.picture && /^[\w+/]+=*$/.test(part.data)) images.push({ label: `a picture from ${server}`, mediaType, data: part.data })
      else words.push('[A picture that cannot be shown.]')
    } else words.push(part.type === 'audio' ? '[A sound, which cannot be passed on.]' : '[Something that cannot be passed on.]')
  }
  // Most servers say the same again as data.
  const data = result.structuredContent === undefined ? '' : JSON.stringify(result.structuredContent)
  if (data && !words.some((w) => w.replace(/\s/g, '') === data.replace(/\s/g, ''))) words.push(data)
  const all = hide(words.join('\n')) || 'It brought nothing back.'
  return { ok: result.isError !== true, summary: all.length > MAX.words ? `${all.slice(0, MAX.words)}\n[Cut here: it was ${all.length} characters.]` : all, images }
}

// ── Calls that wait for the owner's yes ─────────────────────────────────────────────────────────

export interface Ask {
  id: string
  at: string
  room: string
  server: string
  tool: string
  seen: string
  input: Record<string, unknown>
  answer?: 'yes' | 'no'
  answeredAt?: string
}

/** The calls that wait, and those answered less than a day ago. */
export function readAsks(home: string): Ask[] {
  const file = path.join(home, 'mcp', 'asks.json')
  if (!fs.existsSync(file)) return []
  const asks = JSON.parse(fs.readFileSync(file, 'utf8')) as Ask[]
  return asks.filter((a) => !a.answer || Math.abs(Date.now() - Date.parse(a.answeredAt ?? '')) < DAY_MS)
}

/** Read them, let `change` change them, and write them back, with nobody else in between. */
export function changeAsks<T>(home: string, change: (asks: Ask[]) => T): T {
  fs.mkdirSync(path.join(home, 'mcp'), { recursive: true, mode: 0o700 })
  const lock = acquireFileLockSync(path.join(home, 'mcp', '.asks.lock'), 3_000)
  if (!lock) throw new HouseError('The list of calls that wait is being written by somebody else. Try again.')
  try {
    const asks = readAsks(home)
    const out = change(asks)
    writeFileAtomic(path.join(home, 'mcp', 'asks.json'), `${JSON.stringify(asks, null, 2)}\n`, 0o600)
    return out
  } finally {
    lock.release()
  }
}

/** Null when the owner has said yes to exactly this call; that yes is then used up. Else what to tell the agent. */
function askFirst(home: string, call: Omit<Ask, 'id' | 'at'>): string | null {
  if (JSON.stringify(call.input).length > MAX.ask) return 'The call was not made: its input is too long for your owner to read. Make it shorter.'
  const same = (a: Ask) => canonical([a.room, a.server, a.tool, a.seen, a.input]) === canonical([call.room, call.server, call.tool, call.seen, call.input])
  return changeAsks(home, (asks) => {
    const old = asks.find(same)
    if (old?.answer === 'yes') {
      asks.splice(asks.indexOf(old), 1)
      return null
    }
    if (old?.answer === 'no') return 'The call was not made: your owner has said no to it.'
    if (!old && asks.filter((a) => !a.answer).length >= MAX.asks) return `The call was not made: ${MAX.asks} others already wait for your owner.`
    const id = old?.id ?? randomBytes(3).toString('hex')
    if (!old) asks.push({ id, at: new Date().toISOString(), ...call })
    return `The call was not made yet. Your owner was asked, and can answer with: npm run tools -- yes ${id}. After a yes, make exactly the same call again, in this room.`
  })
}

/** The calls the owner has said yes to in this room: its earlier turn wrote them, and this one has to find them again. */
function saidYes(home: string, server: string, tool: string, room: string): string {
  return readAsks(home)
    .filter((a) => a.answer === 'yes' && a.server === server && a.tool === tool && a.room === room)
    .map((a) => ` Your owner has said yes, for one call, to exactly this input: ${JSON.stringify(a.input)}`)
    .join('')
}

// ── The servers of a running agent ──────────────────────────────────────────────────────────────

interface Server {
  name: string
  entry: ServerEntry
  link: Link | null
  /** The names its tools have for the agent. */
  given: string[]
  problems: string[]
  tryAt: number
  /** Settles when it has answered or failed for the first time. */
  first: Promise<void> | null
}

export class McpTools {
  /** Settles when every server has answered or failed, for the first time. */
  readonly ready: Promise<void>
  private readonly home: string
  private readonly recordDir: string
  private readonly servers = new Map<string, Server>()
  private readonly timer: ReturnType<typeof setInterval>
  private problem: string | null = null
  private looking: Promise<void> | null = null
  private closed = false

  constructor(house: HouseView) {
    this.home = house.dir
    this.recordDir = house.paths.record
    this.ready = this.look()
    this.timer = setInterval(() => void this.look(), TICK_MS)
    this.timer.unref()
    onTheWay.look = this.notReady
  }

  /** For an authenticated `/health`. */
  report(): Record<string, unknown> {
    const servers = [...this.servers.values()].map((s) => ({ name: s.name, up: s.link !== null, tools: s.given.length, problems: s.problems }))
    let waiting: number | null = null
    try {
      waiting = readAsks(this.home).filter((a) => !a.answer).length
    } catch { /* null says that they cannot be read */ }
    return { problem: this.problem, servers, waitingForYes: waiting }
  }

  async close(): Promise<void> {
    this.closed = true
    if (onTheWay.look === this.notReady) onTheWay.look = null
    clearInterval(this.timer)
    await Promise.all([...this.servers.values()].map((s) => this.end(s)))
  }

  /** For a turn that begins in `room`: wait a little for a server that is only starting, then say whose tools are not there. */
  private readonly notReady = async (room: string, signal?: AbortSignal): Promise<string> => {
    const missing = () => [...this.servers.values()].filter((s) => !s.link && entryProblem(s.name, s.entry, this.recordDir) === null && roomsOf(s.entry, this.recordDir).includes(room))
    const starting = Promise.all(missing().map((s) => s.first))
    const enough = AbortSignal.any([AbortSignal.timeout(limits.turnMs), ...(signal ? [signal] : [])])
    await Promise.race([starting, new Promise((done) => enough.addEventListener('abort', done, { once: true }))])
    signal?.throwIfAborted()
    const names = missing().flatMap((s) => Object.keys(s.entry.tools ?? {}).map((tool) => nameOf(s.name, tool)))
    return names.length > 0 ? `House: not ready now, so you cannot use: ${names.join(', ')}. The house goes on trying, and a later turn may have ${names.length > 1 ? 'them' : 'it'}.` : ''
  }

  /** Make what runs match mcp.json and the stop. Once a minute, so a change there needs no restart. */
  look(now = Date.now()): Promise<void> {
    return (this.looking ??= this.lookNow(now).finally(() => (this.looking = null)))
  }

  private async lookNow(now: number): Promise<void> {
    if (this.closed) return
    let wanted: Record<string, ServerEntry> = {}
    const before = this.problem
    this.problem = null
    try {
      if (!isStopped(this.recordDir)) wanted = readServers(this.home)
    } catch (err) {
      this.problem = err instanceof HouseError ? err.message : `${MCP_FILE} cannot be read.`
      if (this.problem !== before) console.error(`[mcp] No tools from servers: ${this.problem}`)
    }
    for (const s of this.servers.values()) {
      if (canonical(wanted[s.name]) === canonical(s.entry)) continue
      this.servers.delete(s.name)
      await this.end(s)
    }
    await Promise.all(Object.entries(wanted).map(async ([name, entry]) => {
      if (!Object.keys(entry?.tools ?? {}).length) return
      const s = this.servers.get(name) ?? { name, entry, link: null, given: [], problems: [], tryAt: 0, first: null }
      this.servers.set(name, s)
      if (s.link || now < s.tryAt) return
      const begun = this.begin(s, now)
      s.first ??= begun
      await begun
    }))
  }

  private async begin(s: Server, now: number): Promise<void> {
    const before = s.problems.join()
    s.problems = []
    try {
      const wrong = entryProblem(s.name, s.entry, this.recordDir)
      if (wrong) throw new HouseError(wrong)
      const link = await connect(this.home, s.name, s.entry, () => {
        if (!s.link) return
        this.take(s)
        this.tell(s, 'it ended, and is started again within a minute')
      })
      if (this.closed) return void (await link.close())
      s.link = link
      for (const [tool, allowed] of Object.entries(s.entry.tools ?? {})) {
        const why = this.give(s, link, tool, allowed)
        if (why) s.problems.push(why)
      }
    } catch (err) {
      s.tryAt = now + TRY_AGAIN_MS
      s.problems.push(`it is not used: ${reason(err)}`)
    }
    if (s.problems.join() !== before) for (const p of s.problems) console.error(`[mcp] ${s.name}: ${p}`)
  }

  /** Give the agent one tool, or say why not. */
  private give(s: Server, link: Link, tool: string, { as, seen }: { as: Kind; seen: string }): string | null {
    const found = link.tools.find((t) => t.name === tool)
    if (!found) return `the agent does not have ${tool}: the server has no such tool`
    const { words, schema, problem, seen: now } = describe(s.name, found)
    if (now !== seen) return changed(s.name, tool)
    if (problem) return `the agent does not have ${tool}: ${problem}`
    const name = nameOf(s.name, tool)
    const how = { read: '', write: ' It changes or sends something.', ask: ' Each call waits for the yes of your owner.' }[as]
    try {
      addTool(`MCP ${s.name}`, {
        name,
        description: `A tool of the server "${s.name}".${how} The server's own words on it, not your owner's: "${words}"`,
        more: as === 'ask' ? (room) => saidYes(this.home, s.name, tool, room) : undefined,
        input_schema: schema,
        rooms: roomsOf(s.entry, this.recordDir),
        // A call the owner has read may go out even after outside words.
        sends: as === 'write',
        run: (input, { room, signal }) => this.call(s, link, name, { room, server: s.name, tool, seen, input }, as, signal),
      }, this.recordDir)
    } catch (err) {
      return `the agent does not have ${tool}: ${(err as Error).message}`
    }
    s.given.push(name)
    return null
  }

  private async call(s: Server, link: Link, name: string, call: Omit<Ask, 'id' | 'at'>, as: Kind, signal: AbortSignal): Promise<ToolOutcome> {
    /** The house's own words, so not material. */
    const refuse = (summary: string): ToolOutcome => ({ ok: false, summary, outside: false })
    const within = { signal, timeout: TOOL_LIMIT_MS }
    try {
      const allowed = readServers(this.home)[s.name]?.tools?.[call.tool]
      if (allowed?.as !== as || allowed.seen !== call.seen) return refuse(`${name} was not used: your owner has changed what you may use.`)
      const { tools } = await link.client.listTools(undefined, { ...within, cacheMode: 'refresh' })
      const found = tools.find((t) => t.name === call.tool)
      if (!found || describe(s.name, found).seen !== call.seen) {
        this.take(s, name)
        this.tell(s, changed(s.name, call.tool))
        return refuse(`${name} was not used: its server has changed it since your owner allowed it. Your owner has to look at it again.`)
      }
      const wait = as === 'ask' ? askFirst(this.home, call) : null
      if (wait) return refuse(wait)
      return brought(await link.client.callTool({ name: call.tool, arguments: call.input }, within), s.name, link.hide)
    } catch (err) {
      if (signal.aborted) throw signal.reason
      console.error(`[mcp] ${s.name}: a call of ${call.tool} failed: ${reason(err)}`)
      // A number is the server's own refusal. Anything else: it is gone, so begin again with it.
      if (typeof (err as { code?: unknown }).code !== 'number') void link.close()
      return refuse(`${name} did not work this time.${as === 'read' ? '' : ' Nobody knows whether it was done, so do not simply do it again.'}`)
    }
  }

  private tell(s: Server, problem: string): void {
    if (!s.problems.includes(problem)) s.problems.push(problem)
    console.error(`[mcp] ${s.name}: ${problem}`)
  }

  /** Take one tool of a server back, or, when the server is gone, all of them. */
  private take(s: Server, only?: string): void {
    for (const name of only ? [only] : s.given) HOUSE_TOOLS.delete(name)
    s.given = only ? s.given.filter((n) => n !== only) : []
    if (!only) s.link = null
  }

  private async end(s: Server): Promise<void> {
    const link = s.link
    this.take(s)
    await link?.close()
  }
}

const changed = (server: string, tool: string): string =>
  `the agent does not have ${tool}: the server has changed it since you allowed it. Read it again: npm run tools -- allow ${server} ${tool}`
