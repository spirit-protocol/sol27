/**
 * Generic HTTP, Auth, CORS, and Rate-Limiting Helpers (`runtime/src/doors/http-helpers.ts`).
 *
 * Uses strictly generic environment variable names:
 *   - `SOL27_ADMIN_TOKEN` (>= 16 chars)
 *   - `SOL27_ROOM_KEY_<UPPER_ROOM_ID>` (>= 8 chars) and `SOL27_STUDIO_KEY` (>= 8 chars)
 * Zero hardcoded person-specific key names.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import type http from 'node:http'
import { isIP } from 'node:net'
import path from 'node:path'
import { ADMIN_TOKEN_MIN_LENGTH, ROOM_KEY_MIN_LENGTH } from '../kernel/config.ts'
import {
  getStudioRoomIds,
  isSafeSlug,
  isStudioRoomForAgent,
  type AgentManifest,
} from '../kernel/protocol.ts'

export function timingSafeEq(a: string, b: string): boolean {
  if (!a || !b) return false
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

export function extractBearer(req: http.IncomingMessage): string {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
  return auth.replace(/^Bearer\s+/i, '').trim()
}

export function verifyAdminAuth(req: http.IncomingMessage): boolean {
  const adminTok = (process.env.SOL27_ADMIN_TOKEN || '').trim()
  if (!adminTok || adminTok.length < ADMIN_TOKEN_MIN_LENGTH) return false
  return timingSafeEq(extractBearer(req), adminTok)
}

export function verifyRoomAuth(room: string, req: http.IncomingMessage, agent?: AgentManifest): boolean {
  const cleanRoom = typeof room === 'string' ? room.trim() : ''
  if (!cleanRoom || !isSafeSlug(cleanRoom)) return false
  if (cleanRoom === 'stranger' || cleanRoom === 'chamber') return false
  if (agent && !isStudioRoomForAgent(cleanRoom, agent)) return false

  const dynamicKeyName = `SOL27_ROOM_KEY_${cleanRoom.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`
  const dynamicExpected = (process.env[dynamicKeyName] || '').trim()
  const studioFallback = cleanRoom === 'studio' ? (process.env.SOL27_STUDIO_KEY || '').trim() : ''
  const candidates = [dynamicExpected, studioFallback].filter((k) => k.length >= ROOM_KEY_MIN_LENGTH)
  if (candidates.length === 0) return false
  const token = extractBearer(req)
  if (!token) return false
  return candidates.some((expected) => timingSafeEq(token, expected))
}

export function verifyAnyRoomKey(req: http.IncomingMessage, agent?: AgentManifest): boolean {
  const rooms = agent ? getStudioRoomIds(agent) : ['studio']
  return rooms.some((r) => verifyRoomAuth(r, req, agent))
}

export function defaultStudioRoomForAgent(agent: AgentManifest): string {
  return agent.personRooms?.[0]?.id ?? 'studio'
}

export function corsHeadersFor(
  req: http.IncomingMessage,
  allowedOrigins: readonly string[]
): Record<string, string> {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
  }
  if (origin && (allowedOrigins.includes('*') || allowedOrigins.includes(origin))) {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
  }
  return headers
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 256 * 1024
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      return { ok: false, status: 413, error: 'payload_too_large' }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return { ok: true, body: {} }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'invalid_json' }
    }
    return { ok: true, body: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
}

/**
 * The address a call comes from. Behind an https front that is the front's own, so when the owner has
 * named that front, its word is taken: the last address in `X-Forwarded-For`, the one it added itself.
 * What stands before that, or comes from anyone else, a caller can make up.
 */
export function callerAddress(req: http.IncomingMessage, trustedFront?: string): string {
  const plain = (address: string) => address.trim().replace(/^::ffff:/i, '')
  const near = plain(req.socket?.remoteAddress || 'unknown')
  if (!trustedFront || near !== plain(trustedFront)) return near
  const said = plain(String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!)
  return isIP(said) ? said : near
}

export class PublicRateLimiter {
  private hits = new Map<string, number[]>()
  private globalHits: number[] = []
  private readonly maxReq: number
  private readonly maxGlobalReq: number
  private readonly windowMs: number
  private readonly maxTrackedIps: number

  constructor(maxReq = 20, windowMs = 10 * 60_000, maxGlobalReq = 120, maxTrackedIps = 4096) {
    this.maxReq = maxReq
    this.windowMs = windowMs
    this.maxGlobalReq = Math.max(maxReq, maxGlobalReq)
    this.maxTrackedIps = Math.max(16, maxTrackedIps)
  }

  get trackedIpCount(): number {
    return this.hits.size
  }

  private prune(cutoff: number): void {
    for (const [key, timestamps] of this.hits) {
      const active = timestamps.filter((t) => t > cutoff)
      if (active.length === 0) {
        this.hits.delete(key)
      } else if (active.length !== timestamps.length) {
        this.hits.set(key, active)
      }
    }
    while (this.hits.size >= this.maxTrackedIps) {
      const oldestKey = this.hits.keys().next().value
      if (oldestKey === undefined) break
      this.hits.delete(oldestKey)
    }
  }

  allow(ip: string, now = Date.now()): { ok: boolean; remaining: number; retryAfterSec: number } {
    const cutoff = now - this.windowMs
    this.globalHits = this.globalHits.filter((t) => t > cutoff)
    if (this.globalHits.length >= this.maxGlobalReq) {
      const retryAfterSec = Math.max(1, Math.ceil((this.globalHits[0] + this.windowMs - now) / 1000))
      return { ok: false, remaining: 0, retryAfterSec }
    }
    if (!this.hits.has(ip) && this.hits.size >= this.maxTrackedIps) {
      this.prune(cutoff)
    }
    const existing = this.hits.get(ip)
    const arr = (existing ?? []).filter((t) => t > cutoff)
    if (arr.length >= this.maxReq) {
      // Refresh LRU order on active key
      this.hits.delete(ip)
      this.hits.set(ip, arr)
      const retryAfterSec = Math.max(1, Math.ceil((arr[0] + this.windowMs - now) / 1000))
      return { ok: false, remaining: 0, retryAfterSec }
    }
    arr.push(now)
    this.hits.delete(ip)
    this.hits.set(ip, arr)
    this.globalHits.push(now)
    return { ok: true, remaining: this.maxReq - arr.length, retryAfterSec: 0 }
  }
}

interface PersistedDailyBudgetState {
  schema: 'sol27.public-daily-budget/1'
  day: string
  calls: number
  tokens: number
}

export class DailyPublicBudget {
  private readonly maxCalls: number
  private readonly maxTokens: number
  private readonly filePath: string | null
  private memState: PersistedDailyBudgetState

  constructor(maxCalls = 200, maxTokens = 200_000, filePath: string | null = null) {
    this.maxCalls = Math.max(1, Math.floor(maxCalls))
    this.maxTokens = Math.max(1, Math.floor(maxTokens))
    this.filePath = filePath
    this.memState = {
      schema: 'sol27.public-daily-budget/1',
      day: '',
      calls: 0,
      tokens: 0,
    }
  }

  private readState(day: string): { ok: true; state: PersistedDailyBudgetState } | { ok: false } {
    if (!this.filePath) {
      if (this.memState.day !== day) {
        this.memState = { schema: 'sol27.public-daily-budget/1', day, calls: 0, tokens: 0 }
      }
      return { ok: true, state: this.memState }
    }
    if (!fs.existsSync(this.filePath)) {
      return { ok: true, state: { schema: 'sol27.public-daily-budget/1', day, calls: 0, tokens: 0 } }
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<string, unknown>
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        parsed.schema !== 'sol27.public-daily-budget/1' ||
        typeof parsed.day !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(parsed.day) ||
        typeof parsed.calls !== 'number' ||
        !Number.isFinite(parsed.calls) ||
        parsed.calls < 0 ||
        typeof parsed.tokens !== 'number' ||
        !Number.isFinite(parsed.tokens) ||
        parsed.tokens < 0
      ) {
        return { ok: false }
      }
      if (parsed.day > day) {
        // A future date in the persisted budget file cannot reset the cap: treat as corrupt and fail closed.
        return { ok: false }
      }
      if (parsed.day < day) {
        return { ok: true, state: { schema: 'sol27.public-daily-budget/1', day, calls: 0, tokens: 0 } }
      }
      return {
        ok: true,
        state: {
          schema: 'sol27.public-daily-budget/1',
          day: parsed.day,
          calls: Math.floor(parsed.calls),
          tokens: Math.floor(parsed.tokens),
        },
      }
    } catch {
      return { ok: false }
    }
  }

  private writeState(state: PersistedDailyBudgetState): void {
    this.memState = state
    if (!this.filePath) return
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, this.filePath)
  }

  /**
   * Atomically check and reserve one call slot BEFORE invoking any model provider.
   * Synchronous single-tick execution prevents concurrent race bypasses without blocking locks.
   * Fails closed if the persisted counter file is unreadable or corrupt.
   */
  reserve(now = Date.now()): { ok: boolean; reason?: 'daily_call_cap' | 'daily_token_cap' | 'corrupt_budget_file' } {
    const day = new Date(now).toISOString().slice(0, 10)
    const loaded = this.readState(day)
    if (!loaded.ok) return { ok: false, reason: 'corrupt_budget_file' }
    const state = loaded.state
    if (state.calls >= this.maxCalls) return { ok: false, reason: 'daily_call_cap' }
    if (state.tokens >= this.maxTokens) return { ok: false, reason: 'daily_token_cap' }
    const next: PersistedDailyBudgetState = {
      schema: 'sol27.public-daily-budget/1',
      day,
      calls: state.calls + 1,
      tokens: state.tokens,
    }
    try {
      this.writeState(next)
    } catch {
      return { ok: false, reason: 'corrupt_budget_file' }
    }
    return { ok: true }
  }

  /** Record tokens consumed by a completed turn (never throws if disk is temporarily unwritable). */
  recordTokens(tokensUsed = 0, now = Date.now()): void {
    if (!Number.isFinite(tokensUsed) || tokensUsed <= 0) return
    const day = new Date(now).toISOString().slice(0, 10)
    const loaded = this.readState(day)
    if (!loaded.ok) return
    const next: PersistedDailyBudgetState = {
      schema: 'sol27.public-daily-budget/1',
      day,
      calls: loaded.state.calls,
      tokens: loaded.state.tokens + Math.floor(tokensUsed),
    }
    try {
      this.writeState(next)
    } catch {
      // Never discard a completed model reply on post-reply write error
    }
  }
}
