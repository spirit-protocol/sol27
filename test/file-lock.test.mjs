import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PROCESS_STARTED_AT, fileLockTestHooks, inspectFileLock, tryAcquireFileLock } from '../runtime/src/kernel/file-lock.ts'
import { stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider.
stayOffline()

function lockDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-file-lock-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, '.cache', 'test.lock')
}

const holderOf = (lockPath) => JSON.parse(fs.readFileSync(lockPath, 'utf8'))

function plantHolder(lockPath, holder) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ host: os.hostname(), startedAt: new Date().toISOString(), processStartedAt: 'earlier', token: 'planted', ...holder })}\n`
  )
}

test('exclusive: a second taker gets nothing while the first holds it; release frees it', (t) => {
  const lockPath = lockDir(t)
  const first = tryAcquireFileLock(lockPath)
  assert.ok(first)
  assert.equal(tryAcquireFileLock(lockPath), null)
  assert.equal(inspectFileLock(lockPath).live, true)
  first.release()
  assert.equal(fs.existsSync(lockPath), false)
  const again = tryAcquireFileLock(lockPath)
  assert.ok(again)
  again.release()
  // Nothing but the lock itself is ever left in the folder.
  assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), [])
})

test('whole on creation: the lock never exists without its holder; a taker suspended before it links does not win', (t) => {
  const lockPath = lockDir(t)
  let other = null
  let sawLockBeforeLink = null
  fileLockTestHooks.beforeLink = (p) => {
    // The first taker is "suspended" after writing its holder and before the lock exists.
    sawLockBeforeLink = fs.existsSync(p)
    delete fileLockTestHooks.beforeLink
    other = tryAcquireFileLock(p) // the second taker runs in the gap and takes the lock
  }
  t.after(() => delete fileLockTestHooks.beforeLink)
  const first = tryAcquireFileLock(lockPath)
  assert.equal(sawLockBeforeLink, false, 'no lock file (empty or otherwise) exists before it is linked whole')
  assert.ok(other, 'the taker that ran in the gap holds the lock')
  assert.equal(first, null, 'the suspended taker does not believe it holds the lock')
  // The lock on disk is complete and belongs to the winner.
  const h = holderOf(lockPath)
  assert.equal(h.pid, process.pid)
  assert.equal(typeof h.token, 'string')
  other.release()
  assert.equal(fs.existsSync(lockPath), false)
})

test('a dead holder\'s lock is taken over', (t) => {
  const lockPath = lockDir(t)
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' })
  plantHolder(lockPath, { pid: Number(dead.stdout) })
  const held = tryAcquireFileLock(lockPath)
  assert.ok(held)
  assert.equal(holderOf(lockPath).pid, process.pid)
  held.release()
  // This process's own earlier life (same pid, other start time) is dead too.
  plantHolder(lockPath, { pid: process.pid, processStartedAt: '2000-01-01T00:00:00.000Z' })
  const mine = tryAcquireFileLock(lockPath)
  assert.ok(mine)
  mine.release()
})

test('a live holder\'s lock, or one held on another host, is never taken over', async (t) => {
  const lockPath = lockDir(t)
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  await new Promise((r) => sleeper.once('spawn', r))
  plantHolder(lockPath, { pid: sleeper.pid })
  assert.equal(tryAcquireFileLock(lockPath), null)
  assert.equal(holderOf(lockPath).token, 'planted')
  plantHolder(lockPath, { pid: 999_999, host: 'another-host.invalid' })
  assert.equal(tryAcquireFileLock(lockPath), null)
  assert.equal(holderOf(lockPath).token, 'planted')
})

const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout)

test('the takeover guard is created whole with its holder, and is reclaimed only when that holder is dead, never by age', async (t) => {
  const lockPath = lockDir(t)
  const guardPath = `${lockPath}.takeover`
  // While a taker holds the guard, the guard on disk names it.
  let guardSeen = null
  fileLockTestHooks.beforeTombstone = () => {
    guardSeen = holderOf(guardPath)
  }
  t.after(() => delete fileLockTestHooks.beforeTombstone)
  plantHolder(lockPath, { pid: deadPid() })
  const held = tryAcquireFileLock(lockPath)
  assert.ok(held)
  assert.equal(guardSeen.pid, process.pid)
  assert.equal(typeof guardSeen.token, 'string')
  assert.equal(fs.existsSync(guardPath), false, 'the guard is released after the takeover')
  held.release()
  delete fileLockTestHooks.beforeTombstone

  // A guard held by a live process, however old, is respected: the dead lock is not taken over.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  t.after(() => sleeper.kill('SIGKILL'))
  await new Promise((r) => sleeper.once('spawn', r))
  plantHolder(lockPath, { pid: deadPid(), token: 'dead-lock' })
  plantHolder(guardPath, { pid: sleeper.pid, token: 'live-guard' })
  const hourAgo = new Date(Date.now() - 3_600_000)
  fs.utimesSync(guardPath, hourAgo, hourAgo)
  assert.equal(tryAcquireFileLock(lockPath), null)
  assert.equal(holderOf(guardPath).token, 'live-guard')
  assert.equal(holderOf(lockPath).token, 'dead-lock')

  // A guard left by a dead process is reclaimed, and the next attempt takes the dead lock over.
  plantHolder(guardPath, { pid: deadPid(), token: 'dead-guard' })
  assert.equal(tryAcquireFileLock(lockPath), null, 'this attempt only reclaims the guard')
  assert.equal(fs.existsSync(guardPath), false)
  const after = tryAcquireFileLock(lockPath)
  assert.ok(after)
  after.release()
  assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), [])
})

test('a takeover that finds a new holder\'s lock where the dead one was puts it back and gives up', (t) => {
  const lockPath = lockDir(t)
  plantHolder(lockPath, { pid: deadPid(), token: 'dead-lock' })
  // Between the taker's read of the dead lock and its move, the lock is replaced by a live holder's.
  fileLockTestHooks.beforeTombstone = (p) => {
    if (p !== lockPath) return
    delete fileLockTestHooks.beforeTombstone
    fs.rmSync(p)
    plantHolder(p, { pid: process.pid, processStartedAt: PROCESS_STARTED_AT, token: 'new-holder' })
  }
  t.after(() => delete fileLockTestHooks.beforeTombstone)
  assert.equal(tryAcquireFileLock(lockPath), null, 'the taker does not win')
  assert.equal(holderOf(lockPath).token, 'new-holder', 'the new holder\'s lock is back in place')
  // No tombstone, guard or temporary file is left.
  assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), ['test.lock'])
})
