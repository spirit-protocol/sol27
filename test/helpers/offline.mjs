/**
 * Keeps tests off every real model provider.
 *
 * Every maker's key and local-model setting the runtime reads. A child process gets each one set to
 * the empty string, not just left out: the brain's `loadEnv()` fills a variable from a `.env.local`
 * only when it is absent.
 */
import { makers } from '../../runtime/src/kernel/makers/index.ts'

export const PROVIDER_ENV_KEYS = [...makers().map((m) => m.key), 'SOL27_LOCAL_URL', 'SOL27_LOCAL_MODEL']

/**
 * Environment for a child process a test starts: the inherited environment (or `base`) with every
 * provider setting blanked, then `extra` (a test's own loopback stand-in URL, for example).
 */
export function offlineEnv(extra = {}, base = process.env) {
  const env = { ...base }
  for (const k of PROVIDER_ENV_KEYS) env[k] = ''
  return { ...env, ...extra }
}

/**
 * For the test process itself: remove every provider setting from `process.env`, and refuse any
 * `fetch` to a host other than loopback, so an in-process test cannot reach a real provider even if
 * a code path falls through to the real model caller.
 */
export function stayOffline() {
  for (const k of PROVIDER_ENV_KEYS) delete process.env[k]
  const realFetch = globalThis.fetch
  if (realFetch.__offlineGuard) return
  const guarded = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      return Promise.reject(new Error(`test fetch refused: ${url.hostname} is not loopback`))
    }
    return realFetch(input, init)
  }
  guarded.__offlineGuard = true
  globalThis.fetch = guarded
}
