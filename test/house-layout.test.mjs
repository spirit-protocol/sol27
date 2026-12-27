import test from 'node:test'
import { makers } from '../runtime/src/kernel/makers/index.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  enterHouse,
  HOST_FACTS,
  houseFingerprint,
  initHouse,
  missingSecrets,
  placeOfEnv,
  readHouse,
  readSecrets,
  requiredSecretNames,
  ROOM_KEY_PREFIX,
  setHouseFact,
  systemdUnit,
} from '../runtime/src/kernel/house.ts'
import { acquireFileLockSync } from '../runtime/src/kernel/file-lock.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME = path.join(REPO_ROOT, 'runtime')
const HOUSE_CLI = path.join(RUNTIME, 'scripts/house.ts')
const EXAMPLE_RECORD = path.join(REPO_ROOT, 'example-record')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A minimal environment for a child: no settings at all. */
const cleanEnv = (home, extra = {}) => ({ PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, ...extra })

function tmpDir(t, prefix = 'sol27-house-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return fs.realpathSync(dir)
}

function newHouse(t, opts) {
  const root = tmpDir(t)
  const dir = path.join(root, 'house')
  initHouse(dir, opts)
  return dir
}

function git(dir, args) {
  return execFileSync('git', ['-c', 'user.name=House Test', '-c', 'user.email=house@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** Copy the example record into `dir`; as a Git repository with one commit when `asRepo`. */
function placeRecord(dir, asRepo = false) {
  fs.cpSync(EXAMPLE_RECORD, dir, { recursive: true })
  if (asRepo) {
    git(dir, ['init', '--quiet'])
    git(dir, ['add', '-A'])
    git(dir, ['commit', '--quiet', '-m', 'example record'])
  }
}

function runCli(args, home) {
  return spawnSync(process.execPath, [HOUSE_CLI, ...args], { encoding: 'utf8', env: cleanEnv(home), cwd: home })
}

const modeOf = (p) => fs.statSync(p).mode & 0o777

function writeSecrets(houseDir, text, mode = 0o600) {
  const file = path.join(houseDir, 'secrets.env')
  fs.writeFileSync(file, text)
  fs.chmodSync(file, mode)
}

// ── 1 ──
test('init lays out the house with the right modes, makes no record, and refuses to run twice', (t) => {
  const root = tmpDir(t)
  const dir = path.join(root, 'house')
  const res = runCli(['init', `--house=${dir}`], root)
  assert.equal(res.status, 0, res.stderr)

  assert.ok(fs.statSync(path.join(dir, 'releases')).isDirectory())
  // A house folder that init makes is closed to other users; one that was there keeps its mode.
  assert.equal(modeOf(dir), 0o700)
  const kept = path.join(root, 'kept')
  fs.mkdirSync(kept, { mode: 0o755 })
  fs.chmodSync(kept, 0o755)
  assert.equal(runCli(['init', `--house=${kept}`], root).status, 0)
  assert.equal(modeOf(kept), 0o755)
  assert.equal(modeOf(path.join(dir, 'sealed')), 0o700)
  assert.equal(modeOf(path.join(dir, 'keys')), 0o700)
  assert.equal(modeOf(path.join(dir, 'secrets.env')), 0o600)
  assert.equal(fs.readFileSync(path.join(dir, 'secrets.env'), 'utf8'), '')
  assert.equal(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), '')
  assert.equal(fs.existsSync(path.join(dir, 'record')), false, 'init never creates a record')
  assert.equal(fs.existsSync(path.join(dir, 'current')), false)
  assert.equal(fs.existsSync(path.join(dir, 'previous')), false)

  const json = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'))
  assert.equal(json.schema, 'sol27-house/1')
  assert.equal(json.port, 2727)
  assert.equal(json.stopGraceSec, 150)
  assert.equal(json.record, 'record')

  const view = readHouse(dir)
  assert.equal(view.paths.record, path.join(dir, 'record'))
  assert.equal(view.current, null)
  assert.equal(view.previous, null)

  const before = fs.readFileSync(path.join(dir, 'house.json'), 'utf8')
  const again = runCli(['init', `--house=${dir}`], root)
  assert.equal(again.status, 2)
  assert.match(again.stderr, /already holds a house/)
  assert.throws(() => initHouse(dir), /already holds a house/)
  assert.equal(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'), before)

  // --record is written into house.json; the folder is still not created.
  const other = path.join(root, 'other')
  const elsewhere = path.join(root, 'agent-record')
  assert.equal(runCli(['init', `--house=${other}`, `--record=${elsewhere}`], root).status, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, 'house.json'), 'utf8')).record, elsewhere)
  assert.equal(readHouse(other).paths.record, elsewhere)
  assert.equal(fs.existsSync(elsewhere), false, 'init never creates a record')
})

// ── 2 ──
test('house.json refuses an unknown field and a secret name; secrets.env refuses a host fact name', (t) => {
  const dir = newHouse(t)
  const file = path.join(dir, 'house.json')
  const good = JSON.parse(fs.readFileSync(file, 'utf8'))

  fs.writeFileSync(file, JSON.stringify({ ...good, colour: 'blue' }))
  assert.throws(() => readHouse(dir), /"colour" is not a field of house\.json/)

  fs.writeFileSync(file, JSON.stringify({ ...good, SOL27_BRAIN_PORT: 1 }))
  assert.throws(() => readHouse(dir), /the field for it is "port"/)

  const planted = 'sk-house-json-planted-value-77'
  for (const key of ['ANTHROPIC_API_KEY', 'adminToken', 'SOL27_ROOM_KEY_STUDIO']) {
    fs.writeFileSync(file, JSON.stringify({ ...good, [key]: planted }))
    assert.throws(
      () => readHouse(dir),
      (err) => /belongs in secrets\.env/.test(err.message) && !err.message.includes(planted)
    )
  }

  fs.writeFileSync(file, JSON.stringify(good))
  assert.throws(() => setHouseFact(dir, 'ANTHROPIC_API_KEY', planted, 'keeper'), /belongs in secrets\.env/)
  assert.throws(() => setHouseFact(dir, 'colour', 'blue', 'keeper'), /not a field/)

  // A path fact may not point into the code.
  assert.throws(() => setHouseFact(dir, 'record', 'releases/abc/record', 'keeper'), /may not point into the code/)
  assert.throws(() => setHouseFact(dir, 'record', 'current/record', 'keeper'), /may not point into the code/)

  writeSecrets(dir, 'SOL27_BRAIN_PORT=9999\n')
  assert.throws(() => readSecrets(dir), /SOL27_BRAIN_PORT is a host fact: it belongs in house\.json as "port"/)
  writeSecrets(dir, 'PORT=9999\n')
  assert.throws(() => readSecrets(dir), /belongs in house\.json/)
  writeSecrets(dir, 'SOME_OTHER_SETTING=x\n')
  assert.throws(() => readSecrets(dir), /not a secret this runtime reads/)
  writeSecrets(dir, '# a comment\nANTHROPIC_API_KEY="sk-a"\nSOL27_ROOM_KEY_STUDIO=room-key-1\n')
  assert.deepEqual([...readSecrets(dir).keys()].sort(), ['ANTHROPIC_API_KEY', 'SOL27_ROOM_KEY_STUDIO'])
  assert.equal(readSecrets(dir).get('ANTHROPIC_API_KEY'), 'sk-a')
})

// ── 3 ──
test('set changes exactly one field, leaves the others byte for byte, logs who and when; no --by is refused', (t) => {
  const dir = newHouse(t)
  const file = path.join(dir, 'house.json')
  const log = path.join(dir, 'install-log.jsonl')
  const home = path.dirname(dir)

  const noBy = runCli(['set', 'port', '8123', `--house=${dir}`], home)
  assert.equal(noBy.status, 2)
  assert.match(noBy.stderr, /--by/)
  assert.throws(() => setHouseFact(dir, 'port', 8123, ''), /--by/)
  assert.equal(fs.readFileSync(log, 'utf8'), '')

  const before = fs.readFileSync(file, 'utf8').split('\n')
  const t0 = Date.now()
  const res = runCli(['set', 'port', '8123', '--by=keeper-one', `--house=${dir}`], home)
  assert.match(res.stdout, /restart it for the change to take effect/)
  assert.equal(res.status, 0, res.stderr)
  const after = fs.readFileSync(file, 'utf8').split('\n')
  assert.equal(after.length, before.length)
  const changed = after.map((line, i) => (line === before[i] ? null : i)).filter((i) => i !== null)
  assert.equal(changed.length, 1, 'exactly one line of house.json changed')
  assert.match(after[changed[0]], /"port": 8123/)

  const lines = fs.readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  const entry = JSON.parse(lines[0])
  assert.equal(entry.event, 'setting')
  assert.equal(entry.field, 'port')
  assert.equal(entry.old, 2727)
  assert.equal(entry.new, 8123)
  assert.equal(entry.by, 'keeper-one')
  assert.ok(Date.parse(entry.at) >= t0 - 1000 && Date.parse(entry.at) <= Date.now() + 1000)

  // An invalid value changes nothing and logs nothing.
  const bad = runCli(['set', 'port', '70000', '--by=keeper-one', `--house=${dir}`], home)
  assert.equal(bad.status, 2)
  assert.deepEqual(fs.readFileSync(file, 'utf8').split('\n'), after)
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1)

  // stopGraceSec prints the service stop timeout it now needs.
  const grace = runCli(['set', 'stopGraceSec', '40', '--by=keeper-one', `--house=${dir}`], home)
  assert.equal(grace.status, 0, grace.stderr)
  assert.match(grace.stdout, /at least 45 seconds/)
  assert.match(systemdUnit(dir), /^TimeoutStopSec=45$/m)
  assert.match(systemdUnit(dir), new RegExp(`^User=${process.getuid()}$`, 'm'), 'the brain runs as the owner of the home, not as root')

  // A backup fact is read by the backup and install commands, not the brain: no restart is asked for.
  const bk = runCli(['set', 'backupMaxAgeHours', '30', '--by=keeper-one', `--house=${dir}`], home)
  assert.equal(bk.status, 0, bk.stderr)
  assert.match(bk.stdout, /No restart is needed/)
  assert.doesNotMatch(bk.stdout, /restart it for the change/)

  // No temporary file is left behind.
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [])
})

// ── 4 ──
test('secrets.env readable by group or others is refused, and the error holds no secret value', (t) => {
  const dir = newHouse(t)
  const planted = 'sk-loose-planted-secret-4412'
  writeSecrets(dir, `ANTHROPIC_API_KEY=${planted}\n`, 0o644)
  assert.throws(
    () => readSecrets(dir),
    (err) => /chmod 600/.test(err.message) && !err.message.includes(planted)
  )
  assert.throws(
    () => enterHouse(dir, {}),
    (err) => /chmod 600/.test(err.message) && !err.message.includes(planted)
  )
  // A malformed line is refused by line number, without its value.
  writeSecrets(dir, `ANTHROPIC_API_KEY=${planted}\nANTHROPIC_API_KEY=${planted}\n`)
  assert.throws(
    () => readSecrets(dir),
    (err) => /line 2/.test(err.message) && !err.message.includes(planted)
  )
})

// ── 5 ──
test('status never prints a secret value', (t) => {
  const dir = newHouse(t)
  placeRecord(path.join(dir, 'record'))
  const planted = 'sk-status-planted-secret-9081'
  const roomKey = 'room-key-planted-5566'
  writeSecrets(dir, `ANTHROPIC_API_KEY=${planted}\nSOL27_ROOM_KEY_STUDIO=${roomKey}\n`)
  const res = runCli(['status', `--house=${dir}`], path.dirname(dir))
  assert.equal(res.status, 0, res.stderr)
  const all = res.stdout + res.stderr
  assert.ok(!all.includes(planted) && !all.includes(roomKey), 'status printed a secret value')
  assert.match(res.stdout, /present: ANTHROPIC_API_KEY, SOL27_ROOM_KEY_STUDIO/)
  assert.match(res.stdout, /needed secrets: all present/)
  assert.match(res.stdout, /Record: .*\(present/)
  // A room key satisfies the room, but install and check need the admin token itself: said plainly.
  assert.match(res.stdout, /missing for install and check: SOL27_ADMIN_TOKEN \(at least 16 characters\)/)
  const adminToken = 'admin-token-planted-7788-long'
  writeSecrets(dir, `ANTHROPIC_API_KEY=${planted}\nSOL27_ROOM_KEY_STUDIO=${roomKey}\nSOL27_ADMIN_TOKEN=${adminToken}\n`)
  const withAdmin = runCli(['status', `--house=${dir}`], path.dirname(dir))
  assert.doesNotMatch(withAdmin.stdout, /missing for install and check/)
  assert.ok(!(withAdmin.stdout + withAdmin.stderr).includes(adminToken), 'status printed the admin token')
  writeSecrets(dir, `ANTHROPIC_API_KEY=${planted}\nSOL27_ROOM_KEY_STUDIO=${roomKey}\n`)

  // Loose permissions: still no value, and it says why.
  fs.chmodSync(path.join(dir, 'secrets.env'), 0o640)
  const loose = runCli(['status', `--house=${dir}`], path.dirname(dir))
  assert.ok(!(loose.stdout + loose.stderr).includes(planted))
  assert.match(loose.stdout, /chmod 600/)

  // Missing: with only the provider key, the studio room key is named as missing.
  writeSecrets(dir, `ANTHROPIC_API_KEY=${planted}\n`)
  const missing = runCli(['status', `--house=${dir}`], path.dirname(dir))
  assert.match(missing.stdout, /missing: SOL27_ROOM_KEY_STUDIO/)
  assert.ok(!(missing.stdout + missing.stderr).includes(planted))
})

/** A fake release: a copy of the runtime, with poison settings planted where `.env.local` is read. */
function fakeRelease(houseDir, name, poison) {
  const rel = path.join(houseDir, 'releases', name)
  fs.mkdirSync(rel, { recursive: true })
  // Never copy a developer's own .env.local (it may be a link to their real settings).
  fs.cpSync(RUNTIME, path.join(rel, 'runtime'), { recursive: true, filter: (src) => path.basename(src) !== '.env.local' })
  fs.cpSync(path.join(RUNTIME, '..', 'record'), path.join(rel, 'record'), { recursive: true })
  const envLocal = `SOL27_BRAIN_PORT=1\nSOL27_TIMEZONE=${poison}\nANTHROPIC_API_KEY=${poison}\n`
  fs.writeFileSync(path.join(rel, '.env.local'), envLocal)
  fs.writeFileSync(path.join(rel, 'runtime', '.env.local'), envLocal)
  fs.writeFileSync(
    path.join(rel, 'house.json'),
    JSON.stringify({ schema: 'sol27-house/1', host: '0.0.0.0', port: 1, stopGraceSec: 1, record: 'r', sealed: 's', keys: 'k' })
  )
  return rel
}

/**
 * Run `startSettings` in a child from `cwd`, with the given module. The child prints only the names
 * asked for and whether `watch` appears in any value, never its whole environment: a developer's
 * own `.env.local` may hold real keys, and test output is kept.
 */
function probeSettings(houseModule, cwd, args, env, names, watch = null) {
  const code =
    `const { startSettings } = await import(${JSON.stringify(pathToFileURL(houseModule).href)});\n` +
    `const r = await startSettings(process.argv.slice(1));\n` +
    `const names = ${JSON.stringify(names)};\n` +
    `const watch = ${JSON.stringify(watch)};\n` +
    'const env = Object.fromEntries(names.filter((n) => n in process.env).map((n) => [n, process.env[n]]));\n' +
    'const watchSeen = watch === null ? null : Object.values(process.env).some((v) => String(v).includes(watch));\n' +
    'process.stdout.write(JSON.stringify({ mode: r.mode, env, watchSeen }));'
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code, '--', ...args], { cwd, env, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  return JSON.parse(res.stdout)
}

// ── 6 ──
test('nothing under a release folder is a setting', (t) => {
  const dir = newHouse(t)
  const poison = 'POISON-from-a-release-3141'
  placeRecord(path.join(dir, 'record'))
  const rel = fakeRelease(dir, 'abc123', poison)
  fs.symlinkSync(path.join('releases', 'abc123'), path.join(dir, 'current'))
  writeSecrets(dir, 'ANTHROPIC_API_KEY=sk-the-real-one\n')
  const houseModule = path.join(dir, 'current', 'runtime', 'src', 'kernel', 'house.ts')

  for (const [label, args, extra] of [
    ['--house', [`--house=${dir}`], {}],
    ['SOL27_HOUSE', [], { SOL27_HOUSE: dir }],
  ]) {
    const out = probeSettings(
      houseModule,
      rel,
      args,
      cleanEnv(rel, extra),
      ['SOL27_BRAIN_PORT', 'SOL27_BRAIN_HOST', 'SOL27_RECORD_DIR', 'ANTHROPIC_API_KEY', 'SOL27_HOUSE'],
      poison
    )
    assert.equal(out.mode, 'house', label)
    assert.equal(out.watchSeen, false, `${label}: a release's .env.local reached the environment`)
    assert.equal(out.env.SOL27_BRAIN_PORT, '2727', `${label}: port must come from the house's house.json`)
    assert.equal(out.env.SOL27_BRAIN_HOST, '127.0.0.1', `${label}: the stray house.json was read`)
    assert.equal(out.env.SOL27_RECORD_DIR, path.join(dir, 'record'))
    assert.equal(out.env.ANTHROPIC_API_KEY, 'sk-the-real-one')
    assert.equal(out.env.SOL27_HOUSE, dir)
  }

  // Control: the same code from the same folder outside a house does read the poison, so the
  // checks above would see it.
  const control = probeSettings(houseModule, rel, ['--record=x'], cleanEnv(rel), ['SOL27_TIMEZONE'], poison)
  assert.equal(control.mode, 'plain')
  assert.equal(control.watchSeen, true)
  assert.equal(control.env.SOL27_TIMEZONE, poison)
})

// ── 11 ──
test('without --house and SOL27_HOUSE, start-up reads .env.local as before', (t) => {
  const cwd = tmpDir(t)
  fs.writeFileSync(path.join(cwd, '.env.local'), 'SOL27_TIMEZONE=Europe/Paris\nSOL27_BRAIN_PORT=4555\n')
  // This runs the checkout's own runtime, so loadEnv also reads <checkout>/runtime/.env.local if a
  // developer has one: the probe prints only the planted names.
  const out = probeSettings(path.join(RUNTIME, 'src/kernel/house.ts'), cwd, ['--record=x'], cleanEnv(cwd), [
    'SOL27_TIMEZONE',
    'SOL27_BRAIN_PORT',
    'SOL27_HOUSE',
  ])
  assert.equal(out.mode, 'plain')
  assert.equal(out.env.SOL27_TIMEZONE, 'Europe/Paris')
  assert.equal(out.env.SOL27_BRAIN_PORT, '4555')
  assert.equal(out.env.SOL27_HOUSE, undefined)
})

async function freePort() {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return port
}

function startBrain(t, entry, args, env, cwd) {
  const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
  child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  return { child, exited, output: () => ({ stdout, stderr }) }
}

// ── 7 ──
test('in a house the environment carries no settings: the brain listens on house.json, and refuses an env setting', async (t) => {
  const dir = newHouse(t)
  placeRecord(path.join(dir, 'record'))
  fakeRelease(dir, 'abc123', 'POISON-brain-2718')
  fs.symlinkSync(path.join('releases', 'abc123'), path.join(dir, 'current'))
  const port = await freePort()
  setHouseFact(dir, 'port', port, 'test')
  setHouseFact(dir, 'stopGraceSec', 2, 'test')
  // Run through `current`, as the service file does.
  const entry = path.join(dir, 'current', 'runtime', 'src', 'brain-service.ts')

  const ok = startBrain(t, entry, [`--house=${dir}`], cleanEnv(dir), dir)
  const startedAt = Date.now()
  while (!/listening on http:\/\/127\.0\.0\.1:(\d+)/.test(ok.output().stdout)) {
    if (Date.now() - startedAt > 10_000) throw new Error(`brain did not start: ${ok.output().stderr}`)
    if (ok.child.exitCode !== null) throw new Error(`brain exited early: ${ok.output().stderr}`)
    await sleep(25)
  }
  assert.equal(Number(ok.output().stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)[1]), port)
  assert.match(ok.output().stdout, new RegExp(`record=${path.join(dir, 'record').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  const res = await fetch(`http://127.0.0.1:${port}/healthz`)
  assert.equal(res.status, 200)
  const second = startBrain(t, entry, [`--house=${dir}`], cleanEnv(dir), dir)
  assert.equal((await second.exited).code, 2)
  assert.ok(second.output().stderr.includes(`port ${port} is taken`) && second.output().stderr.includes(`npm run house -- set port ${port + 1} --by="Your Name" --house=${dir}`), second.output().stderr)
  ok.child.kill('SIGTERM')
  assert.equal((await ok.exited).code, 0, ok.output().stderr)

  const planted = 'sk-env-planted-1618'
  const refused = startBrain(
    t,
    entry,
    [`--house=${dir}`],
    cleanEnv(dir, { SOL27_BRAIN_PORT: '4321', ANTHROPIC_API_KEY: planted }),
    dir
  )
  const { code } = await refused.exited
  const { stdout, stderr } = refused.output()
  assert.notEqual(code, 0)
  assert.match(stderr, /the environment carries SOL27_BRAIN_PORT\./)
  assert.ok(!stderr.includes(planted) && !stderr.includes('4321'), 'the refusal printed a value')
  assert.doesNotMatch(stdout, /listening/)

  // A maker's key that the shell exports for other programs is set aside, and said when the home has none.
  // So is what another program calls MCP_..., in silence: a coding assistant sets such names in every shell.
  const shell = { ANTHROPIC_API_KEY: planted, OPENAI_API_KEY: planted, MCP_CONNECTION_WAIT: 'no', MCP_FERN_TOKEN: planted }
  fs.appendFileSync(path.join(dir, 'secrets.env'), 'OPENAI_API_KEY=the-homes-own\n', { mode: 0o600 })
  const env = { ...shell }
  const said = []
  t.mock.method(console, 'error', (line) => said.push(line))
  enterHouse(dir, env)
  t.mock.restoreAll()
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.OPENAI_API_KEY, 'the-homes-own')
  assert.deepEqual([env.MCP_CONNECTION_WAIT, env.MCP_FERN_TOKEN], [undefined, undefined])
  assert.equal(said.length, 1)
  assert.match(said[0], /^ANTHROPIC_API_KEY in your shell is not used/)

  // The generic PORT that the brain also reads is refused in a house too.
  const portAlias = startBrain(t, entry, [`--house=${dir}`], cleanEnv(dir, { PORT: '8080' }), dir)
  assert.notEqual((await portAlias.exited).code, 0)
  assert.match(portAlias.output().stderr, /\bPORT\b/)
})

/** Every environment name the given source text reads or mentions. */
function envNamesIn(text) {
  const names = new Set()
  const constants = new Set([...text.matchAll(/\bconst\s+(SOL27_[A-Z0-9_]+)\s*=/g)].map((m) => m[1]))
  for (const m of text.matchAll(/\bSOL27_[A-Z0-9_]+/g)) if (!constants.has(m[0])) names.add(m[0])
  for (const m of text.matchAll(/\benv(?:\.([A-Z][A-Z0-9_]*)\b|\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\])/g)) {
    names.add(m[1] ?? m[2])
  }
  return names
}

function placed(name) {
  if (name.endsWith('_') && name.startsWith('SOL27_')) return ROOM_KEY_PREFIX.startsWith(name) || name === ROOM_KEY_PREFIX
  return placeOfEnv(name).place !== null
}

function tsFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => path.join(e.parentPath, e.name))
}

// ── 8 ──
test('every setting the runtime reads has a place', () => {
  const names = new Map()
  for (const file of [...tsFiles(path.join(RUNTIME, 'src')), ...tsFiles(path.join(RUNTIME, 'scripts'))]) {
    for (const n of envNamesIn(fs.readFileSync(file, 'utf8'))) {
      if (!names.has(n)) names.set(n, path.relative(REPO_ROOT, file))
    }
  }
  // Each maker's file names its own key.
  for (const m of makers()) names.set(m.key, `the maker ${m.id}`)
  // The scan must actually see the runtime's settings, or it proves nothing.
  for (const known of ['SOL27_RECORD_DIR', 'SOL27_BRAIN_PORT', 'ANTHROPIC_API_KEY', 'GOOGLE_AI_API_KEY', 'SOL27_INSTANCE', 'SOL27_BUILD', 'PORT']) {
    assert.ok(names.has(known), `the scan missed ${known}`)
  }
  assert.ok(names.size >= 30, `the scan found only ${names.size} names`)
  const unplaced = [...names].filter(([n]) => !placed(n)).map(([n, f]) => `${n} (${f})`)
  assert.deepEqual(unplaced, [], 'environment names with no place in the house table')

  // A name added later without a place fails.
  assert.equal(placed([...envNamesIn('const x = process.env.SOL27_SOMETHING_NEW')][0]), false)
  // Every host fact feeds a name the runtime reads.
  for (const fact of HOST_FACTS) assert.ok(names.has(fact.env), `host fact ${fact.field} feeds ${fact.env}, which nothing reads`)
})

// ── 9 ──
test('the fingerprint follows the settings and the record, and not the code', (t) => {
  const dir = newHouse(t)
  const recordDir = path.join(dir, 'record')
  placeRecord(recordDir, true)
  const f0 = houseFingerprint(dir)
  assert.equal(f0.recordUncommitted, 0)
  assert.match(f0.recordHead, /^[0-9a-f]{40}$/)

  // The code moves: releases added, current and previous set and swapped.
  for (const r of ['r1', 'r2']) {
    fs.mkdirSync(path.join(dir, 'releases', r, 'runtime'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'releases', r, 'runtime', 'x.ts'), `// ${r}\n`)
  }
  fs.symlinkSync('releases/r1', path.join(dir, 'current'))
  assert.deepEqual(houseFingerprint(dir), f0)
  fs.symlinkSync('releases/r2', path.join(dir, 'previous'))
  fs.renameSync(path.join(dir, 'current'), path.join(dir, 'swap'))
  fs.renameSync(path.join(dir, 'previous'), path.join(dir, 'current'))
  fs.renameSync(path.join(dir, 'swap'), path.join(dir, 'previous'))
  assert.equal(readHouse(dir).current, path.join(dir, 'releases', 'r2'))
  assert.deepEqual(houseFingerprint(dir), f0)

  setHouseFact(dir, 'publicRateLimit', 7, 'test')
  const f1 = houseFingerprint(dir)
  assert.notEqual(f1.houseJson, f0.houseJson)
  assert.equal(f1.secrets, f0.secrets)

  writeSecrets(dir, 'SOL27_ADMIN_TOKEN=an-admin-token-of-length\n')
  const f2 = houseFingerprint(dir)
  assert.notEqual(f2.secrets, f1.secrets)
  assert.equal(f2.houseJson, f1.houseJson)

  // What a running brain writes under .cache/ (locks, journals) is not a change to the record.
  fs.mkdirSync(path.join(recordDir, '.cache', 'practice'), { recursive: true })
  fs.writeFileSync(path.join(recordDir, '.cache', 'practice', 'rhythm.lock'), '{"pid":1}\n')
  fs.writeFileSync(path.join(recordDir, '.cache', 'journal.jsonl'), '{"event":"x"}\n')
  assert.deepEqual(houseFingerprint(dir), f2)

  // An uncommitted transcript line is.
  const transcript = path.join(recordDir, 'rooms', 'studio', 'transcripts', '2026-12-19.jsonl')
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  fs.writeFileSync(transcript, '{"role":"user","text":"a line"}\n')
  const f3 = houseFingerprint(dir)
  assert.equal(f3.recordUncommitted, 1)
  assert.equal(f3.recordHead, f2.recordHead)

  git(recordDir, ['add', '-A', '--', '.', ':!.cache'])
  git(recordDir, ['commit', '--quiet', '-m', 'a transcript line'])
  const f4 = houseFingerprint(dir)
  assert.equal(f4.recordUncommitted, 0)
  assert.notEqual(f4.recordHead, f3.recordHead)

  // So is a changed MANIFEST.json (the format does not hash it, but it is the record's own).
  fs.writeFileSync(path.join(recordDir, 'MANIFEST.json'), `${fs.readFileSync(path.join(recordDir, 'MANIFEST.json'), 'utf8')}\n`)
  const f5 = houseFingerprint(dir)
  assert.equal(f5.recordUncommitted, 1)
  assert.equal(f5.recordHead, f4.recordHead)
})

/** Relative, non-type imports of a TypeScript file. */
function relativeImports(file) {
  const text = fs.readFileSync(file, 'utf8')
  const out = []
  for (const m of text.matchAll(/^\s*import\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
    if (!m[1] && m[2].startsWith('.')) out.push(path.resolve(path.dirname(file), m[2]))
  }
  return out
}

// ── 10 ──
test('the house code edits no cloud resource: no network module, no fetch, except the one loopback door', () => {
  const network = /from\s+['"](?:node:)?(?:http|https|net|tls|dgram|http2)['"]|import\(\s*['"](?:node:)?(?:http|https|net|tls|dgram|http2)['"]/
  // The one module allowed a network import: the walk's client to the house's own brain. It may
  // import node:http only, and connects to the fixed host 127.0.0.1 (house-install.test.mjs tests it).
  const LOOPBACK = path.join(RUNTIME, 'src/kernel/house-loopback.ts')
  const roots = [
    path.join(RUNTIME, 'src/kernel/house.ts'),
    path.join(RUNTIME, 'src/kernel/house-install.ts'),
    path.join(RUNTIME, 'src/kernel/house-backup.ts'),
    path.join(RUNTIME, 'scripts/house.ts'),
  ]
  const seen = new Set()
  const queue = [...roots]
  while (queue.length > 0) {
    const file = queue.shift()
    if (seen.has(file)) continue
    seen.add(file)
    const text = fs.readFileSync(file, 'utf8')
    if (file === LOOPBACK) {
      const imports = [...text.matchAll(/^\s*import\s+[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
      assert.deepEqual(imports, ['node:http'], 'the loopback door imports node:http and nothing else')
      assert.match(text, /export const LOOPBACK_HOST = '127\.0\.0\.1'/)
      assert.match(text, /\{ host: LOOPBACK_HOST,/, 'the loopback door connects to LOOPBACK_HOST only')
      assert.ok(!/\bfetch\s*\(/.test(text), 'the loopback door calls fetch(')
      continue
    }
    assert.doesNotMatch(text, network, `${path.relative(REPO_ROOT, file)} imports a network module`)
    assert.ok(!/\bfetch\s*\(/.test(text), `${path.relative(REPO_ROOT, file)} calls fetch(`)
    queue.push(...relativeImports(file))
  }
  assert.ok(seen.size >= 3, 'the import walk reached the modules the house code uses')
})

test('needed secrets come from the record: models and rooms', (t) => {
  const dir = newHouse(t)
  const recordDir = path.join(dir, 'record')
  placeRecord(recordDir)
  const agent = JSON.parse(fs.readFileSync(path.join(recordDir, 'agent.json'), 'utf8'))
  agent.publicChatModel = 'gemini-4-neon'
  agent.personRooms = [{ id: 'river-room', displayName: 'A Collaborator', role: 'collaborator' }]
  fs.writeFileSync(path.join(recordDir, 'agent.json'), JSON.stringify(agent, null, 2))
  const names = requiredSecretNames(recordDir).map((n) => n.name)
  assert.deepEqual(names.sort(), ['ANTHROPIC_API_KEY', 'GOOGLE_AI_API_KEY', 'SOL27_ROOM_KEY_RIVER_ROOM', 'SOL27_ROOM_KEY_STUDIO'])
  writeSecrets(dir, 'ANTHROPIC_API_KEY=a\nSOL27_STUDIO_KEY=studio-key-1\n')
  assert.deepEqual(missingSecrets(dir).map((n) => n.name).sort(), ['GOOGLE_AI_API_KEY', 'SOL27_ROOM_KEY_RIVER_ROOM'])
  writeSecrets(dir, 'ANTHROPIC_API_KEY=a\nGOOGLE_AI_API_KEY=g\nSOL27_ADMIN_TOKEN=admin-token-long-enough\n')
  assert.deepEqual(missingSecrets(dir), [])
})

// ── H5 ──
test('isMainModule: without import.meta.main (Node before 24.2) it compares real paths, so a symlinked entry still starts', (t) => {
  const dir = tmpDir(t)
  const configUrl = pathToFileURL(path.join(RUNTIME, 'src/kernel/config.ts')).href
  fs.mkdirSync(path.join(dir, 'releases', 'r1'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'releases', 'r1', 'probe.mjs'),
    `import { isMainModule } from ${JSON.stringify(configUrl)}\n` +
      // An object with no \`main\`: the fallback branch, as on Node 24.0 and 24.1.
      'const fallback = isMainModule({ url: import.meta.url })\n' +
      `const other = isMainModule({ url: ${JSON.stringify(pathToFileURL(path.join(dir, 'other.mjs')).href)} })\n` +
      'const told = [isMainModule({ main: true, url: "file:///x" }), isMainModule({ main: false, url: import.meta.url })]\n' +
      'process.stdout.write(JSON.stringify({ fallback, other, told }))\n'
  )
  fs.symlinkSync(path.join('releases', 'r1'), path.join(dir, 'current'))
  const res = spawnSync(process.execPath, [path.join(dir, 'current', 'probe.mjs')], { encoding: 'utf8', env: cleanEnv(dir) })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), { fallback: true, other: false, told: [true, false] })
})

// ── H1 ──
test('no host fact can carry a credential: URLs with a user, query or fragment are refused, and so is a secret value', (t) => {
  const dir = newHouse(t)
  const home = path.dirname(dir)
  const file = path.join(dir, 'house.json')
  const log = path.join(dir, 'install-log.jsonl')
  const before = fs.readFileSync(file, 'utf8')
  const tokenish = 'tok-planted-in-url-6620'
  for (const url of [
    `http://user:${tokenish}@127.0.0.1:8089`,
    `http://${tokenish}@127.0.0.1:8089`,
    `http://127.0.0.1:8089/v1?key=${tokenish}`,
    `http://127.0.0.1:8089/v1#${tokenish}`,
  ]) {
    const res = runCli(['set', 'localModelUrl', url, '--by=keeper', `--house=${dir}`], home)
    assert.equal(res.status, 2, url)
    assert.match(res.stderr, /belongs in secrets\.env as SOL27_LOCAL_API_KEY/)
    assert.ok(!(res.stdout + res.stderr).includes(tokenish), 'the refusal echoed the value')
    assert.throws(() => setHouseFact(dir, 'localModelUrl', url, 'keeper'), (e) => !e.message.includes(tokenish))
  }
  // Also refused when written into house.json by hand.
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(before), localModelUrl: `http://u:${tokenish}@h:1` }))
  assert.throws(() => readHouse(dir), (e) => /SOL27_LOCAL_API_KEY/.test(e.message) && !e.message.includes(tokenish))
  fs.writeFileSync(file, before)

  // A word may not take the user@host shape; an origin may not carry a user or a path.
  assert.throws(() => setHouseFact(dir, 'localModel', `me@${tokenish}`, 'keeper'))
  assert.throws(() => setHouseFact(dir, 'corsOrigins', `https://u:${tokenish}@a.org`, 'keeper'))
  assert.throws(() => setHouseFact(dir, 'corsOrigins', `https://a.org/?k=${tokenish}`, 'keeper'))

  // Any value holding a secret from secrets.env is refused, for every kind that takes free text.
  const secret = 'local-model-key-77881'
  writeSecrets(dir, `SOL27_LOCAL_API_KEY=${secret}\n`)
  for (const [field, value] of [
    ['localModel', secret],
    ['instance', `box-${secret}`],
    ['record', `/srv/${secret}/record`],
    ['localModelUrl', `http://${secret}.local:8089`],
  ]) {
    assert.throws(
      () => setHouseFact(dir, field, value, 'keeper'),
      (e) => /holds a value from secrets\.env/.test(e.message) && !e.message.includes(secret),
      field
    )
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(fs.readFileSync(log, 'utf8'), '', 'a refused value was logged')
  assert.throws(() => setHouseFact(dir, 'trustedFront', 'front.example.com', 'keeper'), /one IP address/)
  // A clean local URL is fine.
  setHouseFact(dir, 'localModelUrl', 'http://127.0.0.1:8089/v1', 'keeper')
})

// ── H2 ──
test('the separations hold through odd names and symlinks: ..archive, a symlink into the record, a missing descendant', (t) => {
  const dir = newHouse(t)
  fs.mkdirSync(path.join(dir, 'releases', 'r1'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'record', 'sub'), { recursive: true })
  const refusedAs = (field, value, re) => assert.throws(() => setHouseFact(dir, field, value, 'keeper'), re, `${field}=${value}`)

  // A folder named "..archive" under releases/ is inside releases/, not outside.
  fs.mkdirSync(path.join(dir, 'releases', '..archive'))
  refusedAs('record', 'releases/..archive/record', /may not point into the code \(releases\/\)/)
  refusedAs('sealed', path.join(dir, 'releases', '..archive'), /may not point into the code/)

  // A symlink outside the record that points into it.
  fs.symlinkSync(path.join(dir, 'record', 'sub'), path.join(dir, 'keylink'))
  refusedAs('keys', 'keylink', /keys and record must not be the same folder or inside each other/)
  refusedAs('keys', 'keylink/later', /keys and record/)
  refusedAs('sealed', 'keylink', /record and sealed/)

  // A path that does not exist yet, below a symlink into a release.
  fs.symlinkSync(path.join(dir, 'releases', 'r1'), path.join(dir, 'data'))
  refusedAs('record', 'data/not-yet/record', /may not point into the code/)
  refusedAs('turnReceiptsDir', 'data/receipts', /may not point into the code/)
  // ...and below a dangling symlink to a release that is not installed yet.
  fs.symlinkSync(path.join(dir, 'releases', 'r9'), path.join(dir, 'later'))
  refusedAs('record', 'later/record', /may not point into the code/)
  // ...and through current.
  fs.symlinkSync(path.join('releases', 'r1'), path.join(dir, 'current'))
  refusedAs('record', 'current/x', /may not point into the code/)

  // A path that would hold the code, or two that coincide.
  refusedAs('record', '.', /may not hold the code/)
  refusedAs('sealed', 'record', /record and sealed/)
  refusedAs('record', 'record/../keys', /keys and record/)

  // Names that only look like them are fine.
  setHouseFact(dir, 'record', '..record', 'keeper')
  setHouseFact(dir, 'keys', 'record-keys', 'keeper')
  assert.equal(readHouse(dir).paths.record, path.join(dir, '..record'))
})

function runCliAsync(args, home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOUSE_CLI, ...args], { env: cleanEnv(home), cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
    child.once('exit', (status) => resolve({ status, stdout, stderr }))
  })
}

// ── H4 ──
test('two sets at once both land and both log; a held lock makes set wait, then refuse without changing anything', async (t) => {
  const dir = newHouse(t)
  const home = path.dirname(dir)
  const log = path.join(dir, 'install-log.jsonl')
  for (let round = 1; round <= 4; round++) {
    const [a, b] = await Promise.all([
      runCliAsync(['set', 'publicRateLimit', String(10 + round), `--by=keeper-a`, `--house=${dir}`], home),
      runCliAsync(['set', 'publicDailyMaxCalls', String(100 + round), `--by=keeper-b`, `--house=${dir}`], home),
    ])
    assert.equal(a.status, 0, a.stderr)
    assert.equal(b.status, 0, b.stderr)
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'))
    assert.equal(json.publicRateLimit, 10 + round, `round ${round}: the first set was lost`)
    assert.equal(json.publicDailyMaxCalls, 100 + round, `round ${round}: the second set was lost`)
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, round * 2)
  }

  // Someone holds the lock: set waits for it...
  const lockPath = path.join(dir, '.house.lock')
  let held = acquireFileLockSync(lockPath, 1000)
  assert.ok(held)
  const waiting = runCliAsync(['set', 'port', '8111', '--by=keeper', `--house=${dir}`], home)
  await sleep(400)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8')).port, 2727, 'set did not wait for the lock')
  held.release()
  assert.equal((await waiting).status, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8')).port, 8111)

  // ...and when it is not let go in time, set refuses and changes nothing.
  held = acquireFileLockSync(lockPath, 1000)
  t.after(() => held.release())
  const before = fs.readFileSync(path.join(dir, 'house.json'), 'utf8')
  const lines = fs.readFileSync(log, 'utf8')
  const refused = await runCliAsync(['set', 'port', '8222', '--by=keeper', `--house=${dir}`], home)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /try again/)
  assert.equal(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'), before)
  assert.equal(fs.readFileSync(log, 'utf8'), lines)
})

// ── H3 ──
test('in a house, nothing starts unless the record is there with a readable agent.json; status says so', async (t) => {
  const dir = newHouse(t)
  const home = path.dirname(dir)
  const recordDir = path.join(dir, 'record')
  const entries = [
    ['brain', [path.join(RUNTIME, 'src/brain-service.ts')]],
    ['chat door', [path.join(RUNTIME, 'src/doors/cli.ts')]],
    ['mcp door', [path.join(RUNTIME, 'src/doors/mcp-server.ts')]],
    ['rhythm', [path.join(RUNTIME, 'scripts/practice-rhythm.ts'), 'status']],
  ]
  const tryAll = async (why) => {
    for (const [label, argv] of entries) {
      const child = startBrain(t, argv[0], [...argv.slice(1), `--house=${dir}`], cleanEnv(home), home)
      const { code } = await child.exited
      const { stdout, stderr } = child.output()
      assert.equal(code, 2, `${label} (${why}): exit ${code}; ${stderr}`)
      assert.ok(stderr.includes(recordDir), `${label} (${why}) did not name the record path: ${stderr}`)
      assert.doesNotMatch(stdout, /listening|\[runtime-cli\]|Practice rhythm for/, `${label} (${why}) started anyway`)
    }
    assert.equal(fs.existsSync(path.join(recordDir, 'rooms')), false, 'something was written where the record should be')
  }

  await tryAll('missing folder')
  let status = runCli(['status', `--house=${dir}`], home)
  assert.match(status.stdout, /no record at .*Nothing in this house will start until it is there/)
  assert.equal(fs.existsSync(recordDir), false)

  fs.mkdirSync(recordDir)
  await tryAll('no agent.json')
  status = runCli(['status', `--house=${dir}`], home)
  assert.match(status.stdout, /no readable agent\.json/)

  fs.writeFileSync(path.join(recordDir, 'agent.json'), '{ not json')
  await tryAll('broken agent.json')
  status = runCli(['status', `--house=${dir}`], home)
  assert.match(status.stdout, /is not a JSON object/)

  // With the record there, the rhythm command runs.
  fs.rmSync(recordDir, { recursive: true })
  placeRecord(recordDir)
  const ok = spawnSync(process.execPath, [path.join(RUNTIME, 'scripts/practice-rhythm.ts'), 'status', `--house=${dir}`], {
    encoding: 'utf8',
    env: cleanEnv(home),
    cwd: home,
  })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(runCli(['status', `--house=${dir}`], home).stdout, /Record: .*\(present[^]*public door: open/)
  for (const [agent, door] of [[{}, 'closed'], [{ publicDoorsEnabled: true }, 'open'], [{ publicDoorsEnabled: false }, 'closed'], [{ publicDoorsEnabled: true, operatingState: 'resting' }, 'closed']]) {
    fs.writeFileSync(path.join(recordDir, 'agent.json'), JSON.stringify({ agentId: 'reed', ...agent }))
    assert.match(runCli(['status', `--house=${dir}`], home).stdout, new RegExp(`public door: ${door}`))
  }
  assert.doesNotMatch(runCli(['status', `--house=${dir}`], home).stdout, /does not have/)
  fs.writeFileSync(path.join(recordDir, 'practice.json'), JSON.stringify({ capabilities: ['recall', 'web_search'] }))
  fs.writeFileSync(path.join(recordDir, 'self', 'manifesto.md'), 'Written in another program.')
  assert.match(runCli(['status', `--house=${dir}`], home).stdout, /asks for web_search, which this program does not have[^]*self\/ holds manifesto\.md, which it can look up in its studio but does not wake with/)

  // A command that acts on works takes the house too.
  const works = spawnSync(process.execPath, [path.join(RUNTIME, 'scripts/work.ts'), 'list', `--house=${dir}`], { encoding: 'utf8', env: cleanEnv(home), cwd: home })
  assert.equal(works.status, 0, works.stderr)
})

// ── H7 ──
test('in a house, --record/--sealed/--keys are refused; secrets shorter than the doors accept do not count', (t) => {
  const dir = newHouse(t)
  const home = path.dirname(dir)
  placeRecord(path.join(dir, 'record'))
  const otherRecord = path.join(home, 'other-record')
  placeRecord(otherRecord)

  for (const [label, argv] of [
    ['chat door', [path.join(RUNTIME, 'src/doors/cli.ts'), `--record=${otherRecord}`]],
    ['rhythm', [path.join(RUNTIME, 'scripts/practice-rhythm.ts'), 'status', '--record', otherRecord]],
    ['rhythm --keys', [path.join(RUNTIME, 'scripts/practice-rhythm.ts'), 'status', `--keys=${home}`]],
  ]) {
    const res = spawnSync(process.execPath, [...argv, `--house=${dir}`], { encoding: 'utf8', env: cleanEnv(home), cwd: home, input: '' })
    assert.equal(res.status, 2, `${label}: ${res.stderr}`)
    assert.match(res.stderr, /Refusing --(record|keys) in a house/, label)
    assert.doesNotMatch(res.stdout, /CLARA|Practice rhythm for/, `${label} ran on the other record`)
  }
  // Outside a house, --record works as before.
  const plain = spawnSync(process.execPath, [path.join(RUNTIME, 'scripts/practice-rhythm.ts'), 'status', `--record=${otherRecord}`], {
    encoding: 'utf8',
    env: cleanEnv(home),
    cwd: home,
  })
  assert.equal(plain.status, 0, plain.stderr)

  // An admin token under 16 characters, or a room key under 8, is not enough.
  const shortAdmin = 'adm-15-chars-xx'
  writeSecrets(dir, `ANTHROPIC_API_KEY=a\nSOL27_ADMIN_TOKEN=${shortAdmin}\n`)
  assert.deepEqual(missingSecrets(dir).map((n) => n.name), ['SOL27_ROOM_KEY_STUDIO'])
  writeSecrets(dir, 'ANTHROPIC_API_KEY=a\nSOL27_ROOM_KEY_STUDIO=  7chars  \n')
  assert.deepEqual(missingSecrets(dir).map((n) => n.name), ['SOL27_ROOM_KEY_STUDIO'])
  const status = runCli(['status', `--house=${dir}`], home)
  assert.match(status.stdout, /too short to be used: SOL27_ROOM_KEY_STUDIO \(the doors need at least 8 characters\)/)
  assert.match(status.stdout, /missing: SOL27_ROOM_KEY_STUDIO/)
  assert.ok(!status.stdout.includes('7chars'))
  writeSecrets(dir, `ANTHROPIC_API_KEY=a\nSOL27_ADMIN_TOKEN=${shortAdmin}x\n`)
  assert.deepEqual(missingSecrets(dir), [])
})

test('a path fact is not a URL, a --by name is not a secret, and a long path below a link still resolves', (t) => {
  const tokenish = 'tok-3f9a77c2d1e8'
  // init refuses a record "path" that is a URL carrying a user and password, and writes nothing.
  const root = tmpDir(t)
  assert.throws(
    () => initHouse(path.join(root, 'house'), { record: `https://user:${tokenish}@example.org/record.git` }),
    (e) => /not a URL/.test(e.message) && !e.message.includes(tokenish)
  )
  assert.equal(fs.existsSync(path.join(root, 'house')), false)

  const dir = newHouse(t)
  const file = path.join(dir, 'house.json')
  const log = path.join(dir, 'install-log.jsonl')
  assert.throws(() => setHouseFact(dir, 'record', `https://user:${tokenish}@example.org/record.git`, 'keeper'), /not a URL/)

  // A secret given as the --by name never reaches the log.
  const secret = 'local-model-key-55210'
  fs.writeFileSync(path.join(dir, 'secrets.env'), `SOL27_LOCAL_API_KEY=${secret}\n`, { mode: 0o600 })
  const before = { file: fs.readFileSync(file, 'utf8'), log: fs.readFileSync(log, 'utf8') }
  assert.throws(() => setHouseFact(dir, 'port', 8123, secret), (e) => /--by/.test(e.message) && !e.message.includes(secret))
  assert.deepEqual({ file: fs.readFileSync(file, 'utf8'), log: fs.readFileSync(log, 'utf8') }, before)

  // If secrets.env cannot be read, a value cannot be checked against it: set changes nothing.
  fs.writeFileSync(path.join(dir, 'secrets.env'), 'this line is not a setting\n', { mode: 0o600 })
  assert.throws(() => setHouseFact(dir, 'port', 8124, 'keeper'))
  assert.equal(fs.readFileSync(file, 'utf8'), before.file)
  fs.writeFileSync(path.join(dir, 'secrets.env'), '', { mode: 0o600 })

  // keys through a link into the record, then 70 folders that do not exist yet: still inside the record.
  const record = path.join(dir, 'record')
  fs.mkdirSync(record, { recursive: true })
  fs.symlinkSync(record, path.join(dir, 'side-door'))
  const deep = path.join('side-door', ...Array.from({ length: 70 }, (_, i) => `d${i}`))
  assert.throws(() => setHouseFact(dir, 'keys', deep, 'keeper'), /must not be the same folder or inside each other/)
})

// ── the record's own check, in a house ──
test('spirit-record verify takes --house and refuses a path flag beside it', (t) => {
  const dir = newHouse(t)
  placeRecord(path.join(dir, 'record'))
  const cli = path.join(path.dirname(HOUSE_CLI), 'spirit-record.ts')
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: cleanEnv(path.dirname(dir)), cwd: path.dirname(dir) })

  // The house's record is the one checked: the same lines as naming the folders by hand.
  const byHouse = run(['verify', `--house=${dir}`])
  const byPath = run(['verify', `--record=${path.join(dir, 'record')}`, `--sealed=${path.join(dir, 'sealed')}`, `--keys=${path.join(dir, 'keys')}`])
  assert.match(byHouse.stdout, /manifest/)
  assert.equal(byHouse.stdout, byPath.stdout)
  assert.equal(byHouse.status, byPath.status)

  const both = run(['verify', `--house=${dir}`, '--record=/somewhere/else'])
  assert.notEqual(both.status, 0)
  assert.match(both.stderr, /Refusing --record in the house at/)

  // `--out` is the older name for `--record`. With the house named only by the environment, a
  // writing command aimed at another folder must be refused, not run against the house.
  const ledger = path.join(dir, 'sealed', 'people', 'ledger.jsonl')
  const before = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : null
  const byEnv = spawnSync(process.execPath, [cli, 'withdraw', '--out=/somewhere/else', '--person=p_demo'], {
    encoding: 'utf8',
    env: { ...cleanEnv(path.dirname(dir)), SOL27_HOUSE: dir },
    cwd: path.dirname(dir),
  })
  assert.notEqual(byEnv.status, 0)
  assert.match(byEnv.stderr, /Refusing --out in the house at/)
  assert.equal(fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : null, before)

  // A house path is taken exactly: a space at its end is refused, not trimmed onto another folder.
  for (const args of [['verify', `--house=${dir} `], ['verify', '--house', `${dir} `]]) {
    const spaced = run(args)
    assert.notEqual(spaced.status, 0)
    assert.match(spaced.stderr, /space at its start or end/)
  }
  const spacedEnv = spawnSync(process.execPath, [cli, 'verify'], {
    encoding: 'utf8',
    env: { ...cleanEnv(path.dirname(dir)), SOL27_HOUSE: `${dir} ` },
    cwd: path.dirname(dir),
  })
  assert.notEqual(spacedEnv.status, 0)
  assert.match(spacedEnv.stderr, /space at its start or end/)

  const two = run(['verify', `--house=${dir}`, '--house=/somewhere/else'])
  assert.notEqual(two.status, 0)
  assert.match(two.stderr, /more than one --house/)
})
