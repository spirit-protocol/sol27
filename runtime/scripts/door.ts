#!/usr/bin/env node
/**
 * The public door (`npm run door`).
 *
 *   npm run door -- status --house=<home>
 *   npm run door -- open   --house=<home> --by="<name>" --why="<reason>"
 *   npm run door -- close  --house=<home> [--by="<name>"] [--why="<reason>"]
 */
import { parseArgs } from 'node:util'
import { closeDoor, doorStatus, openDoor } from '../src/kernel/door.ts'
import { HOUSE_ENV, readHouse, recordProblem, shellWord } from '../src/kernel/house.ts'

const USAGE = 'Usage: npm run door -- <open|close|status> --house=<home> --by="<name>" --why="<reason>"'

export async function runDoorCli(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { house: { type: 'string' }, by: { type: 'string' }, why: { type: 'string' } },
  })
  const dir = values.house ?? process.env[HOUSE_ENV]
  const [what] = positionals
  if (!dir || positionals.length !== 1 || !['open', 'close', 'status'].includes(what)) throw new Error(USAGE)
  const { record: recordDir, sealed: sealedDir } = readHouse(dir).paths
  const problem = recordProblem(recordDir)
  if (problem) throw new Error(`There is ${problem}.`)

  if (what === 'open') {
    await openDoor({ recordDir, sealedDir, by: values.by ?? '', why: values.why ?? '' })
    console.log('The public door is open. The ruling is in the record, committed and sealed.')
    console.log(`To make its public place: npm run show -- --house=${shellWord(dir)}`)
    if (!doorStatus(recordDir).letterWritten) console.log('Its origin letter (self/chapter-1-origin-letter.md) is still unwritten.')
  } else if (what === 'close') {
    const missing = await closeDoor({ recordDir, sealedDir, by: values.by, why: values.why })
    console.log('The public door is closed, from the next request on.')
    if (missing) {
      console.error(`One thing is left: ${missing}.`)
      process.exitCode = 1
    }
  } else {
    const s = doorStatus(recordDir)
    console.log(`The public door is ${s.open ? 'open' : 'closed'}${s.retired ? ', for good: this agent has retired' : ''}.`)
    if (s.ruling) console.log(`Standing ruling: ${s.ruling}`)
    if (!s.letterWritten) console.log('The origin letter is still unwritten.')
  }
}

if (import.meta.main) {
  runDoorCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
