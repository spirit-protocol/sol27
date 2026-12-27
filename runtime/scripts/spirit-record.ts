#!/usr/bin/env node
/**
 * Unified `spirit-record/1.0` CLI (`manifest`, `verify`, `drill`, `seal`, `withdraw`, `well-known`, `passport`).
 *
 * Examples:
 *   node runtime/scripts/spirit-record.ts verify   --house=/path/to/house   (record, sealed and keys come from its house.json)
 *   node runtime/scripts/spirit-record.ts manifest /path/to/agent-record   (npm run seal; writes MANIFEST.json; --commit commits it)
 *   node runtime/scripts/spirit-record.ts verify   --record=/path/to/agent-record --sealed=/path/to/agent-sealed --keys=/path/to/agent-keys
 *   node runtime/scripts/spirit-record.ts drill    --record=/path/to/agent-record --sealed=/path/to/agent-sealed --keys=/path/to/agent-keys
 *   node runtime/scripts/spirit-record.ts withdraw --record=/path/to/agent-record --sealed=/path/to/agent-sealed --keys=/path/to/agent-keys --person=p_demo
 *   node runtime/scripts/spirit-record.ts passport --record=/path/to/agent-record --sealed=/path/to/agent-sealed --keys=/path/to/agent-keys
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { RECORD_DIR } from '../src/kernel/config.ts'
import { acquireFileLockSync } from '../src/kernel/file-lock.ts'
import { MEMORY_COMMIT_LOCK } from '../src/kernel/tools.ts'
import { HOUSE_PATH_FLAGS, HouseError, houseDirFromArgs, readHouse, withoutHouseArgs } from '../src/kernel/house.ts'
import {
  buildRecordManifest,
  sealPersonRecord,
  verifySpiritRecord,
  withdrawPersonRecord,
  type SealedPersonRecord,
} from '../src/kernel/spirit-record.ts'
import { buildSpiritIndexPassport, buildWellKnownSpiritMind } from '../src/kernel/passport.ts'
import { verifyRemoteSpiritAgent } from '../src/kernel/remote-verify.ts'
import { authorEnv } from '../src/kernel/record-io.ts'
import { runRestoreDrill } from '../src/kernel/restore-drill.ts'

function getOpt(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === flag && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1]
  }
  return undefined
}

export async function runSpiritRecordCli(argv: string[]): Promise<number> {
  // In a house (`--house=<dir>` or `SOL27_HOUSE`) the three folders come from house.json and from
  // nowhere else. Only the paths are read: no secret is loaded for these commands.
  const houseFlags = argv.filter((x) => x === '--house' || x.startsWith('--house='))
  if (houseFlags.length > 1) throw new HouseError('Refusing more than one --house: name one house')
  const houseDir = houseDirFromArgs(argv)
  if (houseDir) {
    // `--out` is this command's older name for `--record`; it is refused beside a house as well, so a
    // writing command (seal, withdraw, manifest --commit) can never land on a folder the caller did not mean.
    const pathFlags = [...HOUSE_PATH_FLAGS, '--out']
    const flags = argv.filter((x) => pathFlags.some((f) => x === f || x.startsWith(`${f}=`)))
    if (flags.length > 0) {
      const names = [...new Set(flags.map((x) => x.split('=')[0]))].join(', ')
      throw new HouseError(
        `Refusing ${names} in the house at ${houseDir} (--house or SOL27_HOUSE): its record, sealed and keys folders are in its house.json`
      )
    }
  }
  const housePaths = houseDir ? readHouse(houseDir).paths : null
  argv = withoutHouseArgs(argv)
  const cmd = argv[0]
  const rest = argv.slice(1)
  const recordDir = housePaths
    ? housePaths.record
    : typedPath(getOpt(rest, '--record') ?? getOpt(rest, '--out') ?? (rest[0] && !rest[0].startsWith('--') ? rest[0] : RECORD_DIR))
  const sealedRaw = housePaths ? housePaths.sealed : (getOpt(rest, '--sealed') ?? process.env.SOL27_SEALED_DIR)
  const keysRaw = housePaths ? housePaths.keys : (getOpt(rest, '--keys') ?? process.env.SOL27_KEYS_DIR)
  const sealedDir = sealedRaw ? typedPath(sealedRaw) : undefined
  const keysDir = keysRaw ? typedPath(keysRaw) : undefined

  if (cmd === 'manifest') {
    const commit = rest.includes('--commit') && fs.existsSync(path.join(recordDir, '.git'))
    // The agent may be awake and committing: seal in turn with it, as its own processes do.
    if (commit) fs.mkdirSync(path.join(recordDir, '.cache'), { recursive: true })
    const turn = commit ? acquireFileLockSync(path.join(recordDir, MEMORY_COMMIT_LOCK), 30_000) : null
    if (commit && !turn) throw new Error('Something else is writing to this record and did not finish in 30 seconds. Nothing was sealed; run this again.')
    let manifest: ReturnType<typeof buildRecordManifest>
    let committed = false
    try {
      manifest = buildRecordManifest({ recordDir, sealedDir })
      if (commit) {
        execFileSync('git', ['add', 'MANIFEST.json'], { cwd: recordDir, stdio: 'pipe' })
        const dirty = execFileSync('git', ['status', '--porcelain', '--', 'MANIFEST.json'], {
          cwd: recordDir,
          encoding: 'utf8',
        }).trim()
        if (dirty) {
          execFileSync('git', ['commit', '--only', '-m', 'chore(manifest): seal spirit-record/1.0 MANIFEST.json', '--', 'MANIFEST.json'], {
            cwd: recordDir,
            stdio: 'pipe',
            env: { ...process.env, ...authorEnv(recordDir) },
          })
          committed = true
        }
      }
    } finally {
      turn?.release()
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          format: manifest.format,
          agentId: manifest.agent_id,
          gitHead: manifest.git_head,
          counts: manifest.counts,
          trackedFiles: Object.keys(manifest.files).length,
          committed,
        },
        null,
        2
      )
    )
    return 0
  }

  if (cmd === 'verify') {
    const res = verifySpiritRecord({ recordDir, sealedDir, keysDir })
    for (const c of res.checks) {
      console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(24)} ${c.detail}`)
    }
    return res.ok ? 0 : 1
  }

  if (cmd === 'drill') {
    const writeReceipt = rest.includes('--write-receipt')
    const res = runRestoreDrill({ recordDir, sealedDir, keysDir, writeReceipt })
    console.log(JSON.stringify(res, null, 2))
    return res.ok ? 0 : 1
  }

  if (cmd === 'seal') {
    const fileRaw = getOpt(rest, '--file')
    const personId = getOpt(rest, '--person')
    if (!sealedDir || !keysDir || !fileRaw) {
      throw new Error('seal requires --sealed=<dir> --keys=<dir> --file=<person.json> [--person=<id>]')
    }
    const payload = JSON.parse(fs.readFileSync(typedPath(fileRaw), 'utf8')) as SealedPersonRecord
    const res = sealPersonRecord({ sealedDir, keysDir, recordDir, personId, record: payload })
    console.log(JSON.stringify(res, null, 2))
    return 0
  }

  if (cmd === 'withdraw') {
    const personId = getOpt(rest, '--person')
    if (!sealedDir || !keysDir || !personId) {
      throw new Error('withdraw requires --sealed=<dir> --keys=<dir> --person=<id>')
    }
    const res = withdrawPersonRecord({ sealedDir, keysDir, personId, recordDir })
    console.log(JSON.stringify(res, null, 2))
    return 0
  }

  if (cmd === 'well-known') {
    const proof = buildWellKnownSpiritMind({ recordDir, sealedDir, keysDir })
    console.log(JSON.stringify(proof, null, 2))
    return proof.verified ? 0 : 1
  }

  if (cmd === 'passport') {
    const outPath = getOpt(rest, '--write')
    const passport = buildSpiritIndexPassport({ recordDir, sealedDir, keysDir })
    const json = `${JSON.stringify(passport, null, 2)}\n`
    if (outPath) {
      fs.mkdirSync(path.dirname(typedPath(outPath)), { recursive: true })
      fs.writeFileSync(typedPath(outPath), json, 'utf8')
    }
    process.stdout.write(json)
    return passport.index_tier === 'verified' ? 0 : 1
  }

  if (cmd === 'verify-url') {
    const targetUrl = getOpt(rest, '--url') ?? rest.find((a) => !a.startsWith('--'))
    if (!targetUrl) {
      throw new Error('Usage: spirit-record.ts verify-url <https://agent.example> [--json]')
    }
    const res = await verifyRemoteSpiritAgent(targetUrl)
    if (rest.includes('--json')) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(
        `\n✦ SPIRIT REMOTE CONTINUITY & PASSPORT VERIFIER (${res.baseUrl} · ${res.latencyMs}ms)\n`
      )
      for (const c of res.checks) {
        console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(28)} ${c.detail}`)
      }
    }
    return res.ok ? 0 : 1
  }

  throw new Error(
    'Usage: spirit-record.ts <manifest|verify|drill|seal|withdraw|well-known|passport|verify-url> ' +
      '(--house=<dir> | --record=<dir> [--sealed=<dir>] [--keys=<dir>])'
  )
}

if (import.meta.main) {
  runSpiritRecordCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
