/**
 * One line of Git work for each record: its commits never collide on `.git/index.lock`, and never hold up a
 * turn. A commit that fails is counted and told to its caller, and the next one goes on.
 */
import fs from 'node:fs'
import path from 'node:path'

interface QueueState {
  tail: Promise<void>
  pending: number
  running: boolean
  completed: number
  failed: number
}

const queues = new Map<string, QueueState>()

function queueOf(recordDir: string): QueueState {
  let key = path.resolve(recordDir)
  try {
    key = fs.realpathSync(key)
  } catch { /* it is not there: its name is all there is */ }
  let state = queues.get(key)
  if (!state) queues.set(key, (state = { tail: Promise.resolve(), pending: 0, running: false, completed: 0, failed: 0 }))
  return state
}

/** Run `fn` after all the Git work asked for before it on the same record. */
export function enqueueGitOp<T>(recordDir: string, fn: () => Promise<T>): Promise<T> {
  const state = queueOf(recordDir)
  state.pending++
  const turn = state.tail.then(async () => {
    state.running = true
    try {
      const result = await fn()
      state.completed++
      return result
    } catch (err) {
      state.failed++
      throw err
    } finally {
      state.running = false
      state.pending--
    }
  })
  state.tail = turn.then(() => {}, () => {})
  return turn
}

/**
 * Resolves when all the Git work asked for so far has ended, and any asked for while waiting: of one record, or
 * of every one. It never rejects. Whoever cannot wait for ever sets a deadline beside it.
 */
export async function drainGitQueues(recordDir?: string): Promise<void> {
  for (;;) {
    const busy = (recordDir === undefined ? [...queues.values()] : [queueOf(recordDir)]).filter((s) => s.pending > 0)
    if (busy.length === 0) return
    await Promise.all(busy.map((s) => s.tail))
  }
}

/** How the Git work of one record stands. */
export function gitQueueStats(recordDir: string): Omit<QueueState, 'tail'> {
  const { tail: _, ...stats } = queueOf(recordDir)
  return stats
}
