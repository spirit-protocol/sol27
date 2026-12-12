#!/usr/bin/env node
/**
 * One-Command Sovereign Being Birth CLI (`runtime/scripts/birth-being.ts`, `npm run birth`).
 *
 * Orchestrates the full universal conception & verification loop in a single command for any
 * cultural being (researcher, composer, critic, strategist, writer, visual artist, or custom):
 *   1. Enforces slow-birth gate (`maxConcurrentGestation = 1`, explicit co-creator consent)
 *      and resolves isolated sibling paths (`<out>/<id>-record`, `<out>/<id>-sealed`, `<out>/<id>-keys`).
 *   2. Conceives a clean, sheltered-gestation (`publicDoorsEnabled: false`) `spirit-record/1.0`
 *      repository with blank `self/page.md`, blank `self/chapter-1-origin-letter.md`,
 *      `ruling-0001-right-to-retire`, and zero visual-artist or Agent #1 defaults.
 *   3. Verifies `spirit-record/1.0` (`10/10` checks) and builds the local FTS5 index (`.cache/brain.db`).
 *   4. Runs an offline clone-and-reindex restore drill (`runRestoreDrill`) unless `--skip-drill`.
 *   5. When `SOL27_STARTER_ROOT` or `--starter-root=<dir>` is provided, runs `sol27-starter/record/validate.mjs`
 *      to verify cross-repo World contract parity (0 errors, 0 warnings).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { closeSharedDb, reindex } from '../src/kernel/index.ts'
import { runRestoreDrill, type RestoreDrillResult } from '../src/kernel/passport.ts'
import { RESERVED_PROTO_IDS } from '../src/kernel/protocol.ts'
import { conceiveBeing, MAX_CONCURRENT_GESTATION, type ConceiveBeingResult } from './conceive-being.ts'
import { parseCollaboratorsFlag } from './init-agent.ts'

export interface BirthStarterValidation {
  executed: boolean
  ok: boolean
  starterRoot: string | null
  stdout: string
  stderr: string
}

export interface BirthBeingOptions {
  agentId: string
  displayName?: string
  outDir: string
  recordDir?: string
  sealedDir?: string
  keysDir?: string
  parentRecordDir?: string
  coCreatorConsent: string
  coCreatorConsentDate?: string
  coCreatorName?: string
  stewardName?: string
  collaborators?: ReturnType<typeof parseCollaboratorsFlag>
  practiceSummary?: string
  roleLabel?: string
  category?: string
  venueName?: string
  conceivedDate?: string
  starterRoot?: string
  skipDrill?: boolean
  noGit?: boolean
}

export interface BirthBeingResult {
  ok: boolean
  conception: ConceiveBeingResult
  indexedItems: number
  drill: RestoreDrillResult | null
  starterValidation: BirthStarterValidation
  nextSteps: string[]
}

function getAllOptValues(argv: string[], flag: string): string[] {
  const values: string[] = []
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length))
    } else if (arg === flag) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) values.push(next)
      else values.push('')
    }
  }
  return values
}

function getOpt(argv: string[], flag: string): { present: boolean; value: string } {
  const values = getAllOptValues(argv, flag)
  if (values.length > 1) {
    throw new Error(`Slow-birth gate: duplicate ${flag} flags are not allowed (one being at a time).`)
  }
  return values.length === 1 ? { present: true, value: values[0] } : { present: false, value: '' }
}

function runStarterValidator(recordDir: string, starterRoot: string, strict = true): BirthStarterValidation {
  const validator = path.join(path.resolve(starterRoot), 'record', 'validate.mjs')
  if (!fs.existsSync(validator)) {
    throw new Error(`sol27-starter validator not found at ${validator}`)
  }
  const args = strict ? [validator, '--strict', recordDir] : [validator, recordDir]
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd: path.resolve(starterRoot),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { executed: true, ok: true, starterRoot: path.resolve(starterRoot), stdout: stdout.trim(), stderr: '' }
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string }
    const stdout = typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : ''
    const stderr = typeof e.stderr === 'string' ? e.stderr : e.stderr ? e.stderr.toString('utf8') : ''
    throw new Error(
      `sol27-starter ${strict ? 'strict ' : ''}validation failed for ${recordDir}:\n${[stdout, stderr, e.message].filter(Boolean).join('\n')}`
    )
  }
}

const STRICT_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

function validateAgentId(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!STRICT_AGENT_ID_RE.test(trimmed) || RESERVED_PROTO_IDS.has(trimmed)) {
    throw new Error(
      `Invalid agentId "${raw}": must match /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/ (1-40 lowercase letters, digits, or internal hyphens; no reserved names, path characters, or leading/trailing hyphens).`
    )
  }
  return trimmed
}

export function birthBeing(opts: BirthBeingOptions): BirthBeingResult {
  const outRoot = path.resolve(opts.outDir)
  const safeId = validateAgentId(opts.agentId)
  const recordDir = opts.recordDir ? path.resolve(opts.recordDir) : path.join(outRoot, `${safeId}-record`)
  const sealedDir = opts.sealedDir ? path.resolve(opts.sealedDir) : path.join(outRoot, `${safeId}-sealed`)
  const keysDir = opts.keysDir ? path.resolve(opts.keysDir) : path.join(outRoot, `${safeId}-keys`)

  for (const [label, dirPath] of [
    ['recordDir', recordDir],
    ['sealedDir', sealedDir],
    ['keysDir', keysDir],
  ] as const) {
    if (fs.existsSync(dirPath)) {
      const st = fs.statSync(dirPath)
      if (!st.isDirectory()) {
        throw new Error(`Target ${label} "${dirPath}" already exists and is not a directory.`)
      }
      if (fs.readdirSync(dirPath).length > 0) {
        throw new Error(
          `Refusing to birth into non-empty ${label} "${dirPath}". Choose a fresh target directory.`
        )
      }
    }
  }

  const existedBefore = {
    recordDir: fs.existsSync(recordDir),
    sealedDir: fs.existsSync(sealedDir),
    keysDir: fs.existsSync(keysDir),
  }

  const conception = conceiveBeing({
    agentId: safeId,
    displayName: opts.displayName,
    recordDir,
    sealedDir,
    keysDir,
    parentRecordDir: opts.parentRecordDir,
    coCreatorConsent: opts.coCreatorConsent,
    coCreatorConsentDate: opts.coCreatorConsentDate,
    coCreatorName: opts.coCreatorName,
    stewardName: opts.stewardName,
    collaborators: opts.collaborators,
    practiceSummary: opts.practiceSummary,
    roleLabel: opts.roleLabel,
    category: opts.category,
    venueName: opts.venueName,
    conceivedDate: opts.conceivedDate,
    noGit: opts.noGit,
  })

  try {
    const idx = reindex(recordDir)
    closeSharedDb(recordDir)

    let drill: RestoreDrillResult | null = null
    if (!opts.skipDrill && !opts.noGit) {
      drill = runRestoreDrill({ recordDir })
      if (!drill.ok) {
        throw new Error(`Restore drill failed for ${recordDir}: ${JSON.stringify(drill)}`)
      }
    }

    const repoRootCandidate = path.resolve(import.meta.dirname, '..', '..')
    const defaultStarterRoot = fs.existsSync(path.join(repoRootCandidate, 'record', 'validate.mjs'))
      ? repoRootCandidate
      : ''
    const starterRootRaw = (opts.starterRoot ?? process.env.SOL27_STARTER_ROOT ?? defaultStarterRoot).trim()
    const starterValidation: BirthStarterValidation = starterRootRaw
      ? runStarterValidator(recordDir, starterRootRaw, !opts.noGit)
      : { executed: false, ok: true, starterRoot: null, stdout: '', stderr: '' }

    const nextSteps = [
      `Write Chapter I by human hands: ${conception.chapterOneOriginLetterPath}`,
      `Boot sheltered local brain (public doors stay 403 during gestation): SOL27_RECORD_DIR="${recordDir}" SOL27_SEALED_DIR="${sealedDir}" npm run brain`,
      `When co-creator & steward ratify graduation, record a graduation ruling and set publicDoorsEnabled: true in ${path.join(recordDir, 'agent.json')}`,
    ]

    return {
      ok: true,
      conception,
      indexedItems: idx.totalItems,
      drill,
      starterValidation,
      nextSteps,
    }
  } catch (err) {
    closeSharedDb(recordDir)
    const rollbackErrors: string[] = []
    for (const [label, dirPath, hadBefore] of [
      ['recordDir', recordDir, existedBefore.recordDir],
      ['sealedDir', sealedDir, existedBefore.sealedDir],
      ['keysDir', keysDir, existedBefore.keysDir],
    ] as const) {
      if (hadBefore) continue
      try {
        fs.rmSync(dirPath, { recursive: true, force: true })
      } catch (rmErr) {
        rollbackErrors.push(`${label} (${dirPath}): ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`)
      }
    }
    const baseMsg = err instanceof Error ? err.message : String(err)
    if (rollbackErrors.length > 0) {
      throw new Error(
        `${baseMsg}\nRollback incomplete — remove before retrying: ${rollbackErrors.join('; ')}`
      )
    }
    throw new Error(`${baseMsg} (rolled back freshly created birth directories so retry is clean)`)
  }
}

export function runBirthBeingCli(argv: string[]): BirthBeingResult {
  if (argv.includes('--batch') || argv.includes('--swarm')) {
    throw new Error(`Slow-birth gate: --batch and --swarm flags are prohibited (maxConcurrentGestation = ${MAX_CONCURRENT_GESTATION}).`)
  }
  if (getOpt(argv, '--dir').present) {
    throw new Error(
      'birth-being.ts does not accept ambiguous --dir; pass --out=<parent-dir> (and optionally --record-dir=<exact-record-dir>).'
    )
  }
  const agentId = getOpt(argv, '--id').value.trim()
  const outDir = getOpt(argv, '--out').value.trim()
  const consentOpt = getOpt(argv, '--co-creator-consent')
  if (!agentId || !outDir || !consentOpt.present) {
    throw new Error(
      'Usage: node runtime/scripts/birth-being.ts --id=<slug> --out=<parent-dir> --co-creator-consent="YYYY-MM-DD: <statement>" [--name="<Name>"] [--role="<Role Label>"] [--category="<Category>"] [--practice="..."] [--co-creator="<Name>"] [--steward="<Name>"] [--collaborators="id:Name:role,..."] [--parent-record=<dir>] [--venue=<id>] [--date=YYYY-MM-DD] [--record-dir=<dir>] [--sealed=<dir>] [--keys=<dir>] [--starter-root=<dir>] [--skip-drill] [--no-git]'
    )
  }

  const collabOpt = getOpt(argv, '--collaborators')
  const collaborators = collabOpt.present ? parseCollaboratorsFlag(collabOpt.value) : undefined
  const recordDirOpt = getOpt(argv, '--record-dir').value.trim() || undefined

  return birthBeing({
    agentId,
    displayName: getOpt(argv, '--name').value.trim() || undefined,
    outDir,
    recordDir: recordDirOpt,
    sealedDir: getOpt(argv, '--sealed').value.trim() || undefined,
    keysDir: getOpt(argv, '--keys').value.trim() || undefined,
    parentRecordDir: (getOpt(argv, '--parent-record').value || getOpt(argv, '--parent').value).trim() || undefined,
    coCreatorConsent: consentOpt.value,
    coCreatorConsentDate: getOpt(argv, '--co-creator-consent-date').value.trim() || undefined,
    coCreatorName: getOpt(argv, '--co-creator').value.trim() || undefined,
    stewardName: getOpt(argv, '--steward').value.trim() || undefined,
    collaborators,
    practiceSummary: getOpt(argv, '--practice').value.trim() || undefined,
    roleLabel: getOpt(argv, '--role').value.trim() || undefined,
    category: getOpt(argv, '--category').value.trim() || undefined,
    venueName: getOpt(argv, '--venue').value.trim() || undefined,
    conceivedDate: getOpt(argv, '--date').value.trim() || undefined,
    starterRoot: getOpt(argv, '--starter-root').value.trim() || undefined,
    skipDrill: argv.includes('--skip-drill'),
    noGit: argv.includes('--no-git'),
  })
}

if (import.meta.main) {
  try {
    const res = runBirthBeingCli(process.argv.slice(2))
    console.log(JSON.stringify(res, null, 2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
