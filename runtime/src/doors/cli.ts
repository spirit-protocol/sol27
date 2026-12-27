#!/usr/bin/env node
/**
 * Interactive CLI Door (`runtime/src/doors/cli.ts`, `npm run chat`).
 *
 * Usage:
 *   npm run chat -- --house=<home> [--room=<id>] [--model=<id>] [--trial]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { isMainModule, mayBeShown, RECORD_DIR } from '../kernel/config.ts'
import { HouseError, shellWord, startMcp, startSettings } from '../kernel/house.ts'
import type { ChatTurnInput } from '../kernel/mind.ts'
import { loadAgentManifest, resolveRoomSpecForAgent, scopeForAgentRoom } from '../kernel/protocol.ts'
import type { ShownInput } from '../kernel/shown.ts'
import { HouseStopped } from '../kernel/stop.ts'
import { runTurn } from '../kernel/turn.ts'
import { defaultStudioRoomForAgent } from './http-helpers.ts'

function parseArg(argv: string[], flag: string, fallback = ''): string {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === flag && argv[i + 1] !== undefined) return argv[i + 1]
    if (a.startsWith(prefix)) return a.slice(prefix.length)
  }
  return fallback
}

export function resolveCliRoom(argv: string[], recordDir = RECORD_DIR): string {
  const agent = loadAgentManifest(recordDir)
  const explicit = parseArg(argv, '--room', '').trim()
  const room = explicit || defaultStudioRoomForAgent(agent) || 'studio'
  return resolveRoomSpecForAgent(room, agent).id
}

async function main() {
  const argv = process.argv.slice(2)
  // In a house (`--house=<dir>` or `SOL27_HOUSE`): settings come from the house; no `.env.local`.
  const settings = await startSettings(argv)
  const recordDir = path.resolve(parseArg(argv, '--record', process.env.SOL27_RECORD_DIR || RECORD_DIR))
  const room = resolveCliRoom(argv, recordDir)
  const modelId = parseArg(argv, '--model', '').trim() || undefined
  const trial = argv.includes('--trial')
  const agent = loadAgentManifest(recordDir)

  const mcp = trial ? null : await startMcp(settings)
  if (mcp) console.log('Starting its tools...')
  await mcp?.ready

  const toMend =
    settings.mode === 'house'
      ? ` Put it in ${settings.house.dir}/secrets.env and start this again, or choose a model of another maker with: npm run models -- --house=${shellWord(settings.house.dir)}`
      : ''

  const { personName, label } = resolveRoomSpecForAgent(room, agent)
  console.log(`You are with ${agent.displayName}, ${personName ? `in its private room with ${personName}` : `in: ${label}`}${trial ? '. This is a trial: nothing is kept' : ''}.`)
  console.log(`Type a message and press Enter. ${mayBeShown() ? 'To show it a photo or a paper: /show <file> and your words. ' : ''}Type /exit to leave.\n`)

  // A private room remembers its own talk; a public room or a trial writes nothing, so it is kept here.
  const remembers = !trial && scopeForAgentRoom(room, agent).visibility === 'private'
  const history: ChatTurnInput[] = []

  // Lines that come while an answer is on its way (pasted, or from a pipe) wait their turn; none is dropped.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  let ended = false
  rl.on('close', () => (ended = true))
  const lines = rl[Symbol.asyncIterator]()
  for (;;) {
    if (!ended) rl.prompt()
    const next = await lines.next()
    let text = next.done ? '/exit' : next.value.trim()
    if (text === '/exit' || text === '/quit') break
    if (!text) continue
    let pictures: ShownInput[] | undefined
    if (/^\/show(\s|$)/.test(text)) {
      // The file as a terminal writes it when it is dropped there: in quotes, or with a backslash before each space.
      const [, file = '', words = ''] = text.slice(5).trim().match(/^("[^"]*"|'[^']*'|(?:\\.|\S)+)\s*([^]*)$/) ?? []
      const at = /^["']/.test(file) ? file.slice(1, -1) : file.replace(/\\(.)/g, '$1').replace(/^~(?=\/)/, os.homedir())
      try {
        pictures = [{ name: path.basename(at), data: fs.readFileSync(at).toString('base64') }]
      } catch {
        console.log('\nThat file could not be read. Write: /show <file> and your words.\n')
        continue
      }
      text = words || 'Look at this.'
    }
    history.push({ role: 'user', text })
    // The words as they come. What was said on the way to a tool stays on the screen, on lines of its own.
    let shown = ''
    const onText = (words: string | null) => {
      process.stdout.write(words === null ? (shown ? '\n' : '') : `${shown ? '' : '\n'}${words}`)
      shown = words === null ? '' : shown + words
    }
    try {
      const res = await runTurn({
        room,
        history: remembers ? undefined : history.slice(-16),
        userMessage: text,
        pictures,
        modelId,
        trial,
        recordDir,
        onText,
      })
      history.push({ role: 'assistant', text: res.reply })
      // In a public room its last words come only now; a model that knows no pieces says all of it now.
      const said = shown.trimStart()
      console.log(said && res.reply.startsWith(said.trimEnd()) ? `${res.reply.slice(said.length)}\n` : `\n${res.reply}\n`)
    } catch (err) {
      if (err instanceof HouseStopped) console.log(`\n${err.message}\n`)
      else console.error(`\n[error] ${err instanceof Error ? err.message : String(err)}${err instanceof Error && err.message.endsWith(' is not set.') ? toMend : ''}\n`)
    }
  }
  rl.close()
  await mcp?.close()
}

if (isMainModule(import.meta)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(err instanceof HouseError ? 2 : 1)
  })
}
