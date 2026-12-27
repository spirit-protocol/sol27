#!/usr/bin/env node
/**
 * Open a private room in a browser (`npm run talk`), while the agent's brain is running:
 *
 *   npm run talk -- --house=<home> [--room=<id>] [--at=<its https address>] [--no-open]
 *
 * It makes a link that lets a browser into that one room. Without `--at` the link is for this machine,
 * and the browser opens by itself. See `runtime/src/doors/talk.ts`.
 */
import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { isMainModule } from '../src/kernel/config.ts'
import { HouseError, startSettings } from '../src/kernel/house.ts'
import { loadAgentManifest, resolveRoomSpecForAgent, scopeForAgentRoom } from '../src/kernel/protocol.ts'
import { resolveCliRoom } from '../src/doors/cli.ts'
import { PAGE_PATH, roomKey } from '../src/doors/talk.ts'

export async function runTalk(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { house: { type: 'string' }, room: { type: 'string' }, at: { type: 'string' }, 'no-open': { type: 'boolean' } },
  })
  const settings = await startSettings(values.house ? [`--house=${values.house}`] : [])
  if (settings.mode !== 'house') throw new HouseError('Which agent? Say where its home is: npm run talk -- --house=<home>')
  const recordDir = settings.house.paths.record
  const agent = loadAgentManifest(recordDir)
  const room = resolveCliRoom(argv, recordDir)
  if (scopeForAgentRoom(room, agent).visibility !== 'private') throw new HouseError(`${room} is not a private room. Strangers need no link: they come in at ${PAGE_PATH} while its door is open.`)
  const key = roomKey('link', room)
  if (!key) throw new HouseError('A link is signed with SOL27_ADMIN_TOKEN in secrets.env, which must have at least 32 characters. Make one with: openssl rand -hex 32')

  const here = `http://127.0.0.1:${process.env.SOL27_BRAIN_PORT || 2727}`
  const at = values.at ? new URL(values.at).origin : here
  if (at !== here && !at.startsWith('https:')) throw new HouseError('An address on the net must begin with https: what is said in a private room would travel open.')
  const { ok } = await fetch(`${at}/healthz`, { signal: AbortSignal.timeout(10_000) }).catch(() => ({ ok: false }))
  if (!ok && at === here) throw new HouseError(`${agent.displayName}'s brain is not running. Start it in another terminal: npm run brain`)

  const link = `${at}${PAGE_PATH}#${key}`
  const { personName, label } = resolveRoomSpecForAgent(room, agent)
  console.log(`${agent.displayName}'s private room${personName ? ` with ${personName}` : `: ${label}`}. It opens once, within ten minutes:\n\n${link}\n`)
  console.log('The browser that opens it can read and write in this room for thirty days. Give it to nobody else.')
  if (at !== here || values['no-open'] || !process.stdout.isTTY) return
  const [command, ...args] = { darwin: ['open'], win32: ['cmd', '/c', 'start', ''] }[process.platform as string] ?? ['xdg-open']
  spawn(command, [...args, link], { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}

if (isMainModule(import.meta)) {
  runTalk(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
