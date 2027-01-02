#!/usr/bin/env node
/**
 * House CLI (`npm run house -- <command> --house=<dir>`).
 *
 *   init    [--record=<path>]           lay out a new house (never creates a record)
 *   move-in --from=<its record> --by=<name> [--sealed=<dir> --keys=<dir> | --sealed-stays="<where>"]
 *                                       bring an agent that already lives into this new home; its old one is only read
 *   set     <field> <value> --by=<name>  change one host fact in house.json (--unset removes one)
 *   status                              layout, code links, host facts, secret NAMES, missing secrets,
 *                                       the last install-log event, backup status
 *   unit    [--backup]                  print a systemd service (or backup service + timer); installs nothing
 *   install <source> --commit=<ref> --by=<name> [--unit=<name> | --no-restart] [--wait=<sec>]
 *                                       install a release from a local Git checkout; rolls back by itself
 *   rollback --by=<name> [--unit=<name> | --no-restart] [--wait=<sec>]
 *                                       swap current and previous, restart, walk
 *   check [--wait=<sec>]                the walk alone, against whatever current is
 *   backup [--to=<dir>] [--keep=<n>] --by=<name>
 *                                       make a restore-proven backup of the record and sealed folder
 *   restore --from=<set dir> --by=<name>
 *                                       restore a proven backup set into a brand-new house folder
 *
 * Secrets are never printed. `secrets.env` is written by the keeper by hand. An install, rollback or
 * check talks to nothing but the house's own brain on 127.0.0.1 (`house-loopback.ts`). Backup and
 * restore make no network call at all and start only `git` and `tar`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { isMainModule } from '../src/kernel/config.ts'
import '../src/kernel/dreaming.ts' // declares its job, whose model may need a key
import {
  backupHouse,
  backupStatus,
  DEFAULT_BACKUP_KEEP,
  restoreHouse,
  systemdBackupUnit,
} from '../src/kernel/house-backup.ts'
import {
  checkRelease,
  DEFAULT_WAIT_MS,
  defaultProcessStarter,
  installRelease,
  installStatus,
  rollbackRelease,
  unitNameProblem,
  unitRestarter,
  type HouseToolDeps,
} from '../src/kernel/house-install.ts'
import { isShelteredGestation } from '../src/kernel/gestation.ts'
import { loopbackGet } from '../src/kernel/house-loopback.ts'
import { loadAgentManifest, loadPracticeManifest } from '../src/kernel/protocol.ts'
import { sealedElsewhere } from '../src/kernel/spirit-record.ts'
import { dayOfMoney } from '../src/kernel/money.ts'
import { isStopped } from '../src/kernel/stop.ts'
import { TOOL_DEFINITIONS } from '../src/kernel/tool-schemas.ts'
import {
  CURRENT_LINK,
  HOST_FACTS,
  HOUSE_ENV,
  HOUSE_FILE,
  HouseError,
  houseDirFromArgs,
  initHouse,
  INSTALL_LOG_FILE,
  ADMIN_TOKEN_NEED,
  adminTokenMissing,
  missingSecrets,
  PREVIOUS_LINK,
  readHouse,
  readSecrets,
  secretMinLength,
  secretUsable,
  recordProblem,
  RELEASES_DIR,
  SECRETS_FILE,
  setHouseFact,
  systemdUnit,
  withoutHouseArgs,
} from '../src/kernel/house.ts'

type Out = { out: (s: string) => void; err: (s: string) => void }

const defaultIo: Out = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
}

const COMMANDS = ['init', 'move-in', 'set', 'status', 'unit', 'install', 'rollback', 'check', 'backup', 'restore']

const USAGE =
  'Usage: npm run house -- <init|move-in|set|status|unit|install|rollback|check|backup|restore> --house=<dir>\n' +
  '  init     [--record=<path>]\n' +
  '  move-in  --from=<its record> --by=<name> [--sealed=<dir> --keys=<dir> | --sealed-stays="<where>"]\n' +
  '  set      <field> <value> --by=<name>    (or: set <field> --unset --by=<name>)\n' +
  '  status\n' +
  '  unit     [--backup]\n' +
  '  install  <source> --commit=<ref> --by=<name> [--unit=<name> | --no-restart] [--wait=<sec>]\n' +
  '  rollback --by=<name> [--unit=<name> | --no-restart] [--wait=<sec>]\n' +
  '  check    [--wait=<sec>]\n' +
  `  backup   [--to=<dir>] [--keep=<n>] --by=<name>    (default keep: ${DEFAULT_BACKUP_KEEP})\n` +
  '  restore  --from=<set dir> --by=<name>\n' +
  `Fields: ${HOST_FACTS.map((f) => f.field).join(', ')}`

function getOpt(argv: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === flag && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) return argv[i + 1]
  }
  return undefined
}

/** Positional words, skipping `--flag=value` and `--flag value` pairs for the flags this CLI takes. */
function positionals(argv: readonly string[]): string[] {
  const valued = new Set(['--record', '--by', '--commit', '--unit', '--wait', '--to', '--keep', '--from', '--sealed', '--keys', '--sealed-stays'])
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      if (valued.has(a) && argv[i + 1] !== undefined) i++
      continue
    }
    out.push(a)
  }
  return out
}

function modeOf(p: string): string | null {
  try {
    return (fs.statSync(p).mode & 0o777).toString(8).padStart(3, '0')
  } catch {
    return null
  }
}

function showValue(v: unknown): string {
  return Array.isArray(v) ? v.join(', ') : String(v)
}

/** What the record's practice asks for by a name no tool here has. */
function unknownCapabilities(recordDir: string): string[] {
  const file = path.join(recordDir, 'practice.json')
  if (!fs.existsSync(file)) return []
  const own = loadPracticeManifest(recordDir) as { capabilities?: unknown }
  return Array.isArray(own.capabilities) ? own.capabilities.map(String).filter((c) => !TOOL_DEFINITIONS.some((t) => t.name === c)) : []
}

/** Files about itself that it wakes with or that have a reader of their own; any other it can look up in its studio. */
const READ_OF_SELF = new Set(['page.md', 'voice.md', 'refusal.md', 'settled.md', 'settled-conduct.md', 'self-memory.md', 'chapter-1-origin-letter.md'])
const unreadOfSelf = (recordDir: string) => {
  const wakesWith = loadAgentManifest(recordDir).wakesWith ?? []
  return fs.existsSync(path.join(recordDir, 'self')) ? fs.readdirSync(path.join(recordDir, 'self')).filter((f) => f.endsWith('.md') && !READ_OF_SELF.has(f) && !wakesWith.includes(`self/${f}`)) : []
}

function status(dir: string, io: Out): number {
  const house = readHouse(dir)
  io.out(`House: ${house.dir}`)
  io.out('Layout:')
  for (const [name, want] of [
    [`${RELEASES_DIR}/`, null],
    ['sealed/', '700'],
    ['keys/', '700'],
    [SECRETS_FILE, '600'],
    [HOUSE_FILE, null],
    [INSTALL_LOG_FILE, null],
  ] as const) {
    const m = modeOf(path.join(house.dir, name))
    io.out(`  ${name.padEnd(20)} ${m === null ? 'missing' : `mode ${m}${want && m !== want ? ` (should be ${want})` : ''}`}`)
  }
  let releases: string[] = []
  try {
    // A name starting with a dot is a half-made folder of an install, never a release.
    releases = fs.readdirSync(path.join(house.dir, RELEASES_DIR)).filter((n) => !n.startsWith('.')).sort()
  } catch {
    // reported above as missing
  }
  io.out(`  releases installed: ${releases.length === 0 ? 'none' : releases.join(', ')}`)
  io.out(`  ${CURRENT_LINK}  -> ${house.current ?? '(none)'}`)
  io.out(`  ${PREVIOUS_LINK} -> ${house.previous ?? '(none)'}`)
  const inst = installStatus(house.dir)
  io.out(`  current release:  ${inst.current ?? '(none)'}`)
  io.out(`  previous release: ${inst.previous ?? '(none)'}`)
  if (inst.last) {
    const e = inst.last
    const bits = ['from', 'to', 'release', 'current', 'set', 'reason', 'field', 'by']
      .filter((k) => e[k] !== undefined && e[k] !== null)
      .map((k) => `${k} ${String(e[k])}`)
    io.out(`  last install-log event: ${e.event} at ${e.at}${bits.length ? ` (${bits.join(', ')})` : ''}`)
  } else {
    io.out('  last install-log event: none')
  }
  if (inst.cutShort) {
    io.out(
      `  WARNING: the last event is install_started with nothing after it: an install was cut short. ` +
        `${CURRENT_LINK} -> ${inst.current ?? '(none)'}. Run: npm run house -- check --house=${house.dir}`
    )
  } else if (inst.busy) {
    io.out(`  note: .house.lock is held by a running install, rollback, check or set`)
  }

  io.out(`Host facts (${HOUSE_FILE}):`)
  for (const fact of HOST_FACTS) {
    const v = house.facts[fact.field]
    io.out(`  ${fact.field.padEnd(22)} ${v === undefined ? '(not set: runtime default)' : showValue(v)}`)
  }

  io.out(`Secrets (${SECRETS_FILE}, names only):`)
  let secretsOk = true
  try {
    const secrets = readSecrets(house.dir)
    const names = [...secrets.keys()].sort()
    io.out(`  present: ${names.length === 0 ? 'none' : names.join(', ')}`)
    for (const name of names) {
      if (!secretUsable(name, secrets.get(name) as string)) {
        io.out(`  too short to be used: ${name} (the doors need at least ${secretMinLength(name)} characters)`)
      }
    }
  } catch (err) {
    secretsOk = false
    io.out(`  refused: ${err instanceof HouseError ? err.message : 'could not be read'}`)
  }

  const recordDir = house.paths.record
  const problem = recordProblem(recordDir)
  const hasRecord = problem === null
  const isRepo = fs.existsSync(path.join(recordDir, '.git'))
  if (hasRecord) io.out(`Record: ${recordDir} (present${isRepo ? ', a Git repository' : ', not a Git repository'})`)
  else io.out(`Record: ${problem}. Nothing in this house will start until it is there.`)
  if (hasRecord) io.out(`  public door: ${isShelteredGestation(loadAgentManifest(recordDir)) ? 'closed' : 'open; whoever reaches the brain is answered (npm run door -- close)'}`)
  if (hasRecord) io.out(isStopped(recordDir) ? '  stopped: it does nothing until npm run resume' : '  not stopped. A pause it had in another program does not count here: if it should rest, npm run stop')
  const away = hasRecord ? sealedElsewhere(recordDir) : null
  for (const line of [away?.words, away?.bad]) if (line) io.out(`  ${line}`)
  const money = hasRecord ? dayOfMoney(recordDir, Number(house.facts.dailyMaxDollars) || null) : null
  if (money) io.out(`  money today (UTC): about $${money.spent.toFixed(2)} of $${money.ceiling}${money.spent >= money.ceiling ? '; it rests until tomorrow' : ''}`)
  const unknown = hasRecord ? unknownCapabilities(recordDir) : []
  if (unknown.length > 0) io.out(`  its practice.json asks for ${unknown.join(', ')}, which this program does not have: nothing comes of it`)
  const unread = hasRecord ? unreadOfSelf(recordDir) : []
  if (unread.length > 0) io.out(`  its self/ holds ${unread.join(', ')}, which it can look up in its studio but does not wake with. Name those it should wake with in agent.json, under "wakesWith"`)
  if (hasRecord && secretsOk) {
    try {
      const missing = missingSecrets(house.dir)
      if (missing.length === 0) io.out('  needed secrets: all present')
      for (const need of missing) {
        const alt = need.anyOf.filter((n) => n !== need.name)
        io.out(`  missing: ${need.name}${alt.length ? ` (or ${alt.join(' or ')})` : ''}, for ${need.why}`)
      }
      // A room key can stand in for the admin token at a door, so the lines above may not name it.
      if (adminTokenMissing(house.dir)) io.out(`  missing for install and check: ${ADMIN_TOKEN_NEED}`)
    } catch (err) {
      io.out(`  needed secrets: could not be worked out (${err instanceof HouseError ? err.message : 'the record could not be read'})`)
    }
  } else if (!hasRecord) {
    io.out('  needed secrets: unknown until the record is there')
  }

  const bstat = backupStatus(house.dir)
  io.out('Backup:')
  io.out(`  backup folder:    ${bstat.backupDir ?? '(not set)'}`)
  if (bstat.backupDir !== null) {
    const devLabel =
      bstat.sameDevice === null
        ? 'unknown (folder does not exist yet)'
        : bstat.sameDevice
          ? 'same device as house (does not survive the disk)'
          : 'different device from house'
    io.out(`  device:           ${devLabel}`)
  }
  if (bstat.backupDir === null) {
    io.out('  newest proven:    not looked for (a backup made with --to is not listed here)')
  } else if (bstat.latest) {
    io.out(
      `  newest proven:    ${bstat.latest.set} (age ${bstat.latest.ageHours.toFixed(1)} hours, HEAD ${bstat.latest.recordHead})`
    )
  } else {
    io.out(`  newest proven:    no proven backup${bstat.problem ? ` (${bstat.problem})` : ''}`)
  }
  return 0
}

/** install, rollback and check: the restart and wait flags, then the kernel. */
async function releaseCommand(
  cmd: 'install' | 'rollback' | 'check',
  dir: string,
  rest: readonly string[],
  words: readonly string[],
  io: Out
): Promise<number> {
  const waitRaw = getOpt(rest, '--wait')
  let waitMs = DEFAULT_WAIT_MS
  if (waitRaw !== undefined) {
    if (!/^\d{1,4}$/.test(waitRaw.trim()) || Number(waitRaw) < 1 || Number(waitRaw) > 3600) {
      io.err('--wait must be a whole number of seconds from 1 to 3600')
      return 2
    }
    waitMs = Number(waitRaw) * 1000
  }
  const deps: HouseToolDeps = { run: defaultProcessStarter, get: loopbackGet, restart: null, out: io.out, waitMs }
  if (cmd !== 'check') {
    const unit = getOpt(rest, '--unit')
    const noRestart = rest.includes('--no-restart')
    if ((unit === undefined) === !noRestart) {
      io.err(`${cmd} needs exactly one of --unit=<name> (systemctl restart <name>) or --no-restart`)
      return 2
    }
    if (unit !== undefined) {
      const problem = unitNameProblem(unit)
      if (problem) {
        io.err(problem)
        return 2
      }
      deps.restart = unitRestarter(unit, defaultProcessStarter)
    }
    const by = getOpt(rest, '--by')
    if (!by || !by.trim()) {
      io.err(`${cmd} refused: say who is making the change with --by=<name>`)
      return 2
    }
    if (cmd === 'install') {
      const source = words[1]
      const commit = getOpt(rest, '--commit')
      if (!source || !commit || words.length > 2) {
        io.err('install needs <source> (a local Git checkout of the kit) and --commit=<ref>')
        return 2
      }
      return (await installRelease(dir, { source, commit, by }, deps)).code
    }
    return (await rollbackRelease(dir, { by }, deps)).code
  }
  return (await checkRelease(dir, deps)).code
}

export async function runHouseCli(argv: readonly string[], io: Out = defaultIo): Promise<number> {
  let dir: string | null
  try {
    dir = houseDirFromArgs(argv)
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err))
    return 2
  }
  const rest = withoutHouseArgs(argv)
  const words = positionals(rest)
  const cmd = words[0]
  if (!cmd || !COMMANDS.includes(cmd)) {
    io.err(USAGE)
    return 2
  }
  if (!dir) {
    io.err(`${cmd} needs --house=<dir> (or ${HOUSE_ENV})`)
    return 2
  }
  try {
    if (cmd === 'init') {
      const record = getOpt(rest, '--record')
      const res = initHouse(dir, record !== undefined ? { record } : {})
      io.out(`House laid out at ${res.dir}: ${res.created.join(', ')}.`)
      io.out(`Next: put secrets in ${path.join(res.dir, SECRETS_FILE)} by hand (keep mode 0600); the record goes at ${readHouse(res.dir).paths.record}.`)
      return 0
    }
    if (cmd === 'move-in') {
      const from = getOpt(rest, '--from')
      if (!from?.trim()) {
        io.err('move-in needs --from=<its record>, and --by=<name>')
        return 2
      }
      const { moveIn } = await import('../src/kernel/moving-in.ts')
      const given = (flag: string) => getOpt(rest, flag) ?? (rest.includes(flag) ? '' : undefined)
      const moved = moveIn({ from, sealed: given('--sealed'), keys: given('--keys'), sealedStays: given('--sealed-stays'), house: dir, by: getOpt(rest, '--by') ?? '' })
      io.out(`${moved.name} has moved in at ${moved.house}. The old home was only read. Never run both.`)
      if (moved.sealedFrom) io.out(`The people it has sealed came from ${moved.sealedFrom}.`)
      for (const line of moved.changed) io.out(`- ${line}`)
      if (moved.left.length > 0) io.out(`- Left where they were, because nothing here reads them: ${moved.left.join(', ')}.`)
      for (const line of moved.failed) io.out(`- Its record does not verify, and its door will not open until it does. ${line}`)
      io.out('')
      return status(dir, io)
    }
    if (cmd === 'set') {
      const field = words[1]
      const unset = rest.includes('--unset')
      const raw = words[2]
      const by = getOpt(rest, '--by')
      if (!field || (!unset && raw === undefined) || (unset && raw !== undefined)) {
        io.err('set needs <field> <value> (or <field> --unset) and --by=<name>')
        return 2
      }
      if (!by || !by.trim()) {
        io.err('set refused: say who is making the change with --by=<name>')
        return 2
      }
      const res = setHouseFact(dir, field, unset ? null : raw, by)
      const fmt = (v: unknown) => (v === null ? '(not set)' : showValue(v))
      io.out(`${res.field}: ${fmt(res.old)} -> ${fmt(res.new)} (by ${res.log.by}, logged in ${INSTALL_LOG_FILE}).`)
      if (field === 'stopGraceSec' && typeof res.new === 'number') {
        io.out(
          `The service file's stop timeout must now be at least ${res.new + 5} seconds (TimeoutStopSec=${res.new + 5}); print a new one with: npm run house -- unit --house=${path.resolve(dir)}`
        )
      }
      // The backup facts are read by the backup and install commands, never by the brain.
      if (res.field === 'backupDir' || res.field === 'backupMaxAgeHours') {
        io.out('No restart is needed: backup and install read this themselves.')
      } else {
        io.out('A running brain reads host facts at start; restart it for the change to take effect.')
      }
      return 0
    }
    if (cmd === 'status') return status(dir, io)
    if (cmd === 'install' || cmd === 'rollback' || cmd === 'check') return await releaseCommand(cmd, dir, rest, words, io)
    if (cmd === 'backup') {
      const by = getOpt(rest, '--by')
      if (!by || !by.trim()) {
        io.err('backup refused: say who is running this command with --by=<name>')
        return 2
      }
      const to = getOpt(rest, '--to')
      const keepRaw = getOpt(rest, '--keep')
      let keep: number | undefined
      if (keepRaw !== undefined) {
        if (!/^\d{1,5}$/.test(keepRaw.trim()) || Number(keepRaw) < 1) {
          io.err('--keep must be a whole number of at least 1')
          return 2
        }
        keep = Number(keepRaw)
      }
      return (await backupHouse(dir, { to, keep, by }, { run: defaultProcessStarter, out: io.out })).code
    }
    if (cmd === 'restore') {
      const from = getOpt(rest, '--from')
      const by = getOpt(rest, '--by')
      if (!from || !from.trim()) {
        io.err('restore refused: pass --from=<set dir>')
        return 2
      }
      if (!by || !by.trim()) {
        io.err('restore refused: say who is running this command with --by=<name>')
        return 2
      }
      return (await restoreHouse(dir, { from, by }, { run: defaultProcessStarter, out: io.out })).code
    }
    // unit
    if (rest.includes('--backup')) {
      io.out(systemdBackupUnit(dir).trimEnd())
      return 0
    }
    io.out(systemdUnit(dir).trimEnd())
    return 0
  } catch (err) {
    if (err instanceof HouseError) {
      io.err(err.message)
      return 2
    }
    throw err
  }
}

if (isMainModule(import.meta)) {
  runHouseCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
