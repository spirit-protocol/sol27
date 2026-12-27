/**
 * When a maker of models fails (`runtime/src/kernel/failover.ts`): the class of the failure, and the
 * breaker that remembers which maker is down. Who takes over is the agent's own list (`models.ts`),
 * applied in `mind.ts`.
 */
import { MakerError, type FailureReason } from './makers/index.ts'

export class ProviderCircuitBreaker {
  private failures = new Map<string, number>()
  private openUntil = new Map<string, number>()
  private readonly threshold: number
  private readonly cooldownMs: number

  constructor(threshold = 3, cooldownMs = 60_000) {
    this.threshold = threshold
    this.cooldownMs = cooldownMs
  }

  isOpen(provider: string, now = Date.now()): boolean {
    const until = this.openUntil.get(provider) ?? 0
    if (until > now) return true
    if (until > 0) {
      this.openUntil.delete(provider)
      this.failures.set(provider, 0)
    }
    return false
  }

  recordSuccess(provider: string): void {
    this.failures.set(provider, 0)
    this.openUntil.delete(provider)
  }

  recordFailure(provider: string, now = Date.now()): void {
    const next = (this.failures.get(provider) ?? 0) + 1
    this.failures.set(provider, next)
    if (next >= this.threshold) {
      this.openUntil.set(provider, now + this.cooldownMs)
    }
  }
}

export const sharedBreaker = new ProviderCircuitBreaker()

/**
 * The class of a failed model call, as a fixed word. Only the class is kept; the error's text is
 * never copied into the record, the response or the agent's context.
 */
export function swapReasonFor(err: unknown): FailureReason {
  if (err instanceof MakerError) return err.reason
  if (err instanceof Error && err.name === 'TimeoutError') return 'timeout'
  const status = (err instanceof Error ? err.message : String(err)).match(/\((\d{3})\)/)?.[1]
  if (status === '429') return 'rate_limited'
  if (status?.startsWith('5')) return 'provider_unavailable'
  return 'provider_error'
}

/** Whether a failure means the maker itself is down: it answered 5xx, was not reachable, or ran out of time. */
export const isMakerDown = (reason: FailureReason): boolean => reason === 'provider_unavailable' || reason === 'timeout'

/** True when the error is an abort (the turn was cut by a stop), not a provider failure. */
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}
