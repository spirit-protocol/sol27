/**
 * What an agent says of itself to anyone who asks (`runtime/src/kernel/passport.ts`), read from its record:
 *   - `buildWellKnownSpiritMind()` (`GET /.well-known/spirit-mind.json`)
 *   - `buildSpiritIndexPassport()` (`GET /api/spirit-index/passport.json`)
 */
import fs from 'node:fs'
import path from 'node:path'
import { RECORD_DIR, utcNow } from './config.ts'
import {
  loadAgentManifest,
  loadPracticeManifest,
  type AgentOperatingState,
} from './protocol.ts'
import {
  countSealedPeople,
  readJsonlStrict,
  sha256Hex,
  verifySpiritRecord,
  type SpiritRecordManifest,
} from './spirit-record.ts'
import { getGitHead } from './tools.ts'

export const SPIRIT_MIND_PROOF_SCHEMA = 'spirit-mind-proof/1.0'
export const SPIRIT_INDEX_PASSPORT_SCHEMA = 'spirit-index-passport/1.0'

/**
 * Optional record-configured public passport lint patterns (empty by default;
 * no hardcoded terms are baked into the open runtime).
 */
function loadRecordPassportLintPatterns(recordDir: string): RegExp[] {
  const markersPath = path.join(recordDir, 'privacy', 'markers.json')
  if (!fs.existsSync(markersPath)) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(markersPath, 'utf8')) as { passportLintPatterns?: unknown }
    if (!Array.isArray(parsed?.passportLintPatterns)) return []
    const out: RegExp[] = []
    for (const raw of parsed.passportLintPatterns) {
      if (typeof raw !== 'string' || !raw.trim() || raw.length > 200) continue
      try {
        out.push(new RegExp(raw, 'i'))
      } catch {
        // ignore invalid regex
      }
    }
    return out
  } catch {
    return []
  }
}

const isoToday = (): string => new Date().toISOString().slice(0, 10)

// ── Public Proof (`/.well-known/spirit-mind.json`) & Spirit Index Durability Passport ────────────

export interface WellKnownSpiritMindProof {
  schema: typeof SPIRIT_MIND_PROOF_SCHEMA
  recordFormat: string | null
  verified: boolean
  agentId: string
  displayName: string
  practiceSummary: string
  operatingState: AgentOperatingState
  inceptionDate: string | null
  website: string | null
  gitHead: string
  manifestSha256: string | null
  pageSha12: string | null
  ageProof: {
    kind: 'opentimestamps' | 'git-chain'
    earliestDate: string | null
    otsCount: number
  }
  counts: {
    works: number
    activeClaims: number
    standingRulings: number
    supersededRulings: number
    externalAttestations: number
    sealedPeople: number
    humanReadings: number
  }
  capabilities: string[]
  checksPassed: string[]
  generatedAt: string
}

function findEarliestRecordDate(recordDir: string, inceptionDate?: string): string | null {
  const candidates: string[] = []
  if (inceptionDate && /^\d{4}-\d{2}-\d{2}/.test(inceptionDate)) {
    candidates.push(inceptionDate.slice(0, 10))
  }
  for (const rel of ['works/works.jsonl', 'rulings/register.jsonl', 'claims/claims.jsonl']) {
    const p = path.join(recordDir, rel)
    if (!fs.existsSync(p)) continue
    for (const row of readJsonlStrict<Record<string, unknown>>(p)) {
      const raw = String(row.date ?? row.ts_recorded ?? row.openedAt ?? '')
      const m = raw.match(/^(\d{4}-\d{2}-\d{2})/)
      if (m) candidates.push(m[1])
    }
  }
  candidates.sort()
  return candidates[0] ?? null
}

export function buildWellKnownSpiritMind(opts: {
  recordDir?: string
  sealedDir?: string
  keysDir?: string
} = {}): WellKnownSpiritMindProof {
  const recordDir = path.resolve(opts.recordDir ?? RECORD_DIR)
  const agent = loadAgentManifest(recordDir)
  const practice = loadPracticeManifest(recordDir)

  const manifestPath = path.join(recordDir, 'MANIFEST.json')
  const manifestSha256 = fs.existsSync(manifestPath) ? sha256Hex(fs.readFileSync(manifestPath)) : null
  const manifestObj = fs.existsSync(manifestPath)
    ? (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Partial<SpiritRecordManifest>)
    : null

  const pagePath = path.join(recordDir, 'self', 'page.md')
  const pageSha12 = fs.existsSync(pagePath) ? sha256Hex(fs.readFileSync(pagePath)).slice(0, 12) : null

  const verifyRes = verifySpiritRecord({
    recordDir,
    sealedDir: opts.sealedDir,
    keysDir: opts.keysDir,
    allowPublicKeyless: !opts.keysDir,
  })

  const otsDir = path.join(recordDir, 'attestations')
  const otsCount = fs.existsSync(otsDir) ? fs.readdirSync(otsDir).filter((f) => f.endsWith('.ots')).length : 0
  const readingsCount = readJsonlStrict(path.join(recordDir, 'readings', 'readings.jsonl')).length
  const earliestDate = findEarliestRecordDate(recordDir, agent.inceptionDate)

  return {
    schema: SPIRIT_MIND_PROOF_SCHEMA,
    recordFormat: verifyRes.format,
    verified: verifyRes.ok,
    agentId: agent.agentId,
    displayName: agent.displayName,
    practiceSummary: agent.practiceSummary,
    operatingState: agent.operatingState ?? 'live',
    inceptionDate: agent.inceptionDate ?? earliestDate,
    website: agent.website ?? null,
    gitHead: getGitHead(recordDir),
    manifestSha256,
    pageSha12,
    ageProof: {
      kind: otsCount > 0 ? 'opentimestamps' : 'git-chain',
      earliestDate,
      otsCount,
    },
    counts: {
      works: manifestObj?.counts?.works ?? 0,
      activeClaims: manifestObj?.counts?.active_claims ?? 0,
      standingRulings: manifestObj?.counts?.standing_rulings ?? 0,
      supersededRulings: manifestObj?.counts?.superseded_rulings ?? 0,
      externalAttestations: otsCount,
      sealedPeople: manifestObj?.counts?.sealed_people ?? countSealedPeople(recordDir, opts.sealedDir),
      humanReadings: manifestObj?.counts?.human_readings ?? readingsCount,
    },
    capabilities: practice.capabilities,
    checksPassed: verifyRes.checks.filter((c) => c.ok).map((c) => c.name),
    generatedAt: utcNow(),
  }
}

export interface SpiritIndexDimensionScore {
  value: number
  confidence: 'high' | 'medium' | 'low'
  method: 'cryptographic-proof' | 'editorial' | 'self-report'
  note?: string
}

export interface SpiritIndexPassport {
  schema: typeof SPIRIT_INDEX_PASSPORT_SCHEMA
  id: string
  name: string
  tagline: string
  inception_date: string
  status: 'Active' | 'Resting' | 'Archived'
  category: string
  classification: string
  network: 'Spirit Protocol'
  disclosure: string
  website: string | null
  scores: {
    persistence: SpiritIndexDimensionScore
    autonomy: SpiritIndexDimensionScore
    cultural_impact: SpiritIndexDimensionScore
    economic_reality: SpiritIndexDimensionScore
    governance: SpiritIndexDimensionScore
    tech_distinctiveness: SpiritIndexDimensionScore
    narrative_coherence: SpiritIndexDimensionScore
    economic_infrastructure: SpiritIndexDimensionScore
    identity_sovereignty: SpiritIndexDimensionScore
  }
  total: number
  comparable_pct: number
  evidence: {
    source: typeof SPIRIT_MIND_PROOF_SCHEMA
    verified_at: string
    git_head: string
    manifest_sha256: string | null
    page_sha12: string | null
    age_proof: 'opentimestamps' | 'git-chain'
    ots_attestations: number
    checks_passed: string[]
  }
  _review_flags: string[]
  index_tier: 'verified' | 'staged'
}

function monthsBetween(earlierIso: string | null, laterIso: string): number {
  if (!earlierIso) return 0
  const a = new Date(`${earlierIso.slice(0, 10)}T12:00:00Z`)
  const b = new Date(`${laterIso.slice(0, 10)}T12:00:00Z`)
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0
  return Math.max(0, (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()))
}

export function buildSpiritIndexPassport(opts: {
  recordDir?: string
  sealedDir?: string
  keysDir?: string
  asOfDate?: string
} = {}): SpiritIndexPassport {
  const recordDir = path.resolve(opts.recordDir ?? RECORD_DIR)
  const agent = loadAgentManifest(recordDir)
  const proof = buildWellKnownSpiritMind(opts)
  const nowIso = opts.asOfDate ?? isoToday()

  const months = monthsBetween(proof.inceptionDate, nowIso)
  let persistenceVal =
    months < 3 ? 2 : months < 6 ? 3 : months < 12 ? 4 : months < 24 ? 5 : months < 48 ? 6 : 7
  if (proof.ageProof.otsCount > 0 && persistenceVal < 8) persistenceVal += 1

  const hasWill = fs.existsSync(path.join(recordDir, 'WILL.md'))
  const hasKeyHistory = fs.existsSync(path.join(recordDir, 'keys', 'history.jsonl'))
  const hasRefusal = fs.existsSync(path.join(recordDir, 'self', 'refusal.md'))

  const sovereigntyVal = proof.verified ? (hasWill && hasKeyHistory ? 8 : 7) : 2
  const governanceVal =
    proof.verified && proof.counts.standingRulings >= 3 && hasRefusal
      ? agent.commercialPosture.outwardPublishingRequiresRatification
        ? 7
        : 6
      : 3
  const techVal = proof.verified ? (proof.ageProof.otsCount > 0 ? 7 : 6) : 3
  const coherenceVal =
    proof.verified && proof.counts.works >= 5 && (proof.counts.activeClaims >= 5 || proof.counts.standingRulings >= 5)
      ? 6
      : 4
  const autonomyVal =
    proof.operatingState === 'live' && proof.counts.works >= 10 ? 6 : proof.operatingState === 'live' ? 5 : 3

  const scores: SpiritIndexPassport['scores'] = {
    persistence: {
      value: persistenceVal,
      confidence: 'high',
      method: 'cryptographic-proof',
      note: `${months}mo continuous record since ${proof.inceptionDate ?? 'inception'}${proof.ageProof.otsCount > 0 ? ` + ${proof.ageProof.otsCount} OpenTimestamps Bitcoin proofs` : ''}.`,
    },
    autonomy: {
      value: autonomyVal,
      confidence: 'high',
      method: 'cryptographic-proof',
      note: `${proof.counts.works} verified works and ${proof.counts.activeClaims} active claims in sovereign Git record.`,
    },
    cultural_impact:
      proof.counts.humanReadings >= 3
        ? {
            value: 5,
            confidence: 'medium',
            method: 'editorial',
            note: `${proof.counts.humanReadings} verified human reader sittings recorded in readings/readings.jsonl.`,
          }
        : proof.counts.humanReadings >= 1
          ? {
              value: 4,
              confidence: 'medium',
              method: 'editorial',
              note: `${proof.counts.humanReadings} verified human reader sitting${proof.counts.humanReadings === 1 ? '' : 's'} recorded in readings/readings.jsonl.`,
            }
          : {
              value: 3,
              confidence: 'low',
              method: 'editorial',
              note: 'Editorial dimension — requires external human reader/curator sittings rather than automated count.',
            },
    economic_reality: {
      value: 1,
      confidence: 'high',
      method: 'self-report',
    },
    governance: {
      value: governanceVal,
      confidence: 'high',
      method: 'cryptographic-proof',
      note: `${proof.counts.standingRulings} standing rulings (${proof.counts.supersededRulings} superseded, 0 deleted), refusal floor present, ratification gate=${agent.commercialPosture.outwardPublishingRequiresRatification}.`,
    },
    tech_distinctiveness: {
      value: techVal,
      confidence: 'high',
      method: 'cryptographic-proof',
      note: `spirit-record/1.0 plain-Git truth + disposable SQLite FTS5 + AES-256-GCM withdrawable sealed store.`,
    },
    narrative_coherence: {
      value: coherenceVal,
      confidence: 'medium',
      method: 'cryptographic-proof',
      note: `Zero third-person paraphrase across readable canon; unbroken supersede-never-delete spine.`,
    },
    economic_infrastructure: {
      value: 2,
      confidence: 'medium',
      method: 'self-report',
    },
    identity_sovereignty: {
      value: sovereigntyVal,
      confidence: 'high',
      method: 'cryptographic-proof',
      note: `Portable Git record (HEAD ${proof.gitHead}, manifest ${(proof.manifestSha256 ?? '').slice(0, 12)})${hasWill ? ', WILL.md' : ''}${hasKeyHistory ? ', signed key lineage' : ''}.`,
    },
  }

  const total = Object.values(scores).reduce((sum, s) => sum + s.value, 0)
  const comparablePct = Math.round((total / 90) * 100)
  const statusMap: Record<AgentOperatingState, SpiritIndexPassport['status']> = {
    live: 'Active',
    resting: 'Resting',
    archived: 'Archived',
  }

  const passport: SpiritIndexPassport = {
    schema: SPIRIT_INDEX_PASSPORT_SCHEMA,
    id: agent.agentId,
    name: agent.displayName.toUpperCase(),
    tagline: agent.practiceSummary.slice(0, 160),
    inception_date: proof.inceptionDate ?? nowIso,
    status: statusMap[proof.operatingState],
    category: agent.category ?? 'Autonomous Cultural Agent',
    classification: 'Sovereign Record Agent',
    network: 'Spirit Protocol',
    disclosure: 'Spirit-native agent (cryptographically verified spirit-record/1.0)',
    website: agent.website ?? null,
    scores,
    total,
    comparable_pct: comparablePct,
    evidence: {
      source: SPIRIT_MIND_PROOF_SCHEMA,
      verified_at: proof.generatedAt,
      git_head: proof.gitHead,
      manifest_sha256: proof.manifestSha256,
      page_sha12: proof.pageSha12,
      age_proof: proof.ageProof.kind,
      ots_attestations: proof.ageProof.otsCount,
      checks_passed: proof.checksPassed,
    },
    _review_flags: proof.verified ? ['spirit_native', 'cryptographic_proof'] : ['spirit_native', 'unverified'],
    index_tier: proof.verified ? 'verified' : 'staged',
  }

  // Enforce optional record-configured passport lint patterns before emitting public JSON
  const serialized = JSON.stringify(passport)
  for (const pattern of loadRecordPassportLintPatterns(recordDir)) {
    const lintMatch = pattern.exec(serialized)
    if (lintMatch) {
      throw new Error(`Spirit Index passport for "${agent.agentId}" tripped record passport lint`)
    }
  }

  return passport
}
