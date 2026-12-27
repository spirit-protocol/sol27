#!/usr/bin/env node
/**
 * Made works CLI (`npm run work -- <ratify|show|list> --house=<home>`, or `--record=<dir>`).
 *
 *   ratify <workId> --by="<keeper>" [--digest=<hex>]
 *                                     show the words, then ratify exactly those words so the work may
 *                                     reach public surfaces (per its telling); with --digest (as printed
 *                                     by show or list), only if the words are still the ones shown then
 *   show <workId>                     print the words that would be ratified, and their digest
 *   list [--unratified]               list the record's works; an unratified one with its words
 *
 * A made work (`make_work`) is written with `ratified: false` and stays out of every public surface
 * until it is ratified. A work curated or imported by hand (no `ratified` field) is not affected.
 */
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { RECORD_DIR } from '../src/kernel/config.ts'
import { pictureFile } from '../src/kernel/shown.ts'
import { startSettings, withoutHouseArgs } from '../src/kernel/house.ts'
import { drainGitQueues } from '../src/kernel/git-queue.ts'
import { closeSharedDb } from '../src/kernel/index.ts'
import {
  isWorkReaderRegistered,
  ratificationPolicy,
  ratifyWork,
  readMadeWork,
  whoShowed,
  workDigest,
} from '../src/kernel/work-ratification.ts'

function getOpt(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
    if (arg === flag && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1]
  }
  return undefined
}

const USAGE =
  'Usage: npm run work -- <ratify|show|list> --house=<home>   (or --record=<dir>)\n' +
  '  ratify <workId> --by="<keeper>" [--digest=<hex>]\n' +
  '  show   <workId>\n' +
  '  list   [--unratified]'

/** Show control characters (other than newline and tab) instead of letting them act on the terminal. */
function visible(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** The words a ratification covers, as the keeper reads them (title and subtitle quoted, so a line break shows). */
function wordsLines(work: Record<string, unknown>, recordDir: string): string[] {
  const str = (v: unknown) => (v === undefined || v === null ? '' : String(v))
  const lines = [`  title:    ${JSON.stringify(str(work.title))}`]
  if (work.subtitle !== undefined && work.subtitle !== null) lines.push(`  subtitle: ${JSON.stringify(str(work.subtitle))}`)
  lines.push(`  kind:     ${str(work.kind)} (${str(work.modality)})`)
  lines.push(`  telling:  ${str(work.meant_for ?? work.telling) || 'private_self'}`)
  if (work.meant_for !== undefined) {
    const who = whoShowed(recordDir, work)
    lines.push(`  careful:  its picture, or one it was made from, was shown to it ${who ? `by ${visible(who.displayName)}, and only their yes counts` : `in the room "${visible(str(work.shown_in))}"; ask whoever showed it`}. Until then nobody outside that room gets this work.`)
  }
  for (const { sha256 = '' } of Array.isArray(work.assets) ? work.assets : []) {
    const file = pictureFile(recordDir, String(sha256))
    lines.push(`  picture:  ${file ? `${visible(file)}   (look at it first)` : 'not here'}`)
  }
  lines.push('  text:')
  for (const line of visible(str(work.text)).split('\n')) lines.push(`    | ${line}`)
  lines.push(`  digest:   ${workDigest(work)}`)
  return lines
}

type Out = { out: (s: string) => void; err: (s: string) => void }

const defaultIo: Out = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
}

function readWorkRows(recordDir: string): Array<Record<string, unknown>> {
  let text = ''
  try {
    text = fs.readFileSync(path.join(recordDir, 'works', 'works.jsonl'), 'utf8')
  } catch {
    return []
  }
  const rows: Array<Record<string, unknown>> = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as Record<string, unknown>
      if (row && typeof row === 'object') rows.push(row)
    } catch {
      // a torn line is not a work
    }
  }
  return rows
}

export async function runWorkCli(argv: string[], io: Out = defaultIo): Promise<number> {
  const cmd = argv[0]
  const rest = argv.slice(1)
  const recordDir = typedPath(getOpt(rest, '--record') ?? process.env.SOL27_RECORD_DIR ?? RECORD_DIR)
  if (!cmd || !['ratify', 'show', 'list'].includes(cmd)) {
    io.err(USAGE)
    return 2
  }
  if (!fs.existsSync(path.join(recordDir, 'agent.json'))) {
    io.err(`No agent record at ${recordDir}`)
    return 2
  }
  const policy = ratificationPolicy(recordDir)
  const readerLine =
    policy.by === 'reader'
      ? `Ratification: by the reader "${policy.reader}"${isWorkReaderRegistered(policy.reader) ? '' : ' (not registered in this process: made works stay unratified until a keeper ratifies them)'}, or by a keeper.`
      : 'Ratification: by a keeper (npm run work -- ratify <workId> --by="<name>").'

  if (cmd === 'list') {
    const unratifiedOnly = rest.includes('--unratified')
    const rows = readWorkRows(recordDir).filter((r) => !unratifiedOnly || r.ratified === false)
    io.out(readerLine)
    if (rows.length === 0) io.out(unratifiedOnly ? 'No unratified works.' : 'No works.')
    for (const r of rows) {
      const status =
        r.ratified === false
          ? 'unratified'
          : r.ratified === true
            ? `ratified by ${String(r.ratifiedBy ?? 'unknown')}`
            : 'curated'
      io.out(`${String(r.id)}  ${String(r.telling ?? 'private_self')}  ${status}`)
      if (r.ratified === false) for (const line of wordsLines(r, recordDir)) io.out(line)
    }
    return 0
  }

  if (cmd === 'show') {
    const workId = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined
    const work = workId ? readMadeWork(recordDir, workId) : null
    if (!workId || !work) {
      io.err(workId ? `No made work "${workId}" in this record.` : 'show requires a work id')
      return 2
    }
    const status = work.ratified === false ? 'unratified' : work.ratified === true ? 'ratified' : 'curated'
    io.out(`${workId}  ${status}`)
    for (const line of wordsLines(work, recordDir)) io.out(line)
    return 0
  }

  // ratify
  const workId = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined
  const by = getOpt(rest, '--by')?.trim()
  if (!workId || !by) {
    io.err('ratify requires a work id and --by="<keeper>"')
    return 2
  }
  const shown = readMadeWork(recordDir, workId)
  if (!shown) {
    io.err(`Refused: no made work "${workId}" in this record.`)
    return 2
  }
  // The keeper ratifies the words printed here, and only those.
  io.out(`Ratifying ${workId}:`)
  for (const line of wordsLines(shown, recordDir)) io.out(line)
  const digest = workDigest(shown)
  const expected = getOpt(rest, '--digest')?.trim().toLowerCase()
  if (expected !== undefined && (expected.length < 8 || !digest.startsWith(expected))) {
    io.err(`Refused: the work's words are not the ones with digest ${expected} (they changed since they were shown, or the digest is shorter than 8 characters); nothing was written.`)
    return 1
  }
  // The work and its row say "keeper"; the keeper's name is kept in the receipt only.
  const res = ratifyWork(recordDir, workId, 'keeper', { event: 'work_ratified', by: 'keeper', keeper: by }, digest)
  if (!res.ok) {
    const why: Record<string, string> = {
      unknown_work: `no made work "${workId}" in this record`,
      already_ratified: `"${workId}" is already ratified`,
      not_a_made_work: `"${workId}" was not made by the agent (it has no ratified field); it is public per its telling already`,
      refused_words: 'the record does not accept third-person phrases such as "the author"; use another name',
      busy: 'the works index is busy (another process is writing it); nothing was written, try again',
      index_unreadable: 'works/works.jsonl is missing or cannot be read; nothing was written',
      not_who_showed_it: `its picture, or one it was made from, was shown to it by ${whoShowed(recordDir, shown)?.displayName}. Only their yes lets it out of their room, and nothing was written`,
      changed_since_read: `the words of "${workId}" changed while they were shown, or its row in works/works.jsonl is missing, doubled or differs from its file; nothing was written`,
    }
    io.err(`Refused: ${why[res.reason]}.`)
    return res.reason === 'unknown_work' ? 2 : 1
  }
  const sha = await res.commit
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  io.out(`Ratified ${workId} (by ${by}).`)
  if ((shown.meant_for ?? shown.telling) !== 'public') io.out('It is still not shown outside: the agent kept it for its own room or for one person. Ask it for a piece that anyone may see.')
  if (!fs.existsSync(path.join(recordDir, '.git'))) {
    io.out('The record is not a Git repository: the change is written but not committed.')
    return 0
  }
  if (!sha) {
    io.err('The ratification is written to the record but not yet committed to its history (see the line above, if any); the next start of the brain commits it.')
    return 1
  }
  io.out(`Committed to the record's history: ${sha}`)
  return 0
}

if (import.meta.main) {
  Promise.resolve()
    .then(async () => {
      await startSettings(process.argv.slice(2), { dotenv: false })
      return runWorkCli(withoutHouseArgs(process.argv.slice(2)))
    })
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
