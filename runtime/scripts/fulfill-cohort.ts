#!/usr/bin/env node
/**
 * Cohort Fulfillment Queue Runner CLI
 * (`runtime/scripts/fulfill-cohort.ts`, `npm run cohort:fulfill`).
 *
 * Usage:
 *   npm run cohort:fulfill -- --cohort-dir ./work/cohort-01 [--agent <agentId>] [--include-retired] [--json]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCohortFulfillment } from '../src/kernel/cohort-fulfillment-runner.ts'

function readFlag(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === flag && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1]
  }
  return undefined
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      [
        'Usage: npm run cohort:fulfill -- --cohort-dir <dir> [--agent <id>] [--include-retired] [--json]',
        'Processes queued fulfillment jobs and emits signed Markdown + HTML deliverables.',
      ].join('\n')
    )
    return
  }

  const cohortDir = readFlag(argv, '--cohort-dir')
  if (!cohortDir) {
    console.error('Error: --cohort-dir <dir> is required.')
    process.exit(1)
  }

  const result = await runCohortFulfillment({
    cohortDir: path.resolve(cohortDir),
    agentId: readFlag(argv, '--agent'),
    includeRetired: argv.includes('--include-retired'),
  })

  if (argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(
    `Fulfillment pass (${result.cohortId}): delivered=${result.processed.length}, awaiting_intake=${result.skippedAwaitingIntake}, already_delivered=${result.skippedAlreadyDelivered}`
  )
  for (const r of result.processed) {
    console.log(`  - ${r.agentId}/${r.orderId} -> ${r.artifactRef} (withinSla=${r.withinSla})`)
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
