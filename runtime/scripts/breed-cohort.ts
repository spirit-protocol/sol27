#!/usr/bin/env node
/**
 * Cohort Batch Spawner CLI (`runtime/scripts/breed-cohort.ts`, `npm run breed`).
 *
 * Usage:
 *   npm run breed -- --manifest cohorts/cohort-01.json --out ./work/cohort-01 \
 *     [--open-doors] [--no-git] [--export-nursery ./dist/nursery] [--allow-gestation-preview] [--json]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { breedCohort } from '../src/kernel/cohort.ts'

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
        'Usage: npm run breed -- --manifest <cohort.json> --out <dir> [options]',
        'Options:',
        '  --open-doors               Open public doors (operatingState: live) at spawn',
        '  --no-git                   Skip git init/commits inside sibling records',
        '  --export-nursery <dir>     Also run tools/export-nursery.mjs into <dir>',
        '  --allow-gestation-preview  Allow Nursery preview while siblings are gestating',
        '  --skip-validate            Skip record/validate.mjs --strict check',
        '  --json                     Print full JSON result',
      ].join('\n')
    )
    return
  }

  const manifestPath = readFlag(argv, '--manifest')
  const outDir = readFlag(argv, '--out')
  if (!manifestPath || !outDir) {
    console.error('Error: --manifest <cohort.json> and --out <dir> are required.')
    process.exit(1)
  }

  const result = breedCohort({
    manifestPath: path.resolve(manifestPath),
    outDir: path.resolve(outDir),
    openDoors: hasFlag(argv, '--open-doors'),
    noGit: hasFlag(argv, '--no-git'),
    skipStarterValidation: hasFlag(argv, '--skip-validate'),
    exportNurseryDir: readFlag(argv, '--export-nursery'),
    allowGestationPreview: hasFlag(argv, '--allow-gestation-preview'),
  })

  if (hasFlag(argv, '--json')) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(
    `Spawned cohort ${result.cohortId} (gen ${result.generation}): ${result.siblings.length} sibling(s) in ${result.outDir}`
  )
  for (const s of result.state.siblings) {
    console.log(
      `  - ${s.agentId} [${s.status}] (${s.domain}) -> ${s.offerId} $${(s.priceCents / 100).toFixed(2)} ${s.currency.toUpperCase()}`
    )
  }
  console.log(`State: ${result.statePath}`)
  if (result.nurseryOutDir) console.log(`Nursery export: ${result.nurseryOutDir}`)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) main()
