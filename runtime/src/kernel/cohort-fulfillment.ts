/**
 * Cohort Buyer Intake & Post-Settlement Fulfillment Queue
 * (`runtime/src/kernel/cohort-fulfillment.ts`).
 *
 * Closes the two core gaps between `order_settled` and buyer delivery:
 *   1. Validated, SSRF-safe buyer intake capture (`validateIntakePayload`)
 *   2. Append-only fulfillment job ledger (`commerce/fulfillment-jobs.jsonl`,
 *      `schema: "sol27.fulfillment-job/1"`, `telling: "stewards"`) plus
 *      `order_delivered` episode logging (`commerce/episodes.jsonl`) with SLA tracking.
 *
 * Security invariants:
 *   - Never writes raw buyer email or credentials into public files.
 *   - Rejects private/loopback/link-local IP literals and non-http(s) URLs in intake URLs (SSRF guard).
 *   - Enforces strict payload size limits and safe object keys (zero prototype pollution).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const FULFILLMENT_JOB_SCHEMA = 'sol27.fulfillment-job/1' as const
export const EPISODE_SCHEMA = 'sol27.episode/1' as const

const MAX_INTAKE_BYTES = 32 * 1024
const MAX_URL_LIST_ITEMS = 50
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ORDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/
const OFFER_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SECRET_RE =
  /(?:sk_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/

export interface BuyerIntakePayload {
  summary?: string
  targetUrl?: string
  referenceUrls?: string[]
  parameters?: Record<string, string>
}

export interface FulfillmentJobRow {
  schema: typeof FULFILLMENT_JOB_SCHEMA
  telling: 'stewards'
  orderId: string
  offerId: string
  status: 'awaiting_intake' | 'queued' | 'delivered' | 'failed'
  createdAt: string
  updatedAt: string
  slaDueAt: string
  intakeTokenHash: string
  intakeReceivedAt: string | null
  intake: BuyerIntakePayload | null
  deliveredAt: string | null
  withinSla: boolean | null
  artifactRef: string | null
  deliveryNote: string | null
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true
  }
  if (h === '::1' || h === '0:0:0:0:0:0:0:1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
    return true
  }
  // IPv4 literal check (loopback 127/8, RFC1918 10/8, 172.16/12, 192.168/16, link-local 169.254/16, 0/8)
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

export function validatePublicHttpUrl(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new Error(`${label} must be a URL string`)
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) throw new Error(`${label} must be 1..2048 characters`)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`${label} is not a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http: or https:`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`)
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(`${label} points to a private, loopback, or link-local host (SSRF blocked)`)
  }
  return parsed.toString()
}

export function validateIntakePayload(raw: unknown): BuyerIntakePayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Intake payload must be a JSON object')
  }
  const serialized = JSON.stringify(raw)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_INTAKE_BYTES) {
    throw new Error(`Intake payload exceeds ${MAX_INTAKE_BYTES} byte cap`)
  }
  if (SECRET_RE.test(serialized)) {
    throw new Error('Intake payload rejected: contains credential or private-key shaped token')
  }

  const input = raw as Record<string, unknown>
  const out: BuyerIntakePayload = {}

  if (input.summary !== undefined) {
    if (typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > 4000) {
      throw new Error('intake.summary must be a non-empty string up to 4000 chars')
    }
    out.summary = input.summary.trim()
  }

  if (input.targetUrl !== undefined) {
    out.targetUrl = validatePublicHttpUrl(input.targetUrl, 'intake.targetUrl')
  }

  if (input.referenceUrls !== undefined) {
    if (!Array.isArray(input.referenceUrls) || input.referenceUrls.length > MAX_URL_LIST_ITEMS) {
      throw new Error(`intake.referenceUrls must be an array of at most ${MAX_URL_LIST_ITEMS} URLs`)
    }
    out.referenceUrls = input.referenceUrls.map((u, idx) =>
      validatePublicHttpUrl(u, `intake.referenceUrls[${idx}]`)
    )
  }

  if (input.parameters !== undefined) {
    if (!input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters)) {
      throw new Error('intake.parameters must be a string key-value map')
    }
    const safeParams: Record<string, string> = {}
    const entries = Object.entries(input.parameters as Record<string, unknown>)
    if (entries.length > 32) throw new Error('intake.parameters may contain at most 32 keys')
    for (const [k, v] of entries) {
      if (UNSAFE_KEYS.has(k) || !/^[a-zA-Z0-9._-]{1,64}$/.test(k)) {
        throw new Error(`Invalid intake.parameters key "${k}"`)
      }
      if (typeof v !== 'string' || v.length > 1000) {
        throw new Error(`intake.parameters.${k} must be a string up to 1000 chars`)
      }
      safeParams[k] = v.trim()
    }
    out.parameters = safeParams
  }

  if (!out.summary && !out.targetUrl && !out.referenceUrls?.length && !out.parameters) {
    throw new Error('Intake payload must supply at least one of summary, targetUrl, referenceUrls, or parameters')
  }
  return out
}

export function hashIntakeToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export function fulfillmentJobsPath(recordDir: string): string {
  return path.join(path.resolve(recordDir), 'commerce', 'fulfillment-jobs.jsonl')
}

function appendJobRow(recordDir: string, row: FulfillmentJobRow): void {
  const filePath = fulfillmentJobsPath(recordDir)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.appendFileSync(filePath, JSON.stringify(row) + '\n', 'utf8')
}

export function readLatestFulfillmentJobs(recordDir: string): Map<string, FulfillmentJobRow> {
  const filePath = fulfillmentJobsPath(recordDir)
  const latest = new Map<string, FulfillmentJobRow>()
  if (!fs.existsSync(filePath)) return latest
  const text = fs.readFileSync(filePath, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const row = JSON.parse(trimmed) as FulfillmentJobRow
      if (row && typeof row.orderId === 'string' && ORDER_ID_RE.test(row.orderId)) {
        latest.set(row.orderId, row)
      }
    } catch {
      // Ignore malformed trailing lines
    }
  }
  return latest
}

export function enqueueFulfillmentJob(opts: {
  recordDir: string
  orderId: string
  offerId: string
  intakeToken?: string
  intake?: BuyerIntakePayload | null
  slaHours?: number
  now?: Date
}): { job: FulfillmentJobRow; intakeToken: string } {
  if (!ORDER_ID_RE.test(opts.orderId)) throw new Error(`Invalid orderId "${opts.orderId}"`)
  if (!OFFER_ID_RE.test(opts.offerId)) throw new Error(`Invalid offerId "${opts.offerId}"`)

  const existing = readLatestFulfillmentJobs(opts.recordDir).get(opts.orderId)
  const intakeToken = opts.intakeToken ?? crypto.randomBytes(24).toString('hex')
  if (existing) {
    return { job: existing, intakeToken }
  }

  const now = opts.now ?? new Date()
  const slaHours = opts.slaHours ?? 24
  const validatedIntake = opts.intake ? validateIntakePayload(opts.intake) : null
  const isoNow = now.toISOString()
  const slaDueAt = new Date(now.getTime() + slaHours * 3600 * 1000).toISOString()

  const row: FulfillmentJobRow = {
    schema: FULFILLMENT_JOB_SCHEMA,
    telling: 'stewards',
    orderId: opts.orderId,
    offerId: opts.offerId,
    status: validatedIntake ? 'queued' : 'awaiting_intake',
    createdAt: isoNow,
    updatedAt: isoNow,
    slaDueAt,
    intakeTokenHash: hashIntakeToken(intakeToken),
    intakeReceivedAt: validatedIntake ? isoNow : null,
    intake: validatedIntake,
    deliveredAt: null,
    withinSla: null,
    artifactRef: null,
    deliveryNote: null,
  }

  appendJobRow(opts.recordDir, row)
  return { job: row, intakeToken }
}

export function submitOrderIntake(opts: {
  recordDir: string
  orderId: string
  intakeToken: string
  intake: unknown
  now?: Date
}): FulfillmentJobRow {
  const latest = readLatestFulfillmentJobs(opts.recordDir).get(opts.orderId)
  if (!latest) throw new Error(`Order "${opts.orderId}" not found in fulfillment queue`)

  const expectedBuf = Buffer.from(latest.intakeTokenHash, 'hex')
  const actualBuf = Buffer.from(hashIntakeToken(opts.intakeToken), 'hex')
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error('Invalid intake token')
  }
  if (latest.status === 'delivered') {
    throw new Error(`Order "${opts.orderId}" is already delivered`)
  }

  const validated = validateIntakePayload(opts.intake)
  const isoNow = (opts.now ?? new Date()).toISOString()
  const updated: FulfillmentJobRow = {
    ...latest,
    status: 'queued',
    updatedAt: isoNow,
    intakeReceivedAt: isoNow,
    intake: validated,
  }
  appendJobRow(opts.recordDir, updated)
  return updated
}

export function completeFulfillmentJob(opts: {
  recordDir: string
  orderId: string
  artifactRef: string
  deliveryNote?: string
  now?: Date
}): FulfillmentJobRow {
  const latest = readLatestFulfillmentJobs(opts.recordDir).get(opts.orderId)
  if (!latest) throw new Error(`Order "${opts.orderId}" not found in fulfillment queue`)
  if (!opts.artifactRef.trim() || opts.artifactRef.length > 512) {
    throw new Error('artifactRef must be a non-empty string up to 512 chars')
  }

  const now = opts.now ?? new Date()
  const isoNow = now.toISOString()
  const withinSla = now.getTime() <= Date.parse(latest.slaDueAt)

  const delivered: FulfillmentJobRow = {
    ...latest,
    status: 'delivered',
    updatedAt: isoNow,
    deliveredAt: isoNow,
    withinSla,
    artifactRef: opts.artifactRef.trim(),
    deliveryNote: opts.deliveryNote?.trim() ?? null,
  }
  appendJobRow(opts.recordDir, delivered)

  // Append counts-only `order_delivered` episode to commerce/episodes.jsonl (zero buyer PII)
  const episodesPath = path.join(path.resolve(opts.recordDir), 'commerce', 'episodes.jsonl')
  fs.mkdirSync(path.dirname(episodesPath), { recursive: true })
  const episode = {
    schema: EPISODE_SCHEMA,
    telling: 'stewards',
    event: 'order_delivered',
    ts: isoNow,
    offerId: latest.offerId,
    orderId: latest.orderId,
    withinSla,
  }
  fs.appendFileSync(episodesPath, JSON.stringify(episode) + '\n', 'utf8')
  return delivered
}

export function summarizeFulfillmentQueue(recordDir: string): {
  total: number
  awaitingIntake: number
  queued: number
  delivered: number
  failed: number
  slaBreaches: number
} {
  const jobs = [...readLatestFulfillmentJobs(recordDir).values()]
  return {
    total: jobs.length,
    awaitingIntake: jobs.filter((j) => j.status === 'awaiting_intake').length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    delivered: jobs.filter((j) => j.status === 'delivered').length,
    failed: jobs.filter((j) => j.status === 'failed').length,
    slaBreaches: jobs.filter((j) => j.withinSla === false).length,
  }
}
