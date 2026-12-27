#!/usr/bin/env node
/**
 * Stop a house, or start it again:
 *
 *   npm run stop   -- --house=<home> --by="<name>" [--why="..."]
 *   npm run resume -- --house=<home> --by="<name>"
 *
 * Writes `stop.json` into the record and commits it. The brain does not need a restart: it reads the
 * file before every model call, tool and reply. Reads no secret, so it works when they are broken.
 */
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { isMainModule } from '../src/kernel/config.ts'
import { drainGitQueues } from '../src/kernel/git-queue.ts'
import { houseDirFromArgs, readHouse, writeFileAtomic } from '../src/kernel/house.ts'
import { tripsParaphraseCheck } from '../src/kernel/spirit-record.ts'
import { readStop, STOP_FILE, type StopFile } from '../src/kernel/stop.ts'
import { commitRoomMemory, noteRoomWrite } from '../src/kernel/tools.ts'

const USAGE =
  'Usage: npm run stop -- --house=<home> --by="<name>" [--why="<reason>"]\n' +
  '       npm run resume -- --house=<home> --by="<name>"\n' +
  '(--record=<dir> instead of --house for a record outside a house)'

type Out = { out: (s: string) => void; err: (s: string) => void }

const defaultIo: Out = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
}

export async function runStopCli(argv: string[], io: Out = defaultIo): Promise<number> {
  const opt = (name: string): string | undefined => {
    const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`))
    if (i < 0) return undefined
    const next = argv[i + 1] ?? ''
    return (argv[i] === `--${name}` ? (next.startsWith('--') ? '' : next) : argv[i].slice(name.length + 3)).trim() || undefined
  }
  const cmd = argv[0]
  const by = opt('by')
  if ((cmd !== 'stop' && cmd !== 'resume') || !by) {
    io.err(USAGE)
    return 2
  }
  // Named, never guessed: a default folder here could stop the wrong agent.
  let recordDir: string | undefined
  try {
    const house = houseDirFromArgs(argv)
    if (house && opt('record')) throw new Error('Give either a house or a --record, not both (SOL27_HOUSE counts as a house). Nothing was changed.')
    recordDir = house ? readHouse(house).paths.record : (opt('record') ?? process.env.SOL27_RECORD_DIR)
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err))
    return 2
  }
  if (!recordDir) {
    io.err(USAGE)
    return 2
  }
  recordDir = typedPath(recordDir)
  if (!fs.existsSync(path.join(recordDir, 'agent.json'))) {
    io.err(`No agent record at ${recordDir}. Nothing was changed.`)
    return 2
  }

  const stopping = cmd === 'stop'
  let now: StopFile | null = null
  try {
    now = readStop(recordDir)
    if ((now?.stopped ?? false) === stopping) {
      io.out(stopping ? `Already stopped${now?.by ? ` by ${now.by}` : ''} at ${now?.at}. Nothing was changed.` : 'It is not stopped. Nothing was changed.')
      return 0
    }
  } catch {
    // Unreadable, so it counts as stopped: a stop or a resume writes it whole again.
  }

  // The record's own check refuses some phrases. A stop must never fail on its wording, so such words
  // are left out instead.
  const keep = (name: string, words: string | undefined): string | undefined => {
    if (!words || !tripsParaphraseCheck(words)) return words
    io.err(`The words given with --${name} are left out: the record does not accept third-person phrases such as "the author".`)
    return undefined
  }
  const why = stopping ? keep('why', opt('why')) : undefined
  const next: StopFile = { stopped: stopping, at: new Date().toISOString(), by: keep('by', by) ?? null, ...(why ? { why } : {}) }
  const file = path.join(recordDir, STOP_FILE)
  noteRoomWrite(recordDir, 'house', file)
  try {
    writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, 0o644)
  } catch (err) {
    io.err(
      `${STOP_FILE} could not be written (${(err as NodeJS.ErrnoException).code ?? 'error'}), so nothing changed. ` +
        (stopping ? 'To stop it now, end the brain process itself.' : 'Check the disk and the folder, then try again.')
    )
    return 1
  }
  io.out(
    stopping
      ? 'Stopped. No model is called, no tool acts and nothing is sent until npm run resume. Private messages are still saved.'
      : 'Started again. Messages saved while it was stopped are in the record; nobody answers them unless they are sent again.'
  )

  if (!fs.existsSync(path.join(recordDir, '.git'))) {
    io.out('The record is not a Git repository: the file is written but not committed.')
    return 0
  }
  const sha = await commitRoomMemory(recordDir, 'house', stopping ? 'stopped' : 'resumed')
  await drainGitQueues(recordDir)
  if (sha) {
    io.out(`Committed to the record's history: ${sha}`)
    return 0
  }
  io.err('It is in force, but the commit did not land (see the line above, if any). The next start of the brain commits it.')
  return 1
}

if (isMainModule(import.meta)) {
  runStopCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
