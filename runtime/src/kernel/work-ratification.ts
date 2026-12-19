/**
 * Work ratification (`runtime/src/kernel/work-ratification.ts`).
 *
 * A work the agent makes (`make_work`) is written with `ratified: false` and stays out of every
 * public surface until it is ratified, whatever its telling. A work row with no `ratified` field (a
 * work a keeper curated or imported by hand) is not touched by this rule.
 *
 * Two ways to ratify, and the kit does not assume a human signs each work:
 *   1. The keeper's command: `npm run work -- ratify <workId> --record=<dir> --by=<name>`.
 *   2. A second reader the keeper chose, named in `practice.json`:
 *      `"ratification": { "by": "reader", "reader": "<reader id>" }` (default `{ "by": "keeper" }`).
 *      A reader is a function the house is given (`registerWorkReader`); the kit ships none and makes
 *      no model call for this. It runs in the background after a work is written, off the person's
 *      response path, and either ratifies the work or leaves it unratified; one receipt line records
 *      the reader id and the verdict, never the work's text or free text from the reader.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { utcNow } from './config.ts'
import { reindex } from './index.ts'
import { isUnratifiedWork } from './relations.ts'
import { tripsParaphraseCheck, worksRowTripsParaphraseCheck } from './spirit-record.ts'
import { acquireWorksIndexLock, appendReceipt, commitRoomMemory, noteRoomWrite, worksIndexTestHooks } from './tools.ts'

export { isUnratifiedWork }

/** The pseudo-room a ratification is committed under (`memory(works): ...`). */
export const RATIFICATION_ROOM = 'works'

export type RatificationPolicy = { by: 'keeper' } | { by: 'reader'; reader: string }

/** Who may ratify, from `practice.json` `ratification` (default: the keeper). */
export function ratificationPolicy(recordDir: string): RatificationPolicy {
  let raw: unknown
  try {
    raw = (JSON.parse(fs.readFileSync(path.join(recordDir, 'practice.json'), 'utf8')) as Record<string, unknown>).ratification
  } catch {
    return { by: 'keeper' }
  }
  if (raw && typeof raw === 'object') {
    const r = raw as { by?: unknown; reader?: unknown }
    if (r.by === 'reader' && typeof r.reader === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(r.reader)) {
      return { by: 'reader', reader: r.reader }
    }
  }
  return { by: 'keeper' }
}

export interface WorkReaderVerdict {
  ok: boolean
  /** A short fixed word (lowercase letters and `_`); anything else is dropped, never recorded. */
  reason?: string
}

export type WorkReader = (
  work: Record<string, unknown>,
  ctx: { recordDir: string; signal: AbortSignal }
) => WorkReaderVerdict | Promise<WorkReaderVerdict>

const readers = new Map<string, WorkReader>()

/** Give the house a reader under `id` (the id a record names in `practice.json`). */
export function registerWorkReader(id: string, fn: WorkReader): void {
  readers.set(id, fn)
}

export function unregisterWorkReader(id: string): void {
  readers.delete(id)
}

export function isWorkReaderRegistered(id: string): boolean {
  return readers.has(id)
}

export type RatifyResult =
  | { ok: true; workId: string; commit: Promise<string | null> }
  | {
      ok: false
      reason: 'unknown_work' | 'already_ratified' | 'not_a_made_work' | 'refused_words' | 'busy' | 'changed_since_read' | 'index_unreadable'
    }

const WORK_ID_RE = /^[A-Za-z0-9._-]+$/

function workFilePath(recordDir: string, workId: string): string {
  return path.join(recordDir, 'works', 'new', `${workId}.json`)
}

/** Read a made work's file (`works/new/<id>.json`), or null. */
export function readMadeWork(recordDir: string, workId: string): Record<string, unknown> | null {
  if (!WORK_ID_RE.test(workId)) return null
  try {
    const w = JSON.parse(fs.readFileSync(workFilePath(recordDir, workId), 'utf8')) as Record<string, unknown>
    return w && typeof w === 'object' && !Array.isArray(w) ? w : null
  } catch {
    return null
  }
}

/**
 * The digest a yes is bound to: sha256 over the words a reader or keeper read (title, subtitle if
 * any, text) and what they decide (telling, kind, modality). Fields absent count as absent.
 */
export function workDigest(work: Record<string, unknown>): string {
  const field = (k: string) => (work[k] === undefined ? null : work[k])
  const fields = ['title', 'subtitle', 'text', 'telling', 'kind', 'modality'].map(field)
  return crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/**
 * Ratify a made work: set `ratified: true`, `ratifiedBy`, `ratifiedAt` on its file and on its row in
 * `works/works.jsonl` (nothing else in either changes, the text included), append a receipt, and
 * commit through the memory commit. Refuses a work that does not exist or is already ratified.
 *
 * The yes is bound to the words read: `expectedDigest` is `workDigest` of the copy the reader or
 * keeper was shown. Refused as `changed_since_read` unless the file matches it, exactly one index row
 * has the work's id, and that row matches it too. A missing or unreadable index refuses
 * (`index_unreadable`) before anything is written. A work whose file is ratified but whose row is not
 * (a ratification that stopped between the two writes) has its row completed, not refused.
 */
export function ratifyWork(
  recordDir: string,
  workId: string,
  ratifiedBy: string,
  receipt: Record<string, unknown>,
  expectedDigest: string
): RatifyResult {
  if (!readMadeWork(recordDir, workId)) return { ok: false, reason: 'unknown_work' }
  // `make_work` (perhaps in another process) appends to the index this rewrites: read, change and
  // replace it only under the index lock, so its new row is never lost.
  const lock = acquireWorksIndexLock(recordDir)
  if (!lock) return { ok: false, reason: 'busy' }
  try {
    const work = readMadeWork(recordDir, workId)
    if (!work) return { ok: false, reason: 'unknown_work' }
    if (work.ratified !== false && work.ratified !== true) return { ok: false, reason: 'not_a_made_work' }
    if (workDigest(work) !== expectedDigest) return { ok: false, reason: 'changed_since_read' }

    // Without the index nothing is written: a ratified file with no ratified row helps no one.
    const indexPath = path.join(recordDir, 'works', 'works.jsonl')
    let indexText: string
    try {
      indexText = fs.readFileSync(indexPath, 'utf8')
    } catch {
      return { ok: false, reason: 'index_unreadable' }
    }
    worksIndexTestHooks.insideLock?.('ratify')
    const lines = indexText.split('\n')
    let rowAt = -1
    let rowsWithId = 0
    lines.forEach((line, i) => {
      if (!line.trim()) return
      try {
        const row = JSON.parse(line) as Record<string, unknown>
        if (row && typeof row === 'object' && row.id === workId) {
          rowsWithId += 1
          rowAt = i
        }
      } catch {
        // not a row (a torn line is kept as it is)
      }
    })
    const row = rowsWithId === 1 ? (JSON.parse(lines[rowAt]) as Record<string, unknown>) : null
    if (!row || workDigest(row) !== expectedDigest) return { ok: false, reason: 'changed_since_read' }

    let fileText: string | null = null
    if (work.ratified === true) {
      if (row.ratified === true) return { ok: false, reason: 'already_ratified' }
      // An earlier ratification wrote the file and stopped before the index: complete the index with
      // the file's own stamp, so the two agree.
      const done = { ...row, ratified: true, ratifiedBy: work.ratifiedBy, ratifiedAt: work.ratifiedAt }
      if (worksRowTripsParaphraseCheck(done)) return { ok: false, reason: 'refused_words' }
      lines[rowAt] = JSON.stringify(done)
    } else {
      const ratifiedAt = utcNow()
      const stamp = (r: Record<string, unknown>) => ({ ...r, ratified: true, ratifiedBy, ratifiedAt })
      fileText = `${JSON.stringify(stamp(work), null, 2)}\n`
      const stampedRow = stamp(row)
      // Words the record's own check would refuse (in the file as written, or in the row's title as
      // read) are refused before anything is written.
      if (tripsParaphraseCheck(fileText) || worksRowTripsParaphraseCheck(stampedRow)) return { ok: false, reason: 'refused_words' }
      lines[rowAt] = JSON.stringify(stampedRow)
    }

    if (fileText !== null) noteRoomWrite(recordDir, RATIFICATION_ROOM, workFilePath(recordDir, workId))
    noteRoomWrite(recordDir, RATIFICATION_ROOM, indexPath)
    if (fileText !== null) fs.writeFileSync(workFilePath(recordDir, workId), fileText, 'utf8')
    worksIndexTestHooks.insideLock?.('ratify:file-written')
    // The temporary copy lives under `.cache/` (outside the record), then replaces the index whole.
    const cacheDir = path.join(recordDir, '.cache')
    fs.mkdirSync(cacheDir, { recursive: true })
    const tmp = path.join(cacheDir, `works.jsonl.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`)
    try {
      fs.writeFileSync(tmp, lines.join('\n'), 'utf8')
      fs.renameSync(tmp, indexPath)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  } finally {
    lock.release()
  }
  appendReceipt(recordDir, { ...receipt, workId }, RATIFICATION_ROOM)
  refreshIndex(recordDir)
  return { ok: true, workId, commit: commitRoomMemory(recordDir, RATIFICATION_ROOM, 'work ratified') }
}

/** Rebuild the recall index so a public room's recall sees the change (a running brain picks it up). */
function refreshIndex(recordDir: string): void {
  if (!fs.existsSync(path.join(recordDir, '.cache', 'brain.db'))) return // built on first use
  try {
    reindex(recordDir)
  } catch {
    // A rebuild already running, or a failed one, leaves the old index: the work stays out of public
    // recall until the next rebuild, which is the safe side.
  }
}

// ── The second reader, after a work is made ────────────────────────────────────────────────────

const inFlightReads = new Set<Promise<void>>()
const reportedMissing = new Set<string>()

/** Resolves when no reader run started by this process is still going (for tests and stops). */
export async function workReadersIdle(): Promise<void> {
  while (inFlightReads.size > 0) await Promise.all([...inFlightReads])
}

/**
 * Called by `make_work` after a work is written. Under the reader policy, runs the named reader in
 * the background (the turn does not wait for it). Under the keeper policy, does nothing.
 */
export function afterWorkMade(recordDir: string, workId: string): void {
  const policy = ratificationPolicy(recordDir)
  if (policy.by !== 'reader') return
  const reader = readers.get(policy.reader)
  if (!reader) {
    const key = `${path.resolve(recordDir)}\u0000${policy.reader}`
    if (!reportedMissing.has(key)) {
      reportedMissing.add(key)
      process.stderr.write(
        `[record] the record names work reader "${policy.reader}", which is not registered in this process; made works stay unratified until a keeper ratifies them\n`
      )
    }
    return
  }
  const run = (async () => {
    // Off the person's response path: start after the current turn's synchronous work.
    await new Promise((resolve) => setImmediate(resolve))
    const work = readMadeWork(recordDir, workId)
    if (!work || work.ratified !== false) return
    // The yes is bound to this copy: if the words change while the reader reads, it is not written.
    const digest = workDigest(work)
    let verdict: WorkReaderVerdict | null = null
    try {
      verdict = await reader({ ...work }, { recordDir, signal: new AbortController().signal })
    } catch {
      verdict = null
    }
    const reason = typeof verdict?.reason === 'string' && /^[a-z_]{1,32}$/.test(verdict.reason) ? verdict.reason : undefined
    const base = { event: 'work_reader_verdict', reader: policy.reader, ...(reason ? { reason } : {}) }
    let outcome = verdict ? 'not_ratified' : 'reader_failed'
    let refused: string | undefined
    if (verdict?.ok === true) {
      const res = ratifyWork(recordDir, workId, `reader:${policy.reader}`, { ...base, verdict: 'ratified' }, digest)
      if (res.ok) {
        await res.commit
        return
      }
      // The reader said yes but the house did not write it (index busy, or the words changed since the
      // reader read them): the work stays unratified.
      outcome = 'approved_not_written'
      refused = res.reason
    }
    appendReceipt(recordDir, { ...base, workId, verdict: outcome, ...(refused ? { refused } : {}) }, RATIFICATION_ROOM)
    await commitRoomMemory(recordDir, RATIFICATION_ROOM, 'work reader verdict')
  })().catch((err: unknown) => {
    const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0].slice(0, 200)
    process.stderr.write(`[record] work reader run failed: ${detail}\n`)
  })
  inFlightReads.add(run)
  void run.finally(() => inFlightReads.delete(run))
}
