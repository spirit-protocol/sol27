#!/usr/bin/env node
/**
 * Open Runtime Brain HTTP Server (`runtime/src/brain-service.ts`, `npm run brain`).
 *
 * Zero external dependencies, manifest-driven, fail-closed:
 *   - Sticky sheltered-gestation gate (`403 sheltered_gestation` on public doors while gestating)
 *   - Liveness: `GET /health`, `GET /healthz`
 *   - Identity proofs (gated during gestation): `GET /.well-known/spirit-mind.json`, `GET /api/spirit-index/passport.json`
 *   - Public doors (rate-limited, gated during gestation): `GET /api/public/opener`, `POST /api/public/chat`
 *   - Private doors (steward room-key or admin bearer auth): `POST /api/owner/chat`, `GET /api/manifest`
 */
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv, RECORD_DIR } from './kernel/config.ts'
import { ProviderCircuitBreaker } from './kernel/failover.ts'
import {
  isAllowedWhileSheltered,
  isShelteredGestation,
  SHELTERED_GESTATION_ERROR,
} from './kernel/gestation.ts'
import { speak, type ChatTurnInput } from './kernel/mind.ts'
import { buildSpiritIndexPassport, buildWellKnownSpiritMind } from './kernel/passport.ts'
import {
  getStudioRoomIds,
  loadAgentManifest,
  loadVenueConfig,
  type AgentManifest,
} from './kernel/protocol.ts'
import { getGitHead } from './kernel/tools.ts'
import { runTurn } from './kernel/turn.ts'
import {
  corsHeadersFor,
  DailyPublicBudget,
  defaultStudioRoomForAgent,
  extractPublicClientIp,
  PublicRateLimiter,
  readJsonBody,
  sendJson,
  verifyAdminAuth,
  verifyAnyRoomKey,
  verifyRoomAuth,
} from './doors/http-helpers.ts'

export interface BrainServiceOptions {
  recordDir?: string
  defaultTrial?: boolean
  publicRateLimit?: number
  publicGlobalRateLimit?: number
  publicDailyMaxCalls?: number
  publicDailyMaxTokens?: number
  speakImpl?: typeof speak
  breaker?: ProviderCircuitBreaker
}

export function createBrainServer(opts: BrainServiceOptions = {}): http.Server {
  const recordDir = path.resolve(opts.recordDir ?? process.env.SOL27_RECORD_DIR ?? RECORD_DIR)
  const defaultTrial = Boolean(opts.defaultTrial)
  const speakImpl = opts.speakImpl ?? speak
  const breaker = opts.breaker ?? new ProviderCircuitBreaker()
  const startedAt = Date.now()

  const perIpLimit = Math.max(1, opts.publicRateLimit ?? (Number(process.env.SOL27_PUBLIC_RATE_LIMIT) || 20))
  const globalLimit = Math.max(
    perIpLimit,
    opts.publicGlobalRateLimit ?? (Number(process.env.SOL27_PUBLIC_GLOBAL_RATE_LIMIT) || 120)
  )
  const publicLimiter = new PublicRateLimiter(perIpLimit, 10 * 60_000, globalLimit)
  const publicDailyBudget = new DailyPublicBudget(
    opts.publicDailyMaxCalls ?? (Number(process.env.SOL27_PUBLIC_DAILY_MAX_CALLS) || 200),
    opts.publicDailyMaxTokens ?? (Number(process.env.SOL27_PUBLIC_DAILY_MAX_TOKENS) || 200_000),
    path.join(recordDir, '.cache', 'public-daily-budget.json')
  )
  let lastShelteredDecision: boolean | null = null

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname

    let agent: AgentManifest | null = null
    let sheltered = false
    try {
      agent = loadAgentManifest(recordDir)
      sheltered = isShelteredGestation(agent)
      lastShelteredDecision = sheltered
    } catch {
      sheltered = lastShelteredDecision ?? true
    }

    const corsOrigins = [
      ...(agent?.corsOrigins ?? []),
      ...(process.env.SOL27_CORS_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ]
    const cors = corsHeadersFor(req, corsOrigins)

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors)
      res.end()
      return
    }

    try {
      // Sticky sheltered-gestation gate: closes all public doors while gestating.
      if (sheltered && !isAllowedWhileSheltered(req.method, pathname)) {
        sendJson(res, 403, SHELTERED_GESTATION_ERROR, cors)
        return
      }

      // Liveness probes
      if (req.method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'sol27-open-runtime' }, cors)
        return
      }
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(
          res,
          200,
          {
            ok: true,
            service: 'sol27-open-runtime',
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          },
          cors
        )
        return
      }

      // Identity & passport proofs (public; blocked above during sheltered gestation)
      if (req.method === 'GET' && pathname === '/.well-known/spirit-mind.json') {
        sendJson(res, 200, buildWellKnownSpiritMind({ recordDir }) as unknown as Record<string, unknown>, cors)
        return
      }
      if (req.method === 'GET' && pathname === '/api/spirit-index/passport.json') {
        sendJson(res, 200, buildSpiritIndexPassport({ recordDir }) as unknown as Record<string, unknown>, cors)
        return
      }

      // Public opener (manifest + venue frontmatter driven)
      if (req.method === 'GET' && pathname === '/api/public/opener') {
        const activeAgent = agent ?? loadAgentManifest(recordDir)
        const venue = loadVenueConfig(recordDir, activeAgent.activeVenue)
        sendJson(
          res,
          200,
          {
            ok: true,
            agentId: activeAgent.agentId,
            displayName: activeAgent.displayName,
            opener: venue.fixedOpener,
            ruling: venue.openerRuling,
          },
          cors
        )
        return
      }

      // Public chat door (rate-limited + persisted atomic pre-call daily budget, unsigned, zero disk writes to record)
      if (req.method === 'POST' && pathname === '/api/public/chat') {
        const gate = publicLimiter.allow(extractPublicClientIp(req))
        if (!gate.ok) {
          sendJson(
            res,
            429,
            { error: 'rate_limited', retryAfterSec: gate.retryAfterSec },
            { ...cors, 'Retry-After': String(gate.retryAfterSec) }
          )
          return
        }
        const parsed = await readJsonBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error }, cors)
          return
        }
        const message = String(parsed.body.message ?? '').trim()
        if (!message) {
          sendJson(res, 400, { error: 'message is required' }, cors)
          return
        }
        // Reserve one daily call slot atomically BEFORE invoking the provider (counts failures & stops concurrent races)
        const budget = publicDailyBudget.reserve()
        if (!budget.ok) {
          sendJson(
            res,
            429,
            { error: 'daily_public_budget_exceeded', reason: budget.reason },
            cors
          )
          return
        }
        const prior = Array.isArray(parsed.body.history)
          ? (parsed.body.history as Array<{ role?: string; text?: string }>)
              .filter((h) => (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string')
              .slice(-12)
              .map((h): ChatTurnInput => ({ role: h.role as 'user' | 'assistant', text: String(h.text).slice(0, 4000) }))
          : []
        const result = await runTurn(
          {
            room: 'stranger',
            history: [...prior, { role: 'user', text: message.slice(0, 4000) }],
            userMessage: message.slice(0, 4000),
            trial: defaultTrial,
            recordDir,
            breaker,
          },
          speakImpl
        )
        const totalTokens = (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0)
        publicDailyBudget.recordTokens(totalTokens)
        sendJson(
          res,
          200,
          {
            ok: true,
            room: 'stranger',
            reply: result.reply,
            modelId: result.modelId,
            durationMs: result.durationMs,
          },
          cors
        )
        return
      }

      // Private steward/owner manifest inspection
      if (req.method === 'GET' && pathname === '/api/manifest') {
        const activeAgent = agent ?? loadAgentManifest(recordDir)
        if (!verifyAdminAuth(req) && !verifyAnyRoomKey(req, activeAgent)) {
          sendJson(res, 401, { error: 'unauthorized' }, cors)
          return
        }
        sendJson(
          res,
          200,
          {
            ok: true,
            agentId: activeAgent.agentId,
            displayName: activeAgent.displayName,
            sheltered,
            rooms: getStudioRoomIds(activeAgent),
            gitHead: getGitHead(recordDir),
          },
          cors
        )
        return
      }

      // Private owner/studio chat (strictly room-key or admin-bearer gated; works during sheltered gestation!)
      if (req.method === 'POST' && (pathname === '/api/owner/chat' || pathname === '/api/studio/chat')) {
        const activeAgent = agent ?? loadAgentManifest(recordDir)
        const parsed = await readJsonBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error }, cors)
          return
        }
        const requestedRoom =
          (typeof parsed.body.room === 'string' && parsed.body.room.trim()) || defaultStudioRoomForAgent(activeAgent)
        if (!verifyAdminAuth(req) && !verifyRoomAuth(requestedRoom, req, activeAgent)) {
          sendJson(res, 401, { error: 'unauthorized' }, cors)
          return
        }
        const message = String(parsed.body.message ?? '').trim()
        if (!message) {
          sendJson(res, 400, { error: 'message is required' }, cors)
          return
        }
        const prior = Array.isArray(parsed.body.history)
          ? (parsed.body.history as Array<{ role?: string; text?: string }>)
              .filter((h) => (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string')
              .slice(-16)
              .map((h): ChatTurnInput => ({ role: h.role as 'user' | 'assistant', text: String(h.text).slice(0, 4000) }))
          : []
        const result = await runTurn(
          {
            room: requestedRoom,
            history: [...prior, { role: 'user', text: message.slice(0, 4000) }],
            userMessage: message.slice(0, 4000),
            modelId: typeof parsed.body.modelId === 'string' ? parsed.body.modelId : undefined,
            trial: typeof parsed.body.trial === 'boolean' ? parsed.body.trial : defaultTrial,
            recordDir,
            breaker,
          },
          speakImpl
        )
        sendJson(
          res,
          200,
          {
            ok: true,
            room: requestedRoom,
            reply: result.reply,
            modelId: result.modelId,
            persisted: result.persisted,
            durationMs: result.durationMs,
          },
          cors
        )
        return
      }

      sendJson(res, 404, { error: 'not_found' }, cors)
    } catch (err) {
      console.error('[sol27-open-runtime] request error:', err)
      sendJson(res, 500, { error: 'internal_error' }, cors)
    }
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv()
  const host = (process.env.SOL27_BRAIN_HOST || '127.0.0.1').trim()
  const port = Number(process.env.SOL27_BRAIN_PORT || process.env.PORT || 2727)
  const recordDir = path.resolve(process.env.SOL27_RECORD_DIR || RECORD_DIR)
  const server = createBrainServer({ recordDir, defaultTrial: process.argv.includes('--trial') })
  server.listen(port, host, () => {
    console.log(`[sol27-open-runtime] listening on http://${host}:${port} (record=${recordDir})`)
  })
}
