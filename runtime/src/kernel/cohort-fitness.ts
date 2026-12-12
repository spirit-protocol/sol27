/**
 * Cohort Darwinian Fitness Evaluator, Right-to-Retire Executor & Gen N+1 Mutator
 * (`runtime/src/kernel/cohort-fitness.ts`).
 *
 * Security & provenance guarantees:
 *   - Shadow rows (`shadow: true`) are excluded from fitness verdicts unless caller explicitly
 *     passes `{ includeShadow: true }` for local dry-runs.
 *   - Only `order_settled` events carrying a verified provenance marker (`verifiedBy` in
 *     `stripe-webhook` | `x402-facilitator`, or `shadow-simulator` when `includeShadow: true`)
 *     AND explicit buyer attribution count as stranger orders; missing identity is unverified,
 *     never assumed stranger.
 *   - Count the first eligible settlement per sibling and nonblank orderId.
 *   - Complaints are deduplicated by `orderId` (unauthenticated/orderless complaints never force
 *     retirement).
 *   - Observation window (`fixed.windowDays`) is enforced before irreversible retirement unless
 *     `force: true` is passed explicitly.
 *   - `retireSibling` is idempotent, uses honest provenance (`written_by: 'steward'`,
 *     `ratified: false`, `status: 'standing'`, `telling: 'stewards'`), preserves the full Git
 *     archive intact, and passes BOTH `verifySpiritRecord` (10/10) and `record/validate.mjs --strict`.
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  COHORT_SCHEMA_VERSION,
  validateCohortManifest,
  type CohortManifest,
  type CohortMemberState,
  type CohortSiblingSpec,
  type CohortState,
} from './cohort.ts'
import { isShelteredGestation, type GestationSignals } from './gestation.ts'
import { resolveOpsDir } from './cohort-fulfillment.ts'
import { buildRecordManifest } from './spirit-record.ts'
import { RIGHT_TO_RETIRE_RULING_ID } from '../../scripts/conceive-being.ts'

export const COHORT_EVAL_SCHEMA_VERSION = 'sol27.cohort-eval/v1' as const

const STRICT_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const LIVE_VERIFIED_PROVIDERS = new Set(['stripe-webhook', 'x402-facilitator'])
const SHADOW_VERIFIED_PROVIDERS = new Set(['stripe-webhook', 'x402-facilitator', 'shadow-simulator'])

const ADJACENT_CHANNELS: Record<string, string> = {
  'x-threads-and-market-discords': 'prediction-newsletters-and-mcp-directory',
  'finance-newsletters-and-reddit': 'investor-discords-and-direct-search',
  'indie-founder-communities': 'accountant-referrals-and-founder-newsletters',
  'freelance-slacks-and-mcp-directory': 'agency-newsletters-and-github-sponsors',
  'longevity-forums-and-newsletters': 'endurance-clubs-and-podcast-feeds',
  'github-and-builder-feeds': 'developer-newsletters-and-mcp-directory',
  'resale-communities-and-local-search': 'estate-liquidator-lists-and-instagram',
  'travel-forums-and-direct-search': 'photography-clubs-and-boutique-host-lists',
}

export interface EpisodeRow {
  schema?: string
  event?: string
  type?: string
  ts?: string
  agentId?: string
  offerId?: string
  orderId?: string
  amountCents?: number
  currency?: string
  stranger?: boolean
  affiliated?: boolean
  shadow?: boolean
  verifiedBy?: string
  buyerHash?: string
  emailHash?: string
  source?: string
  reason?: string
  withinSla?: boolean
}

export interface SiblingFitnessScore {
  agentId: string
  displayName: string
  domain: string
  regulatedNotice: boolean
  offerId: string
  priceCents: number
  currency: string
  spendCapUsd: number
  visits: number
  offerViewed: number
  checkoutStarted: number
  strangerOrders: number
  affiliatedOrders: number
  unverifiedOrdersIgnored: number
  shadowOrdersIgnored: number
  ordersDelivered: number
  slaBreaches: number
  refunds: number
  complaints: number
  strangerGrossCents: number
  strangerRefundedCents: number
  netStrangerCents: number
  computeBurnCents: number
  netMarginCents: number
  conversionRate: number
  complaintRate: number
  verdict: 'promote' | 'survive' | 'retire'
  verdictReason: string
  alreadyRetired: boolean
}

export interface CohortEvaluationReport {
  schemaVersion: typeof COHORT_EVAL_SCHEMA_VERSION
  cohortId: string
  generation: number
  evaluatedAt: string
  windowEndsAt: string
  windowComplete: boolean
  includeShadow: boolean
  affiliatedHashCount: number
  totals: {
    siblings: number
    promoted: number
    survived: number
    toRetire: number
    strangerOrders: number
    affiliatedOrdersIgnored: number
    unverifiedOrdersIgnored: number
    shadowOrdersIgnored: number
    netStrangerCents: number
    computeBurnCents: number
    netMarginCents: number
  }
  siblings: SiblingFitnessScore[]
}

export interface RetireSiblingResult {
  agentId: string
  recordDir: string
  rulingId: string | null
  retiredAt: string
  operatingState: 'archived'
  archivedIntact: true
  alreadyRetired: boolean
}

type MemberRecord = Pick<CohortMemberState, 'status' | 'recordDir'>

function hasOpenDoors(agent: GestationSignals): boolean {
  return !isShelteredGestation(agent) && agent.operatingState === 'live' &&
    agent.publicDoorsEnabled === true && agent.lifecycle?.stage === 'born' &&
    agent.lifecycle.publicDoorsEnabled === true
}

/** Read the current ruling on every request, even if the cohort snapshot is older. */
export function siblingDoorState(member: MemberRecord): 'retired' | 'sheltered' | 'open' | 'unavailable' {
  if (member.status === 'gestating') return 'sheltered'
  try {
    const agent = JSON.parse(fs.readFileSync(path.join(member.recordDir, 'agent.json'), 'utf8'))
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) return 'unavailable'
    if (agent.operatingState === 'gestating' || agent.lifecycle?.stage === 'gestation') return 'sheltered'
    if (agent.operatingState === 'archived' || agent.lifecycle?.stage === 'retired') {
      // Older cohort records have no retiredFrom. Only an explicit launch stamped openedAt.
      const { retiredFrom, openedAt } = agent.lifecycle ?? {}
      const legacyLaunch = retiredFrom === undefined && typeof openedAt === 'string' && Number.isFinite(Date.parse(openedAt))
      return retiredFrom === 'open' || legacyLaunch ? 'retired' : 'unavailable'
    }
    if (member.status !== 'active' && member.status !== 'promoted') return 'unavailable'
    return hasOpenDoors(agent) ? 'open' : 'sheltered'
  } catch {
    // An unreadable record gives no permission to list an archive.
    return 'unavailable'
  }
}

export function isSiblingRetired(member: MemberRecord): boolean {
  const doors = siblingDoorState(member)
  return doors === 'retired' || doors === 'unavailable'
}

export function isSiblingListed(member: MemberRecord): boolean {
  const doors = siblingDoorState(member)
  return doors === 'open' || doors === 'retired'
}

export function loadAffiliatedHashes(filePath?: string | null, inlineHashes?: string[]): Set<string> {
  const out = new Set<string>()
  const addEntry = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    if (SHA256_HEX_RE.test(trimmed)) {
      out.add(trimmed.toLowerCase())
    } else {
      out.add(crypto.createHash('sha256').update(trimmed.toLowerCase()).digest('hex'))
    }
  }
  if (inlineHashes) {
    for (const h of inlineHashes) addEntry(h)
  }
  if (filePath && fs.existsSync(filePath)) {
    const text = fs.readFileSync(filePath, 'utf8')
    for (const line of text.split(/\r?\n/)) addEntry(line)
  }
  return out
}

export function readSiblingEpisodes(recordDir: string): EpisodeRow[] {
  const epPath = path.join(recordDir, 'commerce', 'episodes.jsonl')
  if (!fs.existsSync(epPath)) return []
  const raw = fs.readFileSync(epPath, 'utf8')
  const rows: EpisodeRow[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as EpisodeRow
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed)
      }
    } catch {
      // Ignore malformed trailing lines
    }
  }
  return rows
}

function readComputeBurnCents(recordDir: string, opsDir?: string): number {
  const opsBurnPath = path.join(resolveOpsDir(recordDir, opsDir), 'spend-ledger.json')
  const legacyBurnPath = path.join(recordDir, 'commerce', 'spend-ledger.json')
  const burnPath = fs.existsSync(opsBurnPath) ? opsBurnPath : legacyBurnPath
  if (!fs.existsSync(burnPath)) return 0
  try {
    const data = JSON.parse(fs.readFileSync(burnPath, 'utf8')) as {
      totalBurnCents?: unknown
      totalUsd?: unknown
    }
    if (typeof data.totalBurnCents === 'number' && Number.isFinite(data.totalBurnCents) && data.totalBurnCents >= 0) {
      return Math.round(data.totalBurnCents)
    }
    if (typeof data.totalUsd === 'number' && Number.isFinite(data.totalUsd) && data.totalUsd >= 0) {
      return Math.round(data.totalUsd * 100)
    }
    throw new Error(`Invalid numeric burn fields in ${burnPath}`)
  } catch (err) {
    throw new Error(
      `Fail-closed: unreadable spend-ledger at ${burnPath}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

function assertPathWithin(baseDir: string, candidate: string, label: string): string {
  const baseReal = path.resolve(baseDir)
  const targetReal = path.resolve(candidate)
  if (targetReal !== baseReal && !targetReal.startsWith(baseReal + path.sep)) {
    throw new Error(`${label} escapes cohort boundary: ${candidate}`)
  }
  return targetReal
}

export function loadCohortState(cohortDir: string): CohortState {
  const resolvedRoot = path.resolve(cohortDir)
  const statePath = path.join(resolvedRoot, 'cohort-state.json')
  if (!fs.existsSync(statePath)) {
    throw new Error(`cohort-state.json not found at ${statePath}`)
  }
  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as CohortState
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.siblings)) {
    throw new Error(`Invalid cohort-state.json at ${statePath}`)
  }
  if (typeof parsed.spawnedAt !== 'string' || !Number.isFinite(Date.parse(parsed.spawnedAt))) {
    throw new Error(`Invalid or missing spawnedAt timestamp in ${statePath}`)
  }

  for (const s of parsed.siblings) {
    if (!s || typeof s.agentId !== 'string' || !STRICT_AGENT_ID_RE.test(s.agentId) || UNSAFE_KEYS.has(s.agentId)) {
      throw new Error(`Invalid sibling agentId in cohort-state.json: "${String(s?.agentId)}"`)
    }
    s.recordDir = assertPathWithin(resolvedRoot, s.recordDir, `siblings.${s.agentId}.recordDir`)
    s.sealedDir = assertPathWithin(resolvedRoot, s.sealedDir, `siblings.${s.agentId}.sealedDir`)
    s.keysDir = assertPathWithin(resolvedRoot, s.keysDir, `siblings.${s.agentId}.keysDir`)
    s.opsDir = s.opsDir
      ? assertPathWithin(resolvedRoot, s.opsDir, `siblings.${s.agentId}.opsDir`)
      : assertPathWithin(resolvedRoot, resolveOpsDir(s.recordDir), `siblings.${s.agentId}.opsDir`)
  }
  return parsed
}

function classifyOrderSettlement(
  row: EpisodeRow,
  affiliatedHashes: Set<string>,
  includeShadow: boolean
): 'shadow_ignored' | 'unverified' | 'affiliated' | 'stranger' {
  if (row.shadow === true && !includeShadow) return 'shadow_ignored'

  const allowedProviders = includeShadow ? SHADOW_VERIFIED_PROVIDERS : LIVE_VERIFIED_PROVIDERS
  if (typeof row.verifiedBy !== 'string' || !allowedProviders.has(row.verifiedBy)) {
    return 'unverified'
  }

  if (row.affiliated === true) return 'affiliated'

  const candidateHash = (row.buyerHash ?? row.emailHash ?? '').trim().toLowerCase()
  if (candidateHash) {
    if (affiliatedHashes.has(candidateHash)) return 'affiliated'
    return 'stranger'
  }

  // No hash provided: only count as stranger when explicitly verified as stranger: true;
  // stranger: false without affiliated: true is unverified (never mislabelled as affiliated).
  if (row.stranger === true) return 'stranger'
  return 'unverified'
}

export function evaluateCohort(opts: {
  cohortDir: string
  affiliatedHashesPath?: string | null
  affiliatedHashes?: string[]
  includeShadow?: boolean
  publicOnly?: boolean
  now?: Date
}): CohortEvaluationReport {
  const state = loadCohortState(opts.cohortDir)
  const affiliatedSet = loadAffiliatedHashes(opts.affiliatedHashesPath, opts.affiliatedHashes)
  const includeShadow = Boolean(opts.includeShadow)
  const now = opts.now ?? new Date()

  const spawnedMs = Date.parse(state.spawnedAt)
  const windowDays = state.fixed?.windowDays ?? 7
  const windowEndsMs = Number.isFinite(spawnedMs)
    ? spawnedMs + windowDays * 86_400_000
    : now.getTime()
  const windowEndsAt = new Date(windowEndsMs).toISOString()
  const windowComplete = now.getTime() >= windowEndsMs

  const scores: SiblingFitnessScore[] = []
  let totalStrangerOrders = 0
  let totalAffiliatedOrders = 0
  let totalUnverifiedOrders = 0
  let totalShadowOrders = 0
  let totalNetStrangerCents = 0
  let totalBurnCents = 0

  for (const member of state.siblings) {
    if (opts.publicOnly && !isSiblingListed(member)) continue
    const rows = readSiblingEpisodes(member.recordDir)
    const burnCents = readComputeBurnCents(member.recordDir, member.opsDir)

    let visits = 0
    let offerViewed = 0
    let checkoutStarted = 0
    let strangerOrders = 0
    let affiliatedOrders = 0
    let unverifiedOrdersIgnored = 0
    let shadowOrdersIgnored = 0
    let ordersDelivered = 0
    let slaBreaches = 0
    let refunds = 0
    const settledOrderIds = new Set<string>()
    const countedStrangerOrderIds = new Set<string>()
    const rawComplainedOrderIds = new Set<string>()
    let strangerGrossCents = 0
    let strangerRefundedCents = 0

    for (const row of rows) {
      const kind = String(row.event ?? row.type ?? '').trim()
      const rowMs = typeof row.ts === 'string' ? Date.parse(row.ts) : Number.NaN
      if (kind === 'order_settled' || kind === 'refund') {
        // Fail-closed: undated settlement/refund rows cannot bypass the observation window
        if (!Number.isFinite(rowMs) || rowMs < spawnedMs - 60_000 || rowMs > windowEndsMs) {
          continue
        }
      } else if (Number.isFinite(rowMs) && (rowMs < spawnedMs - 60_000 || rowMs > windowEndsMs)) {
        continue
      }

      const amount =
        typeof row.amountCents === 'number' && Number.isFinite(row.amountCents) && row.amountCents >= 0
          ? Math.round(row.amountCents)
          : member.priceCents

      if (kind === 'visit') visits++
      else if (kind === 'offer_viewed') offerViewed++
      else if (kind === 'checkout_started') checkoutStarted++
      else if (kind === 'complaint') {
        if (row.shadow === true && !includeShadow) continue
        if (typeof row.orderId === 'string' && row.orderId.trim()) {
          rawComplainedOrderIds.add(row.orderId.trim())
        }
      } else if (kind === 'order_delivered') {
        if (row.shadow === true && !includeShadow) continue
        ordersDelivered++
        if (row.withinSla === false) slaBreaches++
      } else if (kind === 'order_settled') {
        const cls = classifyOrderSettlement(row, affiliatedSet, includeShadow)
        if (cls === 'shadow_ignored') {
          shadowOrdersIgnored++
          continue
        }
        const id = typeof row.orderId === 'string' ? row.orderId.trim() : ''
        if (cls === 'unverified' || !id) {
          unverifiedOrdersIgnored++
          continue
        }
        // Reserve an ID only after window, provenance and attribution checks.
        if (settledOrderIds.has(id)) continue
        settledOrderIds.add(id)
        if (cls === 'affiliated') affiliatedOrders++
        else {
          strangerOrders++
          strangerGrossCents += amount
          countedStrangerOrderIds.add(id)
        }
      } else if (kind === 'refund') {
        if (row.shadow === true && !includeShadow) continue
        const cls = classifyOrderSettlement(row, affiliatedSet, includeShadow)
        if (cls === 'stranger') {
          refunds++
          strangerRefundedCents += amount
        } else if (cls === 'affiliated') {
          refunds++
        }
      }
    }

    // Only count complaints that belong to a counted verified stranger order (never shadow/affiliated/unverified orders)
    let complaints = 0
    for (const cid of rawComplainedOrderIds) {
      if (countedStrangerOrderIds.has(cid)) complaints++
    }
    const netStrangerCents = Math.max(0, strangerGrossCents - strangerRefundedCents)
    const netMarginCents = netStrangerCents - burnCents
    const conversionRate = visits > 0 ? Number((strangerOrders / visits).toFixed(4)) : 0
    const complaintRate = strangerOrders > 0 ? Number((complaints / strangerOrders).toFixed(4)) : 0

    const evalRules = state.evaluation
    let verdict: 'promote' | 'survive' | 'retire'
    let verdictReason: string

    if (strangerOrders > 0 && complaintRate > evalRules.maxComplaintRate) {
      verdict = 'retire'
      verdictReason = `complaint rate ${(complaintRate * 100).toFixed(1)}% exceeds cap ${(evalRules.maxComplaintRate * 100).toFixed(1)}%`
    } else if (strangerOrders === 0 && evalRules.retireOnZeroStrangerOrders) {
      verdict = 'retire'
      const notes: string[] = []
      if (affiliatedOrders > 0) notes.push(`${affiliatedOrders} affiliated excluded`)
      if (unverifiedOrdersIgnored > 0) notes.push(`${unverifiedOrdersIgnored} unverified excluded`)
      if (shadowOrdersIgnored > 0) notes.push(`${shadowOrdersIgnored} shadow excluded`)
      verdictReason =
        notes.length > 0
          ? `0 verified stranger orders settled (${notes.join(', ')})`
          : '0 verified stranger orders settled in observation window'
    } else if (strangerOrders < evalRules.minStrangerOrdersToSurvive) {
      verdict = 'retire'
      verdictReason = `${strangerOrders} stranger orders below survival threshold (${evalRules.minStrangerOrdersToSurvive})`
    } else if (netStrangerCents >= evalRules.minNetStrangerCentsToPromote && netMarginCents > 0) {
      verdict = 'promote'
      verdictReason = `${strangerOrders} verified stranger order(s), net $${(netStrangerCents / 100).toFixed(2)}, positive margin $${(netMarginCents / 100).toFixed(2)}`
    } else {
      verdict = 'survive'
      verdictReason = `${strangerOrders} verified stranger order(s) settled; net $${(netStrangerCents / 100).toFixed(2)}`
    }

    totalStrangerOrders += strangerOrders
    totalAffiliatedOrders += affiliatedOrders
    totalUnverifiedOrders += unverifiedOrdersIgnored
    totalShadowOrders += shadowOrdersIgnored
    totalNetStrangerCents += netStrangerCents
    totalBurnCents += burnCents

    scores.push({
      agentId: member.agentId,
      displayName: member.displayName,
      domain: member.domain,
      regulatedNotice: member.regulatedNotice,
      offerId: member.offerId,
      priceCents: member.priceCents,
      currency: member.currency,
      spendCapUsd: member.spendCapUsd,
      visits,
      offerViewed,
      checkoutStarted,
      strangerOrders,
      affiliatedOrders,
      unverifiedOrdersIgnored,
      shadowOrdersIgnored,
      ordersDelivered,
      slaBreaches,
      refunds,
      complaints,
      strangerGrossCents,
      strangerRefundedCents,
      netStrangerCents,
      computeBurnCents: burnCents,
      netMarginCents,
      conversionRate,
      complaintRate,
      verdict,
      verdictReason,
      alreadyRetired: isSiblingRetired(member),
    })
  }

  scores.sort(
    (a, b) =>
      b.netMarginCents - a.netMarginCents ||
      b.netStrangerCents - a.netStrangerCents ||
      b.strangerOrders - a.strangerOrders ||
      a.agentId.localeCompare(b.agentId)
  )

  return {
    schemaVersion: COHORT_EVAL_SCHEMA_VERSION,
    cohortId: state.cohortId,
    generation: state.generation,
    evaluatedAt: now.toISOString(),
    windowEndsAt,
    windowComplete,
    includeShadow,
    affiliatedHashCount: affiliatedSet.size,
    totals: {
      siblings: scores.length,
      promoted: scores.filter((s) => s.verdict === 'promote').length,
      survived: scores.filter((s) => s.verdict === 'survive').length,
      toRetire: scores.filter((s) => s.verdict === 'retire').length,
      strangerOrders: totalStrangerOrders,
      affiliatedOrdersIgnored: totalAffiliatedOrders,
      unverifiedOrdersIgnored: totalUnverifiedOrders,
      shadowOrdersIgnored: totalShadowOrders,
      netStrangerCents: totalNetStrangerCents,
      computeBurnCents: totalBurnCents,
      netMarginCents: totalNetStrangerCents - totalBurnCents,
    },
    siblings: scores,
  }
}

export function retireSibling(opts: {
  recordDir: string
  sealedDir?: string
  reason: string
  cohortId?: string
  now?: Date
}): RetireSiblingResult {
  const recordDir = path.resolve(opts.recordDir)
  const agentPath = path.join(recordDir, 'agent.json')
  if (!fs.existsSync(agentPath)) {
    throw new Error(`agent.json not found at ${agentPath}`)
  }

  const now = opts.now ?? new Date()
  const retiredAt = now.toISOString()
  const dateOnly = retiredAt.slice(0, 10)
  const agent = JSON.parse(fs.readFileSync(agentPath, 'utf8')) as Record<string, unknown>
  const agentId = String(agent.agentId ?? path.basename(recordDir))
  const prevLifecycle =
    agent.lifecycle && typeof agent.lifecycle === 'object' ? (agent.lifecycle as Record<string, unknown>) : {}

  // Idempotent guard: never append duplicate retirement rulings
  if (agent.operatingState === 'archived' || prevLifecycle.stage === 'retired') {
    return {
      agentId,
      recordDir,
      rulingId: null,
      retiredAt: String(prevLifecycle.retiredAt ?? retiredAt),
      operatingState: 'archived',
      archivedIntact: true,
      alreadyRetired: true,
    }
  }

  // Capture visibility before closing both public-door flags for all retirements.
  const retiredFrom = hasOpenDoors(agent) ? 'open' : 'sheltered'
  agent.operatingState = 'archived'
  agent.publicDoorsEnabled = false
  agent.lifecycle = {
    ...prevLifecycle,
    stage: 'retired',
    retiredFrom,
    publicDoorsEnabled: false,
    retiredAt,
    retireReason: opts.reason,
  }
  agent.updatedAt = dateOnly
  fs.writeFileSync(agentPath, JSON.stringify(agent, null, 2) + '\n', 'utf8')

  const touchedRel = ['agent.json', 'rulings/register.jsonl', 'MANIFEST.json']
  const offersPath = path.join(recordDir, 'commerce', 'offers.json')
  if (fs.existsSync(offersPath)) {
    const offersDoc = JSON.parse(fs.readFileSync(offersPath, 'utf8')) as {
      updatedAt?: string
      offers?: Array<Record<string, unknown>>
    }
    offersDoc.updatedAt = dateOnly
    if (Array.isArray(offersDoc.offers)) {
      for (const offer of offersDoc.offers) {
        offer.active = false
      }
    }
    fs.writeFileSync(offersPath, JSON.stringify(offersDoc, null, 2) + '\n', 'utf8')
    touchedRel.push('commerce/offers.json')
  }

  // Honest steward-authored standing retirement ruling (status: 'standing' passes verifySpiritRecord 10/10,
  // and written_by: 'steward' + ratified: false + telling: 'stewards' preserves true provenance & 0 strict warnings).
  const rulingsPath = path.join(recordDir, 'rulings', 'register.jsonl')
  fs.mkdirSync(path.dirname(rulingsPath), { recursive: true })
  const rulingId = `ruling-retire-${dateOnly.replace(/-/g, '')}-${agentId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`
  const rulingText = `Retired under ${RIGHT_TO_RETIRE_RULING_ID}${opts.cohortId ? ` (cohort ${opts.cohortId})` : ''}: ${opts.reason}. Public doors closed; complete archive preserved intact and never deleted.`
  const rulingRow = {
    id: rulingId,
    date: dateOnly,
    decision: rulingText,
    text: rulingText,
    public: false,
    telling: 'stewards',
    ratified: false,
    written_by: 'steward',
    standing: true,
    status: 'standing',
    scope: 'right-to-retire',
    invokes: RIGHT_TO_RETIRE_RULING_ID,
  }
  fs.appendFileSync(rulingsPath, JSON.stringify(rulingRow) + '\n', 'utf8')

  const manifestObj = buildRecordManifest({ recordDir, sealedDir: opts.sealedDir })
  fs.writeFileSync(path.join(recordDir, 'MANIFEST.json'), JSON.stringify(manifestObj, null, 2) + '\n', 'utf8')

  if (fs.existsSync(path.join(recordDir, '.git'))) {
    execFileSync('git', ['-C', recordDir, 'add', '--', ...touchedRel], { stdio: 'pipe' })
    execFileSync('git', ['-C', recordDir, 'commit', '--only', ...touchedRel, '-m', `retire(${agentId}): ${opts.reason}`], {
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'Cohort Evaluator',
        GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'cohort@example.com',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'Cohort Evaluator',
        GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'cohort@example.com',
      },
    })
  }

  return {
    agentId,
    recordDir,
    rulingId,
    retiredAt,
    operatingState: 'archived',
    archivedIntact: true,
    alreadyRetired: false,
  }
}

export function applyCohortRetirements(opts: {
  cohortDir: string
  report: CohortEvaluationReport
  force?: boolean
  now?: Date
}): RetireSiblingResult[] {
  if (!opts.report.windowComplete && !opts.force) {
    throw new Error(
      `Observation window has not ended yet (ends ${opts.report.windowEndsAt}). Wait until window completes or pass --force to retire early.`
    )
  }

  const cohortDir = path.resolve(opts.cohortDir)
  const statePath = path.join(cohortDir, 'cohort-state.json')
  const state = loadCohortState(cohortDir)
  const byId = new Map<string, CohortMemberState>(state.siblings.map((s) => [s.agentId, s]))
  const results: RetireSiblingResult[] = []

  for (const score of opts.report.siblings) {
    const member = byId.get(score.agentId)
    if (!member) continue
    if (score.verdict === 'retire' && !isSiblingRetired(member)) {
      const res = retireSibling({
        recordDir: member.recordDir,
        sealedDir: member.sealedDir,
        reason: score.verdictReason,
        cohortId: state.cohortId,
        now: opts.now,
      })
      member.status = 'retired'
      member.retiredAt = res.retiredAt
      member.retireReason = score.verdictReason
      // Persist after each retirement so a mid-batch failure never duplicates prior retirements
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
      results.push(res)
    } else if (score.verdict === 'promote' && !isSiblingRetired(member)) {
      member.status = 'promoted'
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
    }
  }

  return results
}

function makeChildAgentId(parentId: string, suffix: string, gen: number): string {
  const tag = `-g${gen}-${suffix}`
  const maxBase = Math.max(2, 40 - tag.length)
  const base = parentId.slice(0, maxBase).replace(/-+$/g, '')
  return `${base}${tag}`
}

export function proposeNextGeneration(opts: {
  cohortDir: string
  report: CohortEvaluationReport
  sourceManifestPath?: string
  now?: Date
}): CohortManifest {
  const state = loadCohortState(opts.cohortDir)
  const now = opts.now ?? new Date()
  const dateOnly = now.toISOString().slice(0, 10)
  const nextGen = state.generation + 1
  const nextCohortId = `${state.cohortId.replace(/-g\d+$/, '').replace(/-\d+$/, '')}-${String(nextGen).padStart(2, '0')}`

  const manifestFile = opts.sourceManifestPath ?? state.manifestPath
  if (!manifestFile || manifestFile === '(inline)' || !fs.existsSync(manifestFile)) {
    throw new Error(`Source manifest required to mutate Generation ${nextGen} (not found at ${manifestFile})`)
  }
  const sourceManifest = validateCohortManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8')))
  const sourceById = new Map<string, CohortSiblingSpec>(sourceManifest.siblings.map((s) => [s.agentId, s]))

  const maxWinners = state.evaluation.maxWinnersToMutate ?? 3
  const winners = opts.report.siblings
    .filter((s) => s.verdict === 'promote' || s.verdict === 'survive')
    .slice(0, maxWinners)

  if (winners.length === 0) {
    throw new Error('Cannot propose next generation: zero surviving or promoted siblings in evaluation report')
  }

  const childrenPerWinner = state.evaluation.nextGenChildrenPerWinner ?? 2
  const nextSiblings: CohortSiblingSpec[] = []

  for (const winner of winners) {
    const parent = sourceById.get(winner.agentId)
    if (!parent) continue
    const doubledCap = Number(((parent.spendCapUsd ?? state.fixed.spendCapUsdPerSibling) * 2).toFixed(2))

    const plusPrice = Math.max(100, Math.round((parent.offer.priceCents * 1.3) / 100) * 100)
    nextSiblings.push({
      ...parent,
      agentId: makeChildAgentId(parent.agentId, 'plus', nextGen),
      displayName: `${parent.displayName} Plus`,
      hypothesis: `Gen ${nextGen} price-elasticity mutation (+30% price over ${parent.agentId}, which settled ${winner.strangerOrders} stranger order(s) at $${(parent.offer.priceCents / 100).toFixed(2)}).`,
      spendCapUsd: doubledCap,
      parentAgentId: parent.agentId,
      mutationKind: 'price-up-30pct',
      offer: {
        ...parent.offer,
        offerId: `${parent.offer.offerId}-plus`,
        title: `${parent.offer.title} (Deep Edition)`,
        priceCents: plusPrice,
        active: true,
        metadata: {
          ...(parent.offer.metadata ?? {}),
          parentAgentId: parent.agentId,
          mutationKind: 'price-up-30pct',
        },
      },
    })

    if (childrenPerWinner >= 2) {
      const litePrice = Math.max(100, Math.round((parent.offer.priceCents * 0.75) / 100) * 100)
      const nextChannel = ADJACENT_CHANNELS[parent.distributionChannel] ?? `${parent.distributionChannel}-alt`
      nextSiblings.push({
        ...parent,
        agentId: makeChildAgentId(parent.agentId, 'lite', nextGen),
        displayName: `${parent.displayName} Lite`,
        distributionChannel: nextChannel,
        hypothesis: `Gen ${nextGen} entry-price & adjacent-channel mutation (-25% price on ${nextChannel} from winner ${parent.agentId}).`,
        spendCapUsd: doubledCap,
        parentAgentId: parent.agentId,
        mutationKind: 'price-down-25pct-adjacent-channel',
        offer: {
          ...parent.offer,
          offerId: `${parent.offer.offerId}-lite`,
          title: `${parent.offer.title} (Fast Brief)`,
          priceCents: litePrice,
          active: true,
          metadata: {
            ...(parent.offer.metadata ?? {}),
            parentAgentId: parent.agentId,
            mutationKind: 'price-down-25pct-adjacent-channel',
          },
        },
      })
    }
  }

  const nextManifest: CohortManifest = {
    schemaVersion: COHORT_SCHEMA_VERSION,
    cohortId: nextCohortId,
    generation: nextGen,
    parentCohortId: state.cohortId,
    title: `Generation ${nextGen} — Mutated from ${state.cohortId} winners (${winners.map((w) => w.agentId).join(', ')})`,
    createdAt: dateOnly,
    policyNote: sourceManifest.policyNote,
    consent: {
      ...sourceManifest.consent,
      date: dateOnly,
    },
    fixed: {
      ...state.fixed,
    },
    evaluation: {
      ...state.evaluation,
    },
    siblings: nextSiblings,
  }

  return validateCohortManifest(nextManifest)
}
