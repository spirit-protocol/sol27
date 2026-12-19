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
 *
 * Taking over is done by one taker at a time, under a takeover guard (`<lock>.takeover`) that is
 * itself created whole with its holder. A guard is reclaimed only when its holder is a dead process
 * on this host, never because it is old. The taker moves the dead lock aside by renaming it to a
 * unique tombstone and reads what it moved: if it carries the dead holder's token it is deleted;
 * if not (a new holder's lock replaced the dead one in between), it is linked back into place and
 * this attempt gives up.
 *
 * What remains: liveness is judged by process id on this host. A dead holder whose process id has
 * been reused by a live process is respected (the lock waits), as is any holder on another host or
 * in another process-id namespace on the same host name, until the lock is removed by hand. Between
 * the rename and the link back a replacing lock is briefly absent; only a taker that bypassed the
 * guard (a lock or guard removed by hand) could take it in that instant, and then the link back
 * fails and the replaced holder no longer holds the lock (its release does not remove the other's).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

function newHolder(): LockHolder {
  return {
    pid: process.pid,
    host: os.hostname(),
    startedAt: new Date().toISOString(),
    processStartedAt: PROCESS_STARTED_AT,
    token: crypto.randomUUID(),
  }
}

/**
 * Create `filePath` whole with `holder` in it: written to a uniquely named file first, then hard
 * linked into place (fails with EEXIST if it exists). Returns false on EEXIST.
 */
function linkHolderFile(filePath: string, holder: LockHolder, beforeLink?: () => void): boolean {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${holder.token}.tmp`)
  fs.writeFileSync(tmp, `${JSON.stringify(holder)}\n`, { flag: 'wx' })
  try {
    beforeLink?.()
    fs.linkSync(tmp, filePath)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // already gone
    }
  }
}

function removeIfToken(filePath: string, token: string): void {
  if (readLockHolder(filePath)?.holder?.token !== token) return
  try {
    fs.unlinkSync(filePath)
  } catch {
    // already gone
  }
}

/**
 * Remove a dead holder's file: rename it to a unique tombstone and read what was moved. If it is
 * the dead holder's (`deadToken`; null for a file with no readable holder), delete it; otherwise
 * link it back into place and report failure.
 */
function removeDeadHolderFile(filePath: string, deadToken: string | null): boolean {
  fileLockTestHooks.beforeTombstone?.(filePath)
  const tomb = `${filePath}.tomb-${process.pid}-${crypto.randomUUID().slice(0, 8)}`
  try {
    fs.renameSync(filePath, tomb)
  } catch {
    return false // gone already
  }
  try {
    const moved = readLockHolder(tomb)
    if (moved && (moved.holder?.token ?? null) === deadToken) return true
    try {
      fs.linkSync(tomb, filePath)
    } catch {
      // Another lock is in place already; the moved one is not restored (see the header).
    }
    return false
  } finally {
    try {
      fs.unlinkSync(tomb)
    } catch {
      // already gone
    }
  }
}

/** Remove a dead holder's lock under an exclusive takeover guard, so two takers cannot both win. */
function takeOverStaleLock(lockPath: string, seen: LockHolder | null): void {
  const guardPath = `${lockPath}.takeover`
  const guard = newHolder()
  if (!linkHolderFile(guardPath, guard)) {
    // Another taker holds the guard. Reclaim it only if that taker is a dead process on this host.
    const g = readLockHolder(guardPath)
    if (g?.holder && !lockHolderIsLive(g)) removeDeadHolderFile(guardPath, g.holder.token)
    return
  }
  try {
    const now = readLockHolder(lockPath)
    if (!now) return
    const same = seen === null ? now.holder === null : now.holder?.token === seen.token
    if (same && !lockHolderIsLive(now)) removeDeadHolderFile(lockPath, now.holder?.token ?? null)
  } finally {
    removeIfToken(guardPath, guard.token)
  }
}

/**
 * TEST-ONLY: `beforeLink` runs after the holder's file is written and before the lock is linked to
 * it; `beforeTombstone` runs when a taker holding the guard is about to move a dead holder's file
 * aside. Unset in production.
 */
export const fileLockTestHooks: { beforeLink?: (lockPath: string) => void; beforeTombstone?: (filePath: string) => void } = {}

/**
 * Take the lock at `lockPath` now, or return null when a live holder has it. A lock left by a dead
 * process on this machine is taken over.
 */
export function tryAcquireFileLock(lockPath: string): HeldLock | null {
  const holder = newHolder()
  for (let attempt = 0; attempt < 2; attempt++) {
    const hook = attempt === 0 && fileLockTestHooks.beforeLink ? () => fileLockTestHooks.beforeLink?.(lockPath) : undefined
    if (!linkHolderFile(lockPath, holder, hook)) {
      const seen = readLockHolder(lockPath)
      if (seen === null) continue // released meanwhile: try again
      if (lockHolderIsLive(seen)) return null
      takeOverStaleLock(lockPath, seen.holder)
      continue
    }
    // Confirm the lock on disk is ours (it is, unless something removed and replaced it already).
    if (readLockHolder(lockPath)?.holder?.token !== holder.token) return null
    return { release: () => removeIfToken(lockPath, holder.token) }
  }
  return null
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
