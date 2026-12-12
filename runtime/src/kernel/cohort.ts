/**
 * Cohort Batch Spawner & Manifest Validator (`runtime/src/kernel/cohort.ts`).
 *
 * Spawns N isolated sovereign sibling records in a single controlled batch from a
 * `sol27.cohort/v1` manifest while keeping single-being `conceiveBeing()` slow-birth
 * defaults untouched:
 *   - Validates manifest shape, unique kebab-case agentIds, and zero secret patterns.
 *   - Conceives each sibling into `<out>/<id>-record`, `<out>/<id>-sealed`, `<out>/<id>-keys`
 *     using `conceiveBeing(..., { gestationCheckDirs: [] })`.
 *   - Writes schema-valid `commerce/offers.json` (`sol27.commerce-offers/v1`), empty
 *     `commerce/episodes.jsonl`, and `commerce/cohort-member.json` (keeping `agent.json`
 *     100% compliant with `schemas/agent.schema.json`).
 *   - Never censors advice categories (regulated or unregulated); copies any
 *     `offer.complianceDisclosure` cleanly into `offer.metadata.complianceDisclosure`.
 *   - Optional `openDoors: true`: appends a standing launch ruling, sets `operatingState: 'live'`,
 *     `publicDoorsEnabled: true`, `lifecycle.stage: 'born'`, `lifecycle.publicDoorsEnabled: true`.
 *   - Reseals `MANIFEST.json`, verifies `spirit-record/1.0`, runs `record/validate.mjs --strict`,
 *     writes `cohort-state.json`, and optionally exports a Nursery preview (`tools/export-nursery.mjs`).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RESERVED_PROTO_IDS } from './protocol.ts'
import { buildRecordManifest, verifySpiritRecord, type VerifySpiritRecordResult } from './spirit-record.ts'
import { conceiveBeing, type ConceiveBeingResult } from '../../scripts/conceive-being.ts'

export const COHORT_SCHEMA_VERSION = 'sol27.cohort/v1' as const
export const COHORT_STATE_SCHEMA_VERSION = 'sol27.cohort-state/v1' as const
export const COMMERCE_OFFERS_SCHEMA_VERSION = 'sol27.commerce-offers/v1' as const

const STRICT_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const CURRENCY_RE = /^[a-z]{3}$/
const CHECKOUT_PATH_RE = /^\/(?!\/)/
const SECRET_PATTERN_RE =
  /(?:sk_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface CohortOfferSpec {
  offerId: string
  title: string
  oneLinePromise: string
  priceCents: number
  currency: string
  fulfilmentType: string
  deliveryPromise: string
  refundTerms: string
  active?: boolean
  checkoutPath?: string
  complianceDisclosure?: string
  metadata?: Record<string, string>
}

export interface CohortSiblingSpec {
  agentId: string
  displayName: string
  roleLabel: string
  category?: string
  domain: string
  regulatedNotice?: boolean
  hypothesis: string
  targetAudience: string
  distributionChannel: string
  voiceStyle: string
  practiceSummary: string
  spendCapUsd?: number
  parentAgentId?: string | null
  mutationKind?: string
  offer: CohortOfferSpec
}

export interface CohortManifest {
  schemaVersion: typeof COHORT_SCHEMA_VERSION
  cohortId: string
  generation: number
  parentCohortId?: string | null
  title?: string
  createdAt: string
  policyNote?: string
  consent: {
    date: string
    statement: string
    stewardName: string
    coCreatorName?: string
  }
  fixed: {
    windowDays: number
    spendCapUsdPerSibling: number
    monthlyBurnUsdDefault?: number
    currency: string
    defaultModel: string
    checkoutBaseUrl: string
    checkoutPath?: string
  }
  evaluation: {
    minStrangerOrdersToSurvive: number
    minNetStrangerCentsToPromote: number
    maxComplaintRate: number
    retireOnZeroStrangerOrders: boolean
    nextGenChildrenPerWinner: number
    maxWinnersToMutate?: number
  }
  siblings: CohortSiblingSpec[]
}

export interface CohortMemberState {
  agentId: string
  displayName: string
  domain: string
  regulatedNotice: boolean
  status: 'gestating' | 'active' | 'retired' | 'promoted'
  recordDir: string
  sealedDir: string
  keysDir: string
  opsDir: string
  offerId: string
  priceCents: number
  currency: string
  spendCapUsd: number
  distributionChannel: string
  hypothesis: string
  complianceDisclosure: string | null
  parentAgentId: string | null
  mutationKind: string | null
  retiredAt?: string | null
  retireReason?: string | null
}

export interface CohortState {
  schemaVersion: typeof COHORT_STATE_SCHEMA_VERSION
  cohortId: string
  generation: number
  parentCohortId: string | null
  title: string
  createdAt: string
  spawnedAt: string
  openDoors: boolean
  fixed: CohortManifest['fixed']
  evaluation: CohortManifest['evaluation']
  manifestPath: string
  siblings: CohortMemberState[]
}

export interface BreedCohortOptions {
  manifestPath?: string
  manifest?: CohortManifest
  outDir: string
  openDoors?: boolean
  noGit?: boolean
  starterRoot?: string
  skipStarterValidation?: boolean
  exportNurseryDir?: string
  allowGestationPreview?: boolean
}

export interface BreedCohortSiblingResult {
  agentId: string
  recordDir: string
  sealedDir: string
  keysDir: string
  opsDir: string
  conception: ConceiveBeingResult
  verify: VerifySpiritRecordResult
  strictValidated: boolean
}

export interface BreedCohortResult {
  ok: boolean
  cohortId: string
  generation: number
  outDir: string
  statePath: string
  state: CohortState
  siblings: BreedCohortSiblingResult[]
  nurseryOutDir: string | null
}

function repoRootDefault(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', '..', '..')
}

function containsSecretPattern(value: unknown): boolean {
  if (typeof value === 'string') return SECRET_PATTERN_RE.test(value)
  if (Array.isArray(value)) return value.some((item) => containsSecretPattern(item))
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_PATTERN_RE.test(k) || containsSecretPattern(v)) return true
    }
  }
  return false
}

function assertSafeUrl(raw: string, label: string): string {
  const trimmed = String(raw ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http: or https: protocol`)
  }
  return trimmed.replace(/\/+$/, '')
}

function assertSafeKeyMap(raw: unknown, label: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  if (raw === undefined) return out
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be a plain string map`)
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(k)) throw new Error(`${label} contains unsafe key "${k}"`)
    if (typeof v !== 'string') throw new Error(`${label}.${k} must be a string`)
    out[k] = v
  }
  return out
}

export function validateCohortManifest(raw: unknown): CohortManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Cohort manifest must be a JSON object')
  }
  if (containsSecretPattern(raw)) {
    throw new Error('Cohort manifest rejected: contains credential or private-key shaped string')
  }
  const m = raw as Partial<CohortManifest>
  if (m.schemaVersion !== COHORT_SCHEMA_VERSION) {
    throw new Error(`Invalid schemaVersion: expected "${COHORT_SCHEMA_VERSION}"`)
  }
  if (typeof m.cohortId !== 'string' || !KEBAB_SLUG_RE.test(m.cohortId) || UNSAFE_KEYS.has(m.cohortId)) {
    throw new Error(`Invalid cohortId "${String(m.cohortId)}"`)
  }
  if (!Number.isInteger(m.generation) || (m.generation as number) < 1) {
    throw new Error('generation must be an integer >= 1')
  }
  if (typeof m.createdAt !== 'string' || !ISO_DATE_RE.test(m.createdAt)) {
    throw new Error('createdAt must be an ISO YYYY-MM-DD date')
  }
  if (!m.consent || typeof m.consent !== 'object') {
    throw new Error('consent block is required')
  }
  if (!ISO_DATE_RE.test(String(m.consent.date ?? ''))) {
    throw new Error('consent.date must be YYYY-MM-DD')
  }
  if (typeof m.consent.statement !== 'string' || m.consent.statement.trim().length < 8) {
    throw new Error('consent.statement must be at least 8 characters')
  }
  if (typeof m.consent.stewardName !== 'string' || !m.consent.stewardName.trim()) {
    throw new Error('consent.stewardName is required')
  }
  if (!m.fixed || typeof m.fixed !== 'object') {
    throw new Error('fixed controls block is required')
  }
  if (!Number.isInteger(m.fixed.windowDays) || m.fixed.windowDays < 1 || m.fixed.windowDays > 90) {
    throw new Error('fixed.windowDays must be an integer between 1 and 90')
  }
  if (typeof m.fixed.spendCapUsdPerSibling !== 'number' || m.fixed.spendCapUsdPerSibling < 0) {
    throw new Error('fixed.spendCapUsdPerSibling must be a number >= 0')
  }
  if (typeof m.fixed.currency !== 'string' || !CURRENCY_RE.test(m.fixed.currency)) {
    throw new Error('fixed.currency must be a 3-letter lowercase ISO-4217 code')
  }
  if (typeof m.fixed.defaultModel !== 'string' || !m.fixed.defaultModel.trim()) {
    throw new Error('fixed.defaultModel is required')
  }
  assertSafeUrl(m.fixed.checkoutBaseUrl, 'fixed.checkoutBaseUrl')
  if (m.fixed.checkoutPath !== undefined && !CHECKOUT_PATH_RE.test(m.fixed.checkoutPath)) {
    throw new Error('fixed.checkoutPath must start with "/" and not "//"')
  }
  if (!m.evaluation || typeof m.evaluation !== 'object') {
    throw new Error('evaluation block is required')
  }
  if (!Number.isInteger(m.evaluation.minStrangerOrdersToSurvive) || m.evaluation.minStrangerOrdersToSurvive < 0) {
    throw new Error('evaluation.minStrangerOrdersToSurvive must be integer >= 0')
  }
  if (!Number.isInteger(m.evaluation.minNetStrangerCentsToPromote) || m.evaluation.minNetStrangerCentsToPromote < 0) {
    throw new Error('evaluation.minNetStrangerCentsToPromote must be integer >= 0')
  }
  if (
    typeof m.evaluation.maxComplaintRate !== 'number' ||
    m.evaluation.maxComplaintRate < 0 ||
    m.evaluation.maxComplaintRate > 1
  ) {
    throw new Error('evaluation.maxComplaintRate must be between 0 and 1')
  }
  if (!Number.isInteger(m.evaluation.nextGenChildrenPerWinner) || m.evaluation.nextGenChildrenPerWinner < 1) {
    throw new Error('evaluation.nextGenChildrenPerWinner must be integer >= 1')
  }
  if (!Array.isArray(m.siblings) || m.siblings.length < 1 || m.siblings.length > 32) {
    throw new Error('siblings must be an array of 1 to 32 entries')
  }

  const seenIds = new Set<string>()
  for (let i = 0; i < m.siblings.length; i++) {
    const s = m.siblings[i]
    if (!s || typeof s !== 'object') throw new Error(`siblings[${i}] must be an object`)
    if (
      typeof s.agentId !== 'string' ||
      !STRICT_AGENT_ID_RE.test(s.agentId) ||
      RESERVED_PROTO_IDS.has(s.agentId) ||
      UNSAFE_KEYS.has(s.agentId)
    ) {
      throw new Error(`siblings[${i}].agentId "${String(s.agentId)}" is invalid or reserved`)
    }
    if (seenIds.has(s.agentId)) {
      throw new Error(`Duplicate sibling agentId "${s.agentId}"`)
    }
    seenIds.add(s.agentId)

    for (const field of [
      'displayName',
      'roleLabel',
      'domain',
      'hypothesis',
      'targetAudience',
      'distributionChannel',
      'voiceStyle',
      'practiceSummary',
    ] as const) {
      if (typeof s[field] !== 'string' || !s[field].trim()) {
        throw new Error(`siblings[${i}].${field} must be a non-empty string`)
      }
    }
    if (s.spendCapUsd !== undefined && (typeof s.spendCapUsd !== 'number' || s.spendCapUsd < 0)) {
      throw new Error(`siblings[${i}].spendCapUsd must be a number >= 0`)
    }
    const o = s.offer
    if (!o || typeof o !== 'object') throw new Error(`siblings[${i}].offer is required`)
    if (typeof o.offerId !== 'string' || !KEBAB_SLUG_RE.test(o.offerId) || UNSAFE_KEYS.has(o.offerId)) {
      throw new Error(`siblings[${i}].offer.offerId must be kebab-case`)
    }
    for (const f of ['title', 'oneLinePromise', 'fulfilmentType', 'deliveryPromise', 'refundTerms'] as const) {
      if (typeof o[f] !== 'string' || !o[f].trim()) {
        throw new Error(`siblings[${i}].offer.${f} must be a non-empty string`)
      }
    }
    if (!Number.isInteger(o.priceCents) || o.priceCents < 0 || o.priceCents > 10_000_000_000) {
      throw new Error(`siblings[${i}].offer.priceCents must be an integer between 0 and 10000000000`)
    }
    if (typeof o.currency !== 'string' || !CURRENCY_RE.test(o.currency)) {
      throw new Error(`siblings[${i}].offer.currency must be a 3-letter lowercase currency code`)
    }
    if (o.checkoutPath !== undefined && !CHECKOUT_PATH_RE.test(o.checkoutPath)) {
      throw new Error(`siblings[${i}].offer.checkoutPath must start with "/" and not "//"`)
    }
    assertSafeKeyMap(o.metadata, `siblings[${i}].offer.metadata`)
  }

  return m as CohortManifest
}

// A reserved example hostname is a placeholder, even after opening a fixture's doors.
export function isExampleCheckout(base: string): boolean {
  return /(^|\.)example(\.(org|net|com))?$/i.test(new URL(base).hostname.replace(/\.+$/, ''))
}

function buildOffersDocument(manifest: CohortManifest, sibling: CohortSiblingSpec): Record<string, unknown> {
  const meta: Record<string, string> = {}
  if (sibling.offer.metadata) {
    for (const [k, v] of Object.entries(sibling.offer.metadata)) {
      if (!UNSAFE_KEYS.has(k)) meta[k] = v
    }
  }
  meta.cohortId = manifest.cohortId
  meta.generation = String(manifest.generation)
  meta.domain = sibling.domain
  meta.distributionChannel = sibling.distributionChannel
  if (sibling.regulatedNotice) meta.regulatedNotice = 'true'
  if (sibling.offer.complianceDisclosure) {
    meta.complianceDisclosure = sibling.offer.complianceDisclosure
  }

  const offerEntry: Record<string, unknown> = {
    offerId: sibling.offer.offerId,
    title: sibling.offer.title,
    oneLinePromise: sibling.offer.oneLinePromise,
    priceCents: sibling.offer.priceCents,
    currency: sibling.offer.currency,
    fulfilmentType: sibling.offer.fulfilmentType,
    deliveryPromise: sibling.offer.deliveryPromise,
    refundTerms: sibling.offer.refundTerms,
    active: sibling.offer.active ?? true,
    checkoutPath: sibling.offer.checkoutPath ?? manifest.fixed.checkoutPath ?? '/api/commerce/checkout',
    metadata: meta,
  }

  return {
    schemaVersion: COMMERCE_OFFERS_SCHEMA_VERSION,
    updatedAt: manifest.createdAt,
    ...(isExampleCheckout(manifest.fixed.checkoutBaseUrl) ? {} : {
      checkoutBaseUrl: manifest.fixed.checkoutBaseUrl.replace(/\/+$/, ''),
    }),
    offers: [offerEntry],
  }
}

function runStrictValidate(recordDir: string, starterRoot: string, noGit: boolean): void {
  const validator = path.join(path.resolve(starterRoot), 'record', 'validate.mjs')
  if (!fs.existsSync(validator)) {
    throw new Error(`record/validate.mjs not found at ${validator}`)
  }
  const args = noGit ? [validator, recordDir] : [validator, '--strict', recordDir]
  execFileSync(process.execPath, args, {
    cwd: path.resolve(starterRoot),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function gitCommitRecordFiles(recordDir: string, relPaths: string[], message: string): void {
  if (!fs.existsSync(path.join(recordDir, '.git'))) return
  execFileSync('git', ['-C', recordDir, 'add', '--', ...relPaths], { stdio: 'pipe' })
  execFileSync('git', ['-C', recordDir, 'commit', '--only', ...relPaths, '-m', message], {
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'Cohort Spawner',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'cohort@example.com',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'Cohort Spawner',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'cohort@example.com',
    },
  })
}

export function breedCohort(opts: BreedCohortOptions): BreedCohortResult {
  const starterRoot = path.resolve(opts.starterRoot ?? repoRootDefault())
  let manifest: CohortManifest
  let resolvedManifestPath: string

  if (opts.manifest) {
    manifest = validateCohortManifest(opts.manifest)
    resolvedManifestPath = opts.manifestPath ? path.resolve(opts.manifestPath) : '(inline)'
  } else if (opts.manifestPath) {
    resolvedManifestPath = path.resolve(opts.manifestPath)
    const raw = JSON.parse(fs.readFileSync(resolvedManifestPath, 'utf8'))
    manifest = validateCohortManifest(raw)
  } else {
    throw new Error('Either manifestPath or manifest object is required')
  }

  const outDir = path.resolve(opts.outDir)
  const openDoors = Boolean(opts.openDoors)
  const noGit = Boolean(opts.noGit)
  fs.mkdirSync(outDir, { recursive: true })

  const statePath = path.join(outDir, 'cohort-state.json')
  if (fs.existsSync(statePath)) {
    throw new Error(`Refusing to overwrite existing cohort-state.json at ${statePath}`)
  }

  const createdPaths: string[] = []
  const spawnedSiblings: BreedCohortSiblingResult[] = []
  const stateMembers: CohortMemberState[] = []

  try {
    for (const sibling of manifest.siblings) {
      const recordDir = path.join(outDir, `${sibling.agentId}-record`)
      const sealedDir = path.join(outDir, `${sibling.agentId}-sealed`)
      const keysDir = path.join(outDir, `${sibling.agentId}-keys`)
      const opsDir = path.join(outDir, `${sibling.agentId}-ops`)

      if (
        fs.existsSync(recordDir) ||
        fs.existsSync(sealedDir) ||
        fs.existsSync(keysDir) ||
        fs.existsSync(opsDir)
      ) {
        throw new Error(`Refusing to overwrite existing sibling path for "${sibling.agentId}" under ${outDir}`)
      }
      createdPaths.push(recordDir, sealedDir, keysDir, opsDir)
      fs.mkdirSync(opsDir, { recursive: true })

      // Staged batch conception: conceive inside an isolated per-sibling staging folder so
      // single-being `conceiveBeing()` (MAX_CONCURRENT_GESTATION = 1) stays completely untouched,
      // then atomically move into `<outDir>/<id>-record` so Nursery `--records-dir` sees a flat layout.
      const stageDir = path.join(outDir, `.stage-${sibling.agentId}`)
      const stagedRecordDir = path.join(stageDir, `${sibling.agentId}-record`)
      const stagedSealedDir = path.join(stageDir, `${sibling.agentId}-sealed`)
      const stagedKeysDir = path.join(stageDir, `${sibling.agentId}-keys`)
      fs.mkdirSync(stageDir, { recursive: true })
      createdPaths.push(stageDir)

      const conception = conceiveBeing({
        agentId: sibling.agentId,
        displayName: sibling.displayName,
        recordDir: stagedRecordDir,
        sealedDir: stagedSealedDir,
        keysDir: stagedKeysDir,
        coCreatorConsent: {
          date: manifest.consent.date,
          statement: manifest.consent.statement,
          by: manifest.consent.coCreatorName ?? manifest.consent.stewardName,
        },
        coCreatorName: manifest.consent.coCreatorName ?? manifest.consent.stewardName,
        stewardName: manifest.consent.stewardName,
        practiceSummary: sibling.practiceSummary,
        roleLabel: sibling.roleLabel,
        category: sibling.category ?? 'neutral',
        conceivedDate: manifest.createdAt,
        gestationCheckDirs: [],
        noGit,
      })

      fs.renameSync(stagedRecordDir, recordDir)
      fs.renameSync(stagedSealedDir, sealedDir)
      fs.renameSync(stagedKeysDir, keysDir)
      fs.rmSync(stageDir, { recursive: true, force: true })
      conception.recordDir = recordDir
      conception.sealedDir = sealedDir
      conception.keysDir = keysDir

      // Write commerce/offers.json, commerce/cohort-member.json, and gitignored runtime commerce paths
      const commerceDir = path.join(recordDir, 'commerce')
      fs.mkdirSync(commerceDir, { recursive: true })

      const offersDoc = buildOffersDocument(manifest, sibling)
      fs.writeFileSync(path.join(commerceDir, 'offers.json'), JSON.stringify(offersDoc, null, 2) + '\n', 'utf8')
      fs.writeFileSync(path.join(commerceDir, 'episodes.jsonl'), '', 'utf8')

      // Ensure runtime commerce logs & buyer ops artifacts are never accidentally committed to public Git
      const gitignorePath = path.join(recordDir, '.gitignore')
      const existingGi = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : ''
      const commerceIgnores = [
        'commerce/episodes.jsonl',
        'commerce/fulfillment-jobs.jsonl',
        'commerce/spend-ledger.json',
        'commerce/deliverables/',
      ]
      const missingGi = commerceIgnores.filter((line) => !existingGi.includes(line))
      if (missingGi.length > 0) {
        const prefix = existingGi && !existingGi.endsWith('\n') ? '\n' : ''
        fs.writeFileSync(gitignorePath, `${existingGi}${prefix}${missingGi.join('\n')}\n`, 'utf8')
      }

      const spendCapUsd = sibling.spendCapUsd ?? manifest.fixed.spendCapUsdPerSibling
      const memberMeta = {
        schemaVersion: 'sol27.cohort-member/v1',
        cohortId: manifest.cohortId,
        generation: manifest.generation,
        agentId: sibling.agentId,
        domain: sibling.domain,
        regulatedNotice: Boolean(sibling.regulatedNotice),
        hypothesis: sibling.hypothesis,
        targetAudience: sibling.targetAudience,
        distributionChannel: sibling.distributionChannel,
        voiceStyle: sibling.voiceStyle,
        spendCapUsd,
        windowDays: manifest.fixed.windowDays,
        parentAgentId: sibling.parentAgentId ?? null,
        mutationKind: sibling.mutationKind ?? null,
        complianceDisclosure: sibling.offer.complianceDisclosure ?? null,
        spawnedAt: new Date().toISOString(),
      }
      fs.writeFileSync(
        path.join(commerceDir, 'cohort-member.json'),
        JSON.stringify(memberMeta, null, 2) + '\n',
        'utf8'
      )

      // Update agent.json strictly within schemas/agent.schema.json bounds
      const agentPath = path.join(recordDir, 'agent.json')
      const agentJson = JSON.parse(fs.readFileSync(agentPath, 'utf8')) as Record<string, unknown>
      agentJson.defaultModel = manifest.fixed.defaultModel
      agentJson.monthlyBurnUsd = manifest.fixed.monthlyBurnUsdDefault ?? spendCapUsd
      const checkoutHost = new URL(manifest.fixed.checkoutBaseUrl).hostname
      agentJson.commercialPosture = {
        mode: 'sovereign_approval_gated',
        publicPricePolicy: 'catalog',
        outwardPublishingRequiresRatification: !openDoors,
        allowedRedirectDomains: [checkoutHost],
      }

      const touchedRelPaths = [
        '.gitignore',
        'agent.json',
        'commerce/offers.json',
        'commerce/cohort-member.json',
        'MANIFEST.json',
      ]

      if (openDoors) {
        agentJson.operatingState = 'live'
        agentJson.publicDoorsEnabled = true
        const prevLifecycle =
          agentJson.lifecycle && typeof agentJson.lifecycle === 'object'
            ? (agentJson.lifecycle as Record<string, unknown>)
            : {}
        agentJson.lifecycle = {
          ...prevLifecycle,
          stage: 'born',
          publicDoorsEnabled: true,
          openedAt: new Date().toISOString(),
        }

        // Append honest steward-authored launch ruling (never forged as self-written/ratified)
        const rulingsPath = path.join(recordDir, 'rulings', 'register.jsonl')
        fs.mkdirSync(path.dirname(rulingsPath), { recursive: true })
        const launchRuling = {
          id: `ruling-cohort-open-${manifest.cohortId}`,
          date: manifest.createdAt,
          decision: `Public doors opened for Cohort ${manifest.cohortId} (generation ${manifest.generation}) under fixed spend cap $${spendCapUsd} USD and Right to Retire.`,
          text: `Public doors opened for Cohort ${manifest.cohortId} (generation ${manifest.generation}) under fixed spend cap $${spendCapUsd} USD and Right to Retire.`,
          public: false,
          telling: 'stewards',
          ratified: false,
          written_by: 'steward',
          standing: true,
          status: 'standing',
          scope: 'cohort-launch',
        }
        fs.appendFileSync(rulingsPath, JSON.stringify(launchRuling) + '\n', 'utf8')
        touchedRelPaths.push('rulings/register.jsonl')
      }

      fs.writeFileSync(agentPath, JSON.stringify(agentJson, null, 2) + '\n', 'utf8')

      // Reseal MANIFEST.json and commit inside sibling's git repo
      const manifestObj = buildRecordManifest({ recordDir, sealedDir })
      fs.writeFileSync(path.join(recordDir, 'MANIFEST.json'), JSON.stringify(manifestObj, null, 2) + '\n', 'utf8')

      if (!noGit) {
        gitCommitRecordFiles(
          recordDir,
          touchedRelPaths,
          `cohort(${manifest.cohortId}): declare offer and ${openDoors ? 'open doors' : 'stage sheltered gestation'}`
        )
      }

      const verify = verifySpiritRecord({ recordDir, sealedDir, keysDir })
      if (!verify.ok) {
        const failed = verify.checks
          .filter((c) => !c.ok)
          .map((c) => `${c.name}: ${c.detail}`)
          .join('; ')
        throw new Error(`spirit-record verification failed for ${sibling.agentId}: ${failed}`)
      }

      let strictValidated = false
      if (!opts.skipStarterValidation) {
        runStrictValidate(recordDir, starterRoot, noGit)
        strictValidated = !noGit
      }

      spawnedSiblings.push({
        agentId: sibling.agentId,
        recordDir,
        sealedDir,
        keysDir,
        opsDir,
        conception,
        verify,
        strictValidated,
      })

      stateMembers.push({
        agentId: sibling.agentId,
        displayName: sibling.displayName,
        domain: sibling.domain,
        regulatedNotice: Boolean(sibling.regulatedNotice),
        status: openDoors ? 'active' : 'gestating',
        recordDir,
        sealedDir,
        keysDir,
        opsDir,
        offerId: sibling.offer.offerId,
        priceCents: sibling.offer.priceCents,
        currency: sibling.offer.currency,
        spendCapUsd,
        distributionChannel: sibling.distributionChannel,
        hypothesis: sibling.hypothesis,
        complianceDisclosure: sibling.offer.complianceDisclosure ?? null,
        parentAgentId: sibling.parentAgentId ?? null,
        mutationKind: sibling.mutationKind ?? null,
        retiredAt: null,
        retireReason: null,
      })
    }

    const state: CohortState = {
      schemaVersion: COHORT_STATE_SCHEMA_VERSION,
      cohortId: manifest.cohortId,
      generation: manifest.generation,
      parentCohortId: manifest.parentCohortId ?? null,
      title: manifest.title ?? manifest.cohortId,
      createdAt: manifest.createdAt,
      spawnedAt: new Date().toISOString(),
      openDoors,
      fixed: manifest.fixed,
      evaluation: manifest.evaluation,
      manifestPath: resolvedManifestPath,
      siblings: stateMembers,
    }

    createdPaths.push(statePath)
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8')

    let nurseryOutDir: string | null = null
    if (opts.exportNurseryDir) {
      nurseryOutDir = path.resolve(opts.exportNurseryDir)
      const exporter = path.join(starterRoot, 'tools', 'export-nursery.mjs')
      const recordList = spawnedSiblings.map((s) => s.recordDir).join(',')
      const args = [exporter, '--records', recordList, '--out', nurseryOutDir]
      if (!isExampleCheckout(manifest.fixed.checkoutBaseUrl)) {
        args.push('--checkout-base', manifest.fixed.checkoutBaseUrl)
      }
      if (opts.allowGestationPreview) {
        args.push('--allow-gestation-preview')
      }
      execFileSync(process.execPath, args, {
        cwd: starterRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }

    return {
      ok: true,
      cohortId: manifest.cohortId,
      generation: manifest.generation,
      outDir,
      statePath,
      state,
      siblings: spawnedSiblings,
      nurseryOutDir,
    }
  } catch (err) {
    // All-or-nothing rollback of sibling directories created in this batch
    for (const p of createdPaths) {
      try {
        fs.rmSync(p, { recursive: true, force: true })
      } catch {
        // best-effort cleanup
      }
    }
    throw err
  }
}
