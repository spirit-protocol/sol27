#!/usr/bin/env node
/**
 * The owner's hand on the tools from MCP servers (`npm run tools`, docs/tools.md).
 *
 *   npm run tools -- --house=<home>                                          what each server offers, and what is allowed
 *   npm run tools -- allow <server> <tool> [--as=read|write|ask] --house=<home>    without --as it only shows the whole of it
 *   npm run tools -- disallow <server> <tool> --house=<home>
 *   npm run tools -- asks --house=<home>                                     the calls that wait for your yes
 *   npm run tools -- yes|no <id> --house=<home>
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { isMainModule } from '../src/kernel/config.ts'
import { appendHouseLog, HouseError, MCP_FILE, shellWord, startSettings, writeFileAtomic, type HouseView } from '../src/kernel/house.ts'
import { changeAsks, connect, describe, entryProblem, KINDS, readAsks, readServers, reason, roomsOf, visible, type Kind, type Link, type ServerEntry } from '../src/kernel/mcp.ts'

const USAGE = 'Usage: npm run tools -- [allow|disallow <server> <tool>] [--as=read|write|ask] [asks] [yes|no <id>] --house=<home>'
const ON_ITS_WORD = 'What stands in quotes is what the server says of itself. Nobody has checked it.'

/** Talk with one server, and end it again. What it wrote to its error output is shown when it fails. */
async function withServer<T>(house: HouseView, name: string, entry: ServerEntry, use: (link: Link) => T): Promise<T> {
  let errors = ''
  const wrong = entryProblem(name, entry, house.paths.record)
  if (wrong) throw new HouseError(`${name} cannot be used: ${wrong}.`)
  try {
    const link = await connect(house.dir, name, entry, undefined, (text) => (errors = text))
    try {
      return use(link)
    } finally {
      await link.close()
    }
  } catch (err) {
    throw new HouseError(`${name} cannot be used: ${reason(err)}.${errors ? ` The last it wrote: ${visible(errors)}` : ''}`)
  }
}

async function list(house: HouseView, servers: Record<string, ServerEntry>): Promise<void> {
  for (const [name, entry] of Object.entries(servers)) {
    try {
      await withServer(house, name, entry, ({ tools }) => {
        console.log(`${name}, for the rooms ${roomsOf(entry, house.paths.record).join(', ')}:`)
        for (const tool of tools) {
          const { seen, words, problem } = describe(name, tool)
          const allowed = Object.hasOwn(entry.tools ?? {}, tool.name) ? entry.tools?.[tool.name] : undefined
          const state = !allowed ? 'off' : allowed.seen !== seen ? 'OFF, because the server has changed it since you allowed it' : problem ? `off: ${problem}` : `allowed, as ${allowed.as}`
          console.log(`  ${visible(tool.name).slice(1, -1)}: ${state}. "${words.slice(0, 200)}${words.length > 200 ? '...' : ''}"`)
        }
        for (const gone of Object.keys(entry.tools ?? {}).filter((t) => !tools.some((x) => x.name === t))) console.log(`  ${gone}: allowed, but the server has no such tool.`)
      })
    } catch (err) {
      console.log((err as Error).message)
    }
  }
  console.log(`\n${ON_ITS_WORD}\nTo read one whole and allow it: npm run tools -- allow <server> <tool> --house=${shellWord(house.dir)}`)
}

/** Change what mcp.json says of one tool, and nothing else in it. */
function write(house: HouseView, server: string, tool: string, value: { as: Kind; seen: string } | null): void {
  const file = path.join(house.dir, MCP_FILE)
  const all = JSON.parse(fs.readFileSync(file, 'utf8')) as { servers: Record<string, ServerEntry> }
  const { [tool]: _, ...others } = all.servers[server].tools ?? {}
  all.servers[server].tools = value ? { ...others, [tool]: value } : others
  writeFileAtomic(file, `${JSON.stringify(all, null, 2)}\n`, 0o600)
  appendHouseLog(house.dir, { event: value ? 'tool_allowed' : 'tool_disallowed', server, tool, ...(value ? { as: value.as } : {}) })
}

async function allow(house: HouseView, entry: ServerEntry, server: string, name: string, as: string | undefined): Promise<void> {
  if (as !== undefined && !KINDS.includes(as as Kind)) throw new HouseError('--as is read, write or ask.')
  const { seen, words, schema, problem } = await withServer(house, server, entry, ({ tools }) => {
    const tool = tools.find((t) => t.name === name)
    if (!tool) throw new HouseError(`it has no tool "${name}"`)
    return describe(server, tool)
  })
  console.log(`This is all that the agent is told of ${name}.\n\n"${words}"\n\nIts input, in the server's words too:\n${visible(schema)}\n\n${ON_ITS_WORD}\n`)
  if (problem) throw new HouseError(`It cannot be given to the agent: ${problem}.`)
  if (!as) {
    console.log(`Nothing was changed. To allow it, give the same command with one of these:
  --as=read    it only looks something up; what the agent writes in the call still goes to the server, also after outside words
  --as=write   it changes or sends something: refused when the agent has read outside words in that turn
  --as=ask     each call waits for your yes`)
    return
  }
  write(house, server, name, { as: as as Kind, seen })
  console.log(`Allowed, as ${as}, for the rooms ${roomsOf(entry, house.paths.record).join(', ')}. A running agent has it within a minute; if this is its first server, restart its brain.`)
}

function showAsks(house: HouseView): void {
  const asks = readAsks(house.dir)
  for (const a of asks) {
    console.log(`${a.id}: ${a.server} ${a.tool}, asked in the room ${a.room} at ${a.at}. ${a.answer ? `You said ${a.answer}.` : 'It waits.'} The whole input:\n${visible(a.input)}\n`)
  }
  console.log(asks.some((a) => !a.answer) ? `To answer: npm run tools -- yes <id> (or no <id>) --house=${shellWord(house.dir)}` : 'Nothing waits for your yes.')
}

function answer(house: HouseView, id: string, said: 'yes' | 'no'): void {
  const ask = changeAsks(house.dir, (asks) => {
    const found = asks.find((a) => a.id === id)
    return found && Object.assign(found, { answer: said, answeredAt: new Date().toISOString() })
  })
  if (!ask) throw new HouseError(`No call "${id}" waits. See: npm run tools -- asks --house=${shellWord(house.dir)}`)
  appendHouseLog(house.dir, { event: 'tool_answered', server: ask.server, tool: ask.tool, id, answer: said })
  console.log(
    said === 'yes'
      ? `Yes to ${ask.server} ${ask.tool}, for one call with exactly that input, until this time tomorrow. Tell the agent in the room ${ask.room}: it has to make the call again.`
      : `No to ${ask.server} ${ask.tool} with that input.`
  )
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { house: { type: 'string' }, as: { type: 'string' } } })
  const settings = await startSettings(argv, { dotenv: false, requireRecord: false })
  const [what = 'list', one, two, more] = positionals
  const words = { list: 0, asks: 0, yes: 1, no: 1, allow: 2, disallow: 2 }[what]
  if (settings.mode !== 'house' || words === undefined || positionals.length > 1 + words || (words && !one) || (words === 2 && !two) || more) throw new HouseError(USAGE)
  const { house } = settings
  if (what === 'asks') return showAsks(house)
  if (what === 'yes' || what === 'no') return answer(house, one, what)
  if (!fs.existsSync(path.join(house.dir, MCP_FILE))) throw new HouseError(`There is no ${MCP_FILE} in ${house.dir} yet. docs/tools.md shows how to write one.`)
  const servers = readServers(house.dir)
  if (what === 'list') return list(house, servers)
  if (!Object.hasOwn(servers, one)) throw new HouseError(`${MCP_FILE} names no server "${one}".`)
  if (what === 'allow') return allow(house, servers[one], one, two, values.as)
  if (!Object.hasOwn(servers[one].tools ?? {}, two)) throw new HouseError(`${two} was not allowed. Nothing was changed.`)
  write(house, one, two, null)
  console.log(`${two} is off, from the next call on.`)
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = err instanceof HouseError ? 2 : 1
  })
}
