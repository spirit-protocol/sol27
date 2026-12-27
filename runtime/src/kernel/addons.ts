/**
 * Add-ons (`runtime/src/kernel/addons.ts`): what the owner of ONE agent gives it that this public
 * program does not have. Written for them in `docs/addons.md`.
 *
 * The code is `<home>/addons/<name>/addon.mjs`, never part of the record. It is loaded when the house
 * is entered (`startSettings`), and only when house.json's `addons` names it. A named one that cannot
 * be loaded stops the start: an agent never wakes with a part missing and nobody told.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ADDONS_DIR, HOUSE_FILE, HouseError, holdsASecretValue, SECRETS_FILE, shellWord, type HouseView } from './house.ts'
import { registerMaker, type Maker } from './makers/index.ts'
import { getStudioRoomIds, loadAgentManifest } from './protocol.ts'
import { isStopped } from './stop.ts'
import { HOUSE_TOOLS, type ToolOutcome } from './tools.ts'
import { runTurn } from './turn.ts'
import { registerWorkReader, type WorkReader } from './work-ratification.ts'

/** The longest one call of an added tool may take. */
export const TOOL_LIMIT_MS = 60_000
const TICK_MS = 60_000

const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 300)

/** The signal of the call or the timed job running now, so that a turn it opens ends with it. */
const within = new AsyncLocalStorage<AbortSignal>()

/** What `work` comes to, or a rejection the moment `signal` ends it, whether or not it listens. */
function until<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    within.run(signal, async () => work()).then(resolve, reject)
  })
}

function needPrivateRoom(recordDir: string, room: string, what: string): void {
  const rooms = getStudioRoomIds(loadAgentManifest(recordDir))
  if (!rooms.includes(room)) throw new Error(`${what} names "${room}", which is not a private room of this agent. Its private rooms: ${rooms.join(', ')}.`)
}

// ── A tool that is not built in ─────────────────────────────────────────────────────────────────

export interface AddedTool {
  name: string
  description: string
  /** JSON Schema of the input: an object. */
  input_schema?: Record<string, unknown>
  /** The private rooms that have it. */
  rooms: string[]
  /** What it returns is somebody else's words. True unless it says false. */
  outside?: boolean
  /** It sends something out of the house: refused once the turn has read outside words. */
  sends?: boolean
  /** Said after the description in one room, at the start of a turn there. */
  more?(room: string): string
  run(input: Record<string, unknown>, ctx: { room: string; signal: AbortSignal }): ToolOutcome | Promise<ToolOutcome>
}

/**
 * Give the agent a tool from outside this program. `from` is who brings it, for the log. From here on
 * `runTool` treats it like any other: its rooms, a trial, the stop, and outside words as material.
 */
export function addTool(from: string, tool: AddedTool, recordDir: string, limitMs = TOOL_LIMIT_MS): void {
  const { name, description, input_schema = { type: 'object', properties: {} }, rooms } = tool
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error('A tool needs a name of lower-case letters, digits and _.')
  if (HOUSE_TOOLS.has(name)) throw new Error(`There is already a tool called "${name}".`)
  if (typeof description !== 'string' || !description.trim()) throw new Error(`The tool "${name}" needs a description: it is all the agent knows of it.`)
  if (input_schema?.type !== 'object') throw new Error(`The input_schema of the tool "${name}" must be of type "object".`)
  if (!Array.isArray(rooms) || rooms.length === 0) throw new Error(`The tool "${name}" needs a list of the private rooms that have it.`)
  for (const room of rooms) needPrivateRoom(recordDir, room, `The tool "${name}"`)
  if (typeof tool.run !== 'function') throw new Error(`The tool "${name}" needs a run function.`)
  HOUSE_TOOLS.set(name, {
    added: { description, input_schema, rooms: [...rooms], more: tool.more },
    sends: tool.sends === true,
    async run(input, ctx) {
      const limit = AbortSignal.timeout(limitMs)
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit
      try {
        const { ok, summary, data, images, outside = tool.outside !== false } = await until(signal, () => tool.run(input, { room: ctx.room, signal }))
        if (summary === undefined && data === undefined) throw new Error('A tool must return { ok, summary, data }.')
        for (const p of images ?? []) if (![p?.label, p?.mediaType, p?.data].every((v) => v && typeof v === 'string')) throw new Error('A picture needs a label, a mediaType and its data in base64.')
        // Only what can be written as JSON goes on, so that nothing later in the turn can trip on it.
        return { ...JSON.parse(JSON.stringify({ summary: String(summary ?? 'It brought this back.'), data, images })), ok: ok !== false, outside }
      } catch (err) {
        console.error(`[add-on ${from}] the tool ${name} failed:`, err)
        return { ok: false, summary: limit.aborted ? `${name} took too long and was ended.` : `${name} did not work this time.` }
      }
    },
  })
}

// ── Timed jobs ──────────────────────────────────────────────────────────────────────────────────

export interface AddedJob {
  name: string
  minutes: number
  run(ctx: { signal: AbortSignal }): unknown
}

interface Timed extends AddedJob {
  from: string
  /** Holds when it last ran, so that a restart neither skips a daily job nor runs it again. */
  file: string
  last: number
  now: { controller: AbortController; done: Promise<void> } | null
}

/** The clock the brain runs for them: halted, waited for and cut like the practice rhythm. */
export class AddonClock {
  private readonly recordDir: string
  private readonly jobs: Timed[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private halted = false

  constructor(recordDir: string) {
    this.recordDir = recordDir
  }

  add(from: string, data: string, job: AddedJob): void {
    const { name, minutes } = job
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw new Error('A timed job needs a name of lower-case letters, digits, - and _.')
    if (!(minutes >= 1 && minutes < Infinity)) throw new Error(`The timed job "${name}" needs its minutes: a number of at least 1.`)
    if (typeof job.run !== 'function') throw new Error(`The timed job "${name}" needs a run function.`)
    const file = path.join(data, `.last-${name}`)
    if (this.jobs.some((j) => j.file === file)) throw new Error(`There is already a timed job called "${name}".`)
    const last = fs.existsSync(file) ? Date.parse(fs.readFileSync(file, 'utf8').trim()) || 0 : 0
    this.jobs.push({ name, minutes, run: job.run.bind(job), from, file, last, now: null })
  }

  start(): void {
    if (this.halted || this.jobs.length === 0) return
    this.timer = setInterval(() => this.tick(), TICK_MS)
    this.timer.unref()
    this.tick()
  }

  halt(): void {
    this.halted = true
    if (this.timer) clearInterval(this.timer)
  }

  async idle(): Promise<void> {
    await Promise.all(this.jobs.map((job) => job.now?.done))
  }

  cut(): number {
    const running = this.jobs.filter((job) => job.now)
    for (const job of running) job.now?.controller.abort()
    return running.length
  }

  /** Begin every job whose time has come. In a stopped house none begins, and one still running is cut. */
  tick(now = Date.now()): void {
    if (this.halted) return
    if (isStopped(this.recordDir)) return void this.cut()
    for (const job of this.jobs) {
      // Half a tick early counts as on time. A last run in the future is a clock that was put back.
      const due = now < job.last || now - job.last >= job.minutes * 60_000 - TICK_MS / 2
      if (due && !job.now) this.begin(job, now)
    }
  }

  private begin(job: Timed, now: number): void {
    const controller = new AbortController()
    const go = async () => {
      try {
        await until(controller.signal, () => job.run({ signal: controller.signal }))
      } catch (err) {
        if (controller.signal.aborted) return // it did not have its turn, and gets it at the next start
        process.stderr.write(`[add-on ${job.from}] ${job.name} failed, and will run again at its next time: ${firstLine(err)}\n`)
      }
      job.last = now
      try {
        fs.mkdirSync(path.dirname(job.file), { recursive: true, mode: 0o700 })
        fs.writeFileSync(job.file, `${new Date(now).toISOString()}\n`)
      } catch (err) {
        process.stderr.write(`[add-on ${job.from}] could not write down when ${job.name} ran: ${firstLine(err)}\n`)
      }
    }
    job.now = { controller, done: go().finally(() => (job.now = null)) }
  }
}

// ── What an add-on is given ─────────────────────────────────────────────────────────────────────

function agentFor(name: string, dir: string, recordDir: string, clock: AddonClock) {
  const prefix = `ADDON_${name.toUpperCase()}_`
  const data = path.join(dir, 'data')
  return {
    id: loadAgentManifest(recordDir).agentId,
    dir,
    /** A folder for what it keeps. */
    get data(): string {
      fs.mkdirSync(data, { recursive: true, mode: 0o700 })
      return data
    },
    secret(key: string): string {
      const full = prefix + key.toUpperCase()
      const value = process.env[full]
      if (!value) throw new Error(`${full} is not in ${SECRETS_FILE}.`)
      return value
    },
    tool: (tool: AddedTool) => addTool(name, tool, recordDir),
    every: (job: AddedJob) => clock.add(name, data, job),
    maker(maker: Maker) {
      // secrets.env is read before any add-on is, and takes no other kind of name for one.
      if (!String(maker.key).startsWith(prefix)) throw new Error(`The name of its maker's key must begin with ${prefix}.`)
      registerMaker(maker)
    },
    /** A second reader of made works, under the add-on's own name. */
    reader: (read: WorkReader) => registerWorkReader(name, read),
    /** One real turn in a private room: the words kept first, the stop, the transcript. */
    async turn(room: string, message: string) {
      needPrivateRoom(recordDir, room, 'A turn')
      return runTurn({ room, userMessage: message, speakerName: `addon-${name}`, recordDir, signal: within.getStore() })
    },
  }
}

export interface Addons {
  names: string[]
  clock: AddonClock
}

/** The first link on the way to an add-on or anywhere in it, from the home, or null. */
function linkIn(home: string, dir: string): string | null {
  const isLink = (file: string) => fs.lstatSync(file).isSymbolicLink()
  const found = [path.dirname(dir), dir].find(isLink) ??
    fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => path.join(dir, f)).find(isLink)
  return found ? path.relative(home, found) : null
}

export async function loadAddons(house: HouseView, names: string[]): Promise<Addons> {
  const clock = new AddonClock(house.paths.record)
  for (const name of names) {
    const dir = path.join(house.dir, ADDONS_DIR, name)
    const file = path.join(dir, 'addon.mjs')
    if (!fs.existsSync(file)) {
      throw new HouseError(`The add-on "${name}" is named in ${HOUSE_FILE}, but there is no ${ADDONS_DIR}/${name}/addon.mjs, so nothing was started.`)
    }
    const link = linkIn(house.dir, dir)
    if (link) {
      throw new HouseError(`The add-on "${name}" could not be loaded, so nothing was started: ${link} is a link. An add-on is whole in its own folder, so that a backup or a copy of the home has all of it. Put the file itself there.`)
    }
    try {
      const { default: load } = await import(pathToFileURL(file).href)
      if (typeof load !== 'function') throw new Error('addon.mjs must export one function: export default function (agent) { ... }')
      await load(agentFor(name, dir, house.paths.record, clock))
    } catch (err) {
      const why = holdsASecretValue(house.dir, firstLine(err)) ? `its error holds a value from ${SECRETS_FILE}, so it is not shown` : firstLine(err)
      const line = err instanceof Error ? err.stack?.match(/\baddon\.mjs:\d+/)?.[0] : undefined
      throw new HouseError(`The add-on "${name}" could not be loaded, so nothing was started${line ? ` (${line})` : ''}: ${why} (To start without add-ons: npm run house -- set addons --unset --by="Your Name" --house=${shellWord(house.dir)})`)
    }
  }
  return { names, clock }
}
