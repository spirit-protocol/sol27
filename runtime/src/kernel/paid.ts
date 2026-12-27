/**
 * What a picture or a search costs (`runtime/src/kernel/paid.ts`), counted as soon as its maker has answered, also
 * when what came back is a refusal or cannot be read. Loaded only when one is asked for.
 */
import type { FoundModel, Usage } from './makers/index.ts'
import { costOf, spend } from './money.ts'

/** The line broke, or nothing came, after the request had gone out. */
const HAD_GONE_OUT = ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT']

export interface Paying {
  fetchImpl: typeof fetch
  /** Said once for each answer, before anything else is made of it. */
  paid: (used: Usage, fees?: number) => void
}

/**
 * Run `work` and count what it cost. An answer that does not say its price counts as `full` dollars; so does a
 * refusal that comes as a plain 400, and a request that was given up, or whose line broke, while the maker was at it. A
 * maker that could not be reached, or turned the request away for its key, its rate or a fault of its own, made nothing.
 */
export async function counted<T>(recordDir: string, by: FoundModel, full: number, fetchImpl: typeof fetch, work: (paying: Paying) => Promise<T>): Promise<T> {
  let untold = 0
  try {
    return await work({
      paid: (used, fees = 0) => {
        const dollars = costOf(by, used)
        if (dollars === 0) return
        spend(recordDir, dollars + fees)
        untold--
      },
      fetchImpl: async (...request) => {
        untold++
        try {
          const res = await fetchImpl(...request)
          if (!res.ok && res.status !== 400) untold--
          return res
        } catch (err) {
          const code = (err as { cause?: { code?: string } }).cause?.code ?? ''
          if (!request[1]?.signal?.aborted && !HAD_GONE_OUT.includes(code)) untold--
          throw err
        }
      },
    })
  } finally {
    for (; untold > 0; untold--) spend(recordDir, full)
  }
}
