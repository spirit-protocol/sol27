/**
 * Record health mirror (`runtime/src/kernel/record-health.ts`).
 *
 * Answers "is this being's record whole?" for an authenticated `GET /health`, in counts, times,
 * fixed state words and true/false only. It reports; it never gates: nothing in the house reads it
 * to refuse work, and the HTTP status of `/health` never depends on it.
 *
 * Nothing here runs on the request path except reading a few small files (the rhythm switch, its
 * ledger, its lock) and in-memory queue counters. Everything slower happens after the answer is
 * built, started by a probe and cached:
 *   - Git facts (last commit time, uncommitted record files): async `git`, at most once per
 *     `GIT_FACTS_MAX_AGE_MS`.
 *   - The record check (`verifySpiritRecord`, which hashes every file): in a child process
 *     (`record-verify-child.ts`), at most once per `RECORD_CHECK_MAX_AGE_MS`, and only while the record
 *     is settled. Until the first check finishes, the answer says so (`verify.ok: null`).
 *
 * Settled means: the record's commit queue is idle and no record file is uncommitted, both before
 * and after the check, with the same HEAD and no commit queued or finished in between. A check that
 * overlapped a turn's writes or commit is thrown away rather than reported, so a line appended a
 * moment ago (and not yet committed) never shows as a record that fails verify. While the record is
 * not settled, the last settled answer is reported with its time, and `verify.waiting` is true.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gitQueueStats } from './git-queue.ts'
import { inspectRhythmLock, readDays, readRhythm } from './practice-rhythm.ts'
import type { RecordCheckCounts } from './record-verify-child.ts'
import { isManifestTrackedPath } from './spirit-record.ts'

/** A settled record check older than this is due again (when a probe asks). */
export const RECORD_CHECK_MAX_AGE_MS = 60_000
/** After a check that could not run (the child failed or timed out), wait this long before trying again. */
export const RECORD_CHECK_RETRY_MS = 30_000
/** A record check child still running after this is killed and counted as a check that could not run. */
export const RECORD_CHECK_TIMEOUT_MS = 120_000
/** Git facts (last commit time, uncommitted count) older than this are read again (when a probe asks). */
export const GIT_FACTS_MAX_AGE_MS = 5_000

const CHILD_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'record-verify-child.ts')
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const OUTCOMES = new Set(['made', 'declined', 'blank'])
const RHYTHM_STATES = new Set(['absent', 'off', 'on', 'malformed'])

export type RecordCheck = (recordDir: string, signal: AbortSignal) => Promise<RecordCheckCounts>

export interface RecordHealthOptions {
  maxAgeMs?: number
  retryMs?: number
  factsMaxAgeMs?: number
  /** The record check. Default: `checkRecordInChild`. */
  check?: RecordCheck
}

export interface RecordHealthReport {
  verify: {
    /** Whether the record verified at the last settled check; null until a check has finished. */
    ok: boolean | null
    checkedAt: string | null
    /** How many of the verifier's checks failed (never which). */
    failedChecks: number | null
    /** A check is running now. */
    running: boolean
    /** A check is due but waits for the record to settle (commits queued, files uncommitted). */
    waiting: boolean
    /** The last attempt could not run (the check process failed or timed out). */
    error: boolean
    maxAgeSec: number
  }
  git: {
    /** The record directory is a Git repository. */
    repository: boolean
    lastCommitAt: string | null
    /** Record files (paths the format hashes) that differ from HEAD; null when unknown. */
    uncommitted: number | null
    /** When these Git facts were read; null until the first read finishes. */
    readAt: string | null
  }
  /** This process's commit queue for the record: queued or running now, and failed since start. */
  commitQueue: { pending: number; failed: number }
  rhythm: {
    state: 'absent' | 'off' | 'on' | 'malformed'
    /** A practice run holds the rhythm lock now (this process or another). */
    running: boolean
    /** When on: the latest local date in the ledger, its outcome, and whether that day saw a house fault. */
    lastDate: string | null
    lastOutcome: 'made' | 'declined' | 'blank' | null
    houseFault: boolean | null
  }
}

interface GitFacts {
  repository: boolean
  head: string | null
  lastCommitAt: string | null
  uncommitted: number | null
  /** Uncommitted record files plus a changed MANIFEST.json; zero is required for a check. */
  unsettled: number | null
  readAtMs: number
}

interface CheckResult {
  ok: boolean
  failed: number
  atMs: number
}

const execFileAsync = promisify(execFile)

/** The default record check: `record-verify-child.ts` in a child process, so hashing never holds the event loop. */
export async function checkRecordInChild(recordDir: string, signal: AbortSignal): Promise<RecordCheckCounts> {
  const { stdout } = await execFileAsync(process.execPath, [CHILD_SCRIPT, recordDir], {
    signal,
    timeout: RECORD_CHECK_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  })
  const line = stdout.trim().split('\n').at(-1) ?? ''
  const parsed = JSON.parse(line) as Partial<RecordCheckCounts>
  if (typeof parsed.ok !== 'boolean' || !Number.isInteger(parsed.failed) || !Number.isInteger(parsed.checks)) {
    throw new Error('record check gave an unreadable answer')
  }
  return { ok: parsed.ok, checks: parsed.checks as number, failed: parsed.failed as number }
}

async function git(recordDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
    cwd: recordDir,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    windowsHide: true,
  })
  return stdout
}

/** Read the record's Git facts without taking any lock. Never throws. */
export async function readGitFacts(recordDir: string): Promise<GitFacts> {
  const readAtMs = Date.now()
  let repository = false
  try {
    repository = fs.existsSync(path.join(recordDir, '.git'))
  } catch {
    repository = false
  }
  if (!repository) {
    return { repository, head: null, lastCommitAt: null, uncommitted: null, unsettled: null, readAtMs }
  }
  let head: string | null = null
  let lastCommitAt: string | null = null
  try {
    const [sha, ct] = (await git(recordDir, ['log', '-1', '--format=%H %ct'])).trim().split(' ')
    const secs = Number(ct)
    if (/^[0-9a-f]{40,64}$/.test(sha ?? '') && Number.isFinite(secs)) {
      head = sha
      lastCommitAt = new Date(secs * 1000).toISOString()
    }
  } catch {
    // No commit yet, or git unavailable: unknown.
  }
  let uncommitted: number | null = null
  let unsettled: number | null = null
  try {
    const out = await git(recordDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
    uncommitted = 0
    unsettled = 0
    for (const item of out.split('\0')) {
      if (item.length < 4) continue
      const rel = item.slice(3)
      if (isManifestTrackedPath(rel)) {
        uncommitted++
        unsettled++
      } else if (rel === 'MANIFEST.json') {
        unsettled++
      }
    }
  } catch {
    // Unknown.
  }
  return { repository, head, lastCommitAt, uncommitted, unsettled, readAtMs }
}

function rhythmReport(recordDir: string): RecordHealthReport['rhythm'] {
  const out: RecordHealthReport['rhythm'] = {
    state: 'malformed',
    running: false,
    lastDate: null,
    lastOutcome: null,
    houseFault: null,
  }
  try {
    const lock = inspectRhythmLock(recordDir)
    out.running = lock.held && lock.live
  } catch {
    out.running = false
  }
  try {
    const st = readRhythm(recordDir)
    // Only the fixed state word: a malformed file's reason can quote a room id.
    out.state = RHYTHM_STATES.has(st.state) ? st.state : 'malformed'
    if (st.state !== 'on') return out
    const days = readDays(recordDir).filter((e) => DATE_RE.test(e.date) && Number.isFinite(Date.parse(e.date)))
    if (days.length === 0) return out
    const lastDate = days.map((e) => e.date).sort().at(-1) as string
    const entries = days.filter((e) => e.date === lastDate)
    const outcome = entries.find((e) => typeof e.outcome === 'string')?.outcome
    out.lastDate = lastDate
    out.lastOutcome = outcome && OUTCOMES.has(outcome) ? outcome : null
    out.houseFault = entries.some((e) => typeof e.houseFault === 'string' || typeof e.houseFaultAfterWork === 'string')
  } catch {
    out.state = 'malformed'
  }
  return out
}

export class RecordHealth {
  readonly recordDir: string
  private readonly maxAgeMs: number
  private readonly retryMs: number
  private readonly factsMaxAgeMs: number
  private readonly check: RecordCheck
  private facts: GitFacts | null = null
  private result: CheckResult | null = null
  private waiting = false
  private errorAtMs: number | null = null
  private factsJob: Promise<void> | null = null
  private checkJob: Promise<void> | null = null
  private checking: AbortController | null = null
  private halted = false

  constructor(recordDir: string, opts: RecordHealthOptions = {}) {
    this.recordDir = path.resolve(recordDir)
    this.maxAgeMs = Math.max(0, opts.maxAgeMs ?? RECORD_CHECK_MAX_AGE_MS)
    this.retryMs = Math.max(0, opts.retryMs ?? RECORD_CHECK_RETRY_MS)
    this.factsMaxAgeMs = Math.max(0, opts.factsMaxAgeMs ?? GIT_FACTS_MAX_AGE_MS)
    this.check = opts.check ?? checkRecordInChild
  }

  /** The current answer, at once. Starts (without waiting for) a fresh read or check when one is due. Never throws. */
  report(): RecordHealthReport {
    this.poke()
    const queue = this.queueNow()
    const facts = this.facts
    return {
      verify: {
        ok: this.result ? this.result.ok : null,
        checkedAt: this.result ? new Date(this.result.atMs).toISOString() : null,
        failedChecks: this.result ? this.result.failed : null,
        running: this.checking !== null,
        waiting: this.waiting,
        error: this.errorAtMs !== null,
        maxAgeSec: Math.round(this.maxAgeMs / 1000),
      },
      git: {
        repository: facts ? facts.repository : this.isRepository(),
        lastCommitAt: facts?.lastCommitAt ?? null,
        uncommitted: facts?.uncommitted ?? null,
        readAt: facts ? new Date(facts.readAtMs).toISOString() : null,
      },
      commitQueue: { pending: queue.pending, failed: queue.failed },
      rhythm: rhythmReport(this.recordDir),
    }
  }

  /** Stop starting reads and checks, and kill a check in flight (the graceful stop calls this). */
  halt(): void {
    this.halted = true
    this.checking?.abort()
  }

  /** Resolves when no read or check is in flight. */
  async idle(): Promise<void> {
    while (this.factsJob || this.checkJob) await Promise.all([this.factsJob, this.checkJob])
  }

  /** Nothing to cut: a check holds no record state and is killed by `halt`. */
  cut(): number {
    this.checking?.abort()
    return 0
  }

  private isRepository(): boolean {
    try {
      return fs.existsSync(path.join(this.recordDir, '.git'))
    } catch {
      return false
    }
  }

  private queueNow(): { pending: number; failed: number; busy: boolean; settledOps: number } {
    try {
      const s = gitQueueStats(this.recordDir)
      return { pending: s.pending, failed: s.failed, busy: s.pending > 0 || s.running, settledOps: s.completed + s.failed }
    } catch {
      return { pending: 0, failed: 0, busy: true, settledOps: -1 }
    }
  }

  private checkDue(now = Date.now()): boolean {
    if (this.errorAtMs !== null && now - this.errorAtMs < this.retryMs) return false
    // Waiting for the record to settle: look again once the Git facts are stale, not on every probe.
    if (this.waiting && this.facts && now - this.facts.readAtMs < this.factsMaxAgeMs) return false
    return this.result === null || this.waiting || now - this.result.atMs >= this.maxAgeMs
  }

  private poke(): void {
    if (this.halted) return
    const now = Date.now()
    if (!this.checkJob && this.checkDue(now)) {
      this.checkJob = this.runCheckCycle()
        .catch(() => {})
        .finally(() => {
          this.checkJob = null
        })
    } else if (!this.factsJob && !this.checkJob && (!this.facts || now - this.facts.readAtMs >= this.factsMaxAgeMs)) {
      this.factsJob = readGitFacts(this.recordDir)
        .then((f) => {
          this.facts = f
        })
        .catch(() => {})
        .finally(() => {
          this.factsJob = null
        })
    }
  }

  private async runCheckCycle(): Promise<void> {
    const queueBefore = this.queueNow()
    const before = await readGitFacts(this.recordDir)
    this.facts = before
    if (this.halted) return
    if (queueBefore.busy || this.queueNow().busy || (before.unsettled ?? 0) > 0) {
      this.waiting = true
      return
    }

    const controller = new AbortController()
    this.checking = controller
    let counts: RecordCheckCounts
    try {
      counts = await this.check(this.recordDir, controller.signal)
    } catch {
      if (!this.halted) this.errorAtMs = Date.now()
      return
    } finally {
      this.checking = null
    }
    if (this.halted) return

    const after = await readGitFacts(this.recordDir)
    this.facts = after
    const queueAfter = this.queueNow()
    const unchanged =
      !queueAfter.busy &&
      queueAfter.settledOps === queueBefore.settledOps &&
      after.repository === before.repository &&
      after.head === before.head &&
      (after.unsettled ?? 0) === 0
    if (!unchanged) {
      // The record moved while it was being read: this answer may describe a half-written state.
      this.waiting = true
      return
    }
    this.result = { ok: counts.ok && counts.failed === 0, failed: counts.failed, atMs: Date.now() }
    this.waiting = false
    this.errorAtMs = null
  }
}

export function createRecordHealth(recordDir: string, opts: RecordHealthOptions = {}): RecordHealth {
  return new RecordHealth(recordDir, opts)
}
