#!/usr/bin/env node
/**
 * Cohort Fitness Evaluator, Right-to-Retire & Gen N+1 CLI
 * (`runtime/scripts/evaluate-cohort.ts`, `npm run cohort:eval`).
 *
 * Usage:
 *   npm run cohort:eval -- --cohort-dir ./work/cohort-01 \
 *     [--affiliated ./affiliated-hashes.txt] [--apply-retirements] [--propose-next ./work/cohort-02.json] [--json]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyCohortRetirements,
  evaluateCohort,
  proposeNextGeneration,
} from '../src/kernel/cohort-fitness.ts'

function readFlag(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === flag && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1]
  }
  return undefined
}

function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag)
}

function main(): void {
  const argv = process.argv.slice(2)
  if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
    console.log(
      [
        'Usage: npm run cohort:eval -- --cohort-dir <dir> [options]',
        'Options:',
        '  --affiliated <file>       Newline-separated sha256 hashes (or raw emails to hash) excluded as affiliated',
        '  --include-shadow          Include shadow-simulator dry-run orders in evaluation',
        '  --apply-retirements       Execute Right-to-Retire archival for siblings with verdict=retire',
        '  --force                   Allow --apply-retirements before fixed.windowDays has elapsed',
        '  --propose-next <file>     Write Generation N+1 mutated manifest JSON to <file>',
        '  --source-manifest <file>  Override source cohort manifest path for mutation',
        '  --json                    Print JSON output',
      ].join('\n')
    )
    return
  }

  const cohortDir = readFlag(argv, '--cohort-dir')
  if (!cohortDir) {
    console.error('Error: --cohort-dir <dir> is required.')
    process.exit(1)
  }

  const report = evaluateCohort({
    cohortDir: path.resolve(cohortDir),
    affiliatedHashesPath: readFlag(argv, '--affiliated') ?? process.env.SOL27_AFFILIATED_HASHES_FILE ?? null,
    includeShadow: hasFlag(argv, '--include-shadow'),
  })

  const retired = hasFlag(argv, '--apply-retirements')
    ? applyCohortRetirements({
        cohortDir: path.resolve(cohortDir),
        report,
        force: hasFlag(argv, '--force'),
      })
    : []

  const nextOut = readFlag(argv, '--propose-next')
  let nextManifestPath: string | null = null
  if (nextOut) {
    const nextManifest = proposeNextGeneration({
      cohortDir: path.resolve(cohortDir),
      report,
      sourceManifestPath: readFlag(argv, '--source-manifest'),
    })
    nextManifestPath = path.resolve(nextOut)
    fs.mkdirSync(path.dirname(nextManifestPath), { recursive: true })
    fs.writeFileSync(nextManifestPath, JSON.stringify(nextManifest, null, 2) + '\n', 'utf8')
  }

  if (hasFlag(argv, '--json')) {
    console.log(JSON.stringify({ report, retired, nextManifestPath }, null, 2))
    return
  }

  console.log(
    `Cohort ${report.cohortId} (gen ${report.generation}): ${report.totals.promoted} promote, ${report.totals.survived} survive, ${report.totals.toRetire} retire | stranger net $${(report.totals.netStrangerCents / 100).toFixed(2)}, burn $${(report.totals.computeBurnCents / 100).toFixed(2)}`
  )
  for (const s of report.siblings) {
    console.log(
      `  - ${s.agentId}: [${s.verdict.toUpperCase()}] orders=${s.strangerOrders} (affiliated ignored=${s.affiliatedOrders}) net=$${(s.netStrangerCents / 100).toFixed(2)} margin=$${(s.netMarginCents / 100).toFixed(2)} — ${s.verdictReason}`
    )
  }
  if (retired.length > 0) {
    console.log(`Archived intact under Right to Retire: ${retired.map((r) => r.agentId).join(', ')}`)
  }
  if (nextManifestPath) {
    console.log(`Proposed next generation manifest: ${nextManifestPath}`)
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) main()
