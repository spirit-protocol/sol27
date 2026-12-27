#!/usr/bin/env node
/**
 * Open Runtime Brain HTTP Server (`runtime/src/brain-service.ts`, `npm run brain`).
 *
 * No packages (but for the tools of MCP servers, `kernel/mcp.ts`, when its house has any), manifest-driven, fail-closed:
 *   - Sticky sheltered-gestation gate (`403 sheltered_gestation` on public doors while gestating)
 *   - Liveness: `GET /health`, `GET /healthz`; with the admin bearer, `/health` adds the record's state
 *     (`kernel/record-health.ts`: counts, times, true/false; it reports and never gates) and, in a
 *     house, `release`: the `releases/<commit>/` folder this code runs from (else null)
 *   - Identity proofs (gated during gestation): `GET /.well-known/spirit-mind.json`, `GET /api/spirit-index/passport.json`
 *   - Public doors (rate-limited, gated during gestation): `GET /api/public/opener`, `POST /api/public/chat`
 *   - The same public door for other agents, in the Model Context Protocol: `POST /mcp` (`doors/front-door.ts`)
 *   - Private doors (steward room-key or admin bearer auth): `POST /api/owner/chat`, `GET /api/manifest`
 *   - Graceful stop on SIGTERM/SIGINT (`stopBrainServer`, grace from `SOL27_STOP_GRACE_SEC`)
 *   - Practice rhythm clock (`kernel/practice-rhythm.ts`): off unless the record's keeper turned it on
 *   - Dreaming clock (`kernel/dreaming.ts`): off unless the record's keeper turned it on
 *   - The clock of its add-ons' timed jobs (`kernel/addons.ts`), when its house has any
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { isMainModule, mayBeShown, RECORD_DIR } from './kernel/config.ts'
import { ProviderCircuitBreaker } from './kernel/failover.ts'
import { drainGitQueues } from './kernel/git-queue.ts'
import {
  isAllowedWhileSheltered,
  isShelteredGestation,
  SHELTERED_GESTATION_ERROR,
} from './kernel/gestation.ts'
import { HouseError, missingSecrets, releaseOfCode, shellWord, startMcp, startSettings, type StartSettings } from './kernel/house.ts'
import { mayNameModel } from './kernel/compose.ts'
import { closeSharedDb } from './kernel/index.ts'
import { MakerError } from './kernel/makers/index.ts'
import { heardTalk, PUBLIC_LINE_CHARS, signTalk, TOO_LONG, visitorMessage } from './kernel/material.ts'
import { speak, type ChatTurnInput } from './kernel/mind.ts'
import { modelsHealth } from './kernel/models.ts'
import { createPracticeRhythm } from './kernel/practice-rhythm.ts'
import { createRecordHealth, type RecordHealthOptions } from './kernel/record-health.ts'
import {
  getStudioRoomIds,
  loadAgentManifest,
  loadVenueConfig,
  type AgentManifest,
} from './kernel/protocol.ts'
import { alternating } from './kernel/room-talk.ts'
import type { ShownInput } from './kernel/shown.ts'
import { HouseStopped, isStopped } from './kernel/stop.ts'
import { commitLeftoverRoomMemory, getGitHead } from './kernel/tools.ts'
import { runTurn, TurnRefused } from './kernel/turn.ts'
import { createWorkReaderWork } from './kernel/work-ratification.ts'
import {
  callerAddress,
  corsHeadersFor,
  DailyPublicBudget,
  defaultStudioRoomForAgent,
  PublicRateLimiter,
  readJsonBody,
  sendJson,
  verifyAdminAuth,
  verifyAnyRoomKey,
  verifyRoomAuth,
} from './doors/http-helpers.ts'
import { createFrontDoor, NotNow } from './doors/front-door.ts'
import { inPieces, openLink, PAGE_PATH, roomForPage, roomOfKey, sendPage, sendPicture } from './doors/talk.ts'

export interface BrainServiceOptions {
  recordDir?: string
  defaultTrial?: boolean
  trustedFront?: string
  publicRateLimit?: number
  publicGlobalRateLimit?: number
  publicDailyMaxCalls?: number
  publicDailyMaxTokens?: number
  speakImpl?: typeof speak
  breaker?: ProviderCircuitBreaker
  /** Freshness and check of the record state that an authenticated `/health` reports. */
  recordHealth?: RecordHealthOptions
  /**
   * The house release this code runs from (`releases/<commit>/` folder name), reported by an
   * authenticated `/health` so an install can tell the new code is the code answering. Default null.
   */
  release?: string | null
  /** The names of its add-ons, for an authenticated `/health`. */
  addons?: string[]
  /** How its MCP servers do, for an authenticated `/health`. */
  mcp?: { report(): unknown } | null
}

/** Default grace period for a stop: long enough for a chat turn with several tool rounds. */
export const DEFAULT_STOP_GRACE_SEC = 150

/** What the public door says while the house is stopped (`kernel/stop.ts`). */
const RESTING = { error: 'resting', message: 'This agent is resting and is not answering now. Please come back another time.' }

const isPublicDoor = (pathname: string): boolean => pathname.startsWith('/api/public/') || pathname === '/mcp'

/** Seconds a client is told to wait (`Retry-After`) when it reaches a stopping brain. */
const STOPPING_RETRY_AFTER_SEC = 5

/**
 * Time the record commit queue always gets after the requests phase ends (finished or cut), on top
 * of whatever is left of the grace period, so a turn ending near the deadline does not lose its commit.
 * Worst-case stop time is therefore the grace period plus this floor.
 */
export const COMMIT_DRAIN_FLOOR_MS = 5_000

export interface BrainStopOptions {
  /**
   * Time allowed for requests in flight and queued record commits (default `DEFAULT_STOP_GRACE_SEC`).
   * Commits always get at least `COMMIT_DRAIN_FLOOR_MS` more after the requests phase ends.
   */
  graceMs?: number
}

export interface BrainStopResult {
  /** True when every request in flight finished and the record commit queue drained in time. */
  clean: boolean
  /** Requests still in flight at the deadline whose connections were closed. */
  cutRequests: number
  /** True when no record commit was still queued when the stop finished. */
  commitsDrained: boolean
  /** Background runs (a practice rhythm turn, a dreaming run) still in flight at the deadline and aborted. */
  cutRuns: number
}

/**
 * Work the brain runs outside a request (the practice rhythm, dreaming). A stop halts it so nothing new
 * starts, waits for it within the grace period like a request in flight, and cuts it at the deadline.
 */
export interface BrainBackgroundWork {
  halt(): void
  idle(): Promise<void>
  /** Abort what is in flight; returns how many runs were cut. */
  cut(): number
}

interface BrainLifecycle {
  recordDir: string
  stopping: boolean
  inFlight: Set<http.ServerResponse>
  onIdle: (() => void) | null
  stop: Promise<BrainStopResult> | null
  work: Set<BrainBackgroundWork>
}

const lifecycles = new WeakMap<http.Server, BrainLifecycle>()

/** The error's name and message only: never the stack or any attached detail. */
function logRequestError(err: unknown): void {
  const line = err instanceof Error ? `${err.name}: ${err.message}` : 'non-error thrown'
  console.error(`[sol27-open-runtime] request error: ${line.split('\n')[0].slice(0, 300)}`)
}

export function createBrainServer(opts: BrainServiceOptions = {}): http.Server {
  const recordDir = typedPath(opts.recordDir ?? process.env.SOL27_RECORD_DIR ?? RECORD_DIR)
  const defaultTrial = Boolean(opts.defaultTrial)
  const speakImpl = opts.speakImpl ?? speak
  const breaker = opts.breaker ?? new ProviderCircuitBreaker()
  const startedAt = Date.now()
  const release = opts.release ?? null
  const addons = opts.addons ?? []
  const mcp = () => opts.mcp?.report() ?? null

  const trustedFront = opts.trustedFront ?? process.env.SOL27_TRUSTED_FRONT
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
  const life: BrainLifecycle = {
    recordDir,
    stopping: false,
    inFlight: new Set(),
    onIdle: null,
    stop: null,
    work: new Set(),
  }
  // The record mirror for an authenticated `/health`. A stop halts it (killing a check in flight).
  const recordHealth = createRecordHealth(recordDir, opts.recordHealth)
  life.work.add(recordHealth)
  // A second reader of made works runs in the background; a stop waits for it, then cuts it.
  life.work.add(createWorkReaderWork(recordDir))

  /** One turn with a stranger, whichever way they came in, on the day's budget. `lines` is the talk after it. */
  async function strangerTurn(message: string, real: ChatTurnInput[], claimed: ChatTurnInput[] = []) {
    // Reserve one daily call slot atomically BEFORE invoking the provider (counts failures & stops concurrent races)
    const budget = publicDailyBudget.reserve()
    if (!budget.ok) return { refused: budget.reason }
    const spoken: ChatTurnInput = { role: 'user', text: visitorMessage(message, claimed) }
    const result = await runTurn(
      {
        room: 'stranger',
        history: alternating([...real, spoken]),
        userMessage: message,
        trial: defaultTrial,
        recordDir,
        breaker,
        onUsage: (u) => publicDailyBudget.recordTokens(u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens),
      },
      speakImpl
    )
    const lines: ChatTurnInput[] = [...real, { role: 'user', text: message }, { role: 'assistant', text: result.reply }]
    return { result, lines }
  }

  const frontDoor = createFrontDoor({
    recordDir,
    admit(ip) {
      const gate = publicLimiter.allow(ip)
      if (!gate.ok) throw new NotNow(`That was too often. Come back in ${gate.retryAfterSec} seconds.`)
    },
    async talk(message, real) {
      try {
        const turn = await strangerTurn(message, real)
        if ('refused' in turn) throw new NotNow('It has talked with as many strangers today as it can. Come back tomorrow.')
        return { reply: turn.result.reply, lines: turn.lines }
      } catch (err) {
        if (err instanceof NotNow) throw err
        if (err instanceof HouseStopped) throw new NotNow(RESTING.message)
        logRequestError(err)
        throw new NotNow('It could not answer just now. Please try again later.')
      }
    },
  })

  const server = http.createServer((req, res) => {
    // A request is admitted only if it arrived before a stop began; admitted requests run to the end.
    const admitted = !life.stopping
    if (admitted) {
      life.inFlight.add(res)
    } else {
      // Whatever the answer (503, or a gate refusal), close the connection after it.
      res.setHeader('Connection', 'close')
    }
    // In flight until the handler (and the turn it awaits) has finished, not until the socket closes:
    // a client that disconnects mid-turn must not let a stop look clean before the turn's commit.
    void handle(req, res, admitted)
      .catch((err: unknown) => {
        logRequestError(err)
      })
      .finally(() => {
        if (!admitted) return
        life.inFlight.delete(res)
        if (life.stopping && life.inFlight.size === 0) life.onIdle?.()
      })
  })

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, admitted: boolean): Promise<void> {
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
    const answer = inPieces(req, res, pathname, cors)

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

      // Stopping: refuse new work clearly (`/healthz` stays constant; `/health` reports the stop).
      if (!admitted && !(req.method === 'GET' && pathname === '/healthz')) {
        const stoppingHeaders = {
          ...cors,
          'Retry-After': String(STOPPING_RETRY_AFTER_SEC),
          Connection: 'close',
        }
        if (req.method === 'GET' && pathname === '/health') {
          const body: Record<string, unknown> = {
            ok: false,
            service: 'sol27-open-runtime',
            stopping: true,
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          }
          if (verifyAdminAuth(req)) {
            body.release = release
            body.addons = addons
            body.mcp = mcp()
            body.record = recordHealth.report()
            body.models = modelsHealth(recordDir)
          }
          sendJson(res, 503, body, stoppingHeaders)
          return
        }
        sendJson(res, 503, { error: 'stopping', retryAfterSec: STOPPING_RETRY_AFTER_SEC }, stoppingHeaders)
        return
      }

      // Liveness probes
      if (req.method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'sol27-open-runtime' }, cors)
        return
      }
      if (req.method === 'GET' && pathname === '/health') {
        const body: Record<string, unknown> = {
          ok: true,
          service: 'sol27-open-runtime',
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        }
        // Admin only, and a mirror: the record's state never changes the status. A wrong or missing
        // token gets the plain answer above, so existing probes keep working.
        if (verifyAdminAuth(req)) {
          body.release = release
          body.addons = addons
          body.mcp = mcp()
          body.record = recordHealth.report()
          body.models = modelsHealth(recordDir)
        }
        sendJson(res, 200, body, cors)
        return
      }

      // Identity & passport proofs (public; blocked above during sheltered gestation)
      if (req.method === 'GET' && pathname === '/.well-known/spirit-mind.json') {
        sendJson(res, 200, (await import('./kernel/passport.ts')).buildWellKnownSpiritMind({ recordDir }) as unknown as Record<string, unknown>, cors)
        return
      }
      if (req.method === 'GET' && pathname === '/api/spirit-index/passport.json') {
        sendJson(res, 200, (await import('./kernel/passport.ts')).buildSpiritIndexPassport({ recordDir }) as unknown as Record<string, unknown>, cors)
        return
      }

      // In a stopped house the public door rests: no opener, no model call, nothing counted.
      if (isPublicDoor(pathname) && isStopped(recordDir)) {
        sendJson(res, 503, RESTING, cors)
        return
      }

      if (req.method === 'GET' && pathname === PAGE_PATH) {
        sendPage(res)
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
        const gate = publicLimiter.allow(callerAddress(req, trustedFront))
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
        if (message.length > PUBLIC_LINE_CHARS) {
          sendJson(res, 400, { error: 'too_long', message: TOO_LONG }, cors)
          return
        }
        // The visitor's client brings the talk back; only lines under the house's own token are real turns.
        const { real, claimed } = heardTalk('stranger', parsed.body.history, parsed.body.talkToken)
        const turn = await strangerTurn(message, real, claimed)
        if ('refused' in turn) {
          answer.send(429, { error: 'daily_public_budget_exceeded', reason: turn.refused })
          return
        }
        const { result, lines } = turn
        // A model name the record marks private is not named at the public door.
        const named = (id: string | null | undefined) => typeof id === 'string' && mayNameModel(id, true, recordDir)
        const publicSwap = result.swap
          ? {
              reason: result.swap.reason,
              ...(named(result.swap.asked) && named(result.swap.spoke)
                ? { asked: result.swap.asked, spoke: result.swap.spoke }
                : {}),
            }
          : null
        answer.send(200, {
          ok: true,
          room: 'stranger',
          reply: result.reply,
          silent: result.silent,
          talkToken: signTalk('stranger', lines),
          modelId: named(result.modelId) ? result.modelId : null,
          swap: publicSwap,
          durationMs: result.durationMs,
        })
        return
      }

      // The same door for other agents and assistants. A web page may use it only from an allowed origin.
      if (pathname === '/mcp') {
        if (req.headers.origin && !cors['Access-Control-Allow-Origin']) {
          sendJson(res, 403, { error: 'origin_not_allowed' }, cors)
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST' })
          return
        }
        const parsed = await readJsonBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { jsonrpc: '2.0', id: null, error: { code: -32700, message: parsed.error } }, cors)
          return
        }
        const { status, body } = await frontDoor(parsed.body, callerAddress(req, trustedFront))
        if (body) sendJson(res, status, body, cors)
        else res.writeHead(status, cors).end()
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
            stopped: isStopped(recordDir),
          },
          cors
        )
        return
      }

      // The page's way into one private room: its key says which, whatever the request says.
      if ((req.method === 'POST' && pathname === '/talk/enter') || (req.method === 'GET' && pathname === '/talk/room')) {
        const activeAgent = agent ?? loadAgentManifest(recordDir)
        const enters = pathname === '/talk/enter'
        const got = enters ? openLink(req, activeAgent) : roomOfKey('page', req, activeAgent)
        if (!got) sendJson(res, 401, { error: 'unauthorized' }, cors)
        else sendJson(res, 200, enters ? { ok: true, key: got } : roomForPage(recordDir, got, activeAgent), cors)
        return
      }

      if (req.method === 'GET' && pathname === '/talk/picture') {
        const room = roomOfKey('page', req, agent ?? loadAgentManifest(recordDir))
        const picture = room && (await import('./kernel/shown.ts')).fromRoom(recordDir, room, url.searchParams.get('file') ?? '')
        if (!room) sendJson(res, 401, { error: 'unauthorized' }, cors)
        else if (!picture || !picture.mediaType.startsWith('image/')) sendJson(res, 404, { error: 'not_found' }, cors)
        else sendPicture(res, picture)
        return
      }

      // Private owner/studio chat (strictly room-key or admin-bearer gated; works during sheltered gestation!)
      const fromPage = pathname === '/talk/say'
      if (req.method === 'POST' && (fromPage || pathname === '/api/owner/chat' || pathname === '/api/studio/chat')) {
        const activeAgent = agent ?? loadAgentManifest(recordDir)
        const keyed = fromPage ? roomOfKey('page', req, activeAgent) : null
        // Room for four pictures, and only for somebody who holds a key.
        const known = keyed || (!fromPage && (verifyAdminAuth(req) || verifyAnyRoomKey(req, activeAgent)))
        const parsed = await readJsonBody(req, known && mayBeShown() ? 21_000_000 : undefined)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { error: parsed.error }, cors)
          return
        }
        const requestedRoom =
          keyed ?? ((typeof parsed.body.room === 'string' && parsed.body.room.trim()) || defaultStudioRoomForAgent(activeAgent))
        if (fromPage ? !keyed : !verifyAdminAuth(req) && !verifyRoomAuth(requestedRoom, req, activeAgent)) {
          sendJson(res, 401, { error: 'unauthorized' }, cors)
          return
        }
        const message = String(parsed.body.message ?? '').trim()
        if (!message) {
          sendJson(res, 400, { error: 'message is required' }, cors)
          return
        }
        const trial = !fromPage && typeof parsed.body.trial === 'boolean' ? parsed.body.trial : defaultTrial
        // The room keeps its own talk, and `runTurn` reads it there. Only a trial, which keeps nothing, has to send it.
        const prior = trial && !fromPage && Array.isArray(parsed.body.history)
          ? (parsed.body.history as Array<{ role?: string; text?: string }>)
              .filter((h) => (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string')
              .map((h): ChatTurnInput => ({ role: h.role as 'user' | 'assistant', text: String(h.text) }))
          : []
        const result = await runTurn(
          {
            room: requestedRoom,
            history: prior.length > 0 ? [...prior, { role: 'user', text: message }] : undefined,
            userMessage: message,
            pictures: Array.isArray(parsed.body.pictures) ? (parsed.body.pictures as ShownInput[]) : undefined,
            turnId: typeof parsed.body.turnId === 'string' ? parsed.body.turnId : undefined,
            trial,
            recordDir,
            breaker,
            onText: answer.onText,
          },
          speakImpl
        )
        answer.send(200, {
          ok: true,
          room: requestedRoom,
          turnId: result.turnId,
          reply: result.reply,
          silent: result.silent,
          modelId: result.modelId,
          swap: result.swap,
          made: result.made,
          persisted: result.persisted,
          durationMs: result.durationMs,
        })
        return
      }

      sendJson(res, 404, { error: 'not_found' }, cors)
    } catch (err) {
      if (err instanceof TurnRefused) {
        const status = { not_saved: 503, bad_turn_id: 400, turn_id_used: 409, cannot_be_shown: 400 }[err.code]
        answer.send(status, { error: err.code, message: err.message })
        return
      }
      if (err instanceof HouseStopped) {
        // A visitor hears only that it rests; the owner, that the house is stopped and the words are kept.
        answer.send(503, isPublicDoor(url.pathname) ? RESTING : { error: 'stopped', saved: err.saved, turnId: err.turnId, message: err.message })
        return
      }
      logRequestError(err)
      if (res.destroyed || res.writableEnded) return
      if (err instanceof MakerError && err.reason === 'not_configured') {
        answer.send(503, isPublicDoor(url.pathname) ? RESTING : { error: 'no_model', message: err.message })
        return
      }
      answer.send(500, { error: 'internal_error' })
    }
  }
  lifecycles.set(server, life)
  return server
}

/**
 * Count `work` as in flight for `server`'s graceful stop. Attaching to a server that is already
 * stopping halts the work at once.
 */
export function attachBrainWork(server: http.Server, work: BrainBackgroundWork): void {
  const life = lifecycles.get(server)
  if (!life) throw new Error('attachBrainWork: server was not made by createBrainServer')
  life.work.add(work)
  if (life.stopping) work.halt()
}

/**
 * Dreaming, a once-a-minute clock beside the practice rhythm, loads once the record has its switch
 * (`practice/dreaming.json`). It is looked for every minute, so turning it on asks for no restart.
 */
export async function dreamOnceSwitchedOn(server: http.Server, recordDir: string, lookEveryMs = 60_000): Promise<void> {
  let on = false
  const look = async (): Promise<void> => {
    if (on || !fs.existsSync(path.join(recordDir, 'practice', 'dreaming.json'))) return
    on = true
    clearInterval(looking)
    try {
      const dreaming = (await import('./kernel/dreaming.ts')).createDreaming({ recordDir })
      attachBrainWork(server, dreaming)
      dreaming.start()
    } catch (err) {
      console.error(`[sol27-open-runtime] dreaming could not be loaded (${err instanceof Error ? err.name : 'error'}); it is tried again at the next start`)
    }
  }
  const looking = setInterval(look, lookEveryMs).unref()
  await look()
}

/** Resolve `true` if `p` settles before `deadline` (epoch ms), else `false`. */
function settlesBefore(p: Promise<unknown>, deadline: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()))
  })
  return Promise.race([p.then(() => true), expired]).finally(() => clearTimeout(timer))
}

/**
 * Stop a brain server without cutting a request in flight.
 *
 * Stops accepting connections, answers any new request with `503` + `Retry-After` +
 * `Connection: close`, closes idle kept-alive connections, lets admitted requests finish, waits
 * for queued record commits (at least `COMMIT_DRAIN_FLOOR_MS` after the requests phase), then closes the record's index database. Requests still running at
 * the deadline are cut (their connections closed) and the result says so. Calling it again
 * returns the same promise.
 */
export function stopBrainServer(server: http.Server, opts: BrainStopOptions = {}): Promise<BrainStopResult> {
  const life = lifecycles.get(server)
  if (!life) return Promise.reject(new Error('stopBrainServer: server was not made by createBrainServer'))
  if (life.stop) return life.stop
  const graceMs = Math.max(0, opts.graceMs ?? DEFAULT_STOP_GRACE_SEC * 1000)
  life.stop = runStop(server, life, Date.now() + graceMs)
  return life.stop
}

async function runStop(server: http.Server, life: BrainLifecycle, deadline: number): Promise<BrainStopResult> {
  life.stopping = true
  for (const w of life.work) w.halt()
  const closed = new Promise<void>((resolve) => server.close(() => resolve()))
  // Admitted requests close their connection once answered, so kept-alive sockets do not linger.
  for (const res of life.inFlight) {
    if (!res.headersSent) res.setHeader('Connection', 'close')
  }
  server.closeIdleConnections()

  const idle = new Promise<void>((resolve) => {
    life.onIdle = resolve
    if (life.inFlight.size === 0) resolve()
  })
  const workIdle = Promise.all([...life.work].map((w) => w.idle()))
  const requestsFinished = await settlesBefore(Promise.all([idle, workIdle]), deadline)
  const cutRequests = requestsFinished ? 0 : life.inFlight.size
  let cutRuns = 0
  if (!requestsFinished) {
    for (const res of life.inFlight) res.destroy()
    for (const w of life.work) cutRuns += w.cut()
  }

  const commitDeadline = Math.max(deadline, Date.now() + COMMIT_DRAIN_FLOOR_MS)
  // A cut run writes no outcome; give it the commit window to let go of its lock and queue its commit.
  if (cutRuns > 0) await settlesBefore(workIdle, commitDeadline)
  const commitsDrained = await settlesBefore(drainGitQueues(life.recordDir), commitDeadline)
  closeSharedDb(life.recordDir)
  server.closeAllConnections()
  await closed

  return { clean: cutRequests === 0 && cutRuns === 0 && commitsDrained, cutRequests, commitsDrained, cutRuns }
}

/** Parse `SOL27_STOP_GRACE_SEC` (non-negative seconds); anything else falls back to the default. */
export function stopGraceSecFromEnv(raw: string | undefined): number {
  const n = Number((raw ?? '').trim())
  return (raw ?? '').trim() !== '' && Number.isFinite(n) && n >= 0 ? n : DEFAULT_STOP_GRACE_SEC
}

// Not a plain path compare: run through a house's `current` symlink, argv[1] is the link while
// import.meta.url is the real file. `isMainModule` uses import.meta.main, or real paths before Node 24.2.
if (isMainModule(import.meta)) {
  // In a house (`--house=<dir>` or `SOL27_HOUSE`): settings come from house.json and secrets.env only.
  let settings: StartSettings
  try {
    settings = await startSettings(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof HouseError)) throw err
    console.error(`[sol27-open-runtime] ${err.message}`)
    process.exit(2)
  }
  const host = (process.env.SOL27_BRAIN_HOST || '127.0.0.1').trim()
  const port = Number(process.env.SOL27_BRAIN_PORT || process.env.PORT || 2727)
  const recordDir = typedPath(process.env.SOL27_RECORD_DIR || RECORD_DIR)
  const graceSec = stopGraceSecFromEnv(process.env.SOL27_STOP_GRACE_SEC)
  const trial = process.argv.includes('--trial')
  // In a house, which `releases/<commit>/` this code runs from (this file is runtime/src/brain-service.ts).
  const release = settings.mode === 'house' ? releaseOfCode(path.resolve(import.meta.dirname, '..', '..'), settings.house.dir) : null
  const addons = settings.mode === 'house' ? settings.addons : null
  const mcp = trial ? null : await startMcp(settings)
  const server = createBrainServer({ recordDir, defaultTrial: trial, release, addons: addons?.names, mcp })
  // Commit what an earlier process wrote and noted but never committed (a trial brain writes nothing).
  if (!trial) void commitLeftoverRoomMemory(recordDir)
  // The practice rhythm: a once-a-minute clock that does nothing unless the record turns it on.
  // A trial brain writes nothing, so it runs no practice turns.
  const rhythm = trial ? null : createPracticeRhythm({ recordDir })
  if (rhythm) attachBrainWork(server, rhythm)
  // The timed jobs of this agent's own add-ons, if it has any.
  const added = trial ? null : addons?.clock
  if (added) attachBrainWork(server, added)
  server.once('error', (err: NodeJS.ErrnoException) => {
    console.error(`[sol27-open-runtime] ${err.code === 'EADDRINUSE' ? `port ${port} is taken: this agent's brain is running already, or another program is there. If it is another, give this one a port of its own: ${settings.mode === 'house' ? `npm run house -- set port ${port < 65_535 ? port + 1 : 2728} --by="Your Name" --house=${shellWord(settings.house.dir)}` : 'SOL27_BRAIN_PORT=<port>'}` : err.message}`)
    process.exit(2)
  })
  server.listen(port, host, async () => {
    const addr = server.address()
    const boundPort = addr && typeof addr === 'object' ? addr.port : port
    console.log(`[sol27-open-runtime] listening on http://${host}:${boundPort} (record=${recordDir})`)
    if (isStopped(recordDir)) console.log('[sol27-open-runtime] this house is stopped: private messages are saved, nothing answers until npm run resume')
    if (!trial) await dreamOnceSwitchedOn(server, recordDir) // before the keys are looked over: it may need one
    if (settings.mode === 'house') {
      for (const need of missingSecrets(settings.house.dir)) console.error(`[sol27-open-runtime] ${need.name} is not in ${settings.house.dir}/secrets.env: ${need.why} cannot be used until it is, and this is started again`)
    }
    // A turn it begins by itself waits until the MCP servers have answered; a server that hangs is given up.
    const begin = () => (rhythm?.start(), added?.start())
    if (mcp) void mcp.ready.then(begin)
    else begin()
  })

  // Let stdout/stderr flush; a turn cut at the deadline may still hold the event loop, so force exit shortly after.
  const exitSoon = (code: number) => {
    process.exitCode = code
    setTimeout(() => process.exit(code), 500).unref()
  }
  let stopSignal: string | null = null
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopSignal) {
      // Synchronous write: stderr may be a pipe, where an async write would be lost on exit.
      try {
        fs.writeSync(2, `[sol27-open-runtime] second ${signal} during stop: exiting now without waiting\n`)
      } catch {
        // Nothing more to do if stderr is gone
      }
      process.exit(2)
    }
    stopSignal = signal
    console.log(`[sol27-open-runtime] ${signal}: stopping; letting requests in flight finish (grace ${graceSec}s)`)
    stopBrainServer(server, { graceMs: graceSec * 1000 }).then(
      async (result) => {
        await mcp?.close()
        if (result.clean) {
          console.log('[sol27-open-runtime] stopped cleanly')
          exitSoon(0)
          return
        }
        console.error(
          `[sol27-open-runtime] stop was forced after ${graceSec}s: cut ${result.cutRequests} request(s) in flight; ` +
            (result.cutRuns > 0 ? `cut ${result.cutRuns} background run(s) (practice or dreaming), to run again at the next start; ` : '') +
            `record commits ${result.commitsDrained ? 'drained' : 'still queued'}`
        )
        exitSoon(1)
      },
      (err) => {
        console.error('[sol27-open-runtime] stop failed:', err)
        exitSoon(1)
      }
    )
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
}
