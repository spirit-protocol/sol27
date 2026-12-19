/**
 * Practice Rhythm (`runtime/src/kernel/practice-rhythm.ts`).
 *
 * A clock inside the house that, for one agent whose keeper turned it on, opens one private turn at
 * a set local time and records what came of it. Off at birth: with no `practice/rhythm.json`, or
 * with `enabled: false`, a tick reads one file and does nothing else.
 *
 *   - `practice/rhythm.json` (`practice-rhythm/1`): the keeper's switch, committed to the record.
 *   - `practice/days.jsonl`: append-only ledger, one line per attempt. It never holds the agent's
 *     words; a declined turn's words stay in the room's own private transcript.
 *   - `.cache/practice-rhythm.lock`: exclusive lock (process id, start time), not part of the record.
 *
 * Outcomes: `made` (a `make_work` in that turn), `declined` (an answer, nothing made), `blank` (no
 * answer, nothing made: the turn's silence, kept in the room's transcript as a silence row). A provider error or other turn failure is a house fault, never an outcome;
 * but a work written before the house failed or a stop cut the run still makes the day `made`
 * (with `houseFaultAfterWork`), and the day is not run again.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProviderCircuitBreaker } from './failover.ts'
import { speak } from './mind.ts'
import { getStudioRoomIds, loadAgentManifest, roomHasCapability, scopeForAgentRoom } from './protocol.ts'
import { commitRoomMemory, noteRoomWrite, watchMadeWorks } from './tools.ts'
import { runTurn } from './turn.ts'

export const RHYTHM_SCHEMA = 'practice-rhythm/1'
export const DAY_SCHEMA = 'practice-day/1'
export const RHYTHM_FILE = 'practice/rhythm.json'
export const DAYS_FILE = 'practice/days.jsonl'
export const LOCK_FILE = '.cache/practice-rhythm.lock'

/** Attempts per local day, the first included, when the house fails (provider error, turn failure). */
export const DEFAULT_MAX_ATTEMPTS_PER_DAY = 3
/** Minimum time between the end of a failed attempt and the next attempt the same local day. */
export const DEFAULT_RETRY_SPACING_MS = 30 * 60_000
/** Interval of the brain's clock. */
export const DEFAULT_TICK_INTERVAL_MS = 60_000
/** A takeover guard older than this was left by a process that died mid-takeover. */
const TAKEOVER_GUARD_STALE_MS = 30_000
/** A lock file with unreadable content younger than this is still being written by its holder. */
const LOCK_WRITE_WINDOW_MS = 5_000

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type Weekday = (typeof WEEKDAYS)[number]

export interface PracticeRhythmFile {
  schema: typeof RHYTHM_SCHEMA
  enabled: boolean
  at: string
  timezone: string
  weekdays?: Weekday[]
  invitation?: string
  room: string
  enabledBy: string
  enabledAt: string
  disabledBy?: string
  disabledAt?: string
}

export type PracticeOutcome = 'made' | 'declined' | 'blank'
export type HouseFault = 'provider_error' | 'turn_error'

export interface PracticeDayEntry {
  schema: typeof DAY_SCHEMA
  date: string
  attempt: number
  trigger: 'clock' | 'run-now'
  room: string
  outcome?: PracticeOutcome
  houseFault?: HouseFault
  workId?: string
  /** On a `made` day: the house failed (or a stop cut the run) after the work was written. */
  houseFaultAfterWork?: HouseFault | 'stopped'
  model: string | null
  startedAt: string
  endedAt: string
}

export type RhythmState =
  | { state: 'absent' }
  | { state: 'malformed'; reason: string }
  | { state: 'off'; rhythm: PracticeRhythmFile }
  | { state: 'on'; rhythm: PracticeRhythmFile }

const KNOWN_KEYS = new Set([
  'schema',
  'enabled',
  'at',
  'timezone',
  'weekdays',
  'invitation',
  'room',
  'enabledBy',
  'enabledAt',
  'disabledBy',
  'disabledAt',
])

const AT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/** True for an IANA time zone name that `Intl` knows (`UTC` included; bare offsets refused). */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)*$/.test(tz)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function isIsoInstant(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v))
}

function nonEmptyText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max
}

/**
 * Validate a parsed rhythm file against `practice-rhythm/1` and the agent's rooms. Returns the
 * reason it is refused, or null. Never fills in or corrects a field (only `room` has a default).
 */
export function rhythmFileProblem(raw: unknown, recordDir: string): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not a JSON object'
  const r = raw as Record<string, unknown>
  for (const k of Object.keys(r)) if (!KNOWN_KEYS.has(k)) return `unknown field "${k}"`
  if (r.schema !== RHYTHM_SCHEMA) return `schema must be "${RHYTHM_SCHEMA}"`
  if (typeof r.enabled !== 'boolean') return 'enabled must be true or false'
  if (typeof r.at !== 'string' || !AT_RE.test(r.at)) return 'at must be HH:MM (24 hour)'
  if (!isValidTimeZone(r.timezone)) return 'timezone must be an IANA time zone name'
  if (r.weekdays !== undefined) {
    if (!Array.isArray(r.weekdays) || r.weekdays.length === 0) return 'weekdays must be a non-empty list'
    for (const d of r.weekdays) if (!WEEKDAYS.includes(d as Weekday)) return `unknown weekday "${String(d)}"`
    if (new Set(r.weekdays).size !== r.weekdays.length) return 'weekdays has a repeat'
  }
  if (r.invitation !== undefined && !nonEmptyText(r.invitation, 4000)) {
    return 'invitation must be non-empty text (at most 4000 characters)'
  }
  if (r.room !== undefined && typeof r.room !== 'string') return 'room must be a room id'
  if (!nonEmptyText(r.enabledBy, 200)) return 'enabledBy must name who turned it on'
  if (!isIsoInstant(r.enabledAt)) return 'enabledAt must be an ISO date and time'
  if (r.disabledBy !== undefined && !nonEmptyText(r.disabledBy, 200)) return 'disabledBy must be non-empty text'
  if (r.disabledAt !== undefined && !isIsoInstant(r.disabledAt)) return 'disabledAt must be an ISO date and time'
  const room = typeof r.room === 'string' ? r.room : 'studio'
  let agent
  try {
    agent = loadAgentManifest(recordDir)
  } catch (err) {
    return `agent.json unreadable: ${err instanceof Error ? err.message : String(err)}`
  }
  if (!getStudioRoomIds(agent).includes(room)) return `room "${room}" is not a private room of this agent`
  try {
    if (scopeForAgentRoom(room, agent).visibility !== 'private') return `room "${room}" is not private`
  } catch {
    return `room "${room}" is not a private room of this agent`
  }
  return null
}

/** Read `practice/rhythm.json` without side effects. */
export function readRhythm(recordDir: string): RhythmState {
  const file = path.join(recordDir, RHYTHM_FILE)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' }
    return { state: 'malformed', reason: `unreadable (${(err as NodeJS.ErrnoException).code ?? 'error'})` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { state: 'malformed', reason: 'not valid JSON' }
  }
  const problem = rhythmFileProblem(parsed, recordDir)
  if (problem) return { state: 'malformed', reason: problem }
  const rhythm = { room: 'studio', ...(parsed as object) } as PracticeRhythmFile
  return rhythm.enabled ? { state: 'on', rhythm } : { state: 'off', rhythm }
}

export interface LocalMoment {
  /** Local calendar date `YYYY-MM-DD`. */
  date: string
  /** Minutes since local midnight as shown on a wall clock (0..1439). */
  minutes: number
  weekday: Weekday
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

/** Wall-clock date, time and weekday of `now` in `timeZone`, from `Intl` (handles daylight saving). */
export function localMoment(now: Date, timeZone: string): LocalMoment {
  let f = formatterCache.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    })
    formatterCache.set(timeZone, f)
  }
  const parts: Record<string, string> = {}
  for (const p of f.formatToParts(now)) parts[p.type] = p.value
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
    weekday: parts.weekday.toLowerCase().slice(0, 3) as Weekday,
  }
}

function atMinutes(at: string): number {
  const m = at.match(AT_RE)
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0
}

/** Read every well-formed ledger line (lines that do not parse are skipped). */
export function readDays(recordDir: string): PracticeDayEntry[] {
  let text: string
  try {
    text = fs.readFileSync(path.join(recordDir, DAYS_FILE), 'utf8')
  } catch {
    return []
  }
  const out: PracticeDayEntry[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as PracticeDayEntry
      if (row && typeof row === 'object' && typeof row.date === 'string') out.push(row)
    } catch {
      // A torn line is not an attempt.
    }
  }
  return out
}

export interface DaySummary {
  date: string
  entries: PracticeDayEntry[]
  outcome: PracticeDayEntry | null
  attempts: number
  lastEndedAtMs: number | null
}

export function summarizeDay(recordDir: string, date: string): DaySummary {
  const entries = readDays(recordDir).filter((e) => e.date === date)
  const outcome = entries.find((e) => typeof e.outcome === 'string') ?? null
  const ends = entries.map((e) => Date.parse(e.endedAt)).filter((n) => Number.isFinite(n))
  return { date, entries, outcome, attempts: entries.length, lastEndedAtMs: ends.length ? Math.max(...ends) : null }
}

/**
 * The house's invitation: the date, that this is the practice time the keeper set, and that nothing
 * is required. Two sentences, no voice of its own.
 */
export function defaultInvitation(now: Date, timeZone: string, canMakeWork: boolean): string {
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(now)
  const choices = canMakeWork ? 'you may make a work, decline, or leave the day blank' : 'you may decline or leave the day blank'
  return `Today is ${day}, and this is the practice time your keeper set. Nothing is required: ${choices}.`
}

// ── Lock ────────────────────────────────────────────────────────────────────────────────────────

interface LockHolder {
  pid: number
  host: string
  startedAt: string
  processStartedAt: string
  token: string
}

const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString()

function readHolder(lockPath: string): { holder: LockHolder | null; mtimeMs: number } | null {
  let text: string
  let mtimeMs: number
  try {
    mtimeMs = fs.statSync(lockPath).mtimeMs
    text = fs.readFileSync(lockPath, 'utf8')
  } catch {
    return null // gone
  }
  try {
    const h = JSON.parse(text) as LockHolder
    if (h && typeof h.pid === 'number' && typeof h.token === 'string') return { holder: h, mtimeMs }
  } catch {
    // fall through
  }
  return { holder: null, mtimeMs }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether the lock's holder must be respected. A slow holder is never treated as hung. */
function holderIsLive(seen: { holder: LockHolder | null; mtimeMs: number }, now = Date.now()): boolean {
  const h = seen.holder
  if (!h) return now - seen.mtimeMs < LOCK_WRITE_WINDOW_MS // still being written
  if (h.host !== os.hostname()) return true // cannot check another machine's processes
  if (h.pid === process.pid) return h.processStartedAt === PROCESS_STARTED_AT // same pid, earlier life = dead
  return pidAlive(h.pid)
}

/** Remove a dead holder's lock under an exclusive takeover guard, so two takers cannot both win. */
function takeOverStaleLock(lockPath: string, seen: LockHolder | null): void {
  const guard = `${lockPath}.takeover`
  let fd: number
  try {
    fd = fs.openSync(guard, 'wx')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        if (Date.now() - fs.statSync(guard).mtimeMs > TAKEOVER_GUARD_STALE_MS) fs.unlinkSync(guard)
      } catch {
        // another taker cleaned it
      }
    }
    return
  }
  try {
    fs.closeSync(fd)
    const now = readHolder(lockPath)
    if (!now) return
    const same = seen === null ? now.holder === null : now.holder?.token === seen.token
    if (same && !holderIsLive(now)) fs.unlinkSync(lockPath)
  } finally {
    try {
      fs.unlinkSync(guard)
    } catch {
      // already gone
    }
  }
}

export interface HeldLock {
  release(): void
}

/**
 * Take the record's rhythm lock (exclusive create), or return null when a live holder has it. A
 * lock left by a dead process on this machine is taken over.
 */
export function acquireRhythmLock(recordDir: string): HeldLock | null {
  const lockPath = path.join(recordDir, LOCK_FILE)
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const holder: LockHolder = {
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    processStartedAt: PROCESS_STARTED_AT,
    token: crypto.randomUUID(),
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number
    try {
      fd = fs.openSync(lockPath, 'wx')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const seen = readHolder(lockPath)
      if (seen === null) continue // released meanwhile: try again
      if (holderIsLive(seen)) return null
      takeOverStaleLock(lockPath, seen.holder)
      continue
    }
    try {
      fs.writeSync(fd, `${JSON.stringify(holder)}\n`)
    } finally {
      fs.closeSync(fd)
    }
    return {
      release() {
        const now = readHolder(lockPath)
        if (now?.holder?.token === holder.token) {
          try {
            fs.unlinkSync(lockPath)
          } catch {
            // already gone
          }
        }
      },
    }
  }
  return null
}

/** Who holds the lock now, if anyone (for `status`). */
export function inspectRhythmLock(recordDir: string): { held: boolean; live: boolean; pid: number | null; startedAt: string | null } {
  const seen = readHolder(path.join(recordDir, LOCK_FILE))
  if (!seen) return { held: false, live: false, pid: null, startedAt: null }
  return { held: true, live: holderIsLive(seen), pid: seen.holder?.pid ?? null, startedAt: seen.holder?.startedAt ?? null }
}

// ── Scheduler ───────────────────────────────────────────────────────────────────────────────────

export interface PracticeRhythmOptions {
  recordDir: string
  speakImpl?: typeof speak
  breaker?: ProviderCircuitBreaker
  /** Injectable clock; defaults to the system clock. */
  clock?: () => Date
  maxAttemptsPerDay?: number
  retrySpacingMs?: number
  /** Where notes go (default: stdout for runs, stderr for faults and refusals). */
  log?: (line: string, kind: 'info' | 'warn') => void
}

export type TickResult =
  | { action: 'none'; reason: string }
  | { action: 'ran'; entry: PracticeDayEntry; commit: string | null }
  | { action: 'cut'; date: string }

interface ActiveRun {
  controller: AbortController
  decided: boolean
  done: Promise<void>
}

/** Paths warned about once per process, keyed by record + file content. */
const warnedMalformed = new Map<string, string>()

export class PracticeRhythm {
  readonly recordDir: string
  private readonly speakImpl: typeof speak
  private readonly breaker: ProviderCircuitBreaker
  private readonly clock: () => Date
  private readonly maxAttempts: number
  private readonly retrySpacingMs: number
  private readonly log: (line: string, kind: 'info' | 'warn') => void
  private active: ActiveRun | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private halted = false

  constructor(opts: PracticeRhythmOptions) {
    this.recordDir = path.resolve(opts.recordDir)
    this.speakImpl = opts.speakImpl ?? speak
    this.breaker = opts.breaker ?? new ProviderCircuitBreaker()
    this.clock = opts.clock ?? (() => new Date())
    this.maxAttempts = Math.max(1, Math.floor(opts.maxAttemptsPerDay ?? DEFAULT_MAX_ATTEMPTS_PER_DAY))
    this.retrySpacingMs = Math.max(0, opts.retrySpacingMs ?? DEFAULT_RETRY_SPACING_MS)
    this.log =
      opts.log ??
      ((line, kind) => (kind === 'warn' ? process.stderr : process.stdout).write(`[practice-rhythm] ${line}\n`))
  }

  /** True while a run is in flight. */
  get running(): boolean {
    return this.active !== null
  }

  /** Start the clock: one tick now, then one every `intervalMs` (`unref`'d). */
  start(intervalMs = DEFAULT_TICK_INTERVAL_MS): void {
    if (this.timer || this.halted) return
    const fire = () => {
      this.tick().catch((err) => this.log(`tick failed: ${err instanceof Error ? err.message : String(err)}`, 'warn'))
    }
    this.timer = setInterval(fire, intervalMs)
    this.timer.unref()
    fire()
  }

  /** Stop starting runs (the graceful stop calls this first). A run in flight continues. */
  halt(): void {
    this.halted = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Resolves when no run is in flight. */
  async idle(): Promise<void> {
    while (this.active) await this.active.done
  }

  /** Abort a run in flight (the stop's grace ran out). Returns 1 if a run was cut before its outcome. */
  cut(): number {
    const run = this.active
    if (!run || run.decided) return 0
    run.controller.abort()
    return 1
  }

  private warnMalformed(reason: string): void {
    let content = ''
    try {
      content = fs.readFileSync(path.join(this.recordDir, RHYTHM_FILE), 'utf8')
    } catch {
      content = reason
    }
    const sig = crypto.createHash('sha256').update(content).digest('hex')
    if (warnedMalformed.get(this.recordDir) === sig) return
    warnedMalformed.set(this.recordDir, sig)
    this.log(`${RHYTHM_FILE} refused (${reason}); doing nothing until it is fixed`, 'warn')
  }

  /** One clock step. Does nothing for an agent whose rhythm is absent or off. */
  async tick(now: Date = this.clock()): Promise<TickResult> {
    if (this.halted) return { action: 'none', reason: 'halted' }
    const st = readRhythm(this.recordDir)
    if (st.state === 'absent') return { action: 'none', reason: 'absent' }
    if (st.state === 'malformed') {
      this.warnMalformed(st.reason)
      return { action: 'none', reason: 'malformed' }
    }
    warnedMalformed.delete(this.recordDir)
    if (st.state === 'off') return { action: 'none', reason: 'off' }
    if (this.active) return { action: 'none', reason: 'running' }
    const rhythm = st.rhythm
    const local = localMoment(now, rhythm.timezone)
    if (rhythm.weekdays && !rhythm.weekdays.includes(local.weekday)) return { action: 'none', reason: 'not-a-practice-day' }
    if (local.minutes < atMinutes(rhythm.at)) return { action: 'none', reason: 'before-time' }
    const day = summarizeDay(this.recordDir, local.date)
    const gate = this.clockGate(day, now)
    if (gate) return { action: 'none', reason: gate }
    return this.runGuarded(rhythm, now, local.date, 'clock')
  }

  /** Run today's turn now, through the same lock and ledger. Refuses a day that has an outcome. */
  async runNow(now: Date = this.clock()): Promise<TickResult> {
    const st = readRhythm(this.recordDir)
    if (st.state === 'malformed') return { action: 'none', reason: `malformed: ${st.reason}` }
    if (st.state !== 'on') return { action: 'none', reason: st.state }
    if (this.active) return { action: 'none', reason: 'running' }
    const date = localMoment(now, st.rhythm.timezone).date
    if (summarizeDay(this.recordDir, date).outcome) return { action: 'none', reason: 'has-outcome' }
    return this.runGuarded(st.rhythm, now, date, 'run-now')
  }

  private clockGate(day: DaySummary, now: Date): string | null {
    if (day.outcome) return 'has-outcome'
    if (day.attempts >= this.maxAttempts) return 'attempts-spent'
    if (day.lastEndedAtMs !== null && now.getTime() - day.lastEndedAtMs < this.retrySpacingMs) return 'retry-spacing'
    return null
  }

  private async runGuarded(
    rhythm: PracticeRhythmFile,
    now: Date,
    date: string,
    trigger: 'clock' | 'run-now'
  ): Promise<TickResult> {
    // Synchronous from here to the lock, so two schedulers in one process cannot both pass.
    const lock = acquireRhythmLock(this.recordDir)
    if (!lock) return { action: 'none', reason: 'locked' }
    let finish!: () => void
    const run: ActiveRun = {
      controller: new AbortController(),
      decided: false,
      done: new Promise<void>((resolve) => {
        finish = resolve
      }),
    }
    this.active = run
    try {
      // Another process may have finished this day while we waited for nothing: re-read under the lock.
      const day = summarizeDay(this.recordDir, date)
      if (day.outcome) return { action: 'none', reason: 'has-outcome' }
      if (trigger === 'clock') {
        const gate = this.clockGate(day, now)
        if (gate) return { action: 'none', reason: gate }
      }
      return await this.runTurnAndRecord(rhythm, now, date, trigger, day.attempts + 1, run)
    } finally {
      lock.release()
      this.active = null
      finish()
    }
  }

  private async runTurnAndRecord(
    rhythm: PracticeRhythmFile,
    now: Date,
    date: string,
    trigger: 'clock' | 'run-now',
    attempt: number,
    run: ActiveRun
  ): Promise<TickResult> {
    const recordDir = this.recordDir
    const room = rhythm.room
    const canMakeWork = roomHasCapability(room, 'make_work', { recordDir })
    const invitation = rhythm.invitation ?? defaultInvitation(now, rhythm.timezone, canMakeWork)
    const startedAt = now.toISOString()
    let providerFailed = false
    const speakImpl = this.speakImpl
    const watchedSpeak: typeof speak = async (params) => {
      try {
        return await speakImpl(params)
      } catch (err) {
        providerFailed = true
        throw err
      }
    }

    // Works this attempt wrote, reported by `make_work` from inside this turn's own async context only
    // (a chat running at the same time, or another process, never reports here).
    const madeIds: string[] = []
    const signal = run.controller.signal
    const turn = watchMadeWorks(
      (id) => madeIds.push(id),
      () =>
        runTurn(
          {
            room,
            history: [{ role: 'user', text: invitation }],
            userMessage: invitation,
            speakerName: 'practice-rhythm',
            recordDir,
            breaker: this.breaker,
            signal,
            deferMemoryCommit: true,
          },
          watchedSpeak
        )
    )
    turn.catch(() => {}) // a turn that rejects after a cut is not waited for
    const cutSignal = new Promise<'cut'>((resolve) => {
      if (signal.aborted) resolve('cut')
      else signal.addEventListener('abort', () => resolve('cut'), { once: true })
    })

    let result: Awaited<ReturnType<typeof runTurn>> | null = null
    let failed = false
    try {
      const settled = await Promise.race([turn, cutSignal])
      if (settled !== 'cut') result = settled
    } catch {
      failed = true
    }
    const stopped = signal.aborted && !result
    const workId = madeWorkId(recordDir, madeIds)
    if (stopped) {
      // A cut turn may still write after this point (its invitation line, marked as a house fault):
      // commit that once the turn settles. A process that exits first leaves it to the next private turn.
      void turn.then(
        () => commitRoomMemory(recordDir, room, 'practice rhythm, cut by a stop'),
        () => commitRoomMemory(recordDir, room, 'practice rhythm, cut by a stop')
      )
    }

    if (stopped && !workId) {
      // Cut by a stop before anything was made: no ledger line; the next start runs today.
      void commitRoomMemory(recordDir, room, 'practice rhythm, cut by a stop')
      return { action: 'cut', date }
    }
    run.decided = true

    const entry: PracticeDayEntry = {
      schema: DAY_SCHEMA,
      date,
      attempt,
      trigger,
      room,
      model: result?.modelId ?? null,
      startedAt,
      endedAt: this.clock().toISOString(),
    }
    const fault: HouseFault | null = failed || !result ? (providerFailed ? 'provider_error' : 'turn_error') : null
    if (workId) {
      // A work made in this attempt is the day's outcome, whatever the house did afterwards.
      entry.outcome = 'made'
      entry.workId = workId
      if (stopped) entry.houseFaultAfterWork = 'stopped'
      else if (fault) entry.houseFaultAfterWork = fault
    } else if (fault) {
      entry.houseFault = fault
    } else {
      entry.outcome = result!.silent ? 'blank' : 'declined'
    }
    // Keep the ledger's key order stable for readers.
    const line = JSON.stringify(entry)
    const daysPath = path.join(recordDir, DAYS_FILE)
    fs.mkdirSync(path.dirname(daysPath), { recursive: true })
    fs.appendFileSync(daysPath, `${line}\n`, 'utf8')
    noteRoomWrite(recordDir, room, daysPath)
    // A hand-edited switch is carried into history with the day it governed.
    noteRoomWrite(recordDir, room, path.join(recordDir, RHYTHM_FILE))
    const commit = await commitRoomMemory(recordDir, room, 'practice rhythm')

    if (entry.houseFault) {
      this.log(`${date}: house fault (${entry.houseFault}), attempt ${attempt} of ${this.maxAttempts}`, 'warn')
    } else {
      this.log(`${date}: ${entry.outcome}${entry.houseFaultAfterWork ? ` (house fault after the work: ${entry.houseFaultAfterWork})` : ''}`, 'info')
    }
    return { action: 'ran', entry, commit }
  }
}

/** The first work this attempt reported that is on disk in `works/new/`, if any. */
function madeWorkId(recordDir: string, ids: string[]): string | null {
  for (const id of ids) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) continue
    if (fs.existsSync(path.join(recordDir, 'works', 'new', `${id}.json`))) return id
  }
  return null
}

export function createPracticeRhythm(opts: PracticeRhythmOptions): PracticeRhythm {
  return new PracticeRhythm(opts)
}
