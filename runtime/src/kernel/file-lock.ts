/**
 * Cross-process lock files (`runtime/src/kernel/file-lock.ts`).
 *
 * One helper for every lock a record keeps under `.cache/` (the practice rhythm's run lock, the
 * memory commit lock). A lock file is created whole: the holder (process id, host, start times,
 * a random token) is written to a uniquely named file in the same folder first, and the lock is
 * made with a hard link to it, which fails if the lock exists. So a lock file never exists without
 * its holder, and the taker confirms that the lock on disk carries its own token.
 *
 * A lock whose holder is a dead process on this machine is taken over. A holder on another host
 * is always respected (its processes cannot be checked from here). A slow holder is never treated
 * as hung.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** A takeover guard older than this was left by a process that died mid-takeover. */
const TAKEOVER_GUARD_STALE_MS = 30_000
/**
 * A lock file with unreadable content younger than this is treated as still being written (only an
 * older version of this kit, which wrote the holder after creating the file, could leave one).
 */
const LOCK_WRITE_WINDOW_MS = 5_000

export interface LockHolder {
  pid: number
  host: string
  startedAt: string
  processStartedAt: string
  token: string
}

export const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString()

export interface HeldLock {
  release(): void
}

export function readLockHolder(lockPath: string): { holder: LockHolder | null; mtimeMs: number } | null {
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

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether the lock's holder must be respected. A slow holder is never treated as hung. */
export function lockHolderIsLive(seen: { holder: LockHolder | null; mtimeMs: number }, now = Date.now()): boolean {
  const h = seen.holder
  if (!h) return now - seen.mtimeMs < LOCK_WRITE_WINDOW_MS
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
    const now = readLockHolder(lockPath)
    if (!now) return
    const same = seen === null ? now.holder === null : now.holder?.token === seen.token
    if (same && !lockHolderIsLive(now)) fs.unlinkSync(lockPath)
  } finally {
    try {
      fs.unlinkSync(guard)
    } catch {
      // already gone
    }
  }
}

/**
 * TEST-ONLY: runs after the holder's file is written and before the lock is linked to it. Unset in
 * production.
 */
export const fileLockTestHooks: { beforeLink?: (lockPath: string) => void } = {}

/**
 * Take the lock at `lockPath` now, or return null when a live holder has it. A lock left by a dead
 * process on this machine is taken over.
 */
export function tryAcquireFileLock(lockPath: string): HeldLock | null {
  const dir = path.dirname(lockPath)
  fs.mkdirSync(dir, { recursive: true })
  const holder: LockHolder = {
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    processStartedAt: PROCESS_STARTED_AT,
    token: crypto.randomUUID(),
  }
  const tmp = path.join(dir, `.${path.basename(lockPath)}.${process.pid}.${holder.token}.tmp`)
  fs.writeFileSync(tmp, `${JSON.stringify(holder)}\n`, { flag: 'wx' })
  try {
    fileLockTestHooks.beforeLink?.(lockPath)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.linkSync(tmp, lockPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        const seen = readLockHolder(lockPath)
        if (seen === null) continue // released meanwhile: try again
        if (lockHolderIsLive(seen)) return null
        takeOverStaleLock(lockPath, seen.holder)
        continue
      }
      // Confirm the lock on disk is ours (it is, unless something removed and replaced it already).
      if (readLockHolder(lockPath)?.holder?.token !== holder.token) return null
      return {
        release() {
          if (readLockHolder(lockPath)?.holder?.token === holder.token) {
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
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // already gone
    }
  }
}

/**
 * Wait for the lock with short backoff, up to `waitMs`. Resolves null if it could not be had in time.
 */
export async function acquireFileLock(lockPath: string, waitMs: number): Promise<HeldLock | null> {
  const deadline = Date.now() + Math.max(0, waitMs)
  let delay = 10
  for (;;) {
    const held = tryAcquireFileLock(lockPath)
    if (held) return held
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(1, deadline - Date.now()))))
    delay = Math.min(delay * 2, 100)
  }
}

/** Block the thread for `ms` (a synchronous wait; used only for short, bounded lock waits). */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
}

/**
 * Synchronous form of `acquireFileLock`, for a writer that is itself synchronous (a tool). Blocks the
 * thread with short backoff, up to `waitMs`; returns null if the lock could not be had in time.
 */
export function acquireFileLockSync(lockPath: string, waitMs: number): HeldLock | null {
  const deadline = Date.now() + Math.max(0, waitMs)
  let delay = 5
  for (;;) {
    const held = tryAcquireFileLock(lockPath)
    if (held) return held
    if (Date.now() >= deadline) return null
    sleepSync(Math.min(delay, Math.max(1, deadline - Date.now())))
    delay = Math.min(delay * 2, 50)
  }
}

/** Who holds the lock now, if anyone. */
export function inspectFileLock(lockPath: string): { held: boolean; live: boolean; pid: number | null; startedAt: string | null } {
  const seen = readLockHolder(lockPath)
  if (!seen) return { held: false, live: false, pid: null, startedAt: null }
  return { held: true, live: lockHolderIsLive(seen), pid: seen.holder?.pid ?? null, startedAt: seen.holder?.startedAt ?? null }
}
