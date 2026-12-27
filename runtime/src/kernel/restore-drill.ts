/** Clone a record, verify it, index it and wake it: the proof that a copy of the agent is the agent. */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { composeContext } from './compose.ts'
import { RECORD_DIR } from './config.ts'
import { closeSharedDb, reindex } from './index.ts'
import { matchRecordPrivacyMarkers } from './protocol.ts'
import { appendGateReceipt, buildRecordManifest, sha256Hex, verifySpiritRecord, type VerifySpiritRecordResult } from './spirit-record.ts'
import { getGitHead } from './tools.ts'

export interface RestoreDrillResult {
  ok: boolean
  gitHead: string
  cloneVerified: boolean
  verifyResult: VerifySpiritRecordResult
  reindexedItems: number
  studioLoadedBlocks: string[]
  strangerLoadedBlocks: string[]
  wakeDigestSha256: string
  durationMs: number
}

export function runRestoreDrill(opts: {
  recordDir?: string
  sealedDir?: string
  keysDir?: string
  writeReceipt?: boolean
} = {}): RestoreDrillResult {
  const t0 = Date.now()
  const recordDir = path.resolve(opts.recordDir ?? RECORD_DIR)
  const gitHead = getGitHead(recordDir)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spirit-record-drill-'))
  const cloneDir = path.join(tmpRoot, 'clone')

  try {
    execFileSync('git', ['clone', '--quiet', recordDir, cloneDir], { stdio: 'pipe' })
    const verifyResult = verifySpiritRecord({
      recordDir: cloneDir,
      sealedDir: opts.sealedDir,
      keysDir: opts.keysDir,
    })

    const stats = reindex(cloneDir)
    const studioCtx = composeContext({
      room: 'studio',
      trial: true,
      recordDir: cloneDir,
    })
    const strangerCtx = composeContext({
      room: 'stranger',
      trial: true,
      recordDir: cloneDir,
    })

    const privateBlocksInStranger = strangerCtx.stats.loadedBlocks.filter(
      (b) => b === 'room-profile' || b === 'handoff' || b === 'room-memory'
    )
    const markerHitsInStranger = matchRecordPrivacyMarkers(strangerCtx.systemPrompt, cloneDir, {
      includeGeneric: false,
    })

    const wakeOk =
      verifyResult.ok &&
      stats.totalItems > 0 &&
      studioCtx.manifestMeta.pageSource === 'self/page.md' &&
      strangerCtx.manifestMeta.pageSource === 'self/page.md' &&
      privateBlocksInStranger.length === 0 &&
      markerHitsInStranger.length === 0

    const wakeDigestSha256 = sha256Hex(
      `${studioCtx.manifestMeta.pageSha256}:${strangerCtx.manifestMeta.pageSha256}`
    )
    const durationMs = Date.now() - t0

    if (opts.writeReceipt) {
      appendGateReceipt(recordDir, {
        kind: 'drill_receipt',
        status: wakeOk ? 'ran' : 'failed',
        git_head: gitHead,
        reindexed_items: stats.totalItems,
        wake_digest_sha256: wakeDigestSha256,
        duration_ms: durationMs,
      })
      if (fs.existsSync(path.join(recordDir, 'MANIFEST.json'))) {
        buildRecordManifest({ recordDir, sealedDir: opts.sealedDir })
      }
    }

    return {
      ok: wakeOk,
      gitHead,
      cloneVerified: verifyResult.ok,
      verifyResult,
      reindexedItems: stats.totalItems,
      studioLoadedBlocks: studioCtx.stats.loadedBlocks,
      strangerLoadedBlocks: strangerCtx.stats.loadedBlocks,
      wakeDigestSha256,
      durationMs,
    }
  } finally {
    closeSharedDb(cloneDir)
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}
