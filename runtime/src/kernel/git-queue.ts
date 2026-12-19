/**
 * Async, per-record FIFO Git commit mutex & bounded lock-retry queue (`sol27`).
 *
 * Guarantees:
 *   1. Zero external dependencies — built purely on `node:child_process` (`execFile` promisified).
 *   2. Per-canonical-`recordDir` async Promise FIFO mutex (`enqueueGitOp`) so concurrent git writes
 *      targeting the same record NEVER collide on `.git/index.lock` and NEVER block the Node event loop.
 *   3. Bounded retry (up to 3 retries with 50-150ms jitter) when an external git process briefly
 *      holds `.git/index.lock`.
 *   4. Zero dependency on `tools.ts` (resolves default author directly from `protocol.ts`), avoiding
 *      circular imports across kernel modules.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { RECORD_DIR } from './config.ts'
import { loadAgentManifest } from './protocol.ts'

const execFileAsync = promisify(execFile)

const MAX_LOCK_RETRIES = 3
const LOCK_RETRY_MIN_MS = 50
const LOCK_RETRY_MAX_MS = 150

interface QueueState {
  tail: Promise<void>
  pending: number
  running: boolean
  completed: number
  failed: number
  retries: number
}

export interface RecordGitQueueStats {
  recordDir: string
  pending: number
  running: boolean
  completed: number
  failed: number
  retries: number
}

export interface GlobalGitQueueStats {
  pending: number
  running: number
  activeQueues: number
  completed: number
  failed: number
  retries: number
  queues: Record<string, RecordGitQueueStats>
}

const queues = new Map<string, QueueState>()

function canonicalRecordDir(recordDir: string): string {
  const resolved = path.resolve(recordDir)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function getOrCreateQueue(key: string): QueueState {
  let state = queues.get(key)
  if (!state) {
    state = {
      tail: Promise.resolve(),
      pending: 0,
      running: false,
      completed: 0,
      failed: 0,
      retries: 0,
    }
    queues.set(key, state)
  }
  return state
}

function defaultGitAuthorForRecord(recordDir = RECORD_DIR): string {
  const agent = loadAgentManifest(recordDir)
  const customAuthor = typeof agent.gitAuthor === 'string' ? agent.gitAuthor.trim() : ''
  if (customAuthor) return customAuthor
  const safeDisplay = (agent.displayName || agent.agentId).replace(/[<>]/g, '').trim() || agent.agentId
  const safeId = agent.agentId.replace(/[^a-z0-9._-]/gi, '-') || 'agent'
  return `${safeDisplay} <${safeId}@cultural-agent.local>`
}

function isGitLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { message?: unknown; stderr?: unknown; stdout?: unknown }
  const text = [e.message, e.stderr, e.stdout]
    .filter((v): v is string => typeof v === 'string')
    .join('\n')
  return /index\.lock|Unable to create .*\.lock|Another git process seems to be running/i.test(text)
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function lockRetryJitterMs(): number {
  return LOCK_RETRY_MIN_MS + Math.floor(Math.random() * (LOCK_RETRY_MAX_MS - LOCK_RETRY_MIN_MS + 1))
}

async function execGitAsync(recordDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: recordDir,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout
}

/**
 * Serialize an async git operation onto the per-canonical-`recordDir` FIFO mutex queue.
 * Errors propagate to the caller without stalling or poisoning subsequent queued operations.
 */
export function enqueueGitOp<T>(recordDir: string, fn: () => Promise<T>): Promise<T> {
  const key = canonicalRecordDir(recordDir)
  const state = getOrCreateQueue(key)
  state.pending++

  const prev = state.tail
  let release!: () => void
  const nextTail = new Promise<void>((resolve) => {
    release = resolve
  })
  state.tail = nextTail

  return (async () => {
    await prev
    state.running = true
    try {
      const result = await fn()
      state.completed++
      return result
    } catch (err) {
      state.failed++
      throw err
    } finally {
      state.running = false
      state.pending--
      release()
    }
  })()
}

/**
 * Stage and commit only `pathsToStage` inside `recordDir` via non-blocking async `git` calls
 * serialized through `enqueueGitOp(recordDir, ...)`.
 *
 * Returns the new short commit SHA, or `null` if `recordDir` is not a git repo or none of
 * `pathsToStage` have staged changes. Retries up to 3 times with 50-150ms jitter if an external
 * git process briefly holds `.git/index.lock`.
 */
export async function gitCommitRecordAsync(
  recordDir: string,
  pathsToStage: string[],
  subject: string,
  trailers: Record<string, string>,
  author?: string
): Promise<string | null> {
  if (!fs.existsSync(path.join(recordDir, '.git'))) return null
  if (!Array.isArray(pathsToStage) || pathsToStage.length === 0) return null

  const key = canonicalRecordDir(recordDir)
  const resolvedAuthor = author || defaultGitAuthorForRecord(recordDir)

  return enqueueGitOp(recordDir, async () => {
    const state = getOrCreateQueue(key)

    for (let attempt = 0; attempt <= MAX_LOCK_RETRIES; attempt++) {
      try {
        await execGitAsync(recordDir, ['add', '--', ...pathsToStage])
        const status = (await execGitAsync(recordDir, ['status', '--porcelain', '--', ...pathsToStage])).trim()
        if (!status) return null

        const body = Object.entries(trailers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n')

        // `--only -- <paths>` guarantees unrelated staged files are NEVER swept into this commit!
        const commitArgs = ['commit', `--author=${resolvedAuthor}`, '--only', '-m', subject]
        if (body) commitArgs.push('-m', body)
        commitArgs.push('--', ...pathsToStage)

        await execGitAsync(recordDir, commitArgs)
        return (await execGitAsync(recordDir, ['rev-parse', '--short', 'HEAD'])).trim()
      } catch (err) {
        if (isGitLockError(err) && attempt < MAX_LOCK_RETRIES) {
          state.retries++
          await sleepMs(lockRetryJitterMs())
          continue
        }
        throw err
      }
    }

    return null
  })
}

/**
 * Resolve once every git operation queued so far (and any queued while waiting) has settled.
 * Pass `recordDir` to wait on that record's queue only, or omit it to wait on every queue.
 * Never rejects: a failed commit counts as settled (see `gitQueueStats().failed`). Callers that
 * need a bound should race this against their own deadline.
 */
export async function drainGitQueues(recordDir?: string): Promise<void> {
  for (;;) {
    const states =
      typeof recordDir === 'string'
        ? [queues.get(canonicalRecordDir(recordDir))].filter((s): s is QueueState => Boolean(s))
        : [...queues.values()]
    const busy = states.filter((s) => s.pending > 0)
    if (busy.length === 0) return
    await Promise.all(busy.map((s) => s.tail))
  }
}

/**
 * Inspect queue depth and counters for observability and testing.
 * Pass `recordDir` for a single canonical record's snapshot, or omit for global aggregates.
 */
export function gitQueueStats(recordDir: string): RecordGitQueueStats
export function gitQueueStats(): GlobalGitQueueStats
export function gitQueueStats(recordDir?: string): RecordGitQueueStats | GlobalGitQueueStats {
  if (typeof recordDir === 'string') {
    const key = canonicalRecordDir(recordDir)
    const state = queues.get(key)
    return {
      recordDir: key,
      pending: state?.pending ?? 0,
      running: state?.running ?? false,
      completed: state?.completed ?? 0,
      failed: state?.failed ?? 0,
      retries: state?.retries ?? 0,
    }
  }

  let pending = 0
  let running = 0
  let activeQueues = 0
  let completed = 0
  let failed = 0
  let retries = 0
  const byDir: Record<string, RecordGitQueueStats> = {}

  for (const [key, state] of queues.entries()) {
    pending += state.pending
    if (state.running) running++
    if (state.pending > 0) activeQueues++
    completed += state.completed
    failed += state.failed
    retries += state.retries
    byDir[key] = {
      recordDir: key,
      pending: state.pending,
      running: state.running,
      completed: state.completed,
      failed: state.failed,
      retries: state.retries,
    }
  }

  return {
    pending,
    running,
    activeQueues,
    completed,
    failed,
    retries,
    queues: byDir,
  }
}
