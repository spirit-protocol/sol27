import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { holdsASecretValue, houseChildEnv, initHouse, setHouseFact } from '../runtime/src/kernel/house.ts'
import {
  checkRelease,
  defaultProcessStarter,
  HOUSE_PROGRAMS,
  installRelease,
  RELEASE_MARKER,
  rollbackRelease,
  unitNameProblem,
  unitRestarter,
  WALK_REASONS,
} from '../runtime/src/kernel/house-install.ts'
import { loopbackGet } from '../runtime/src/kernel/house-loopback.ts'
import { acquireFileLockSync } from '../runtime/src/kernel/file-lock.ts'
import { buildRecordManifest } from '../runtime/src/kernel/spirit-record.ts'
import { stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider, or any host but loopback.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME = path.join(REPO_ROOT, 'runtime')
const HOUSE_CLI = path.join(RUNTIME, 'scripts/house.ts')
const EXAMPLE_RECORD = path.join(REPO_ROOT, 'example-record')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Recognisable secret values: none may appear in any output, error, log line or argument list.
const PLANT_ADMIN = 'planted-admin-token-quince-7741'
const PLANT_PROVIDER = 'planted-provider-key-larch-5309'
const PLANTS = [PLANT_ADMIN, PLANT_PROVIDER]
const SECRETS_TEXT = `ANTHROPIC_API_KEY=${PLANT_PROVIDER}\nSOL27_ADMIN_TOKEN=${PLANT_ADMIN}\n`

/**
 * A minimal environment for a child: no settings at all. Not `offlineEnv`: in a house a provider name
 * in the environment, even empty, is refused. The house's own provider key is a planted stand-in,
 * and nothing in these tests asks a model.
 */
const cleanEnv = (home, extra = {}) => ({ PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, ...extra })

function tmpDir(t, prefix = 'sol27-install-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return fs.realpathSync(dir)
}

function git(dir, args) {
  return execFileSync('git', ['-c', 'user.name=House Test', '-c', 'user.email=house@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function assertNoSecrets(text, where) {
  for (const p of PLANTS) assert.ok(!String(text).includes(p), `${where} holds a secret value`)
}

// ── A small local Git repository holding this kit at three commits ──────────────────────────────
// GOOD and GOOD2 are this kit (GOOD2 adds one file); BAD is GOOD2 with a brain that exits at start.
let kit = null
function kitSource() {
  if (kit) return kit
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-kit-source-')))
  // Never copy a developer's own .env.local (it may be a link to their real settings).
  fs.cpSync(RUNTIME, path.join(dir, 'runtime'), {
    recursive: true,
    filter: (src) => !['.env.local', 'node_modules', '.cache'].includes(path.basename(src)),
  })
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(dir, 'package.json'))
  fs.cpSync(path.join(REPO_ROOT, 'record'), path.join(dir, 'record'), { recursive: true })
  git(dir, ['init', '--quiet'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'good'])
  const good = git(dir, ['rev-parse', 'HEAD']).trim()
  fs.writeFileSync(path.join(dir, 'runtime', 'second-release.txt'), 'a second good release\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'good, second'])
  const good2 = git(dir, ['rev-parse', 'HEAD']).trim()
  const brain = path.join(dir, 'runtime', 'src', 'brain-service.ts')
  const text = fs.readFileSync(brain, 'utf8')
  const start = 'if (isMainModule(import.meta)) {'
  assert.ok(text.includes(start))
  fs.writeFileSync(brain, text.replace(start, `${start}\n  console.error('this release does not come up')\n  process.exit(3)\n`))
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'bad'])
  const bad = git(dir, ['rev-parse', 'HEAD']).trim()
  git(dir, ['tag', 'good-tag', good])
  kit = { dir, good, good2, bad }
  return kit
}
test.after(() => {
  if (kit) fs.rmSync(kit.dir, { recursive: true, force: true })
})

async function freePort() {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return port
}

/** A house with a committed record, the planted secrets, a free port and a short stop grace. */
async function newHouse(t) {
  const root = tmpDir(t)
  const dir = path.join(root, 'house')
  initHouse(dir)
  const record = path.join(dir, 'record')
  fs.cpSync(EXAMPLE_RECORD, record, { recursive: true })
  git(record, ['init', '--quiet'])
  git(record, ['config', 'user.name', 'Record Test'])
  git(record, ['config', 'user.email', 'record@example.org'])
  git(record, ['config', 'commit.gpgsign', 'false'])
  git(record, ['add', '-A'])
  git(record, ['commit', '--quiet', '-m', 'example record'])
  fs.writeFileSync(path.join(dir, 'secrets.env'), SECRETS_TEXT, { mode: 0o600 })
  fs.chmodSync(path.join(dir, 'secrets.env'), 0o600)
  setHouseFact(dir, 'port', await freePort(), 'test')
  setHouseFact(dir, 'stopGraceSec', 2, 'test')
  return { root, dir, record }
}

/** Starts and stops the house's brain the way a service manager would: through `current`. */
function brainKeeper(t, dir) {
  const runs = []
  let cur = null
  const running = () => cur && cur.child.exitCode === null && cur.child.signalCode === null
  async function stop() {
    if (!running()) return
    cur.child.kill('SIGTERM')
    const timer = setTimeout(() => cur.child.kill('SIGKILL'), 10_000)
    await cur.exited
    clearTimeout(timer)
  }
  function start() {
    const entry = path.join(dir, 'current', 'runtime', 'src', 'brain-service.ts')
    const child = spawn(process.execPath, [entry, `--house=${dir}`], { cwd: dir, env: cleanEnv(dir), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
    cur = { child, exited, output: () => ({ stdout, stderr }) }
    runs.push(cur)
  }
  t.after(async () => {
    for (const r of runs) if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill('SIGKILL')
  })
  return {
    restarts: 0,
    async restart() {
      this.restarts++
      await stop()
      start()
    },
    stop,
    start,
    outputs: () => runs.map((r) => r.output()),
  }
}

function deps(keeper, extra = {}) {
  const lines = []
  return {
    lines,
    deps: {
      run: defaultProcessStarter,
      get: loopbackGet,
      restart: keeper ? () => keeper.restart() : null,
      out: (l) => lines.push(l),
      waitMs: 20_000,
      pollMs: 100,
      ...extra,
    },
  }
}

async function health(dir, token = PLANT_ADMIN) {
  const port = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8')).port
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
    return { status: res.status, body: await res.json() }
  } catch {
    return null
  }
}

const linkOf = (dir, name) => {
  try {
    return fs.readlinkSync(path.join(dir, name))
  } catch {
    return null
  }
}
const readLog = (dir) =>
  fs
    .readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
const installEvents = (dir) => readLog(dir).map((e) => e.event).filter((e) => e !== 'setting')

function snapshot(dir) {
  return {
    current: linkOf(dir, 'current'),
    previous: linkOf(dir, 'previous'),
    houseJson: fs.readFileSync(path.join(dir, 'house.json')),
    secrets: fs.readFileSync(path.join(dir, 'secrets.env')),
    log: fs.readFileSync(path.join(dir, 'install-log.jsonl')),
    releases: fs.readdirSync(path.join(dir, 'releases')).sort(),
  }
}

// ── 8 ── Called at the end of every test: no planted secret value in any output, error or log line.
/** All the text an install could have shown or written: its lines, the log, the brains' output. */
function assertNothingLeaked(dir, lines, keeper, extra = '') {
  assertNoSecrets(lines.join('\n'), 'install output')
  assertNoSecrets(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), 'install-log.jsonl')
  assertNoSecrets(extra, 'command output')
  if (keeper) for (const o of keeper.outputs()) assertNoSecrets(o.stdout + o.stderr, 'brain output')
}

/** First install of GOOD with a brain running it. */
async function houseOnGood(t) {
  const k = kitSource()
  const h = await newHouse(t)
  const keeper = brainKeeper(t, h.dir)
  const { deps: d, lines } = deps(keeper)
  const res = await installRelease(h.dir, { source: k.dir, commit: k.good, by: 'keeper' }, d)
  assert.equal(res.code, 0, lines.join('\n'))
  return { ...h, k, keeper, firstLines: lines }
}

test('a record with a visitor\'s sealed file and one person in both places is ok before an install and after it', async (t) => {
  const { dir, record } = await newHouse(t)
  const k = kitSource()
  for (const people of [path.join(dir, 'sealed', 'people'), path.join(record, 'people')]) {
    fs.mkdirSync(people, { recursive: true })
    fs.writeFileSync(path.join(people, 'nell.enc'), '{}')
  }
  fs.writeFileSync(path.join(dir, 'sealed', 'people', `${'ef'.repeat(32)}.enc`), '{}')
  assert.equal(buildRecordManifest({ recordDir: record, sealedDir: path.join(dir, 'sealed') }).counts.sealed_people, 3)
  git(record, ['add', '-A'])
  git(record, ['commit', '--quiet', '-m', 'sealed people'])
  const keeper = brainKeeper(t, dir)
  for (const commit of [k.good, k.good2]) {
    const { deps: d, lines } = deps(keeper)
    assert.equal((await installRelease(dir, { source: k.dir, commit, by: 'keeper' }, d)).outcome, 'installed', lines.join('\n'))
  }
  assert.equal((await health(dir)).body.record.verify.ok, true)
})

// ── 1 ──
test('a good install: the walk passes, /health reports the new release, settings are byte-identical, the log says started then installed', async (t) => {
  const { dir, k, keeper } = await houseOnGood(t)
  const houseJson = fs.readFileSync(path.join(dir, 'house.json'))
  const secrets = fs.readFileSync(path.join(dir, 'secrets.env'))
  const logBefore = installEvents(dir).length

  const { deps: d, lines } = deps(keeper)
  const res = await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, d)
  assert.equal(res.code, 0, lines.join('\n'))
  assert.equal(res.outcome, 'installed')
  assert.equal(res.current, k.good2)

  const h = await health(dir)
  assert.equal(h.status, 200)
  assert.equal(h.body.release, k.good2)
  // A wrong token gets the plain answer, which names no release.
  assert.equal((await health(dir, 'not-the-admin-token-0000')).body.release, undefined)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'house.json')), houseJson)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'secrets.env')), secrets)
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good2))
  assert.equal(linkOf(dir, 'previous'), path.join('releases', k.good))
  // Old releases are kept; each is complete.
  for (const c of [k.good, k.good2]) assert.equal(fs.readFileSync(path.join(dir, 'releases', c, RELEASE_MARKER), 'utf8').trim(), c)
  assert.deepEqual(installEvents(dir).slice(logBefore), ['install_started', 'installed'])
  const installed = readLog(dir).at(-1)
  assert.equal(installed.from, k.good)
  assert.equal(installed.to, k.good2)
  assert.equal(installed.by, 'keeper')
  assert.ok(installed.checks.some((c) => c.name === 'backup' && c.result === 'not checked'))
  assert.ok(installed.checks.every((c) => ['ok', 'not checked'].includes(c.result)))
  assert.match(lines.join('\n'), /not checked\s+backup \(backupDir is not set\)/)
  assertNothingLeaked(dir, lines, keeper)
})

// ── 2 ──
test('a release that does not come up is rolled back by itself: the old brain answers with the old release', async (t) => {
  const { dir, k, keeper } = await houseOnGood(t)
  const { deps: d, lines } = deps(keeper, { waitMs: 5_000 })
  const res = await installRelease(dir, { source: k.dir, commit: k.bad, by: 'keeper' }, d)
  assert.notEqual(res.code, 0)
  assert.equal(res.code, 1, lines.join('\n'))
  assert.equal(res.outcome, 'install_rolled_back')
  assert.equal(res.reason, 'no_answer')
  const h = await health(dir)
  assert.equal(h.status, 200)
  assert.equal(h.body.release, k.good)
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good))
  const last = readLog(dir).at(-1)
  assert.equal(last.event, 'install_rolled_back')
  assert.ok(WALK_REASONS.includes(last.reason))
  assert.deepEqual(installEvents(dir).slice(-2), ['install_started', 'install_rolled_back'])
  assertNothingLeaked(dir, lines, keeper)
})

// ── 3 ──
test('a restart that does nothing: the old brain keeps answering, the walk fails on wrong_release and rolls back', async (t) => {
  const { dir, k, keeper } = await houseOnGood(t)
  const { deps: d, lines } = deps(keeper, { waitMs: 3_000, restart: async () => {} })
  const res = await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, d)
  assert.equal(res.code, 1, lines.join('\n'))
  assert.equal(res.reason, 'wrong_release')
  assert.equal(readLog(dir).at(-1).reason, 'wrong_release')
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good))
  assert.equal((await health(dir)).body.release, k.good)
  assertNothingLeaked(dir, lines, keeper)
})

// ── 4 ──
test('code goes back, memory never does: words written while the failed code ran stay, and HEAD does not go back', async (t) => {
  const { dir, record, k, keeper } = await houseOnGood(t)
  const headBefore = git(record, ['rev-parse', 'HEAD']).trim()
  const words = 'The heron counted seven lanterns on the quay tonight.'
  const kernel = (f) => JSON.stringify(pathToFileURL(path.join(RUNTIME, 'src', 'kernel', f)).href)
  const writer =
    `const { appendTranscriptTurn, commitRoomMemory } = await import(${kernel('tools.ts')})\n` +
    `const { scopeForRoom } = await import(${kernel('config.ts')})\n` +
    `const { drainGitQueues } = await import(${kernel('git-queue.ts')})\n` +
    `const { closeSharedDb } = await import(${kernel('index.ts')})\n` +
    'const recordDir = process.argv[1]\n' +
    `appendTranscriptTurn({ recordDir, room: 'studio', scope: scopeForRoom('studio'), role: 'user', text: ${JSON.stringify(words)} })\n` +
    "const sha = await commitRoomMemory(recordDir, 'studio')\n" +
    'await drainGitQueues(recordDir)\n' +
    'closeSharedDb(recordDir)\n' +
    'process.stdout.write(String(sha))\n'
  let headAfterWrite = null
  let calls = 0
  const restart = async () => {
    calls++
    if (calls === 1) {
      // The switch has happened. The agent writes to its record as the new code would, then the new code starts (and fails).
      await keeper.stop()
      const res = spawnSync(process.execPath, ['--input-type=module', '-e', writer, '--', record], { encoding: 'utf8', env: cleanEnv(dir) })
      assert.equal(res.status, 0, res.stderr)
      assert.match(res.stdout, /^[0-9a-f]{7,}$/)
      headAfterWrite = git(record, ['rev-parse', 'HEAD']).trim()
      keeper.start()
      return
    }
    await keeper.restart()
  }
  const { deps: d, lines } = deps(keeper, { waitMs: 5_000, restart })
  const res = await installRelease(dir, { source: k.dir, commit: k.bad, by: 'keeper' }, d)
  assert.equal(res.code, 1, lines.join('\n'))
  assert.equal(res.outcome, 'install_rolled_back')
  assert.equal(calls, 2)
  assert.notEqual(headAfterWrite, headBefore)
  const headNow = git(record, ['rev-parse', 'HEAD']).trim()
  // HEAD has not gone back: the commit holding the words is HEAD or an ancestor of it.
  git(record, ['merge-base', '--is-ancestor', headAfterWrite, headNow])
  git(record, ['merge-base', '--is-ancestor', headBefore, headNow])
  const day = new Date().toISOString().slice(0, 10)
  assert.ok(git(record, ['show', `HEAD:rooms/studio/transcripts/${day}.jsonl`]).includes(words), 'the words are in the record at HEAD')
  assert.equal((await health(dir)).body.release, k.good)
  assertNothingLeaked(dir, lines, keeper)
})

// ── 5 ──
test('each before-check refusal changes nothing: missing secret, unknown commit, not a repository, missing record, lock held', async (t) => {
  const k = kitSource()
  const { root, dir, record } = await newHouse(t)
  // A first install without a brain (--no-restart), so there are links to keep.
  const first = deps(null)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good, by: 'keeper' }, first.deps)).code, 0, first.lines.join('\n'))
  const notRepo = path.join(root, 'not-a-repo')
  fs.mkdirSync(notRepo)
  fs.writeFileSync(path.join(notRepo, 'package.json'), '{}\n')

  const cases = [
    {
      name: 'missing secret',
      setup: () => fs.writeFileSync(path.join(dir, 'secrets.env'), `SOL27_ADMIN_TOKEN=${PLANT_ADMIN}\n`, { mode: 0o600 }),
      undo: () => fs.writeFileSync(path.join(dir, 'secrets.env'), SECRETS_TEXT, { mode: 0o600 }),
      opts: { source: k.dir, commit: k.good2 },
      expect: /secrets\.env is missing: ANTHROPIC_API_KEY/,
    },
    { name: 'unknown commit', opts: { source: k.dir, commit: 'no-such-branch' }, expect: /does not resolve/ },
    { name: 'unknown commit id', opts: { source: k.dir, commit: 'e'.repeat(40) }, expect: /does not resolve/ },
    { name: 'option-shaped commit', opts: { source: k.dir, commit: '--output=x' }, expect: /--commit must name/ },
    { name: 'not a repository', opts: { source: notRepo, commit: 'HEAD' }, expect: /not a Git checkout/ },
    { name: 'not a folder', opts: { source: path.join(root, 'nowhere'), commit: 'HEAD' }, expect: /not a folder/ },
    {
      name: 'missing record',
      setup: () => fs.renameSync(record, `${record}.away`),
      undo: () => fs.renameSync(`${record}.away`, record),
      opts: { source: k.dir, commit: k.good2 },
      expect: /no record at/,
    },
    {
      name: 'lock held',
      setup: function () {
        this.lock = acquireFileLockSync(path.join(dir, '.house.lock'), 1000)
        assert.ok(this.lock)
      },
      undo: function () {
        this.lock.release()
      },
      opts: { source: k.dir, commit: k.good2 },
      expect: /\.house\.lock is held/,
    },
    { name: 'already current', opts: { source: k.dir, commit: 'good-tag' }, expect: /already the current release/ },
    { name: 'no name', opts: { source: k.dir, commit: k.good2, by: ' ' }, expect: /--by=<name>/ },
    { name: 'a secret as the name', opts: { source: k.dir, commit: k.good2, by: PLANT_ADMIN }, expect: /--by holds a value from secrets\.env/ },
  ]
  for (const c of cases) {
    c.setup?.()
    try {
      const before = snapshot(dir)
      const { deps: d, lines } = deps(null)
      const res = await installRelease(dir, { by: 'keeper', ...c.opts }, d)
      assert.equal(res.code, 2, `${c.name}: ${lines.join('\n')}`)
      assert.equal(res.outcome, 'refused', c.name)
      assert.match(lines.join('\n'), c.expect, c.name)
      assert.match(lines.join('\n'), /nothing was changed/, c.name)
      assert.deepEqual(snapshot(dir), before, `${c.name}: the house changed`)
      assertNoSecrets(lines.join('\n'), c.name)
    } finally {
      c.undo?.()
    }
  }
  // The CLI refuses a missing restart choice, and a unit name with a shell character, before anything.
  const before = snapshot(dir)
  for (const args of [
    ['install', k.dir, `--commit=${k.good2}`, '--by=keeper'],
    ['install', k.dir, `--commit=${k.good2}`, '--by=keeper', '--unit=a;b'],
    ['install', k.dir, `--commit=${k.good2}`, '--by=keeper', '--unit=x', '--no-restart'],
    ['install', k.dir, `--commit=${k.good2}`, '--no-restart'],
    ['rollback', '--by=keeper'],
  ]) {
    const res = spawnSync(process.execPath, [HOUSE_CLI, ...args, `--house=${dir}`], { encoding: 'utf8', env: cleanEnv(root), cwd: root })
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stdout}${res.stderr}`)
    assertNoSecrets(res.stdout + res.stderr, args.join(' '))
  }
  assert.deepEqual(snapshot(dir), before)
  assertNoSecrets(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), 'install-log.jsonl')
})

// ── 6 ──
test('a process killed between the two link moves leaves a house that starts, and status says the install was cut short', async (t) => {
  const k = kitSource()
  const { root, dir } = await newHouse(t)
  const first = deps(null)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good, by: 'keeper' }, first.deps)).code, 0)

  const mod = (f) => JSON.stringify(pathToFileURL(path.join(RUNTIME, 'src', 'kernel', f)).href)
  const killed =
    `const { installRelease } = await import(${mod('house-install.ts')})\n` +
    `const { loopbackGet } = await import(${mod('house-loopback.ts')})\n` +
    'const [dir, source, commit] = process.argv.slice(1)\n' +
    'await installRelease(dir, { source, commit, by: "keeper" }, {\n' +
    '  get: loopbackGet, restart: async () => {}, out: (l) => process.stdout.write(l + "\\n"), waitMs: 1000,\n' +
    '  hooks: { betweenLinks: () => process.exit(9) },\n' +
    '})\n'
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', killed, '--', dir, k.dir, k.good2], {
    encoding: 'utf8',
    env: cleanEnv(root),
  })
  assert.equal(res.status, 9, res.stderr)
  assertNoSecrets(res.stdout + res.stderr, 'killed install')
  // previous and current are on the same old release: harmless.
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good))
  assert.equal(linkOf(dir, 'previous'), path.join('releases', k.good))
  assert.equal(readLog(dir).at(-1).event, 'install_started')

  const status = spawnSync(process.execPath, [HOUSE_CLI, 'status', `--house=${dir}`], { encoding: 'utf8', env: cleanEnv(root), cwd: root })
  assert.equal(status.status, 0, status.stderr)
  assert.match(status.stdout, /current release:\s+[0-9a-f]{40}/)
  assert.match(status.stdout, /last install-log event: install_started/)
  assert.match(status.stdout, /WARNING: .*install was cut short/)
  assertNoSecrets(status.stdout + status.stderr, 'status')

  // The house starts, on the old release.
  const keeper = brainKeeper(t, dir)
  await keeper.restart()
  const until = Date.now() + 20_000
  let h = null
  while (Date.now() < until && !(h = await health(dir))) await sleep(100)
  assert.equal(h?.body.release, k.good)

  // The dead install's lock is taken over: a new install goes through.
  const again = deps(keeper)
  const res2 = await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, again.deps)
  assert.equal(res2.code, 0, again.lines.join('\n'))
  assert.equal((await health(dir)).body.release, k.good2)
  const after = spawnSync(process.execPath, [HOUSE_CLI, 'status', `--house=${dir}`], { encoding: 'utf8', env: cleanEnv(root), cwd: root })
  assert.doesNotMatch(after.stdout, /cut short/)
  assertNothingLeaked(dir, again.lines, keeper)
})

// ── 7 ──
test('no cloud: every URL is on 127.0.0.1 and every program is git, tar, node or systemctl', async (t) => {
  const k = kitSource()
  const { dir } = await newHouse(t)
  const keeper = brainKeeper(t, dir)
  const urls = []
  const programs = []
  const get = (url, opts) => {
    urls.push(url)
    return loopbackGet(url, opts)
  }
  const unit = 'sol27-brain@house_1.service'
  const run = async (program, args, opts) => {
    programs.push({ program, args: [...args] })
    if (program === 'systemctl') {
      // Stand in for the service manager: record the call, restart the test's brain.
      await keeper.restart()
      return { code: 0, stdout: '', stderr: '' }
    }
    return defaultProcessStarter(program, args, opts)
  }
  const restart = unitRestarter(unit, run)
  const lines = []
  const d = { run, get, restart, out: (l) => lines.push(l), waitMs: 5_000, pollMs: 100 }

  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good, by: 'keeper' }, d)).code, 0, lines.join('\n'))
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, d)).code, 0, lines.join('\n'))
  assert.equal((await rollbackRelease(dir, { by: 'keeper' }, d)).code, 0, lines.join('\n'))
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.bad, by: 'keeper' }, d)).code, 1, lines.join('\n'))
  assert.equal((await checkRelease(dir, d)).code, 0, lines.join('\n'))
  assert.equal((await health(dir)).body.release, k.good)

  assert.ok(urls.length > 0 && programs.length > 0)
  for (const u of urls) {
    const parsed = new URL(u)
    assert.equal(parsed.protocol, 'http:', u)
    assert.equal(parsed.hostname, '127.0.0.1', u)
  }
  for (const p of programs) assert.ok(HOUSE_PROGRAMS.includes(p.program), p.program)
  assert.deepEqual(new Set(programs.map((p) => p.program)), new Set(['git', 'tar', 'node', 'systemctl']))
  for (const p of programs.filter((x) => x.program === 'systemctl')) assert.deepEqual(p.args, ['restart', unit])
  // No secret value in any argument list.
  assertNoSecrets(JSON.stringify(programs), 'argument lists')
  assertNoSecrets(JSON.stringify(urls), 'URLs')
  assertNothingLeaked(dir, lines, keeper)

  // The real client and starter refuse anything else.
  await assert.rejects(loopbackGet('http://example.org/health', { timeoutMs: 100 }), /only 127\.0\.0\.1/)
  await assert.rejects(loopbackGet('http://localhost:1/health', { timeoutMs: 100 }), /only 127\.0\.0\.1/)
  await assert.rejects(loopbackGet('https://127.0.0.1:1/health', { timeoutMs: 100 }), /plain http/)
  await assert.rejects(loopbackGet('http://u:p@127.0.0.1:1/health', { timeoutMs: 100 }), /no user/)
  await assert.rejects(defaultProcessStarter('curl', ['http://example.org']), /do not start/)
  for (const bad of ['a;b', '-x', 'a b', 'a/b', '$(x)', '']) assert.ok(unitNameProblem(bad), bad)
  assert.equal(unitNameProblem(unit), null)
})

// ── 9 ──
test('--no-restart then check: the keeper restarts, check walks and logs one line', async (t) => {
  const { root, dir, k, keeper } = await houseOnGood(t)
  const cli = (args) => spawnSync(process.execPath, [HOUSE_CLI, ...args, `--house=${dir}`], { encoding: 'utf8', env: cleanEnv(root), cwd: root })

  const inst = cli(['install', k.dir, `--commit=${k.good2}`, '--by=keeper', '--no-restart'])
  assert.equal(inst.status, 0, inst.stdout + inst.stderr)
  assert.match(inst.stdout, /The keeper must restart the brain now/)
  // A host with no service manager is told the one command that starts the installed code.
  assert.ok(
    inst.stdout.includes(`node ${path.join(fs.realpathSync(dir), 'current', 'runtime', 'src', 'brain-service.ts')} --house=${fs.realpathSync(dir)}`) ||
      inst.stdout.includes(`node ${path.join(dir, 'current', 'runtime', 'src', 'brain-service.ts')} --house=${dir}`),
    inst.stdout
  )
  assert.match(inst.stdout, /house -- check/)
  assert.equal(readLog(dir).at(-1).event, 'installed_unchecked')
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good2))
  // Nothing restarted: the old brain still answers with the old release.
  assert.equal((await health(dir)).body.release, k.good)

  // A check before the restart fails plainly (and changes nothing but its log line).
  const links = [linkOf(dir, 'current'), linkOf(dir, 'previous')]
  const early = deps(null, { waitMs: 1_500 })
  const r1 = await checkRelease(dir, early.deps)
  assert.equal(r1.code, 3, early.lines.join('\n'))
  assert.equal(r1.reason, 'wrong_release')
  assert.equal(readLog(dir).at(-1).event, 'check_failed')
  assert.deepEqual([linkOf(dir, 'current'), linkOf(dir, 'previous')], links)

  await keeper.restart()
  const logLines = readLog(dir).length
  const check = cli(['check', '--wait=20'])
  assert.equal(check.status, 0, check.stdout + check.stderr)
  assert.match(check.stdout, /answers as it should/)
  assert.equal(readLog(dir).length, logLines + 1)
  assert.equal(readLog(dir).at(-1).event, 'checked')
  assert.equal(readLog(dir).at(-1).release, k.good2)
  assertNothingLeaked(dir, early.lines, keeper, inst.stdout + inst.stderr + check.stdout + check.stderr)
})

// ── 10 ──
test('first install with no old release: good, and bad (current stays on it and a person is needed)', async (t) => {
  const k = kitSource()
  // Good: covered by houseOnGood, checked here in full.
  const good = await houseOnGood(t)
  assert.equal(linkOf(good.dir, 'current'), path.join('releases', k.good))
  assert.equal(linkOf(good.dir, 'previous'), null)
  assert.deepEqual(installEvents(good.dir), ['install_started', 'installed'])
  assert.equal(readLog(good.dir).at(-1).from, null)
  assert.equal((await health(good.dir)).body.release, k.good)
  assertNothingLeaked(good.dir, good.firstLines, good.keeper)

  // Bad.
  const { dir } = await newHouse(t)
  const keeper = brainKeeper(t, dir)
  const { deps: d, lines } = deps(keeper, { waitMs: 3_000 })
  const res = await installRelease(dir, { source: k.dir, commit: k.bad, by: 'keeper' }, d)
  assert.equal(res.code, 3, lines.join('\n'))
  assert.equal(res.outcome, 'install_failed_first')
  assert.equal(res.reason, 'no_answer')
  assert.match(lines.join('\n'), /A PERSON IS NEEDED/)
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.bad))
  assert.equal(linkOf(dir, 'previous'), null)
  assert.deepEqual(installEvents(dir), ['install_started', 'install_failed_first'])
  assertNothingLeaked(dir, lines, keeper)
})

// ── rollback ──
test('an update that went back by itself leaves the way back to the release before', async (t) => {
  const { dir, k, keeper } = await houseOnGood(t)
  const install = async (commit) => {
    const { deps: d } = deps(keeper, { waitMs: 3_000 })
    return (await installRelease(dir, { source: k.dir, commit, by: 'keeper' }, d)).outcome
  }
  assert.equal(await install(k.bad), 'install_rolled_back')
  assert.equal(linkOf(dir, 'previous'), null, 'there was none before it')
  assert.equal(await install(k.good2), 'installed')
  assert.equal(await install(k.bad), 'install_rolled_back')
  assert.deepEqual([linkOf(dir, 'current'), linkOf(dir, 'previous')], [k.good2, k.good].map((c) => path.join('releases', c)))
  const { deps: d, lines } = deps(keeper)
  assert.equal((await rollbackRelease(dir, { by: 'keeper' }, d)).outcome, 'rolled_back', lines.join('\n'))
  assert.equal((await health(dir)).body.release, k.good)
})

test('rollback swaps current and previous, restarts and walks; it refuses with nothing to go back to', async (t) => {
  const { dir, k, keeper } = await houseOnGood(t)
  const none = deps(keeper)
  const r0 = await rollbackRelease(dir, { by: 'keeper' }, none.deps)
  assert.equal(r0.code, 2)
  assert.match(none.lines.join('\n'), /no previous release/)

  const up = deps(keeper)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, up.deps)).code, 0)
  const back = deps(keeper)
  const r1 = await rollbackRelease(dir, { by: 'keeper' }, back.deps)
  assert.equal(r1.code, 0, back.lines.join('\n'))
  assert.equal(r1.outcome, 'rolled_back')
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good))
  assert.equal(linkOf(dir, 'previous'), path.join('releases', k.good2))
  assert.equal((await health(dir)).body.release, k.good)
  assert.equal(readLog(dir).at(-1).event, 'rolled_back')
  assertNothingLeaked(dir, [...none.lines, ...up.lines, ...back.lines], keeper)
})

// ── a half-made release folder ──
test('a half-made release folder is removed and remade; a completed one is reused', async (t) => {
  const k = kitSource()
  const { dir } = await newHouse(t)
  const half = path.join(dir, 'releases', k.good)
  fs.mkdirSync(path.join(half, 'runtime'), { recursive: true })
  fs.writeFileSync(path.join(half, 'runtime', 'left-behind.txt'), 'half\n')
  fs.mkdirSync(path.join(dir, 'releases', '.tmp-left-by-a-cut-install'))
  const first = deps(null)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good, by: 'keeper' }, first.deps)).code, 0, first.lines.join('\n'))
  assert.ok(!fs.existsSync(path.join(half, 'runtime', 'left-behind.txt')))
  assert.ok(fs.existsSync(path.join(half, 'runtime', 'src', 'brain-service.ts')))
  assert.deepEqual(fs.readdirSync(path.join(dir, 'releases')), [k.good])
  // Reused when complete: the same folder (inode) after installing another and coming back to it.
  const ino = fs.statSync(half).ino
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, deps(null).deps)).code, 0)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good, by: 'keeper' }, deps(null).deps)).code, 0)
  assert.equal(fs.statSync(half).ino, ino)
})

// ── 12 ──
test('an error nothing expected is said plainly and is never reported as a rollback', async (t) => {
  const k = kitSource()
  const { dir } = await newHouse(t)
  const first = deps(null)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good, by: 'keeper' }, first.deps)).code, 0)

  const broke = deps(null, {
    hooks: {
      betweenLinks: () => {
        throw Object.assign(new Error(`no room left; ${PLANT_ADMIN}`), { code: 'ENOSPC' })
      },
    },
  })
  const res = await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, broke.deps)
  assert.equal(res.code, 3, broke.lines.join('\n'))
  assert.equal(res.outcome, 'stopped')
  assert.equal(res.current, k.good)
  const said = broke.lines.join('\n')
  assert.match(said, /stopped on an error it did not expect \(ENOSPC\)/)
  assert.match(said, /A PERSON IS NEEDED: this is not a rollback/)
  assert.doesNotMatch(said, /Rolled back/)
  // Only the error's code is shown, never its text.
  assert.doesNotMatch(said, /no room left/)
  assertNoSecrets(said, 'stopped install')
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good))

  // The lock was let go: the next install goes through.
  const again = deps(null)
  assert.equal((await installRelease(dir, { source: k.dir, commit: k.good2, by: 'keeper' }, again.deps)).code, 0, again.lines.join('\n'))
  assert.equal(linkOf(dir, 'current'), path.join('releases', k.good2))
})

// ── 13 ──
test('programs the house tools start get no caller secrets and Git may not fetch; a padded token is still a secret', async (t) => {
  const planted = 'planted-shell-secret-medlar-5512'
  process.env.SOME_SHELL_CREDENTIAL = planted
  t.after(() => delete process.env.SOME_SHELL_CREDENTIAL)
  const env = houseChildEnv()
  assert.deepEqual(
    Object.keys(env).filter((k) => k !== 'HOME').sort(),
    ['GIT_ALLOW_PROTOCOL', 'GIT_NO_LAZY_FETCH', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', 'LANG', 'PATH']
  )
  assert.equal(env.GIT_NO_LAZY_FETCH, '1')
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'file')
  assert.ok(!JSON.stringify(env).includes(planted), 'a credential in the caller\'s shell reached a child')

  // A token written with spaces inside its quotes: the brain uses it trimmed, so trimmed it is a secret too.
  const { dir } = await newHouse(t)
  const file = path.join(dir, 'secrets.env')
  const padded = fs.readFileSync(file, 'utf8').replace(PLANT_ADMIN, `"  ${PLANT_ADMIN}  "`)
  assert.ok(padded.includes(`"  ${PLANT_ADMIN}  "`))
  fs.writeFileSync(file, padded, { mode: 0o600 })
  assert.equal(holdsASecretValue(dir, PLANT_ADMIN), true)
  const res = await installRelease(dir, { source: kitSource().dir, commit: 'good-tag', by: PLANT_ADMIN }, deps(null).deps)
  assert.equal(res.code, 2)
  assert.ok(!fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8').includes(PLANT_ADMIN))
})
