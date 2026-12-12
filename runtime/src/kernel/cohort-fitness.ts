/**
 * Cohort Darwinian Fitness Evaluator, Right-to-Retire Executor & Gen N+1 Mutator
 * (`runtime/src/kernel/cohort-fitness.ts`).
 *
 * Measures real economic viability from append-only `commerce/episodes.jsonl` (`sol27.episode/1`)
 * and verified compute burn — filtering out affiliated/steward/friend hashes so ONLY
 * stranger dollars settled count toward survival and promotion.
 *
 * Right to Retire (`ruling-0001-right-to-retire`):
 *   - Retiring a sibling NEVER deletes its record or history.
 *   - Appends an immutable retirement ruling, sets `operatingState: 'archived'`,
 *     `publicDoorsEnabled: false`, `lifecycle.stage: 'retired'`,
 *     `lifecycle.publicDoorsEnabled: false`, and `lifecycle.retiredAt`, then reseals
 *     `MANIFEST.json` and commits via `git commit --only`.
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
import { buildRecordManifest } from './spirit-record.ts'
import { RIGHT_TO_RETIRE_RULING_ID } from '../../scripts/conceive-being.ts'

export const COHORT_EVAL_SCHEMA_VERSION = 'sol27.cohort-eval/v1' as const

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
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
  amountCents?: number
  currency?: string
  stranger?: boolean
  affiliated?: boolean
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
  affiliatedHashCount: number
  totals: {
    siblings: number
    promoted: number
    survived: number
    toRetire: number
    strangerOrders: number
    affiliatedOrdersIgnored: number
    netStrangerCents: number
    computeBurnCents: number
    netMarginCents: number
  }
  siblings: SiblingFitnessScore[]
}

export interface RetireSiblingResult {
  agentId: string
  recordDir: string
  rulingId: string
  retiredAt: string
  operatingState: 'archived'
  archivedIntact: true
}

export function loadAffiliatedHashes(filePath?: string | null, inlineHashes?: string[]): Set<string> {
  const out = new Set<string>()
  const addEntry = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) return
    if (SHA256_HEX_RE.test(trimmed)) {
      out.add(trimmed.toLowerCase())
    } else {
      // Hash raw identifier/email deterministically so plain text is never stored in reports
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
      // Ignore malformed trailing lines rather than crashing cohort evaluation
    }
  }
  return rows
}

function readComputeBurnCents(recordDir: string): number {
  const burnPath = path.join(recordDir, 'commerce', 'spend-ledger.json')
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
    // Fail-closed: corrupt spend-ledger reports non-zero sentinel cap? Treat unreadable numeric fields as 0 only if absent, else throw.
    throw new Error(`Invalid numeric burn fields in ${burnPath}`)
  } catch (err) {
    throw new Error(
      `Fail-closed: unreadable spend-ledger at ${burnPath}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

function isRowAffiliated(row: EpisodeRow, affiliatedHashes: Set<string>): boolean {
  if (row.affiliated === true || row.stranger === false) return true
  const candidateHash = (row.buyerHash ?? row.emailHash ?? '').trim().toLowerCase()
  if (candidateHash && affiliatedHashes.has(candidateHash)) return true
  return false
}

export function loadCohortState(cohortDir: string): CohortState {
  const statePath = path.join(path.resolve(cohortDir), 'cohort-state.json')
  if (!fs.existsSync(statePath)) {
    throw new Error(`cohort-state.json not found at ${statePath}`)
  }
  return JSON.parse(fs.readFileSync(statePath, 'utf8')) as CohortState
}

export function evaluateCohort(opts: {
  cohortDir: string
  affiliatedHashesPath?: string | null
  affiliatedHashes?: string[]
  now?: Date
}): CohortEvaluationReport {
  const state = loadCohortState(opts.cohortDir)
  const affiliatedSet = loadAffiliatedHashes(opts.affiliatedHashesPath, opts.affiliatedHashes)
  const now = opts.now ?? new Date()

  const scores: SiblingFitnessScore[] = []
  let totalStrangerOrders = 0
  let totalAffiliatedOrders = 0
  let totalNetStrangerCents = 0
  let totalBurnCents = 0

  for (const member of state.siblings) {
    const rows = readSiblingEpisodes(member.recordDir)
    const burnCents = readComputeBurnCents(member.recordDir)

    let visits = 0
    let offerViewed = 0
    let checkoutStarted = 0
    let strangerOrders = 0
    let affiliatedOrders = 0
    let ordersDelivered = 0
    let slaBreaches = 0
    let refunds = 0
    let complaints = 0
    let strangerGrossCents = 0
    let strangerRefundedCents = 0

    for (const row of rows) {
      const kind = String(row.event ?? row.type ?? '').trim()
      const amount =
        typeof row.amountCents === 'number' && Number.isFinite(row.amountCents) && row.amountCents >= 0
          ? Math.round(row.amountCents)
          : member.priceCents
      const affiliated = isRowAffiliated(row, affiliatedSet)

      if (kind === 'visit') visits++
      else if (kind === 'offer_viewed') offerViewed++
      else if (kind === 'checkout_started') checkoutStarted++
      else if (kind === 'complaint') complaints++
      else if (kind === 'order_delivered') {
        ordersDelivered++
        if (row.withinSla === false) slaBreaches++
      } else if (kind === 'order_settled') {
        if (affiliated) {
          affiliatedOrders++
        } else {
          strangerOrders++
          strangerGrossCents += amount
        }
      } else if (kind === 'refund') {
        refunds++
        if (!affiliated) {
          strangerRefundedCents += amount
        }
      }
    }

    const netStrangerCents = Math.max(0, strangerGrossCents - strangerRefundedCents)
    const netMarginCents = netStrangerCents - burnCents
    const conversionRate = visits > 0 ? Number((strangerOrders / visits).toFixed(4)) : 0
    const complaintRate = strangerOrders > 0 ? Number((complaints / strangerOrders).toFixed(4)) : complaints > 0 ? 1 : 0

    const evalRules = state.evaluation
    let verdict: 'promote' | 'survive' | 'retire'
    let verdictReason: string

    if (complaintRate > evalRules.maxComplaintRate && complaints > 0) {
      verdict = 'retire'
      verdictReason = `complaint rate ${(complaintRate * 100).toFixed(1)}% exceeds cap ${(evalRules.maxComplaintRate * 100).toFixed(1)}%`
    } else if (strangerOrders === 0 && evalRules.retireOnZeroStrangerOrders) {
      verdict = 'retire'
      verdictReason =
        affiliatedOrders > 0
          ? `0 stranger orders settled (${affiliatedOrders} affiliated order(s) excluded)`
          : '0 stranger orders settled in observation window'
    } else if (strangerOrders < evalRules.minStrangerOrdersToSurvive) {
      verdict = 'retire'
      verdictReason = `${strangerOrders} stranger orders below survival threshold (${evalRules.minStrangerOrdersToSurvive})`
    } else if (netStrangerCents >= evalRules.minNetStrangerCentsToPromote && netMarginCents > 0) {
      verdict = 'promote'
      verdictReason = `${strangerOrders} stranger order(s), net $${(netStrangerCents / 100).toFixed(2)}, positive margin $${(netMarginCents / 100).toFixed(2)}`
    } else {
      verdict = 'survive'
      verdictReason = `${strangerOrders} stranger order(s) settled; net $${(netStrangerCents / 100).toFixed(2)}`
    }

    totalStrangerOrders += strangerOrders
    totalAffiliatedOrders += affiliatedOrders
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
      alreadyRetired: member.status === 'retired',
    })
  }

  // Deterministic ranking: netMarginCents desc, netStrangerCents desc, strangerOrders desc, agentId asc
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
    affiliatedHashCount: affiliatedSet.size,
    totals: {
      siblings: scores.length,
      promoted: scores.filter((s) => s.verdict === 'promote').length,
      survived: scores.filter((s) => s.verdict === 'survive').length,
      toRetire: scores.filter((s) => s.verdict === 'retire').length,
      strangerOrders: totalStrangerOrders,
      affiliatedOrdersIgnored: totalAffiliatedOrders,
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

  // Schema-valid retirement state: operatingState 'archived' + lifecycle.stage 'retired'
  agent.operatingState = 'archived'
  agent.publicDoorsEnabled = false
  const prevLifecycle =
    agent.lifecycle && typeof agent.lifecycle === 'object' ? (agent.lifecycle as Record<string, unknown>) : {}
  agent.lifecycle = {
    ...prevLifecycle,
    stage: 'retired',
    publicDoorsEnabled: false,
    retiredAt,
    retireReason: opts.reason,
  }
  agent.updatedAt = dateOnly
  fs.writeFileSync(agentPath, JSON.stringify(agent, null, 2) + '\n', 'utf8')

  // Deactivate offers in commerce/offers.json if present (never delete the file)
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

  // Append immutable retirement ruling invoking ruling-0001-right-to-retire
  const rulingsPath = path.join(recordDir, 'rulings', 'register.jsonl')
  fs.mkdirSync(path.dirname(rulingsPath), { recursive: true })
  const rulingId = `ruling-retire-${dateOnly.replace(/-/g, '')}-${agentId.replace(/[^a-z0-9]/gi, '').slice(0, 12)}`
  const rulingText = `Retired under ${RIGHT_TO_RETIRE_RULING_ID}${opts.cohortId ? ` (cohort ${opts.cohortId})` : ''}: ${opts.reason}. Public doors closed; complete archive preserved intact and never deleted.`
  const rulingRow = {
    id: rulingId,
    date: dateOnly,
    decision: rulingText,
    text: rulingText,
    public: true,
    telling: 'public',
    ratified: true,
    written_by: 'self',
    standing: true,
    status: 'retired',
    scope: 'right-to-retire',
    invokes: RIGHT_TO_RETIRE_RULING_ID,
  }
  fs.appendFileSync(rulingsPath, JSON.stringify(rulingRow) + '\n', 'utf8')

  // Reseal MANIFEST.json
  const manifestObj = buildRecordManifest({ recordDir, sealedDir: opts.sealedDir })
  fs.writeFileSync(path.join(recordDir, 'MANIFEST.json'), JSON.stringify(manifestObj, null, 2) + '\n', 'utf8')

  // Commit cleanly via --only when git-backed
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
  }
}

export function applyCohortRetirements(opts: {
  cohortDir: string
  report: CohortEvaluationReport
  now?: Date
}): RetireSiblingResult[] {
  const cohortDir = path.resolve(opts.cohortDir)
  const statePath = path.join(cohortDir, 'cohort-state.json')
  const state = loadCohortState(cohortDir)
  const byId = new Map<string, CohortMemberState>(state.siblings.map((s) => [s.agentId, s]))
  const results: RetireSiblingResult[] = []

  for (const score of opts.report.siblings) {
    const member = byId.get(score.agentId)
    if (!member) continue
    if (score.verdict === 'retire' && member.status !== 'retired') {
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
      results.push(res)
    } else if (score.verdict === 'promote' && member.status !== 'retired') {
      member.status = 'promoted'
    }
  }

  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')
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

    // Variant 1: -plus (premium tier, +30% price, deeper turnaround/depth)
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
      // Variant 2: -lite (entry tier, -25% price + adjacent distribution channel)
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
