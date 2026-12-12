/**
 * Shared opaque instance/build/time stamp and validator for every log and transcript writer in sol27.
 * Record provenance stamp: every durable line written by the runtime carries its time, house, instance, and build.
 * every transcript, compounding row, and proposal says which house, instance, and build spoke —
 * without ever leaking laptop hostnames.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const SOL27_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')

export interface LogBuild {
  house_commit: string
  old_house_commit?: string
}

export interface LogStamp {
  house: 'sol27'
  instance: string
  build: LogBuild
  time: string
}

const PROCESS_TAG = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}Z-${process.pid}-${randomBytes(2).toString('hex')}`
let cachedCommit: string | null = null

/** This repository's commit (or `SOL27_BUILD` override when deployed without `.git`), marked `+uncommitted` when dirty. */
export function houseCommit(opts?: { root?: string; env?: Record<string, string | undefined> }): string {
  const custom = Boolean(opts?.root || opts?.env)
  const env = opts?.env ?? process.env
  const fromEnv = (env.SOL27_BUILD || '').trim()
  if (fromEnv) return fromEnv
  if (!custom && cachedCommit !== null) return cachedCommit
  const root = opts?.root ?? SOL27_REPO_ROOT
  const git = (args: string[]) =>
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  let val: string
  try {
    val = `${git(['rev-parse', '--short=12', 'HEAD'])}${git(['status', '--porcelain', '--untracked-files=no']) ? '+uncommitted' : ''}`
  } catch {
    try {
      const baked = fs.readFileSync(path.join(root, 'BUILD_SHA'), 'utf8').trim()
      val = baked || 'unknown'
    } catch {
      val = 'unknown'
    }
  }
  if (!custom) cachedCommit = val
  return val
}

/** Tests only: clear cached git commit lookup. */
export function resetStampCacheForTest(): void {
  cachedCommit = null
}

/** Opaque, per-process instance id (never leaks laptop hostname); `SOL27_INSTANCE` overrides. */
export function instanceId(surface: string, env: Record<string, string | undefined> = process.env): string {
  const fromEnv = (env.SOL27_INSTANCE || '').trim()
  if (fromEnv) return fromEnv
  return `${surface.trim() || 'sol27'}-${PROCESS_TAG}`
}

/** Build a shared stamp carrying `house`, `instance`, `build` (`house_commit` + optional `old_house_commit`), and UTC `time`. */
export function logStamp(
  surface: string,
  opts: { now?: Date; instance?: string; oldHouseCommit?: string; env?: Record<string, string | undefined> } = {}
): LogStamp {
  const env = opts.env ?? process.env
  const instance = opts.instance?.trim() || instanceId(surface, env)
  const oldCommit = opts.oldHouseCommit?.trim()
  const build: LogBuild = oldCommit
    ? { house_commit: houseCommit({ env }), old_house_commit: oldCommit }
    : { house_commit: houseCommit({ env }) }
  return { house: 'sol27', instance, build, time: (opts.now ?? new Date()).toISOString() }
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
export const validUtc = (v: unknown): boolean => nonEmpty(v) && /Z$/.test(v) && !Number.isNaN(Date.parse(v))

/** True iff `entry` carries valid `instance` and `build.house_commit`. */
export function validInstanceAndBuild(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const rec = entry as Record<string, unknown>
  const b = rec.build as Record<string, unknown> | undefined
  return Boolean(nonEmpty(rec.instance) && b && typeof b === 'object' && !Array.isArray(b) && nonEmpty(b.house_commit))
}

/** True iff `entry` carries valid `instance`, `build.house_commit`, and a UTC timestamp (`utc`, `ts`, `at`, or `time`). */
export function validLogStamp(entry: unknown): boolean {
  if (!validInstanceAndBuild(entry)) return false
  const rec = entry as Record<string, unknown>
  return validUtc(rec.utc) || validUtc(rec.ts) || validUtc(rec.at) || validUtc(rec.time)
}
