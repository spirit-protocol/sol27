#!/usr/bin/env node
/**
 * Local Multi-Being Cohort Shadow Storefront CLI
 * (`runtime/scripts/serve-cohort.ts`, `npm run cohort:serve`).
 *
 * Usage:
 *   npm run cohort:serve -- --cohort-dir ./work/cohort-01 [--port 2790] [--affiliated ./affiliated.txt]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startCohortCommerceServer } from '../src/doors/cohort-commerce-router.ts'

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
        'Usage: npm run cohort:serve -- --cohort-dir <dir> [--port 2790] [--affiliated <file>]',
        'Starts a local 127.0.0.1 shadow-mode multi-being commerce router & live scoreboard (no live Stripe).',
      ].join('\n')
    )
    return
  }

  const cohortDir = readFlag(argv, '--cohort-dir')
  if (!cohortDir) {
    console.error('Error: --cohort-dir <dir> is required.')
    process.exit(1)
  }
  const portRaw = readFlag(argv, '--port')
  const port = portRaw ? Number(portRaw) : 2790
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Error: invalid --port "${portRaw}"`)
    process.exit(1)
  }

  const { url } = await startCohortCommerceServer({
    cohortDir: path.resolve(cohortDir),
    affiliatedHashesPath: readFlag(argv, '--affiliated') ?? process.env.SOL27_AFFILIATED_HASHES_FILE ?? null,
    host: '127.0.0.1',
    port,
    liveMode: false,
  })
  console.log(`Cohort shadow storefront listening on ${url}`)
  console.log(`Scoreboard: ${url}/api/cohort/scoreboard`)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
