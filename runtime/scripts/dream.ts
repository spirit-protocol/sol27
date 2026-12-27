#!/usr/bin/env node
/**
 * Dreaming CLI (`npm run dream -- <on|off|status|run-now> --record=<dir>` or `--house=<dir>`).
 *
 *   on       --by="<keeper>" [--at=HH:MM] [--timezone=<IANA>]
 *   off      --by="<keeper>"
 *   status   [--json]
 *   run-now  (one real model call per private room with new notes, through the same lock and ledger)
 *
 * `on` and `off` write `practice/dreaming.json` and commit it to the record's history. `--at`
 * defaults to 03:00; the time zone defaults to the practice rhythm's, else the house's, else UTC.
 */
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { isMainModule, RECORD_DIR } from '../src/kernel/config.ts'
import {
  createDreaming,
  DEFAULT_DREAM_AT,
  DREAMING_FILE,
  DREAMING_SCHEMA,
  DREAMS_FILE,
  dreamingFileProblem,
  inspectDreamLock,
  readDreaming,
  readDreams,
  roomPile,
  type DreamingFile,
  type DreamModel,
} from '../src/kernel/dreaming.ts'
import { drainGitQueues } from '../src/kernel/git-queue.ts'
import { HouseError, startSettings, withoutHouseArgs } from '../src/kernel/house.ts'
import { closeSharedDb } from '../src/kernel/index.ts'
import { isValidTimeZone, localMoment, readRhythm } from '../src/kernel/practice-rhythm.ts'
import { getStudioRoomIds, loadAgentManifest } from '../src/kernel/protocol.ts'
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
  'Usage: dream.ts <on|off|status|run-now> --record=<dir> (or --house=<dir>)\n' +
  `  on      --by="<keeper>" [--at=HH:MM (default ${DEFAULT_DREAM_AT})] [--timezone=<IANA zone>]\n` +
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

const PARAPHRASE_REFUSAL =
  'Refused: the record does not accept third-person phrases such as "the author" in its practice ' +
  'settings, and would then fail its own check. Reword the name and try again.'

/** The switch's commit is filed under the studio room (the agent's own room). */
const SWITCH_ROOM = 'studio'

async function commitSwitch(recordDir: string, label: string, io: Out): Promise<boolean> {
  if (!fs.existsSync(path.join(recordDir, '.git'))) {
    io.out('The record is not a Git repository: the file is written but not committed.')
    return true
  }
  const sha = await commitRoomMemory(recordDir, SWITCH_ROOM, label)
  await drainGitQueues(recordDir)
  if (sha) {
    io.out(`Committed to the record's history: ${sha}`)
    return true
  }
  io.err('The file is written, but the commit did not land (see the line above, if any).')
  return false
}

/** The time zone `on` uses when none is given: the rhythm's, else the house's, else UTC. */
function defaultTimeZone(recordDir: string): string {
  const rhythm = readRhythm(recordDir)
  if (rhythm.state === 'on' || rhythm.state === 'off') return rhythm.rhythm.timezone
  const house = (process.env.SOL27_TIMEZONE || '').trim()
  return isValidTimeZone(house) ? house : 'UTC'
}

export async function runDreamCli(
  argv: string[],
  io: Out = defaultIo,
  /** For tests: a stand-in for the model call of `run-now`. */
  opts: { dreamModel?: DreamModel } = {}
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
  const switchPath = path.join(recordDir, DREAMING_FILE)

  if (cmd === 'on') {
    const by = getOpt(rest, '--by')?.trim()
    if (!by) {
      io.err('on requires --by="<keeper>" (who turns dreaming on)')
      return 2
    }
    const at = getOpt(rest, '--at') ?? DEFAULT_DREAM_AT
    const timezone = getOpt(rest, '--timezone') ?? defaultTimeZone(recordDir)
    if (!isValidTimeZone(timezone)) {
      io.err(`Unknown time zone "${timezone}" (use an IANA name such as Europe/Paris or UTC)`)
      return 2
    }
    const next: DreamingFile = {
      schema: DREAMING_SCHEMA,
      enabled: true,
      at,
      timezone,
      enabledBy: by,
      enabledAt: new Date().toISOString(),
    }
    const problem = dreamingFileProblem(next)
    if (problem) {
      io.err(`Refused: ${problem}`)
      return 2
    }
    if (jsonTripsParaphraseCheck(jsonText(next), next)) {
      io.err(PARAPHRASE_REFUSAL)
      return 2
    }
    noteRoomWrite(recordDir, SWITCH_ROOM, switchPath)
    fs.mkdirSync(path.dirname(switchPath), { recursive: true })
    fs.writeFileSync(switchPath, jsonText(next), 'utf8')
    const rooms = getStudioRoomIds(agent)
    io.out(`Dreaming on for ${agent.agentId}: each night at ${at} ${timezone}, private rooms: ${rooms.join(', ')}.`)
    io.out(`Turned on by ${by} at ${next.enabledAt}.`)
    io.out(
      'Cost: one model call per private room with new notes per night, paid by the keeper; none for a room ' +
        'with no new notes. The model gets no tools. Filed memory is not ratified and stays private.'
    )
    const ok = await commitSwitch(recordDir, 'dreaming on', io)
    closeSharedDb(recordDir)
    return ok ? 0 : 1
  }

  if (cmd === 'off') {
    const by = getOpt(rest, '--by')?.trim()
    if (!by) {
      io.err('off requires --by="<keeper>"')
      return 2
    }
    const st = readDreaming(recordDir)
    if (st.state === 'absent') {
      io.out('Dreaming was never turned on for this agent; nothing to turn off.')
      return 0
    }
    if (st.state === 'malformed') {
      io.err(`${DREAMING_FILE} is refused (${st.reason}); fix or remove it by hand. It is not running.`)
      return 1
    }
    if (jsonTripsParaphraseCheck(JSON.stringify(by), by)) {
      io.err(PARAPHRASE_REFUSAL)
      return 2
    }
    const next: DreamingFile = { ...st.dreaming, enabled: false, disabledBy: by, disabledAt: new Date().toISOString() }
    noteRoomWrite(recordDir, SWITCH_ROOM, switchPath)
    fs.writeFileSync(switchPath, jsonText(next), 'utf8')
    io.out(`Dreaming off for ${agent.agentId}. Turned off by ${by} at ${next.disabledAt}.`)
    const ok = await commitSwitch(recordDir, 'dreaming off', io)
    closeSharedDb(recordDir)
    return ok ? 0 : 1
  }

  if (cmd === 'status') {
    const st = readDreaming(recordDir)
    const lock = inspectDreamLock(recordDir)
    const report: Record<string, unknown> = { agentId: agent.agentId, state: st.state }
    if (st.state === 'malformed') report.reason = st.reason
    if (st.state === 'on' || st.state === 'off') {
      const d = st.dreaming
      const ledger = readDreams(recordDir)
      const rooms: Record<string, unknown> = {}
      for (const room of getStudioRoomIds(agent)) {
        const last = ledger.filter((e) => e.room === room).at(-1) ?? null
        let waiting: number | null = null
        try {
          waiting = roomPile(recordDir, room).waiting
        } catch {
          waiting = null
        }
        rooms[room] = {
          notesWaiting: waiting,
          last: last
            ? {
                date: last.date,
                outcome: last.outcome ?? null,
                houseFault: last.houseFault ?? null,
                notesRead: last.notesRead,
                rowsFiled: last.rowsFiled,
                notesPassed: last.notesPassed,
                notesLeft: last.notesLeft,
                rowsRefused: last.rowsRefused,
              }
            : null,
        }
      }
      Object.assign(report, {
        at: d.at,
        timezone: d.timezone,
        today: localMoment(new Date(), d.timezone).date,
        enabledBy: d.enabledBy,
        enabledAt: d.enabledAt,
        ...(d.disabledBy ? { disabledBy: d.disabledBy, disabledAt: d.disabledAt } : {}),
        rooms,
      })
    }
    report.lock = lock.held ? { held: true, live: lock.live, pid: lock.pid, since: lock.startedAt } : { held: false }
    if (rest.includes('--json')) {
      io.out(JSON.stringify(report, null, 2))
      return 0
    }
    if (st.state === 'absent') io.out(`Dreaming for ${agent.agentId}: off (never turned on).`)
    else if (st.state === 'malformed') io.out(`Dreaming for ${agent.agentId}: not running; ${DREAMING_FILE} is refused (${st.reason}).`)
    else {
      io.out(`Dreaming for ${agent.agentId}: ${st.state}.`)
      io.out(`  Each night at ${st.dreaming.at} ${st.dreaming.timezone}.`)
      io.out(
        `  Turned on by ${st.dreaming.enabledBy} at ${st.dreaming.enabledAt}.` +
          (st.dreaming.disabledBy ? ` Turned off by ${st.dreaming.disabledBy} at ${st.dreaming.disabledAt}.` : '')
      )
      for (const [room, info] of Object.entries(report.rooms as Record<string, { notesWaiting: number | null; last: Record<string, unknown> | null }>)) {
        const waiting = info.notesWaiting === null ? 'files unreadable' : `${info.notesWaiting} note(s) waiting`
        const last = info.last
          ? `last ${info.last.date}: ${info.last.outcome ?? `house fault (${info.last.houseFault})`}, filed ${info.last.rowsFiled}, passed ${info.last.notesPassed}, left ${info.last.notesLeft}, refused ${info.last.rowsRefused}`
          : 'never dreamed'
        io.out(`  Room "${room}": ${waiting}; ${last}.`)
      }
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
  const dreaming = createDreaming({ recordDir, dreamModel: opts.dreamModel })
  const res = await dreaming.runNow()
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  if (res.action === 'ran') {
    let faults = 0
    for (const e of res.entries) {
      if (e.houseFault) {
        faults++
        io.err(`${e.date} room "${e.room}": house fault (${e.houseFault}); nothing filed for this room.`)
      } else {
        io.out(
          `${e.date} room "${e.room}": ${e.outcome}; read ${e.notesRead}, filed ${e.rowsFiled}, passed ${e.notesPassed}, ` +
            `left ${e.notesLeft}, refused ${e.rowsRefused}.`
        )
      }
    }
    if (res.commits.some((c) => c === null) && fs.existsSync(path.join(recordDir, '.git'))) {
      io.err(
        'Some of the night is written to the record but not yet committed to its history (see the line above, if any); ' +
          'the next start of the brain or the next run-now commits it.'
      )
      return 1
    }
    return faults > 0 ? 1 : 0
  }
  if (res.action === 'cut') {
    io.err('The run was cut; nothing more was recorded.')
    return 1
  }
  const why: Record<string, string> = {
    'nothing-to-dream': 'no private room has new notes; nothing to do and no model call made',
    absent: 'dreaming is not turned on for this agent',
    off: 'dreaming is off for this agent',
    locked: 'another run holds the lock',
    running: 'a run is already in flight',
    stopped: 'this house is stopped; npm run resume starts it again',
    'ledger-unreadable': `${DREAMS_FILE} exists but cannot be read`,
  }
  if (res.reason === 'nothing-to-dream') {
    io.out(`Nothing to do: ${why[res.reason]}.`)
    return 0
  }
  io.err(`Refused: ${why[res.reason] ?? res.reason}.`)
  return 1
}

if (isMainModule(import.meta)) {
  // In a house (`--house=<dir>` or `SOL27_HOUSE`): the record and keys come from the house.
  try {
    await startSettings(process.argv.slice(2), { dotenv: false })
  } catch (err) {
    if (!(err instanceof HouseError)) throw err
    console.error(err.message)
    process.exit(2)
  }
  runDreamCli(withoutHouseArgs(process.argv.slice(2)))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
