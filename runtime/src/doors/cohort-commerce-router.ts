/**
 * Multi-Being Cohort Commerce Router & Shadow Dry-Run Server
 * (`runtime/src/doors/cohort-commerce-router.ts`).
 *
 * Security invariants:
 *   - Top-level try/catch prevents malformed files on disk from causing unhandled rejections.
 *   - Strictly shadow-only: in live mode, checkout and shadow/settle fail closed (`503`/`403`)
 *     until a verified payment-webhook rail is explicitly integrated.
 *   - Every episode written by the shadow router carries `shadow: true`, `agentId`, and
 *     `verifiedBy: 'shadow-simulator'`, and stores ONLY booleans (`stranger`, `affiliated`) —
 *     never raw emails or unsalted email hashes.
 *   - `complaint` events require a valid settled `orderId` + matching intake token, and are
 *     deduplicated to at most one complaint per order.
 *   - Accepts both `application/json` and `application/x-www-form-urlencoded` on `/checkout`.
 *   - Bounded session store (TTL + max cap) and pruned per-IP rate limiter across GET and POST.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  evaluateCohort,
  isSiblingListed,
  siblingDoorState,
  isSiblingRetired,
  loadAffiliatedHashes,
  loadCohortState,
  type CohortMemberState,
} from '../kernel/cohort-fitness.ts'
import {
  enqueueFulfillmentJob,
  EPISODE_SCHEMA,
  submitOrderIntake,
  summarizeFulfillmentQueue,
  validateIntakePayload,
  verifyOrderIntakeToken,
  type BuyerIntakePayload,
} from '../kernel/cohort-fulfillment.ts'

const MAX_BODY_BYTES = 64 * 1024
const MAX_SESSIONS = 1000
const SESSION_TTL_MS = 30 * 60 * 1000
const MAX_IP_BUCKETS = 5000
const SAFE_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_SOURCE_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CLIENT_EVENTS = new Set(['visit', 'offer_viewed', 'complaint'])
const COMPLAINT_REASONS = new Set(['undelivered', 'quality', 'billing', 'wrong_item', 'misleading', 'other'])

interface ShadowSession {
  sessionId: string
  orderId: string
  agentId: string
  offerId: string
  amountCents: number
  currency: string
  source: string
  intakeToken: string
  intake: BuyerIntakePayload | null
  createdAtMs: number
  settled: boolean
}

export interface CohortRouterOptions {
  cohortDir: string
  affiliatedHashesPath?: string | null
  affiliatedHashes?: string[]
  maxRequestsPerMinute?: number
  liveMode?: boolean
  includeShadowOnScoreboard?: boolean
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function readRequestBody(
  req: http.IncomingMessage
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'payload_too_large' }
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return { ok: true, body: {} }

  const ct = String(req.headers['content-type'] ?? '').toLowerCase()
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw)
    const obj: Record<string, unknown> = Object.create(null)
    for (const [k, v] of params.entries()) {
      if (!UNSAFE_KEYS.has(k)) obj[k] = v
    }
    return { ok: true, body: obj }
  }

  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'invalid_json' }
    }
    return { ok: true, body: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
}

function loadActiveOffer(
  member: CohortMemberState,
  offerId: string
): { ok: true; priceCents: number; currency: string; title: string } | { ok: false; status: number; error: string } {
  const offersPath = path.join(member.recordDir, 'commerce', 'offers.json')
  if (!fs.existsSync(offersPath)) return { ok: false, status: 404, error: 'offers_not_configured' }
  const doc = JSON.parse(fs.readFileSync(offersPath, 'utf8')) as {
    offers?: Array<Record<string, unknown>>
  }
  const found = (doc.offers ?? []).find((o) => o && o.offerId === offerId)
  if (!found) return { ok: false, status: 404, error: 'unknown_offer_id' }
  if (found.active === false) return { ok: false, status: 409, error: 'offer_inactive' }
  return {
    ok: true,
    priceCents: Number(found.priceCents ?? 0),
    currency: String(found.currency ?? 'usd'),
    title: String(found.title ?? offerId),
  }
}

function appendEpisode(recordDir: string, row: Record<string, unknown>): void {
  const epPath = path.join(recordDir, 'commerce', 'episodes.jsonl')
  fs.mkdirSync(path.dirname(epPath), { recursive: true })
  fs.appendFileSync(epPath, JSON.stringify({ schema: EPISODE_SCHEMA, telling: 'stewards', ...row }) + '\n', 'utf8')
}

export function createCohortCommerceHandler(opts: CohortRouterOptions): http.RequestListener {
  const cohortDir = path.resolve(opts.cohortDir)
  const affiliatedSet = loadAffiliatedHashes(opts.affiliatedHashesPath, opts.affiliatedHashes)
  const liveMode = Boolean(opts.liveMode)
  const includeShadowOnScoreboard = opts.includeShadowOnScoreboard ?? false
  const limitPerMin = opts.maxRequestsPerMinute ?? 120
  const sessions = new Map<string, ShadowSession>()
  const ipHits = new Map<string, { count: number; resetAt: number }>()
  const complainedOrders = new Set<string>()

  function sweepExpired(nowMs: number): void {
    for (const [sid, s] of sessions) {
      if (nowMs - s.createdAtMs > SESSION_TTL_MS || s.settled) {
        if (s.settled && nowMs - s.createdAtMs > 60_000) sessions.delete(sid)
        else if (!s.settled && nowMs - s.createdAtMs > SESSION_TTL_MS) sessions.delete(sid)
      }
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value
      if (!oldestKey) break
      sessions.delete(oldestKey)
    }
    if (ipHits.size > MAX_IP_BUCKETS) {
      for (const [ip, b] of ipHits) {
        if (nowMs >= b.resetAt) ipHits.delete(ip)
      }
    }
  }

  function checkRateLimit(req: http.IncomingMessage): boolean {
    const ip = String(req.socket.remoteAddress ?? 'local')
    const now = Date.now()
    sweepExpired(now)
    const entry = ipHits.get(ip)
    if (!entry || now >= entry.resetAt) {
      ipHits.set(ip, { count: 1, resetAt: now + 60_000 })
      return true
    }
    if (entry.count >= limitPerMin) return false
    entry.count++
    return true
  }

  function resolveMember(agentId: string): CohortMemberState | null {
    if (!SAFE_AGENT_ID_RE.test(agentId) || UNSAFE_KEYS.has(agentId)) return null
    const state = loadCohortState(cohortDir)
    return state.siblings.find((s) => s.agentId === agentId) ?? null
  }

  return async (req, res) => {
    try {
      if (!checkRateLimit(req)) {
        sendJson(res, 429, { error: 'rate_limited' })
        return
      }

      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname

      if (method === 'GET' && pathname === '/') {
        const state = loadCohortState(cohortDir)
        const items = state.siblings.filter(isSiblingListed)
          .map(
            (s) =>
              `<li><strong>${escapeHtml(s.displayName)}</strong> (<code>${escapeHtml(s.agentId)}</code>) &middot; ${escapeHtml(s.domain)} &middot; $${(s.priceCents / 100).toFixed(2)} ${escapeHtml(s.currency.toUpperCase())} &middot; status: <code>${escapeHtml(isSiblingRetired(s) ? 'retired' : s.status)}</code> &middot; <a href="/beings/${encodeURIComponent(s.agentId)}/api/commerce/status">status</a></li>`
          )
          .join('\n')
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>${escapeHtml(state.title)} (Shadow Dry-Run)</title></head>
<body style="font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.5">
<h1>${escapeHtml(state.title)}</h1>
<p><strong>Mode:</strong> ${liveMode ? 'live' : 'shadow dry-run (no live Stripe)'} &middot; <a href="/api/cohort/scoreboard">Cohort Scoreboard JSON</a></p>
<ul>${items}</ul>
</body></html>`)
        return
      }

      if (method === 'GET' && pathname === '/api/cohort/scoreboard') {
        const report = evaluateCohort({
          cohortDir,
          affiliatedHashesPath: opts.affiliatedHashesPath,
          affiliatedHashes: opts.affiliatedHashes,
          includeShadow: includeShadowOnScoreboard,
          publicOnly: true,
        })
        sendJson(res, 200, { ok: true, shadow: !liveMode, report })
        return
      }

      const beingMatch = pathname.match(/^\/beings\/([^/]+)\/api\/commerce\/(.+?)\/?$/)
      if (!beingMatch) {
        sendJson(res, 404, { error: 'not_found' })
        return
      }

      let agentId: string
      try {
        agentId = decodeURIComponent(beingMatch[1])
      } catch {
        sendJson(res, 400, { error: 'invalid_agent_id' })
        return
      }
      const subRoute = beingMatch[2]
      const member = resolveMember(agentId)
      if (!member || !isSiblingListed(member)) {
        sendJson(res, 404, { error: 'unknown_being' })
        return
      }

      if (method === 'GET' && subRoute === 'status') {
        const retired = isSiblingRetired(member)
        sendJson(res, 200, {
          ok: true,
          agentId: member.agentId,
          displayName: member.displayName,
          domain: member.domain,
          retired,
          shadow: !liveMode,
          live: liveMode,
          fulfillment: summarizeFulfillmentQueue(member.recordDir, member.opsDir),
        })
        return
      }

      if (method === 'GET' && subRoute === 'scoreboard') {
        const report = evaluateCohort({
          cohortDir,
          affiliatedHashesPath: opts.affiliatedHashesPath,
          affiliatedHashes: opts.affiliatedHashes,
          includeShadow: includeShadowOnScoreboard,
          publicOnly: true,
        })
        const row = report.siblings.find((s) => s.agentId === member.agentId)
        sendJson(res, 200, { ok: true, shadow: !liveMode, sibling: row ?? null })
        return
      }

      // POST /beings/:agentId/api/commerce/events
      if (method === 'POST' && subRoute === 'events') {
        const parsed = await readRequestBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error })
          return
        }
        const event = String(parsed.body.event ?? '').trim()
        if (!CLIENT_EVENTS.has(event)) {
          sendJson(res, 400, { error: 'invalid_event' })
          return
        }
        const source = parsed.body.source ? String(parsed.body.source).trim() : 'direct'
        if (!SAFE_SOURCE_RE.test(source)) {
          sendJson(res, 400, { error: 'invalid_source' })
          return
        }

        let reason: string | undefined
        let orderId: string | undefined
        let complaintShadow = !liveMode
        if (event === 'complaint') {
          reason = String(parsed.body.reason ?? '').trim()
          if (!COMPLAINT_REASONS.has(reason)) {
            sendJson(res, 400, { error: 'invalid_complaint_reason' })
            return
          }
          orderId = String(parsed.body.orderId ?? '').trim()
          const tokenHeader = req.headers['x-intake-token']
          const intakeToken =
            typeof tokenHeader === 'string'
              ? tokenHeader.trim()
              : typeof parsed.body.intakeToken === 'string'
                ? parsed.body.intakeToken.trim()
                : ''
          if (!orderId || !intakeToken) {
            sendJson(res, 401, { error: 'complaint_requires_order_and_token' })
            return
          }
          const verifiedJob = verifyOrderIntakeToken({
            recordDir: member.recordDir,
            opsDir: member.opsDir,
            orderId,
            intakeToken,
          })
          if (!verifiedJob) {
            sendJson(res, 403, { error: 'invalid_order_or_token' })
            return
          }
          // Preserve the order's shadow flag so a shadow-era order can never pollute live scoring
          complaintShadow = Boolean(verifiedJob.shadow) || !liveMode
          const dedupKey = `${member.agentId}:${orderId}`
          if (complainedOrders.has(dedupKey)) {
            sendJson(res, 200, { ok: true, idempotent: true, recorded: event })
            return
          }
          complainedOrders.add(dedupKey)
        }

        appendEpisode(member.recordDir, {
          agentId: member.agentId,
          shadow: complaintShadow,
          event,
          ts: new Date().toISOString(),
          offerId: member.offerId,
          source,
          ...(orderId ? { orderId } : {}),
          ...(reason ? { reason } : {}),
        })
        sendJson(res, 202, { ok: true, recorded: event })
        return
      }

      // POST /beings/:agentId/api/commerce/checkout
      if (method === 'POST' && subRoute === 'checkout') {
        if (liveMode) {
          sendJson(res, 503, { error: 'live_rail_not_configured' })
          return
        }
        const parsed = await readRequestBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error })
          return
        }
        if (siblingDoorState(member) !== 'open') {
          sendJson(res, 409, { error: 'orders_closed' })
          return
        }
        const offerId = String(parsed.body.offerId ?? '').trim()
        if (!SAFE_SLUG_RE.test(offerId) || UNSAFE_KEYS.has(offerId)) {
          sendJson(res, 400, { error: 'invalid_offer_id' })
          return
        }
        const source = parsed.body.source ? String(parsed.body.source).trim() : 'direct'
        if (!SAFE_SOURCE_RE.test(source)) {
          sendJson(res, 400, { error: 'invalid_source' })
          return
        }
        const offer = loadActiveOffer(member, offerId)
        if (!offer.ok) {
          sendJson(res, offer.status, { error: offer.error })
          return
        }

        let validatedIntake: BuyerIntakePayload | null = null
        if (parsed.body.intake !== undefined) {
          try {
            validatedIntake = validateIntakePayload(parsed.body.intake)
          } catch (err) {
            sendJson(res, 400, {
              error: 'invalid_intake',
              detail: err instanceof Error ? err.message : String(err),
            })
            return
          }
        }

        const sessionId = `cs_shadow_${crypto.randomBytes(10).toString('hex')}`
        const orderId = `ord_${crypto.randomBytes(8).toString('hex')}`
        const intakeToken = crypto.randomBytes(24).toString('hex')
        const createdAtMs = Date.now()
        const createdAt = new Date(createdAtMs).toISOString()

        sessions.set(sessionId, {
          sessionId,
          orderId,
          agentId: member.agentId,
          offerId,
          amountCents: offer.priceCents,
          currency: offer.currency,
          source,
          intakeToken,
          intake: validatedIntake,
          createdAtMs,
          settled: false,
        })

        appendEpisode(member.recordDir, {
          agentId: member.agentId,
          shadow: true,
          event: 'checkout_started',
          ts: createdAt,
          offerId,
          source,
          amountCents: offer.priceCents,
          currency: offer.currency,
        })

        sendJson(res, 200, {
          ok: true,
          shadow: true,
          sessionId,
          orderId,
          intakeToken,
          amountCents: offer.priceCents,
          currency: offer.currency,
          intakePath: `/beings/${member.agentId}/api/commerce/intake/${orderId}`,
        })
        return
      }

      // POST /beings/:agentId/api/commerce/shadow/settle (strictly shadow-mode only)
      if (method === 'POST' && subRoute === 'shadow/settle') {
        if (liveMode) {
          sendJson(res, 403, { error: 'shadow_settle_disabled_in_live_mode' })
          return
        }
        const parsed = await readRequestBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error })
          return
        }
        if (siblingDoorState(member) !== 'open') {
          sendJson(res, 409, { error: 'orders_closed' })
          return
        }
        const sessionId = String(parsed.body.sessionId ?? '').trim()
        const session = sessions.get(sessionId)
        if (!session || session.agentId !== member.agentId) {
          sendJson(res, 404, { error: 'unknown_session' })
          return
        }
        if (session.settled) {
          sendJson(res, 200, { ok: true, idempotent: true, orderId: session.orderId })
          return
        }

        const rawBuyerHash =
          typeof parsed.body.buyerHash === 'string' ? parsed.body.buyerHash.trim().toLowerCase() : ''
        const rawBuyerEmail =
          typeof parsed.body.buyerEmail === 'string' ? parsed.body.buyerEmail.trim().toLowerCase() : ''
        const computedHash =
          rawBuyerHash ||
          (rawBuyerEmail ? crypto.createHash('sha256').update(rawBuyerEmail).digest('hex') : '')

        // Missing buyer identity is unverified (never assumed stranger); only store booleans on disk (no raw email hash)
        const affiliated = Boolean(computedHash && affiliatedSet.has(computedHash))
        const stranger = Boolean(computedHash && !affiliated)

        session.settled = true
        const ts = new Date().toISOString()
        appendEpisode(member.recordDir, {
          agentId: member.agentId,
          shadow: true,
          verifiedBy: 'shadow-simulator',
          event: 'order_settled',
          ts,
          offerId: session.offerId,
          orderId: session.orderId,
          amountCents: session.amountCents,
          currency: session.currency,
          source: session.source,
          stranger,
          affiliated,
        })

        const { job } = enqueueFulfillmentJob({
          recordDir: member.recordDir,
          opsDir: member.opsDir,
          agentId: member.agentId,
          orderId: session.orderId,
          offerId: session.offerId,
          shadow: true,
          intakeToken: session.intakeToken,
          intake: session.intake,
        })

        sendJson(res, 200, {
          ok: true,
          shadow: true,
          orderId: session.orderId,
          stranger,
          affiliated,
          unverified: !computedHash,
          fulfillmentStatus: job.status,
        })
        return
      }

      // POST /beings/:agentId/api/commerce/intake/:orderId
      const intakeMatch = subRoute.match(/^intake\/([a-zA-Z0-9._-]+)$/)
      if (method === 'POST' && intakeMatch) {
        const orderId = intakeMatch[1]
        const parsed = await readRequestBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error })
          return
        }
        const tokenHeader = req.headers['x-intake-token']
        const intakeToken =
          typeof tokenHeader === 'string'
            ? tokenHeader.trim()
            : typeof parsed.body.intakeToken === 'string'
              ? parsed.body.intakeToken.trim()
              : ''
        if (!intakeToken) {
          sendJson(res, 401, { error: 'missing_intake_token' })
          return
        }
        try {
          const updated = submitOrderIntake({
            recordDir: member.recordDir,
            opsDir: member.opsDir,
            orderId,
            intakeToken,
            intake: parsed.body.intake,
          })
          sendJson(res, 200, {
            ok: true,
            orderId: updated.orderId,
            status: updated.status,
            slaDueAt: updated.slaDueAt,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const status = msg.includes('Invalid intake token') ? 403 : msg.includes('not found') ? 404 : 400
          sendJson(res, status, { error: 'intake_rejected', detail: msg })
        }
        return
      }

      sendJson(res, 404, { error: 'not_found' })
    } catch (err) {
      console.error('[cohort-commerce-router] internal error:', err instanceof Error ? err.message : String(err))
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' })
      }
    }
  }
}

export function startCohortCommerceServer(
  opts: CohortRouterOptions & { host?: string; port?: number }
): Promise<{ server: http.Server; url: string; port: number }> {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 0
  const server = http.createServer(createCohortCommerceHandler(opts))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : port
      resolve({ server, url: `http://${host}:${boundPort}`, port: boundPort })
    })
  })
}
