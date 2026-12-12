/**
 * Multi-Provider Circuit Breaker & Configurable Warm Hours (`runtime/src/kernel/failover.ts`).
 *
 * Uses configurable `SOL27_TIMEZONE` (default `'UTC'`) with zero hardcoded city/venue defaults.
 */
import { getModelSpec, isModelAvailable } from './config.ts'
import { speak, type SpeakParams, type SpeakResult } from './mind.ts'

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
    return res
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Never fail over on privacy fence refusals
    if (/privacy|egress/i.test(msg)) throw err
    breaker.recordFailure(primarySpec.provider)
    const fallbackId = primarySpec.provider === 'anthropic' ? 'gemini-4-neon' : 'claude-sonnet-5-5'
    const fallbackSpec = getModelSpec(fallbackId)
    if (!breaker.isOpen(fallbackSpec.provider) && isModelAvailable(fallbackSpec)) {
      const res = await speakImpl({ ...params, modelId: fallbackId })
      breaker.recordSuccess(fallbackSpec.provider)
      return res
    }
    throw err
  }
}
