#!/usr/bin/env node
/**
 * Interactive CLI Door (`runtime/src/doors/cli.ts`, `npm run chat`).
 *
 * Usage:
 *   SOL27_RECORD_DIR=/path/to/being-record npm run chat -- [--room=<id>] [--model=<id>] [--trial]
 */
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { loadEnv, RECORD_DIR } from '../kernel/config.ts'
import type { ChatTurnInput } from '../kernel/mind.ts'
import { loadAgentManifest, resolveRoomSpecForAgent } from '../kernel/protocol.ts'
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
  loadEnv()
  const argv = process.argv.slice(2)
  const recordDir = path.resolve(parseArg(argv, '--record', process.env.SOL27_RECORD_DIR || RECORD_DIR))
  const room = resolveCliRoom(argv, recordDir)
  const modelId = parseArg(argv, '--model', '').trim() || undefined
  const trial = argv.includes('--trial')
  const agent = loadAgentManifest(recordDir)

  console.log(`[runtime-cli] ${agent.displayName} (${agent.agentId}) · room=${room} · trial=${trial}`)
  console.log('Type a message and press Enter. Type /exit to quit.\n')

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const history: ChatTurnInput[] = []

  const promptNext = () => {
    rl.question('> ', async (line) => {
      const text = line.trim()
      if (!text) return promptNext()
      if (text === '/exit' || text === '/quit') {
        rl.close()
        return
      }
      history.push({ role: 'user', text })
      try {
        const res = await runTurn({
          room,
          history: history.slice(-16),
          userMessage: text,
          modelId,
          trial,
          recordDir,
        })
        history.push({ role: 'assistant', text: res.reply })
        console.log(`\n${res.reply}\n`)
      } catch (err) {
        console.error(`\n[error] ${err instanceof Error ? err.message : String(err)}\n`)
      }
      promptNext()
    })
  }
  promptNext()
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
