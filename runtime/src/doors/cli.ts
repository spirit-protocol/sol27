#!/usr/bin/env node
/**
 * Interactive CLI Door (`runtime/src/doors/cli.ts`, `npm run chat`).
 *
 * Usage:
 *   npm run chat -- --house=<home> [--room=<id>] [--model=<id>] [--trial]
 */
import path from 'node:path'
import readline from 'node:readline'
import { isMainModule, RECORD_DIR } from '../kernel/config.ts'
import { HouseError, shellWord, startMcp, startSettings } from '../kernel/house.ts'
import type { ChatTurnInput } from '../kernel/mind.ts'
import { loadAgentManifest, resolveRoomSpecForAgent, scopeForAgentRoom } from '../kernel/protocol.ts'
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
  console.log('Type a message and press Enter. Type /exit to leave.\n')

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  let turn: Promise<unknown> = Promise.resolve()
  // The last turn may still be using a tool.
  rl.on('close', () => void turn.catch(() => {}).then(() => mcp?.close()))
  // A private room remembers its own talk; a public room or a trial writes nothing, so it is kept here.
  const remembers = !trial && scopeForAgentRoom(room, agent).visibility === 'private'
  const history: ChatTurnInput[] = []

  // The input can end (Ctrl-D, or a pipe) while an answer is on its way.
  let ended = false
  rl.on('close', () => (ended = true))
  const promptNext = () => {
    if (ended) return
    rl.question('> ', async (line) => {
      const text = line.trim()
      if (!text) return promptNext()
      if (text === '/exit' || text === '/quit') {
        rl.close()
        return
      }
      history.push({ role: 'user', text })
      try {
        const answer = runTurn({
          room,
          history: remembers ? undefined : history.slice(-16),
          userMessage: text,
          modelId,
          trial,
          recordDir,
        })
        turn = answer
        const res = await answer
        history.push({ role: 'assistant', text: res.reply })
        console.log(`\n${res.reply}\n`)
      } catch (err) {
        if (err instanceof HouseStopped) console.log(`\n${err.message}\n`)
        else console.error(`\n[error] ${err instanceof Error ? err.message : String(err)}${err instanceof Error && err.message.endsWith(' is not set.') ? toMend : ''}\n`)
      }
      promptNext()
    })
  }
  promptNext()
}

if (isMainModule(import.meta)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(err instanceof HouseError ? 2 : 1)
  })
}
