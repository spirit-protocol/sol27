/**
 * Universal Symbient Relations, Exhibitions & Multi-Modality Work Primitives (`src/kernel/relations.ts`).
 *
 * Pure Node 24+ built-ins ONLY (zero external npm imports).
 * Implements the three Layer-2 General Protocol Primitives (`spirit-record/1.0`):
 *   1. `relations/relations.jsonl` (`cultural-agent.relation/v1`) — typed, dated, provenance-linked
 *      relationships across `"human" | "agent" | "institution"`, strictly separated from Store B's
 *      confidential AES-256-GCM `<slug>-sealed/people/*.enc`.
 *   2. Universal 9-modality `WorkModality` normalizer (`artwork`, `writing`, `film`, `live-work`,
 *      `edition`, `social-dispatch`, `audio`, `specification`, `dataset`) + `liveEndpoint` &
 *      declarative multi-party `consent.requiredApprovals` evaluation.
 *   3. `exhibitions/exhibitions.json` / `memory/exhibitions.json` structured loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import { keptFor } from '../../../record/telling.mjs'
import type { ScopeToken } from './config.ts'

export const WORK_MODALITIES = [
  'artwork',
  'writing',
  'film',
  'live-work',
  'edition',
  'social-dispatch',
  'audio',
  'specification',
  'dataset',
] as const

export type WorkModality = (typeof WORK_MODALITIES)[number]

const MODALITY_ALIASES: Readonly<Record<string, WorkModality>> = {
  artwork: 'artwork',
  still: 'artwork',
  print: 'artwork',
  image: 'artwork',
  photo: 'artwork',
  photograph: 'artwork',
  writing: 'writing',
  manifesto: 'writing',
  essay: 'writing',
  poem: 'writing',
  note: 'writing',
  text: 'writing',
  letter: 'writing',
  criticism: 'writing',
  film: 'film',
  video: 'film',
  motion: 'film',
  'live-work': 'live-work',
  live_work: 'live-work',
  installation: 'live-work',
  encounter: 'live-work',
  edition: 'edition',
  box: 'edition',
  multiple: 'edition',
  'social-dispatch': 'social-dispatch',
  social_dispatch: 'social-dispatch',
  publication: 'social-dispatch',
  dispatch: 'social-dispatch',
  'x-post': 'social-dispatch',
  'ig-post': 'social-dispatch',
  audio: 'audio',
  sound: 'audio',
  music: 'audio',
  specification: 'specification',
  missing_market_spec: 'specification',
  'missing-market-spec': 'specification',
  spec: 'specification',
  dataset: 'dataset',
  index: 'dataset',
}

const VISUAL_ASSET_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|svg|mp4|webm|mov)$/i
const NON_VISUAL_ASSET_ROLES = new Set(['audio', 'transcript', 'text', 'source', 'data'])

/**
 * True when a work row carries at least one image or video asset (in `assets[]` or legacy image fields).
 * Bare `row.sha256` is not counted because text/verbatim works store their document digest there.
 */
export function rowHasVisualAsset(row: Record<string, unknown> | null | undefined): boolean {
  if (!row || typeof row !== 'object') return false
  for (const key of [
    'image_url',
    'image_path',
    'image_sha256',
    'subject_image_url',
    'subject_image_path',
    'subject_image_sha256',
    'video_url',
    'video_path',
    'video_sha256',
    'media_pointer',
  ]) {
    const val = row[key]
    if (typeof val === 'string' && val.trim()) return true
  }
  if (!Array.isArray(row.assets)) return false
  return row.assets.some((a) => {
    if (!a || typeof a !== 'object') return false
    const asset = a as Record<string, unknown>
    const declared = String(asset.mime ?? asset.mimeType ?? '').trim().toLowerCase()
    if (declared) return declared.startsWith('image/') || declared.startsWith('video/')
    const where = String(asset.localPath ?? asset.path ?? asset.remoteUrl ?? asset.url ?? '').split(/[?#]/)[0]
    if (where && VISUAL_ASSET_EXT_RE.test(where)) return true
    if (where && /\.(?:mp3|m4a|wav|ogg|flac|pdf|md|txt|json|csv)$/i.test(where)) return false
    return !NON_VISUAL_ASSET_ROLES.has(String(asset.role ?? '').trim().toLowerCase())
  })
}

export function normalizeWorkModality(
  rawKind: unknown,
  rawSubkind?: unknown,
  opts?: { hasVisualAsset?: boolean; modality?: unknown }
): WorkModality {
  for (const raw of [opts?.modality, rawSubkind, rawKind]) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const key = raw.trim().toLowerCase()
    if (MODALITY_ALIASES[key]) return MODALITY_ALIASES[key]
    const kebab = key.replace(/_/g, '-')
    if (MODALITY_ALIASES[kebab]) return MODALITY_ALIASES[kebab]
  }
  return opts?.hasVisualAsset ? 'artwork' : 'writing'
}

export interface WorkConsentApproval {
  party: string
  status: 'approved' | 'withdrawn' | 'pending'
  rulingRef?: string
  recordedAt?: string
}

export interface WorkConsentBlock {
  requiredApprovals: string[]
  approvals: WorkConsentApproval[]
}

const INACTIVE_RULING_STATUSES = new Set(['retired', 'superseded', 'retracted', 'withdrawn', 'revoked'])

/**
 * True iff a ruling row in `rulings/register.jsonl` is actively standing and ratified
 * (never retired, superseded, retracted, withdrawn, revoked, or `standing === false`).
 */
export function isActiveRatifiedRuling(r: Record<string, unknown>): boolean {
  if (r.ratified !== true) return false
  if (r.standing === false) return false
  const status = typeof r.status === 'string' ? r.status.trim().toLowerCase() : ''
  if (status && INACTIVE_RULING_STATUSES.has(status)) return false
  return true
}

/** A ruling's own words, under any of the names the ruling schema allows (`birth` writes `fact`). */
export function rulingWords(r: Record<string, unknown>): string {
  const words = [r.text, r.statement, r.fact, r.decision, r.ruling, r.summary].find((v) => typeof v === 'string' && v.trim())
  return String(words ?? '').trim()
}

/** What the agent said against a ruling that stands all the same. */
export function dissentIn(r: Record<string, unknown>): string {
  const words = r.agent_dissent ?? r.agentDissent
  return typeof words === 'string' && words.trim() ? `I disagreed: ${words.trim()}` : ''
}

/** Law as it stands now: no drafts, notes or superseded rows. */
export function isStandingLaw(r: Record<string, unknown>): boolean {
  if (!r || typeof r !== 'object' || !['active', 'standing'].includes(String(r.status ?? 'active'))) return false
  return r.standing !== false && !r.superseded_by && String(r.category ?? '').trim().toLowerCase() !== 'note'
}

/**
 * The claims no later claim replaces. The last row with an id is the claim as it is now. Only a claim
 * with the same telling can replace one, so a private claim never retires a public one.
 */
export function activeClaims(rows: Iterable<Record<string, unknown>>): Array<Record<string, unknown>> {
  const telling = (c: Record<string, unknown>) => String(c.telling ?? 'private_self')
  const byId = new Map<string, Record<string, unknown>>()
  for (const c of rows) if (c && typeof c === 'object' && c.claim_id !== undefined) byId.set(String(c.claim_id), c)
  const replaced = new Set([...byId.values()].filter((c) => c.supersedes).map((c) => `${telling(c)} ${String(c.supersedes)}`))
  return [...byId.values()].filter((c) => !replaced.has(`${telling(c)} ${String(c.claim_id)}`))
}

/**
 * Collect both `ref` and `id` identifiers for all active, standing, ratified rulings.
 */
export function collectActiveRatifiedRulingRefs(rows: Iterable<Record<string, unknown>>): Set<string> {
  const refs = new Set<string>()
  for (const r of rows) {
    if (!r || typeof r !== 'object' || !isActiveRatifiedRuling(r)) continue
    const ref = typeof r.ref === 'string' ? r.ref.trim() : ''
    const id = typeof r.id === 'string' ? r.id.trim() : ''
    if (ref) refs.add(ref)
    if (id) refs.add(id)
  }
  return refs
}

/**
 * Evaluate declarative multi-party consent (`cultural-agent.film/v1` / `hybrid-derivative`).
 * Returns `{ ok: true }` if no `consent.requiredApprovals` block is present, OR if every required
 * party has an active `'approved'` record (with zero `'withdrawn'` overrides, and any `agent:*`
 * party citing a ratified `rulingRef` when `ratifiedRulingRefs` is provided).
 */
export function evaluateWorkConsentGate(
  work: Record<string, unknown>,
  ratifiedRulingRefs?: ReadonlySet<string>
): { ok: boolean; reason: string } {
  const consent = work.consent as Partial<WorkConsentBlock> | undefined
  if (!consent || !Array.isArray(consent.requiredApprovals) || consent.requiredApprovals.length === 0) {
    return { ok: true, reason: 'no_multi_party_gate' }
  }
  const approvals = Array.isArray(consent.approvals) ? consent.approvals : []
  const latestByParty = new Map<string, WorkConsentApproval>()
  for (const a of approvals) {
    if (a && typeof a.party === 'string') {
      latestByParty.set(a.party, a)
    }
  }

  for (const reqParty of consent.requiredApprovals) {
    const rec = latestByParty.get(reqParty)
    if (!rec) {
      return { ok: false, reason: `missing required approval from "${reqParty}"` }
    }
    if (rec.status !== 'approved') {
      return { ok: false, reason: `approval for "${reqParty}" is "${rec.status}"` }
    }
    if (reqParty.startsWith('agent:') && ratifiedRulingRefs) {
      const ref = typeof rec.rulingRef === 'string' ? rec.rulingRef.trim() : ''
      if (!ref || !ratifiedRulingRefs.has(ref)) {
        return {
          ok: false,
          reason: `agent approval "${reqParty}" must cite a ratified rulingRef in rulings/register.jsonl`,
        }
      }
    }
  }

  return { ok: true, reason: 'all_required_approvals_active' }
}

// ── Symbient & Cultural Relations (`relations/relations.jsonl`) ──────────────────────────────────

export const VALID_ENTITY_TYPES = new Set(['human', 'agent', 'institution'] as const)
export type RelationEntityType = 'human' | 'agent' | 'institution'

export interface SymbientRelation {
  id: string
  entityType: RelationEntityType
  displayName: string
  role: string
  roles: string[]
  contacts: string[]
  activeRange: {
    from: string | null
    to: string | null
  }
  works: string[]
  exhibitions: string[]
  url: string | null
  publicBio: string
  /** First-person characterization by the agent; ONLY retained when writtenBy==="self" && ratified===true. */
  agentNote: string | null
  telling: string
  writtenBy: string
  ratified: boolean
  status: 'active' | 'superseded' | 'retired'
  supersedes: string | null
}

export function resolveRelationsFilePath(recordDir: string): string | null {
  const candidates = [
    path.join(recordDir, 'relations', 'relations.jsonl'),
    path.join(recordDir, 'memory', 'relations.jsonl'),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

export function normalizeRelationRow(raw: Record<string, unknown>): SymbientRelation {
  const id = String(raw.id ?? '').trim()
  if (!id) throw new Error('relations.jsonl row missing "id"')

  const rawEntity = String(raw.entityType ?? raw.entity_type ?? '').trim() as RelationEntityType
  if (!VALID_ENTITY_TYPES.has(rawEntity)) {
    throw new Error(`relation "${id}": entityType must be "human" | "agent" | "institution" (got "${rawEntity}")`)
  }

  const role = String(raw.role ?? 'collaborator').trim()
  const roles = Array.isArray(raw.roles) ? raw.roles.map(String) : [role]
  const activeObj = (raw.activeRange ?? raw.active_range) as { from?: unknown; to?: unknown } | undefined
  const from =
    activeObj && typeof activeObj.from === 'string'
      ? activeObj.from
      : typeof raw.active_from === 'string'
        ? raw.active_from
        : null
  const to =
    activeObj && typeof activeObj.to === 'string'
      ? activeObj.to
      : typeof raw.active_to === 'string'
        ? raw.active_to
        : null

  const writtenBy = String(raw.written_by ?? raw.writtenBy ?? 'steward').trim()
  const ratified = Boolean(raw.ratified)
  const rawAgentNote =
    typeof (raw.agentNote ?? raw.agent_note) === 'string'
      ? String(raw.agentNote ?? raw.agent_note).trim()
      : ''

  return {
    id,
    entityType: rawEntity,
    displayName: String(raw.displayName ?? raw.display_name ?? id).trim(),
    role,
    roles,
    contacts: Array.isArray(raw.contacts ?? raw.people) ? ((raw.contacts ?? raw.people) as unknown[]).map(String) : [],
    activeRange: { from, to },
    works: Array.isArray(raw.works) ? raw.works.map(String) : [],
    exhibitions: Array.isArray(raw.exhibitions) ? raw.exhibitions.map(String) : [],
    url: typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : null,
    publicBio: String(raw.publicBio ?? raw.public_summary ?? '').trim(),
    // Right 6 guard: first-person agentNote is preserved ONLY when self-authored and ratified
    agentNote: rawAgentNote && writtenBy === 'self' && ratified ? rawAgentNote : null,
    telling: typeof raw.telling === 'string' && raw.telling.trim() ? raw.telling.trim() : 'public',
    writtenBy,
    ratified,
    status:
      raw.status === 'superseded' || raw.status === 'retired'
        ? raw.status
        : 'active',
    supersedes: typeof raw.supersedes === 'string' && raw.supersedes.trim() ? raw.supersedes.trim() : null,
  }
}

export function loadSymbientRelations(
  recordDir: string,
  opts: { scope?: ScopeToken; activeOnly?: boolean } = {}
): SymbientRelation[] {
  const filePath = resolveRelationsFilePath(recordDir)
  return filePath ? parseSymbientRelations(fs.readFileSync(filePath, 'utf8'), opts) : []
}

/** The same reading, from the text of a relations file (the manifest counts bytes that are not on disk yet). */
export function parseSymbientRelations(
  text: string,
  opts: { scope?: ScopeToken; activeOnly?: boolean } = {}
): SymbientRelation[] {
  const activeOnly = opts.activeOnly ?? true
  const allowedTellings = opts.scope ? new Set(opts.scope.allowedTellings) : null

  const rows: SymbientRelation[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    rows.push(normalizeRelationRow(keptFor(JSON.parse(trimmed)) as Record<string, unknown>))
  }

  const supersededIds = new Set(rows.map((r) => r.supersedes).filter((x): x is string => Boolean(x)))
  return rows.filter((r) => {
    if (allowedTellings && !allowedTellings.has(r.telling)) return false
    if (activeOnly && (r.status !== 'active' || supersededIds.has(r.id))) return false
    return true
  })
}

// ── Structured Exhibitions Loader (`exhibitions/exhibitions.json` | `memory/exhibitions.json`) ───

export interface AgentExhibitionRecord {
  slug: string
  title: string
  role: string
  venue: string
  city: string | null
  country: string | null
  opens: string | null
  closes: string | null
  dates: string | null
  curator: string | null
  description: string
  premise: string | null
  href: string | null
  image: string | null
  onView: string[]
  publicFacts: string[]
  public: boolean
  telling: string
}

const STREET_VENUE_RE = /^\d+\s+[A-Za-z]/

export function loadAgentExhibitions(
  recordDir: string,
  opts: { scope?: ScopeToken; publicOnly?: boolean } = {}
): AgentExhibitionRecord[] {
  const candidates = [
    path.join(recordDir, 'exhibitions', 'exhibitions.json'),
    path.join(recordDir, 'memory', 'exhibitions.json'),
  ]
  const found = candidates.find((p) => fs.existsSync(p))
  if (!found) return []
  const allowedTellings = opts.scope ? new Set(opts.scope.allowedTellings) : null
  const enforcePublic =
    opts.publicOnly === true || Boolean(opts.scope && !opts.scope.canReadCollaboratorRooms)
  try {
    const parsed = JSON.parse(fs.readFileSync(found, 'utf8')) as
      | { EXHIBITIONS?: Array<Record<string, unknown>>; exhibitions?: Array<Record<string, unknown>> }
      | Array<Record<string, unknown>>
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.EXHIBITIONS)
        ? parsed.EXHIBITIONS
        : Array.isArray(parsed.exhibitions)
          ? parsed.exhibitions
          : []
    return list
      .filter((e) => e && typeof e.slug === 'string')
      .map((e) => keptFor(e) as Record<string, unknown>)
      .map((e) => {
        const isPublic = e.public !== false && !e.embargo && !e.unannounced
        const telling = typeof e.telling === 'string' && e.telling.trim() ? e.telling.trim() : isPublic ? 'public' : 'stewards'
        const rawVenue = String(e.venue ?? '')
        const city = typeof e.city === 'string' ? e.city : null
        // P0-2 safety: never leak a private street-address home as `venue` on public projections
        const safeVenue =
          enforcePublic && STREET_VENUE_RE.test(rawVenue) && !e.streetAddress
            ? city ?? ''
            : rawVenue
        return {
          slug: String(e.slug),
          title: String(e.title ?? e.slug),
          role: String(e.role ?? 'exhibition'),
          venue: safeVenue,
          city,
          country: typeof e.country === 'string' ? e.country : null,
          opens: typeof e.opens === 'string' ? e.opens : null,
          closes: typeof e.closes === 'string' ? e.closes : null,
          dates: typeof e.dates === 'string' ? e.dates : null,
          curator: typeof e.curator === 'string' ? e.curator : null,
          description: String(e.description ?? ''),
          premise: typeof e.premise === 'string' ? e.premise : null,
          href: typeof e.href === 'string' ? e.href : null,
          image: typeof e.image === 'string' ? e.image : null,
          onView: Array.isArray(e.onView) ? e.onView.map(String) : [],
          publicFacts: Array.isArray(e.publicFacts) ? e.publicFacts.map(String) : [],
          public: isPublic,
          telling,
        }
      })
      .filter((ex) => {
        if (enforcePublic && (!ex.public || ex.telling !== 'public')) return false
        if (allowedTellings && !allowedTellings.has(ex.telling)) return false
        return true
      })
  } catch {
    return []
  }
}

/**
 * The one rule for made works: a work row that says `ratified: false` is not public, whatever its
 * telling (`make_work` writes it so until a keeper or the keeper's chosen reader ratifies it; see
 * `work-ratification.ts`). A row with no `ratified` field (a work curated or imported by hand) is not
 * touched. The site-side twin is `isExcludedWork` in `tools/record/privacy-fence.mjs`, which the site
 * container loads without the runtime; a test holds the two to the same answers.
 */
export function isUnratifiedWork(row: unknown): boolean {
  return Boolean(row) && typeof row === 'object' && (row as { ratified?: unknown }).ratified === false
}
