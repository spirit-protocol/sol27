import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { acquireFileLockSync, tryAcquireFileLock } from '../runtime/src/kernel/file-lock.ts'
import {
  defaultProcessStarter,
  houseFingerprint,
  initHouse,
  readHouse,
  setHouseFact,
} from '../runtime/src/kernel/house.ts'
import {
  BACKUP_LATEST_FILE,
  BACKUP_MANIFEST_FILE,
  BACKUP_PROGRAMS,
  BACKUP_REASONS,
  BACKUP_SCHEMA,
  backupHouse,
  backupStatus,
  RECORD_BUNDLE_FILE,
  restoreHouse,
  SEALED_TAR_FILE,
  systemdBackupUnit,
  verifyLatestBackupForInstall,
} from '../runtime/src/kernel/house-backup.ts'
import { installRelease } from '../runtime/src/kernel/house-install.ts'
import { loopbackGet } from '../runtime/src/kernel/house-loopback.ts'
import { buildRecordManifest, sealPersonRecord, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { stayOffline } from './helpers/offline.mjs'

// No test in this file may reach any network host or real model provider.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME = path.join(REPO_ROOT, 'runtime')
const HOUSE_CLI = path.join(RUNTIME, 'scripts/house.ts')
const EXAMPLE_RECORD = path.join(REPO_ROOT, 'example-record')

// Recognisable secret values and private room words: none may leak into manifests, logs or output.
const PLANT_ADMIN = 'planted-backup-admin-token-4829'
const PLANT_PROVIDER = 'planted-backup-provider-key-6193'
const PLANT_ROOM_WORDS = 'LANTERN-QUAY-SECRET-PHRASE-90421'
const PLANT_NOTE_WORDS = 'CEDAR-HARBOR-PRIVATE-NOTE-77315'
const SECRETS_TEXT = `ANTHROPIC_API_KEY=${PLANT_PROVIDER}\nSOL27_ADMIN_TOKEN=${PLANT_ADMIN}\n`

const cleanEnv = (home, extra = {}) => ({ PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, ...extra })

function tmpDir(t, prefix = 'sol27-backup-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return fs.realpathSync(dir)
}

function git(dir, args) {
  return execFileSync('git', ['-c', 'user.name=Backup Test', '-c', 'user.email=backup@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const modeOf = (p) => fs.statSync(p).mode & 0o777
const bAgentId = (houseDir) => JSON.parse(fs.readFileSync(path.join(readHouse(houseDir).paths.record, 'agent.json'), 'utf8')).agentId

function readLog(dir) {
  const raw = fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

function runCli(args, home) {
  return spawnSync(process.execPath, [HOUSE_CLI, ...args], {
    encoding: 'utf8',
    env: cleanEnv(home),
    cwd: home,
  })
}

function assertNoLeaks(text, where, extras = []) {
  const s = String(text)
  for (const needle of [PLANT_ADMIN, PLANT_PROVIDER, PLANT_ROOM_WORDS, PLANT_NOTE_WORDS, ...extras]) {
    assert.ok(!s.includes(needle), `${where} leaked forbidden text`)
  }
}

/** Build a house with a committed record, planted secrets, and one sealed person record. */
function makeHouse(t, opts = {}) {
  const root = tmpDir(t)
  const dir = path.join(root, 'house')
  const backups = path.join(root, 'backups')
  initHouse(dir)
  const record = path.join(dir, 'record')
  fs.cpSync(EXAMPLE_RECORD, record, { recursive: true })
  git(record, ['init', '--quiet'])
  git(record, ['config', 'user.name', 'Record Test'])
  git(record, ['config', 'user.email', 'record@example.org'])
  git(record, ['config', 'commit.gpgsign', 'false'])
  git(record, ['add', '-A'])
  git(record, ['commit', '--quiet', '-m', 'initial record'])

  fs.writeFileSync(path.join(dir, 'secrets.env'), SECRETS_TEXT, { mode: 0o600 })
  fs.chmodSync(path.join(dir, 'secrets.env'), 0o600)

  if (opts.withSealed !== false) {
    sealPersonRecord({
      sealedDir: path.join(dir, 'sealed'),
      keysDir: path.join(dir, 'keys'),
      recordDir: record,
      personId: 'person_one',
      record: {
        written_by: 'self',
        ratified: true,
        person_name: 'Sample Visitor',
        relationship: 'correspondent',
        entries: [{ date: '2026-12-19', text: 'A sealed remembrance.', written_by: 'self', ratified: true }],
      },
    })
    git(record, ['add', '-A'])
    git(record, ['commit', '--quiet', '-m', 'seal person record'])
  }

  if (opts.setBackupDir) {
    setHouseFact(dir, 'backupDir', backups, 'keeper')
  }

  return { root, dir, record, backups }
}

/** Commit a private line into studio transcript and update MANIFEST.json cleanly. */
function commitPrivateLine(recordDir, sealedDir, text) {
  const tdir = path.join(recordDir, 'rooms', 'studio', 'transcripts')
  fs.mkdirSync(tdir, { recursive: true })
  const file = path.join(tdir, '2026-12-19.jsonl')
  fs.appendFileSync(file, `${JSON.stringify({ role: 'user', text })}\n`, 'utf8')
  buildRecordManifest({ recordDir, sealedDir })
  git(recordDir, ['add', '-A'])
  git(recordDir, ['commit', '--quiet', '-m', 'private studio line'])
  return git(recordDir, ['rev-parse', 'HEAD']).trim()
}

/** A minimal local kit Git repo for testing install's backup check. */
let kitRepo = null
function kitSource() {
  if (kitRepo) return kitRepo
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-backup-kit-')))
  fs.cpSync(RUNTIME, path.join(dir, 'runtime'), {
    recursive: true,
    filter: (src) => !['.env.local', 'node_modules', '.cache'].includes(path.basename(src)),
  })
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(dir, 'package.json'))
  fs.cpSync(path.join(REPO_ROOT, 'record'), path.join(dir, 'record'), { recursive: true })
  git(dir, ['init', '--quiet'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'kit release 1'])
  const c1 = git(dir, ['rev-parse', 'HEAD']).trim()
  fs.writeFileSync(path.join(dir, 'runtime', 'release-two.txt'), 'release two\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'kit release 2'])
  const c2 = git(dir, ['rev-parse', 'HEAD']).trim()
  kitRepo = { dir, c1, c2 }
  return kitRepo
}
test.after(() => {
  if (kitRepo) fs.rmSync(kitRepo.dir, { recursive: true, force: true })
})

// ── 1 ──
test('1. real round trip: commit private line, back up, restore into new house; HEAD, verify, line and sealed files match', async (t) => {
  const { root, dir, record, backups } = makeHouse(t, { setBackupDir: true })
  setHouseFact(dir, 'port', 4812, 'keeper')
  setHouseFact(dir, 'stopGraceSec', 45, 'keeper')
  const head = commitPrivateLine(record, path.join(dir, 'sealed'), PLANT_ROOM_WORDS)
  const branch = git(record, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim()

  const liveVerify = verifySpiritRecord({
    recordDir: record,
    sealedDir: path.join(dir, 'sealed'),
    allowPublicKeyless: true,
  })
  assert.equal(liveVerify.ok, true, JSON.stringify(liveVerify.checks))

  const bLines = []
  const bRes = await backupHouse(dir, { by: 'keeper-one' }, { out: (l) => bLines.push(l) })
  assert.equal(bRes.code, 0, bLines.join('\n'))
  assert.equal(bRes.outcome, 'backup_proved')
  assert.equal(bRes.manifest.schema, BACKUP_SCHEMA)
  assert.equal(bRes.manifest.recordHead, head)
  assert.equal(bRes.manifest.recordBranch, branch)
  assert.equal(bRes.manifest.uncommittedCount, 0)
  assert.ok(bRes.manifest.sealedFileCount >= 2)

  const newHouse = path.join(root, 'restored-house')
  const rLines = []
  const rRes = await restoreHouse(newHouse, { from: bRes.setDir, by: 'keeper-two' }, { out: (l) => rLines.push(l) })
  assert.equal(rRes.code, 0, rLines.join('\n'))
  assert.equal(rRes.outcome, 'restored')
  assert.equal(rRes.recordHead, head)

  // Restored record HEAD and branch match.
  const restoredRecord = path.join(newHouse, 'record')
  const restoredSealed = path.join(newHouse, 'sealed')
  assert.equal(git(restoredRecord, ['rev-parse', 'HEAD']).trim(), head)
  assert.equal(git(restoredRecord, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim(), branch)

  // verifySpiritRecord gives the exact same check results.
  const restoredVerify = verifySpiritRecord({
    recordDir: restoredRecord,
    sealedDir: restoredSealed,
    allowPublicKeyless: true,
  })
  assert.deepEqual(
    restoredVerify.checks.map((c) => [c.name, c.ok]),
    liveVerify.checks.map((c) => [c.name, c.ok])
  )

  // Private line is present in restored room transcript.
  const transcript = fs.readFileSync(path.join(restoredRecord, 'rooms', 'studio', 'transcripts', '2026-12-19.jsonl'), 'utf8')
  assert.ok(transcript.includes(PLANT_ROOM_WORDS))

  // Every sealed file is byte-identical.
  for (const rel of ['people/person_one.enc', 'people/ledger.jsonl']) {
    assert.deepEqual(
      fs.readFileSync(path.join(restoredSealed, rel)),
      fs.readFileSync(path.join(dir, 'sealed', rel)),
      `sealed file ${rel} differs`
    )
  }

  // Host facts preserved, path facts point into new house, no code installed, log says restored.
  const restoredView = readHouse(newHouse)
  assert.equal(restoredView.facts.port, 4812)
  assert.equal(restoredView.facts.stopGraceSec, 45)
  assert.equal(restoredView.paths.record, restoredRecord)
  assert.equal(restoredView.paths.sealed, restoredSealed)
  assert.equal(restoredView.paths.keys, path.join(newHouse, 'keys'))
  assert.equal(restoredView.current, null)
  assert.equal(restoredView.previous, null)
  assert.deepEqual(fs.readdirSync(path.join(newHouse, 'keys')), [])
  assert.equal(fs.readFileSync(path.join(newHouse, 'secrets.env'), 'utf8'), '')

  const rLog = readLog(newHouse)
  assert.equal(rLog.length, 1)
  assert.equal(rLog[0].event, 'restored')
  assert.equal(rLog[0].set, bRes.set)
  assert.equal(rLog[0].recordHead, head)
  assert.equal(rLog[0].by, 'keeper-two')

  // Output says what keeper must still bring (missing secret names, keys, house install).
  const rOut = rLines.join('\n')
  assert.match(rOut, /secrets\.env/)
  assert.match(rOut, /ANTHROPIC_API_KEY/)
  assert.match(rOut, /keys\//)
  assert.match(rOut, /house -- install/)
  assert.match(rOut, /No brain was started and no code was installed/)
  // The admin token is named by itself (install cannot run without it), both ways to restart are
  // offered, and the keeper is told this house kept the old one's port.
  assert.match(rOut, /^\s+SOL27_ADMIN_TOKEN \(at least 16 characters\)/m)
  assert.match(rOut, /\(--unit=<name> \| --no-restart\)/)
  assert.match(rOut, /keeps the old one's port \(\d+\).*set port <n>/)
  // The port comes before the install: an install asks whatever answers on the house's port.
  assert.ok(rOut.indexOf('set port <n>') < rOut.indexOf('house -- install'), rOut)

  // Backup log entry in original house.
  const bLog = readLog(dir).at(-1)
  assert.equal(bLog.event, 'backup_proved')
  assert.equal(bLog.set, bRes.set)
  assert.equal(bLog.recordHead, head)
  assert.equal(bLog.by, 'keeper-one')
  assert.ok(typeof bLog.sizes.recordBundle === 'number' && bLog.sizes.recordBundle > 0)
  assert.ok(typeof bLog.sizes.sealedTar === 'number' && bLog.sizes.sealedTar > 0)

  // Backup folder exists under <backupDir>/<agentId>/<set>.
  assert.ok(bRes.setDir.startsWith(backups + path.sep))
})

// ── 2 ──
test('2. backup changes nothing in the house but install-log and lock; set holds only the 4 files and no secrets or keys', async (t) => {
  const { dir, backups } = makeHouse(t)
  const fpBefore = houseFingerprint(dir)
  const houseJsonBefore = fs.readFileSync(path.join(dir, 'house.json'))
  const secretsBefore = fs.readFileSync(path.join(dir, 'secrets.env'))
  const keysBefore = fs.readdirSync(path.join(dir, 'keys')).sort()

  const lines = []
  const res = await backupHouse(dir, { to: backups, by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(res.code, 0, lines.join('\n'))

  assert.deepEqual(houseFingerprint(dir), fpBefore)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'house.json')), houseJsonBefore)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'secrets.env')), secretsBefore)
  assert.deepEqual(fs.readdirSync(path.join(dir, 'keys')).sort(), keysBefore)
  assert.equal(fs.existsSync(path.join(dir, '.house.lock')), false)

  // Exactly the four files in the set folder.
  const entries = fs.readdirSync(res.setDir).sort()
  assert.deepEqual(entries, [BACKUP_MANIFEST_FILE, 'house.json', RECORD_BUNDLE_FILE, SEALED_TAR_FILE].sort())

  // Neither secrets.env nor keys/ is inside sealed.tar or the set.
  const tarList = execFileSync('tar', ['-t', '-f', path.join(res.setDir, SEALED_TAR_FILE)], { encoding: 'utf8' })
  assert.doesNotMatch(tarList, /secrets\.env/)
  assert.doesNotMatch(tarList, /\.key\b/)
  assert.doesNotMatch(tarList, /\bkeys\b/)

  // Same-disk warning and exclusion notice printed.
  const text = lines.join('\n')
  assert.match(text, /this is a copy on the same disk; it does not survive the disk/)
  assert.match(text, /keys\/ and secrets\.env are NOT in this backup/)
})

// ── 3 ──
test('3. a set that fails its drill does not count: damaged bundle or damaged tar exits 3, cleans up, leaves LATEST, logs closed reason', async (t) => {
  const { dir, backups } = makeHouse(t, { setBackupDir: true })
  const first = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(first.code, 0)
  const agentDir = path.dirname(first.setDir)
  const latestBefore = fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim()
  assert.equal(latestBefore, first.set)

  // Case A: stand-in starter corrupts record.bundle right after git bundle create writes it.
  const damageBundle = async (program, args, opts) => {
    const r = await defaultProcessStarter(program, args, opts)
    if (program === 'git' && args.includes('bundle') && args.includes('create')) {
      const idx = args.indexOf('create') + 1
      fs.writeFileSync(args[idx], 'not a valid git bundle\n')
    }
    return r
  }
  const linesA = []
  const resA = await backupHouse(dir, { by: 'keeper' }, { run: damageBundle, out: (l) => linesA.push(l) })
  assert.equal(resA.code, 3, linesA.join('\n'))
  assert.equal(resA.outcome, 'backup_failed')
  assert.ok(BACKUP_REASONS.includes(resA.reason))
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), latestBefore)
  assert.deepEqual(fs.readdirSync(agentDir).sort(), [BACKUP_LATEST_FILE, first.set].sort())
  const logA = readLog(dir).at(-1)
  assert.equal(logA.event, 'backup_failed')
  assert.ok(BACKUP_REASONS.includes(logA.reason))

  // Case B: stand-in starter corrupts sealed.tar right after tar -c writes it.
  const damageTar = async (program, args, opts) => {
    const r = await defaultProcessStarter(program, args, opts)
    if (program === 'tar' && args.includes('-c')) {
      const idx = args.indexOf('-f') + 1
      fs.writeFileSync(args[idx], 'corrupted-tar-bytes')
    }
    return r
  }
  const linesB = []
  const resB = await backupHouse(dir, { by: 'keeper' }, { run: damageTar, out: (l) => linesB.push(l) })
  assert.equal(resB.code, 3, linesB.join('\n'))
  assert.equal(resB.outcome, 'backup_failed')
  assert.ok(BACKUP_REASONS.includes(resB.reason))
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), latestBefore)
  assert.deepEqual(fs.readdirSync(agentDir).sort(), [BACKUP_LATEST_FILE, first.set].sort())
  const logB = readLog(dir).at(-1)
  assert.equal(logB.event, 'backup_failed')
  assert.ok(BACKUP_REASONS.includes(logB.reason))

  // Case C: stand-in starter swaps sealed.tar with a valid tar holding modified bytes (sealed_hash_mismatch).
  const swapTar = async (program, args, opts) => {
    const r = await defaultProcessStarter(program, args, opts)
    if (program === 'tar' && args.includes('-c')) {
      const idx = args.indexOf('-f') + 1
      const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-fake-sealed-'))
      try {
        fs.mkdirSync(path.join(fake, 'people'), { recursive: true })
        fs.writeFileSync(path.join(fake, 'people', 'person_one.enc'), '{"tampered":true}')
        fs.writeFileSync(path.join(fake, 'people', 'ledger.jsonl'), '')
        execFileSync('tar', ['-c', '-f', args[idx], '-C', fake, '.'])
      } finally {
        fs.rmSync(fake, { recursive: true, force: true })
      }
    }
    return r
  }
  const linesC = []
  const resC = await backupHouse(dir, { by: 'keeper' }, { run: swapTar, out: (l) => linesC.push(l) })
  assert.equal(resC.code, 3, linesC.join('\n'))
  assert.equal(resC.reason, 'sealed_hash_mismatch')
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), latestBefore)
  assert.deepEqual(fs.readdirSync(agentDir).sort(), [BACKUP_LATEST_FILE, first.set].sort())
  assert.equal(readLog(dir).at(-1).reason, 'sealed_hash_mismatch')
})

// ── 4 ──
test('4. process killed mid-backup leaves LATEST on the last proven set; next run cleans half-made sets and proves a new one', async (t) => {
  const { root, dir } = makeHouse(t, { setBackupDir: true })
  const first = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(first.code, 0)
  const agentDir = path.dirname(first.setDir)

  // Spawn a child that dies right after writing files into the .tmp-* set folder.
  const mod = JSON.stringify(pathToFileURL(path.join(RUNTIME, 'src/kernel/house-backup.ts')).href)
  const script =
    `const { backupHouse } = await import(${mod})\n` +
    'await backupHouse(process.argv[1], { by: "keeper" }, { out: () => {}, hooks: { afterWrite: () => process.exit(9) } })\n'
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', dir], {
    encoding: 'utf8',
    env: cleanEnv(root),
  })
  assert.equal(killed.status, 9, killed.stderr)

  // LATEST stayed on first, and a dot-prefixed half-made folder is left behind.
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), first.set)
  assert.ok(fs.readdirSync(agentDir).some((n) => n.startsWith('.tmp-')), 'expected half-made .tmp-* folder')

  // A folder that is not ours (no backup.json, not our temporary name) and a dot file of the keeper's:
  // a backup never removes what it did not make.
  const notOurs = path.join(agentDir, 'keepers-own-folder')
  fs.mkdirSync(notOurs, { mode: 0o700 })
  fs.writeFileSync(path.join(notOurs, 'notes.txt'), 'kept')
  fs.writeFileSync(path.join(agentDir, '.keepers-dot-file'), 'kept')

  // Next run takes over the dead lock, removes its own half-made set only, and proves a new set.
  const lines = []
  const second = await backupHouse(dir, { by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(second.code, 0, lines.join('\n'))
  assert.notEqual(second.set, first.set)
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), second.set)
  const remaining = fs.readdirSync(agentDir).sort()
  assert.deepEqual(remaining, ['.keepers-dot-file', BACKUP_LATEST_FILE, first.set, 'keepers-own-folder', second.set].sort())
  assert.equal(fs.readFileSync(path.join(notOurs, 'notes.txt'), 'utf8'), 'kept')
})

// ── 5 ──
test('5. restore refuses a house holding anything, a set with no manifest, and a set whose bundle or tar hash mismatches', async (t) => {
  const { root, dir, backups } = makeHouse(t, { setBackupDir: true })
  const bRes = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(bRes.code, 0)

  // Case A: target house already holds something (never writes over a living house).
  const living = path.join(root, 'living')
  fs.mkdirSync(living)
  fs.writeFileSync(path.join(living, 'keep.txt'), 'alive\n')
  const aLines = []
  const rA = await restoreHouse(living, { from: bRes.setDir, by: 'keeper' }, { out: (l) => aLines.push(l) })
  assert.equal(rA.code, 2, aLines.join('\n'))
  assert.equal(rA.outcome, 'refused')
  assert.deepEqual(fs.readdirSync(living), ['keep.txt'])
  assert.equal(fs.readFileSync(path.join(living, 'keep.txt'), 'utf8'), 'alive\n')

  // Case B: set with no backup.json.
  const noManifest = path.join(root, 'set-no-manifest')
  fs.cpSync(bRes.setDir, noManifest, { recursive: true })
  fs.rmSync(path.join(noManifest, BACKUP_MANIFEST_FILE))
  const targetB = path.join(root, 'target-b')
  const rB = await restoreHouse(targetB, { from: noManifest, by: 'keeper' }, { out: () => {} })
  assert.equal(rB.code, 2)
  assert.equal(fs.existsSync(targetB), false)

  // Case C: bundle hash mismatch.
  const badBundle = path.join(root, 'set-bad-bundle')
  fs.cpSync(bRes.setDir, badBundle, { recursive: true })
  fs.appendFileSync(path.join(badBundle, RECORD_BUNDLE_FILE), 'x')
  const targetC = path.join(root, 'target-c')
  const rC = await restoreHouse(targetC, { from: badBundle, by: 'keeper' }, { out: () => {} })
  assert.equal(rC.code, 2)
  assert.equal(fs.existsSync(targetC), false)

  // Case D: tar hash mismatch.
  const badTar = path.join(root, 'set-bad-tar')
  fs.cpSync(bRes.setDir, badTar, { recursive: true })
  fs.appendFileSync(path.join(badTar, SEALED_TAR_FILE), 'x')
  const targetD = path.join(root, 'target-d')
  const rD = await restoreHouse(targetD, { from: badTar, by: 'keeper' }, { out: () => {} })
  assert.equal(rD.code, 2)
  assert.equal(fs.existsSync(targetD), false)
  assert.ok(backups)
})

// ── 6 ──
test('6. install backup check: unset is not checked; fresh proven set is ok; missing, stale or non-ancestor set refuses with nothing changed', async (t) => {
  const k = kitSource()
  const { dir, record, backups } = makeHouse(t)
  const installDeps = () => {
    const lines = []
    return { lines, deps: { run: defaultProcessStarter, get: loopbackGet, restart: null, out: (l) => lines.push(l) } }
  }

  // Unset: not checked, install proceeds.
  const d0 = installDeps()
  const r0 = await installRelease(dir, { source: k.dir, commit: k.c1, by: 'keeper' }, d0.deps)
  assert.equal(r0.code, 0, d0.lines.join('\n'))
  assert.match(d0.lines.join('\n'), /not checked\s+backup \(backupDir is not set\)/)

  // Set backupDir, with NO backup yet -> install refuses, nothing changed, names the backup command.
  setHouseFact(dir, 'backupDir', backups, 'keeper')
  const logBefore = fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8')
  const dNo = installDeps()
  const rNo = await installRelease(dir, { source: k.dir, commit: k.c2, by: 'keeper' }, dNo.deps)
  assert.equal(rNo.code, 2, dNo.lines.join('\n'))
  assert.match(dNo.lines.join('\n'), /house -- backup/)
  assert.equal(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), logBefore)
  assert.equal(readHouse(dir).current, path.join(dir, 'releases', k.c1))

  // Make a proven backup, then test stale set (older than default 26h).
  const b = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(b.code, 0)
  const manifestPath = path.join(b.setDir, BACKUP_MANIFEST_FILE)
  const goodManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const staleManifest = { ...goodManifest, provedAt: new Date(Date.now() - 30 * 3_600_000).toISOString() }
  fs.writeFileSync(manifestPath, `${JSON.stringify(staleManifest, null, 2)}\n`, { mode: 0o600 })
  const logBeforeStale = fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8')
  const dStale = installDeps()
  const rStale = await installRelease(dir, { source: k.dir, commit: k.c2, by: 'keeper' }, dStale.deps)
  assert.equal(rStale.code, 2, dStale.lines.join('\n'))
  assert.match(dStale.lines.join('\n'), /hours old/)
  assert.match(dStale.lines.join('\n'), /house -- backup/)
  assert.equal(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), logBeforeStale)

  // Restore fresh manifest, then test HEAD that is NOT an ancestor of record's HEAD.
  const otherHead = 'f'.repeat(40)
  fs.writeFileSync(manifestPath, `${JSON.stringify({ ...goodManifest, recordHead: otherHead }, null, 2)}\n`, { mode: 0o600 })
  const dNotAnc = installDeps()
  const rNotAnc = await installRelease(dir, { source: k.dir, commit: k.c2, by: 'keeper' }, dNotAnc.deps)
  assert.equal(rNotAnc.code, 2, dNotAnc.lines.join('\n'))
  assert.match(dNotAnc.lines.join('\n'), /not an ancestor/)
  assert.equal(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), logBeforeStale)

  // Restore valid manifest, test tampered bundle refused by install.
  fs.writeFileSync(manifestPath, `${JSON.stringify(goodManifest, null, 2)}\n`, { mode: 0o600 })
  const bundleFile = path.join(b.setDir, RECORD_BUNDLE_FILE)
  const bundleBytes = fs.readFileSync(bundleFile)
  fs.appendFileSync(bundleFile, 'z')
  const dTampered = installDeps()
  const rTampered = await installRelease(dir, { source: k.dir, commit: k.c2, by: 'keeper' }, dTampered.deps)
  assert.equal(rTampered.code, 2, dTampered.lines.join('\n'))
  assert.match(dTampered.lines.join('\n'), /hashes no longer match/)
  fs.writeFileSync(bundleFile, bundleBytes, { mode: 0o600 })

  // Custom backupMaxAgeHours: 30h-old backup is accepted when backupMaxAgeHours is raised to 48.
  fs.writeFileSync(manifestPath, `${JSON.stringify(staleManifest, null, 2)}\n`, { mode: 0o600 })
  setHouseFact(dir, 'backupMaxAgeHours', 48, 'keeper')
  commitPrivateLine(record, path.join(dir, 'sealed'), 'A commit after backup.')
  const dOk = installDeps()
  const rOk = await installRelease(dir, { source: k.dir, commit: k.c2, by: 'keeper' }, dOk.deps)
  assert.equal(rOk.code, 0, dOk.lines.join('\n'))
  assert.match(dOk.lines.join('\n'), /ok\s+latest proven backup/)
  const lastLog = readLog(dir).at(-1)
  assert.ok(lastLog.checks.some((c) => c.name === 'backup' && c.result === 'ok'))
})

// ── 7 ──
test('7. keep: with --keep=2 and four runs, two proven sets remain including the newest; a failed run removes nothing', async (t) => {
  const { dir } = makeHouse(t, { setBackupDir: true })
  let tick = Date.parse('2026-12-19T10:00:00.000Z')
  const now = () => (tick += 5_000)

  const sets = []
  for (let i = 0; i < 4; i++) {
    const r = await backupHouse(dir, { keep: 2, by: 'keeper' }, { out: () => {}, now })
    assert.equal(r.code, 0)
    sets.push(r.set)
  }
  const agentDir = path.dirname(path.join(readHouse(dir).paths.backupDir, bAgentId(dir), sets[0]))
  const kept = fs.readdirSync(agentDir).filter((n) => n !== BACKUP_LATEST_FILE).sort()
  assert.deepEqual(kept, [sets[2], sets[3]].sort())
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), sets[3])

  // A failed run removes nothing.
  const failStarter = async (program, args, opts) => {
    const r = await defaultProcessStarter(program, args, opts)
    if (program === 'git' && args.includes('bundle')) {
      fs.writeFileSync(args[args.indexOf('create') + 1], 'broken')
    }
    return r
  }
  const fail = await backupHouse(dir, { keep: 1, by: 'keeper' }, { run: failStarter, out: () => {}, now })
  assert.equal(fail.code, 3)
  assert.deepEqual(fs.readdirSync(agentDir).filter((n) => n !== BACKUP_LATEST_FILE).sort(), [sets[2], sets[3]].sort())
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), sets[3])
})

// ── 8 ──
test('8. two backups at once: the second refuses on the house lock and changes nothing', async (t) => {
  const { root, dir, backups } = makeHouse(t, { setBackupDir: true })
  const held = acquireFileLockSync(path.join(dir, '.house.lock'), 1000)
  assert.ok(held)
  t.after(() => held.release())

  const logBefore = fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8')
  const lines = []
  const res = await backupHouse(dir, { by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(res.code, 2, lines.join('\n'))
  assert.equal(res.outcome, 'refused')
  assert.match(lines.join('\n'), /\.house\.lock is held/)
  assert.equal(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), logBefore)
  assert.equal(fs.existsSync(backups), false)

  // Also via CLI.
  const cli = runCli(['backup', `--house=${dir}`, '--by=keeper'], root)
  assert.equal(cli.status, 2)
  assert.match(cli.stdout + cli.stderr, /\.house\.lock is held/)
})

// ── 9 ──
test('9. modes: backup folders are 0700 and backup files are 0600; backupDir refuses house folders', async (t) => {
  const { dir, backups } = makeHouse(t)

  // backupDir host fact refuses paths inside record, sealed, keys, releases (and symlinks into them).
  for (const bad of ['record', 'record/sub', 'sealed', 'sealed/sub', 'keys', 'keys/sub', 'releases', 'releases/sub', '.']) {
    assert.throws(() => setHouseFact(dir, 'backupDir', bad, 'keeper'), /must not be the same folder|may not (point into|hold) the code/, bad)
  }
  fs.symlinkSync(path.join(dir, 'record'), path.join(dir, 'link-to-rec'))
  assert.throws(() => setHouseFact(dir, 'backupDir', 'link-to-rec/backups', 'keeper'), /backupDir and record/)
  // backup without backupDir and without --to is refused.
  const noDir = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(noDir.code, 2)
  assert.equal(noDir.outcome, 'refused')

  // backup --to refuses those too.
  const refusedTo = await backupHouse(dir, { to: path.join(dir, 'keys', 'sub'), by: 'keeper' }, { out: () => {} })
  assert.equal(refusedTo.code, 2)

  // Real backup creates folders 0700 and files 0600.
  const res = await backupHouse(dir, { to: backups, by: 'keeper' }, { out: () => {} })
  assert.equal(res.code, 0)
  const agentDir = path.dirname(res.setDir)
  assert.equal(modeOf(backups), 0o700)
  assert.equal(modeOf(agentDir), 0o700)
  assert.equal(modeOf(res.setDir), 0o700)
  assert.equal(modeOf(path.join(agentDir, BACKUP_LATEST_FILE)), 0o600)
  for (const f of [RECORD_BUNDLE_FILE, SEALED_TAR_FILE, 'house.json', BACKUP_MANIFEST_FILE]) {
    assert.equal(modeOf(path.join(res.setDir, f)), 0o600, `${f} mode`)
  }

  // A backup folder that is already there keeps the mode the keeper gave it (it may be a mount point).
  const shared = path.join(path.dirname(backups), 'shared-disk')
  fs.mkdirSync(shared, { mode: 0o755 })
  fs.chmodSync(shared, 0o755)
  const onShared = await backupHouse(dir, { to: shared, by: 'keeper' }, { out: () => {} })
  assert.equal(onShared.code, 0)
  assert.equal(modeOf(shared), 0o755)
  assert.equal(modeOf(path.dirname(onShared.setDir)), 0o700)

  // An agent folder already there and open to others is refused, and is not changed.
  const open = path.join(path.dirname(backups), 'open-disk')
  fs.mkdirSync(path.join(open, path.basename(agentDir)), { recursive: true })
  fs.chmodSync(path.join(open, path.basename(agentDir)), 0o755)
  const lines = []
  const refusedOpen = await backupHouse(dir, { to: open, by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(refusedOpen.code, 2, lines.join('\n'))
  assert.match(lines.join('\n'), /open to group or others/)
  assert.equal(modeOf(path.join(open, path.basename(agentDir))), 0o755)
})

// ── 10 ──
test('10. no words and no secrets: manifest, logs and all output hold no room words and no planted secret value', async (t) => {
  const { root, dir, record } = makeHouse(t, { setBackupDir: true })
  commitPrivateLine(record, path.join(dir, 'sealed'), PLANT_ROOM_WORDS)
  const notesPath = path.join(record, 'rooms', 'studio', 'notes.jsonl')
  fs.writeFileSync(notesPath, `${JSON.stringify({ id: 'n1', text: PLANT_NOTE_WORDS })}\n`, 'utf8')
  buildRecordManifest({ recordDir: record, sealedDir: path.join(dir, 'sealed') })
  git(record, ['add', '-A'])
  git(record, ['commit', '--quiet', '-m', 'add private note'])

  // --by holding a secret is refused without logging or printing it.
  const badBy = runCli(['backup', `--house=${dir}`, `--by=${PLANT_ADMIN}`], root)
  assert.equal(badBy.status, 2)
  assertNoLeaks(badBy.stdout + badBy.stderr, 'refused --by output')

  const bCli = runCli(['backup', `--house=${dir}`, '--by=keeper'], root)
  assert.equal(bCli.status, 0, bCli.stdout + bCli.stderr)
  assertNoLeaks(bCli.stdout + bCli.stderr, 'backup CLI output')

  const stCli = runCli(['status', `--house=${dir}`], root)
  assert.equal(stCli.status, 0, stCli.stderr)
  assertNoLeaks(stCli.stdout + stCli.stderr, 'status CLI output')

  const unitCli = runCli(['unit', '--backup', `--house=${dir}`], root)
  assert.equal(unitCli.status, 0, unitCli.stderr)
  assertNoLeaks(unitCli.stdout + unitCli.stderr, 'unit --backup output')

  const agentDir = path.join(readHouse(dir).paths.backupDir, bAgentId(dir))
  const latestName = fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim()
  const manifestText = fs.readFileSync(path.join(agentDir, latestName, BACKUP_MANIFEST_FILE), 'utf8')
  assertNoLeaks(manifestText, 'backup.json')
  assertNoLeaks(fs.readFileSync(path.join(dir, 'install-log.jsonl'), 'utf8'), 'install-log.jsonl')

  const restored = path.join(root, 'restored-clean')
  const rCli = runCli(['restore', `--from=${path.join(agentDir, latestName)}`, `--house=${restored}`, '--by=keeper'], root)
  assert.equal(rCli.status, 0, rCli.stdout + rCli.stderr)
  assertNoLeaks(rCli.stdout + rCli.stderr, 'restore CLI output')
  assertNoLeaks(fs.readFileSync(path.join(restored, 'install-log.jsonl'), 'utf8'), 'restored install-log.jsonl')
})

// ── 11 ──
test('11. no cloud: every program started by backup and restore is git or tar, with no secrets in args', async (t) => {
  const { root, dir } = makeHouse(t, { setBackupDir: true })
  const calls = []
  const run = (program, args, opts) => {
    calls.push({ program, args: [...args] })
    return defaultProcessStarter(program, args, opts)
  }

  const b = await backupHouse(dir, { by: 'keeper' }, { run, out: () => {} })
  assert.equal(b.code, 0)
  const r = await restoreHouse(path.join(root, 'restored-prog'), { from: b.setDir, by: 'keeper' }, { run, out: () => {} })
  assert.equal(r.code, 0)

  assert.ok(calls.length > 0)
  for (const c of calls) {
    assert.ok(BACKUP_PROGRAMS.includes(c.program), `unexpected program started: ${c.program}`)
  }
  assert.deepEqual(new Set(calls.map((c) => c.program)), new Set(['git', 'tar']))
  assertNoLeaks(JSON.stringify(calls), 'program argument lists')
})

// ── 12 ──
test('12. unit --backup prints a timer and a service naming the house with no secret; status reports backup state', async (t) => {
  const { root, dir } = makeHouse(t, { setBackupDir: true })

  // Before any backup: status says "no proven backup".
  const stBefore = runCli(['status', `--house=${dir}`], root)
  assert.equal(stBefore.status, 0, stBefore.stderr)
  assert.match(stBefore.stdout, /no proven backup/)
  assert.equal(backupStatus(dir).latest, null)

  // unit --backup prints service + timer, installs nothing, holds no secret.
  const unitRes = runCli(['unit', '--backup', `--house=${dir}`], root)
  assert.equal(unitRes.status, 0, unitRes.stderr)
  const text = unitRes.stdout
  assert.equal(text.trim(), systemdBackupUnit(dir).trim())
  assert.match(text, /\[Service\]/)
  assert.match(text, /Type=oneshot/)
  assert.match(text, new RegExp(`^User=${process.getuid()}$`, 'm'))
  assert.match(text, /\[Timer\]/)
  assert.match(text, /OnCalendar=/)
  assert.match(text, /WantedBy=timers\.target/)
  assert.ok(text.includes(`--house=${dir}`))
  assert.match(text, /backup --house=/)
  assertNoLeaks(text, 'unit --backup')

  // After a backup: status shows backup folder, newest proven set, age in hours, record HEAD, same device.
  const b = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(b.code, 0)
  const stAfter = runCli(['status', `--house=${dir}`], root)
  assert.equal(stAfter.status, 0, stAfter.stderr)
  assert.ok(stAfter.stdout.includes(readHouse(dir).paths.backupDir))
  assert.ok(stAfter.stdout.includes(b.set))
  assert.match(stAfter.stdout, /age \d+\.\d+ hours/)
  assert.ok(stAfter.stdout.includes(b.manifest.recordHead))
  assert.match(stAfter.stdout, /same device/)
})

// ── 13 ──
test('13. uncommitted paths: with one changed uncommitted file in the record, backup still proves, count is 1, output warns plainly', async (t) => {
  const { dir, record } = makeHouse(t, { setBackupDir: true })
  const uncommittedRel = 'rooms/studio/transcripts/uncommitted-draft-991.jsonl'
  const full = path.join(record, uncommittedRel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, `${JSON.stringify({ role: 'user', text: PLANT_ROOM_WORDS })}\n`, 'utf8')

  const lines = []
  const res = await backupHouse(dir, { by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(res.code, 0, lines.join('\n'))
  assert.equal(res.manifest.uncommittedCount, 1)

  const outText = lines.join('\n')
  assert.match(outText, /1 uncommitted record path.*not in this backup/)
  // Never prints or logs the path or its contents.
  assert.ok(!outText.includes('uncommitted-draft-991'), 'output leaked uncommitted filename')
  const manifestText = fs.readFileSync(path.join(res.setDir, BACKUP_MANIFEST_FILE), 'utf8')
  assert.ok(!manifestText.includes('uncommitted-draft-991'), 'manifest leaked uncommitted filename')
  assertNoLeaks(outText, 'uncommitted backup output')
  assertNoLeaks(manifestText, 'uncommitted backup manifest')
})

// ── unexpected error (stopped) ──
test('unexpected error during backup stops cleanly (exit 3), removes half-made set, releases lock, leaks no error text', async (t) => {
  const { dir } = makeHouse(t, { setBackupDir: true })
  const lines = []
  const res = await backupHouse(
    dir,
    { by: 'keeper' },
    {
      out: (l) => lines.push(l),
      hooks: {
        afterWrite: () => {
          throw Object.assign(new Error(`disk full; ${PLANT_ADMIN}`), { code: 'ENOSPC' })
        },
      },
    }
  )
  assert.equal(res.code, 3, lines.join('\n'))
  assert.equal(res.outcome, 'stopped')
  const said = lines.join('\n')
  assert.match(said, /stopped on an error it did not expect \(ENOSPC\)/)
  assert.doesNotMatch(said, /disk full/)
  assertNoLeaks(said, 'stopped backup output')
  assert.equal(fs.existsSync(path.join(dir, '.house.lock')), false)
  const agentDir = path.join(readHouse(dir).paths.backupDir, bAgentId(dir))
  assert.deepEqual(fs.readdirSync(agentDir), [])
})


// ── What a backup may remove, and where it may write ──
test('a backup removes only its own whole sets, refuses a folder with a LATEST it did not write, and one backup at a time writes to a folder', async (t) => {
  const { dir, backups } = makeHouse(t, { setBackupDir: true })
  const first = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(first.code, 0)
  const agentDir = path.dirname(first.setDir)

  // Another agent's proven set, and a set of ours with one more file in it: neither is ours to remove.
  const others = path.join(agentDir, '2020-01-01T00-00-00-000Z-aaaaaaa')
  fs.cpSync(first.setDir, others, { recursive: true })
  const m = JSON.parse(fs.readFileSync(path.join(others, BACKUP_MANIFEST_FILE), 'utf8'))
  fs.writeFileSync(path.join(others, BACKUP_MANIFEST_FILE), JSON.stringify({ ...m, agentId: 'another-agent' }))
  const withMore = path.join(agentDir, '2020-01-02T00-00-00-000Z-bbbbbbb')
  fs.cpSync(first.setDir, withMore, { recursive: true })
  fs.writeFileSync(path.join(withMore, 'keepers-file.txt'), 'kept')

  const second = await backupHouse(dir, { by: 'keeper', keep: 1 }, { out: () => {} })
  assert.equal(second.code, 0)
  const left = fs.readdirSync(agentDir).sort()
  assert.deepEqual(left, [path.basename(others), path.basename(withMore), BACKUP_LATEST_FILE, second.set].sort())
  assert.equal(fs.readFileSync(path.join(withMore, 'keepers-file.txt'), 'utf8'), 'kept')

  // A folder whose LATEST is somebody else's file is not used, and the file is not replaced.
  const foreign = path.join(path.dirname(backups), 'foreign')
  const foreignAgent = path.join(foreign, path.basename(agentDir))
  fs.mkdirSync(foreignAgent, { recursive: true, mode: 0o700 })
  fs.chmodSync(foreignAgent, 0o700)
  fs.writeFileSync(path.join(foreignAgent, BACKUP_LATEST_FILE), 'my own notes about the latest thing\n')
  const lines = []
  const refused = await backupHouse(dir, { to: foreign, by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(refused.code, 2, lines.join('\n'))
  assert.match(lines.join('\n'), /did not write/)
  assert.equal(fs.readFileSync(path.join(foreignAgent, BACKUP_LATEST_FILE), 'utf8'), 'my own notes about the latest thing\n')
  assert.deepEqual(fs.readdirSync(foreignAgent), [BACKUP_LATEST_FILE])

  // While another backup (from any house) holds the folder, this one refuses and changes nothing.
  const held = tryAcquireFileLock(path.join(agentDir, '.sol27-backup.lock'))
  assert.ok(held)
  const before = fs.readdirSync(agentDir).filter((n) => n !== '.sol27-backup.lock').sort()
  const busy = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(busy.code, 2)
  assert.deepEqual(fs.readdirSync(agentDir).filter((n) => n !== '.sol27-backup.lock').sort(), before)
  held.release()
  assert.equal((await backupHouse(dir, { by: 'keeper' }, { out: () => {} })).code, 0)
})

test('a key or the secrets under a second name in sealed/ never enter a set; an identity changed and not committed does not prove', async (t) => {
  const { dir, record, backups } = makeHouse(t, { setBackupDir: true })
  // A hard link in sealed/ to secrets.env: the backup refuses before writing anything.
  fs.linkSync(path.join(dir, 'secrets.env'), path.join(dir, 'sealed', 'people', 'looks-ordinary.enc'))
  const lines = []
  const refused = await backupHouse(dir, { by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(refused.code, 2, lines.join('\n'))
  assertNoLeaks(lines.join('\n'), 'refusal')
  const agentDirs = fs.existsSync(backups) ? fs.readdirSync(backups) : []
  for (const a of agentDirs) assert.deepEqual(fs.readdirSync(path.join(backups, a)).filter((n) => !n.startsWith('.sol27-backup.lock')), [])
  fs.rmSync(path.join(dir, 'sealed', 'people', 'looks-ordinary.enc'))

  // agent.json's id changed in the working tree and never committed: the committed copy is another agent's.
  const agentFile = path.join(record, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'))
  fs.writeFileSync(agentFile, `${JSON.stringify({ ...agent, agentId: 'renamed-agent' }, null, 2)}\n`)
  const lines2 = []
  const failed = await backupHouse(dir, { by: 'keeper' }, { out: (l) => lines2.push(l) })
  assert.equal(failed.code, 3, lines2.join('\n'))
  assert.equal(failed.reason, 'verify_mismatch')
  assert.equal(fs.existsSync(path.join(backups, 'renamed-agent', BACKUP_LATEST_FILE)), false)
})

test('restore: the new house is closed to others, carries no old backup folder, has no hooks, and is never built inside a house or a backup folder', async (t) => {
  const { root, dir, backups } = makeHouse(t, { setBackupDir: true })
  const b = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(b.code, 0)

  const newDir = path.join(root, 'restored')
  const lines = []
  const r = await restoreHouse(newDir, { from: b.setDir, by: 'keeper' }, { out: (l) => lines.push(l) })
  assert.equal(r.code, 0, lines.join('\n'))
  assert.equal(modeOf(newDir), 0o700)
  assert.equal(readHouse(newDir).paths.backupDir, null)
  assert.match(lines.join('\n'), /backup folder was not carried over/)
  const hooks = path.join(newDir, 'record', '.git', 'hooks')
  assert.ok(!fs.existsSync(hooks) || fs.readdirSync(hooks).length === 0, 'no hook is copied into the restored record')

  // Inside the living house (an empty keys/ sub-folder), and inside the backup folder: refused, nothing made.
  const insideHouse = path.join(dir, 'keys', 'new-house')
  const r2 = await restoreHouse(insideHouse, { from: b.setDir, by: 'keeper' }, { out: () => {} })
  assert.equal(r2.code, 2)
  assert.equal(fs.existsSync(insideHouse), false)
  const insideBackups = path.join(path.dirname(b.setDir), 'new-house')
  const r3 = await restoreHouse(insideBackups, { from: b.setDir, by: 'keeper' }, { out: () => {} })
  assert.equal(r3.code, 2)
  assert.equal(fs.existsSync(insideBackups), false)
  // Through a link whose real place is inside the backup folder.
  const link = path.join(root, 'link-into-backups')
  fs.symlinkSync(path.dirname(b.setDir), link)
  const r4 = await restoreHouse(path.join(link, 'via-link'), { from: b.setDir, by: 'keeper' }, { out: () => {} })
  assert.equal(r4.code, 2)
  assert.equal(fs.existsSync(path.join(path.dirname(b.setDir), 'via-link')), false)

  // A set whose house.json was changed after it was proven: the install's check and a restore both refuse it.
  fs.appendFileSync(path.join(b.setDir, 'house.json'), '\n')
  const check = await verifyLatestBackupForInstall(readHouse(dir))
  assert.equal(check.ok, false)
  const r5 = await restoreHouse(path.join(root, 'restored-two'), { from: b.setDir, by: 'keeper' }, { out: () => {} })
  assert.equal(r5.code, 2)
  assert.equal(fs.existsSync(path.join(root, 'restored-two')), false)
  assert.ok(backups)
})

// ── From the second outside read ──
test('memory never goes back in the backup folder; a folder under a set file name is not a set; a restore keeps a setting made meanwhile and stays out of the backup folder', async (t) => {
  const { root, dir, record, backups } = makeHouse(t, { setBackupDir: true })
  commitPrivateLine(record, path.join(dir, 'sealed'), 'a line that makes the history longer')
  const first = await backupHouse(dir, { by: 'keeper' }, { out: () => {} })
  assert.equal(first.code, 0)
  const agentDir = path.dirname(first.setDir)

  // The record goes back one commit (as a house restored from an older set would be): refused, nothing touched.
  git(record, ['reset', '--quiet', '--hard', 'HEAD~1'])
  const before = fs.readdirSync(agentDir).sort()
  const lines = []
  const older = await backupHouse(dir, { by: 'keeper', keep: 1 }, { out: (l) => lines.push(l) })
  assert.equal(older.code, 2, lines.join('\n'))
  assert.match(lines.join('\n'), /history this record does not hold/)
  assert.deepEqual(fs.readdirSync(agentDir).sort(), before)
  assert.equal(fs.readFileSync(path.join(agentDir, BACKUP_LATEST_FILE), 'utf8').trim(), first.set)
  git(record, ['reset', '--quiet', '--hard', first.manifest.recordHead])

  // A folder of the keeper's under the name of a set file: that folder is not a set of ours and is never pruned.
  const odd = path.join(agentDir, '2020-01-03T00-00-00-000Z-ccccccc')
  fs.cpSync(first.setDir, odd, { recursive: true })
  fs.rmSync(path.join(odd, SEALED_TAR_FILE))
  fs.mkdirSync(path.join(odd, SEALED_TAR_FILE))
  fs.writeFileSync(path.join(odd, SEALED_TAR_FILE, 'keepers-file.txt'), 'kept')
  const second = await backupHouse(dir, { by: 'keeper', keep: 1 }, { out: () => {} })
  assert.equal(second.code, 0)
  assert.equal(fs.readFileSync(path.join(odd, SEALED_TAR_FILE, 'keepers-file.txt'), 'utf8'), 'kept')

  // A restore beside the agent's folder, still inside the backup folder: refused, nothing made.
  const inRoot = path.join(backups, 'new-house')
  const r1 = await restoreHouse(inRoot, { from: second.setDir, by: 'keeper' }, { out: () => {} })
  assert.equal(r1.code, 2)
  assert.equal(fs.existsSync(inRoot), false)

  // A setting made on the new house while its record is being cloned is still there at the end.
  const newDir = path.join(root, 'restored')
  let setMeanwhile = false
  const run = (program, args, opts) => {
    if (!setMeanwhile && program === 'git' && args.includes('clone')) {
      setMeanwhile = true
      setHouseFact(newDir, 'stopGraceSec', 7, 'keeper')
    }
    return defaultProcessStarter(program, args, opts)
  }
  const out = []
  const r2 = await restoreHouse(newDir, { from: second.setDir, by: 'keeper' }, { run, out: (l) => out.push(l) })
  assert.equal(r2.code, 0, out.join('\n'))
  assert.equal(setMeanwhile, true)
  assert.equal(readHouse(newDir).facts.stopGraceSec, 7)
})
