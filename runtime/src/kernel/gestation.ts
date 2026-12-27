/**
 * Sheltered gestation gate (`src/kernel/gestation.ts`).
 *
 * Conception stamps `publicDoorsEnabled: false` + `lifecycle.stage: "gestation"` into `agent.json`
 * and a standing ruling that public doors stay closed until an explicit graduation. This module is
 * the single place that turns those declarations into a decision; the HTTP dispatcher calls it once
 * per request, before any route handler runs.
 *
 * A door is open only when somebody opened it: a record that says nothing of its door (one that lived
 * in another program, say) arrives with it closed.
 */

/** The manifest fields the gate reads. Kept structural so callers can pass a raw or merged manifest. */
export interface GestationSignals {
  publicDoorsEnabled?: boolean
  lifecycle?: { stage?: string; publicDoorsEnabled?: boolean; [k: string]: unknown }
  operatingState?: string
}

/**
 * True when its public doors must stay closed: nobody has opened them, it is in sheltered gestation, or
 * its record says it rests or is archived.
 *
 * Any one closing signal wins (fail closed when signals disagree), including the vocabulary used by
 * the other lifecycle branch (`operatingState: 'gestating'`). In particular an explicit
 * `publicDoorsEnabled: true` does NOT reopen doors while `lifecycle.stage` is still `gestation`:
 * graduation must update both, so a half-written graduation stays closed.
 */
export function isShelteredGestation(agent: GestationSignals | null | undefined): boolean {
  if (agent?.publicDoorsEnabled !== true) return true
  if (agent.lifecycle?.stage === 'gestation' || agent.lifecycle?.publicDoorsEnabled === false) return true
  return ['gestating', 'resting', 'archived'].includes(agent.operatingState ?? '')
}

/** Exact paths a sheltered being still answers in the open runtime (method-specific). */
export const SHELTERED_ALLOWED_EXACT: ReadonlyArray<{ method: string; path: string }> = [
  // Liveness only: `/healthz` is constant; unauthenticated `/health` returns ok/service/uptime
  // (the admin bearer adds counts-only record state).
  { method: 'GET', path: '/health' },
  { method: 'GET', path: '/healthz' },
  // Owner room-key and admin-bearer surfaces exposed by runtime/src/brain-service.ts.
  { method: 'GET', path: '/api/manifest' },
  { method: 'POST', path: '/api/owner/chat' },
  { method: 'POST', path: '/api/studio/chat' },
  // The page to talk in says nothing by itself; behind it, only a key to a private room opens anything.
  { method: 'GET', path: '/talk' },
  { method: 'GET', path: '/talk/room' },
  { method: 'GET', path: '/talk/picture' },
  { method: 'POST', path: '/talk/enter' },
  { method: 'POST', path: '/talk/say' },
]

/** Path prefixes a sheltered being still answers (none needed beyond the exact routes above). */
export const SHELTERED_ALLOWED_PREFIXES: readonly string[] = []

/** Whether a request may pass the gate while the being is sheltered. Everything else is denied. */
export function isAllowedWhileSheltered(method: string | undefined, pathname: string): boolean {
  const m = (method || 'GET').toUpperCase()
  if (SHELTERED_ALLOWED_EXACT.some((e) => e.method === m && e.path === pathname)) return true
  return SHELTERED_ALLOWED_PREFIXES.some((p) => pathname.startsWith(p))
}

export const SHELTERED_GESTATION_ERROR = {
  ok: false,
  error: 'sheltered_gestation',
  message: 'The public door of this agent is closed. Only its owner can open it.',
} as const
