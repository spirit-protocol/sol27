/**
 * A house on a host (`runtime/src/kernel/house.ts`).
 *
 * A long-running agent lives on one host for years while new versions of this code are installed
 * many times. The rule: **an install replaces code and nothing else.** Settings live in three
 * places, and no installed release folder is ever one of them:
 *
 *   - Secrets: `secrets.env` at the house root, mode 0600, written by the keeper by hand.
 *   - The agent's own switches (rhythm, capabilities, rooms, models): the record, committed.
 *   - Host facts (port, record path, stop grace, allowed origins, ...): `house.json` at the house
 *     root, changed one field at a time by `setHouseFact` (`npm run house -- set`).
 *
 * Layout:
 *
 *   <house>/
 *     releases/<commit>/   the kit's code, one folder per installed version
 *     current, previous    symlinks into releases/
 *     record/              the agent's record by default (house.json may point elsewhere)
 *     sealed/  keys/       mode 0700
 *     secrets.env          mode 0600
 *     house.json
 *     addons/              the owner's own additions (`addons.ts`); loaded only when house.json names them
 *     mcp.json, mcp/       tools from MCP servers (`mcp.ts`): which are allowed; the servers' own folders
 *     install-log.jsonl    one JSON line per event on this house
 *
 * In a house the process environment carries no settings: `enterHouse` refuses to start if the
 * environment already holds any name the house owns, and never reads a `.env.local`. A maker's key
 * that a shell exports for other programs is set aside, never used.
 *
 * `ENV_TABLE` below is the one list of every environment name the runtime reads, with its place.
 * A test reads the runtime sources and fails when a name has no place.
 *
 * This module touches the local file system and runs `git` on the local record only.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../../record/typed-path.mjs'
import { ADMIN_TOKEN_MIN_LENGTH, loadEnv, RECORD_DIR, ROOM_KEY_MIN_LENGTH } from './config.ts'
import { acquireFileLockSync } from './file-lock.ts'
import { findModel, makers } from './makers/index.ts'
import { placeReports, readTable } from './models.ts'
import { getStudioRoomIds, loadAgentManifest } from './protocol.ts'
import { isManifestTrackedPath } from './spirit-record.ts'

export const HOUSE_SCHEMA = 'sol27-house/1'
/** The one name the environment may carry in a house: where the house is. */
export const HOUSE_ENV = 'SOL27_HOUSE'
export const HOUSE_FILE = 'house.json'
/** Stands in a home from the first moment of a move into it to the last. While it does, nothing runs from there. */
export const UNFINISHED_MOVE = 'MOVE-NOT-FINISHED.txt'
export const unfinishedMove = (dir: string): string | null =>
  fs.existsSync(path.join(dir, UNFINISHED_MOVE))
    ? `The move into ${dir} was cut off, or is still going on: nothing runs from there. The old home was only read, and is as it was. If no move is running, delete that folder and move it in again.`
    : null
export const SECRETS_FILE = 'secrets.env'
export const INSTALL_LOG_FILE = 'install-log.jsonl'
export const RELEASES_DIR = 'releases'
export const CURRENT_LINK = 'current'
export const PREVIOUS_LINK = 'previous'
export const ADDONS_DIR = 'addons'
export const MCP_FILE = 'mcp.json'
/** Held around every read-change-write of house.json. */
export const HOUSE_LOCK_FILE = '.house.lock'
/** How long `set` waits for another `set` to finish. */
export const HOUSE_LOCK_WAIT_MS = 3_000

/** A refusal about a house. Its message never carries a secret value. */
export class HouseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HouseError'
  }
}

// ── The table ────────────────────────────────────────────────────────────────

export type FactKind =
  | 'host'
  | 'address'
  | 'port'
  | 'seconds'
  | 'path'
  | 'origins'
  | 'names'
  | 'url'
  | 'word'
  | 'count'
  | 'timezone'
  | 'hours'
  | 'flag'

export type FactValue = string | number | boolean | string[]

export interface HostFact {
  /** Field name in `house.json`. */
  field: string
  /** Environment name the runtime reads it from. */
  env: string
  /** Other environment names the runtime also reads for it (a house refuses these too). */
  aliases?: readonly string[]
  kind: FactKind
  /** Written by `initHouse`; a field with a default may not be removed. */
  default?: FactValue
  about: string
}

export const HOST_FACTS: readonly HostFact[] = Object.freeze([
  { field: 'host', env: 'SOL27_BRAIN_HOST', kind: 'host', default: '127.0.0.1', about: 'address the brain binds' },
  {
    field: 'port',
    env: 'SOL27_BRAIN_PORT',
    aliases: ['PORT'],
    kind: 'port',
    default: 2727,
    about: 'port the brain binds',
  },
  {
    field: 'stopGraceSec',
    env: 'SOL27_STOP_GRACE_SEC',
    kind: 'seconds',
    default: 150,
    about: 'seconds a stopping brain waits for requests in flight (the service stop timeout must be this + 5)',
  },
  { field: 'record', env: 'SOL27_RECORD_DIR', kind: 'path', default: 'record', about: "the agent's record" },
  { field: 'sealed', env: 'SOL27_SEALED_DIR', kind: 'path', default: 'sealed', about: 'sealed people' },
  { field: 'keys', env: 'SOL27_KEYS_DIR', kind: 'path', default: 'keys', about: 'keys for sealed people' },
  { field: 'turnReceiptsDir', env: 'SOL27_TURN_RECEIPTS_DIR', kind: 'path', about: 'no longer read; an older house.json may still hold it' },
  { field: 'corsOrigins', env: 'SOL27_CORS_ORIGINS', kind: 'origins', about: "origins allowed by CORS, added to the record's own" },
  { field: 'localModelUrl', env: 'SOL27_LOCAL_URL', kind: 'url', about: 'model server on this machine or network' },
  { field: 'localModel', env: 'SOL27_LOCAL_MODEL', kind: 'word', about: 'the model that server plays (its id: local:<name>)' },
  { field: 'trustedFront', env: 'SOL27_TRUSTED_FRONT', kind: 'address', about: 'address the https front calls from; only its word on who is calling is believed (none when not set)' },
  { field: 'publicRateLimit', env: 'SOL27_PUBLIC_RATE_LIMIT', kind: 'count', about: 'public chat calls per address per 10 minutes' },
  {
    field: 'publicGlobalRateLimit',
    env: 'SOL27_PUBLIC_GLOBAL_RATE_LIMIT',
    kind: 'count',
    about: 'public chat calls in all per 10 minutes',
  },
  { field: 'publicDailyMaxCalls', env: 'SOL27_PUBLIC_DAILY_MAX_CALLS', kind: 'count', about: 'public chat calls per UTC day' },
  { field: 'publicDailyMaxTokens', env: 'SOL27_PUBLIC_DAILY_MAX_TOKENS', kind: 'count', about: 'public chat tokens per UTC day' },
  { field: 'dailyMaxDollars', env: 'SOL27_DAILY_MAX_DOLLARS', kind: 'count', about: 'what all its models together may cost in a UTC day, in US dollars; then it rests until the next (no ceiling when not set)' },
  { field: 'timezone', env: 'SOL27_TIMEZONE', kind: 'timezone', about: 'time zone that dreaming is switched on with (default: UTC)' },
  { field: 'warmHours', env: 'SOL27_WARM_HOURS', kind: 'hours', about: 'no longer read; an older house.json may still hold it' },
  { field: 'compound', env: 'SOL27_COMPOUND', kind: 'flag', about: 'what is kept in the studio is open in every person\'s private room too (off when not set)' },
  { field: 'pictures', env: 'SOL27_PICTURES', kind: 'flag', about: 'in its private rooms it may see pictures: what people show it there, papers too, and those of its own works (off when not set)' },
  { field: 'instance', env: 'SOL27_INSTANCE', kind: 'word', about: 'instance name stamped on log lines (default: per process)' },
  {
    field: 'backupDir',
    env: 'SOL27_BACKUP_DIR',
    kind: 'path',
    about: 'folder holding proven backups (outside record, sealed, keys and releases)',
  },
  {
    field: 'backupMaxAgeHours',
    env: 'SOL27_BACKUP_MAX_AGE_HOURS',
    kind: 'count',
    about: 'hours a proven backup stays fresh for install (default: 26)',
  },
  { field: 'addons', env: 'SOL27_ADDONS', kind: 'names', about: 'the add-ons to load from addons/, with a comma between them' },
  { field: 'world', env: 'SOL27_WORLD', kind: 'url', about: 'the World its public place links to (npm run show -- --world=<address>)' },
  { field: 'talk', env: 'SOL27_TALK', kind: 'url', about: 'the page to talk in that its public place links to (npm run show -- --talk=<address>)' },
] satisfies HostFact[])

/** Secret names: `secrets.env` may hold these, room keys, and nothing else. Each maker of models names its own key. */
export const secretNames = (): string[] => [...makers().map((m) => m.key), 'SOL27_ADMIN_TOKEN', 'SOL27_STUDIO_KEY']
/** Any name with this prefix is a room key, and a secret. */
export const ROOM_KEY_PREFIX = 'SOL27_ROOM_KEY_'
/** A secret of an add-on, ADDON_<its name>_<name>, or of an MCP server, MCP_<its name>_<name>. */
const ADDED_SECRET_RE = /^(?:ADDON|MCP)_[A-Z][A-Z0-9]*_[A-Z0-9][A-Z0-9_]*$/

/** Names the runtime knows that a house does not take from `house.json` or `secrets.env`. */
export interface NotForAHouse {
  env: string
  reason: string
  /** True when a house refuses to start with this name in the environment. */
  refusedInHouse?: boolean
}

export const NOT_FOR_A_HOUSE: readonly NotForAHouse[] = Object.freeze([
  {
    env: 'SOL27_BUILD',
    reason: "names the code's build; in a house the release says its own build, so the environment may not",
    refusedInHouse: true,
  },
  { env: 'PATH', reason: "the operating system's own: where git, tar and systemctl are found by the house tools" },
  { env: 'HOME', reason: "the operating system's own: passed to the programs the house tools start" },
])

export type EnvPlace =
  | { place: 'host-fact'; fact: HostFact }
  | { place: 'secret' }
  | { place: 'house-pointer' }
  | { place: 'not-for-a-house'; reason: string }
  | { place: null }

/** Where an environment name belongs. `place: null` means nowhere: a name nobody has placed. */
export function placeOfEnv(name: string): EnvPlace {
  if (name === HOUSE_ENV) return { place: 'house-pointer' }
  const fact = HOST_FACTS.find((f) => f.env === name || (f.aliases ?? []).includes(name))
  if (fact) return { place: 'host-fact', fact }
  if (isSecretName(name)) return { place: 'secret' }
  const nfh = NOT_FOR_A_HOUSE.find((n) => n.env === name)
  if (nfh) return { place: 'not-for-a-house', reason: nfh.reason }
  return { place: null }
}

export function isSecretName(name: string): boolean {
  return secretNames().includes(name) || ADDED_SECRET_RE.test(name) || (name.startsWith(ROOM_KEY_PREFIX) && name.length > ROOM_KEY_PREFIX.length)
}

/** True when a house owns `name`, so the environment of a process in a house may not carry it. */
export function isHouseOwnedEnv(name: string): boolean {
  if (name === HOUSE_ENV) return false
  const p = placeOfEnv(name)
  if (p.place === 'host-fact' || p.place === 'secret') return true
  return NOT_FOR_A_HOUSE.some((n) => n.env === name && n.refusedInHouse)
}

function factByField(field: string): HostFact | undefined {
  return HOST_FACTS.find((f) => f.field === field)
}

function factForEnvName(name: string): HostFact | undefined {
  return HOST_FACTS.find((f) => f.env === name || (f.aliases ?? []).includes(name))
}

// ── Validation ──────────────────────────────────────────────────────────────

function isValidTimeZoneName(tz: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)*$/.test(tz)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function isSafeText(v: string): boolean {
  // No control characters (newline would break the environment and log lines).
  return !/[\u0000-\u001f\u007f]/.test(v)
}

/**
 * A URL in house.json may carry no credentials: no user or password, no query string, no fragment.
 * house.json is readable by others and each change is copied into install-log.jsonl.
 */
function urlProblem(name: string, value: unknown): string | null {
  const plain = `${name} must be an http or https URL`
  if (typeof value !== 'string' || !/^https?:\/\/[^\s,]+$/.test(value)) return plain
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return plain
  }
  if (u.username || u.password || value.includes('@') || value.includes('?') || value.includes('#')) {
    return (
      `${name} may not carry a user, password, query string or fragment; ` +
      'a key for the local model belongs in secrets.env as SOL27_LOCAL_API_KEY'
    )
  }
  return null
}

/** Why `value` is not a good value for `fact`, or null when it is. Never echoes the value. */
export function factProblem(fact: HostFact, value: unknown): string | null {
  const name = fact.field
  switch (fact.kind) {
    case 'host':
      return typeof value === 'string' && /^[A-Za-z0-9.:\-\[\]]{1,253}$/.test(value)
        ? null
        : `${name} must be a host name or address`
    case 'address':
      return typeof value === 'string' && /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]*:[0-9a-f:.]*)$/i.test(value) ? null : `${name} must be one IP address, such as 127.0.0.1`
    case 'port':
      return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535
        ? null
        : `${name} must be a whole number from 1 to 65535`
    case 'seconds':
      return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 86_400
        ? null
        : `${name} must be a whole number of seconds from 0 to 86400`
    case 'count':
      return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 1_000_000_000
        ? null
        : `${name} must be a whole number of at least 1`
    case 'path':
      // A URL is not a path (and could carry a user and password into house.json).
      return typeof value === 'string' && value.trim() !== '' && value === value.trim() && isSafeText(value) && !value.includes('://')
        ? null
        : `${name} must be a path (absolute, or relative to the house), not a URL`
    case 'origins':
      if (!Array.isArray(value) || value.length === 0) return `${name} must be a non-empty list of origins`
      for (const o of value) {
        if (typeof o !== 'string' || !(o === '*' || /^https?:\/\/[A-Za-z0-9.\-]+(?::\d{1,5})?$/.test(o))) {
          return `${name} must hold origins such as https://example.org (scheme, host and optional port only), or *`
        }
      }
      return null
    case 'names':
      return Array.isArray(value) && new Set(value).size === value.length && value.every((n) => typeof n === 'string' && /^[a-z][a-z0-9]{0,39}$/.test(n))
        ? null
        : `${name} must be a list of names, each once, of lower-case letters and digits`
    case 'url':
      return urlProblem(name, value)
    case 'word':
      // No @: a word may not take the user@host shape of a credential.
      return typeof value === 'string' && /^[A-Za-z0-9._:\/+\-]{1,200}$/.test(value)
        ? null
        : `${name} must be one word (letters, digits and . _ : / + -)`
    case 'timezone':
      return typeof value === 'string' && isValidTimeZoneName(value)
        ? null
        : `${name} must be an IANA time zone name such as UTC or Europe/Paris`
    case 'hours': {
      const m = typeof value === 'string' ? value.match(/^(\d{1,2})-(\d{1,2})$/) : null
      return m && Number(m[1]) <= 24 && Number(m[2]) <= 24 ? null : `${name} must be HH-HH, such as 09-20`
    }
    case 'flag':
      return typeof value === 'boolean' ? null : `${name} must be true or false`
  }
}

/** Parse a value typed on the command line for `fact`. Throws a HouseError that never echoes it. */
export function parseFactValue(fact: HostFact, raw: string): FactValue {
  let value: FactValue
  switch (fact.kind) {
    case 'port':
    case 'seconds':
    case 'count':
      value = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
      break
    case 'flag':
      if (/^(true|1|on|yes)$/i.test(raw.trim())) value = true
      else if (/^(false|0|off|no)$/i.test(raw.trim())) value = false
      else value = raw
      break
    case 'origins':
    case 'names':
      value = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      break
    default:
      value = raw.trim()
  }
  const problem = factProblem(fact, value)
  if (problem) throw new HouseError(problem)
  return value
}

/** The environment string the runtime reads for `fact`. */
function factToEnv(fact: HostFact, value: FactValue, houseDir: string): string {
  switch (fact.kind) {
    case 'path':
      return typedPath(value as string, houseDir)
    case 'origins':
    case 'names':
      return (value as string[]).join(',')
    case 'flag':
      return value ? '1' : '0'
    default:
      return String(value)
  }
}

// ── house.json ──────────────────────────────────────────────────────────────

export type HouseFacts = Record<string, FactValue>

export interface HouseView {
  dir: string
  schema: string
  /** Fields set in `house.json` (as written). */
  facts: HouseFacts
  /** Absolute paths of the path facts that are set. */
  paths: { record: string; sealed: string; keys: string; turnReceiptsDir: string | null; backupDir: string | null }
  /** Where `current` and `previous` point (absolute), or null when absent. */
  current: string | null
  previous: string | null
}

function houseJsonPath(houseDir: string): string {
  return path.join(houseDir, HOUSE_FILE)
}

function secretsPath(houseDir: string): string {
  return path.join(houseDir, SECRETS_FILE)
}

/** Check a parsed `house.json`; return the facts or throw a HouseError. Never echoes a value. */
export function validateHouseJson(raw: unknown, houseDir: string): HouseFacts {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HouseError(`${HOUSE_FILE} must hold a JSON object`)
  const obj = raw as Record<string, unknown>
  if (obj.schema !== HOUSE_SCHEMA) throw new HouseError(`${HOUSE_FILE} must say "schema": "${HOUSE_SCHEMA}"`)
  const facts: HouseFacts = {}
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'schema') continue
    const fact = factByField(key)
    if (!fact) throw new HouseError(unknownFieldMessage(key))
    const problem = factProblem(fact, value)
    if (problem) throw new HouseError(`${HOUSE_FILE}: ${problem}`)
    facts[key] = value as FactValue
  }
  for (const fact of HOST_FACTS) {
    if (fact.default !== undefined && facts[fact.field] === undefined) {
      throw new HouseError(`${HOUSE_FILE} is missing "${fact.field}"`)
    }
  }
  checkPathsOutsideReleases(houseDir, facts)
  return facts
}

/** True when `key` names a secret, as written or in camelCase (`adminToken`), or looks like one. */
function looksLikeSecret(key: string): boolean {
  const snake = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
  return (
    isSecretName(key) ||
    isSecretName(snake) ||
    isSecretName(`SOL27_${snake}`) ||
    /(key|token|secret|password)/i.test(key)
  )
}

function unknownFieldMessage(key: string): string {
  if (looksLikeSecret(key)) {
    return `"${key}" is a secret: it belongs in ${SECRETS_FILE} (mode 0600), never in ${HOUSE_FILE}`
  }
  const byEnv = factForEnvName(key)
  if (byEnv) return `"${key}" is not a field of ${HOUSE_FILE}; the field for it is "${byEnv.field}"`
  return `"${key}" is not a field of ${HOUSE_FILE} (fields: ${HOST_FACTS.map((f) => f.field).join(', ')})`
}

/**
 * The separations a house promises, checked on lexical and real paths (through symlinks, including
 * a path that does not exist yet below a symlink): no path fact inside `releases/`, `current` or
 * `previous` (nor holding one of them); `keys` outside `record` and `sealed`; `record` and `sealed`
 * not inside each other.
 */
function checkPathsOutsideReleases(houseDir: string, facts: HouseFacts): void {
  const absHouse = path.resolve(houseDir)
  const forms = (p: string) => [...new Set([p, realThroughAncestors(p)])]
  const codeDirs = [RELEASES_DIR, CURRENT_LINK, PREVIOUS_LINK, ADDONS_DIR].map((d) => ({
    name: d,
    forms: forms(path.join(absHouse, d)),
  }))
  const at: Record<string, string[]> = {}
  for (const fact of HOST_FACTS) {
    if (fact.kind !== 'path' || facts[fact.field] === undefined) continue
    const mine = forms(typedPath(facts[fact.field] as string, absHouse))
    at[fact.field] = mine
    for (const code of codeDirs) {
      if (mine.some((p) => code.forms.some((c) => isInside(p, c)))) {
        throw new HouseError(`${HOUSE_FILE}: ${fact.field} may not point into the code (${code.name}/); code folders hold no settings`)
      }
      if (mine.some((p) => code.forms.some((c) => isInside(c, p)))) {
        throw new HouseError(`${HOUSE_FILE}: ${fact.field} may not hold the code (${code.name}/)`)
      }
    }
  }
  const apart = (a: string, b: string) =>
    !at[a] || !at[b] || !at[a].some((x) => at[b].some((y) => isInside(x, y) || isInside(y, x)))
  for (const [a, b] of [
    ['keys', 'record'],
    ['keys', 'sealed'],
    ['record', 'sealed'],
    ['backupDir', 'record'],
    ['backupDir', 'sealed'],
    ['backupDir', 'keys'],
  ]) {
    if (!apart(a, b)) throw new HouseError(`${HOUSE_FILE}: ${a} and ${b} must not be the same folder or inside each other`)
  }
}

/**
 * Why `candidateDir` may not be used as a backup folder for `house`, or null when it is outside
 * the house's own folders (`record`, `sealed`, `keys`, `releases`, `current`, `previous`, `addons`) and
 * does not hold any of them, nor lies in a checkout of this program. Checked on both lexical and real paths (through symlinks).
 */
export function backupDirProblem(house: HouseView, candidateDir: string): string | null {
  const forms = (p: string) => [...new Set([path.resolve(p), realThroughAncestors(p)])]
  const mine = forms(candidateDir)
  for (const d of [RELEASES_DIR, CURRENT_LINK, PREVIOUS_LINK, ADDONS_DIR]) {
    const codeForms = forms(path.join(house.dir, d))
    if (mine.some((p) => codeForms.some((c) => isInside(p, c)))) {
      return `backupDir may not point into the code (${d}/)`
    }
    if (mine.some((p) => codeForms.some((c) => isInside(c, p)))) {
      return `backupDir may not hold the code (${d}/)`
    }
  }
  for (const [name, target] of [
    ['record', house.paths.record],
    ['sealed', house.paths.sealed],
    ['keys', house.paths.keys],
  ] as const) {
    const other = forms(target)
    if (mine.some((x) => other.some((y) => isInside(x, y) || isInside(y, x)))) {
      return `backupDir and ${name} must not be the same folder or inside each other`
    }
  }
  return inTheProgram(candidateDir)
}

/** True when `child` is `parent` or below it. A name such as `..archive` is below, not outside. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  if (rel === '') return true
  if (path.isAbsolute(rel)) return false
  return !(rel === '..' || rel.startsWith(`..${path.sep}`))
}

/**
 * The real path of `p`, resolved through the real path of its nearest existing ancestor, so a path
 * that does not exist yet below a symlink still lands where the symlink points. A dangling symlink
 * on the way is followed by its target.
 */
export function realThroughAncestors(p: string): string {
  let cur = path.resolve(p)
  const tail: string[] = []
  // Only symlink hops are counted (a loop of links must end); climbing to a parent always ends at the root.
  for (let links = 0; links < 64; ) {
    try {
      return path.join(fs.realpathSync(cur), ...tail)
    } catch {
      // not there (or a dangling link): look closer
    }
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur))
        links += 1
        continue
      }
    } catch {
      // does not exist at all
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    tail.unshift(path.basename(cur))
    cur = parent
  }
  return path.join(cur, ...tail)
}

/** Why nothing private may be kept at `dir`, or null: a push from a checkout of this program publishes what lies in it. */
export function inTheProgram(dir: string): string | null {
  for (let up = realThroughAncestors(dir); ; up = path.dirname(up)) {
    if (fs.existsSync(path.join(up, '.git')) && fs.existsSync(path.join(up, 'runtime/src/kernel/house.ts'))) {
      return `${dir} lies in the checkout of this program (${up}), and a push from there would publish what is private. Choose a folder outside it.`
    }
    if (path.dirname(up) === up) return null
  }
}

function readLinkTarget(houseDir: string, name: string): string | null {
  const p = path.join(houseDir, name)
  let st: fs.Stats
  try {
    st = fs.lstatSync(p)
  } catch {
    return null
  }
  if (!st.isSymbolicLink()) throw new HouseError(`${name} must be a symlink into ${RELEASES_DIR}/`)
  return path.resolve(houseDir, fs.readlinkSync(p))
}

/** Read and check `house.json`; resolve paths and the two code links. */
export function readHouse(houseDir: string): HouseView {
  const dir = path.resolve(houseDir)
  const file = houseJsonPath(dir)
  const unfinished = unfinishedMove(dir)
  if (unfinished) throw new HouseError(unfinished)
  if (!fs.existsSync(file)) throw new HouseError(`No house at ${dir} (no ${HOUSE_FILE}); run: npm run house -- init --house=${dir}`)
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new HouseError(`${HOUSE_FILE} is not valid JSON`)
  }
  const facts = validateHouseJson(raw, dir)
  const at = (field: string) => (facts[field] === undefined ? null : typedPath(facts[field] as string, dir))
  return {
    dir,
    schema: HOUSE_SCHEMA,
    facts,
    paths: {
      record: at('record') as string,
      sealed: at('sealed') as string,
      keys: at('keys') as string,
      turnReceiptsDir: at('turnReceiptsDir'),
      backupDir: at('backupDir'),
    },
    current: readLinkTarget(dir, CURRENT_LINK),
    previous: readLinkTarget(dir, PREVIOUS_LINK),
  }
}

function serializeHouse(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`
}

/** Write `file` through a temporary file in the same folder and a rename. */
export function writeFileAtomic(file: string, data: string, mode: number): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  const fd = fs.openSync(tmp, 'wx', mode)
  try {
    fs.writeFileSync(fd, data) // writes it all (loops on short writes)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

export interface HouseLogEntry {
  event: string
  at: string
  [k: string]: unknown
}

/** Append one event line to `install-log.jsonl` (stamped with `at` when not given). */
export function appendHouseLog(houseDir: string, entry: { event: string; [k: string]: unknown }): HouseLogEntry {
  const line: HouseLogEntry = { ...entry, at: typeof entry.at === 'string' ? entry.at : new Date().toISOString() }
  fs.appendFileSync(path.join(houseDir, INSTALL_LOG_FILE), `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o644 })
  return line
}

export interface InitHouseOptions {
  /** Record path written into house.json (absolute, or relative to the house). Default `record`. */
  record?: string
}

export interface InitHouseResult {
  dir: string
  created: string[]
}

/**
 * Lay out a new house. Refuses a folder that already holds a house (or any of its files).
 * Never creates, moves or writes a record.
 */
export function initHouse(houseDir: string, opts: InitHouseOptions = {}): InitHouseResult {
  const dir = path.resolve(houseDir)
  const owned = [HOUSE_FILE, SECRETS_FILE, INSTALL_LOG_FILE, RELEASES_DIR, CURRENT_LINK, PREVIOUS_LINK, 'sealed', 'keys']
  const found = owned.filter((name) => {
    try {
      fs.lstatSync(path.join(dir, name))
      return true
    } catch {
      return false
    }
  })
  if (found.length > 0) {
    throw new HouseError(`${dir} already holds a house (found: ${found.join(', ')}); init refuses to run twice`)
  }
  const facts: Record<string, unknown> = { schema: HOUSE_SCHEMA }
  for (const fact of HOST_FACTS) if (fact.default !== undefined) facts[fact.field] = fact.default
  if (opts.record !== undefined) {
    const recordFact = factByField('record') as HostFact
    const problem = factProblem(recordFact, opts.record)
    if (problem) throw new HouseError(problem)
    facts.record = opts.record
  }
  // Check before anything is written.
  validateHouseJson(facts, dir)
  const open = inTheProgram(dir) ?? inTheProgram(typedPath(facts.record as string, dir))
  if (open) throw new HouseError(open)

  // A house folder this command makes is closed to other users of the host (house.json and the log
  // name the keeper and the paths). A folder that was already there keeps the mode its owner gave it.
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  const created: string[] = []
  fs.mkdirSync(path.join(dir, RELEASES_DIR), { mode: 0o755 })
  created.push(`${RELEASES_DIR}/`)
  for (const sub of ['sealed', 'keys']) {
    const p = path.join(dir, sub)
    fs.mkdirSync(p, { mode: 0o700 })
    fs.chmodSync(p, 0o700)
    created.push(`${sub}/`)
  }
  const secretsFd = fs.openSync(secretsPath(dir), 'wx', 0o600)
  fs.closeSync(secretsFd)
  fs.chmodSync(secretsPath(dir), 0o600)
  created.push(SECRETS_FILE)
  writeFileAtomic(houseJsonPath(dir), serializeHouse(facts), 0o644)
  created.push(HOUSE_FILE)
  fs.closeSync(fs.openSync(path.join(dir, INSTALL_LOG_FILE), 'wx', 0o644))
  created.push(INSTALL_LOG_FILE)
  return { dir, created }
}

export interface SetHouseFactResult {
  field: string
  old: FactValue | null
  new: FactValue | null
  log: HouseLogEntry
}

/**
 * Change one host fact: validate, write `house.json` through a temporary file and a rename, then
 * append one `setting` line to `install-log.jsonl`. `value` null removes a field that has no default.
 * `value` may be a string from a command line (parsed for the field) or an already typed value.
 */
export function setHouseFact(houseDir: string, field: string, value: FactValue | null, by: string): SetHouseFactResult {
  const dir = path.resolve(houseDir)
  const who = typeof by === 'string' ? by.trim() : ''
  if (!who) throw new HouseError('set requires who is making the change (--by=<name>)')
  if (!isSafeText(who) || who.length > 200) throw new HouseError('--by must be one line of at most 200 characters')
  const fact = factByField(field)
  if (!fact) throw new HouseError(unknownFieldMessage(field))
  readHouse(dir) // a house must be there before its lock is taken
  // The name is written to install-log.jsonl, which others can read.
  if (holdsASecretValue(dir, who)) throw new HouseError(`--by holds a value from ${SECRETS_FILE}; give a name`)
  const lock = acquireFileLockSync(path.join(dir, HOUSE_LOCK_FILE), HOUSE_LOCK_WAIT_MS)
  if (!lock) {
    throw new HouseError(`another change to ${HOUSE_FILE} is in progress (${HOUSE_LOCK_FILE} is held); nothing was changed, try again`)
  }
  try {
    return setHouseFactLocked(dir, fact, field, value, who)
  } finally {
    lock.release()
  }
}

function setHouseFactLocked(dir: string, fact: HostFact, field: string, value: FactValue | null, who: string): SetHouseFactResult {
  const current = readHouse(dir)
  const raw = JSON.parse(fs.readFileSync(houseJsonPath(dir), 'utf8')) as Record<string, unknown>
  const old = (raw[field] as FactValue | undefined) ?? null
  let next: FactValue | null
  if (value === null) {
    if (fact.default !== undefined) throw new HouseError(`${field} may not be removed; set another value instead`)
    next = null
  } else if (typeof value === 'string') {
    next = parseFactValue(fact, value)
  } else {
    const problem = factProblem(fact, value)
    if (problem) throw new HouseError(problem)
    next = value
  }
  // Keep key order and every other value as it was; change exactly one field.
  const out: Record<string, unknown> = {}
  let placed = false
  for (const [k, v] of Object.entries(raw)) {
    if (k === field) {
      placed = true
      if (next !== null) out[k] = next
    } else {
      out[k] = v
    }
  }
  if (!placed && next !== null) out[field] = next
  validateHouseJson(out, current.dir)
  const open = fact.kind === 'path' && next !== null ? inTheProgram(typedPath(next as string, dir)) : null
  if (open) throw new HouseError(open)
  if (next !== null && holdsASecretValue(dir, next)) {
    throw new HouseError(`the value for ${field} holds a value from ${SECRETS_FILE}; secrets never go in ${HOUSE_FILE}`)
  }
  writeFileAtomic(houseJsonPath(dir), serializeHouse(out), 0o644)
  // The log line follows the change it records; if it cannot be written, say so plainly.
  let log: HouseLogEntry
  try {
    log = appendHouseLog(dir, { event: 'setting', field, old, new: next, by: who })
  } catch {
    throw new HouseError(`${field} WAS changed in ${HOUSE_FILE}, but its line in ${INSTALL_LOG_FILE} could not be written; add it by hand`)
  }
  return { field, old, new: next, log }
}

/** True when `value` contains any secret value (8 characters or more) present in secrets.env. */
export function holdsASecretValue(houseDir: string, value: FactValue): boolean {
  let secrets: Map<string, string>
  try {
    secrets = readSecrets(houseDir)
  } catch {
    // Unreadable: the value cannot be checked, so nothing is written.
    throw new HouseError(`${SECRETS_FILE} cannot be read, so the value cannot be checked against it; nothing was changed. Mend ${SECRETS_FILE} first`)
  }
  const text = Array.isArray(value) ? value.join('\n') : String(value)
  for (const raw of secrets.values()) {
    // The value as written and as a reader would use it (trimmed): either one in the text is a leak.
    for (const v of new Set([raw, raw.trim()])) if (v.length >= 8 && text.includes(v)) return true
  }
  return false
}

// ── secrets.env ─────────────────────────────────────────────────────────────

/**
 * Parse `secrets.env`. Refuses a file group or others can read (`chmod 600`), a host-fact name,
 * and any name that is not a secret. Errors name lines and names, never values.
 */
export function readSecrets(houseDir: string): Map<string, string> {
  const file = secretsPath(path.resolve(houseDir))
  let st: fs.Stats
  try {
    st = fs.statSync(file)
  } catch {
    throw new HouseError(`No ${SECRETS_FILE} in the house; create it empty with mode 0600`)
  }
  if (!st.isFile()) throw new HouseError(`${SECRETS_FILE} must be a file`)
  if ((st.mode & 0o077) !== 0) {
    throw new HouseError(
      `${SECRETS_FILE} can be read or written by group or others (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${file}`
    )
  }
  const out = new Map<string, string>()
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  lines.forEach((line, i) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    const where = `${SECRETS_FILE} line ${i + 1}`
    const eq = trimmed.indexOf('=')
    if (eq < 1) throw new HouseError(`${where}: expected NAME=value`)
    const name = trimmed.slice(0, eq).trim()
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new HouseError(`${where}: a name is upper-case letters, digits and _`)
    const fact = factForEnvName(name)
    if (fact) throw new HouseError(`${where}: ${name} is a host fact: it belongs in ${HOUSE_FILE} as "${fact.field}"`)
    if (!isSecretName(name)) {
      throw new HouseError(
        `${where}: ${name} is not a secret this runtime reads (secrets: ${secretNames().join(', ')}, ${ROOM_KEY_PREFIX}<ROOM>, ADDON_<ADD-ON>_<NAME>, MCP_<SERVER>_<NAME>)`
      )
    }
    if (out.has(name)) throw new HouseError(`${where}: ${name} is given twice`)
    let val = trimmed.slice(eq + 1).trim()
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1)
    }
    out.set(name, val)
  })
  return out
}

export interface SecretNeed {
  /** The secret to set. */
  name: string
  /** Any one of these present satisfies the need. */
  anyOf: string[]
  why: string
}

/**
 * The secrets this agent needs, from the record's chosen models and rooms: the maker's key for
 * the model of each active place, and a key for each private room (or the admin token, which opens every room).
 */
export function requiredSecretNames(recordDir: string): SecretNeed[] {
  const needs: SecretNeed[] = []
  const seen = new Set<string>()
  for (const { place, model } of placeReports(recordDir, readTable(recordDir).table)) {
    const maker = model ? findModel(model)?.maker : undefined
    if (!maker || maker.keyOptional || seen.has(maker.key)) continue
    seen.add(maker.key)
    needs.push({ name: maker.key, anyOf: [maker.key], why: `the model of ${place} (${model})` })
  }
  for (const room of getStudioRoomIds(loadAgentManifest(recordDir))) {
    const key = `${ROOM_KEY_PREFIX}${room.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`
    if (seen.has(key)) continue
    seen.add(key)
    const anyOf = room === 'studio' ? [key, 'SOL27_STUDIO_KEY', 'SOL27_ADMIN_TOKEN'] : [key, 'SOL27_ADMIN_TOKEN']
    needs.push({ name: key, anyOf, why: `the private room "${room}"` })
  }
  return needs
}

/** Needs from `requiredSecretNames` that nothing in `secrets.env` satisfies. */
export function missingSecrets(houseDir: string): SecretNeed[] {
  const house = readHouse(houseDir)
  const present = readSecrets(house.dir)
  const usable = (name: string) => present.has(name) && secretUsable(name, present.get(name) as string)
  return requiredSecretNames(house.paths.record).filter((need) => !need.anyOf.some(usable))
}

/**
 * True when `secrets.env` holds no usable `SOL27_ADMIN_TOKEN`. A room key can stand in for it at a
 * room's door, but `install` and `check` always need the token itself to ask `/health`.
 */
export function adminTokenMissing(houseDir: string): boolean {
  const v = readSecrets(readHouse(houseDir).dir).get('SOL27_ADMIN_TOKEN')
  return v === undefined || !secretUsable('SOL27_ADMIN_TOKEN', v)
}

/** What `status` and `restore` say when the admin token is missing. Names only. */
export const ADMIN_TOKEN_NEED =
  `SOL27_ADMIN_TOKEN (at least ${ADMIN_TOKEN_MIN_LENGTH} characters). install and check cannot run without it; it also opens every private room`

/** The shortest value the doors accept for `name` (1 for a provider key). */
export function secretMinLength(name: string): number {
  if (name === 'SOL27_ADMIN_TOKEN') return ADMIN_TOKEN_MIN_LENGTH
  if (name === 'SOL27_STUDIO_KEY' || name.startsWith(ROOM_KEY_PREFIX)) return ROOM_KEY_MIN_LENGTH
  return 1
}

/** Whether the doors would accept `value` for `name` (trimmed, as they read it). */
export function secretUsable(name: string, value: string): boolean {
  return value.trim().length >= secretMinLength(name)
}

// ── Entering a house ────────────────────────────────────────────────────────

export interface EnteredHouse {
  house: HouseView
  /** Names set from house.json and secrets.env (names only). */
  set: string[]
}

/**
 * Run this process inside a house: refuse if the environment already carries any name the house
 * owns (listing names, never values), then set `process.env` from `house.json` and `secrets.env`.
 * No `.env.local` is read. Many people export a maker's key in their shell: that one is taken out
 * of the environment instead, and so is a name an add-on or an MCP server could have, so that only what
 * is in `secrets.env` can be used.
 */
export function enterHouse(houseDir: string, env: NodeJS.ProcessEnv = process.env): EnteredHouse {
  const dir = path.resolve(houseDir)
  // Other programs name things MCP_... as well (a coding assistant does so in every shell it opens).
  for (const name of Object.keys(env)) if (ADDED_SECRET_RE.test(name)) delete env[name]
  const aside = [...new Set(makers().map((m) => m.key))].filter((name) => env[name] !== undefined)
  const carried = Object.keys(env)
    .filter((name) => isHouseOwnedEnv(name) && !aside.includes(name))
    .sort()
  if (carried.length > 0) {
    throw new HouseError(
      `Refusing to start in the house at ${dir}: the environment carries ${carried.join(', ')}. ` +
        `In a house the environment carries no settings: host facts go in ${HOUSE_FILE}, secrets in ${SECRETS_FILE}. ` +
        'Remove them from the service file or shell.'
    )
  }
  const pointer = env[HOUSE_ENV]
  if (pointer && path.resolve(pointer) !== dir) {
    throw new HouseError(`${HOUSE_ENV} names another house than --house; give one`)
  }
  const house = readHouse(dir)
  const secrets = readSecrets(dir)
  for (const name of aside) {
    delete env[name]
    if (!secrets.has(name)) console.error(`${name} in your shell is not used: this agent uses only the keys in ${path.join(dir, SECRETS_FILE)}.`)
  }
  const set: string[] = []
  for (const fact of HOST_FACTS) {
    const value = house.facts[fact.field]
    if (value === undefined) continue
    env[fact.env] = factToEnv(fact, value, dir)
    set.push(fact.env)
  }
  for (const [name, value] of secrets) {
    env[name] = value
    set.push(name)
  }
  env[HOUSE_ENV] = dir
  return { house, set }
}

/** The house this process was asked to run in: `--house=<dir>` (or `--house <dir>`), else `SOL27_HOUSE`. */
export function houseDirFromArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--house=')) {
      const v = a.slice('--house='.length)
      if (!v.trim()) throw new HouseError('--house needs a folder')
      return exactHousePath(v, '--house')
    }
    if (a === '--house') {
      const v = argv[i + 1] ?? ''
      if (!v.trim() || v.startsWith('--')) throw new HouseError('--house needs a folder')
      return exactHousePath(v, '--house')
    }
  }
  const fromEnv = env[HOUSE_ENV] ?? ''
  return fromEnv.trim() ? exactHousePath(fromEnv, HOUSE_ENV) : null
}

/**
 * A house path is used exactly as given. One with a space at its start or end is refused rather than
 * trimmed: trimming would quietly name a different folder, and that folder may be another house.
 */
function exactHousePath(v: string, from: string): string {
  if (v !== v.trim()) throw new HouseError(`${from} has a space at its start or end; name the house folder exactly`)
  return typedPath(v)
}

/** `argv` without `--house=<dir>` / `--house <dir>`, for a command that reads positional words. */
export function withoutHouseArgs(argv: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--house=')) continue
    if (argv[i] === '--house') {
      i++
      continue
    }
    out.push(argv[i])
  }
  return out
}

/**
 * Why the record at `recordDir` cannot be run from, or null when it can: the folder must exist and
 * hold a readable `agent.json`. Without this, a mistyped path or an unmounted volume would start a
 * default agent and write a private turn into the wrong place.
 */
export function recordProblem(recordDir: string): string | null {
  let st: fs.Stats
  try {
    st = fs.statSync(recordDir)
  } catch {
    return `no record at ${recordDir} (the folder is not there; is the path right and the volume mounted?)`
  }
  if (!st.isDirectory()) return `the record path ${recordDir} is not a folder`
  const manifest = path.join(recordDir, 'agent.json')
  let text: string
  try {
    text = fs.readFileSync(manifest, 'utf8')
  } catch {
    return `no readable agent.json in the record at ${recordDir}`
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
  } catch {
    return `agent.json in the record at ${recordDir} is not a JSON object`
  }
  return null
}

/** Command-line flags that would point a process in a house at another record. */
export const HOUSE_PATH_FLAGS: readonly string[] = Object.freeze(['--record', '--sealed', '--keys'])

export type StartSettings = { mode: 'house'; house: HouseView; set: string[]; addons: import('./addons.ts').Addons | null } | { mode: 'plain' }

/**
 * What every entry point calls once at start-up, in place of `loadEnv()`. In a house (`--house` or
 * `SOL27_HOUSE`): enter it, read no `.env.local`, and refuse unless the record is there
 * (`recordProblem`; `requireRecord: false` skips that, for a command that does not run the agent).
 * Then the add-ons house.json names are loaded: here and nowhere else, so every command has the same ones.
 * Otherwise: `loadEnv()` as before, unless `dotenv: false` (for a script that never read `.env.local`).
 */
export async function startSettings(
  argv: readonly string[] = process.argv.slice(2),
  opts: { dotenv?: boolean; requireRecord?: boolean } = {}
): Promise<StartSettings> {
  const dir = houseDirFromArgs(argv)
  if (dir) {
    const flags = argv.filter((a) => HOUSE_PATH_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)))
    if (flags.length > 0) {
      const names = [...new Set(flags.map((a) => a.split('=')[0]))].join(', ')
      throw new HouseError(
        `Refusing ${names} in a house: the house's record, sealed and keys folders are in ${HOUSE_FILE} ` +
          '(change them with npm run house -- set); this house\'s keys are not used on another record'
      )
    }
    const house = readHouse(dir)
    if (opts.requireRecord !== false) {
      const problem = recordProblem(house.paths.record)
      if (problem) throw new HouseError(`Refusing to start in the house at ${house.dir}: ${problem}`)
    }
    const entered = enterHouse(dir)
    // Checked again on the settings actually entered (a `set record` may have landed in between).
    if (opts.requireRecord !== false) {
      const problem = recordProblem(entered.house.paths.record)
      if (problem) throw new HouseError(`Refusing to start in the house at ${entered.house.dir}: ${problem}`)
    }
    const names = (entered.house.facts.addons ?? []) as string[]
    const load = names.length > 0 && opts.requireRecord !== false
    const addons = load ? await (await import('./addons.ts')).loadAddons(entered.house, names) : null
    return { mode: 'house', house: entered.house, set: entered.set, addons }
  }
  if (opts.dotenv !== false) loadEnv()
  const unfinished = unfinishedMove(path.dirname(realThroughAncestors(typedPath(argv.find((a) => a.startsWith('--record='))?.slice(9) || RECORD_DIR))))
  if (unfinished) throw new HouseError(unfinished)
  // Never begin with nobody: a talk would be written into whatever folder this was started from.
  const named = process.env.SOL27_RECORD_DIR || argv.some((a) => a === '--record' || a.startsWith('--record='))
  if (opts.requireRecord !== false && !named && recordProblem(RECORD_DIR)) {
    throw new HouseError(`Which agent? Say where its home is, once in each terminal: export ${HOUSE_ENV}=<home>   (or add --house=<home>)`)
  }
  return { mode: 'plain' }
}

/** The tools of its MCP servers, for a process that runs turns. Nothing is loaded without a mcp.json. */
export async function startMcp(settings: StartSettings): Promise<import('./mcp.ts').McpTools | null> {
  if (settings.mode !== 'house' || !fs.existsSync(path.join(settings.house.dir, MCP_FILE))) return null
  return new (await import('./mcp.ts')).McpTools(settings.house)
}

// ── Fingerprint ─────────────────────────────────────────────────────────────

export interface HouseFingerprint {
  houseJson: string
  secrets: string | null
  recordHead: string | null
  /**
   * Uncommitted record files that the record format hashes (`isManifestTrackedPath`), plus a changed
   * `MANIFEST.json`; untracked files count. Run-time files (`.cache/`, ...) do not. Null when the
   * record is not a Git repository or git could not answer.
   */
  recordUncommitted: number | null
}

function sha256File(file: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

function gitIn(dir: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: houseChildEnv(),
    })
  } catch {
    return null
  }
}

/**
 * The environment every program the house tools start gets: where programs are found, the home
 * folder, and nothing else from the caller's shell (no settings, no secrets, no Git pointers). Git
 * is told never to fetch: a checkout with objects missing is refused, not filled in from a network.
 */
export function houseChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    LANG: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
  }
  if (process.env.HOME) env.HOME = process.env.HOME
  return env
}

/** The only programs the house tools start. */
export const HOUSE_PROGRAMS = Object.freeze(['git', 'tar', 'node', 'systemctl'] as const)
export type HouseProgram = (typeof HOUSE_PROGRAMS)[number]

export interface ProcessResult {
  /** Exit code; null when the program could not be started or was killed. */
  code: number | null
  stdout: string
  stderr: string
}

/** Starts one of `HOUSE_PROGRAMS` with an argument list (never a shell). */
export type ProcessStarter = (
  program: HouseProgram,
  args: readonly string[],
  opts?: { cwd?: string; timeoutMs?: number }
) => Promise<ProcessResult>

/** The real process starter: `execFile`, no shell, programs from `HOUSE_PROGRAMS` only. */
export const defaultProcessStarter: ProcessStarter = (program, args, opts = {}) => {
  if (!(HOUSE_PROGRAMS as readonly string[]).includes(program)) {
    return Promise.reject(new Error(`the house tools do not start ${String(program)}`))
  }
  const file = program === 'node' ? process.execPath : program
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { cwd: opts.cwd, env: houseChildEnv(), timeout: opts.timeoutMs ?? 120_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        let code: number | null = 0
        if (err) {
          const c = (err as NodeJS.ErrnoException & { code?: unknown }).code
          code = typeof c === 'number' ? c : null
        }
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    )
  })
}

/**
 * What an install must not change: the two settings files and the record. Independent of
 * `releases/`, `current` and `previous`.
 */
export function houseFingerprint(houseDir: string): HouseFingerprint {
  const house = readHouse(houseDir)
  const recordDir = house.paths.record
  const isRepo = fs.existsSync(path.join(recordDir, '.git'))
  const head = isRepo ? gitIn(recordDir, ['rev-parse', 'HEAD']) : null
  // As the record health mirror counts them (record-health.ts readGitFacts): -z, no renames.
  const status = isRepo ? gitIn(recordDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']) : null
  let uncommitted: number | null = null
  if (status !== null) {
    uncommitted = 0
    for (const item of status.split('\0')) {
      if (item.length < 4) continue
      const rel = item.slice(3)
      if (isManifestTrackedPath(rel) || rel === 'MANIFEST.json') uncommitted++
    }
  }
  return {
    houseJson: sha256File(houseJsonPath(house.dir)) as string,
    secrets: sha256File(secretsPath(house.dir)),
    recordHead: head ? head.trim() : null,
    recordUncommitted: uncommitted,
  }
}

// ── Releases ────────────────────────────────────────────────────────────────

/**
 * The release folder name the code at `codeRoot` sits in, when that folder is directly inside
 * `<houseDir>/releases/` (compared on real paths, so a run through `current` counts); else null.
 */
export function releaseOfCode(codeRoot: string, houseDir: string): string | null {
  let real: string
  let releases: string
  try {
    real = fs.realpathSync(codeRoot)
    releases = fs.realpathSync(path.join(houseDir, RELEASES_DIR))
  } catch {
    return null
  }
  return path.dirname(real) === releases ? path.basename(real) : null
}

// ── Service file ────────────────────────────────────────────────────────────

/**
 * The command that starts the brain of the house at `houseDir` from its installed code, for a host
 * with no service manager. The service file's `ExecStart` runs the same program with the same flag.
 */
export function brainStartCommand(houseDir: string): string {
  const dir = path.resolve(houseDir)
  return `node ${shellWord(path.join(dir, CURRENT_LINK, 'runtime', 'src', 'brain-service.ts'))} --house=${shellWord(dir)}`
}

/** `p` as one word of a shell command a keeper may copy: quoted unless it is plainly safe bare. */
export function shellWord(p: string): string {
  return /^[A-Za-z0-9._\/\-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * A systemd unit for the brain of this house, run by the user who owns it. Everything else the brain
 * reads from the house. Nothing is installed.
 */
export function systemdUnit(houseDir: string): string {
  const house = readHouse(houseDir)
  if (!/^\/[A-Za-z0-9._\/\-]+$/.test(house.dir)) {
    throw new HouseError('the house path must be absolute and use only letters, digits and . _ / - for a service file')
  }
  const grace = Number(house.facts.stopGraceSec)
  return [
    '[Unit]',
    `Description=sol27 brain for the house at ${house.dir}`,
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${fs.statSync(house.dir).uid}`,
    `WorkingDirectory=${house.dir}`,
    `ExecStart=/usr/bin/env node ${house.dir}/${CURRENT_LINK}/runtime/src/brain-service.ts --house=${house.dir}`,
    'Restart=on-failure',
    'KillSignal=SIGTERM',
    `TimeoutStopSec=${grace + 5}`,
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n')
}
