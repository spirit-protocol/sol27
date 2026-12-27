/**
 * Proven backup and restore for a house (`runtime/src/kernel/house-backup.ts`).
 *
 * An agent lives on one host for years with no person in any daily or weekly path. Its memory is
 * the one thing that cannot be made again. A backup nobody has restored is a hope, not a backup.
 * Four rules:
 *
 *   1. A backup counts only after it was restored and checked. Every backup restores what it just
 *      wrote into a scratch folder and checks it; only then is the set marked proven.
 *   2. A backup holds memory, never keys. The record, the sealed folder and the owner's add-ons go
 *      in; `secrets.env` and `keys/` never do. The keeper holds those elsewhere.
 *   3. A restore builds a new house and never writes over a living one. Memory never goes back.
 *   4. It edits no cloud resource. No network call at all. The only programs it starts are `git`
 *      and `tar`.
 *
 * A secret value is never printed, logged, returned, put in an argument list or written anywhere.
 * Reasons in logs come from closed lists, never from an error's text.
 */
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../../record/typed-path.mjs'
import { tryAcquireFileLock, type HeldLock } from './file-lock.ts'
import {
  ADDONS_DIR,
  appendHouseLog,
  backupDirProblem,
  CURRENT_LINK,
  defaultProcessStarter,
  holdsASecretValue,
  HOUSE_FILE,
  HOUSE_LOCK_FILE,
  HOUSE_SCHEMA,
  HouseError,
  initHouse,
  inTheProgram,
  isInside,
  MCP_FILE,
  ADMIN_TOKEN_NEED,
  shellWord,
  missingSecrets,
  readHouse,
  realThroughAncestors,
  recordProblem,
  releaseOfCode,
  SECRETS_FILE,
  validateHouseJson,
  writeFileAtomic,
  type HouseView,
  type ProcessResult,
  type ProcessStarter,
} from './house.ts'
import { loadAgentManifest } from './protocol.ts'
import { isManifestTrackedPath, verifySpiritRecord, type VerifySpiritRecordResult } from './spirit-record.ts'

export const BACKUP_SCHEMA = 'house-backup/1'
export const BACKUP_MANIFEST_FILE = 'backup.json'
export const BACKUP_LATEST_FILE = 'LATEST'
export const RECORD_BUNDLE_FILE = 'record.bundle'
export const SEALED_TAR_FILE = 'sealed.tar'
/** Only in a set of a house that has add-ons. */
export const ADDONS_TAR_FILE = 'addons.tar'
export const DEFAULT_BACKUP_KEEP = 14
export const DEFAULT_BACKUP_MAX_AGE_HOURS = 26

/** How long one `git` or `tar` step of a backup or a restore may take. */
export const BACKUP_PROGRAM_TIMEOUT_MS = 60 * 60_000
/** A half-made set is a folder this code made under this name and never renamed. Nothing else is touched. */
const TMP_SET_RE = /^\.tmp-\d+-[0-9a-f]{8}$/
/** The name a proven set is given: UTC time to the millisecond, then the first 7 of the record's HEAD. */
const SET_NAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{7}$/
/** One backup at a time writes to an agent's backup folder, whichever house it runs from. */
const BACKUP_DIR_LOCK_FILE = '.sol27-backup.lock'

/** The only programs backup and restore ever start. */
export const BACKUP_PROGRAMS = Object.freeze(['git', 'tar'] as const)
export type BackupProgram = (typeof BACKUP_PROGRAMS)[number]

/** Why a backup or its drill failed. Closed list: these words, never error text, go in the log. */
export const BACKUP_REASONS = Object.freeze([
  'bundle_failed',
  'tar_failed',
  'clone_failed',
  'head_mismatch',
  'fsck_failed',
  'untar_failed',
  'sealed_hash_mismatch',
  'addons_hash_mismatch',
  'verify_mismatch',
  'backup_error',
] as const)
export type BackupReason = (typeof BACKUP_REASONS)[number]

const REASON_TEXT: Record<BackupReason, string> = {
  bundle_failed: 'git bundle could not write the record',
  tar_failed: 'tar could not pack the sealed folder or the add-ons',
  clone_failed: 'git clone could not restore the bundle in the drill',
  head_mismatch: "the restored clone's HEAD did not match the record's HEAD",
  fsck_failed: 'git fsck failed on the restored clone',
  untar_failed: 'tar could not unpack the sealed archive or the add-ons',
  addons_hash_mismatch: 'unpacked add-ons did not match the ones that were packed',
  sealed_hash_mismatch: 'unpacked sealed files did not match the live sealed folder',
  verify_mismatch: 'verifySpiritRecord on the restored set did not match the live record',
  backup_error: 'the backup could not be completed',
}

const KIT_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const SHA256_RE = /^[0-9a-f]{64}$/
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/
const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/

export interface BackupFileInfo {
  sha256: string
  bytes: number
}

export interface BackupVerifyCheck {
  name: string
  ok: boolean
}

export interface BackupManifest {
  schema: typeof BACKUP_SCHEMA
  agentId: string
  madeAt: string
  provedAt: string
  recordHead: string
  recordBranch: string | null
  files: {
    recordBundle: BackupFileInfo
    sealedTar: BackupFileInfo
    houseJson: BackupFileInfo
    addonsTar?: BackupFileInfo
    /** Only when the house has tools from MCP servers. */
    mcpJson?: BackupFileInfo
  }
  sealedFileCount: number
  uncommittedCount: number
  kitRelease: string | null
  verifyChecks: BackupVerifyCheck[]
  by: string
}

export interface BackupDeps {
  /** Starts `git` and `tar` only. Default `defaultProcessStarter`. */
  run?: ProcessStarter
  /** One line of output for the keeper. Never given a secret value. */
  out?: (line: string) => void
  /** Clock for tests. Default `Date.now`. */
  now?: () => number
  /** TEST-ONLY hooks. Unset in production. */
  hooks?: {
    afterWrite?: (tmpSetDir: string) => void
    beforeRename?: (tmpSetDir: string) => void
  }
}

export interface BackupOptions {
  /** Override `backupDir` from `house.json`. Required when `backupDir` is unset. */
  to?: string
  /** Proven sets to keep after a proven run (default 14). */
  keep?: number
  by: string
}

export interface BackupResult {
  /** 0 proven; 2 refused (nothing changed); 3 a person is needed (drill failed or unexpected error). */
  code: 0 | 2 | 3
  outcome: 'backup_proved' | 'backup_failed' | 'refused' | 'stopped'
  set: string | null
  setDir: string | null
  manifest: BackupManifest | null
  sameDevice: boolean | null
  reason?: BackupReason
}

export interface RestoreOptions {
  /** Folder of a proven backup set (holding `backup.json`). */
  from: string
  by: string
}

export interface RestoreResult {
  /** 0 restored; 2 refused (nothing changed); 3 a person is needed (restore or check failed). */
  code: 0 | 2 | 3
  outcome: 'restored' | 'restore_failed' | 'refused' | 'stopped'
  houseDir: string | null
  set: string | null
  recordHead: string | null
  missingSecretNames: string[]
  reason?: BackupReason
}

export interface BackupStatus {
  backupDir: string | null
  maxAgeHours: number
  sameDevice: boolean | null
  latest: {
    set: string
    provedAt: string
    ageHours: number
    recordHead: string
    uncommittedCount: number
  } | null
  problem: string | null
}

// ── Small helpers ──────────────────────────────────────────────────────────────────────────────

function say(out: (l: string) => void, label: 'ok' | 'refused' | 'note', text: string): void {
  out(`  ${label.padEnd(12)} ${text}`)
}

function isSafeLine(v: string): boolean {
  return !/[\u0000-\u001f\u007f]/.test(v)
}

function checkBy(by: string, houseDir?: string): string {
  const who = typeof by === 'string' ? by.trim() : ''
  if (!who) throw new HouseError('say who is running this command with --by=<name>')
  if (!isSafeLine(who) || who.length > 200) throw new HouseError('--by must be one line of at most 200 characters')
  if (houseDir && holdsASecretValue(houseDir, who)) {
    throw new HouseError(`--by holds a value from ${SECRETS_FILE}; give a name`)
  }
  return who
}

function runProgram(
  run: ProcessStarter,
  program: BackupProgram,
  args: readonly string[],
  opts?: { cwd?: string; timeoutMs?: number }
): Promise<ProcessResult> {
  if (!(BACKUP_PROGRAMS as readonly string[]).includes(program)) {
    return Promise.reject(new Error(`backup only starts git or tar, not ${String(program)}`))
  }
  // A record of many years is large: these are given an hour, not the two minutes of a house tool.
  return run(program, args, { ...opts, timeoutMs: opts?.timeoutMs ?? BACKUP_PROGRAM_TIMEOUT_MS })
}

function takeLock(houseDir: string): HeldLock {
  const lock = tryAcquireFileLock(path.join(houseDir, HOUSE_LOCK_FILE))
  if (!lock) {
    throw new HouseError(
      `another backup, install, rollback, check or set is running on this house (${HOUSE_LOCK_FILE} is held); nothing was changed`
    )
  }
  return lock
}

function isRegularFile(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

/** sha256 and size of a file, read in pieces (a bundle of many years does not fit in memory). */
function sha256AndBytes(file: string): BackupFileInfo {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  let bytes = 0
  const fd = fs.openSync(file, 'r')
  try {
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      hash.update(chunk.subarray(0, n))
      bytes += n
    }
  } finally {
    fs.closeSync(fd)
  }
  return { sha256: hash.digest('hex'), bytes }
}

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // Not every file system lets a folder be synced; the rename itself is whole.
  }
}

function writePrivateAtomic(file: string, data: string): void {
  writeFileAtomic(file, data, 0o600)
  fs.chmodSync(file, 0o600)
}

/**
 * Walk every regular file below `rootDir` and return a map of posix relative path -> sha256 hex.
 * Returns null if any symbolic link, special file or file with more than one name (a hard link) is met.
 */
function hashTreeFiles(rootDir: string): Map<string, string> | null {
  const out = new Map<string, string>()
  const walk = (dir: string): boolean => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) return false
      if (st.isDirectory()) {
        if (!walk(full)) return false
      } else if (st.isFile()) {
        // A file with a second name may be a file from somewhere else (a key, the secrets) under a name here.
        if (st.nlink > 1) return false
        const rel = path.relative(rootDir, full).split(path.sep).join('/')
        out.set(rel, sha256AndBytes(full).sha256)
      } else {
        return false
      }
    }
    return true
  }
  if (!walk(rootDir)) return null
  return out
}

function sameHashMaps(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false
  }
  return true
}

/**
 * Compare `verifySpiritRecord` results between live and restored copies.
 * When the live record has no uncommitted tracked paths, every check name and ok flag must match
 * identically. When uncommitted changes exist in the live working tree (which are excluded from
 * the committed bundle), a check that failed on the dirty live tree may pass on the clean
 * restored commit, but the restored tree may never regress a check that passed on live.
 */
function verifyMatchesForDrill(
  live: VerifySpiritRecordResult,
  restored: VerifySpiritRecordResult,
  uncommittedCount: number
): boolean {
  const exact =
    live.ok === restored.ok &&
    live.format === restored.format &&
    live.checks.length === restored.checks.length &&
    live.checks.every((c, i) => restored.checks[i].name === c.name && restored.checks[i].ok === c.ok)
  if (exact) return true
  if (uncommittedCount <= 0) return false
  // Same format and the same checks in the same order; only a check that failed on the changed
  // working tree may pass on the committed copy.
  if (live.format !== restored.format || live.checks.length !== restored.checks.length) return false
  return live.checks.every((c, i) => {
    const r = restored.checks[i]
    return r.name === c.name && (r.ok === c.ok || r.ok === true)
  })
}

function formatSetName(ms: number, recordHead: string): string {
  const stamp = new Date(ms).toISOString().replace(/[:.]/g, '-')
  return `${stamp}-${recordHead.slice(0, 7)}`
}

function uniqueSetName(agentBackupDir: string, startMs: number, recordHead: string): { name: string; atMs: number } {
  let ms = startMs
  for (let i = 0; i < 10_000; i++) {
    const name = formatSetName(ms, recordHead)
    if (!fs.existsSync(path.join(agentBackupDir, name))) return { name, atMs: ms }
    ms += 1
  }
  throw new Error('could not allocate a unique backup set name')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function sameDeviceAsHouse(backupDir: string, house: HouseView): boolean {
  const bDev = fs.statSync(backupDir).dev
  if (bDev === fs.statSync(house.dir).dev) return true
  try {
    return bDev === fs.statSync(house.paths.record).dev
  } catch {
    return false
  }
}

/**
 * The folder the keeper named for backups: made 0700 when it is not there. One that is already
 * there is used as it is (it may be a disk's mount point); its mode is the keeper's.
 */
function ensureBackupRoot(dir: string): string | null {
  try {
    if (!fs.statSync(dir).isDirectory()) return `backup folder (${dir}) is not a folder`
    return null
  } catch {
    // not there yet
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  } catch {
    return `backup folder (${dir}) could not be created`
  }
  return null
}

/**
 * This agent's own folder inside the backup folder: made 0700 when it is not there. One that is
 * already there must be a real folder closed to group and others; it is never changed here.
 */
function ensureAgentBackupDir(dir: string): string | null {
  let st: fs.Stats | null = null
  try {
    st = fs.lstatSync(dir)
  } catch {
    st = null
  }
  if (st === null) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
      fs.chmodSync(dir, 0o700)
    } catch {
      return `agent backup folder (${dir}) could not be created`
    }
    return null
  }
  if (st.isSymbolicLink()) return `agent backup folder (${dir}) may not be a symlink`
  if (!st.isDirectory()) return `agent backup folder (${dir}) is not a folder`
  const mode = st.mode & 0o777
  if ((mode & 0o077) !== 0) {
    return `agent backup folder (${dir}) is open to group or others (mode ${mode.toString(8)}); run: chmod 700 ${dir}`
  }
  return null
}

/** Parse and validate a `backup.json` manifest object. Returns null if malformed. */
export function parseBackupManifest(raw: unknown): BackupManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (o.schema !== BACKUP_SCHEMA) return null
  if (typeof o.agentId !== 'string' || !SAFE_NAME_RE.test(o.agentId)) return null
  if (typeof o.madeAt !== 'string' || !Number.isFinite(Date.parse(o.madeAt))) return null
  if (typeof o.provedAt !== 'string' || !Number.isFinite(Date.parse(o.provedAt))) return null
  if (typeof o.recordHead !== 'string' || !GIT_SHA_RE.test(o.recordHead)) return null
  const recordBranch =
    o.recordBranch === null || o.recordBranch === undefined
      ? null
      : typeof o.recordBranch === 'string' && SAFE_BRANCH_RE.test(o.recordBranch) && !o.recordBranch.includes('..')
        ? o.recordBranch
        : undefined
  if (recordBranch === undefined) return null
  const files = o.files as Record<string, unknown> | undefined
  if (!files || typeof files !== 'object' || Array.isArray(files)) return null
  const checkFile = (f: unknown): BackupFileInfo | null => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null
    const fo = f as Record<string, unknown>
    if (typeof fo.sha256 !== 'string' || !SHA256_RE.test(fo.sha256)) return null
    if (typeof fo.bytes !== 'number' || !Number.isInteger(fo.bytes) || fo.bytes < 0) return null
    return { sha256: fo.sha256, bytes: fo.bytes }
  }
  const recordBundle = checkFile(files.recordBundle)
  const sealedTar = checkFile(files.sealedTar)
  const houseJson = checkFile(files.houseJson)
  const addonsTar = files.addonsTar === undefined ? undefined : checkFile(files.addonsTar)
  const mcpJson = files.mcpJson === undefined ? undefined : checkFile(files.mcpJson)
  if (!recordBundle || !sealedTar || !houseJson || addonsTar === null || mcpJson === null) return null
  if (typeof o.sealedFileCount !== 'number' || !Number.isInteger(o.sealedFileCount) || o.sealedFileCount < 0) return null
  if (typeof o.uncommittedCount !== 'number' || !Number.isInteger(o.uncommittedCount) || o.uncommittedCount < 0) return null
  if (o.kitRelease !== null && o.kitRelease !== undefined && typeof o.kitRelease !== 'string') return null
  if (typeof o.by !== 'string' || !o.by.trim() || !isSafeLine(o.by)) return null

  const verifyChecks: BackupVerifyCheck[] = []
  if (Array.isArray(o.verifyChecks)) {
    for (const item of o.verifyChecks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const c = item as Record<string, unknown>
      if (typeof c.name !== 'string' || !c.name || typeof c.ok !== 'boolean') return null
      verifyChecks.push({ name: c.name, ok: c.ok })
    }
  }

  return {
    schema: BACKUP_SCHEMA,
    agentId: o.agentId,
    madeAt: o.madeAt,
    provedAt: o.provedAt,
    recordHead: o.recordHead,
    recordBranch,
    files: { recordBundle, sealedTar, houseJson, ...(addonsTar ? { addonsTar } : {}), ...(mcpJson ? { mcpJson } : {}) },
    sealedFileCount: o.sealedFileCount,
    uncommittedCount: o.uncommittedCount,
    kitRelease: typeof o.kitRelease === 'string' ? o.kitRelease : null,
    verifyChecks,
    by: o.by,
  }
}

function readManifestFile(setDir: string): BackupManifest | null {
  const file = path.join(setDir, BACKUP_MANIFEST_FILE)
  if (!isRegularFile(file)) return null
  try {
    return parseBackupManifest(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

function readLatestName(agentBackupDir: string): string | null {
  const file = path.join(agentBackupDir, BACKUP_LATEST_FILE)
  if (!isRegularFile(file)) return null
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8').trim()
  } catch {
    return null
  }
  if (!text || !SAFE_NAME_RE.test(text) || text.includes('/') || text.includes('\\') || text.includes('..')) return null
  return text
}

function stoppedBackup(out: (l: string) => void, what: string, err: unknown): { code: 3; outcome: 'stopped' } {
  const raw = (err as { code?: unknown } | null)?.code
  const code = typeof raw === 'string' && /^E[A-Z0-9_]{1,30}$/.test(raw) ? raw : null
  say(out, 'refused', `${what} stopped on an error it did not expect${code ? ` (${code})` : ''}`)
  out('A PERSON IS NEEDED: the operation did not complete.')
  return { code: 3, outcome: 'stopped' }
}

/**
 * Remove half-made sets left by a cut run: folders this code made under its own temporary name
 * (`.tmp-<pid>-<random>`). A set gets its final name only with its `backup.json` inside, so nothing
 * else in the folder is a leftover of ours, and nothing else is ever removed here.
 */
function cleanHalfMadeSets(agentBackupDir: string): number {
  let removed = 0
  for (const name of fs.readdirSync(agentBackupDir)) {
    if (!TMP_SET_RE.test(name)) continue
    const full = path.join(agentBackupDir, name)
    try {
      if (!fs.lstatSync(full).isDirectory()) continue
    } catch {
      continue
    }
    fs.rmSync(full, { recursive: true, force: true })
    removed++
  }
  return removed
}

/** The files of a set that its `backup.json` vouches for. */
const vouchedFiles = (files: BackupManifest['files']): Array<[string, BackupFileInfo]> => [
  [RECORD_BUNDLE_FILE, files.recordBundle],
  [SEALED_TAR_FILE, files.sealedTar],
  [HOUSE_FILE, files.houseJson],
  ...(files.addonsTar ? [[ADDONS_TAR_FILE, files.addonsTar] as [string, BackupFileInfo]] : []),
  ...(files.mcpJson ? [[MCP_FILE, files.mcpJson] as [string, BackupFileInfo]] : []),
]

/** The first file of a set that is not there, or not as its `backup.json` says. */
function wrongFile(setDir: string, vouched: BackupManifest['files']): { file: string; missing: boolean } | null {
  const files = vouchedFiles(vouched)
  const gone = files.find(([file]) => !isRegularFile(path.join(setDir, file)))
  if (gone) return { file: gone[0], missing: true }
  for (const [file, was] of files) {
    const is = sha256AndBytes(path.join(setDir, file))
    if (is.sha256 !== was.sha256 || is.bytes !== was.bytes) return { file, missing: false }
  }
  return null
}

/** True when `full` is a proven set of `agentId` made by this code: its name, its manifest and exactly its own files. */
function isOwnProvenSet(full: string, name: string, agentId: string): BackupManifest | null {
  if (!SET_NAME_RE.test(name)) return null
  let st: fs.Stats
  try {
    st = fs.lstatSync(full)
  } catch {
    return null
  }
  if (!st.isDirectory()) return null
  const manifest = readManifestFile(full)
  if (!manifest || manifest.agentId !== agentId) return null
  let names: string[]
  try {
    names = fs.readdirSync(full).sort()
  } catch {
    return null
  }
  const own = [BACKUP_MANIFEST_FILE, ...vouchedFiles(manifest.files).map(([file]) => file)].sort()
  if (names.length !== own.length || names.some((n, k) => n !== own[k])) return null
  // Plain files: a folder or a link under one of the names is not a set of ours.
  if (!names.every((n) => isRegularFile(path.join(full, n)))) return null
  return manifest
}

/**
 * Remove this agent's proven sets beyond the newest `keep`. Never removes `newestSetName`, and
 * never a folder that is not wholly a set of this agent (another agent's, or one holding anything
 * besides its own files).
 */
function pruneProvenSets(agentBackupDir: string, keep: number, newestSetName: string, agentId: string): string[] {
  const proven: Array<{ name: string; provedMs: number }> = []
  for (const name of fs.readdirSync(agentBackupDir)) {
    const manifest = isOwnProvenSet(path.join(agentBackupDir, name), name, agentId)
    if (!manifest) continue
    proven.push({ name, provedMs: Date.parse(manifest.provedAt) })
  }
  proven.sort((a, b) => {
    if (a.name === newestSetName) return -1
    if (b.name === newestSetName) return 1
    if (b.provedMs !== a.provedMs) return b.provedMs - a.provedMs
    return b.name.localeCompare(a.name)
  })
  const keepCount = Math.max(1, keep)
  const removed: string[] = []
  for (const item of proven.slice(keepCount)) {
    if (item.name === newestSetName) continue
    fs.rmSync(path.join(agentBackupDir, item.name), { recursive: true, force: true })
    removed.push(item.name)
  }
  return removed
}

async function countUncommittedRecordPaths(recordDir: string, run: ProcessStarter): Promise<number | null> {
  const res = await runProgram(run, 'git', [
    '-C',
    recordDir,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--no-renames',
  ])
  if (res.code !== 0) return null
  let count = 0
  for (const item of res.stdout.split('\0')) {
    if (item.length < 4) continue
    const rel = item.slice(3)
    if (isManifestTrackedPath(rel) || rel === 'MANIFEST.json') count++
  }
  return count
}

/**
 * `git clone` of a bundle with no hooks: none copied from a template folder, none run from the
 * caller's settings. (A filter program named in the keeper's own Git settings still applies.)
 */
function cloneArgsFor(branch: string | null, bundlePath: string, dest: string): string[] {
  const args = ['-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--template=']
  if (branch) args.push('--branch', branch)
  args.push('--', bundlePath, dest)
  return args
}

// ── backup ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Create a proven backup set of `houseDir`: bundle the record, pack the sealed folder and the add-ons, copy
 * `house.json` (never `secrets.env` or `keys/`), restore into a scratch folder and check it.
 * Only after the drill passes is `backup.json` written, the set renamed, and `LATEST` updated.
 */
export async function backupHouse(houseDir: string, opts: BackupOptions, deps: BackupDeps = {}): Promise<BackupResult> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const refuse = (why: string): BackupResult => {
    say(out, 'refused', why)
    out('Backup refused; nothing was changed.')
    return { code: 2, outcome: 'refused', set: null, setDir: null, manifest: null, sameDevice: null }
  }
  let house: HouseView
  try {
    house = readHouse(houseDir)
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
  }
  const dir = house.dir
  let lock: HeldLock
  try {
    lock = takeLock(dir)
  } catch (err) {
    return refuse((err as Error).message)
  }
  try {
    return await backupLocked(dir, opts, deps, out, refuse)
  } catch (err) {
    const s = stoppedBackup(out, 'Backup', err)
    return { ...s, set: null, setDir: null, manifest: null, sameDevice: null }
  } finally {
    lock.release()
  }
}

async function backupLocked(
  dir: string,
  opts: BackupOptions,
  deps: BackupDeps,
  out: (line: string) => void,
  refuse: (why: string) => BackupResult
): Promise<BackupResult> {
  const run = deps.run ?? defaultProcessStarter
  const now = deps.now ?? Date.now

  let house: HouseView
  let by: string
  try {
    house = readHouse(dir)
    by = checkBy(opts.by, dir)
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
  }

  const keep = opts.keep ?? DEFAULT_BACKUP_KEEP
  if (!Number.isInteger(keep) || keep < 1 || keep > 10_000) {
    return refuse('--keep must be a whole number of at least 1')
  }

  // Resolve target backup directory.
  let backupDir: string
  if (opts.to !== undefined) {
    const rawTo = typeof opts.to === 'string' ? opts.to.trim() : ''
    if (!rawTo || !isSafeLine(rawTo) || rawTo.includes('://')) {
      return refuse('--to must be a folder path, not a URL')
    }
    try {
      if (holdsASecretValue(dir, rawTo)) return refuse(`--to holds a value from ${SECRETS_FILE}`)
    } catch (err) {
      return refuse(err instanceof HouseError ? err.message : 'secrets.env could not be checked')
    }
    backupDir = typedPath(rawTo)
  } else if (house.paths.backupDir !== null) {
    backupDir = house.paths.backupDir
  } else {
    return refuse('backupDir is not set in house.json; pass --to=<dir> or set backupDir first')
  }

  const dirProb = backupDirProblem(house, backupDir)
  if (dirProb) return refuse(dirProb)

  // Check the record is there, readable, and a Git repository with a HEAD.
  const recProb = recordProblem(house.paths.record)
  if (recProb) return refuse(recProb)
  let agentId: string
  try {
    agentId = loadAgentManifest(house.paths.record).agentId
  } catch {
    return refuse('could not read agentId from agent.json')
  }
  if (!agentId || !SAFE_NAME_RE.test(agentId)) {
    return refuse('agentId in agent.json is not a safe folder name for a backup')
  }

  const top = await runProgram(run, 'git', ['-C', house.paths.record, 'rev-parse', '--show-toplevel'])
  let topReal: string | null = null
  try {
    topReal = top.code === 0 ? fs.realpathSync(top.stdout.trim()) : null
  } catch {
    topReal = null
  }
  if (topReal === null || topReal !== fs.realpathSync(house.paths.record)) {
    return refuse(`the record at ${house.paths.record} is not a Git repository`)
  }

  const headCheck = await runProgram(run, 'git', ['-C', house.paths.record, 'rev-parse', '--verify', '--quiet', 'HEAD'])
  const initialHead = headCheck.code === 0 ? headCheck.stdout.trim() : ''
  if (!GIT_SHA_RE.test(initialHead)) {
    return refuse('the record Git repository has no HEAD commit')
  }

  // Check sealed folder exists and is a directory without symlinks.
  try {
    if (!fs.statSync(house.paths.sealed).isDirectory()) return refuse(`sealed path ${house.paths.sealed} is not a folder`)
  } catch {
    return refuse(`sealed folder is missing at ${house.paths.sealed}`)
  }

  // The secrets file and the keys folder may not really live inside sealed/ or addons/ (through a link): they would be packed.
  const realOrNull = (p: string): string | null => {
    try {
      return fs.realpathSync(p)
    } catch {
      return null
    }
  }
  const addonsDir = path.join(dir, ADDONS_DIR)
  const packed = [
    ['the sealed folder', realOrNull(house.paths.sealed)],
    [`${ADDONS_DIR}/`, realOrNull(addonsDir)],
  ] as const
  for (const [what, p] of [
    [SECRETS_FILE, path.join(dir, SECRETS_FILE)],
    ['keys', house.paths.keys],
  ] as const) {
    const real = realOrNull(p)
    const into = packed.find(([, folder]) => folder !== null && real !== null && isInside(real, folder))
    if (into) return refuse(`${what} really sits inside ${into[0]} (through a link); it would be packed into the backup`)
  }

  // Check or create backup folder and agent backup folder with mode 0700.
  const bErr = ensureBackupRoot(backupDir)
  if (bErr) return refuse(bErr)
  const agentBackupDir = path.join(backupDir, agentId)
  const aErr = ensureAgentBackupDir(agentBackupDir)
  if (aErr) return refuse(aErr)

  // A LATEST file already there must be one of ours: this is somebody else's folder otherwise.
  const latestPath = path.join(agentBackupDir, BACKUP_LATEST_FILE)
  let latestSt: fs.Stats | null = null
  try {
    latestSt = fs.lstatSync(latestPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return refuse(`${latestPath} could not be looked at`)
  }
  if (latestSt !== null) {
    let named = ''
    if (latestSt.isFile() && latestSt.size <= 200) {
      try {
        named = fs.readFileSync(latestPath, 'utf8').trim()
      } catch {
        named = ''
      }
    }
    const latestManifest = SET_NAME_RE.test(named) ? isOwnProvenSet(path.join(agentBackupDir, named), named, agentId) : null
    if (!latestManifest) {
      return refuse(
        `${agentBackupDir} holds a ${BACKUP_LATEST_FILE} that this tool did not write, or that names no whole proven set of this agent; ` +
          'it is not used as a backup folder (if these are this agent\'s backups, mend or move them by hand)'
      )
    }
    // Memory never goes back: a record that does not hold the newest backup's history is not backed up over it.
    if (latestManifest.recordHead !== initialHead) {
      const anc = await runProgram(run, 'git', [
        '-C',
        house.paths.record,
        'merge-base',
        '--is-ancestor',
        latestManifest.recordHead,
        initialHead,
      ])
      if (anc.code !== 0) {
        return refuse(
          `the newest backup in ${agentBackupDir} is of a history this record does not hold (HEAD ${latestManifest.recordHead.slice(0, 7)}); ` +
            'an older or different history is not put over it. Use another backup folder, or move those sets aside by hand'
        )
      }
    }
  }

  // One backup at a time writes here, whichever house it runs from.
  const dirLock = tryAcquireFileLock(path.join(agentBackupDir, BACKUP_DIR_LOCK_FILE))
  if (!dirLock) return refuse(`another backup is writing to ${agentBackupDir}; nothing was changed`)
  try {
    return await inFolder()
  } finally {
    dirLock.release()
  }

  async function inFolder(): Promise<BackupResult> {
    out(`Backup of the house at ${dir} -> ${agentBackupDir}`)

    // Clean half-made sets left by a cut run.
    const cleaned = cleanHalfMadeSets(agentBackupDir)
    if (cleaned > 0) {
      say(out, 'note', `removed ${cleaned} half-made backup leftover${cleaned === 1 ? '' : 's'}`)
    }

    const madeAt = new Date(now()).toISOString()
    const branchRes = await runProgram(run, 'git', ['-C', house.paths.record, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
    const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : ''
    const recordBranch = rawBranch && SAFE_BRANCH_RE.test(rawBranch) && !rawBranch.includes('..') ? rawBranch : null

    const uncommittedCount = await countUncommittedRecordPaths(house.paths.record, run)
    if (uncommittedCount === null) {
      return refuse('could not read git status of the record')
    }

    const sealedBefore = hashTreeFiles(house.paths.sealed)
    if (!sealedBefore) {
      return refuse('the sealed folder holds a link (symbolic or hard) or a special file and cannot be backed up safely')
    }

    const liveAddons = fs.existsSync(addonsDir) ? hashTreeFiles(addonsDir) : new Map<string, string>()
    if (!liveAddons) {
      return refuse(`${ADDONS_DIR}/ holds a link (symbolic or hard) or a special file and cannot be backed up safely`)
    }

    const mcpFile = path.join(dir, MCP_FILE)
    const mcpText = fs.existsSync(mcpFile) ? fs.readFileSync(mcpFile, 'utf8') : null
    if (mcpText !== null && holdsASecretValue(dir, mcpText)) return refuse(`${MCP_FILE} holds a value from ${SECRETS_FILE}; write the name of the secret there instead`)

    const liveVerify = verifySpiritRecord({
      recordDir: house.paths.record,
      sealedDir: house.paths.sealed,
      allowPublicKeyless: true,
    })

    const tmpSetDir = path.join(agentBackupDir, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
    fs.mkdirSync(tmpSetDir, { mode: 0o700 })
    fs.chmodSync(tmpSetDir, 0o700)

    let renamed = false
    const failBackup = (reason: BackupReason): BackupResult => {
      fs.rmSync(tmpSetDir, { recursive: true, force: true })
      appendHouseLog(dir, { event: 'backup_failed', reason, by })
      say(out, 'refused', `backup failed: ${REASON_TEXT[reason]} (${reason})`)
      out('A PERSON IS NEEDED: the new backup failed its drill and was removed; LATEST was not moved.')
      return { code: 3, outcome: 'backup_failed', set: null, setDir: null, manifest: null, sameDevice: null, reason }
    }

    try {
      // Capture HEAD right at the moment of the bundle.
      const headNowRes = await runProgram(run, 'git', ['-C', house.paths.record, 'rev-parse', '--verify', '--quiet', 'HEAD'])
      const recordHead = headNowRes.code === 0 ? headNowRes.stdout.trim() : ''
      if (!GIT_SHA_RE.test(recordHead)) return failBackup('bundle_failed')

      const bundlePath = path.join(tmpSetDir, RECORD_BUNDLE_FILE)
      const tarPath = path.join(tmpSetDir, SEALED_TAR_FILE)
      const houseCopyPath = path.join(tmpSetDir, HOUSE_FILE)

      // 1. Write record.bundle (every ref + HEAD; committed history only).
      const bundleRes = await runProgram(run, 'git', ['-C', house.paths.record, 'bundle', 'create', bundlePath, 'HEAD', '--all'])
      if (bundleRes.code !== 0 || !isRegularFile(bundlePath)) return failBackup('bundle_failed')
      fs.chmodSync(bundlePath, 0o600)

      // 2. Pack sealed.tar.
      const tarRes = await runProgram(run, 'tar', ['-c', '-f', tarPath, '-C', house.paths.sealed, '.'])
      if (tarRes.code !== 0 || !isRegularFile(tarPath)) return failBackup('tar_failed')
      fs.chmodSync(tarPath, 0o600)

      const sealedAfter = hashTreeFiles(house.paths.sealed)
      if (!sealedAfter) return failBackup('sealed_hash_mismatch')

      // The add-ons as they stand now: what they keep may change while they run, so a copy is packed.
      const addonsTarPath = path.join(tmpSetDir, ADDONS_TAR_FILE)
      const addonsCopy = path.join(tmpSetDir, '.addons')
      if (liveAddons.size > 0) {
        fs.cpSync(addonsDir, addonsCopy, { recursive: true, preserveTimestamps: true })
        const res = await runProgram(run, 'tar', ['-c', '-f', addonsTarPath, '-C', addonsCopy, '.'])
        if (res.code !== 0 || !isRegularFile(addonsTarPath)) return failBackup('tar_failed')
        fs.chmodSync(addonsTarPath, 0o600)
      }

      // 3. Copy house.json (never secrets.env or keys/).
      writePrivateAtomic(houseCopyPath, fs.readFileSync(path.join(dir, HOUSE_FILE), 'utf8'))

      if (mcpText !== null) writePrivateAtomic(path.join(tmpSetDir, MCP_FILE), mcpText)

      // What the drill is about to check is what the set will hold: hashed now, and again after.
      const files: BackupManifest['files'] = {
        recordBundle: sha256AndBytes(bundlePath),
        sealedTar: sha256AndBytes(tarPath),
        houseJson: sha256AndBytes(houseCopyPath),
        ...(liveAddons.size > 0 ? { addonsTar: sha256AndBytes(addonsTarPath) } : {}),
        ...(mcpText !== null ? { mcpJson: sha256AndBytes(path.join(tmpSetDir, MCP_FILE)) } : {}),
      }

      deps.hooks?.afterWrite?.(tmpSetDir)

      // 4. The drill: restore into a scratch folder inside the temporary set and check everything.
      const scratchDir = path.join(tmpSetDir, '.drill')
      const scratchRecord = path.join(scratchDir, 'record')
      const scratchSealed = path.join(scratchDir, 'sealed')
      fs.mkdirSync(scratchDir, { mode: 0o700 })
      fs.chmodSync(scratchDir, 0o700)
      fs.mkdirSync(scratchSealed, { mode: 0o700 })
      fs.chmodSync(scratchSealed, 0o700)

      const cloneRes = await runProgram(run, 'git', cloneArgsFor(recordBranch, bundlePath, scratchRecord))
      if (cloneRes.code !== 0) return failBackup('clone_failed')

      // The copy must be this agent's: an identity changed in the working tree and never committed is not in it.
      // Read from the committed agent.json itself: a missing file or a missing id is not a match.
      let restoredAgentId: unknown = null
      try {
        restoredAgentId = (JSON.parse(fs.readFileSync(path.join(scratchRecord, 'agent.json'), 'utf8')) as { agentId?: unknown }).agentId
      } catch {
        restoredAgentId = null
      }
      if (typeof restoredAgentId !== 'string' || restoredAgentId !== agentId) return failBackup('verify_mismatch')

      const cloneHeadRes = await runProgram(run, 'git', ['-C', scratchRecord, 'rev-parse', '--verify', '--quiet', 'HEAD'])
      if (cloneHeadRes.code !== 0 || cloneHeadRes.stdout.trim() !== recordHead) return failBackup('head_mismatch')

      const fsckRes = await runProgram(run, 'git', ['-C', scratchRecord, 'fsck', '--full'])
      if (fsckRes.code !== 0) return failBackup('fsck_failed')

      const untarRes = await runProgram(run, 'tar', ['-x', '-f', tarPath, '-C', scratchSealed])
      if (untarRes.code !== 0) return failBackup('untar_failed')

      const unpackedSealed = hashTreeFiles(scratchSealed)
      if (!unpackedSealed || !sameHashMaps(unpackedSealed, sealedBefore) || !sameHashMaps(unpackedSealed, sealedAfter)) {
        return failBackup('sealed_hash_mismatch')
      }

      if (files.addonsTar) {
        const scratchAddons = path.join(scratchDir, ADDONS_DIR)
        fs.mkdirSync(scratchAddons, { mode: 0o700 })
        const res = await runProgram(run, 'tar', ['-x', '-f', addonsTarPath, '-C', scratchAddons])
        if (res.code !== 0) return failBackup('untar_failed')
        const copied = hashTreeFiles(addonsCopy)
        const unpacked = hashTreeFiles(scratchAddons)
        if (!copied || !unpacked || !sameHashMaps(copied, unpacked)) return failBackup('addons_hash_mismatch')
        fs.rmSync(addonsCopy, { recursive: true, force: true })
      }

      const restoredVerify = verifySpiritRecord({
        recordDir: scratchRecord,
        sealedDir: scratchSealed,
        allowPublicKeyless: true,
      })
      if (!verifyMatchesForDrill(liveVerify, restoredVerify, uncommittedCount)) {
        return failBackup('verify_mismatch')
      }

      // Remove scratch folder before writing manifest and finalizing.
      fs.rmSync(scratchDir, { recursive: true, force: true })

      // 5. Write backup.json only after the drill passed.
      if (wrongFile(tmpSetDir, files)) return failBackup('backup_error')
      const { name: setName, atMs } = uniqueSetName(agentBackupDir, now(), recordHead)
      const provedAt = new Date(atMs).toISOString()

      const manifest: BackupManifest = {
        schema: BACKUP_SCHEMA,
        agentId,
        madeAt,
        provedAt,
        recordHead,
        recordBranch,
        files,
        sealedFileCount: unpackedSealed.size,
        uncommittedCount,
        kitRelease: releaseOfCode(KIT_ROOT, dir),
        verifyChecks: restoredVerify.checks.map((c) => ({ name: c.name, ok: c.ok })),
        by,
      }
      writePrivateAtomic(path.join(tmpSetDir, BACKUP_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)

      deps.hooks?.beforeRename?.(tmpSetDir)

      // 6. Rename set to final name, then update LATEST atomically.
      const finalSetDir = path.join(agentBackupDir, setName)
      fs.renameSync(tmpSetDir, finalSetDir)
      renamed = true
      fs.chmodSync(finalSetDir, 0o700)
      fsyncDirBestEffort(agentBackupDir)

      writePrivateAtomic(path.join(agentBackupDir, BACKUP_LATEST_FILE), `${setName}\n`)
      fsyncDirBestEffort(agentBackupDir)

      // 7. Log backup_proved.
      appendHouseLog(dir, {
        event: 'backup_proved',
        set: setName,
        recordHead,
        sizes: {
          recordBundle: files.recordBundle.bytes,
          sealedTar: files.sealedTar.bytes,
        },
        by,
      })

      // 8. Prune proven sets beyond --keep (never removing the newest).
      const pruned = pruneProvenSets(agentBackupDir, keep, setName, agentId)

      // 9. Print keeper summary.
      const sameDevice = sameDeviceAsHouse(backupDir, house)
      const totalBytes = files.recordBundle.bytes + files.sealedTar.bytes + (files.addonsTar?.bytes ?? 0)
      say(out, 'ok', `set: ${finalSetDir}`)
      say(
        out,
        'ok',
        `size: ${formatBytes(totalBytes)} (${RECORD_BUNDLE_FILE} ${formatBytes(files.recordBundle.bytes)}, ${SEALED_TAR_FILE} ${formatBytes(files.sealedTar.bytes)}, ${manifest.sealedFileCount} sealed file${manifest.sealedFileCount === 1 ? '' : 's'}${files.addonsTar ? `, ${ADDONS_TAR_FILE} ${formatBytes(files.addonsTar.bytes)}` : ''})`
      )
      say(out, 'ok', `drill: restored into a scratch folder and checked (HEAD ${recordHead.slice(0, 7)}, git fsck, record verify, sealed hashes)`)
      say(out, 'note', `keys/ and ${SECRETS_FILE} are NOT in this backup; keep them separately`)
      if (uncommittedCount > 0) {
        say(
          out,
          'note',
          `${uncommittedCount} uncommitted record path${uncommittedCount === 1 ? '' : 's'} at backup time — not in this backup`
        )
      }
      if (pruned.length > 0) {
        say(out, 'note', `removed ${pruned.length} older proven set${pruned.length === 1 ? '' : 's'} (keep=${keep})`)
      }
      if (sameDevice) {
        out('WARNING: this is a copy on the same disk; it does not survive the disk.')
      }
      out(`Backup proved: ${setName}`)
      return { code: 0, outcome: 'backup_proved', set: setName, setDir: finalSetDir, manifest, sameDevice }
    } finally {
      if (!renamed) fs.rmSync(tmpSetDir, { recursive: true, force: true })
    }
  }
}

// ── restore ────────────────────────────────────────────────────────────────────────────────────

function buildRestoredHouseObject(rawHouseJson: unknown, newHouseDir: string): Record<string, unknown> {
  if (!rawHouseJson || typeof rawHouseJson !== 'object' || Array.isArray(rawHouseJson)) {
    throw new HouseError(`backup ${HOUSE_FILE} must hold a JSON object`)
  }
  const src = rawHouseJson as Record<string, unknown>
  if (src.schema !== HOUSE_SCHEMA) {
    throw new HouseError(`backup ${HOUSE_FILE} must say "schema": "${HOUSE_SCHEMA}"`)
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(src)) {
    if (k === 'record' || k === 'sealed' || k === 'keys') continue
    // The old house's backup folder is not carried: a restored house must be told its own, or its
    // backups would prune the sets of the house it was restored from.
    if (k === 'backupDir') continue
    if (k === 'turnReceiptsDir') {
      // Kept only when it is a relative path that stays inside the new house.
      if (typeof v === 'string' && !path.isAbsolute(v) && isInside(typedPath(v, newHouseDir), newHouseDir)) out[k] = v
      continue
    }
    out[k] = v
  }
  out.record = 'record'
  out.sealed = 'sealed'
  out.keys = 'keys'
  validateHouseJson(out, newHouseDir)
  return out
}

/**
 * Restore a proven backup set into a brand-new house folder. Refuses if the target folder exists
 * and holds anything, if the set has no valid `backup.json`, or if hashes do not match. Never
 * starts a brain and never installs code.
 */
export async function restoreHouse(houseDir: string, opts: RestoreOptions, deps: BackupDeps = {}): Promise<RestoreResult> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const refuse = (why: string): RestoreResult => {
    say(out, 'refused', why)
    out('Restore refused; nothing was changed.')
    return { code: 2, outcome: 'refused', houseDir: null, set: null, recordHead: null, missingSecretNames: [] }
  }
  try {
    return await restoreInner(houseDir, opts, deps, out, refuse)
  } catch (err) {
    const s = stoppedBackup(out, 'Restore', err)
    return { ...s, houseDir: null, set: null, recordHead: null, missingSecretNames: [] }
  }
}

async function restoreInner(
  houseDir: string,
  opts: RestoreOptions,
  deps: BackupDeps,
  out: (line: string) => void,
  refuse: (why: string) => RestoreResult
): Promise<RestoreResult> {
  const run = deps.run ?? defaultProcessStarter

  let by: string
  try {
    by = checkBy(opts.by)
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : '--by is required')
  }

  const newDir = typedPath(houseDir)
  const setDir = typedPath(opts.from ?? '')
  if (!opts.from || !opts.from.trim()) return refuse('restore needs --from=<set dir>')

  const open = inTheProgram(newDir)
  if (open) return refuse(open)
  // Target house must not exist with anything in it. Anything that cannot be looked at is a refusal.
  let targetExists = false
  try {
    const st = fs.lstatSync(newDir)
    targetExists = true
    if (!st.isDirectory()) return refuse(`${newDir} already exists and is not a folder`)
    if (fs.readdirSync(newDir).length > 0) {
      return refuse(`${newDir} already exists and is not empty; restore builds a new house and never writes over a living one`)
    }
  } catch (err) {
    if (targetExists || (err as NodeJS.ErrnoException).code !== 'ENOENT') return refuse(`${newDir} could not be looked at`)
  }
  // Never inside a living house or inside a backup set, on real paths (through links).
  const newReal = realThroughAncestors(newDir)
  for (let up = path.dirname(newReal); ; up = path.dirname(up)) {
    if (fs.existsSync(path.join(up, HOUSE_FILE))) {
      return refuse(`${newDir} is inside a house (${up}); restore builds a new house beside it, never inside it`)
    }
    if (fs.existsSync(path.join(up, BACKUP_MANIFEST_FILE)) || fs.existsSync(path.join(up, BACKUP_LATEST_FILE))) {
      return refuse(`${newDir} is inside a backup folder (${up}); restore builds the new house somewhere else`)
    }
    if (path.dirname(up) === up) break
  }

  // Source set checks.
  try {
    if (!fs.statSync(setDir).isDirectory()) return refuse(`backup set ${setDir} is not a folder`)
  } catch {
    return refuse(`backup set ${setDir} does not exist`)
  }
  const setReal = realThroughAncestors(setDir)
  const setParentReal = path.dirname(setReal)
  if (isInside(newDir, setDir) || isInside(setDir, newDir) || isInside(newReal, setParentReal) || isInside(setReal, newReal)) {
    return refuse('the target house folder and the backup folder must not be inside each other')
  }
  // A set still in its place (its folder holds LATEST) sits two levels below the backup folder itself.
  if (fs.existsSync(path.join(setParentReal, BACKUP_LATEST_FILE)) && isInside(newReal, path.dirname(setParentReal))) {
    return refuse(`${newDir} is inside the backup folder (${path.dirname(setParentReal)}); restore builds the new house somewhere else`)
  }

  const manifest = readManifestFile(setDir)
  if (!manifest) return refuse(`backup set ${setDir} has no valid ${BACKUP_MANIFEST_FILE}`)

  const bundlePath = path.join(setDir, RECORD_BUNDLE_FILE)
  const tarPath = path.join(setDir, SEALED_TAR_FILE)
  const houseSrcPath = path.join(setDir, HOUSE_FILE)
  // Verify sha256 and byte sizes before creating anything in newDir.
  const wrong = wrongFile(setDir, manifest.files)
  if (wrong?.missing) return refuse(`backup set ${setDir} is missing ${wrong.file}`)
  if (wrong) return refuse(`${wrong.file} sha256 or size does not match ${BACKUP_MANIFEST_FILE}`)

  let restoredHouseObj: Record<string, unknown>
  try {
    const rawHouse = JSON.parse(fs.readFileSync(houseSrcPath, 'utf8')) as unknown
    restoredHouseObj = buildRestoredHouseObject(rawHouse, newDir)
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : `backup ${HOUSE_FILE} could not be read`)
  }

  const setName = path.basename(setDir)
  out(`Restore ${setName} -> ${newDir}`)

  const failRestore = (reason: BackupReason): RestoreResult => {
    say(out, 'refused', `restore check failed: ${REASON_TEXT[reason]} (${reason})`)
    out(`A PERSON IS NEEDED: restore into ${newDir} did not pass its checks.`)
    return { code: 3, outcome: 'restore_failed', houseDir: newDir, set: setName, recordHead: null, missingSecretNames: [], reason }
  }

  // 1. Lay out the new house (releases/, sealed/ 0700, keys/ 0700, empty secrets.env 0600, house.json, install-log.jsonl).
  // The house folder itself is closed to group and others: the record inside holds private words.
  fs.mkdirSync(newDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(newDir, 0o700)
  initHouse(newDir)
  // house.json is written now, before the long steps: a `set` made on the new house meanwhile is kept.
  writeFileAtomic(path.join(newDir, HOUSE_FILE), `${JSON.stringify(restoredHouseObj, null, 2)}\n`, 0o644)

  // 2. Clone the bundle into record/ on the branch HEAD was on.
  const recordDest = path.join(newDir, 'record')
  const cloneRes = await runProgram(run, 'git', cloneArgsFor(manifest.recordBranch, bundlePath, recordDest))
  if (cloneRes.code !== 0) return failRestore('clone_failed')

  // 3. Unpack sealed.tar into sealed/.
  const sealedDest = path.join(newDir, 'sealed')
  const untarRes = await runProgram(run, 'tar', ['-x', '-f', tarPath, '-C', sealedDest])
  if (untarRes.code !== 0) return failRestore('untar_failed')
  fs.chmodSync(sealedDest, 0o700)

  // 4. And the add-ons, if the set has any.
  if (manifest.files.addonsTar) {
    const addonsDest = path.join(newDir, ADDONS_DIR)
    fs.mkdirSync(addonsDest, { mode: 0o700 })
    const res = await runProgram(run, 'tar', ['-x', '-f', path.join(setDir, ADDONS_TAR_FILE), '-C', addonsDest])
    if (res.code !== 0) return failRestore('untar_failed')
    fs.chmodSync(addonsDest, 0o700)
  }
  if (manifest.files.mcpJson) writePrivateAtomic(path.join(newDir, MCP_FILE), fs.readFileSync(path.join(setDir, MCP_FILE), 'utf8'))

  // 5. Run the same checks as the drill on the restored house.
  const headRes = await runProgram(run, 'git', ['-C', recordDest, 'rev-parse', '--verify', '--quiet', 'HEAD'])
  if (headRes.code !== 0 || headRes.stdout.trim() !== manifest.recordHead) return failRestore('head_mismatch')

  if (manifest.recordBranch) {
    const branchCheck = await runProgram(run, 'git', ['-C', recordDest, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (branchCheck.code !== 0 || branchCheck.stdout.trim() !== manifest.recordBranch) return failRestore('head_mismatch')
  }

  const fsckRes = await runProgram(run, 'git', ['-C', recordDest, 'fsck', '--full'])
  if (fsckRes.code !== 0) return failRestore('fsck_failed')

  const unpackedSealed = hashTreeFiles(sealedDest)
  if (!unpackedSealed || unpackedSealed.size !== manifest.sealedFileCount) {
    return failRestore('sealed_hash_mismatch')
  }

  const restoredVerify = verifySpiritRecord({
    recordDir: recordDest,
    sealedDir: sealedDest,
    allowPublicKeyless: true,
  })
  if (manifest.verifyChecks.length > 0) {
    // By name: a set made before a check existed must still restore.
    const matches = manifest.verifyChecks.every((was) => restoredVerify.checks.some((c) => c.name === was.name && c.ok === was.ok))
    if (!matches) return failRestore('verify_mismatch')
  } else if (!restoredVerify.ok) {
    return failRestore('verify_mismatch')
  }

  // 6. Log restored in the new house's install-log.jsonl.
  appendHouseLog(newDir, {
    event: 'restored',
    set: setName,
    recordHead: manifest.recordHead,
    by,
  })

  // 7. Compute missing secret names (never values).
  const needs = missingSecrets(newDir)
  const missingNames = needs.map((m) => {
    const alt = m.anyOf.filter((n) => n !== m.name)
    return alt.length ? `${m.name} (or ${alt.join(' or ')})` : m.name
  })
  // The admin token is named first and by itself: a room key can stand in for it at a door, but the
  // install below cannot run without it.
  missingNames.unshift(ADMIN_TOKEN_NEED)

  say(out, 'ok', `restored record at HEAD ${manifest.recordHead}${manifest.recordBranch ? ` (branch ${manifest.recordBranch})` : ''}`)
  say(out, 'ok', `checks passed (HEAD, git fsck, verifySpiritRecord, ${unpackedSealed.size} sealed file${unpackedSealed.size === 1 ? '' : 's'})`)
  out('Restore complete. No brain was started and no code was installed.')
  out('The old backup folder was not carried over: set backupDir for this house before its first backup.')
  out('The keeper must still bring:')
  out(`  1. ${SECRETS_FILE} (mode 0600), one NAME=value line each. Missing secret names:`)
  for (const name of missingNames) out(`       ${name}`)
  out(`  2. keys/ (mode 0700) at ${path.join(newDir, 'keys')} (never stored in backups)`)
  out(
    `  3. a port nothing else answers on. This house keeps the old one's port (${String(readHouse(newDir).facts.port)}), and an install asks whatever answers there (the old house, or any other program), with this house's admin token. If anything does, before installing: npm run house -- set port <n> --by=<name> --house=${shellWord(newDir)}`
  )
  out(
    `  4. install the code: npm run house -- install <checkout> --commit=<ref> --by=<name> --house=${shellWord(newDir)} (--unit=<name> | --no-restart)`
  )

  return {
    code: 0,
    outcome: 'restored',
    houseDir: newDir,
    set: setName,
    recordHead: manifest.recordHead,
    missingSecretNames: missingNames,
  }
}

// ── Install backup check ───────────────────────────────────────────────────────────────────────

export type InstallBackupCheck =
  | { ok: true; set: string; ageHours: number; recordHead: string }
  | { ok: false; detail: string }

/**
 * Check `LATEST` and its manifest when `backupDir` is set. Used by `house-install.ts` before
 * anything changes: never creates a backup itself.
 */
export async function verifyLatestBackupForInstall(
  house: HouseView,
  run: ProcessStarter = defaultProcessStarter,
  nowMs: number = Date.now()
): Promise<InstallBackupCheck> {
  const backupDir = house.paths.backupDir
  if (backupDir === null) return { ok: false, detail: 'backupDir is not set' }

  let agentId: string
  try {
    agentId = loadAgentManifest(house.paths.record).agentId
  } catch {
    return { ok: false, detail: 'could not read agentId from agent.json' }
  }
  if (!agentId || !SAFE_NAME_RE.test(agentId)) {
    return { ok: false, detail: 'agentId in agent.json is not a valid backup folder name' }
  }

  const agentBackupDir = path.join(backupDir, agentId)
  const latestName = readLatestName(agentBackupDir)
  if (!latestName) return { ok: false, detail: `no proven backup found in ${agentBackupDir} (no valid ${BACKUP_LATEST_FILE})` }

  const setDir = path.join(agentBackupDir, latestName)
  const manifest = readManifestFile(setDir)
  if (!manifest || manifest.agentId !== agentId) {
    return { ok: false, detail: `latest backup set ${latestName} has no valid ${BACKUP_MANIFEST_FILE}` }
  }

  // Verify hashes still match the files on disk.
  const wrong = wrongFile(setDir, manifest.files)
  if (wrong?.missing) return { ok: false, detail: `latest backup set ${latestName} is missing one of its files` }
  if (wrong) return { ok: false, detail: `latest backup set ${latestName} hashes no longer match its files` }

  // Verify manifest.recordHead is the record's HEAD or an ancestor of it.
  const headRes = await runProgram(run, 'git', ['-C', house.paths.record, 'rev-parse', '--verify', '--quiet', 'HEAD'])
  const currentHead = headRes.code === 0 ? headRes.stdout.trim() : ''
  if (!GIT_SHA_RE.test(currentHead)) {
    return { ok: false, detail: 'the record is not a Git repository with a HEAD' }
  }
  if (manifest.recordHead !== currentHead) {
    const anc = await runProgram(run, 'git', ['-C', house.paths.record, 'merge-base', '--is-ancestor', manifest.recordHead, currentHead])
    if (anc.code !== 0) {
      return {
        ok: false,
        detail: `latest backup set ${latestName} HEAD (${manifest.recordHead.slice(0, 7)}) is not an ancestor of the record's HEAD (${currentHead.slice(0, 7)})`,
      }
    }
  }

  // Verify provedAt is within backupMaxAgeHours.
  const maxAgeHours =
    typeof house.facts.backupMaxAgeHours === 'number' ? house.facts.backupMaxAgeHours : DEFAULT_BACKUP_MAX_AGE_HOURS
  const provedMs = Date.parse(manifest.provedAt)
  const ageMs = nowMs - provedMs
  if (!Number.isFinite(ageMs) || ageMs < -60_000) {
    return { ok: false, detail: `latest backup set ${latestName} has a future or invalid provedAt timestamp` }
  }
  const ageHours = Math.max(0, ageMs / 3_600_000)
  if (ageHours > maxAgeHours) {
    return {
      ok: false,
      detail: `latest backup set ${latestName} is ${ageHours.toFixed(1)} hours old (limit is ${maxAgeHours} hours)`,
    }
  }

  return { ok: true, set: latestName, ageHours, recordHead: manifest.recordHead }
}

// ── status & systemd timer ─────────────────────────────────────────────────────────────────────

/** Backup summary for `npm run house -- status`. */
export function backupStatus(houseDir: string, nowMs: number = Date.now()): BackupStatus {
  const house = readHouse(houseDir)
  const maxAgeHours =
    typeof house.facts.backupMaxAgeHours === 'number' ? house.facts.backupMaxAgeHours : DEFAULT_BACKUP_MAX_AGE_HOURS
  const backupDir = house.paths.backupDir
  if (backupDir === null) {
    return { backupDir: null, maxAgeHours, sameDevice: null, latest: null, problem: null }
  }

  let sameDevice: boolean | null = null
  try {
    if (fs.statSync(backupDir).isDirectory()) sameDevice = sameDeviceAsHouse(backupDir, house)
  } catch {
    sameDevice = null
  }

  if (recordProblem(house.paths.record) !== null) {
    return { backupDir, maxAgeHours, sameDevice, latest: null, problem: 'record is not present' }
  }
  let agentId: string
  try {
    agentId = loadAgentManifest(house.paths.record).agentId
  } catch {
    return { backupDir, maxAgeHours, sameDevice, latest: null, problem: 'could not read agentId' }
  }
  if (!agentId || !SAFE_NAME_RE.test(agentId)) {
    return { backupDir, maxAgeHours, sameDevice, latest: null, problem: 'invalid agentId' }
  }

  const agentBackupDir = path.join(backupDir, agentId)
  const latestName = readLatestName(agentBackupDir)
  if (!latestName) {
    return { backupDir, maxAgeHours, sameDevice, latest: null, problem: null }
  }
  const manifest = readManifestFile(path.join(agentBackupDir, latestName))
  if (!manifest || manifest.agentId !== agentId) {
    return { backupDir, maxAgeHours, sameDevice, latest: null, problem: `LATEST points to ${latestName}, which has no valid ${BACKUP_MANIFEST_FILE}` }
  }

  const ageHours = Math.max(0, (nowMs - Date.parse(manifest.provedAt)) / 3_600_000)
  return {
    backupDir,
    maxAgeHours,
    sameDevice,
    latest: {
      set: latestName,
      provedAt: manifest.provedAt,
      ageHours,
      recordHead: manifest.recordHead,
      uncommittedCount: manifest.uncommittedCount,
    },
    problem: null,
  }
}

/**
 * Print a systemd service and nightly timer that run `backup` for this house. Prints text only
 * and installs nothing. Holds no secret.
 */
export function systemdBackupUnit(houseDir: string): string {
  const house = readHouse(houseDir)
  if (!/^\/[A-Za-z0-9._\/\-]+$/.test(house.dir)) {
    throw new HouseError('the house path must be absolute and use only letters, digits and . _ / - for a service file')
  }
  const lines = [
    '# sol27-backup.service',
    '[Unit]',
    `Description=sol27 nightly proven backup for the house at ${house.dir}`,
    '',
    '[Service]',
    'Type=oneshot',
    `User=${fs.statSync(house.dir).uid}`,
    `WorkingDirectory=${house.dir}`,
    `ExecStart=/usr/bin/env node ${house.dir}/${CURRENT_LINK}/runtime/scripts/house.ts backup --house=${house.dir} --by=systemd-timer`,
    '',
    '# sol27-backup.timer',
    '[Unit]',
    `Description=Run sol27 proven backup nightly for the house at ${house.dir}`,
    '',
    '[Timer]',
    'OnCalendar=*-*-* 03:30:00',
    'RandomizedDelaySec=15m',
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ]
  if (house.paths.backupDir === null) {
    lines.unshift(
      `# Note: set backupDir before enabling (npm run house -- set backupDir <path> --by=<name> --house=${house.dir})`,
      ''
    )
  }
  return lines.join('\n')
}
