#!/usr/bin/env node
/**
 * Practice rhythm CLI (`npm run rhythm -- <on|off|status|run-now> --record=<dir>`).
 *
 *   on       --at=HH:MM --timezone=<IANA> --by="<keeper>" [--room=studio] [--weekdays=mon,wed]
 *            [--invitation="<text>"] [--allow-make-work]
 *   off      --by="<keeper>"
 *   status   [--json]
 *   run-now  (one real model call, through the same lock and ledger as the clock)
 *
 * `on` and `off` write `practice/rhythm.json` and commit it to the record's history.
 */
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { isMainModule, RECORD_DIR } from '../src/kernel/config.ts'
import { drainGitQueues } from '../src/kernel/git-queue.ts'
import { HouseError, startMcp, startSettings, type StartSettings, withoutHouseArgs } from '../src/kernel/house.ts'
import { closeSharedDb } from '../src/kernel/index.ts'
import { MAX_ROUNDS, type speak } from '../src/kernel/mind.ts'
import {
  createPracticeRhythm,
  inspectRhythmLock,
  isValidTimeZone,
  localMoment,
  readRhythm,
  rhythmFileProblem,
  RHYTHM_FILE,
  RHYTHM_SCHEMA,
  summarizeDay,
  WEEKDAYS,
  type PracticeRhythmFile,
  type Weekday,
} from '../src/kernel/practice-rhythm.ts'
import { loadAgentManifest, loadPracticeManifest, roomHasCapability } from '../src/kernel/protocol.ts'
import { jsonTripsParaphraseCheck } from '../src/kernel/spirit-record.ts'
import { commitLeftoverRoomMemory, commitRoomMemory, noteRoomWrite } from '../src/kernel/tools.ts'

function getOpt(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === flag && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1]
  }
  return undefined
}

const USAGE =
  'Usage: practice-rhythm.ts <on|off|status|run-now> --record=<dir>\n' +
  '  on      --at=HH:MM --timezone=<IANA zone> --by="<keeper>" [--room=studio] [--weekdays=mon,tue,...] [--invitation="<text>"] [--allow-make-work]\n' +
  '  off     --by="<keeper>"\n' +
  '  status  [--json]\n' +
  '  run-now'

type Out = { out: (s: string) => void; err: (s: string) => void }

const defaultIo: Out = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, jsonText(value), 'utf8')
}

/** The record's own check refuses third-person summaries in `practice/rhythm.json`. */
const PARAPHRASE_REFUSAL =
  'Refused: the record does not accept third-person phrases such as "the author" in its practice ' +
  'settings, and would then fail its own check. Reword the invitation (or the name) and try again.'

async function commitSwitch(recordDir: string, room: string, label: string, io: Out): Promise<boolean> {
  if (!fs.existsSync(path.join(recordDir, '.git'))) {
    io.out('The record is not a Git repository: the file is written but not committed.')
    return true
  }
  const sha = await commitRoomMemory(recordDir, room, label)
  await drainGitQueues(recordDir)
  if (sha) {
    io.out(`Committed to the record's history: ${sha}`)
    return true
  }
  io.err('The file is written, but the commit did not land (see the line above, if any).')
  return false
}

export async function runPracticeRhythmCli(
  argv: string[],
  io: Out = defaultIo,
  /** For tests: a stand-in model for `run-now`. */
  opts: { speakImpl?: typeof speak } = {}
): Promise<number> {
  const cmd = argv[0]
  const rest = argv.slice(1)
  const recordDir = typedPath(getOpt(rest, '--record') ?? process.env.SOL27_RECORD_DIR ?? RECORD_DIR)
  if (!cmd || !['on', 'off', 'status', 'run-now'].includes(cmd)) {
    io.err(USAGE)
    return 2
  }
  if (!fs.existsSync(path.join(recordDir, 'agent.json'))) {
    io.err(`No agent record at ${recordDir}`)
    return 2
  }
  const agent = loadAgentManifest(recordDir)
  const rhythmPath = path.join(recordDir, RHYTHM_FILE)

  if (cmd === 'on') {
    const at = getOpt(rest, '--at')
    const timezone = getOpt(rest, '--timezone')
    const by = getOpt(rest, '--by')?.trim()
    if (!at || !timezone || !by) {
      io.err('on requires --at=HH:MM, --timezone=<IANA zone> and --by="<keeper>"')
      return 2
    }
    if (!isValidTimeZone(timezone)) {
      io.err(`Unknown time zone "${timezone}" (use an IANA name such as Europe/Paris or UTC)`)
      return 2
    }
    const room = getOpt(rest, '--room') ?? 'studio'
    const weekdaysRaw = getOpt(rest, '--weekdays')
    const invitation = getOpt(rest, '--invitation')
    const next: PracticeRhythmFile = {
      schema: RHYTHM_SCHEMA,
      enabled: true,
      at,
      timezone,
      ...(weekdaysRaw
        ? { weekdays: weekdaysRaw.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean) as Weekday[] }
        : {}),
      ...(invitation !== undefined ? { invitation } : {}),
      room,
      enabledBy: by,
      enabledAt: new Date().toISOString(),
    }
    const problem = rhythmFileProblem(next, recordDir)
    if (problem) {
      io.err(`Refused: ${problem}${weekdaysRaw ? ` (weekdays are ${WEEKDAYS.join(',')})` : ''}`)
      return 2
    }
    if (jsonTripsParaphraseCheck(jsonText(next), next)) {
      io.err(PARAPHRASE_REFUSAL)
      return 2
    }

    const allowMakeWork = rest.includes('--allow-make-work')
    let makeWork = roomHasCapability(room, 'make_work', { recordDir })
    const practicePath = path.join(recordDir, 'practice.json')
    if (allowMakeWork && !makeWork) {
      const custom = fs.existsSync(practicePath)
        ? (JSON.parse(fs.readFileSync(practicePath, 'utf8')) as Record<string, unknown>)
        : {}
      const merged = loadPracticeManifest(recordDir)
      const caps = new Set(merged.capabilities)
      caps.add('make_work')
      const roomCaps = new Set(merged.roomCapabilities[room] ?? [])
      roomCaps.add('make_work')
      custom.capabilities = [...caps]
      custom.roomCapabilities = {
        ...((custom.roomCapabilities as Record<string, unknown>) ?? {}),
        [room]: [...roomCaps],
      }
      noteRoomWrite(recordDir, room, practicePath)
      writeJson(practicePath, custom)
      makeWork = roomHasCapability(room, 'make_work', { recordDir })
    }

    noteRoomWrite(recordDir, room, rhythmPath)
    writeJson(rhythmPath, next)
    const days = next.weekdays ? next.weekdays.join(', ') : 'every day'
    io.out(`Practice rhythm on for ${agent.agentId}: ${next.at} ${next.timezone}, ${days}, room "${room}".`)
    io.out(`Turned on by ${by} at ${next.enabledAt}.`)
    io.out(
      `Cost: each run is one turn of its model, which the keeper pays for (at most ${MAX_ROUNDS} calls, and up to two more tries the same day if its maker fails).`
    )
    if (makeWork) {
      io.out(`The room "${room}" has the make_work capability${allowMakeWork ? ' (switched on by --allow-make-work)' : ''}: made, declined and blank are all possible.`)
    } else {
      io.out(
        `The room "${room}" does not have the make_work capability: only declined and blank are possible. ` +
          'Pass --allow-make-work to switch it on for this room.'
      )
    }
    const ok = await commitSwitch(recordDir, room, 'practice rhythm on', io)
    closeSharedDb(recordDir)
    return ok ? 0 : 1
  }

  if (cmd === 'off') {
    const by = getOpt(rest, '--by')?.trim()
    if (!by) {
      io.err('off requires --by="<keeper>"')
      return 2
    }
    const st = readRhythm(recordDir)
    if (st.state === 'absent') {
      io.out('The practice rhythm was never turned on for this agent; nothing to turn off.')
      return 0
    }
    if (st.state === 'malformed') {
      io.err(`${RHYTHM_FILE} is refused (${st.reason}); fix or remove it by hand. It is not running.`)
      return 1
    }
    const next: PracticeRhythmFile = { ...st.rhythm, enabled: false, disabledBy: by, disabledAt: new Date().toISOString() }
    // Only the name is new here; a switch that is already off-limits must still be turnable off.
    if (jsonTripsParaphraseCheck(JSON.stringify(by), by)) {
      io.err(PARAPHRASE_REFUSAL)
      return 2
    }
    noteRoomWrite(recordDir, next.room, rhythmPath)
    writeJson(rhythmPath, next)
    io.out(`Practice rhythm off for ${agent.agentId}. Turned off by ${by} at ${next.disabledAt}.`)
    const ok = await commitSwitch(recordDir, next.room, 'practice rhythm off', io)
    closeSharedDb(recordDir)
    return ok ? 0 : 1
  }

  if (cmd === 'status') {
    const st = readRhythm(recordDir)
    const lock = inspectRhythmLock(recordDir)
    const report: Record<string, unknown> = { agentId: agent.agentId, state: st.state }
    if (st.state === 'malformed') report.reason = st.reason
    if (st.state === 'on' || st.state === 'off') {
      const r = st.rhythm
      const local = localMoment(new Date(), r.timezone)
      const today = summarizeDay(recordDir, local.date)
      Object.assign(report, {
        at: r.at,
        timezone: r.timezone,
        weekdays: r.weekdays ?? 'every day',
        room: r.room,
        invitation: r.invitation ? 'keeper text' : 'house default',
        enabledBy: r.enabledBy,
        enabledAt: r.enabledAt,
        ...(r.disabledBy ? { disabledBy: r.disabledBy, disabledAt: r.disabledAt } : {}),
        makeWork: roomHasCapability(r.room, 'make_work', { recordDir }),
        today: {
          date: local.date,
          outcome: today.outcome?.outcome ?? null,
          houseFaults: today.entries.filter((e) => e.houseFault).length,
          attempts: today.attempts,
        },
      })
    }
    report.lock = lock.held ? { held: true, live: lock.live, pid: lock.pid, since: lock.startedAt } : { held: false }
    if (rest.includes('--json')) {
      io.out(JSON.stringify(report, null, 2))
      return 0
    }
    if (st.state === 'absent') io.out(`Practice rhythm for ${agent.agentId}: off (never turned on).`)
    else if (st.state === 'malformed') io.out(`Practice rhythm for ${agent.agentId}: not running; ${RHYTHM_FILE} is refused (${st.reason}).`)
    else {
      const t = report.today as { date: string; outcome: string | null; houseFaults: number; attempts: number }
      io.out(`Practice rhythm for ${agent.agentId}: ${st.state}.`)
      io.out(`  At ${st.rhythm.at} ${st.rhythm.timezone}, ${Array.isArray(report.weekdays) ? (report.weekdays as string[]).join(', ') : 'every day'}, room "${st.rhythm.room}".`)
      io.out(`  Turned on by ${st.rhythm.enabledBy} at ${st.rhythm.enabledAt}.${st.rhythm.disabledBy ? ` Turned off by ${st.rhythm.disabledBy} at ${st.rhythm.disabledAt}.` : ''}`)
      io.out(`  make_work in that room: ${report.makeWork ? 'yes' : 'no (only declined and blank are possible)'}.`)
      io.out(
        `  Today (${t.date}): ${t.outcome ?? 'no outcome'}; ${t.attempts} attempt(s), ${t.houseFaults} house fault(s).`
      )
    }
    io.out(
      lock.held
        ? `  Lock: held by process ${lock.pid ?? 'unknown'} since ${lock.startedAt ?? 'unknown'}${lock.live ? '' : ' (stale; the next run takes it over)'}.`
        : '  Lock: free.'
    )
    return 0
  }

  // run-now: first commit what an earlier process noted and never committed.
  await commitLeftoverRoomMemory(recordDir)
  const rhythm = createPracticeRhythm({ recordDir, speakImpl: opts.speakImpl })
  const res = await rhythm.runNow()
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  if (res.action === 'ran') {
    if (res.entry.houseFault) {
      io.err(`${res.entry.date}: house fault (${res.entry.houseFault}); no outcome recorded for the agent.`)
      return 1
    }
    io.out(`${res.entry.date}: ${res.entry.outcome}${res.entry.workId ? ` (${res.entry.workId})` : ''}.`)
    if (res.commit === null && fs.existsSync(path.join(recordDir, '.git'))) {
      io.err(
        'The day is written to the record but not yet committed to its history (see the line above, if any); ' +
          'the next start of the brain or the next run-now commits it.'
      )
      return 1
    }
    return 0
  }
  if (res.action === 'cut') {
    io.err('The run was cut; nothing was recorded.')
    return 1
  }
  const why: Record<string, string> = {
    'has-outcome': 'today already has an outcome; it is not run again',
    absent: 'the practice rhythm is not turned on for this agent',
    off: 'the practice rhythm is off for this agent',
    locked: 'another run holds the lock',
    running: 'a run is already in flight',
    stopped: 'this house is stopped; npm run resume starts it again',
  }
  io.err(`Refused: ${why[res.reason] ?? res.reason}.`)
  return 1
}

if (isMainModule(import.meta)) {
  // In a house (`--house=<dir>` or `SOL27_HOUSE`): the record and keys come from the house.
  // Outside one, nothing changes: this script never read `.env.local`.
  let settings: StartSettings
  try {
    settings = await startSettings(process.argv.slice(2), { dotenv: false })
  } catch (err) {
    if (!(err instanceof HouseError)) throw err
    console.error(err.message)
    process.exit(2)
  }
  const mcp = process.argv.includes('run-now') ? await startMcp(settings) : null
  await mcp?.ready
  runPracticeRhythmCli(withoutHouseArgs(process.argv.slice(2)))
    .finally(() => mcp?.close())
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
