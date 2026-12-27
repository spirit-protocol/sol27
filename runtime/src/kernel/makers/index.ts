/**
 * Every maker this program can call (`runtime/src/kernel/makers/index.ts`). To add one: write its
 * file, name its models in `list.ts`, and add both here.
 */
import { anthropic } from './anthropic.ts'
import { google } from './google.ts'
import { MODELS } from './list.ts'
import { local } from './local.ts'
import { MakerError, type Maker, type Model } from './maker.ts'
import { openai } from './openai.ts'

export * from './maker.ts'

/** A maker's model that is not in the list (newer than this program, or older): called by its name, with careful limits. */
const byName = (family: RegExp) => (id: string): Model | null =>
  family.test(id)
    ? { id, label: id, maxOutput: 16_000, seesImages: true, price: null, notes: 'Not in the list', ...(/image|banana/.test(id) ? { takesTools: false, draws: true } : { takesTools: true }) }
    : null

const list: Maker[] = [
  { ...anthropic, models: MODELS.anthropic, find: byName(/^claude-./) },
  { ...google, models: MODELS.google, find: byName(/^gemini-./) },
  { ...openai, models: MODELS.openai, find: byName(/^gpt-./) },
  local,
]

/** What a newborn starts with, until its owner chooses. */
export const FIRST_MODELS = { ownWork: 'claude-opus-5-6', publicDoor: 'claude-sonnet-5-5' } as const

export const makers = (): readonly Maker[] => list

/** Add a maker from outside this folder (a private add-on). Its names may not clash with one here. */
export function registerMaker(maker: Maker): void {
  if (!/^[a-z][a-z0-9-]*$/.test(maker.id)) throw new Error('A maker needs an id of lower-case letters, digits and -.')
  if (!/^[A-Z][A-Z0-9_]*_KEY$/.test(maker.key)) throw new Error(`The maker "${maker.id}" needs the name of its key variable, such as NAME_API_KEY.`)
  if (list.some((m) => m.id === maker.id || m.key === maker.key)) throw new Error(`There is already a maker with the id "${maker.id}" or its key name.`)
  const taken = maker.models.find((m) => listedModels().some((f) => f.model.id === m.id))
  if (taken) throw new Error(`There is already a model called "${taken.id}".`)
  list.push(maker)
}

export interface FoundModel {
  maker: Maker
  model: Model
}

export function findModel(id: string): FoundModel | null {
  for (const maker of list) {
    const model = maker.models.find((m) => m.id === id)
    if (model) return { maker, model }
  }
  for (const maker of list) {
    const model = maker.find?.(id)
    if (model) return { maker, model }
  }
  return null
}

/** Every model with a fixed name, in the order of the list. */
export const listedModels = (): FoundModel[] => list.flatMap((maker) => maker.models.map((model) => ({ maker, model })))

export const unknownModel = (id: string): string =>
  `"${id}" is not a model this program knows. Known: ${listedModels().map((f) => f.model.id).join(', ')}, or local:<name> for one on your own machine.`

export function getModel(id: string): FoundModel {
  const found = findModel(id)
  if (!found) throw new MakerError(unknownModel(id), 'not_configured')
  return found
}

/** Whether the maker can be called from this process: its key is here, or it needs none. */
export const hasKey = (maker: Maker, env: NodeJS.ProcessEnv = process.env): boolean =>
  Boolean(maker.keyOptional) || Boolean((env[maker.key] || '').trim())
