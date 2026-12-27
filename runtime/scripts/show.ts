#!/usr/bin/env node
/**
 * Make an agent's public place, and look at it (`npm run show`):
 *
 *   npm run show -- --house=<home> [--out=<folder>] [--world=<address>] [--talk=<address>] [--no-open]
 *
 * One folder of plain files, `places/<agent>`, for any web host. It holds what is public in the record and
 * nothing else. Run again, it is made anew. See docs/show.md.
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { exportStaticBundle } from '../../tools/export-static-bundle.mjs'
import { openForPerson } from '../../tools/open-folder.mjs'
import { typedPath } from '../../record/typed-path.mjs'
import { isMainModule } from '../src/kernel/config.ts'
import { isShelteredGestation } from '../src/kernel/gestation.ts'
import { houseDirFromArgs, HouseError, readHouse, recordProblem, setHouseFact, shellWord } from '../src/kernel/house.ts'
import { loadAgentManifest } from '../src/kernel/protocol.ts'
import { readJsonlStrict } from '../src/kernel/spirit-record.ts'

const USAGE = 'Usage: npm run show -- --house=<home> [--out=<folder>] [--world=<address of the World it is in>] [--talk=<address of its page to talk in>] [--no-open]'
export const PLACES = 'places'

/** The folder is emptied and made anew, so it must be ours: absent, empty, or this agent's place. */
function checkOut(out: string, home: string, agentId: string): void {
  if (`${out}${path.sep}`.startsWith(`${home}${path.sep}`)) throw new HouseError('Its place is public and its home is private: choose a folder outside its home.')
  if (!fs.existsSync(out)) return
  const manifest = path.join(out, 'DEPLOY-MANIFEST.json')
  if (fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).agent?.id !== agentId : fs.readdirSync(out).length > 0) {
    throw new HouseError(`${out} holds something else. Nothing was changed: choose another folder with --out.`)
  }
}

export async function runShow(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { house: { type: 'string' }, out: { type: 'string' }, world: { type: 'string' }, talk: { type: 'string' }, 'no-open': { type: 'boolean' } },
  })
  const dir = houseDirFromArgs(argv)
  if (!dir) throw new HouseError(USAGE)
  const house = readHouse(dir)
  const recordDir = house.paths.record
  const problem = recordProblem(recordDir)
  if (problem) throw new HouseError(`There is ${problem}.`)
  const agent = loadAgentManifest(recordDir)
  const at = `--house=${shellWord(house.dir)}`
  if (isShelteredGestation(agent)) {
    console.error(`Nothing of ${agent.displayName} is public yet. Open its public door, then run this again: npm run door -- open --by="Your Name" --why="..." ${at}`)
    return 1
  }

  const out = typedPath(values.out ?? path.join(PLACES, agent.agentId))
  const home = fs.realpathSync(house.dir)
  const parent = path.dirname(out)
  checkOut(out, house.dir, agent.agentId)
  fs.mkdirSync(parent, { recursive: true })
  checkOut(path.join(fs.realpathSync(parent), path.basename(out)), home, agent.agentId)
  for (const link of ['world', 'talk'] as const) if (values[link] !== undefined) setHouseFact(house.dir, link, values[link] || null, 'npm run show')
  const { world, talk } = readHouse(house.dir).facts

  // Made beside it and then put in its place, so a failure leaves the old one standing.
  const made = path.join(parent, `.${path.basename(out)}.new`)
  const { manifest } = await exportStaticBundle({ recordDir, outDir: made, clean: true, world: String(world ?? ''), talk: String(talk ?? '') }).catch((err: unknown) => {
    fs.rmSync(made, { recursive: true, force: true })
    throw err
  })
  fs.rmSync(out, { recursive: true, force: true })
  fs.renameSync(made, out)

  const shown = path.relative(process.cwd(), out).startsWith('..') ? out : path.relative(process.cwd(), out)
  const { works, texts } = JSON.parse(fs.readFileSync(path.join(out, 'record', `${agent.agentId}.json`), 'utf8'))
  console.log(`${agent.displayName}'s place is ready: ${shown} (${manifest.counts.totalFiles} files, ${Math.ceil(manifest.size.totalMB)} MB)`)
  if (![...works, ...texts].some((w: { kind?: string }) => w.kind !== 'self-canon')) {
    const made = readJsonlStrict<{ ratified?: boolean; telling?: string; written_by?: string }>(path.join(recordDir, 'works', 'works.jsonl')).filter((w) => w.written_by !== 'system')
    const waiting = made.filter((w) => w.ratified === false && w.telling === 'public').length
    console.log(waiting
      ? `None of its work is in it yet: ${waiting} wait${waiting === 1 ? 's' : ''} for you to read and say yes: npm run work -- list --unratified ${at}`
      : made.length
        ? 'None of its work is in it: all it has made so far is kept for a room, or for one person.'
        : 'None of its work is in it yet, because it has made none.')
  }
  console.log(`To show it to everyone, put that folder on any web host, for example: npx netlify deploy --prod --dir=${shellWord(shown)}`)
  console.log(`To stand in a World with others: npm run world -- ${shellWord(shown)}`)
  // In `places/` it is shown among the others, so that a World made there finds it and it finds the World.
  if (!values['no-open']) await (values.out ? openForPerson(out) : openForPerson(parent, `${agent.agentId}/`))
  return 0
}

if (isMainModule(import.meta)) {
  runShow(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    },
  )
}
