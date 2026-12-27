/**
 * A ceiling on what one day may cost (`dailyMaxDollars` in house.json; none until an owner sets it).
 *
 * Every answer a model gives is counted at its listed price, whoever asked for it: a person, a stranger, the clock.
 * Once the day's sum reaches the ceiling, no turn begins until the next day (UTC). A turn that has begun is finished:
 * it is given no more tools and says its last words, so a day can end a little above. In a public room no turn begins
 * once the day has cost half of it, so that strangers cannot use up its people's day.
 */
import fs from 'node:fs'
import path from 'node:path'
import { listedModels, type FoundModel, type Usage } from './makers/index.ts'
import { HouseStopped, isStopped } from './stop.ts'

const ceiling = (): number | null => Number(process.env.SOL27_DAILY_MAX_DOLLARS) || null
const today = (recordDir: string): string => path.join(recordDir, '.cache', 'spent', `${new Date().toISOString().slice(0, 10)}.txt`)

/** In dollars. A model whose price is not known counts as the dearest one listed; one that needs no key is free. */
export function costOf({ maker, model }: FoundModel, used: Usage): number {
  if (!model.price && maker.keyOptional) return 0
  const dearest = (side: 'in' | 'out') => Math.max(...listedModels().map((m) => m.model.price?.[side] ?? 0))
  const long = model.price?.long
  const isLong = long && used.inputTokens + used.cacheReadTokens + used.cacheWriteTokens > long.over
  const price = isLong ? long : model.price ?? { in: dearest('in'), out: dearest('out') }
  // Reading again from a maker's cache costs about a tenth, writing to it a quarter more.
  const read = used.inputTokens + used.cacheReadTokens * 0.1 + used.cacheWriteTokens * 1.25
  return (read * price.in + used.outputTokens * price.out) / 1_000_000
}

/** One line for each thing paid for, so that two programs of one agent can write at once. */
export function spend(recordDir: string, dollars: number): void {
  if (ceiling() === null || dollars === 0) return
  fs.mkdirSync(path.dirname(today(recordDir)), { recursive: true })
  fs.appendFileSync(today(recordDir), `${dollars.toFixed(6)}\n`)
}

/** What today has cost and may cost, or null without a ceiling. A count that cannot be read has reached it. */
export function dayOfMoney(recordDir: string, max = ceiling()): { spent: number; ceiling: number } | null {
  if (max === null) return null
  const file = today(recordDir)
  const spent = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').reduce((sum, line) => sum + Number(line), 0) : 0
  return { spent: Number.isFinite(spent) ? spent : max, ceiling: max }
}

export function isSpent(recordDir: string, forStranger = false): boolean {
  const day = dayOfMoney(recordDir)
  return day !== null && day.spent >= day.ceiling * (forStranger ? 0.5 : 1)
}

/** Nothing begins by itself: its keeper stopped it, or the day's money is gone. */
export const isResting = (recordDir: string): boolean => isStopped(recordDir) || isSpent(recordDir)

export function refuseIfSpent(recordDir: string, forStranger = false): void {
  if (!isSpent(recordDir, forStranger)) return
  throw new HouseStopped(null, false, {
    why: `${forStranger ? 'Half of the' : 'The'} $${ceiling()} it may cost in a day is spent, so nobody answered${forStranger ? ' in this public room' : ''}.`,
    until: 'It answers again after midnight UTC. Its keeper can raise dailyMaxDollars and restart it.',
  })
}
