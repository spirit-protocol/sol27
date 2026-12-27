#!/usr/bin/env node
/** `npm run breed` does nothing: breeding is off. The cohort code stays in `kernel/cohort.ts`, for its tests. */
if (import.meta.main) {
  console.error('Breeding is off. Nothing was made.')
  process.exitCode = 1
}
