/**
 * Install and rollback for a house (`runtime/src/kernel/house-install.ts`).
 *
 * An agent lives on one host for years and its code is installed many times with no person
 * watching. An install is one command that checks before, checks after, and puts the old code back
 * by itself when the new code does not come up. Three rules:
 *
 *   1. An install replaces code and nothing else. `house.json`, `secrets.env` and the record are
 *      never written by an install or a rollback (they write `releases/`, the `current` and
 *      `previous` links, `install-log.jsonl` and the `.house.lock` lock only).
 *   2. Code goes back, memory never does. A rollback restores the previous code; whatever the agent
 *      wrote to its record while the failed code ran stays.
 *   3. It edits no cloud resource. The only network call is to the house's own brain on
 *      `127.0.0.1` (through the `LoopbackGet` it is given); the only programs it starts are `git`,
 *      `tar`, `node` and, when asked, `systemctl` (through the `ProcessStarter` it is given).
 *
 * A secret value is never printed, logged, returned or put in an argument list: the admin token is
 * read from `secrets.env` and handed to the loopback client as a bearer header only. Log lines carry
 * release names, the name given with `--by`, check names and reasons from closed lists, never the
 * text of an error.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { tryAcquireFileLock, inspectFileLock, type HeldLock } from './file-lock.ts'
import {
  appendHouseLog,
  CURRENT_LINK,
  holdsASecretValue,
  houseChildEnv,
  HOUSE_LOCK_FILE,
  HouseError,
  houseFingerprint,
  INSTALL_LOG_FILE,
  missingSecrets,
  PREVIOUS_LINK,
  readHouse,
  readSecrets,
  recordProblem,
  RELEASES_DIR,
  secretUsable,
  type HouseFingerprint,
  type HouseLogEntry,
} from './house.ts'
import type { LoopbackAnswer, LoopbackGet } from './house-loopback.ts'

// ── What it may start, and how it asks the brain ───────────────────────────────────────────────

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

/**
 * The environment every program the house tools start gets (`houseChildEnv` in `house.ts`): no
 * settings, no secrets, no Git pointers from the caller's shell, and Git told never to fetch. `node` (the new release's `status`) runs in the house with
 * `--house`, so it needs nothing else.
 */
function childEnv(): NodeJS.ProcessEnv {
  return houseChildEnv()
}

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
      { cwd: opts.cwd, env: childEnv(), timeout: opts.timeoutMs ?? 120_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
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

/** A systemd unit name the house tools will restart: letters, digits and `@ . _ -` only. */
export function unitNameProblem(unit: string): string | null {
  if (typeof unit !== 'string' || !/^[A-Za-z0-9@._-]{1,200}$/.test(unit) || unit.startsWith('-')) {
    return '--unit must be a service name of letters, digits and @ . _ - (not starting with -)'
  }
  return null
}

/** A restart that runs `systemctl restart <unit>` through `run`. Throws on a bad name or a failed restart. */
export function unitRestarter(unit: string, run: ProcessStarter): () => Promise<void> {
  const problem = unitNameProblem(unit)
  if (problem) throw new HouseError(problem)
  return async () => {
    const res = await run('systemctl', ['restart', unit], { timeoutMs: 300_000 })
    if (res.code !== 0) throw new Error(`systemctl restart exited with ${res.code === null ? 'no code' : `code ${res.code}`}`)
  }
}

// ── Reasons and checks ─────────────────────────────────────────────────────────────────────────

/** Why a walk failed. A closed list: these words, and nothing from an error, go in the log. */
export const WALK_REASONS = Object.freeze([
  'restart_failed',
  'no_answer',
  'not_authenticated',
  'stopping',
  'wrong_release',
  'record_not_ok',
  'settings_changed',
  'record_went_back',
  'walk_error',
] as const)
export type WalkReason = (typeof WALK_REASONS)[number]

const REASON_TEXT: Record<WalkReason, string> = {
  restart_failed: 'the restart failed',
  no_answer: 'the brain did not answer on /healthz and /health in time',
  not_authenticated: 'the brain did not accept the admin token on /health',
  stopping: 'the brain answered that it is stopping',
  wrong_release: 'the brain answering is not running the expected release',
  record_not_ok: 'the record check was ok before and is not ok now',
  settings_changed: 'house.json or secrets.env changed during the install',
  record_went_back: "the record's HEAD is not a descendant of what it was before",
  walk_error: 'the walk could not be finished',
}

export type CheckResult = 'ok' | 'not checked'
export interface CheckLine {
  name: string
  result: CheckResult
}

export interface HouseToolDeps {
  /** Starts `git`, `tar`, `node`, `systemctl`. Default `defaultProcessStarter`. */
  run?: ProcessStarter
  /** Asks the brain on 127.0.0.1. Required: the kernel imports no network module. */
  get: LoopbackGet
  /** Restarts the brain; null means do not restart (`--no-restart`). */
  restart: (() => Promise<void>) | null
  /** One line of output for the keeper. Never given a secret value. */
  out?: (line: string) => void
  /** How long each phase of the walk waits (default 60 s). */
  waitMs?: number
  /** How often the walk asks again (default 250 ms). */
  pollMs?: number
  /** TEST-ONLY hooks. Unset in production. */
  hooks?: { betweenLinks?: () => void }
}

export interface HouseToolResult {
  /** 0 done; 1 rolled back (old code answering); 2 refused (nothing changed); 3 a person is needed. */
  code: 0 | 1 | 2 | 3
  outcome:
    | 'installed'
    | 'installed_unchecked'
    | 'install_rolled_back'
    | 'install_failed_first'
    | 'rollback_failed'
    | 'rolled_back'
    | 'rolled_back_unchecked'
    | 'checked'
    | 'check_failed'
    | 'stopped'
    | 'refused'
  /** Release `current` points to at the end (folder name), or null. */
  current: string | null
  reason?: WalkReason
}

export const DEFAULT_WAIT_MS = 60_000
/** Marker written last into a laid-out release; a release folder without it is half-made. */
export const RELEASE_MARKER = '.sol27-release-complete'
const TMP_PREFIX = '.tmp-'

// ── Small helpers ──────────────────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function releaseName(houseDir: string, target: string | null, link: string): string | null {
  if (target === null) return null
  const releases = path.join(houseDir, RELEASES_DIR)
  if (path.dirname(target) !== releases) throw new HouseError(`${link} points outside ${RELEASES_DIR}/; mend it by hand`)
  return path.basename(target)
}

function checkBy(houseDir: string, by: string): string {
  const who = typeof by === 'string' ? by.trim() : ''
  if (!who) throw new HouseError('say who is making the change with --by=<name>')
  if (/[\u0000-\u001f\u007f]/.test(who) || who.length > 200) throw new HouseError('--by must be one line of at most 200 characters')
  if (holdsASecretValue(houseDir, who)) throw new HouseError('--by holds a value from secrets.env; give a name')
  return who
}

function takeLock(houseDir: string): HeldLock {
  const lock = tryAcquireFileLock(path.join(houseDir, HOUSE_LOCK_FILE))
  if (!lock) {
    throw new HouseError(
      `another install, rollback, check or set is running on this house (${HOUSE_LOCK_FILE} is held); nothing was changed`
    )
  }
  return lock
}

/** The admin token from secrets.env, or a refusal naming it (never its value). */
function adminToken(houseDir: string): string {
  const secrets = readSecrets(houseDir)
  const v = secrets.get('SOL27_ADMIN_TOKEN')
  if (v === undefined || !secretUsable('SOL27_ADMIN_TOKEN', v)) {
    throw new HouseError('SOL27_ADMIN_TOKEN is missing or too short in secrets.env; the walk after an install needs it to ask /health')
  }
  return v.trim()
}

/** Point `name` at `releases/<release>`: a new link under a temporary name, renamed over the old one. */
function pointLink(houseDir: string, name: string, release: string): void {
  const tmp = path.join(houseDir, `.${name}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  fs.symlinkSync(path.join(RELEASES_DIR, release), tmp)
  try {
    fs.renameSync(tmp, path.join(houseDir, name))
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
  try {
    const fd = fs.openSync(houseDir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // Not every file system lets a folder be synced; the rename itself is whole.
  }
}

function nodeMajor(): number {
  return Number(process.versions.node.split('.')[0])
}

/** The least Node major version `engines.node` asks for, or null when it cannot be read simply. */
export function enginesNodeMajor(range: unknown): number | null {
  if (typeof range !== 'string') return null
  const m = range.trim().match(/^(?:>=|\^|~|=)?\s*v?(\d+)(?:\.(?:\d+|x|\*))?(?:\.(?:\d+|x|\*))?$/)
  return m ? Number(m[1]) : null
}

function hasAgentAuth(body: unknown): body is { record: { verify?: { ok?: unknown } }; release?: unknown } {
  return !!body && typeof body === 'object' && 'record' in body && !!(body as { record: unknown }).record
}

function verifyOk(body: unknown): boolean | null {
  if (!hasAgentAuth(body)) return null
  const ok = body.record.verify?.ok
  return typeof ok === 'boolean' ? ok : null
}

function lastLogEvent(houseDir: string): HouseLogEntry | null {
  let text: string
  try {
    text = fs.readFileSync(path.join(houseDir, INSTALL_LOG_FILE), 'utf8')
  } catch {
    return null
  }
  const lines = text.split('\n').filter((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i]) as HouseLogEntry
      if (e && typeof e.event === 'string') return e
    } catch {
      // a torn line: look at the one before
    }
  }
  return null
}

// ── The walk ───────────────────────────────────────────────────────────────────────────────────

interface Ctx {
  dir: string
  port: number
  token: string
  run: ProcessStarter
  get: LoopbackGet
  out: (line: string) => void
  waitMs: number
  pollMs: number
}

interface Before {
  /** Fingerprint before any change. */
  fp: HouseFingerprint
  /** The record check of the brain that answered before the install: true, false, or null (unknown). */
  recordOk: boolean | null
}

type WalkResult = { ok: true; checks: CheckLine[] } | { ok: false; reason: WalkReason }

function url(ctx: Ctx, p: string): string {
  return `http://127.0.0.1:${ctx.port}${p}`
}

async function ask(ctx: Ctx, p: string, auth: boolean, timeoutMs = 3_000): Promise<LoopbackAnswer | null> {
  try {
    return await ctx.get(url(ctx, p), auth ? { bearer: ctx.token, timeoutMs } : { timeoutMs })
  } catch {
    return null
  }
}

/** Ask the brain that is running now (if any) for its record check, before anything changes. */
async function recordCheckBefore(ctx: Ctx): Promise<boolean | null> {
  const hz = await ask(ctx, '/healthz', false, 1_500)
  if (!hz || hz.status !== 200) return null
  const deadline = Date.now() + ctx.waitMs
  for (;;) {
    const h = await ask(ctx, '/health', true)
    if (!h || !hasAgentAuth(h.body)) return null
    const ok = verifyOk(h.body)
    if (ok !== null) return ok
    if (Date.now() >= deadline) return null
    await sleep(ctx.pollMs)
  }
}

async function isAncestor(ctx: Ctx, recordDir: string, older: string, newer: string): Promise<boolean> {
  if (older === newer) return true
  if (!/^[0-9a-f]{40,64}$/.test(older) || !/^[0-9a-f]{40,64}$/.test(newer)) return false
  const res = await ctx.run('git', ['-C', recordDir, 'merge-base', '--is-ancestor', older, newer])
  return res.code === 0
}

/**
 * The walk: /healthz answers; the authenticated /health answers, is not stopping and reports
 * `target`; the record check is ok if it was ok before; the settings files are unchanged and the
 * record's HEAD only moved forward.
 */
async function walk(ctx: Ctx, target: string, before: Before | null): Promise<WalkResult> {
  try {
    return await walkInner(ctx, target, before)
  } catch {
    return { ok: false, reason: 'walk_error' }
  }
}

async function walkInner(ctx: Ctx, target: string, before: Before | null): Promise<WalkResult> {
  const checks: CheckLine[] = []
  // 1. /healthz answers.
  let deadline = Date.now() + ctx.waitMs
  for (;;) {
    const hz = await ask(ctx, '/healthz', false)
    if (hz && hz.status === 200) break
    if (Date.now() >= deadline) return { ok: false, reason: 'no_answer' }
    await sleep(ctx.pollMs)
  }
  checks.push({ name: 'answers_healthz', result: 'ok' })

  // 2. The authenticated /health: answers, not stopping, the expected release.
  deadline = Date.now() + ctx.waitMs
  let body: unknown = null
  for (;;) {
    const h = await ask(ctx, '/health', true)
    let why: WalkReason | null
    if (!h || !h.body || typeof h.body !== 'object') why = 'no_answer'
    else if ((h.body as { stopping?: unknown }).stopping === true) why = 'stopping'
    else if (!hasAgentAuth(h.body)) why = 'not_authenticated'
    else if (h.body.release !== target) why = 'wrong_release'
    else if (h.status !== 200 || (h.body as { ok?: unknown }).ok !== true) why = 'no_answer'
    else why = null
    if (why === null) {
      body = h?.body
      break
    }
    if (Date.now() >= deadline) return { ok: false, reason: why }
    await sleep(ctx.pollMs)
  }
  checks.push({ name: 'health_authenticated', result: 'ok' })
  checks.push({ name: 'not_stopping', result: 'ok' })
  checks.push({ name: 'runs_release', result: 'ok' })

  // 3. The record check: if it was ok before, it must be ok now (a new brain checks on first ask).
  if (before?.recordOk === true) {
    deadline = Date.now() + ctx.waitMs
    let ok = verifyOk(body)
    while (ok !== true) {
      if (ok === false || Date.now() >= deadline) return { ok: false, reason: 'record_not_ok' }
      await sleep(ctx.pollMs)
      const h = await ask(ctx, '/health', true)
      // Every answer counted must still come from the release being walked, and not be stopping.
      if (h && hasAgentAuth(h.body)) {
        if ((h.body as { stopping?: unknown }).stopping === true) return { ok: false, reason: 'stopping' }
        if (h.body.release !== target) return { ok: false, reason: 'wrong_release' }
      }
      ok = h ? verifyOk(h.body) : null
    }
    checks.push({ name: 'record_check', result: 'ok' })
  } else {
    checks.push({ name: 'record_check', result: 'not checked' })
  }

  // 4. Settings unchanged; the record only moved forward.
  if (before) {
    let fp: HouseFingerprint
    try {
      fp = houseFingerprint(ctx.dir)
    } catch {
      return { ok: false, reason: 'settings_changed' }
    }
    if (fp.houseJson !== before.fp.houseJson || fp.secrets !== before.fp.secrets) return { ok: false, reason: 'settings_changed' }
    checks.push({ name: 'settings_unchanged', result: 'ok' })
    const a = before.fp.recordHead
    if (a !== null) {
      if (fp.recordHead === null || !(await isAncestor(ctx, readHouse(ctx.dir).paths.record, a, fp.recordHead))) {
        return { ok: false, reason: 'record_went_back' }
      }
    }
    checks.push({ name: 'record_forward', result: a === null ? 'not checked' : 'ok' })
  } else {
    checks.push({ name: 'settings_unchanged', result: 'not checked' })
    checks.push({ name: 'record_forward', result: 'not checked' })
  }
  return { ok: true, checks }
}

function context(dir: string, deps: HouseToolDeps, token: string): Ctx {
  const house = readHouse(dir)
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  return {
    dir: house.dir,
    port: Number(house.facts.port),
    token,
    run: deps.run ?? defaultProcessStarter,
    get: deps.get,
    out,
    waitMs: Math.max(0, deps.waitMs ?? DEFAULT_WAIT_MS),
    pollMs: Math.max(1, deps.pollMs ?? 250),
  }
}

function say(out: (l: string) => void, result: CheckResult | 'refused', text: string): void {
  out(`  ${result.padEnd(12)} ${text}`)
}

/**
 * An error nothing expected (a full disk, a link that could not be moved, a log that could not be
 * written). It is said plainly and is never reported as a rollback: exit 3, a person is needed.
 * Only the error's code is shown, never its text.
 */
function stopped(out: (l: string) => void, what: string, dir: string, err: unknown): HouseToolResult {
  const raw = (err as { code?: unknown } | null)?.code
  // A system error code (ENOSPC, EACCES) and nothing else: never free text.
  const code = typeof raw === 'string' && /^E[A-Z0-9_]{1,30}$/.test(raw) ? raw : null
  say(out, 'refused', `${what} stopped on an error it did not expect${code ? ` (${code})` : ''}`)
  let current: string | null = null
  try {
    current = releaseName(dir, readHouse(dir).current, CURRENT_LINK)
  } catch {
    current = null
  }
  out(`A PERSON IS NEEDED: this is not a rollback. ${CURRENT_LINK} points to ${current ?? '(not known)'}.`)
  out(`  See what happened: npm run house -- status --house=${dir}`)
  return { code: 3, outcome: 'stopped', current }
}

async function restartBrain(restart: () => Promise<void>): Promise<boolean> {
  try {
    await restart()
    return true
  } catch {
    return false
  }
}

// ── install ────────────────────────────────────────────────────────────────────────────────────

export interface InstallOptions {
  /** A local Git checkout of the kit. Nothing is fetched. */
  source: string
  /** A commit, branch or tag in `source`. */
  commit: string
  by: string
}

/**
 * Install the code at `opts.commit` from `opts.source` into the house at `houseDir`: check, lay out,
 * switch, restart, walk; roll back by itself when the walk fails. Refusals throw nothing: they
 * return `code: 2` after printing why, and change nothing.
 */
export async function installRelease(houseDir: string, opts: InstallOptions, deps: HouseToolDeps): Promise<HouseToolResult> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const refuse = (why: string, current: string | null = null): HouseToolResult => {
    say(out, 'refused', why)
    out('Install refused; nothing was changed.')
    return { code: 2, outcome: 'refused', current }
  }
  let house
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
    return await installLocked(dir, opts, deps, out, refuse)
  } catch (err) {
    return stopped(out, 'Install', dir, err)
  } finally {
    lock.release()
  }
}

async function installLocked(
  dir: string,
  opts: InstallOptions,
  deps: HouseToolDeps,
  out: (line: string) => void,
  refuse: (why: string, current?: string | null) => HouseToolResult
): Promise<HouseToolResult> {
  const run = deps.run ?? defaultProcessStarter
  const checks: CheckLine[] = []
  const pass = (name: string, text: string) => {
    checks.push({ name, result: 'ok' })
    say(out, 'ok', text)
  }
  out(`Install into the house at ${dir}`)
  out('Checks before (any failure refuses; nothing has changed):')
  out(`  ${'ok'.padEnd(12)} house lock taken (${HOUSE_LOCK_FILE})`)
  checks.push({ name: 'house_lock', result: 'ok' })

  let house
  let by: string
  let from: string | null
  try {
    house = readHouse(dir)
    by = checkBy(dir, opts.by)
    from = releaseName(dir, house.current, CURRENT_LINK)
    releaseName(dir, house.previous, PREVIOUS_LINK)
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
  }

  // The source and the commit.
  const source = path.resolve(opts.source ?? '')
  let isDir = false
  try {
    isDir = fs.statSync(source).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) return refuse(`the source ${source} is not a folder`, from)
  const top = await run('git', ['-C', source, 'rev-parse', '--show-toplevel'])
  let topReal: string | null = null
  try {
    topReal = top.code === 0 ? fs.realpathSync(top.stdout.trim()) : null
  } catch {
    topReal = null
  }
  if (topReal === null || topReal !== fs.realpathSync(source)) return refuse(`the source ${source} is not a Git checkout (its top folder)`, from)
  pass('source', `the source is a Git checkout: ${source}`)

  const ref = typeof opts.commit === 'string' ? opts.commit.trim() : ''
  if (!ref || ref.startsWith('-') || !/^[A-Za-z0-9._\/@{}^~+-]{1,200}$/.test(ref)) {
    return refuse('--commit must name a commit, branch or tag (letters, digits and . _ / @ { } ^ ~ + -)', from)
  }
  const resolved = await run('git', ['-C', source, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])
  const commit = resolved.code === 0 ? resolved.stdout.trim() : ''
  if (!/^[0-9a-f]{40}$/.test(commit)) return refuse(`--commit does not resolve to one commit in the source`, from)
  pass('commit', `--commit resolves to ${commit}`)
  if (commit === from) return refuse(`${commit} is already the current release; to ask whether it answers, run: npm run house -- check`, from)

  for (const file of ['runtime/src/brain-service.ts', 'package.json']) {
    const has = await run('git', ['-C', source, 'cat-file', '-e', `${commit}:${file}`])
    if (has.code !== 0) return refuse(`the tree at ${commit} has no ${file}; it is not a release of this kit`, from)
  }
  pass('tree', 'the tree holds runtime/src/brain-service.ts and package.json')

  const pkg = await run('git', ['-C', source, 'show', `${commit}:package.json`])
  let engines: unknown = null
  try {
    engines = (JSON.parse(pkg.stdout) as { engines?: { node?: unknown } }).engines?.node
  } catch {
    engines = null
  }
  const wantMajor = enginesNodeMajor(engines)
  if (pkg.code !== 0 || wantMajor === null) return refuse("the release's package.json has no engines.node this tool can read", from)
  if (nodeMajor() < wantMajor) return refuse(`the release needs Node ${wantMajor} or later; this is Node ${process.versions.node}`, from)
  pass('node_version', `Node ${process.versions.node} satisfies engines.node (${String(engines)})`)

  // The house.
  const problem = recordProblem(house.paths.record)
  if (problem) return refuse(problem, from)
  pass('record', `the record is there: ${house.paths.record}`)

  let token: string
  try {
    const missing = missingSecrets(dir)
    if (missing.length > 0) {
      const names = missing.map((m) => {
        const alt = m.anyOf.filter((n) => n !== m.name)
        return alt.length ? `${m.name} (or ${alt.join(' or ')})` : m.name
      })
      return refuse(`secrets.env is missing: ${names.join(', ')}`, from)
    }
    pass('secrets', 'secrets.env holds every secret the record needs (names checked, values never shown)')
    token = adminToken(dir)
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : 'secrets.env or the record could not be read', from)
  }
  pass('admin_token', 'secrets.env holds SOL27_ADMIN_TOKEN, which the walk uses to ask /health')

  checks.push({ name: 'backup', result: 'not checked' })
  say(out, 'not checked', 'backup (no backup command is built yet)')

  // Lay the code out.
  const releasesDir = path.join(dir, RELEASES_DIR)
  if (!fs.existsSync(releasesDir)) return refuse(`the house has no ${RELEASES_DIR}/ folder`, from)
  const laid = await layOut(dir, source, commit, run, house.current, house.previous)
  if (laid !== null) return refuse(laid, from)
  const releaseDir = path.join(releasesDir, commit)
  pass('release_laid_out', `the code is laid out in ${RELEASES_DIR}/${commit}/`)

  const status = await run('node', [path.join(releaseDir, 'runtime', 'scripts', 'house.ts'), 'status', `--house=${dir}`], { cwd: dir })
  if (status.code !== 0) {
    return refuse(`the new release's own status could not read this house (exit ${status.code === null ? 'none' : status.code})`, from)
  }
  pass('release_reads_house', "the new release's own status reads this house")

  // Before the switch: what must not change, and what the running brain says now.
  let fp: HouseFingerprint
  try {
    fp = houseFingerprint(dir)
  } catch {
    return refuse('the house could not be fingerprinted', from)
  }
  const ctx = context(dir, deps, token)
  const recordOk = await recordCheckBefore(ctx)
  const before: Before = { fp, recordOk }
  out(
    `  ${'noted'.padEnd(12)} current is ${from ?? '(none, a first install)'}; record check before: ${
      recordOk === null ? 'not known (no brain answered with it)' : recordOk ? 'ok' : 'not ok'
    }`
  )

  // The switch.
  appendHouseLog(dir, { event: 'install_started', from, to: commit, by })
  if (from !== null) pointLink(dir, PREVIOUS_LINK, from)
  deps.hooks?.betweenLinks?.()
  pointLink(dir, CURRENT_LINK, commit)
  out(`Switched: ${CURRENT_LINK} -> ${RELEASES_DIR}/${commit}${from ? `, ${PREVIOUS_LINK} -> ${RELEASES_DIR}/${from}` : ''}`)

  if (deps.restart === null) {
    appendHouseLog(dir, { event: 'installed_unchecked', from, to: commit, by, checks })
    out('Not restarted (--no-restart). The keeper must restart the brain now, then run:')
    out(`  npm run house -- check --house=${dir}`)
    return { code: 0, outcome: 'installed_unchecked', current: commit }
  }

  out('Restarting the brain, then the walk:')
  let result: WalkResult
  if (!(await restartBrain(deps.restart))) result = { ok: false, reason: 'restart_failed' }
  else result = await walk(ctx, commit, before)

  if (result.ok) {
    for (const c of result.checks) say(out, c.result, c.name)
    const all = [...checks, ...result.checks]
    appendHouseLog(dir, { event: 'installed', from, to: commit, by, checks: all })
    out(`Installed ${commit}. ${from ? `The old release ${from} is kept as ${PREVIOUS_LINK}.` : ''} Nothing was deleted.`.trim())
    return { code: 0, outcome: 'installed', current: commit }
  }

  const reason = result.reason
  say(out, 'refused', `the walk failed: ${REASON_TEXT[reason]} (${reason})`)
  if (from === null) {
    appendHouseLog(dir, { event: 'install_failed_first', to: commit, by, reason })
    out(`This was a first install, so there is no old release to go back to. ${CURRENT_LINK} stays on ${commit}.`)
    out('A PERSON IS NEEDED: the brain of this house is not answering as it should.')
    return { code: 3, outcome: 'install_failed_first', current: commit, reason }
  }

  out(`Rolling back by itself: ${CURRENT_LINK} -> ${RELEASES_DIR}/${from}`)
  pointLink(dir, CURRENT_LINK, from)
  let back: WalkResult
  if (!(await restartBrain(deps.restart))) back = { ok: false, reason: 'restart_failed' }
  else back = await walk(ctx, from, before)
  if (back.ok) {
    appendHouseLog(dir, { event: 'install_rolled_back', from, to: commit, by, reason })
    out(`Rolled back: the old release ${from} answers again. The install of ${commit} did not take (${reason}).`)
    out(`What the agent wrote to its record meanwhile stays. ${RELEASES_DIR}/${commit}/ is kept for a look.`)
    return { code: 1, outcome: 'install_rolled_back', current: from, reason }
  }
  appendHouseLog(dir, { event: 'rollback_failed', current: from, tried: commit, by, reason: back.reason, installReason: reason })
  say(out, 'refused', `the rollback's walk failed too: ${REASON_TEXT[back.reason]} (${back.reason})`)
  out(`A PERSON IS NEEDED: ${CURRENT_LINK} points to ${from} (the old release) and its brain is not answering as it should.`)
  return { code: 3, outcome: 'rollback_failed', current: from, reason: back.reason }
}

/**
 * Lay out `releases/<commit>/` from `git archive`, through a temporary folder renamed into place
 * with a completion marker inside. Reuses a completed folder; removes and remakes a half-made one
 * (refusing if `current` or `previous` points at it). Returns a refusal, or null when laid out.
 */
async function layOut(
  dir: string,
  source: string,
  commit: string,
  run: ProcessStarter,
  current: string | null,
  previous: string | null
): Promise<string | null> {
  const releasesDir = path.join(dir, RELEASES_DIR)
  // Leftovers of an install that was cut short (the house lock is held, so none is in use).
  for (const name of fs.readdirSync(releasesDir)) {
    if (name.startsWith(TMP_PREFIX)) fs.rmSync(path.join(releasesDir, name), { recursive: true, force: true })
  }
  const final = path.join(releasesDir, commit)
  if (fs.existsSync(final)) {
    let marker = ''
    try {
      marker = fs.readFileSync(path.join(final, RELEASE_MARKER), 'utf8').trim()
    } catch {
      marker = ''
    }
    if (marker === commit) return null
    if (final === current || final === previous) {
      return `${RELEASES_DIR}/${commit}/ is half-made but ${current === final ? CURRENT_LINK : PREVIOUS_LINK} points at it; mend it by hand`
    }
    fs.rmSync(final, { recursive: true, force: true })
  }
  const stem = `${TMP_PREFIX}${commit}-${process.pid}-${randomBytes(4).toString('hex')}`
  const tmp = path.join(releasesDir, stem)
  const tarFile = path.join(releasesDir, `${stem}.tar`)
  try {
    fs.mkdirSync(tmp)
    const archived = await run('git', ['-C', source, 'archive', '--format=tar', '-o', tarFile, commit])
    if (archived.code !== 0) return 'git archive could not write the release'
    const unpacked = await run('tar', ['-x', '-f', tarFile, '-C', tmp])
    if (unpacked.code !== 0) return 'tar could not unpack the release'
    fs.rmSync(tarFile, { force: true })
    fs.writeFileSync(path.join(tmp, RELEASE_MARKER), `${commit}\n`, { flag: 'wx' })
    fs.renameSync(tmp, final)
    return null
  } finally {
    fs.rmSync(tarFile, { force: true })
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ── rollback ───────────────────────────────────────────────────────────────────────────────────

/** Swap `current` and `previous`, restart, walk. */
export async function rollbackRelease(houseDir: string, opts: { by: string }, deps: HouseToolDeps): Promise<HouseToolResult> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const refuse = (why: string, current: string | null = null): HouseToolResult => {
    say(out, 'refused', why)
    out('Rollback refused; nothing was changed.')
    return { code: 2, outcome: 'refused', current }
  }
  let dir: string
  try {
    dir = readHouse(houseDir).dir
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
  }
  let lock: HeldLock
  try {
    lock = takeLock(dir)
  } catch (err) {
    return refuse((err as Error).message)
  }
  try {
    let cur: string | null
    let prev: string | null
    let by: string
    let token: string
    try {
      const house = readHouse(dir)
      cur = releaseName(dir, house.current, CURRENT_LINK)
      prev = releaseName(dir, house.previous, PREVIOUS_LINK)
      by = checkBy(dir, opts.by)
      if (prev === null) return refuse(`there is no ${PREVIOUS_LINK} release to go back to`, cur)
      if (prev === cur) return refuse(`${PREVIOUS_LINK} and ${CURRENT_LINK} are the same release (${cur}); there is nothing to go back to`, cur)
      if (!fs.existsSync(path.join(dir, RELEASES_DIR, prev))) return refuse(`${PREVIOUS_LINK} points to ${prev}, which is not there`, cur)
      token = adminToken(dir)
    } catch (err) {
      return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
    }
    let fp: HouseFingerprint
    try {
      fp = houseFingerprint(dir)
    } catch {
      return refuse('the house could not be fingerprinted', cur)
    }
    const ctx = context(dir, deps, token)
    const before: Before = { fp, recordOk: await recordCheckBefore(ctx) }
    out(`Rollback in the house at ${dir}: ${CURRENT_LINK} ${cur ?? '(none)'} -> ${prev}`)
    if (cur !== null) pointLink(dir, PREVIOUS_LINK, cur)
    deps.hooks?.betweenLinks?.()
    pointLink(dir, CURRENT_LINK, prev)
    if (deps.restart === null) {
      appendHouseLog(dir, { event: 'rolled_back_unchecked', from: cur, to: prev, by })
      out('Not restarted (--no-restart). The keeper must restart the brain now, then run:')
      out(`  npm run house -- check --house=${dir}`)
      return { code: 0, outcome: 'rolled_back_unchecked', current: prev }
    }
    let result: WalkResult
    if (!(await restartBrain(deps.restart))) result = { ok: false, reason: 'restart_failed' }
    else result = await walk(ctx, prev, before)
    if (result.ok) {
      for (const c of result.checks) say(out, c.result, c.name)
      appendHouseLog(dir, { event: 'rolled_back', from: cur, to: prev, by })
      out(`Rolled back: ${prev} answers. ${cur ? `${cur} is kept as ${PREVIOUS_LINK}.` : ''}`.trim())
      return { code: 0, outcome: 'rolled_back', current: prev }
    }
    appendHouseLog(dir, { event: 'rollback_failed', current: prev, from: cur, by, reason: result.reason })
    say(out, 'refused', `the walk failed: ${REASON_TEXT[result.reason]} (${result.reason})`)
    out(`A PERSON IS NEEDED: ${CURRENT_LINK} points to ${prev} and its brain is not answering as it should.`)
    return { code: 3, outcome: 'rollback_failed', current: prev, reason: result.reason }
  } catch (err) {
    return stopped(out, 'Rollback', dir, err)
  } finally {
    lock.release()
  }
}

// ── check ──────────────────────────────────────────────────────────────────────────────────────

/** The walk alone, against whatever `current` is. Writes one log line and nothing else. */
export async function checkRelease(houseDir: string, deps: HouseToolDeps): Promise<HouseToolResult> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const refuse = (why: string, current: string | null = null): HouseToolResult => {
    say(out, 'refused', why)
    out('Check refused; nothing was changed.')
    return { code: 2, outcome: 'refused', current }
  }
  let dir: string
  try {
    dir = readHouse(houseDir).dir
  } catch (err) {
    return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
  }
  let lock: HeldLock
  try {
    lock = takeLock(dir)
  } catch (err) {
    return refuse((err as Error).message)
  }
  try {
    let cur: string | null
    let token: string
    try {
      cur = releaseName(dir, readHouse(dir).current, CURRENT_LINK)
      if (cur === null) return refuse(`there is no ${CURRENT_LINK} release to check`)
      token = adminToken(dir)
    } catch (err) {
      return refuse(err instanceof HouseError ? err.message : 'the house could not be read')
    }
    const ctx = context(dir, deps, token)
    out(`Check of the house at ${dir}: ${CURRENT_LINK} -> ${cur}`)
    const result = await walk(ctx, cur, null)
    if (result.ok) {
      for (const c of result.checks) say(out, c.result, c.name)
      appendHouseLog(dir, { event: 'checked', release: cur, checks: result.checks })
      out(`${cur} answers as it should.`)
      return { code: 0, outcome: 'checked', current: cur }
    }
    appendHouseLog(dir, { event: 'check_failed', release: cur, reason: result.reason })
    say(out, 'refused', `the walk failed: ${REASON_TEXT[result.reason]} (${result.reason})`)
    out(`A PERSON IS NEEDED: ${CURRENT_LINK} points to ${cur} and its brain is not answering as it should.`)
    out(`If the old release worked, the keeper can go back with: npm run house -- rollback --by=<name> --house=${dir}`)
    return { code: 3, outcome: 'check_failed', current: cur, reason: result.reason }
  } catch (err) {
    return stopped(out, 'Check', dir, err)
  } finally {
    lock.release()
  }
}

// ── status ─────────────────────────────────────────────────────────────────────────────────────

export interface InstallStatus {
  current: string | null
  previous: string | null
  last: HouseLogEntry | null
  /** The last event is `install_started` with nothing after it and no live holder of the lock. */
  cutShort: boolean
  /** The house lock is held by a live process now. */
  busy: boolean
}

/** What `status` adds: the two releases by name, the last install-log event, and a cut-short install. */
export function installStatus(houseDir: string): InstallStatus {
  const house = readHouse(houseDir)
  const name = (p: string | null) => (p === null ? null : path.dirname(p) === path.join(house.dir, RELEASES_DIR) ? path.basename(p) : p)
  const last = lastLogEvent(house.dir)
  const lock = inspectFileLock(path.join(house.dir, HOUSE_LOCK_FILE))
  const busy = lock.held && lock.live
  return {
    current: name(house.current),
    previous: name(house.previous),
    last,
    cutShort: last?.event === 'install_started' && !busy,
    busy,
  }
}
