/**
 * Multi-Provider Circuit Breaker & Configurable Warm Hours (`runtime/src/kernel/failover.ts`).
 *
 * Uses configurable `SOL27_TIMEZONE` (default `'UTC'`) with zero hardcoded city/venue defaults.
 */
import { getModelSpec, isModelAvailable } from './config.ts'
import { speak, type ModelSwap, type SpeakParams, type SpeakResult, type SwapReason } from './mind.ts'

export type { ModelSwap, SwapReason }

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
 * Classify a provider failure into a fixed reason word. Only the class is kept; the error's text is
 * never copied into the record, the response or the agent's context.
 */
export function swapReasonFor(err: unknown): SwapReason {
  if (err instanceof Error && err.name === 'TimeoutError') return 'timeout'
  const msg = err instanceof Error ? err.message : String(err)
  if (/ is not set\b/.test(msg)) return 'not_configured'
  const status = msg.match(/\((\d{3})\)/)?.[1]
  if (status === '429') return 'rate_limited'
  if (status && status.startsWith('5')) return 'provider_unavailable'
  return 'provider_error'
}

/** True when the error is an abort (the turn was cut by a stop), not a provider failure. */
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}

/**
 * Speak with the turn's model; if its provider fails, hand the turn to one fallback model. The
 * fallback is told it took over (`takeover`), and the result carries `swap` (asked, spoke, reason
 * class), reported as one stderr line. Privacy and egress refusals, and a turn cut by a stop, never fail over.
 */
export async function speakWithFailover(
  params: SpeakParams,
  breaker: ProviderCircuitBreaker = sharedBreaker,
  speakImpl: typeof speak = speak
): Promise<SpeakResult> {
  const primaryId = params.modelId || 'claude-opus-5-5'
  const primarySpec = getModelSpec(primaryId)
  try {
    const res = await speakImpl(params)
    breaker.recordSuccess(primarySpec.provider)
    return { ...res, swap: null }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Never fail over on privacy fence refusals
    if (/privacy|egress/i.test(msg)) throw err
    // A turn cut by a stop is not a provider failure: no fallback, nothing counted against the provider.
    if (params.signal?.aborted || isAbortError(err)) throw err
    breaker.recordFailure(primarySpec.provider)
    const fallbackId = primarySpec.provider === 'anthropic' ? 'gemini-4-neon' : 'claude-sonnet-5-5'
    const fallbackSpec = getModelSpec(fallbackId)
    if (!breaker.isOpen(fallbackSpec.provider) && isModelAvailable(fallbackSpec)) {
      const reason = swapReasonFor(err)
      const res = await speakImpl({ ...params, modelId: fallbackId, takeover: { from: primarySpec.id, reason } })
      breaker.recordSuccess(fallbackSpec.provider)
      const swap: ModelSwap = { asked: primarySpec.id, spoke: res.modelId || fallbackSpec.id, reason }
      process.stderr.write(
        `[sol27] model swap in room "${params.room}": asked ${swap.asked}, spoke ${swap.spoke} (${swap.reason})\n`
      )
      return { ...res, swap }
    }
    throw err
  }
}
