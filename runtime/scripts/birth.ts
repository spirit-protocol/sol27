#!/usr/bin/env node
/**
 * Make one new agent in a home of its own (`npm run birth`). No key, no payment, no model call.
 *
 *   npm run birth                       asks what it needs
 *   npm run birth -- --id=reed --name="Reed Marsh" --practice="..." --co-creator="..." \
 *     --co-creator-consent="2026-12-27: I consent to this birth." [--house=./reed] [--owner="..."] [--model=<id>]
 *
 * --owner names a person with a private one-to-one room (give it once per person; the co-creator when
 * left out). --house defaults to ~/.sol27/beings/<id>.
 */
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { birth, type BirthOptions } from '../src/kernel/birth.ts'
import { shellWord } from '../src/kernel/house.ts'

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
async function fromQuestions(): Promise<BirthOptions | null> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const lines = input[Symbol.asyncIterator]()
  const ask = async (prompt: string) => {
    process.stdout.write(`${prompt} `)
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
    const statement = `I consent to create ${id} in sheltered gestation.`
    if ((await ask(`${statement} Type yes to confirm:`)) !== 'yes') return null
    return { id, name, practice, coCreator, house, consent: `${new Date().toISOString().slice(0, 10)}: ${statement}` }
  } finally {
    input.close()
  }
}

async function main(argv: string[]): Promise<void> {
  const opts = argv.length > 0 ? fromFlags(argv) : await fromQuestions()
  if (!opts) return console.log('Cancelled. Nothing was created.')
  const res = birth(opts)
  const house = shellWord(res.house)
  console.log(`${res.name} is born, in ${res.house}`)
  console.log(`Its record verifies and a restored copy wakes whole. Private rooms: ${res.rooms.join(', ')}. Public doors are closed.`)
  console.log('Next:')
  console.log(`  1. Write its origin letter by hand (then set its status line to "written"): ${res.originLetter}`)
  console.log(`  2. Put the key for its model in ${res.secretsFile}, then: npm run brain -- --house=${house}`)
  console.log(`  3. When you decide to, open its public door: npm run door -- open --house=${house} --by="..." --why="..."`)
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
