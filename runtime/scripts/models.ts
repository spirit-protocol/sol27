#!/usr/bin/env node
/**
 * Which model plays where, and the one way to change it (`npm run models -- --house=<home>`).
 *
 *   (nothing more)                  show every place, its model, why, and the spares
 *   --set <place>=<model>           one room or job; `--set <place>=default` takes its own line away
 *   --set default=<model>           every place that has no line of its own
 *   --set everything=<model>        every place
 *   --set picture=<model>           lets it make pictures with that model; `picture=default` ends it
 *   --set search=<model>            lets it search the web with that model and open pages; `search=default` ends it
 *   --spares "<model>,<model>@maker-down"   who takes over when a call fails, in this order; "none" for nobody
 *   --back                          the table as it was before the last change
 *   --apply                         do it; without this nothing is written
 *
 * Places listed under `namedAlone` in `models.json` never move with `default` or `everything`.
 * `--record=<dir>` works in place of `--house` for a record that has no home.
 */
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { isMainModule, RECORD_DIR } from '../src/kernel/config.ts'
import '../src/kernel/dreaming.ts' // declares its job
import { acquireFileLockSync } from '../src/kernel/file-lock.ts'
import { drainGitQueues } from '../src/kernel/git-queue.ts'
import { loopbackGet, type LoopbackGet } from '../src/kernel/house-loopback.ts'
import { HouseError, startSettings, withoutHouseArgs, writeFileAtomic } from '../src/kernel/house.ts'
import { closeSharedDb } from '../src/kernel/index.ts'
import { findModel, hasKey, isRecord, listedModels, unknownModel } from '../src/kernel/makers/index.ts'
import {
  healthName,
  jobs,
  MODELS_FILE,
  ModelTableError,
  parseTable,
  placeLine,
  placeReports,
  placesOf,
  readTable,
  tableText,
  type ModelTable,
  type PlaceReport,
  type Spare,
} from '../src/kernel/models.ts'
import { loadAgentManifest } from '../src/kernel/protocol.ts'
import { commitRoomMemory, noteRoomWrite } from '../src/kernel/tools.ts'

export const SWITCHES_FILE = 'switches/model-switches.jsonl'
const LOCK_FILE = '.cache/models.lock'

type Out = { out: (s: string) => void; err: (s: string) => void }
const defaultIo: Out = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
}

/** A request that is refused. The message is a plain sentence. */
class Refused extends Error {}

interface Args {
  record?: string
  sets: Array<[string, string]>
  spares?: string
  back: boolean
  apply: boolean
}

function parseArgs(argv: string[]): Args {
  const args: Args = { sets: [], back: false, apply: false }
  for (let i = 0; i < argv.length; i++) {
    const [, flag, given] = argv[i].match(/^(--[a-z]+)(?:=([\s\S]*))?$/) ?? []
    if (flag === '--back' || flag === '--apply') {
      args[flag === '--back' ? 'back' : 'apply'] = true
      continue
    }
    if (flag !== '--set' && flag !== '--spares' && flag !== '--record') throw new Refused(`"${argv[i]}" is not something this command knows.`)
    const value = given ?? argv[++i]
    if (value === undefined) throw new Refused(`${flag} needs a value.`)
    if (flag === '--record') args.record = value
    else if (flag === '--spares') args.spares = value
    else {
      const eq = value.indexOf('=')
      const [place, id] = [value.slice(0, eq).trim(), value.slice(eq + 1).trim()]
      if (eq < 1 || !id) throw new Refused('Write it as --set <place>=<model>, such as --set studio=<model>.')
      args.sets.push([place, id])
    }
  }
  if (args.back && (args.sets.length > 0 || args.spares !== undefined)) throw new Refused('--back goes alone: it returns to the table before the last change.')
  return args
}

function parseSpares(text: string): Spare[] {
  const ids = text.split(',').map((s) => s.trim()).filter((s) => s && s !== 'none')
  const spares = ids.map((s): Spare => (s.endsWith('@maker-down') ? { model: s.slice(0, -'@maker-down'.length), when: 'maker-down' } : { model: s }))
  for (const [i, { model }] of spares.entries()) {
    if (!findModel(model)) throw new Refused(unknownModel(model))
    if (spares.findIndex((s) => s.model === model) !== i) throw new Refused(`${model} is named twice in the spares.`)
  }
  return spares
}

/** `table` with the asked changes made. Throws `Refused` for a change that has no meaning here. */
function change(recordDir: string, table: ModelTable, args: Args): ModelTable {
  const next: ModelTable = { ...table, places: { ...table.places } }
  const places = placesOf(recordDir).map((p) => p.id)
  for (const [place, id] of args.sets) {
    const bulk = place === 'default' || place === 'everything'
    if (!bulk && !places.includes(place)) {
      throw new Refused(`This agent has no place called "${place}" that is switched on. Its places: ${places.join(', ')}.`)
    }
    if (id === 'default' && !bulk) {
      delete next.places[place]
      continue
    }
    if (!findModel(id)) throw new Refused(unknownModel(id))
    if (!bulk) {
      next.places[place] = id
      continue
    }
    // A place named alone keeps the model it has now, whatever it followed.
    const kept: Record<string, string> = {}
    for (const alone of next.namedAlone) {
      const line = placeLine(next, alone)
      if (line) kept[alone] = line.id
      else throw new Refused(`${alone} is named alone but follows the rooms. Give it a line of its own first: --set ${alone}=<model>`)
    }
    // What is off until it is named keeps the line it was given.
    for (const job of jobs()) if (job.offUntilNamed && next.places[job.id]) kept[job.id] = next.places[job.id]
    next.places = place === 'everything' ? kept : { ...next.places, ...kept }
    next.default = id
  }
  if (args.spares !== undefined) next.spares = parseSpares(args.spares)
  return next
}

interface SwitchLine {
  at: string
  event: 'set' | 'back'
  before: ModelTable | null
  after: ModelTable
  moved: Array<{ place: string; from: string | null; to: string | null }>
}

function lastSwitch(recordDir: string): SwitchLine {
  let raw = ''
  try {
    raw = fs.readFileSync(path.join(recordDir, SWITCHES_FILE), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const last = raw.split('\n').filter((l) => l.trim()).at(-1)
  if (!last) throw new Refused('No change of models is written in this record, so there is nothing to go back to.')
  try {
    return JSON.parse(last) as SwitchLine
  } catch {
    throw new Refused(`The last line of ${SWITCHES_FILE} cannot be read, so the table before it is not known.`)
  }
}

/** Its model, or what it has instead of one. */
const modelText = (p: PlaceReport | undefined): string => p?.model ?? p?.why ?? 'nothing'

function showTable(places: PlaceReport[], table: ModelTable, io: Out): void {
  const wide = Math.max(...places.map((p) => p.place.length))
  const wideModel = Math.max(...places.map((p) => modelText(p).length))
  for (const p of places) {
    const why = p.model === null ? p.what : `${p.why}; ${p.what}${table.namedAlone.includes(p.place) ? '; named alone' : ''}`
    io.out(`  ${p.place.padEnd(wide)}  ${modelText(p).padEnd(wideModel)}  ${why}`)
    if (p.problem) io.out(`  ${' '.repeat(wide)}  Not working: ${p.problem}`)
  }
}

function showSpares(spares: Spare[], io: Out): void {
  if (spares.length === 0) return io.out('Spares: none. When a call fails, the turn fails.')
  io.out('Spares, in this order:')
  for (const s of spares) {
    const found = findModel(s.model)
    const lacks = !found ? ' (not a model this program knows)' : hasKey(found.maker) ? '' : ` (cannot help yet: ${found.maker.key} is not set)`
    io.out(`  ${s.model}${s.when ? ", only when the first model's maker is down" : ''}${lacks}`)
  }
}

/** The file's bytes, or null when there is none. */
function rawTable(recordDir: string): string | null {
  try {
    return fs.readFileSync(path.join(recordDir, MODELS_FILE), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** Write the table and its line in the log, both or neither, unless the file moved since `seen`. */
function write(recordDir: string, seen: string | null, line: SwitchLine): void {
  const file = path.join(recordDir, MODELS_FILE)
  const log = path.join(recordDir, SWITCHES_FILE)
  fs.mkdirSync(path.join(recordDir, path.dirname(LOCK_FILE)), { recursive: true })
  const lock = acquireFileLockSync(path.join(recordDir, LOCK_FILE), 3_000)
  if (!lock) throw new Refused('Another change of models is being written. Nothing was changed; try again.')
  try {
    if (rawTable(recordDir) !== seen) throw new Refused(`${MODELS_FILE} was changed by someone else meanwhile. Nothing was written; look again, then repeat.`)
    noteRoomWrite(recordDir, 'studio', file)
    noteRoomWrite(recordDir, 'studio', log)
    fs.mkdirSync(path.dirname(log), { recursive: true })
    writeFileAtomic(file, tableText(line.after), 0o644)
    try {
      fs.appendFileSync(log, `${JSON.stringify(line)}\n`)
    } catch (err) {
      if (seen === null) fs.rmSync(file)
      else writeFileAtomic(file, seen, 0o644)
      throw err
    }
  } finally {
    lock.release()
  }
}

/** Ask the running agent which model each place has. True unless it says something else than the table. */
async function askRunning(want: PlaceReport[], get: LoopbackGet, io: Out): Promise<boolean> {
  const port = process.env.SOL27_BRAIN_PORT || process.env.PORT || '2727'
  const answer = await get(`http://127.0.0.1:${port}/health`, { bearer: (process.env.SOL27_ADMIN_TOKEN || '').trim() || undefined, timeoutMs: 5_000 })
  if (!answer) {
    io.out('The agent is not running. It reads this table when it starts.')
    return true
  }
  const models = isRecord(answer.body) && isRecord(answer.body.models) ? answer.body.models : null
  if (!models || !isRecord(models.places)) {
    io.out(`Something answers on port ${port}, but does not say which models it uses: it is an older version, or not this agent.`)
    return true
  }
  const places = models.places
  const says = (p: PlaceReport): Record<string, unknown> | null => {
    const said = places[healthName(p.place, p.kind)]
    return isRecord(said) ? said : null
  }
  const other = want.filter((p) => (says(p)?.model ?? null) !== p.model)
  for (const p of other) io.err(`The running agent does not have ${modelText(p)} for ${p.place}. Restart it, then look again.`)
  if (other.length > 0) return false
  // Its keys were read when it started, so one added since is not there yet.
  const lacking = want.filter((p) => !p.problem && says(p)?.ready === false)
  for (const p of lacking) io.err(`The running agent cannot call ${p.model} for ${p.place} yet: it has not read the key. Restart it.`)
  if (lacking.length > 0) return false
  io.out('The running agent has these models now. A turn already begun ends on the model it began with.')
  return true
}

export async function runModelsCli(argv: string[], io: Out = defaultIo, get: LoopbackGet = loopbackGet): Promise<number> {
  try {
    return await run(parseArgs(argv), io, get)
  } catch (err) {
    if (!(err instanceof Refused || err instanceof ModelTableError)) throw err
    io.err(err.message)
    return 1
  }
}

async function run(args: Args, io: Out, get: LoopbackGet): Promise<number> {
  const recordDir = typedPath(args.record ?? process.env.SOL27_RECORD_DIR ?? RECORD_DIR)
  if (!fs.existsSync(path.join(recordDir, 'agent.json'))) throw new Refused(`There is no agent record at ${recordDir}.`)
  const seen = rawTable(recordDir)
  let before: ModelTable | null = null
  try {
    const read = readTable(recordDir)
    before = read.table
    if (read.problem) io.err(`${read.problem} The last good copy is in use; a change with --apply replaces the broken file.`)
  } catch (err) {
    // Broken with no good copy: a whole new table, or the one before the last change, mends it.
    if (!(err instanceof ModelTableError) || !(args.back || args.sets.some(([place]) => place === 'everything'))) throw err
    io.err(err.message)
  }
  const beforePlaces = before ? placeReports(recordDir, before) : []

  if (args.sets.length === 0 && args.spares === undefined && !args.back) {
    if (args.apply) throw new Refused('--apply needs a change to make, such as --set studio=<model>.')
    io.out(`Models of ${loadAgentManifest(recordDir).displayName}:`)
    showTable(beforePlaces, before!, io)
    showSpares(before!.spares, io)
    return 0
  }

  let after: ModelTable
  if (args.back) {
    const last = lastSwitch(recordDir)
    if (!last.before) throw new Refused('The last change replaced a table that could not be read, so there is nothing to go back to.')
    after = parseTable(last.before)
    if (before && tableText(before) !== tableText(parseTable(last.after))) {
      io.out(`${MODELS_FILE} was also edited by hand since the last change; going back undoes that too.`)
    }
  } else {
    after = change(recordDir, before ?? { default: '', places: {}, spares: [], namedAlone: [] }, args)
  }
  if (before && seen !== null && tableText(before) === tableText(after)) {
    io.out('It is so already. Nothing to change.')
    return 0
  }

  const places = placeReports(recordDir, after)
  const was = (place: string) => beforePlaces.find((p) => p.place === place)
  const moved = places
    .filter((p) => was(p.place)?.model !== p.model)
    .map((p) => ({ place: p.place, from: was(p.place)?.model ?? null, to: p.model }))
  const isMoved = (p: PlaceReport) => moved.some((m) => m.place === p.place)
  // What the change itself breaks stops it. What was already broken elsewhere is only said.
  const stops = places.filter((p) => p.problem && (isMoved(p) || was(p.place)?.problem !== p.problem))

  io.out(args.apply ? 'Moves:' : 'Would move:')
  for (const m of moved) io.out(`  ${m.place}: ${modelText(was(m.place))} -> ${modelText(places.find((p) => p.place === m.place))}`)
  if (moved.length === 0) io.out('  no place')
  const stay = places.filter((p) => !isMoved(p) && after.namedAlone.includes(p.place))
  if (stay.length > 0) io.out(`Named alone, so not moved: ${stay.map((p) => p.place).join(', ')}`)
  for (const p of places) if (p.problem && !stops.includes(p)) io.out(`Not working before this either: ${p.place}. ${p.problem}`)
  const listed = new Set(listedModels().map((f) => f.model.id))
  for (const id of new Set(moved.map((m) => m.to))) {
    const maker = id && !listed.has(id) ? findModel(id)?.maker : null
    if (maker && !maker.keyOptional) io.out(`${id} is not in this program's list. ${maker.label} is asked for it by that name; if it has no such model, the agent cannot answer. Check the spelling.`)
  }
  showSpares(after.spares, io)
  if (stops.length > 0) {
    for (const p of stops) {
      const found = p.model ? findModel(p.model) : null
      const key = found && !hasKey(found.maker) ? ` Put it in the home's secrets.env first.` : ''
      io.err(`Refused, ${p.place}: ${p.problem}${key}`)
    }
    io.err('Nothing was written.')
    return 1
  }
  if (!args.apply) {
    io.out('Nothing was written. To do it, give the same command with --apply.')
    return 0
  }

  write(recordDir, seen, { at: new Date().toISOString(), event: args.back ? 'back' : 'set', before, after, moved })
  let committed = true
  if (fs.existsSync(path.join(recordDir, '.git'))) {
    const sha = await commitRoomMemory(recordDir, 'studio', args.back ? 'models, back to the table before' : 'models')
    await drainGitQueues(recordDir)
    committed = sha !== null
    if (sha) io.out(`Written, and committed to the record's history: ${sha}`)
    else io.err('Written, but the commit did not land. It goes in with the next one.')
  } else io.out("Written. The record has no history (Git), so it is not committed.")
  closeSharedDb(recordDir)

  // Read back what is really there, from the disk and then from the running agent.
  const back = readTable(recordDir)
  if (back.problem || back.from !== MODELS_FILE || tableText(back.table) !== tableText(after)) {
    io.err(`Read back from disk, ${MODELS_FILE} is not what was written. Look at it before going on.`)
    return 1
  }
  const now = placeReports(recordDir, back.table)
  io.out('Read back from disk:')
  showTable(now, back.table, io)
  return (await askRunning(now, get, io)) && committed ? 0 : 1
}

if (isMainModule(import.meta)) {
  try {
    await startSettings(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof HouseError)) throw err
    console.error(err.message)
    process.exit(2)
  }
  runModelsCli(withoutHouseArgs(process.argv.slice(2)))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
