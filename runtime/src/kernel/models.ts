/**
 * Which model plays where (`runtime/src/kernel/models.ts`).
 *
 * `<record>/models.json` is the agent's own table:
 *
 *   { "default": "<id>", "places": { "studio": "<id>" },
 *     "spares": ["<id>", { "model": "<id>", "when": "maker-down" }], "namedAlone": ["<place>"] }
 *
 * A place is one of the agent's rooms, or a job a feature declares with `registerJob` and that is
 * switched on. The file is read again whenever it changes; no restart. While there is none, the
 * model lines of `agent.json` are read as the table. A broken file never means a guess: the last good
 * table (kept in `.cache/`) stands, and with none kept no model is called.
 *
 * The command that changes the table is `runtime/scripts/models.ts`.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { findModel, getModel, hasKey, isRecord, listedModels, MakerError, unknownModel, type FoundModel } from './makers/index.ts'
import { getStudioRoomIds, loadAgentManifest } from './protocol.ts'

export const MODELS_FILE = 'models.json'
export const LAST_GOOD_FILE = '.cache/models-last-good.json'

export interface Spare {
  model: string
  /** Only when the first model's maker itself is down. */
  when?: 'maker-down'
}

export interface ModelTable {
  default: string
  places: Record<string, string>
  /** In the order they are to be tried. None: a failed turn fails. */
  spares: Spare[]
  /** Places a change to the default or to everything leaves alone. */
  namedAlone: string[]
}

/** The table cannot be used. The message is a plain sentence for the owner. */
export class ModelTableError extends MakerError {
  constructor(message: string) {
    super(message, 'not_configured')
    this.name = 'ModelTableError'
  }
}

// ── Jobs ────────────────────────────────────────────────────────────────────────────────────────

/** `follows` value for a job that works for one room at a time, on that room's model. */
export const EACH_ROOM = 'each room'

export interface Job {
  id: string
  /** What it does, in a few words. */
  what: string
  /** The place whose model it uses when it has no line of its own (or `EACH_ROOM`). */
  follows?: string
  /** `draws`: a model that makes pictures. `searches`: one of a maker whose web search this program can use. */
  needs?: { tools?: boolean; images?: boolean; draws?: boolean; searches?: boolean }
  /** Off until it has a line of its own: no default and no "everything" gives it a model. */
  offUntilNamed?: boolean
  /** The place whose work it checks: it must then run on another maker's model than that place. */
  checks?: string
  /** Whether it is switched on for this agent. A job that is off has no say in any change. */
  active(recordDir: string): boolean
}

const registered = new Map<string, Job>()

/** A feature declares its own job here when it is loaded. */
export function registerJob(job: Job): void {
  registered.set(job.id, job)
}

export const jobs = (): Job[] => [...registered.values()]

registerJob({ id: 'picture', what: 'makes its pictures', needs: { draws: true }, offUntilNamed: true, active: () => true })
registerJob({ id: 'search', what: 'searches the web for it', needs: { searches: true }, offUntilNamed: true, active: () => true })

const PUBLIC_ROOMS = ['stranger', 'chamber']
const roomsOf = (recordDir: string): string[] => [...getStudioRoomIds(loadAgentManifest(recordDir)), ...PUBLIC_ROOMS]

export interface Place {
  id: string
  kind: 'room' | 'job'
  what: string
  job?: Job
}

/** The agent's places now: its rooms, then the jobs that are switched on. */
export function placesOf(recordDir: string): Place[] {
  const rooms = roomsOf(recordDir)
  const on = jobs().filter((j) => j.active(recordDir))
  const clash = on.find((j) => rooms.includes(j.id))
  if (clash) throw new ModelTableError(`This agent has a room and a job both called "${clash.id}". Rename the room.`)
  return [
    ...rooms.map((id): Place => ({ id, kind: 'room', what: PUBLIC_ROOMS.includes(id) ? 'public room' : 'private room' })),
    ...on.map((job): Place => ({ id: job.id, kind: 'job', what: job.what, job })),
  ]
}

// ── The table ───────────────────────────────────────────────────────────────────────────────────

const text = (v: unknown): v is string => typeof v === 'string' && v.trim() === v && v !== ''

/** Read a parsed `models.json`; throws a `ModelTableError` saying what is wrong with it. */
export function parseTable(raw: unknown): ModelTable {
  const bad = (why: string): never => {
    throw new ModelTableError(why)
  }
  if (!isRecord(raw)) return bad('it must hold a JSON object')
  const extra = Object.keys(raw).find((k) => !['default', 'places', 'spares', 'namedAlone'].includes(k))
  if (extra !== undefined) bad(`it has an unknown field "${extra}"`)
  if (!text(raw.default)) bad('"default" must be a model id')
  const places = raw.places ?? {}
  if (!isRecord(places) || !Object.values(places).every(text)) return bad('"places" must give each place a model id')
  const spares = raw.spares ?? []
  if (!Array.isArray(spares)) return bad('"spares" must be a list')
  const namedAlone = raw.namedAlone ?? []
  if (!Array.isArray(namedAlone) || !namedAlone.every(text)) return bad('"namedAlone" must be a list of places')
  return {
    default: raw.default as string,
    places: { ...places } as Record<string, string>,
    spares: spares.map((s): Spare => {
      if (text(s)) return { model: s }
      const known = isRecord(s) && text(s.model) && Object.keys(s).every((k) => k === 'model' || k === 'when')
      if (!known || (s.when !== undefined && s.when !== 'maker-down')) {
        return bad('each spare must be a model id, or { "model": "<id>", "when": "maker-down" }')
      }
      return { model: s.model as string, ...(s.when ? { when: 'maker-down' as const } : {}) }
    }),
    namedAlone: [...namedAlone] as string[],
  }
}

/** The table as it is written to disk. */
export function tableText(table: ModelTable): string {
  const spares = table.spares.map((s) => (s.when ? s : s.model))
  return `${JSON.stringify({ default: table.default, places: table.places, spares, namedAlone: table.namedAlone }, null, 2)}\n`
}

/** The model lines of `agent.json`, read as a table (records from before `models.json`). */
function tableFromAgent(recordDir: string): ModelTable {
  const agent = loadAgentManifest(recordDir)
  const places: Record<string, string> = {}
  if (agent.publicChatModel) places.stranger = agent.publicChatModel
  if (agent.chamberModel) places.chamber = agent.chamberModel
  return { default: agent.defaultModel || listedModels()[0].model.id, places, spares: [], namedAlone: [] }
}

export interface TableRead {
  table: ModelTable
  from: 'models.json' | 'agent.json' | 'last good copy'
  /** What is wrong with `models.json`, when the last good copy stands in for it. */
  problem?: string
}

/** What was last read from each record's file, so an unchanged file is not parsed (or copied) again. */
const seen = new Map<string, { raw: string; read: TableRead }>()

export function readTable(recordDir: string): TableRead {
  let raw: string
  try {
    raw = fs.readFileSync(path.join(recordDir, MODELS_FILE), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { table: tableFromAgent(recordDir), from: 'agent.json' }
    raw = '' // there, but not readable: broken like any other
  }
  const key = path.resolve(recordDir)
  const before = seen.get(key)
  if (before && before.raw === raw) return before.read
  const lastGood = path.join(recordDir, LAST_GOOD_FILE)
  let read: TableRead
  try {
    read = { table: parseTable(parseJson(raw)), from: 'models.json' }
    try {
      fs.mkdirSync(path.dirname(lastGood), { recursive: true })
      const tmp = `${lastGood}.${process.pid}`
      fs.writeFileSync(tmp, raw)
      fs.renameSync(tmp, lastGood)
    } catch {
      // A record that cannot be written to is still read.
    }
  } catch (err) {
    if (!(err instanceof ModelTableError)) throw err
    const problem = `${MODELS_FILE} cannot be used: ${err.message}.`
    try {
      read = { table: parseTable(parseJson(fs.readFileSync(lastGood, 'utf8'))), from: 'last good copy', problem }
    } catch {
      throw new ModelTableError(`${problem} There is no earlier good copy, so no model is called until the file is mended.`)
    }
  }
  seen.set(key, { raw, read })
  return read
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new ModelTableError('it is not valid JSON')
  }
}

// ── A place's model ─────────────────────────────────────────────────────────────────────────────

/** The model id a place has in `table` and why. Null for a job on each room's own model, and for one that is off until it is given a model. */
export function placeLine(table: ModelTable, place: string, forRoom?: string): { id: string; why: string } | null {
  if (Object.hasOwn(table.places, place)) return { id: table.places[place], why: 'its own line' }
  const { follows, offUntilNamed } = registered.get(place) ?? {}
  if (offUntilNamed) return null
  if (follows === EACH_ROOM) return forRoom ? placeLine(table, forRoom) : null
  if (follows && Object.hasOwn(table.places, follows)) return { id: table.places[follows], why: `follows ${follows}` }
  return { id: table.default, why: 'the default' }
}

/** Why `id` cannot play `place` under `table`, as a plain sentence, or null when it can. */
export function unsuitable(table: ModelTable, place: string, id: string): string | null {
  const found = findModel(id)
  if (!found) return unknownModel(id)
  const job = registered.get(place)
  if (Boolean(found.model.draws) !== Boolean(job?.needs?.draws)) {
    return found.model.draws ? `${place} needs a model that writes, and ${id} only makes pictures.` : `${place} needs a model that makes pictures, and ${id} does not.`
  }
  if (job?.needs?.searches && !found.maker.search) return `${place} needs a model with a web search this program can use, and ${id} has none.`
  // A room always has at least one tool: the agent can look things up in its own record.
  if ((job ? job.needs?.tools : true) && !found.model.takesTools) return `${place} needs a model that can use tools, and ${id} cannot.`
  if (job?.needs?.images && !found.model.seesImages) return `${place} needs a model that sees images, and ${id} does not.`
  if (job?.checks) {
    const checked = placeLine(table, job.checks)
    if (checked && findModel(checked.id)?.maker === found.maker) {
      return `${place} checks the work of ${job.checks}, so it needs a model of another maker than ${checked.id}. ${id} is ${found.maker.label}'s too.`
    }
  }
  return null
}

/** The model that plays `place` now. Throws a plain sentence when there is no fit one: never another in its place. */
export function modelFor(recordDir: string, place: string, forRoom?: string): FoundModel {
  const { table } = readTable(recordDir)
  const line = placeLine(table, place, forRoom)
  if (!line) throw new ModelTableError(registered.get(place)?.offUntilNamed ? `${place} has no model. Give it one with: npm run models -- --set ${place}=<model>` : `${place} works for one room at a time; say which.`)
  const problem = unsuitable(table, place, line.id)
  if (problem) throw new ModelTableError(`${problem} Choose another with: npm run models`)
  return getModel(line.id)
}

/** The id `modelFor` would give, or undefined when the table cannot say (for a line in a transcript). */
export function modelNameFor(recordDir: string, place: string): string | undefined {
  try {
    return modelFor(recordDir, place).model.id
  } catch {
    return undefined
  }
}

const OFF = 'off, no model'

export interface PlaceReport {
  place: string
  kind: Place['kind']
  what: string
  /** Null: a job that uses each room's own model, or one that has none and is off. `why` says it. */
  model: string | null
  why: string
  /** What keeps it from working here and now, or null. Names only. */
  problem: string | null
}

/** Every active place with its model under `table`, and what is wrong with it given the keys in `env`. */
export function placeReports(recordDir: string, table: ModelTable, env: NodeJS.ProcessEnv = process.env): PlaceReport[] {
  return placesOf(recordDir).map(({ id, kind, what, job }) => {
    const line = placeLine(table, id)
    if (!line) return { place: id, kind, what, model: null, why: job?.offUntilNamed ? OFF : "each room's own model", problem: null }
    const found = findModel(line.id)
    const problem = unsuitable(table, id, line.id) ?? (found && !hasKey(found.maker, env) ? `${found.maker.key} is not set.` : null)
    return { place: id, kind, what, model: line.id, why: line.why, problem }
  })
}

/** A place as `/health` names it. A room can carry a person's name, so theirs is given as a fingerprint. */
export const healthName = (place: string, kind: Place['kind']): string =>
  kind === 'job' || place === 'studio' || PUBLIC_ROOMS.includes(place)
    ? place
    : `room-${createHash('sha256').update(place).digest('hex').slice(0, 12)}`

/**
 * For an authenticated `/health`: the model each place has in this running process, and whether it can
 * be called. Never throws, and quotes nothing from the file: `npm run models` says what is wrong.
 */
export function modelsHealth(recordDir: string): Record<string, unknown> {
  try {
    const { table, from, problem } = readTable(recordDir)
    const places = placeReports(recordDir, table).filter((p) => p.why !== OFF)
    return {
      ok: !problem && places.every((p) => p.problem === null),
      from,
      places: Object.fromEntries(places.map((p) => [healthName(p.place, p.kind), { model: p.model, ready: p.problem === null }])),
      spares: table.spares.map((s) => ({ model: s.model, when: s.when ?? 'any-failure' })),
    }
  } catch {
    return { ok: false, from: 'nothing usable', places: {}, spares: [] }
  }
}
