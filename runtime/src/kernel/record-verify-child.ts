#!/usr/bin/env node
/**
 * Record check for the health mirror (`runtime/src/kernel/record-verify-child.ts`).
 *
 * Runs `verifySpiritRecord` in its own process so that hashing every file of a large record never
 * holds the brain's event loop. Usage: `node record-verify-child.ts <recordDir>`. The sealed store
 * and keys come from `SOL27_SEALED_DIR` / `SOL27_KEYS_DIR`, as for `spirit-record verify`; without
 * keys, sealed people are left closed (the public keyless mode the passport uses).
 *
 * Prints one JSON line holding counts only: `{"ok":true|false,"checks":<n>,"failed":<n>}`. Check
 * names and details never leave this process (they can name files, and files can name people).
 */
import path from 'node:path'
import { verifySpiritRecord } from './spirit-record.ts'

export interface RecordCheckCounts {
  ok: boolean
  checks: number
  failed: number
}

export function checkRecordCounts(recordDir: string, env: NodeJS.ProcessEnv = process.env): RecordCheckCounts {
  const sealedDir = env.SOL27_SEALED_DIR ? path.resolve(env.SOL27_SEALED_DIR) : undefined
  const keysDir = env.SOL27_KEYS_DIR ? path.resolve(env.SOL27_KEYS_DIR) : undefined
  try {
    const res = verifySpiritRecord({ recordDir, sealedDir, keysDir, allowPublicKeyless: !keysDir })
    const failed = res.checks.filter((c) => !c.ok).length
    return { ok: res.ok && failed === 0, checks: res.checks.length, failed }
  } catch {
    // A verifier that cannot finish on this record has not found it whole.
    return { ok: false, checks: 0, failed: 1 }
  }
}

if (import.meta.main) {
  const recordDir = process.argv[2]
  if (!recordDir) {
    process.exitCode = 2
  } else {
    process.stdout.write(`${JSON.stringify(checkRecordCounts(path.resolve(recordDir)))}\n`)
  }
}
