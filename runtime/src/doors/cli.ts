#!/usr/bin/env node
/**
 * Interactive CLI Door (`runtime/src/doors/cli.ts`, `npm run chat`).
 *
 * Usage:
 *   npm run chat -- --house=<home> [--room=<id>] [--model=<id>] [--trial]
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { typedPath } from '../../../record/typed-path.mjs'
import { isMainModule, mayBeShown, RECORD_DIR } from '../kernel/config.ts'
import { HOUSE_FILE, HouseError, isInside, shellWord, startMcp, startSettings } from '../kernel/house.ts'
import { MakerError, NOT_ACCEPTED } from '../kernel/makers/maker.ts'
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

/**
 * The file a person wants to show it, or one sentence on why not. Somebody else's text may hold a line that asks
 * for one, so whatever holds keys is closed: an agent's home, a hidden file or folder, and what programs keep in
 * a Mac's Library.
 */
export async function fileToShow(typed: string, closed: readonly string[]): Promise<{ at: string; words: string; picture: ShownInput } | string> {
  // The file as a terminal writes it when it is dropped there: in quotes, or with a backslash before each space.
  const [, file = '', words = ''] = typed.trim().match(/^("[^"]*"|'[^']*'|(?:\\.|\S)+)\s*([^]*)$/) ?? []
  const given = /^["']/.test(file) ? file.slice(1, -1) : file.replace(/\\(.)/g, '$1')
  const { MOST_BYTES, openShown } = await import('../kernel/shown.ts')
  try {
    const real = (p: string) => fs.realpathSync.native(p)
    const at = real(typedPath(given))
    const parts = at.split(path.sep)
    const inAHome = parts.some((_, i) => i > 0 && fs.existsSync(path.join(parts.slice(0, i).join(path.sep) || path.sep, HOUSE_FILE)))
    const inside = (dir: string) => fs.existsSync(dir) && isInside(at, real(dir))
    if (inAHome || closed.some(inside)) return 'Nothing was shown: that file lies in the home of an agent, where its keys are.'
    if (parts.some((p) => p.startsWith('.')) || (inside(path.join(os.homedir(), 'Library')) && !/\/Library\/(Mobile Documents|CloudStorage)\//.test(at))) {
      return 'Nothing was shown: that file is hidden, or lies in a hidden folder, and those often hold keys. To show it all the same, copy it somewhere else first.'
    }
    const stat = fs.statSync(at)
    if (!stat.isFile()) throw new Error('not a file')
    if (stat.size > MOST_BYTES) return `Nothing was shown: that file is ${(stat.size / 1e6).toFixed(1)} MB, and the most is ${MOST_BYTES / 1e6} MB.`
    const picture = { name: path.basename(at), data: fs.readFileSync(at).toString('base64') }
    const opened = openShown([picture])
    return typeof opened === 'string' ? opened : { at, words, picture }
  } catch {
    return 'That file could not be read. Write: /show <file> and your words.'
  }
}

async function main() {
  const argv = process.argv.slice(2)
  // In a house (`--house=<dir>` or `SOL27_HOUSE`): settings come from the house; no `.env.local`.
  const settings = await startSettings(argv)
  const recordDir = typedPath(parseArg(argv, '--record', process.env.SOL27_RECORD_DIR || RECORD_DIR))
  const room = resolveCliRoom(argv, recordDir)
  const modelId = parseArg(argv, '--model', '').trim() || undefined
  const trial = argv.includes('--trial')
  const agent = loadAgentManifest(recordDir)

  const mcp = trial ? null : await startMcp(settings)
  if (mcp) console.log('Starting its tools...')
  await mcp?.ready

  const toMend =
    settings.mode === 'house'
      ? ` in ${settings.house.dir}/secrets.env and start this again, or choose a model of another maker with: npm run models -- --house=${shellWord(settings.house.dir)}`
      : null
  const mend = (err: unknown) => {
    const what = !(err instanceof MakerError) ? null : err.message.endsWith(' is not set.') ? 'it' : err.message.includes(NOT_ACCEPTED) ? 'the right one' : null
    return toMend && what ? ` Put ${what}${toMend}` : ''
  }

  const { personName, label } = resolveRoomSpecForAgent(room, agent)
  console.log(`You are with ${agent.displayName}, ${personName ? `in its private room with ${personName}` : `in: ${label}`}${trial ? '. This is a trial: nothing is kept' : ''}.`)
  console.log(`Type a message and press Enter. ${mayBeShown() ? 'To show it a photo or a paper: /show <file> and your words. ' : ''}Type /exit to leave.\n`)

  // A private room remembers its own talk; a public room or a trial writes nothing, so it is kept here.
  const remembers = !trial && scopeForAgentRoom(room, agent).visibility === 'private'
  const history: ChatTurnInput[] = []

  // Lines that come at once, as those of a paste or a pipe do, are one message. The last line of a paste may still
  // wait at the prompt for its Enter. What comes while an answer is on its way waits its turn; none is dropped.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  let ended = false
  const heard: string[][] = []
  let coming: string[] = []
  let quiet: NodeJS.Timeout | undefined
  let wake = () => {}
  const whole = () => {
    if (coming.length > 0) heard.push(coming)
    coming = []
    wake()
  }
  rl.on('line', (line) => {
    coming.push(line)
    clearTimeout(quiet)
    quiet = setTimeout(() => (rl.terminal && rl.line.length > 1) || whole(), 50)
  })
  rl.on('close', () => {
    ended = true
    clearTimeout(quiet)
    if (rl.terminal) coming = [] // Ctrl-C in the middle of a paste
    whole()
  })
  const closed = settings.mode === 'house' ? [settings.house.dir, ...Object.values(settings.house.paths).filter((p) => p !== null)] : [recordDir]
  /** A file it was asked to show, until the person types the number: a paste cannot hold it. */
  let waits: { number: string; words: string; picture: ShownInput } | null = null
  for (let leaves = false; !leaves; ) {
    if (!ended) rl.prompt()
    while (heard.length === 0 && !ended) await new Promise<void>((r) => (wake = r))
    const lines = heard.shift() ?? ['/exit']
    const exit = lines.findIndex((l) => /^\/(exit|quit)$/.test(l.trim()))
    leaves = exit >= 0
    let text = (leaves ? lines.slice(0, exit) : lines).join('\n').trim()
    if (leaves && !text) break
    let pictures: ShownInput[] | undefined
    if (waits && text === waits.number) {
      pictures = [waits.picture]
      text = waits.words || 'Look at this.'
      waits = null
    } else if (waits) {
      waits = null
      console.log('\nNothing was shown.\n')
      if (/^(y|yes|n|no)$/i.test(text)) continue
    }
    if (!text) continue
    if (!pictures && /^\/show(\s|$)/m.test(text)) {
      if (lines.length > 1) {
        console.log('\n/show counts only on a line typed by itself. This one came with others, so it goes to the agent as words.\n')
      } else {
        const file = mayBeShown() ? await fileToShow(text.slice(5), closed) : 'It cannot be shown anything yet. Its keeper turns that on with: npm run house -- set pictures on, and starts this again.'
        if (typeof file === 'string') {
          console.log(`\n${file}\n`)
        } else {
          waits = { ...file, number: String(crypto.randomInt(1000, 10_000)) }
          console.log(`\nThis file goes to the maker of its model, and is kept in this room:\n  ${JSON.stringify(file.at)}\nTo show it, type ${waits.number}. To leave it, press Enter.\n`)
        }
        continue
      }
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
      for (const { file } of res.made) console.log(`It made a picture: ${path.join(recordDir, 'rooms', room, 'shown', file)}\n`)
    } catch (err) {
      if (err instanceof HouseStopped) console.log(`\n${err.message}\n`)
      else console.error(`\n[error] ${err instanceof Error ? err.message : String(err)}${mend(err)}\n`)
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
