#!/usr/bin/env node
/**
 * Cohort Distribution Emitter CLI (`runtime/scripts/emit-distribution.ts`, `npm run cohort:distribute`).
 *
 * Usage:
 *   npm run cohort:distribute -- --cohort-dir ./work/cohort-01 --out ./dist/cohort-01 \
 *     [--public-base https://cohort.example.org] [--include-retired] [--json]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { emitCohortDistribution } from '../src/kernel/cohort-distribution.ts'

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
        'Usage: npm run cohort:distribute -- --cohort-dir <dir> --out <dir> [options]',
        'Options:',
        '  --public-base <url>   Public http(s) origin for feed & canonical links',
        '  --include-retired     Include archived/retired siblings in distribution bundle',
        '  --json                Print JSON output',
      ].join('\n')
    )
    return
  }

  const cohortDir = readFlag(argv, '--cohort-dir')
  const outDir = readFlag(argv, '--out')
  if (!cohortDir || !outDir) {
    console.error('Error: --cohort-dir <dir> and --out <dir> are required.')
    process.exit(1)
  }

  const result = emitCohortDistribution({
    cohortDir: path.resolve(cohortDir),
    outDir: path.resolve(outDir),
    publicBaseUrl: readFlag(argv, '--public-base'),
    includeRetired: hasFlag(argv, '--include-retired'),
  })

  if (hasFlag(argv, '--json')) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(
    `Emitted distribution pack for ${result.cohortId} (gen ${result.generation}): ${result.emittedSiblings.length} sibling(s), ${result.files.length} file(s) -> ${result.outDir}`
  )
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) main()
