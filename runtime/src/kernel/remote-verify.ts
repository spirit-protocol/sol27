/** Ask another agent's public address for its proof and passport, and check them (`spirit-record verify-url`). */
import { SPIRIT_INDEX_PASSPORT_SCHEMA, SPIRIT_MIND_PROOF_SCHEMA, type SpiritIndexPassport, type WellKnownSpiritMindProof } from './passport.ts'

const REQUIRED_VERIFY_CHECKS = [
  'manifest',
  'hashes',
  'self-page',
  'works-verbatim',
  'no-paraphrase',
  'spine-present',
  'supersede-keeps-old',
  'retired-with-correction',
  'provenance',
  'no-leak',
] as const

const PASSPORT_DIMENSIONS = [
  'persistence',
  'autonomy',
  'cultural_impact',
  'economic_reality',
  'governance',
  'tech_distinctiveness',
  'narrative_coherence',
  'economic_infrastructure',
  'identity_sovereignty',
] as const

export interface RemoteVerifyCheck {
  name: string
  ok: boolean
  detail: string
}

export interface RemoteVerifyResult {
  ok: boolean
  baseUrl: string
  agentId: string | null
  displayName: string | null
  indexTier: 'verified' | 'staged' | null
  totalScore: number | null
  latencyMs: number
  discovery: {
    llmsTxt: boolean
    skillMd: boolean
  }
  checks: RemoteVerifyCheck[]
  proof: WellKnownSpiritMindProof | null
  passport: SpiritIndexPassport | null
}

export async function verifyRemoteSpiritAgent(
  rawUrl: string,
  opts: { timeoutMs?: number } = {}
): Promise<RemoteVerifyResult> {
  const t0 = Date.now()
  const baseUrl = String(rawUrl ?? '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error(`verifyRemoteSpiritAgent requires an http:// or https:// base URL (received "${rawUrl}")`)
  }
  const timeoutMs = opts.timeoutMs ?? 8000
  const checks: RemoteVerifyCheck[] = []
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail })

  let rawProofText = ''
  let rawPassportText = ''
  let proof: WellKnownSpiritMindProof | null = null
  let passport: SpiritIndexPassport | null = null

  // 1. Fetch /.well-known/spirit-mind.json
  try {
    const res = await fetch(`${baseUrl}/.well-known/spirit-mind.json`, { signal: AbortSignal.timeout(timeoutMs) })
    rawProofText = await res.text()
    if (!res.ok) {
      add('well-known-http', false, `HTTP ${res.status} on /.well-known/spirit-mind.json`)
    } else {
      proof = JSON.parse(rawProofText) as WellKnownSpiritMindProof
      const shaOk = typeof proof.manifestSha256 === 'string' && /^[a-f0-9]{64}$/i.test(proof.manifestSha256)
      const ok =
        proof.schema === SPIRIT_MIND_PROOF_SCHEMA &&
        proof.recordFormat === 'spirit-record/1.0' &&
        proof.verified === true &&
        Boolean(proof.agentId) &&
        Boolean(proof.gitHead && proof.gitHead !== 'uninitialized') &&
        shaOk
      add(
        'well-known-http',
        ok,
        ok
          ? `agent=${proof.agentId} HEAD=${proof.gitHead} manifest=${proof.manifestSha256!.slice(0, 12)}`
          : `schema/verified/manifest invalid on /.well-known/spirit-mind.json`
      )
    }
  } catch (err) {
    add('well-known-http', false, err instanceof Error ? err.message : String(err))
  }

  // 2. Verify all 10 spirit-record/1.0 checks passed
  if (proof) {
    const passedSet = new Set(Array.isArray(proof.checksPassed) ? proof.checksPassed : [])
    const missing = REQUIRED_VERIFY_CHECKS.filter((c) => !passedSet.has(c))
    add(
      'checks-complete',
      missing.length === 0,
      missing.length === 0 ? `all 10/10 spirit-record/1.0 checks reported` : `missing checks: ${missing.join(', ')}`
    )
  } else {
    add('checks-complete', false, 'skipped (no proof payload)')
  }

  // 3. Fetch /api/spirit-index/passport.json
  try {
    const res = await fetch(`${baseUrl}/api/spirit-index/passport.json`, { signal: AbortSignal.timeout(timeoutMs) })
    rawPassportText = await res.text()
    if (!res.ok) {
      add('passport-http', false, `HTTP ${res.status} on /api/spirit-index/passport.json`)
    } else {
      passport = JSON.parse(rawPassportText) as SpiritIndexPassport
      const ok =
        passport.schema === SPIRIT_INDEX_PASSPORT_SCHEMA &&
        passport.index_tier === 'verified' &&
        (!proof || passport.id === proof.agentId)
      add(
        'passport-http',
        ok,
        ok
          ? `id=${passport.id} tier=${passport.index_tier} total=${passport.total}/90`
          : `passport schema/tier/id invalid`
      )
    }
  } catch (err) {
    add('passport-http', false, err instanceof Error ? err.message : String(err))
  }

  // 4. Cross-endpoint consistency (reject spoofed static passport diverging from live proof)
  if (proof && passport?.evidence) {
    const ev = passport.evidence
    const mismatches: string[] = []
    if (ev.git_head !== proof.gitHead) mismatches.push(`git_head (${ev.git_head} !== ${proof.gitHead})`)
    if (ev.manifest_sha256 !== proof.manifestSha256) mismatches.push('manifest_sha256 mismatch')
    if (ev.page_sha12 !== proof.pageSha12) mismatches.push('page_sha12 mismatch')
    if (ev.age_proof !== proof.ageProof?.kind) mismatches.push('age_proof mismatch')
    if (ev.ots_attestations !== proof.ageProof?.otsCount) mismatches.push('ots_attestations mismatch')
    add(
      'cross-endpoint-consistency',
      mismatches.length === 0,
      mismatches.length === 0 ? 'passport evidence matches well-known proof byte-for-byte' : mismatches.join('; ')
    )
  } else {
    add('cross-endpoint-consistency', false, 'skipped (missing proof or passport)')
  }

  // 5. Score math integrity
  if (passport?.scores) {
    const dims = PASSPORT_DIMENSIONS.map((d) => passport!.scores[d])
    const allValidInts = dims.every(
      (s) => s && typeof s.value === 'number' && Number.isInteger(s.value) && s.value >= 0 && s.value <= 10
    )
    const computedSum = dims.reduce((acc, s) => acc + (s?.value ?? 0), 0)
    const expectedPct = Math.round((computedSum / 90) * 100)
    const mathOk = allValidInts && passport.total === computedSum && passport.comparable_pct === expectedPct
    add(
      'score-math-integrity',
      mathOk,
      mathOk
        ? `9/9 dimensions valid; sum=${computedSum}/90 (${expectedPct}%)`
        : `invalid score math (reported total=${passport.total}, sum=${computedSum}, pct=${passport.comparable_pct})`
    )
  } else {
    add('score-math-integrity', false, 'skipped (missing scores)')
  }

  // 6. Honest age-proof rule (opentimestamps allowed ONLY when otsCount > 0)
  if (proof && passport?.evidence) {
    const honestAge =
      proof.ageProof.kind === 'opentimestamps'
        ? proof.ageProof.otsCount > 0 && passport.evidence.ots_attestations > 0
        : proof.ageProof.kind === 'git-chain'
    add(
      'honest-age-proof',
      honestAge,
      honestAge
        ? `${proof.ageProof.kind} (${proof.ageProof.otsCount} .ots proofs)`
        : `claimed opentimestamps with 0 .ots proofs`
    )
  } else {
    add('honest-age-proof', false, 'skipped (missing ageProof)')
  }

  // 7. Public payload non-empty check (no hardcoded lint terms in open runtime)
  add('passport-payload', rawProofText.length > 0 && rawPassportText.length > 0, 'present')

  // 8. Machine discovery endpoints (/llms.txt & /SKILL.md)
  let llmsTxt = false
  let skillMd = false
  try {
    const [rLlms, rSkill] = await Promise.all([
      fetch(`${baseUrl}/llms.txt`, { signal: AbortSignal.timeout(timeoutMs) }),
      fetch(`${baseUrl}/SKILL.md`, { signal: AbortSignal.timeout(timeoutMs) }),
    ])
    llmsTxt = rLlms.ok
    skillMd = rSkill.ok
  } catch {
    // non-fatal probe error handled below
  }
  add(
    'machine-discovery',
    llmsTxt && skillMd,
    `llms.txt=${llmsTxt ? '200' : 'missing'}, SKILL.md=${skillMd ? '200' : 'missing'}`
  )

  return {
    ok: checks.every((c) => c.ok),
    baseUrl,
    agentId: proof?.agentId ?? passport?.id ?? null,
    displayName: proof?.displayName ?? passport?.name ?? null,
    indexTier: passport?.index_tier ?? null,
    totalScore: passport?.total ?? null,
    latencyMs: Date.now() - t0,
    discovery: { llmsTxt, skillMd },
    checks,
    proof,
    passport,
  }
}
