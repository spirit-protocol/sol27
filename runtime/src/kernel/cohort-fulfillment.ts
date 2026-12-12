/**
 * Cohort Buyer Intake & Post-Settlement Fulfillment Queue
 * (`runtime/src/kernel/cohort-fulfillment.ts`).
 *
 * Operational buyer state (`fulfillment-jobs.jsonl`, `deliverables/`) lives in a
 * stewards-only sibling directory (`opsDir`, e.g. `<out>/<agentId>-ops/`) strictly OUTSIDE
 * the public Git `recordDir`, so buyer intake briefs are never hashed into `MANIFEST.json`
 * or accidentally committed to public repositories.
 *
 * Security invariants:
 *   - Uses `net.isIP()` + `net.BlockList` covering all private, loopback, link-local,
 *     multicast, reserved, IPv4-mapped IPv6, and NAT64 prefixes without false-positiving
 *     public domains like `fcbarcelona.com` or `fdic.gov`.
 *   - NOTE ON DNS REBINDING: `validatePublicHttpUrl` performs static URL/IP validation only.
 *     Any pluggable generator that actually fetches buyer-supplied URLs MUST also verify
 *     resolved IPs at socket connect time using `isBlockedIpAddress` inside a custom DNS lookup.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

export const FULFILLMENT_JOB_SCHEMA = 'sol27.fulfillment-job/1' as const
export const EPISODE_SCHEMA = 'sol27.episode/1' as const

const MAX_INTAKE_BYTES = 32 * 1024
const MAX_URL_LIST_ITEMS = 50
const MAX_SLA_HOURS = 720
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ORDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/
const OFFER_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SECRET_RE =
  /(?:sk_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/

const v4 = (a: number, b: number, c: number, d: number): string => `${a}.${b}.${c}.${d}`
const BLOCKED_NETS = new net.BlockList()
// Special-use / private IPv4 ranges (RFC 6890 / RFC 1918 / RFC 6598 / multicast / broadcast)
for (const [octets, prefix] of [
  [[0, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[127, 0, 0, 0], 8],
  [[169, 254, 0, 0], 16],
  [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 168, 0, 0], 16],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 4],
  [[240, 0, 0, 0], 4],
] as const) {
  BLOCKED_NETS.addSubnet(v4(octets[0], octets[1], octets[2], octets[3]), prefix, 'ipv4')
}
BLOCKED_NETS.addAddress(v4(255, 255, 255, 255), 'ipv4')
// Special-use / private / mapped / NAT64 IPv6 ranges
BLOCKED_NETS.addAddress('::', 'ipv6')
BLOCKED_NETS.addAddress('::1', 'ipv6')
BLOCKED_NETS.addSubnet('::', 96, 'ipv6') // IPv4-compatible IPv6
BLOCKED_NETS.addSubnet('::ffff:0:0', 96, 'ipv6') // IPv4-mapped IPv6
BLOCKED_NETS.addSubnet('64:ff9b::', 96, 'ipv6') // NAT64 well-known prefix
BLOCKED_NETS.addSubnet('64:ff9b:1::', 48, 'ipv6') // NAT64 local-use prefix
BLOCKED_NETS.addSubnet('100::', 64, 'ipv6') // Discard prefix
BLOCKED_NETS.addSubnet('2001::', 32, 'ipv6') // Teredo tunneling (embeds IPv4)
BLOCKED_NETS.addSubnet('2001:db8::', 32, 'ipv6') // Documentation
BLOCKED_NETS.addSubnet('2002::', 16, 'ipv6') // 6to4 tunneling (embeds IPv4)
BLOCKED_NETS.addSubnet('fc00::', 7, 'ipv6') // Unique local (fc00::/7, includes fd00::/8)
BLOCKED_NETS.addSubnet('fe80::', 10, 'ipv6') // Link-local
BLOCKED_NETS.addSubnet('fec0::', 10, 'ipv6') // Deprecated site-local
BLOCKED_NETS.addSubnet('ff00::', 8, 'ipv6') // Multicast

export interface BuyerIntakePayload {
  summary?: string
  targetUrl?: string
  referenceUrls?: string[]
  parameters?: Record<string, string>
}

export interface FulfillmentJobRow {
  schema: typeof FULFILLMENT_JOB_SCHEMA
  telling: 'stewards'
  agentId: string
  orderId: string
  offerId: string
  shadow: boolean
  status: 'awaiting_intake' | 'queued' | 'delivered' | 'failed'
  slaHours: number
  createdAt: string
  updatedAt: string
  slaDueAt: string | null
  intakeTokenHash: string
  intakeReceivedAt: string | null
  intake: BuyerIntakePayload | null
  deliveredAt: string | null
  withinSla: boolean | null
  artifactRef: string | null
  deliveryNote: string | null
}

/**
 * Checks whether a literal IPv4 or IPv6 address falls in any private, loopback,
 * link-local, multicast, NAT64, or mapped special-use range.
 * Use this both in URL validation and inside custom DNS lookup callbacks before connecting.
 */
export function isBlockedIpAddress(ipRaw: string): boolean {
  const clean = ipRaw.trim().replace(/^\[|\]$/g, '').split('%')[0]
  const ver = net.isIP(clean)
  if (ver === 4) return BLOCKED_NETS.check(clean, 'ipv4')
  if (ver === 6) return BLOCKED_NETS.check(clean, 'ipv6')
  return false
}

function isBlockedHostname(hostname: string): boolean {
  // Strip IPv6 brackets and trailing DNS root dots (e.g. "localhost.")
  const stripped = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!stripped) return true

  const ipVer = net.isIP(stripped.split('%')[0])
  if (ipVer !== 0) {
    return isBlockedIpAddress(stripped)
  }

  // Domain-name checks (never match IPv6 prefixes like fc/fd against hostnames such as fcbarcelona.com or fdic.gov)
  if (
    stripped === 'localhost' ||
    stripped.endsWith('.localhost') ||
    stripped.endsWith('.local') ||
    stripped.endsWith('.internal') ||
    stripped.endsWith('.nip.io') ||
    stripped.endsWith('.sslip.io') ||
    stripped.endsWith('.xip.io')
  ) {
    return true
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
  if (isBlockedHostname(parsed.hostname)) {
    throw new Error(`${label} points to a private, loopback, link-local, or special-use host (SSRF blocked)`)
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
    throw new Error('Intake payload rejected: contains secret or private-key shaped token')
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

export function resolveOpsDir(recordDir: string, opsDir?: string): string {
  if (opsDir) return path.resolve(opsDir)
  const resolved = path.resolve(recordDir)
  const base = path.basename(resolved)
  const siblingName = base.endsWith('-record') ? `${base.slice(0, -7)}-ops` : `${base}-ops`
  return path.join(path.dirname(resolved), siblingName)
}

export function fulfillmentJobsPath(recordDir: string, opsDir?: string): string {
  return path.join(resolveOpsDir(recordDir, opsDir), 'fulfillment-jobs.jsonl')
}

function appendJobRow(recordDir: string, row: FulfillmentJobRow, opsDir?: string): void {
  const filePath = fulfillmentJobsPath(recordDir, opsDir)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.appendFileSync(filePath, JSON.stringify(row) + '\n', 'utf8')
}

export function readLatestFulfillmentJobs(recordDir: string, opsDir?: string): Map<string, FulfillmentJobRow> {
  const filePath = fulfillmentJobsPath(recordDir, opsDir)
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

export function verifyOrderIntakeToken(opts: {
  recordDir: string
  opsDir?: string
  orderId: string
  intakeToken: string
}): FulfillmentJobRow | null {
  const latest = readLatestFulfillmentJobs(opts.recordDir, opts.opsDir).get(opts.orderId)
  if (!latest || !opts.intakeToken) return null
  const expectedBuf = Buffer.from(latest.intakeTokenHash, 'hex')
  const actualBuf = Buffer.from(hashIntakeToken(opts.intakeToken), 'hex')
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return null
  }
  return latest
}

function readAgentIdFromRecord(recordDir: string): string {
  try {
    const agent = JSON.parse(fs.readFileSync(path.join(recordDir, 'agent.json'), 'utf8')) as { agentId?: string }
    if (typeof agent.agentId === 'string' && agent.agentId.trim()) return agent.agentId.trim()
  } catch {
    // fallback
  }
  return path.basename(recordDir).replace(/-record$/, '')
}

export function enqueueFulfillmentJob(opts: {
  recordDir: string
  opsDir?: string
  agentId?: string
  orderId: string
  offerId: string
  shadow?: boolean
  intakeToken?: string
  intake?: BuyerIntakePayload | null
  slaHours?: number
  now?: Date
}): { job: FulfillmentJobRow; intakeToken: string | null; existed: boolean } {
  if (!ORDER_ID_RE.test(opts.orderId)) throw new Error(`Invalid orderId "${opts.orderId}"`)
  if (!OFFER_ID_RE.test(opts.offerId)) throw new Error(`Invalid offerId "${opts.offerId}"`)

  const slaHours = opts.slaHours ?? 24
  if (typeof slaHours !== 'number' || !Number.isFinite(slaHours) || slaHours <= 0 || slaHours > MAX_SLA_HOURS) {
    throw new Error(`slaHours must be a finite number between 1 and ${MAX_SLA_HOURS}`)
  }

  const existing = readLatestFulfillmentJobs(opts.recordDir, opts.opsDir).get(opts.orderId)
  if (existing) {
    // Never return a fresh mismatched random token for an already-existing job
    return { job: existing, intakeToken: null, existed: true }
  }

  const intakeToken = opts.intakeToken ?? crypto.randomBytes(24).toString('hex')
  const now = opts.now ?? new Date()
  const validatedIntake = opts.intake ? validateIntakePayload(opts.intake) : null
  const isoNow = now.toISOString()
  // SLA clock starts once buyer intake is received
  const slaDueAt = validatedIntake ? new Date(now.getTime() + slaHours * 3600 * 1000).toISOString() : null

  const row: FulfillmentJobRow = {
    schema: FULFILLMENT_JOB_SCHEMA,
    telling: 'stewards',
    agentId: opts.agentId ?? readAgentIdFromRecord(opts.recordDir),
    orderId: opts.orderId,
    offerId: opts.offerId,
    shadow: Boolean(opts.shadow),
    status: validatedIntake ? 'queued' : 'awaiting_intake',
    slaHours,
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

  appendJobRow(opts.recordDir, row, opts.opsDir)
  return { job: row, intakeToken, existed: false }
}

export function submitOrderIntake(opts: {
  recordDir: string
  opsDir?: string
  orderId: string
  intakeToken: string
  intake: unknown
  now?: Date
}): FulfillmentJobRow {
  const latest = readLatestFulfillmentJobs(opts.recordDir, opts.opsDir).get(opts.orderId)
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
  const now = opts.now ?? new Date()
  const isoNow = now.toISOString()
  const slaDueAt = new Date(now.getTime() + (latest.slaHours || 24) * 3600 * 1000).toISOString()
  const updated: FulfillmentJobRow = {
    ...latest,
    status: 'queued',
    updatedAt: isoNow,
    intakeReceivedAt: isoNow,
    slaDueAt,
    intake: validated,
  }
  appendJobRow(opts.recordDir, updated, opts.opsDir)
  return updated
}

export function completeFulfillmentJob(opts: {
  recordDir: string
  opsDir?: string
  orderId: string
  artifactRef: string
  deliveryNote?: string
  now?: Date
}): { job: FulfillmentJobRow; alreadyDelivered: boolean } {
  const latest = readLatestFulfillmentJobs(opts.recordDir, opts.opsDir).get(opts.orderId)
  if (!latest) throw new Error(`Order "${opts.orderId}" not found in fulfillment queue`)
  if (latest.status === 'delivered') {
    // Idempotent: never duplicate order_delivered episodes
    return { job: latest, alreadyDelivered: true }
  }
  if (latest.status !== 'queued') {
    throw new Error(`Cannot complete order "${opts.orderId}" in status "${latest.status}" (must be "queued")`)
  }
  if (!opts.artifactRef.trim() || opts.artifactRef.length > 512) {
    throw new Error('artifactRef must be a non-empty string up to 512 chars')
  }

  const now = opts.now ?? new Date()
  const isoNow = now.toISOString()
  const withinSla = latest.slaDueAt ? now.getTime() <= Date.parse(latest.slaDueAt) : true

  const delivered: FulfillmentJobRow = {
    ...latest,
    status: 'delivered',
    updatedAt: isoNow,
    deliveredAt: isoNow,
    withinSla,
    artifactRef: opts.artifactRef.trim(),
    deliveryNote: opts.deliveryNote?.trim() ?? null,
  }
  appendJobRow(opts.recordDir, delivered, opts.opsDir)

  // Append counts-only `order_delivered` episode to commerce/episodes.jsonl (zero buyer PII)
  const episodesPath = path.join(path.resolve(opts.recordDir), 'commerce', 'episodes.jsonl')
  fs.mkdirSync(path.dirname(episodesPath), { recursive: true })
  const episode = {
    schema: EPISODE_SCHEMA,
    telling: 'stewards',
    agentId: latest.agentId,
    shadow: Boolean(latest.shadow),
    event: 'order_delivered',
    ts: isoNow,
    offerId: latest.offerId,
    orderId: latest.orderId,
    withinSla,
  }
  fs.appendFileSync(episodesPath, JSON.stringify(episode) + '\n', 'utf8')
  return { job: delivered, alreadyDelivered: false }
}

export function summarizeFulfillmentQueue(
  recordDir: string,
  opsDir?: string,
  now: Date = new Date()
): {
  total: number
  awaitingIntake: number
  queued: number
  delivered: number
  failed: number
  slaBreaches: number
  overdueQueued: number
} {
  const jobs = [...readLatestFulfillmentJobs(recordDir, opsDir).values()]
  const nowMs = now.getTime()
  const overdueQueued = jobs.filter(
    (j) => j.status === 'queued' && j.slaDueAt !== null && Date.parse(j.slaDueAt) < nowMs
  ).length
  return {
    total: jobs.length,
    awaitingIntake: jobs.filter((j) => j.status === 'awaiting_intake').length,
    queued: jobs.filter((j) => j.status === 'queued').length,
    delivered: jobs.filter((j) => j.status === 'delivered').length,
    failed: jobs.filter((j) => j.status === 'failed').length,
    slaBreaches: jobs.filter((j) => j.withinSla === false).length + overdueQueued,
    overdueQueued,
  }
}
