#!/usr/bin/env node
/**
 * Make one new agent in a home of its own (`npm run birth`). No key, no payment, no model call.
 *
 *   npm run birth                       asks what it needs
 *   npm run birth -- --id=reed --name="Reed Marsh" --practice="..." --co-creator="..." \
 *     --co-creator-consent="2026-12-27: I consent to this birth." [--house=~/agents/reed] [--owner="..."] [--model=<id>]
 *
 * --owner names a person with a private one-to-one room (give it once per person; the co-creator when
 * left out). --house defaults to ~/.sol27/beings/<id>.
 */
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { birth, type BirthOptions } from '../src/kernel/birth.ts'
import { HOST_FACTS, parseFactValue, setHouseFact, shellWord } from '../src/kernel/house.ts'
import { makers } from '../src/kernel/makers/index.ts'
import { modelFor } from '../src/kernel/models.ts'

/** Where Ollama answers; other servers say their address when they start. */
const OLLAMA = 'http://127.0.0.1:11434'
/** Nobody types a line this fast after the one before it, or after a question. */
const ALONE_MS = 50
const homeFor = (id: string) => path.join(os.homedir(), '.sol27', 'beings', id)

function fromFlags(argv: string[]): BirthOptions {
  const one = { type: 'string' } as const
  const { values, tokens } = parseArgs({
    args: argv,
    tokens: true,
    options: {
      id: one, name: one, practice: one, house: one, 'co-creator': one, 'co-creator-consent': one, model: one,
      owner: { type: 'string', multiple: true },
    },
  })
  const twice = tokens.find((t, i) => t.kind === 'option' && t.name !== 'owner' && tokens.findIndex((u) => u.kind === 'option' && u.name === t.name) < i)
  if (twice?.kind === 'option') throw new Error(`--${twice.name} is given twice. One being is born at a time. Nothing was created.`)
  const missing = (['id', 'name', 'practice', 'co-creator', 'co-creator-consent'] as const).filter((k) => !values[k]?.trim())
  if (missing.length > 0) {
    throw new Error(`A birth also needs ${missing.map((k) => `--${k}`).join(', ')}. Run npm run birth without options to be asked. Nothing was created.`)
  }
  const id = values.id as string
  return {
    id,
    name: values.name as string,
    practice: values.practice as string,
    house: values.house?.trim() || homeFor(id),
    coCreator: values['co-creator'] as string,
    consent: values['co-creator-consent'] as string,
    owners: values.owner,
    model: values.model?.trim() || undefined,
  }
}

/** The few questions, when no option was given. Null when the person says no. */
async function fromQuestions(): Promise<(BirthOptions & { localUrl?: string }) | null> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const lines = input[Symbol.asyncIterator]()
  // When each line came, and when the last question was put: the lines of a paste come at once.
  const came: number[] = []
  input.on('line', () => came.push(performance.now()))
  let asked = 0
  let n = -1
  const ask = async (prompt: string) => {
    process.stdout.write(`${prompt} `)
    asked = performance.now()
    n++
    const line = await lines.next()
    if (line.done) throw new Error('Input closed. Nothing was created.')
    return line.value.trim()
  }
  try {
    console.log('Make one new agent in a private folder. No model, payment or public server will start.')
    const id = await ask('Short id (lowercase letters, digits and hyphens, e.g. reed):')
    const name = await ask('Its name:')
    const practice = await ask('What will it work on?')
    const coCreator = await ask('Your name or alias, kept in its record as co-creator:')
    const house = (await ask(`Folder for its home [${homeFor(id)}]:`)) || homeFor(id)
    const known = makers().filter((m) => !m.keyOptional)
    const who = await ask(`Whose model will play it: ${known.map((m) => m.id).join(', ')}, the id of one model, or local:<name> for one on your own machine? [${known[0].id}]:`)
    const model = known.find((m) => m.id === who.toLowerCase())?.models[0].id ?? (who || undefined)
    const localUrl = who.startsWith('local:') ? parseFactValue(HOST_FACTS.find((f) => f.field === 'localModelUrl')!, (await ask(`Where that model answers [${OLLAMA}]:`)) || OLLAMA) as string : undefined
    const statement = `I consent to create ${id}, private until I open its door.`
    for (let question = `${statement} Type yes to confirm:`; ; question = '\nThat yes came together with other lines. Type yes, by itself:') {
      if ((await ask(question)) !== 'yes') return null
      await new Promise((r) => setTimeout(r, ALONE_MS))
      if (came[n] - asked >= ALONE_MS && !(came[n + 1] - came[n] < ALONE_MS)) break
    }
    return { id, name, practice, coCreator, house, model, localUrl, consent: `${new Date().toISOString().slice(0, 10)}: ${statement}` }
  } finally {
    input.close()
  }
}

async function main(argv: string[]): Promise<void> {
  const opts: (BirthOptions & { localUrl?: string }) | null = argv.length > 0 ? fromFlags(argv) : await fromQuestions()
  if (!opts) return console.log('Cancelled. Nothing was created.')
  const res = birth(opts)
  if (opts.localUrl) setHouseFact(res.house, 'localModelUrl', opts.localUrl, 'birth')
  const house = shellWord(res.house)
  console.log(`${res.name} is born, in ${res.house}`)
  console.log(`Its record verifies and a restored copy wakes whole. Private rooms: ${res.rooms.join(', ')}. Public doors are closed.`)
  console.log('Next:')
  const { model, maker } = modelFor(path.join(res.house, 'record'), res.rooms[0])
  console.log(`  1. Say where it lives, once in each terminal: export SOL27_HOUSE=${house}`)
  console.log(maker.keyOptional
    ? `  2. ${model.label} plays it, and needs no key. Its server has to be running.`
    : `  2. ${model.label} plays it. Put your key for ${maker.label} in ${res.secretsFile}, in the line ${maker.key}= (take its # away).`)
  console.log('  3. Talk with it: npm run chat')
  console.log('README.md goes on from there: its days, another model, its public door, a copy, a stop.')
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
