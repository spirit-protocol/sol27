/**
 * When a maker of models fails (`runtime/src/kernel/failover.ts`): the class of the failure, and the
 * breaker that remembers which maker is down. Who takes over is the agent's own list (`models.ts`),
 * applied in `mind.ts`. Also the configurable warm hours.
 *
 * Uses configurable `SOL27_TIMEZONE` (default `'UTC'`) with zero hardcoded city/venue defaults.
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

export function isWithinWarmHours(
  windowSpec = process.env.SOL27_WARM_HOURS || '00-24',
  timezone = process.env.SOL27_TIMEZONE || 'UTC',
  now = new Date()
): boolean {
  const m = String(windowSpec).trim().match(/^(\d{1,2})-(\d{1,2})$/)
  if (!m) return true
  const start = Number(m[1])
  const end = Number(m[2])
  if (start === 0 && end >= 24) return true
  try {
    const hourStr = new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      hour12: false,
      timeZone: timezone || 'UTC',
    }).format(now)
    const hour = Number(hourStr) % 24
    return start <= end ? hour >= start && hour < end : hour >= start || hour < end
  } catch {
    return true
  }
}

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
