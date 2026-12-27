import { applyLabels, hangRooms, readRelease } from './release.mjs'
// Universal Plain-Git `<agent>-record/` Spatial Scene Compiler (`sol27`-hardened).
//
// Design invariants:
//   - Contains ZERO artist-specific PII, street addresses, or embargoed venue names.
//   - Strict public scope fence matching `sol27/src/kernel/compose.ts`:
//       * self/ -> ONLY self/page.md enters public mode (self-memory.md, origins.md, etc. sealed)
//       * rulings/register.jsonl -> public mode requires row.public === true || row.telling === 'public'
//       * claims/claims.jsonl -> public requires telling === 'public'; stewards allows ONLY public|stewards
//       * rooms/*, journal/*, receipts/* -> NEVER read
//       * privacy/markers.json + LOCAL_FS_PATH_RE -> NFKC-normalized, ReDoS-guarded, ALWAYS active
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { keptFor } from '../../record/telling.mjs'
import { validateRecord } from '../../record/validate.mjs'
import { createMediaResolver } from '../media-resolver.mjs'
import {
  claim,
  firstHeadingOrLine,
  formatMonthLabel,
  formatShortMonthYear,
  frameSizeFromAsset,
  ISO_DATE_RE,
  normalizeEntityType,
  normalizeLiveEndpoint,
  normalizePhysicalSpec,
  normalizeWorkModality,
  parseCasSha256,
  parseDurationSec,
  readJsonlSafe,
  readJsonSafe,
  rowHasAudioAsset,
  rowHasVisualAsset,
  sanitizeTextSubtitle,
  sha256Text,
  slugify,
  stripFrontmatter,
  toIsoDate,
  unwrapStructuredPublicationProse,
  VISUAL_WORK_MODALITIES,
  WORK_MODALITIES,
} from './normalizers.mjs'
import * as privacyFence from './privacy-fence.mjs'
import { resolveVocabulary } from '../../src/vocabulary.js'
import { TEXT_ROOMS, TEXT_ROOM_MODALITIES, practicePlaceForText, textRoomModality } from '../../src/text-rooms.js'
import {
  buildEmbargoedVenuePatterns,
  filterSelfFocusedPublicFacts,
  hasValidHybridConsent,
  isClaimAllowedForMode,
  isCommercialClaimAttribute,
  isCrossingOrExcludedWork,
  isEmbargoedExhibition,
  isEmbargoedSlug,
  isRulingAllowedForMode,
  isStreetVenue,
  loadPrivacyPatterns,
  PRIVATE_SCOPE_RE,
  redactEmbargoPatterns,
  sanitizePublicClaimRow,
  scrubPriceMetadata,
  scrubPublishedText,
  scrubRetiredPublicCopy,
  scrubStreetAddress,
  scrubText,
  stripPrices,
} from './privacy-fence.mjs'

const DEFAULT_SKINS = {
  vitrine: {
    id: 'vitrine-gallery',
    bg: '#0c0d0f',
    surface: '#14161a',
    ink: '#f4f4f2',
    muted: '#9498a1',
    border: '#2c2f36',
    accent: '#ffffff',
    fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#ecebe6',
      floor: '#565550',
      ceiling: '#f6f5f1',
      light: '#eef0f3',
      bg: '#dfe2e7',
      photographed: '#f6f6f4',
      plan: '#98a8b8',
      inferred: '#d9a45b',
      thread: '#8fd4c8',
      correction: '#e26a5a',
    },
  },
  monolith: {
    id: 'monolith-concrete',
    bg: '#09090a',
    surface: '#111214',
    ink: '#f0f0ee',
    muted: '#888c94',
    border: '#26282d',
    accent: '#e8e8e4',
    fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#dcdbd6',
      floor: '#3d3c39',
      ceiling: '#ecebe7',
      light: '#e4e6ea',
      bg: '#cfd2d8',
      photographed: '#f2f2f0',
      plan: '#90a0b0',
      inferred: '#d29e54',
      thread: '#84cabd',
      correction: '#de6555',
    },
  },
  atelier: {
    id: 'atelier-linen',
    bg: '#141210',
    surface: '#1c1916',
    ink: '#f4efe6',
    muted: '#a79e92',
    border: '#352f29',
    accent: '#e6c999',
    fontDisplay: 'Georgia, "Times New Roman", serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#ebe4d6',
      floor: '#5d5347',
      ceiling: '#f5f0e6',
      light: '#efe8da',
      bg: '#dfd6c5',
      photographed: '#f7f2e8',
      plan: '#8aa3ad',
      inferred: '#d99a4a',
      thread: '#76b5a5',
      correction: '#d96050',
    },
  },
  salon: {
    id: 'salon-museum',
    bg: '#121010',
    surface: '#1a1717',
    ink: '#f3eee8',
    muted: '#a39a91',
    border: '#332d2b',
    accent: '#d8b98a',
    fontDisplay: 'Georgia, "Times New Roman", serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#e4ded4',
      floor: '#48413a',
      ceiling: '#f2ede5',
      light: '#ece5da',
      bg: '#d8d0c4',
      photographed: '#f5f0e8',
      plan: '#8d9fa8',
      inferred: '#d49648',
      thread: '#7ab3a4',
      correction: '#d86252',
    },
  },
  obsidian: {
    id: 'obsidian-gallery',
    bg: '#07080a',
    surface: '#101216',
    ink: '#f3f3f1',
    muted: '#8b909a',
    border: '#242830',
    accent: '#ffffff',
    fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#26282e',
      floor: '#17181c',
      ceiling: '#1f2126',
      light: '#d8dde6',
      bg: '#121418',
      photographed: '#f0f0ee',
      plan: '#8ca2b8',
      inferred: '#d9a45b',
      thread: '#8fd4c8',
      correction: '#e26a5a',
    },
  },
  slate: {
    id: 'slate-gallery',
    bg: '#0d1014',
    surface: '#151a20',
    ink: '#eef1f5',
    muted: '#8f99a6',
    border: '#2a323d',
    accent: '#d9e4f2',
    fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#d8dee6',
      floor: '#47505c',
      ceiling: '#e6ebf0',
      light: '#e2e9f2',
      bg: '#ccd4de',
      photographed: '#f2f5f8',
      plan: '#7f9cb8',
      inferred: '#d49d56',
      thread: '#7ec4b8',
      correction: '#de6758',
    },
  },
  monochrome: {
    id: 'monochrome-gallery',
    bg: '#0b0b0c',
    surface: '#121316',
    ink: '#f2f2f0',
    muted: '#8e9299',
    border: '#2a2c31',
    accent: '#ffffff',
    fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#e2e1dc',
      floor: '#4c4b47',
      ceiling: '#f3f2ee',
      light: '#e9ebee',
      bg: '#d9dce2',
      photographed: '#f4f4f2',
      plan: '#98a8b8',
      inferred: '#d9a45b',
      thread: '#8fd4c8',
      correction: '#e26a5a',
    },
  },
  linen: {
    id: 'warm-linen-archive',
    bg: '#141210',
    surface: '#1c1916',
    ink: '#f4efe6',
    muted: '#a79e92',
    border: '#352f29',
    accent: '#e6c999',
    fontDisplay: 'Georgia, "Times New Roman", serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: {
      wall: '#ebe4d6',
      floor: '#5d5347',
      ceiling: '#f5f0e6',
      light: '#efe8da',
      bg: '#dfd6c5',
      photographed: '#f7f2e8',
      plan: '#8aa3ad',
      inferred: '#d99a4a',
      thread: '#76b5a5',
      correction: '#d96050',
    },
  },
}

const PRESS_ROLES = new Set(['critic', 'journalist', 'press', 'media', 'essayist'])
const CONTEXT_ROLES = new Set(['venue', 'platform', 'origin-platform', 'protocol', 'registry', 'museum', 'gallery', 'exhibitor'])
const HEX_SHA_RE = /^[a-f0-9]{7,40}$/i
const VALID_SPATIAL_EPISTEMIC = new Set(['photographed', 'plan', 'rendering', 'inferred'])

function formatCommitPin(commit) {
  const s = String(commit ?? '').trim()
  if (HEX_SHA_RE.test(s)) return s.slice(0, 7)
  return s || 'uncommitted'
}

function normalizeForEmbargoFallback(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
}

function matchesEmbargo(text, patterns) {
  if (!patterns || patterns.length === 0 || typeof text !== 'string' || !text) return false
  if (typeof privacyFence.matchesEmbargoPatterns === 'function') {
    return privacyFence.matchesEmbargoPatterns(text, patterns)
  }
  const norm = normalizeForEmbargoFallback(text)
  const asciiFolded = norm.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  for (const re of patterns) {
    if (!(re instanceof RegExp)) continue
    re.lastIndex = 0
    if (re.test(norm)) return true
    re.lastIndex = 0
    if (asciiFolded !== norm && re.test(asciiFolded)) return true
  }
  return false
}

function objectMatchesEmbargo(obj, patterns) {
  if (!patterns || patterns.length === 0 || !obj) return false
  if (typeof privacyFence.objectMatchesEmbargoPatterns === 'function') {
    return privacyFence.objectMatchesEmbargoPatterns(obj, patterns)
  }
  const visit = (val) => {
    if (typeof val === 'string') return matchesEmbargo(val, patterns)
    if (Array.isArray(val)) return val.some(visit)
    if (val && typeof val === 'object') return Object.values(val).some(visit)
    return false
  }
  return visit(obj)
}

function isTruthyFlag(v) {
  if (v === true) return true
  if (typeof v === 'string' && v.trim().toLowerCase() === 'true') return true
  return false
}

function isFalsyFlag(v) {
  if (v === false) return true
  if (typeof v === 'string' && v.trim().toLowerCase() === 'false') return true
  return false
}

/**
 * Pure-fs Git HEAD reader (sub-millisecond, zero subprocess) for cache invalidation.
 * Handles standard `.git/` directories, `.git` worktree files, AND snapshot-only
 * deployments without `.git/` (falling back to `git_head` in CROSSING-MANIFEST.json / MANIFEST.json).
 * Strictly rejects non-hex refs (e.g. unborn `refs/heads/main` -> `'uncommitted'`).
 */
export function readGitHead(recordDir) {
  if (!recordDir || !existsSync(recordDir)) return 'no-git'
  try {
    let gitDir = join(recordDir, '.git')
    if (!existsSync(gitDir)) {
      for (const mf of ['CROSSING-MANIFEST.json', 'MANIFEST.json']) {
        const parsed = readJsonSafe(join(recordDir, mf))
        const pinned = parsed?.git_head ?? parsed?.sourceCommit ?? parsed?.commit
        if (typeof pinned === 'string' && HEX_SHA_RE.test(pinned.trim())) return pinned.trim()
      }
      return 'no-git'
    }
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, 'utf8'))
      if (!m) return 'no-git'
      gitDir = resolve(recordDir, m[1].trim())
    }
    const headPath = join(gitDir, 'HEAD')
    if (!existsSync(headPath)) return 'uncommitted'
    const headRaw = readFileSync(headPath, 'utf8').trim()
    if (headRaw.startsWith('ref:')) {
      const refName = headRaw.slice(4).trim()
      const commondirPath = join(gitDir, 'commondir')
      const commonDir = existsSync(commondirPath)
        ? resolve(gitDir, readFileSync(commondirPath, 'utf8').trim())
        : gitDir
      for (const dir of [gitDir, commonDir]) {
        const refPath = join(dir, refName)
        if (existsSync(refPath)) {
          const sha = readFileSync(refPath, 'utf8').trim()
          if (HEX_SHA_RE.test(sha)) return sha
        }
        const packedPath = join(dir, 'packed-refs')
        if (existsSync(packedPath)) {
          for (const line of readFileSync(packedPath, 'utf8').split('\n')) {
            if (line.endsWith(` ${refName}`)) {
              const sha = line.split(' ')[0].trim()
              if (HEX_SHA_RE.test(sha)) return sha
            }
          }
        }
      }
      return 'uncommitted'
    }
    return HEX_SHA_RE.test(headRaw) ? headRaw : 'uncommitted'
  } catch {
    return 'no-git'
  }
}

function resolveCleanPublicationTitle(rawTitle, tid, cleanBody) {
  const t = String(rawTitle ?? '').trim()
  if (t && !/^pub[_-]/i.test(t)) return t
  const firstLine = String(cleanBody ?? '').split('\n').map((s) => s.trim()).find(Boolean) ?? ''
  if (!firstLine) return t || tid
  const sentence = firstLine.split(/(?<=[.!?—:])\s+/)[0].replace(/[.!?—:]+$/, '').trim()
  if (sentence.length >= 6 && sentence.length <= 68) return sentence
  const clipped = firstLine.slice(0, 56)
  const sp = clipped.lastIndexOf(' ')
  return `${(sp > 20 ? clipped.slice(0, sp) : clipped).replace(/[,;:\-–—\s]+$/, '')}…`
}

function loadExternalWitness({ absRecordDir, scrub, recordDate }) {
  const fromJsonl = readJsonlSafe(join(absRecordDir, 'witness', 'witness.jsonl'))
  const fromMemory = readJsonSafe(join(absRecordDir, 'memory', 'witness.json'))
  const existingRows = fromJsonl.length > 0
    ? fromJsonl
    : (Array.isArray(fromMemory?.witness) ? fromMemory.witness : Array.isArray(fromMemory) ? fromMemory : [])
  if (existingRows.length > 0) {
    return existingRows
      .filter((w) => w && typeof w === 'object' && (!w.telling || w.telling === 'public'))
      .map((w, idx) => ({
        id: slugify(w.id ?? w.title, `witness-${idx + 1}`),
        title: scrub(String(w.title ?? '')),
        outlet: scrub(String(w.outlet ?? w.source ?? '')),
        author: scrub(String(w.author ?? w.by ?? '')),
        date: toIsoDate(w.date, recordDate),
        kind: String(w.kind ?? 'witness'),
        ...(w.url ? { url: String(w.url) } : {}),
        ...(w.summary ? { summary: scrubRetiredPublicCopy(scrub(stripPrices(String(w.summary)))) } : {}),
        ...(w.sha256 ? { sha256: String(w.sha256) } : {}),
        ...(w.responseTitle ? { responseTitle: scrub(String(w.responseTitle)) } : {}),
        ...(w.responseExcerpt ? { responseExcerpt: scrub(String(w.responseExcerpt)) } : {}),
        ...(Array.isArray(w.responseSlugs) && w.responseSlugs.length ? { responseSlugs: w.responseSlugs } : {}),
        exhibitionIds: Array.isArray(w.exhibitionIds) ? w.exhibitionIds : [],
        workIds: Array.isArray(w.workIds) ? w.workIds : [],
        relationshipIds: Array.isArray(w.relationshipIds) ? w.relationshipIds : [],
        authorshipLayer: w.authorshipLayer ?? 'witness-external',
      }))
  }
  return []
}

function loadForecastIssues({ absRecordDir }) {
  const fromMemory = readJsonSafe(join(absRecordDir, 'memory', 'forecast-issues.json'))
  const existing = Array.isArray(fromMemory?.issues) ? fromMemory.issues : Array.isArray(fromMemory) ? fromMemory : null
  return existing && existing.length > 0 ? existing : []
}

/**
 * Load declarative cultural-agent.spatial/v1 manifest (standing layout.json + optional exhibition overlay).
 * Strictly declarative — raw 3D coordinate arrays are intentionally ignored.
 */
export function loadDeclarativeSpatialConfig(absRecordDir, exhibitionSlug = '', externalLayoutPath = '') {
  const standing =
    (externalLayoutPath && existsSync(externalLayoutPath) ? readJsonSafe(externalLayoutPath) : null) ??
    readJsonSafe(join(absRecordDir, 'spatial', 'layout.json'))
  const exhibitionsDir = join(absRecordDir, 'spatial', 'exhibitions')
  const availableExhibitions = existsSync(exhibitionsDir)
    ? readdirSync(exhibitionsDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/i, ''))
        .sort()
    : []
  let showOverlay = null
  if (exhibitionSlug && availableExhibitions.includes(exhibitionSlug)) {
    showOverlay = readJsonSafe(join(exhibitionsDir, `${exhibitionSlug}.json`))
  }
  if (!standing && !showOverlay) {
    return { config: null, availableExhibitions, activeExhibition: null }
  }
  const merged = {
    ...(standing ?? {}),
    ...(showOverlay ?? {}),
    roomTitles: { ...(standing?.roomTitles ?? {}), ...(showOverlay?.roomTitles ?? {}) },
    roomLabels: { ...(standing?.roomLabels ?? {}), ...(showOverlay?.roomLabels ?? {}) },
    wallPlaques: { ...(standing?.wallPlaques ?? {}), ...(showOverlay?.wallPlaques ?? {}) },
    guideNotes: { ...(standing?.guideNotes ?? {}), ...(showOverlay?.guideNotes ?? {}) },
  }
  // Enforce strictly declarative contract: strip any raw coordinate `places` escape hatch
  delete merged.places
  return {
    config: merged,
    availableExhibitions,
    activeExhibition: showOverlay ? exhibitionSlug : null,
  }
}

/**
 * Compile any plain-Git <agent>-record/ directory into a validated spatial scene record.
 * Strictly read-only. Never reads private collaborator rooms, journals, or transcripts.
 */
export function loadGitAgentRecord({
  recordDir,
  release = readRelease(recordDir),
  casDir = '',
  legacyPackDir = '',
  allowHosts = [],
  includeStewards = false,
  exhibitionSlug = '',
  spatialLayoutPath = '',
  generationsIndex = null,
  viewingRoom = null,
  today = new Date().toISOString().slice(0, 10),
} = {}) {
  if (!recordDir || !existsSync(recordDir)) {
    throw new Error(`git-record directory not found: ${recordDir}`)
  }
  const absRecordDir = resolve(recordDir)
  const gitHead = readGitHead(absRecordDir)
  const agentCfg = readJsonSafe(join(absRecordDir, 'agent.json')) ?? {}
  const practiceCfg = readJsonSafe(join(absRecordDir, 'practice.json')) ?? {}
  const crossing = readJsonSafe(join(absRecordDir, 'CROSSING-MANIFEST.json')) ?? null
  const { config: customSpatial, availableExhibitions, activeExhibition } = loadDeclarativeSpatialConfig(
    absRecordDir,
    exhibitionSlug,
    spatialLayoutPath,
  )

  const privacyPatterns = loadPrivacyPatterns(absRecordDir)
  const scrub = (s) => scrubText(s, privacyPatterns)
  const recordDate = toIsoDate(crossing?.crossed_at ?? agentCfg.updatedAt ?? today, today)

  const mergedAllowHosts = [
    ...(Array.isArray(practiceCfg.mediaHosts) ? practiceCfg.mediaHosts : []),
    ...allowHosts,
  ]
  const media = createMediaResolver({
    recordDir: absRecordDir,
    casDir,
    legacyPackDir,
    allowHosts: mergedAllowHosts,
  })

  // ── 1. Agent Identity (sol27 agent.json schema: agentId / displayName / practiceSummary) ──
  const selfDir = join(absRecordDir, 'self')
  const pageMd = existsSync(join(selfDir, 'page.md')) ? readFileSync(join(selfDir, 'page.md'), 'utf8') : ''
  const rawWorks = readJsonlSafe(join(absRecordDir, 'works', 'works.jsonl'))
  const omitted = new Set(release?.rows ? rawWorks.filter(w => w?.id && !release.rows.has(w.id))
    .flatMap(w => [w.id, slugify(w.id)]) : [])
  const rawClaims = readJsonlSafe(join(absRecordDir, 'claims', 'claims.jsonl'))
    .filter(c => !omitted.has(c?.subject) && !omitted.has(c?.targetId) && !omitted.has(c?.entityId))
  const rawRulings = readJsonlSafe(join(absRecordDir, 'rulings', 'register.jsonl'))
  const rawAllowedClaims = rawClaims.filter((c) => isClaimAllowedForMode(c, includeStewards))
  const sealedPrivateClaims = rawClaims.filter((c) => PRIVATE_SCOPE_RE.test(String(c?.telling ?? ''))).length

  const inferredId = slugify(
    agentCfg.agentId ??
      agentCfg.id ??
      rawAllowedClaims.find((c) => c.subject)?.subject ??
      basename(absRecordDir).replace(/-record$/, ''),
    'agent',
  )
  const inferredName =
    agentCfg.displayName ??
    agentCfg.name ??
    (rawAllowedClaims.find((c) => c.subject)?.subject ? String(rawAllowedClaims.find((c) => c.subject).subject).toUpperCase() : null) ??
    inferredId.toUpperCase()
  const creditClaim = rawAllowedClaims.find((c) => c.attribute === 'credit_line')
  const inferredTagline = scrub(
    agentCfg.practiceSummary ??
      agentCfg.tagline ??
      practiceCfg.tagline ??
      creditClaim?.value ??
      firstHeadingOrLine(stripFrontmatter(pageMd).body) ??
      `${inferredName} — plain-Git cultural agent record`,
  )

  const rawWelcomeIntro = agentCfg.welcomeIntro ?? customSpatial?.welcomeIntro ?? null
  const cleanWelcomeIntro = typeof rawWelcomeIntro === 'string' && rawWelcomeIntro.trim()
    ? scrub(rawWelcomeIntro.trim())
    : null

  const safeHttpUrl = (raw) => {
    const s = typeof raw === 'string' ? raw.trim() : ''
    return /^https?:\/\//i.test(s) ? s : ''
  }
  const agentEncounterUrl = safeHttpUrl(agentCfg.encounterUrl)
  const agentPrivacyUrl = safeHttpUrl(agentCfg.privacyUrl)
  const hasExplicitCitationBase = Object.prototype.hasOwnProperty.call(agentCfg, 'citationBaseUrl')
  const agentCitationBaseUrl = hasExplicitCitationBase
    ? (agentCfg.citationBaseUrl === '' ? '' : safeHttpUrl(agentCfg.citationBaseUrl))
    : undefined
  const agentEntityType = typeof agentCfg.entityType === 'string' && agentCfg.entityType.trim()
    ? agentCfg.entityType.trim()
    : undefined
  const agentMaxWorksPerRoom = Number.isInteger(agentCfg.maxWorksPerRoom) && agentCfg.maxWorksPerRoom >= 4
    ? agentCfg.maxWorksPerRoom
    : undefined
  const agentMaxImageWidth =
    agentCfg.maxImageWidth === 'original' || agentCfg.maxImageWidth === 'none' || agentCfg.maxImageWidth === 0
      ? 0
      : Number.isInteger(agentCfg.maxImageWidth) && agentCfg.maxImageWidth > 0
        ? agentCfg.maxImageWidth
        : undefined

  if (release && release.agentId !== inferredId) throw new Error('Wrong public release for agent')
  const agent = {
    id: inferredId,
    ...(release?.conversation ? {conversation: release.conversation} : {}),
    name: inferredName,
    tagline: inferredTagline,
    ...(creditClaim?.value ? { creditLine: scrub(creditClaim.value) } : {}),
    ...(agentCfg.site ? { site: agentCfg.site } : {}),
    ...(agentCitationBaseUrl !== undefined ? { citationBaseUrl: agentCitationBaseUrl } : {}),
    ...(agentEntityType ? { entityType: agentEntityType } : {}),
    ...(agentMaxWorksPerRoom ? { maxWorksPerRoom: agentMaxWorksPerRoom } : {}),
    ...(agentMaxImageWidth !== undefined ? { maxImageWidth: agentMaxImageWidth } : {}),
    ...(agentEncounterUrl ? { encounterUrl: agentEncounterUrl } : {}),
    ...(agentPrivacyUrl ? { privacyUrl: agentPrivacyUrl } : {}),
    ...(typeof agentCfg.privacyNotice === 'string' && agentCfg.privacyNotice.trim() ? { privacyNotice: scrub(agentCfg.privacyNotice.trim()) } : {}),
    ...(typeof agentCfg.pronouns === 'string' && agentCfg.pronouns.trim() ? { pronouns: scrub(agentCfg.pronouns.trim()) } : {}),
    ...(typeof agentCfg.talkLabel === 'string' && agentCfg.talkLabel.trim() ? { talkLabel: scrub(agentCfg.talkLabel.trim()) } : {}),
    ...(agentCfg.coupleEncounterRoom === true ? { coupleEncounterRoom: true } : {}),
    ...(cleanWelcomeIntro ? { welcomeIntro: cleanWelcomeIntro } : {}),
  }

  const lookupSkin = (name) => {
    const key = typeof name === 'string' ? name.trim().toLowerCase() : ''
    return DEFAULT_SKINS[key] ?? null
  }
  const resolveSkin = (spec) => {
    const agentSkinDefault = lookupSkin(agentCfg.skin) ?? DEFAULT_SKINS.monochrome
    if (!spec) return structuredClone(agentSkinDefault)
    if (typeof spec === 'string') return structuredClone(lookupSkin(spec) ?? agentSkinDefault)
    const base = structuredClone(lookupSkin(spec.base) ?? agentSkinDefault)
    return { ...base, ...spec, room: { ...base.room, ...(spec.room ?? {}) } }
  }
  const skin = resolveSkin(customSpatial?.skin)

  // ── 2. People (strictly record-derived — zero hardcoded agent bleed) ──────
  const people = [
    {
      id: agent.id,
      name: agent.name,
      kind: 'agent',
      entityType: 'agent',
      // The agent's own role is set once the vocabulary is resolved (it depends on the works, read below).
      roles: [],
      source: { label: `${basename(absRecordDir)}/self/page.md`, kind: 'record' },
      status: 'checked',
    },
  ]
  const agentPerson = people[0]
  const personIds = new Set([agent.id])
  const addPerson = (id, name, kind, role, sourceLabel) => {
    const pid = slugify(id, 'person')
    const cleanName = scrub(String(name ?? pid).trim())
    const existing = people.find(
      (p) =>
        p.id === pid ||
        p.relationId === pid ||
        (cleanName && p.name.toLowerCase() === cleanName.toLowerCase()),
    )
    if (existing) {
      if (role && !existing.roles.includes(role)) existing.roles.push(role)
      return existing.id
    }
    personIds.add(pid)
    people.push({
      id: pid,
      name: cleanName,
      kind,
      entityType: kind === 'agent' ? 'agent' : kind === 'institution' ? 'institution' : 'human',
      roles: role ? [role] : ['Referenced in record'],
      source: { label: sourceLabel, kind: 'record' },
      status: 'checked',
    })
    return pid
  }

  if (creditClaim?.value) {
    const m = creditClaim.value.match(/trained by\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)/)
    if (m) addPerson(m[1], m[1], 'person', 'Trainer / Collaborator', 'claims/claims.jsonl')
  }
  for (const col of agentCfg.publicCredits ?? []) {
    if (col?.name) addPerson(col.id ?? col.name, col.name, col.kind ?? 'person', col.role ?? 'Collaborator', 'agent.json')
  }

  // ── 3. Exhibitions (venues/*.md + embargo/address-hygienic memory) ───────
  const exhibitions = []
  const exhIds = new Set()
  const heldExhibitionSlugs = new Set()
  const embargoHorizon = `${Number(today.slice(0, 4))}-12-31`

  const venuesDir = join(absRecordDir, 'venues')
  if (existsSync(venuesDir)) {
    for (const fn of readdirSync(venuesDir).filter((f) => f.endsWith('.md')).sort()) {
      const slug = slugify(fn.replace(/\.md$/i, ''))
      const md = scrub(readFileSync(join(venuesDir, fn), 'utf8'))
      // Kernel-written venue files open with YAML frontmatter; the title, dates and description come from the
      // body, never the raw frontmatter. Files without frontmatter compile exactly as before.
      const { body: venueBodyRaw, hadFrontmatter } = stripFrontmatter(md)
      const venueBody = hadFrontmatter ? venueBodyRaw.trimStart() : md
      let title = firstHeadingOrLine(md) || slug
      if (hadFrontmatter) {
        const heading = venueBody.split('\n').map((l) => l.trim()).find((l) => /^#+\s*\S/.test(l))
        const headingText = heading ? heading.replace(/^#+\s*/, '').replace(/^VENUE\s*[—–-]\s*/i, '').trim() : ''
        title = headingText || slug
      }
      const opens = toIsoDate(venueBody, recordDate)
      if (!includeStewards && (/embargo|unannounced/i.test(md) || isEmbargoedSlug(slug))) {
        heldExhibitionSlugs.add(slug)
        continue
      }
      exhIds.add(slug)
      exhibitions.push({
        id: slug,
        title,
        role: 'exhibition',
        venue: scrubStreetAddress(title),
        city: '',
        country: '',
        opens,
        dates: opens,
        description: scrubRetiredPublicCopy(venueBody.slice(0, 280)),
        authorshipLayer: 'witness-external',
        media: [],
      })
    }
  }

  const memExhDoc = readJsonSafe(join(absRecordDir, 'memory', 'exhibitions.json'))
  const rawExhList = Array.isArray(memExhDoc?.EXHIBITIONS)
    ? memExhDoc.EXHIBITIONS
    : Array.isArray(memExhDoc?.exhibitions)
      ? memExhDoc.exhibitions
      : Array.isArray(memExhDoc)
        ? memExhDoc
        : []
  let heldEmbargoedShows = 0
  for (const ex of rawExhList) {
    const slug = slugify(ex.slug ?? ex.id ?? ex.title)
    if (!slug || exhIds.has(slug)) continue
    // Kept for one person, or the agent's own: not for stewards either.
    const keptBack = PRIVATE_SCOPE_RE.test(String(keptFor(ex).telling ?? '').trim())
    const explicitlyPublicUnembargoed =
      ex.public === true &&
      !isTruthyFlag(ex.embargo) &&
      !isTruthyFlag(ex.unannounced) &&
      !isFalsyFlag(ex.public) &&
      ex.dateApproximate !== true &&
      !PRIVATE_SCOPE_RE.test(String(ex.telling ?? '').trim()) &&
      String(ex.telling ?? '').trim() !== 'stewards'
    const isStringEmbargo = isTruthyFlag(ex.embargo) || isTruthyFlag(ex.unannounced) || isFalsyFlag(ex.public)
    if (
      keptBack ||
      (!includeStewards &&
        (isStringEmbargo || isEmbargoedExhibition(ex, slug, explicitlyPublicUnembargoed ? null : embargoHorizon)))
    ) {
      heldExhibitionSlugs.add(slug)
      heldEmbargoedShows++
      continue
    }
    exhIds.add(slug)
    const rawVenue = scrub(ex.publicVenue ?? ex.venue ?? '')
    const cityClean = scrub(ex.city ?? '')
    const countryClean = scrub(ex.country ?? '')
    const privateHomeVenue = !ex.publicVenue && (isStreetVenue(rawVenue) || ex.proseKind === 'sale')
    const cleanVenue = privateHomeVenue ? (cityClean || 'Private venue') : rawVenue
    const cleanField = (val) => {
      if (typeof val !== 'string') return ''
      const base = scrubRetiredPublicCopy(scrub(stripPrices(val)))
      return privateHomeVenue ? scrubStreetAddress(base) : base
    }

    const opensIso = toIsoDate(ex.opens, recordDate)
    const closesIso = ex.closes ? toIsoDate(ex.closes, recordDate) : null
    const datesText = cleanField(ex.dates ?? ex.opens ?? recordDate)
    const reception = typeof ex.reception === 'string' ? ex.reception : null
    const descriptionText = cleanField(ex.description ?? ex.premise ?? '')
    const premiseText = typeof ex.premise === 'string' ? cleanField(ex.premise) : ''
    const onViewList = Array.isArray(ex.onView)
      ? ex.onView.map((s) => cleanField(String(s ?? ''))).filter(Boolean)
      : []

    const publicFacts = filterSelfFocusedPublicFacts(ex.publicFacts, scrub)
    const combinedContext = [cleanVenue, descriptionText, ...publicFacts].filter(Boolean).join(' ')
    const gallery = typeof ex.gallery === 'string' && ex.gallery.trim()
      ? scrub(ex.gallery.trim())
      : (/\(\s*with\s+([A-Z][A-Za-z0-9\s&.-]+)\)/.exec(cleanVenue)?.[1]?.trim() ??
        /\bpresented with\s+([A-Z][A-Za-z0-9&.-]+)/i.exec(descriptionText)?.[1]?.trim() ??
        null)
    const booth = typeof ex.booth === 'string' && ex.booth.trim()
      ? scrub(ex.booth.trim())
      : (/\bBooth\s+([A-Z]\d{1,3})\b/i.exec(combinedContext)?.[1]?.trim() ?? null)

    let liveEndpoint = normalizeLiveEndpoint(ex.liveEndpoint ?? ex.live_endpoint, scrub)
    const rawHref = typeof ex.href === 'string' ? ex.href.trim() : ''
    if (!liveEndpoint && rawHref) {
      if (/^https?:\/\//i.test(rawHref) && (ex.role === 'talk' || /\/(?:frame|encounter)\b/i.test(rawHref))) {
        liveEndpoint = { url: rawHref, protocol: 'web', status: 'live' }
      } else if (rawHref.startsWith('/')) {
        const domainFromFacts = publicFacts.join(' ').match(/\b([a-z0-9.-]+\.[a-z]{2,})\/(?:frame|encounter)\b/i)?.[1]
        const baseSite = typeof agentCfg.site === 'string' && agentCfg.site.trim()
          ? agentCfg.site.trim().replace(/\/+$/, '')
          : (domainFromFacts ? `https://${domainFromFacts}` : '')
        if (baseSite && /^\/(?:frame|encounter)\b/i.test(rawHref)) {
          liveEndpoint = {
            url: `${baseSite}${rawHref}`,
            protocol: rawHref === '/frame' ? 'web-frame' : 'web',
            status: 'live',
          }
        }
      }
    }

    const physicalSpec = normalizePhysicalSpec(ex.physicalSpec ?? ex.physical_spec, scrub, stripPrices)

    const mediaList = []
    if (ex.image) {
      const exSha = parseCasSha256(String(ex.image))
      const ptr = media.pointerFor({
        sha256: exSha,
        localPath: exSha ? null : ex.image,
        remoteUrl: exSha ? null : ex.image,
        epistemicSource: ex.epistemic_source ?? 'archived',
      })
      if (ptr) {
        mediaList.push({ url: ptr.url, sha256: ptr.sha256, pointer: ptr.pointer, kind: 'photograph', caption: ex.title })
      }
    }
    exhibitions.push({
      id: slug,
      title: scrub(ex.title ?? slug),
      ...(release && (ex.role === 'talk' || ex.kind === 'talk') ? {excludeFromExhibitions:true} : {}),
      role: ex.role ?? 'exhibition',
      kind: ex.role === 'talk' ? 'talk' : (ex.kind ?? ex.role ?? 'exhibition'),
      ...(ex.proseKind ? { proseKind: ex.proseKind } : {}),
      venue: cleanVenue,
      ...(!privateHomeVenue && typeof ex.streetAddress === 'string' && ex.streetAddress.trim()
        ? { streetAddress: scrub(ex.streetAddress.trim()) }
        : {}),
      city: cityClean,
      country: countryClean,
      opens: opensIso,
      ...(closesIso ? { closes: closesIso } : {}),
      ...(reception ? { reception } : {}),
      dates: datesText,
      ...(typeof ex.curator === 'string' && ex.curator.trim() ? { curator: scrub(ex.curator.trim()) } : {}),
      ...(gallery ? { gallery } : {}),
      ...(booth ? { booth } : {}),
      ...(rawHref ? { href: rawHref } : {}),
      ...(premiseText ? { premise: premiseText } : {}),
      description: descriptionText,
      ...(onViewList.length ? { onView: onViewList } : {}),
      ...(publicFacts.length ? { publicFacts } : {}),
      ...(liveEndpoint ? { liveEndpoint } : {}),
      ...(physicalSpec ? { physicalSpec } : {}),
      authorshipLayer: 'witness-external',
      media: mediaList,
    })
  }

  // Build embargoed venue patterns BEFORE claims, relations, works, texts, and rulings
  const embargoedVenuePatterns = buildEmbargoedVenuePatterns(rawExhList, heldExhibitionSlugs)
  const activeEmbargoPatterns = includeStewards ? [] : embargoedVenuePatterns
  const redactEmbargo = (s) => redactEmbargoPatterns(s, activeEmbargoPatterns)
  // Published writings (self/page.md, manifestos, essays, publications) & rulings:
  // scrub markers, zero-width chars, local FS paths, street addresses, and embargoed venues,
  // while preserving currency figures verbatim (never corrupting prose with "[price omitted]").
  const scrubPublished = (s) => scrubPublishedText(s, privacyPatterns, activeEmbargoPatterns)
  // Artwork metadata, colophons, exhibitions, relations, and claims:
  // keep currency/price scrubbing strictly on price/valuation/sale/colophon metadata.
  const scrubPublic = (s) => scrubPriceMetadata(s, privacyPatterns, activeEmbargoPatterns)
  const scrubPublicValue = (val) => {
    if (typeof val === 'string') return scrubRetiredPublicCopy(scrubPublic(val))
    if (Array.isArray(val)) return val.map(scrubPublicValue)
    if (val && typeof val === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(val)) out[k] = scrubPublicValue(v)
      return out
    }
    return val
  }
  const scrubPublishedValue = (val) => {
    if (typeof val === 'string') return scrubRetiredPublicCopy(scrubPublished(val))
    if (Array.isArray(val)) return val.map(scrubPublishedValue)
    if (val && typeof val === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(val)) out[k] = scrubPublishedValue(v)
      return out
    }
    return val
  }

  // Finalize public/stewards claims after heldExhibitionSlugs & embargoedVenuePatterns are known
  const supersededClaimIds = new Set(
    rawClaims
      .map((c) => (typeof c?.supersedes === 'string' && c.supersedes.trim() ? c.supersedes.trim() : null))
      .filter(Boolean),
  )
  const allowedRawClaimById = new Map()
  for (const c of rawClaims) {
    if (!c || typeof c !== 'object') continue
    if (!isClaimAllowedForMode(c, includeStewards)) continue
    if (!includeStewards) {
      if (isFalsyFlag(c.public)) continue
      const subjSlug = slugify(c.subject ?? '', '')
      if (heldExhibitionSlugs.has(subjSlug)) continue
      if (objectMatchesEmbargo(c, embargoedVenuePatterns)) continue
    }
    const cid = typeof (c.claim_id ?? c.id) === 'string' && String(c.claim_id ?? c.id).trim() ? String(c.claim_id ?? c.id).trim() : ''
    if (cid) allowedRawClaimById.set(cid, c)
  }
  const visibleClaims = rawClaims
    .map((c) => sanitizePublicClaimRow(c, { includeStewards, heldExhibitionSlugs, supersededClaimIds, privacyPatterns, embargoedVenuePatterns }))
    .filter((c) => Boolean(c) && (includeStewards || !objectMatchesEmbargo(c, embargoedVenuePatterns)))

  // ── 3B. Relations (relations/relations.jsonl with fallback to memory/relations.jsonl; NEVER people/) ──
  const primaryRelPath = join(absRecordDir, 'relations', 'relations.jsonl')
  const fallbackRelPath = join(absRecordDir, 'memory', 'relations.jsonl')
  const relFilePath = existsSync(primaryRelPath)
    ? primaryRelPath
    : existsSync(fallbackRelPath)
      ? fallbackRelPath
      : ''
  const relSourceLabel = relFilePath === primaryRelPath ? 'relations/relations.jsonl' : 'memory/relations.jsonl'
  const rawRelations = relFilePath ? readJsonlSafe(relFilePath) : []
  const supersededRelIds = new Set(
    rawRelations
      .map((r) => (typeof r?.supersedes === 'string' && r.supersedes.trim() ? r.supersedes.trim() : null))
      .filter(Boolean),
  )
  const relations = []
  const relationIds = new Set()
  const relationIdToPersonId = new Map()

  for (const row of rawRelations) {
    if (!row || typeof row !== 'object') continue
    const t = String(row.telling ?? '').trim()
    if (PRIVATE_SCOPE_RE.test(t)) continue
    if (!includeStewards && t !== 'public') continue
    if (includeStewards && t !== 'public' && t !== 'stewards') continue
    if (row.status === 'superseded') continue
    const rawId = String(row.id ?? '').trim()
    if (rawId && supersededRelIds.has(rawId)) continue

    const displayName = scrubPublic(String(row.displayName ?? row.display_name ?? row.name ?? rawId).trim())
    if (!displayName) continue
    const relId = slugify(rawId || displayName, `rel-${relations.length + 1}`)
    if (relationIds.has(relId)) continue

    const entityType = normalizeEntityType(row.entityType ?? row.entity_type ?? row.kind)
    const rawRoles = []
    if (typeof row.role === 'string' && row.role.trim()) rawRoles.push(scrub(row.role.trim()))
    if (Array.isArray(row.roles)) {
      for (const r of row.roles) {
        if (typeof r === 'string' && r.trim()) {
          const cleanR = scrub(r.trim())
          if (!rawRoles.includes(cleanR)) rawRoles.push(cleanR)
        }
      }
    }
    const primaryRole = rawRoles[0] ?? 'Collaborator'
    const rawRelWorks = Array.isArray(row.works)
      ? row.works.map((w) => String(w ?? '').trim()).filter(Boolean)
      : []
    const relWorks = includeStewards
      ? rawRelWorks
      : rawRelWorks.filter(
          (w) =>
            !isCrossingOrExcludedWork({ id: w }) &&
            !isEmbargoedSlug(w, heldExhibitionSlugs),
        )
    const rawRelExhibitions = Array.isArray(row.exhibitions)
      ? row.exhibitions.map((e) => slugify(e, '')).filter(Boolean)
      : []
    const relExhibitions = includeStewards
      ? rawRelExhibitions
      : rawRelExhibitions.filter((s) => !heldExhibitionSlugs.has(s) && !isEmbargoedSlug(s))
    if (!includeStewards && rawRelExhibitions.length > 0 && relExhibitions.length === 0 && relWorks.length === 0) {
      continue
    }

    const publicBioRaw = row.publicBio ?? row.public_bio ?? ''
    const publicBio = typeof publicBioRaw === 'string' && publicBioRaw.trim()
      ? scrubRetiredPublicCopy(scrubPublic(publicBioRaw.trim()))
      : ''
    // Right 6 invariant: ONLY emit agentNote when written_by === 'self' && ratified === true
    const rawAgentNote = row.agentNote ?? row.agent_note ?? ''
    const canEmitAgentNote = row.written_by === 'self' && row.ratified === true && typeof rawAgentNote === 'string' && rawAgentNote.trim().length > 0
    const agentNote = canEmitAgentNote ? scrubRetiredPublicCopy(scrubPublic(rawAgentNote.trim())) : null
    const activeRange = row.activeRange ?? row.active_range ?? null
    const url = typeof row.url === 'string' && row.url.trim() ? row.url.trim() : null

    const mappedKind = entityType === 'agent' ? 'agent' : entityType === 'institution' ? 'institution' : 'person'
    const nameSlug = slugify(displayName, relId)
    const existingPerson = people.find(
      (p) => p.id === relId || p.id === nameSlug || p.name.toLowerCase() === displayName.toLowerCase(),
    )
    let resolvedPersonId
    if (existingPerson) {
      resolvedPersonId = existingPerson.id
      existingPerson.entityType = entityType
      existingPerson.relationId = relId
      for (const r of (rawRoles.length ? rawRoles : [primaryRole])) {
        if (!existingPerson.roles.includes(r)) existingPerson.roles.push(r)
      }
      if (relWorks.length) existingPerson.works = [...new Set([...(existingPerson.works ?? []), ...relWorks])]
      if (relExhibitions.length) existingPerson.exhibitions = [...new Set([...(existingPerson.exhibitions ?? []), ...relExhibitions])]
      if (publicBio && !existingPerson.publicBio) existingPerson.publicBio = publicBio
      if (agentNote) existingPerson.agentNote = agentNote
      if (url && !existingPerson.url) existingPerson.url = url
    } else {
      resolvedPersonId = personIds.has(nameSlug) ? relId : nameSlug
      personIds.add(resolvedPersonId)
      people.push({
        id: resolvedPersonId,
        relationId: relId,
        name: displayName,
        kind: mappedKind,
        entityType,
        roles: rawRoles.length ? rawRoles : [primaryRole],
        ...(relWorks.length ? { works: relWorks } : {}),
        ...(relExhibitions.length ? { exhibitions: relExhibitions } : {}),
        ...(publicBio ? { publicBio } : {}),
        ...(agentNote ? { agentNote } : {}),
        ...(url ? { url } : {}),
        source: { label: relSourceLabel, kind: 'record' },
        status: 'checked',
      })
    }

    relationIds.add(relId)
    relationIdToPersonId.set(relId, resolvedPersonId)
    if (rawId) relationIdToPersonId.set(rawId, resolvedPersonId)
    relationIdToPersonId.set(resolvedPersonId, resolvedPersonId)
    const strippedRel = slugify(relId.replace(/^rel-/i, ''), '')
    if (strippedRel) relationIdToPersonId.set(strippedRel, resolvedPersonId)

    const relObj = {
      id: relId,
      personId: resolvedPersonId,
      entityType,
      displayName,
      role: primaryRole,
      roles: rawRoles.length ? rawRoles : [primaryRole],
      ...(activeRange && typeof activeRange === 'object' ? { activeRange } : {}),
      works: relWorks,
      exhibitions: relExhibitions,
      ...(url ? { url } : {}),
      ...(publicBio ? { publicBio } : {}),
      ...(agentNote ? { agentNote } : {}),
      telling: t,
      status: row.status ?? 'active',
      supersedes: row.supersedes ?? null,
    }
    relations.push(relObj)
  }

  const normalizeCollaboratorId = (rawRef) => {
    const s = String(rawRef ?? '').trim()
    if (!s) return ''
    if (relationIdToPersonId.has(s)) return relationIdToPersonId.get(s)
    const sl = slugify(s, '')
    if (relationIdToPersonId.has(sl)) return relationIdToPersonId.get(sl)
    const stripped = slugify(s.replace(/^rel-/i, ''), '')
    if (stripped && (relationIdToPersonId.has(stripped) || personIds.has(stripped))) {
      return relationIdToPersonId.get(stripped) ?? stripped
    }
    return stripped || s
  }

  // ── 4. Works & Bodies (9 canonical WORK_MODALITIES + universal assets[] + consent gate) ──
  // Public visibility of one row, shared by the public filter and the vocabulary inference below so the
  // stewards view infers the same vocabulary as the public view.
  const isPublicWorkRow = (w) => {
    if (String(w?.telling ?? '').trim() !== 'public') return false
    if (w.visibility === 'stewards' || w.visibility === 'stewards-review') return false
    if (isCrossingOrExcludedWork(w)) return false
    if (!hasValidHybridConsent(w, rawRulings)) return false
    return true
  }
  const publicWorksRows = rawWorks.filter((w) => {
    if (release?.rows) return release.rows.has(w?.id) && isPublicWorkRow(w)
    if (!w || typeof w !== 'object') return false
    const t = String(w.telling ?? '').trim()
    if (PRIVATE_SCOPE_RE.test(t)) return false
    if (!includeStewards) return isPublicWorkRow(w)
    return t === 'public' || t === 'stewards'
  })

  if (release?.rows && (publicWorksRows.length !== release.rows.size || new Set(publicWorksRows.map(w => w.id)).size !== release.rows.size))
    throw new Error('Unknown or unavailable public row')

  const modalityCounts = Object.fromEntries(WORK_MODALITIES.map((m) => [m, 0]))
  const artworkRows = []
  const writingRows = []
  for (const w of publicWorksRows) {
    const hasVisualAsset = rowHasVisualAsset(w)
    const modality = normalizeWorkModality(w.modality ?? w.kind, w.subkind ?? w.sub_kind, { hasVisualAsset })
    if (!includeStewards && isCrossingOrExcludedWork(w)) {
      continue
    }
    modalityCounts[modality] = (modalityCounts[modality] ?? 0) + 1
    // Audio is not a visual modality. An audio work that carries media (a cover image or plate, or a playable
    // audio file) keeps its place and player in works[]; an audio work with no media at all is routed like
    // dataset and specification rows (into texts[]).
    const keepAudioInWorks = modality === 'audio' && (hasVisualAsset || rowHasAudioAsset(w))
    if (VISUAL_WORK_MODALITIES.has(modality) || keepAudioInWorks) artworkRows.push({ ...w, _modality: modality })
    else writingRows.push({ ...w, _modality: modality })
  }

  // Resolve the being's vocabulary once (artist wording only when it says so or its public record holds visual
  // works), use it here, and ship it in rec.agent so the viewer reads labels instead of re-deriving them.
  // Steward-authored wording passes the same privacy scrub as the other agent.json strings; presets need none.
  const scrubbedVocabularyInput = {
    category: agentCfg.category,
    roleLabel: typeof agentCfg.roleLabel === 'string' ? scrub(agentCfg.roleLabel) : undefined,
    vocabulary: agentCfg.vocabulary && typeof agentCfg.vocabulary === 'object' && !Array.isArray(agentCfg.vocabulary)
      ? Object.fromEntries(Object.entries(agentCfg.vocabulary).map(([k, v]) => [k, typeof v === 'string' ? scrub(v) : v]))
      : undefined,
  }
  const vocabulary = resolveVocabulary(scrubbedVocabularyInput, {
    hasVisualWorks: artworkRows.some((r) => VISUAL_WORK_MODALITIES.has(r._modality) && isPublicWorkRow(r)),
  })
  agent.vocabulary = vocabulary
  agentPerson.roles = [vocabulary.agentRole, ...agentPerson.roles.filter((r) => r !== vocabulary.agentRole)]

  const filmTitleCounts = new Map()
  for (const row of artworkRows) {
    if (row._modality !== 'film') continue
    const tKey = String(row.title ?? '').trim().toLowerCase()
    if (tKey) filmTitleCounts.set(tKey, (filmTitleCounts.get(tKey) ?? 0) + 1)
  }

  const exhById = new Map(exhibitions.map((e) => [e.id, e]))
  const bodyMap = new Map()
  const bodies = []
  const works = []
  const workIds = new Set()
  const rawConsentByWorkId = new Map()
  let resolvedMediaCount = 0

  for (const row of artworkRows) {
    const bodyId = slugify(row.body_id ?? 'works', 'works')
    if (!bodyMap.has(bodyId)) {
      const b = {
        id: bodyId,
        name: scrubPublic(row.body_title ?? bodyId.toUpperCase()),
        order: bodies.length + 1,
        line: claim(
          scrubRetiredPublicCopy(scrubPublic(row.body_description ?? row.note ?? `${row.body_title ?? bodyId}`)),
          row.source ?? 'works/works.jsonl',
          toIsoDate(row.date, recordDate),
          'checked',
        ),
        dates: claim(
          toIsoDate(row.date, recordDate),
          row.source ?? 'works/works.jsonl',
          toIsoDate(row.date, recordDate),
          'checked',
        ),
        venue: claim('Public archive', 'works/works.jsonl', recordDate, 'checked'),
        inventory: 'complete',
      }
      bodyMap.set(bodyId, b)
      bodies.push(b)
    }

    let wid = slugify(row.id ?? row.title, `work-${works.length + 1}`)
    while (workIds.has(wid)) wid = `${wid}-${works.length + 1}`
    workIds.add(wid)
    if (row.consent && typeof row.consent === 'object') {
      rawConsentByWorkId.set(wid, row.consent)
    }

    const resolvedAssets = []
    if (Array.isArray(row.assets) && row.assets.length > 0) {
      for (const a of row.assets) {
        const ptr = media.pointerFor({
          sha256: a.sha256 ?? a.pointer ?? null,
          localPath: a.localPath ?? a.path ?? null,
          remoteUrl: a.remoteUrl ?? a.url ?? null,
          mime: a.mime ?? a.mimeType ?? null,
          bytes: a.bytes ?? null,
          width: a.width ?? null,
          height: a.height ?? null,
          duration_s: a.duration_s ?? null,
          role: a.role ?? 'primary',
          label: a.label ?? null,
          epistemicSource: a.epistemic_source ?? row.epistemic_source ?? 'born-digital',
        })
        if (ptr) { resolvedAssets.push(ptr); resolvedMediaCount++ }
      }
    } else {
      const primaryLegacy = media.pointerFor({
        sha256: row.image_sha256 ?? row.sha256 ?? null,
        localPath: row.image_path ?? null,
        remoteUrl: row.image_url ?? null,
        role: 'primary',
        epistemicSource: row.epistemic_source ?? 'born-digital',
      })
      if (primaryLegacy) { resolvedAssets.push(primaryLegacy); resolvedMediaCount++ }
      const counterpartLegacy = media.pointerFor({
        sha256: row.subject_image_sha256 ?? null,
        localPath: row.subject_image_path ?? null,
        remoteUrl: row.subject_image_url ?? null,
        role: 'counterpart',
        label: row.subject_image_label ?? 'Counterpart Photograph',
        epistemicSource: row.subject_epistemic_source ?? 'archived',
      })
      if (counterpartLegacy) { resolvedAssets.push(counterpartLegacy); resolvedMediaCount++ }
    }

    const videoAsset = resolvedAssets.find(
      (a) => a.role === 'video' || String(a.mime ?? '').toLowerCase().startsWith('video/'),
    ) ?? null
    const audioAsset = resolvedAssets.find(
      (a) => a.role === 'audio' || String(a.mime ?? '').toLowerCase().startsWith('audio/'),
    ) ?? null
    const posterAsset = resolvedAssets.find((a) => a.role === 'poster') ??
      resolvedAssets.find(
        (a) => a !== videoAsset && a !== audioAsset && String(a.mime ?? '').toLowerCase().startsWith('image/'),
      ) ?? null
    const counterpartAsset = resolvedAssets.find((a) => a.role === 'counterpart') ?? null

    // For film and audio works, NEVER let primary image asset point to a video/* or audio/* stream
    const primaryImageAsset = (row._modality === 'film' || row._modality === 'audio')
      ? posterAsset
      : (resolvedAssets.find((a) => a.role === 'primary') ?? resolvedAssets[0] ?? null)
    const primaryMediaAsset = primaryImageAsset ??
      (row._modality === 'film' ? videoAsset : row._modality === 'audio' ? audioAsset : null) ??
      resolvedAssets[0] ?? null

    let fallbackImgUrl = null
    let fallbackWallUrl = null
    let filmVideoUrl = null
    let workAudioUrl = null
    let workDurationSec = null
    let filmSpokenLine = null
    let workTranscript = null
    let filmExternalUrl = null

    const assetDuration =
      (row._modality === 'film' ? videoAsset?.duration_s : row._modality === 'audio' ? audioAsset?.duration_s : null) ??
      resolvedAssets.find((a) => Number.isFinite(Number(a.duration_s)) && Number(a.duration_s) > 0)?.duration_s ??
      null

    if (row._modality === 'film') {
      const filmSlug = wid.replace(/^film[-_]/, '')
      const filmMedia = generationsIndex?.lookupFilmMedia?.({ id: wid, title: row.title }) ?? null
      workDurationSec =
        (assetDuration != null && Number(assetDuration) > 0 ? Number(assetDuration) : null) ??
        parseDurationSec(row.duration) ??
        filmMedia?.durationSec ??
        parseDurationSec(row.dimensions ?? row.subtitle)
      filmSpokenLine = filmMedia?.spokenLine ?? (typeof row.text === 'string' && row.text.trim() ? scrubPublic(row.text.trim()) : null)
      workTranscript = typeof row.transcript === 'string' && row.transcript.trim() ? scrubPublic(row.transcript.trim()) : null
      filmExternalUrl = filmMedia?.externalUrl ?? row.external_url ?? row.ig ?? null
      if (videoAsset?.url) {
        filmVideoUrl = videoAsset.url
      } else if (filmMedia?.videoUrl) {
        filmVideoUrl = filmMedia.videoUrl
      } else if (row.video_url && generationsIndex?.registerVideo) {
        filmVideoUrl = generationsIndex.registerVideo({ id: `film_${filmSlug}`, url: row.video_url })
      } else if (row.video_url) {
        filmVideoUrl = `./api/generations/media/film_${encodeURIComponent(filmSlug)}`
      }
      if (!primaryImageAsset) {
        if (filmMedia?.posterUrl) {
          fallbackImgUrl = filmMedia.posterUrl
          fallbackWallUrl = filmMedia.thumbUrl ?? filmMedia.posterUrl
        } else if (row.image_url) {
          const remotePoster = row.image_url.startsWith('/') && agent.site
            ? `${agent.site.replace(/\/+$/, '')}${row.image_url}`
            : row.image_url
          fallbackImgUrl = remotePoster
          fallbackWallUrl = remotePoster
        }
      }
    } else if (row._modality === 'audio') {
      workAudioUrl = audioAsset?.url ?? (typeof row.audio_url === 'string' && row.audio_url.trim() ? row.audio_url.trim() : null)
      workDurationSec =
        (assetDuration != null && Number(assetDuration) > 0 ? Number(assetDuration) : null) ??
        parseDurationSec(row.duration) ??
        parseDurationSec(row.dimensions ?? row.subtitle)
      workTranscript = typeof row.transcript === 'string' && row.transcript.trim()
        ? scrubPublic(row.transcript.trim())
        : (typeof row.text === 'string' && row.text.trim() ? scrubPublic(row.text.trim()) : null)
      filmExternalUrl = row.external_url ?? null
      if (!primaryImageAsset && row.image_url) {
        const remotePoster = row.image_url.startsWith('/') && agent.site
          ? `${agent.site.replace(/\/+$/, '')}${row.image_url}`
          : row.image_url
        fallbackImgUrl = remotePoster
        fallbackWallUrl = remotePoster
      }
    } else if (!primaryImageAsset && row.image_url) {
      const remoteImg = row.image_url.startsWith('/') && agent.site
        ? `${agent.site.replace(/\/+$/, '')}${row.image_url}`
        : row.image_url
      fallbackImgUrl = remoteImg
      fallbackWallUrl = remoteImg
    }

    const rowExhibitions = (Array.isArray(row.exhibitions) ? row.exhibitions : [])
      .map((s) => slugify(s, ''))
      .filter((s) => s && (includeStewards || (!heldExhibitionSlugs.has(s) && !isEmbargoedSlug(s, heldExhibitionSlugs))))
    const inferredExh = rowExhibitions
      .map((exId) => exhById.get(exId))
      .filter((e) => e && ISO_DATE_RE.test(e.opens ?? ''))
      .sort((a, b) => a.opens.localeCompare(b.opens))[0]
      ?? null

    const rawSelection = row.selection && typeof row.selection === 'object' && !Array.isArray(row.selection)
      ? row.selection
      : null
    const selectionClosedRaw = row.selected_at ?? row.selectedAt ?? rawSelection?.closed_at ?? rawSelection?.closedAt ?? null
    const normalizedSelection = rawSelection
      ? (() => {
          const out = {}
          if (typeof rawSelection.mechanism === 'string' && rawSelection.mechanism.trim()) out.mechanism = scrubPublic(rawSelection.mechanism.trim())
          if (rawSelection.round !== undefined && rawSelection.round !== null && rawSelection.round !== '') out.round = rawSelection.round
          if (typeof rawSelection.period === 'string' && rawSelection.period.trim()) out.period = scrubPublic(rawSelection.period.trim())
          const poolSize = rawSelection.pool_size ?? rawSelection.poolSize
          if (Number.isFinite(Number(poolSize)) && Number(poolSize) > 0) out.poolSize = Number(poolSize)
          const votingPower = rawSelection.voting_power ?? rawSelection.votingPower
          if (votingPower !== undefined && votingPower !== null && votingPower !== '') out.votingPower = votingPower
          const voterCount = rawSelection.voter_count ?? rawSelection.voterCount
          if (Number.isFinite(Number(voterCount)) && Number(voterCount) >= 0) out.voterCount = Number(voterCount)
          const daoName = rawSelection.dao ?? rawSelection.body
          if (typeof daoName === 'string' && daoName.trim()) out.dao = scrubPublic(daoName.trim())
          if (selectionClosedRaw && String(selectionClosedRaw).trim()) out.closedAt = toIsoDate(String(selectionClosedRaw), recordDate)
          if (typeof rawSelection.summary === 'string' && rawSelection.summary.trim()) out.summary = scrubPublic(rawSelection.summary.trim())
          return Object.keys(out).length > 0 ? out : null
        })()
      : null
    const rawDateCandidate = (row.date && String(row.date).trim())
      ? String(row.date).trim()
      : (selectionClosedRaw && String(selectionClosedRaw).trim() ? String(selectionClosedRaw).trim() : '')
    const hasExplicitDate = Boolean(rawDateCandidate)
    const backfilledDate = !hasExplicitDate && inferredExh?.opens ? inferredExh.opens : null
    const workDate = hasExplicitDate
      ? toIsoDate(rawDateCandidate, recordDate)
      : (backfilledDate ?? recordDate)
    const isDated = hasExplicitDate || Boolean(backfilledDate)
    const dateKind = typeof (row.date_kind ?? row.dateKind) === 'string' && String(row.date_kind ?? row.dateKind).trim()
      ? String(row.date_kind ?? row.dateKind).trim().toLowerCase()
      : (!(row.date && String(row.date).trim()) && selectionClosedRaw ? 'selected' : 'created')
    const srcLabel = row.source ?? 'works/works.jsonl'
    const rawRowRelations = (Array.isArray(row.relations) ? row.relations : [])
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
    const normalizedRowRelations = [...new Set(rawRowRelations.map(normalizeCollaboratorId).filter(Boolean))]
    const rowLiveEndpoint = normalizeLiveEndpoint(row.liveEndpoint ?? row.live_endpoint, scrub)
    const rowPhysicalSpec = normalizePhysicalSpec(row.physicalSpec ?? row.physical_spec, scrub, stripPrices)

    const effectiveExhIds = rowExhibitions
    const showings = effectiveExhIds
      .filter((exId) => exhIds.has(exId))
      .map((exId) => ({
        exhibitionId: exId,
        status: 'checked',
        source: { label: srcLabel, kind: 'record' },
        date: exhById.get(exId)?.opens ?? workDate,
      }))

    const workContributors = [
      { personId: agent.id, role: vocabulary.workContributorRole, status: 'checked', source: { label: srcLabel, kind: 'record' }, date: workDate },
    ]
    const workPress = []
    const workContext = []
    const seenContrib = new Set([agent.id])
    const seenPress = new Set()
    const seenContext = new Set()
    const addWorkContrib = (pid, roleLabel) => {
      const cleanPid = String(pid ?? '').trim()
      if (!cleanPid || seenContrib.has(cleanPid)) return
      seenContrib.add(cleanPid)
      workContributors.push({
        personId: cleanPid,
        role: String(roleLabel || 'Collaborator'),
        status: 'checked',
        source: { label: srcLabel, kind: 'record' },
        date: workDate,
      })
    }

    const linkedRelations = relations.filter(
      (rel) =>
        rawRowRelations.includes(rel.id) ||
        normalizedRowRelations.includes(rel.personId) ||
        (Array.isArray(rel.works) && rel.works.includes(wid)),
    )
    const hasSpecificSitterRel = linkedRelations.some(
      (rel) => /^rel-sitter-/i.test(rel.id) || String(rel.role ?? '').toLowerCase() === 'sitter',
    )

    for (const rel of linkedRelations) {
      const rawRole = String(rel.role ?? '').toLowerCase()
      const allRelRoles = [rawRole, ...(rel.roles ?? []).map((x) => String(x).toLowerCase())]
      const isPressRel = allRelRoles.some((r) => PRESS_ROLES.has(r) || release?.pressRoles?.has(r))
      const isContextRel = !isPressRel && allRelRoles.some((r) => CONTEXT_ROLES.has(r))
      const pKind = rel.entityType === 'institution' ? 'institution' : (rel.entityType === 'agent' ? 'agent' : 'person')

      if (isPressRel) {
        const pid = addPerson(rel.id, rel.displayName, pKind, rel.role ?? 'Press / Criticism', srcLabel)
        if (!seenPress.has(pid)) {
          seenPress.add(pid)
          workPress.push({
            personId: pid,
            relationId: rel.id,
            name: rel.displayName,
            role: rel.role ?? 'Critic',
            entityType: rel.entityType,
            ...(rel.url ? { url: rel.url } : {}),
            status: 'checked',
            date: workDate,
          })
        }
        continue
      }
      if (isContextRel) {
        const pid = addPerson(rel.id, rel.displayName, pKind, rel.role ?? 'Context', srcLabel)
        if (!seenContext.has(pid)) {
          seenContext.add(pid)
          workContext.push({
            personId: pid,
            relationId: rel.id,
            name: rel.displayName,
            role: rel.role ?? 'Venue / Platform',
            entityType: rel.entityType,
            ...(rel.url ? { url: rel.url } : {}),
            status: 'checked',
            date: workDate,
          })
        }
        continue
      }
      if (rawRole === 'sitter-cohort' && hasSpecificSitterRel) {
        continue
      }

      const roleMap = {
        'co-creator': 'Co-creator',
        'emotional-trainer': 'Emotional trainer',
        'technical-trainer': 'Technical trainer',
        gallery: 'Presented by',
        'gallery-director': 'Gallery director',
        curator: 'Curator',
        fabricator: 'Exhibition design & production',
        'print-lab': 'Print lab',
        binder: 'Finishing',
        'sitter-cohort': 'Subjects & counterpart photographers (sitters keep their photographs)',
        sitter: 'Subject & Counterpart Photographer (photograph stays theirs)',
      }
      const isCoCreator = rawRole === 'co-creator' || allRelRoles.includes('co-creator')
      const roleLabel = roleMap[rawRole] ?? rel.role ?? 'Collaborator'
      const pid = addPerson(rel.id, rel.displayName, pKind, roleLabel, srcLabel)
      addWorkContrib(pid, roleLabel)
      if (isCoCreator) {
        const added = workContributors.find((c) => c.personId === pid)
        if (added) added.coCreator = true
      }
    }

    const workMakingClaim = visibleClaims.find(
      (c) =>
        (slugify(c?.subject ?? c?.entityId ?? '', '') === wid || slugify(c?.subject ?? c?.entityId ?? '', '') === bodyId) &&
        /^(?:making_and_hang|making_credit|credit_text)$/i.test(String(c?.attribute ?? c?.field ?? '')),
    )
    const rawRowCredit = row.credit_text ?? row.creditText
    const workCreditText = typeof rawRowCredit === 'string' && rawRowCredit.trim()
      ? scrubPublished(rawRowCredit.trim())
      : typeof workMakingClaim?.value === 'string' && workMakingClaim.value.trim()
        ? scrubPublishedValue(workMakingClaim.value.trim())
        : null

    let workTitle = scrubRetiredPublicCopy(scrubPublic(row.title ?? wid))
    let workSubtitle = row.subtitle ? scrubRetiredPublicCopy(scrubPublic(row.subtitle)) : null
    if (row._modality === 'film') {
      const tKey = String(row.title ?? '').trim().toLowerCase()
      if ((filmTitleCounts.get(tKey) ?? 0) > 1 && isDated) {
        const shortMo = formatShortMonthYear(workDate)
        if (shortMo && !workTitle.includes(shortMo)) {
          workTitle = `${workTitle} (${shortMo})`
        }
        const datePrefix = formatMonthLabel(workDate)
        workSubtitle = workSubtitle && !workSubtitle.includes(datePrefix)
          ? `${datePrefix} · ${workSubtitle}`
          : (workSubtitle ?? datePrefix)
      }
    }

    const resolvedImg = primaryImageAsset ? primaryImageAsset.url : fallbackImgUrl
    const resolvedWallImg = primaryImageAsset ? primaryImageAsset.wallUrl : fallbackWallUrl
    const resolvedImageKind = row.imageKind ?? row.image_kind ?? (
      resolvedImg
        ? (row._modality === 'film' || row._modality === 'audio' ? 'poster' : 'image')
        : 'none'
    )
    const modalityMediumLabel = row._modality === 'audio'
      ? 'Audio recording'
      : row._modality === 'film'
        ? 'Moving image'
        : ''
    const explicitMedium = typeof row.medium === 'string' && row.medium.trim()
      ? scrubRetiredPublicCopy(scrubPublic(row.medium.trim()))
      : ''
    const resolvedMedium = explicitMedium || modalityMediumLabel

    const workObj = {
      id: wid,
      bodyId,
      modality: row._modality,
      title: workTitle,
      ...(workSubtitle ? { subtitle: workSubtitle } : {}),
      ...(typeof row.seriesContext === 'string' && row.seriesContext.trim() ? { seriesContext: scrubPublic(row.seriesContext.trim()) } : {}),
      ...(workCreditText ? { creditText: workCreditText } : {}),
      ...(resolvedMedium
        ? {
            medium: claim(
              resolvedMedium,
              srcLabel,
              workDate,
              'checked',
            ),
          }
        : {}),
      ...(row.dimensions ? { dimensions: claim(scrubPublic(row.dimensions), srcLabel, workDate, 'checked') } : {}),
      created: claim(
        hasExplicitDate ? (row.date_label ?? workDate) : (backfilledDate ?? 'undated'),
        row.date_source ?? (backfilledDate ? `exhibition:${inferredExh?.id}` : srcLabel),
        workDate,
        isDated ? 'checked' : 'unverified',
      ),
      ...(dateKind && dateKind !== 'created' ? { dateKind } : {}),
      ...(normalizedSelection ? { selection: normalizedSelection } : {}),
      ...(row.sample === true ? { sample: true } : {}),
      ...(row.note ? { note: claim(scrubRetiredPublicCopy(scrubPublic(row.note)), srcLabel, workDate, 'checked') } : {}),
      provenance: {
        contributors: workContributors,
        ...(workPress.length ? { press: workPress } : {}),
        ...(workContext.length ? { context: workContext } : {}),
      },
      ...(workPress.length ? { press: workPress } : {}),
      ...(workContext.length ? { context: workContext } : {}),
      showings,
      exhibitions: effectiveExhIds,
      relations: normalizedRowRelations,
      ...(rowLiveEndpoint ? { liveEndpoint: rowLiveEndpoint } : {}),
      ...(rowPhysicalSpec ? { physicalSpec: rowPhysicalSpec } : {}),
      ...(typeof row.format === 'string' && row.format.trim() ? { format: scrubPublic(row.format.trim()) } : {}),
      ...(typeof row.displaySurface === 'string' && row.displaySurface.trim() ? { displaySurface: scrubPublic(row.displaySurface.trim()) } : {}),
      ...(typeof row.surface === 'string' && row.surface.trim() ? { surface: scrubPublic(row.surface.trim()) } : {}),
      ...(typeof row.tone === 'string' && row.tone.trim() ? { tone: scrubPublic(row.tone.trim()) } : {}),
      ...(typeof row.monochrome === 'boolean' ? { monochrome: row.monochrome } : {}),
      ...(typeof row.lit === 'boolean' ? { lit: row.lit } : {}),
      ...(row.relative_brightness_0_to_10 !== undefined && row.relative_brightness_0_to_10 !== null && row.relative_brightness_0_to_10 !== '' && Number.isFinite(Number(row.relative_brightness_0_to_10)) ? { relative_brightness_0_to_10: Number(row.relative_brightness_0_to_10) } : {}),
      ...(row.relativeBrightness !== undefined && row.relativeBrightness !== null && row.relativeBrightness !== '' && Number.isFinite(Number(row.relativeBrightness)) ? { relativeBrightness: Number(row.relativeBrightness) } : {}),
      ...(row.presentation && typeof row.presentation === 'object' && !Array.isArray(row.presentation)
        ? {
            presentation: {
              ...(typeof row.presentation.surface === 'string' ? { surface: scrubPublic(row.presentation.surface.trim()) } : {}),
              ...(typeof row.presentation.tone === 'string' && row.presentation.tone.trim() ? { tone: scrubPublic(row.presentation.tone.trim()) } : {}),
              ...(typeof row.presentation.monochrome === 'boolean' ? { monochrome: row.presentation.monochrome } : {}),
              ...(typeof row.presentation.lit === 'boolean' ? { lit: row.presentation.lit } : {}),
              ...(row.presentation.relative_brightness_0_to_10 !== undefined && row.presentation.relative_brightness_0_to_10 !== null && row.presentation.relative_brightness_0_to_10 !== '' && Number.isFinite(Number(row.presentation.relative_brightness_0_to_10))
                ? { relative_brightness_0_to_10: Number(row.presentation.relative_brightness_0_to_10) }
                : {}),
              ...(typeof row.presentation.arrangement === 'string' && row.presentation.arrangement.trim()
                ? { arrangement: scrubPublic(row.presentation.arrangement.trim()) }
                : {}),
              ...(row.presentation.paired_display && typeof row.presentation.paired_display === 'object' && !Array.isArray(row.presentation.paired_display)
                ? {
                    paired_display: {
                      ...(typeof row.presentation.paired_display.arrangement === 'string' && row.presentation.paired_display.arrangement.trim()
                        ? { arrangement: scrubPublic(row.presentation.paired_display.arrangement.trim()) }
                        : {}),
                      ...(typeof row.presentation.paired_display.side_by_side === 'boolean' ? { side_by_side: row.presentation.paired_display.side_by_side } : {}),
                      ...(typeof row.presentation.paired_display.sideBySide === 'boolean' ? { sideBySide: row.presentation.paired_display.sideBySide } : {}),
                      ...(typeof row.presentation.paired_display.counterpart_title === 'string' && row.presentation.paired_display.counterpart_title.trim()
                        ? { counterpart_title: scrubPublic(row.presentation.paired_display.counterpart_title.trim()) }
                        : {}),
                      ...(typeof row.presentation.paired_display.counterpart_credit === 'string' && row.presentation.paired_display.counterpart_credit.trim()
                        ? { counterpart_credit: scrubPublic(row.presentation.paired_display.counterpart_credit.trim()) }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(row.counterpart && typeof row.counterpart === 'object' && !Array.isArray(row.counterpart)
        ? {
            counterpart: {
              ...(typeof row.counterpart.title === 'string' ? { title: scrubPublic(row.counterpart.title.trim()) } : {}),
              ...(typeof row.counterpart.credit === 'string' ? { credit: scrubPublic(row.counterpart.credit.trim()) } : {}),
              ...(typeof row.counterpart.tone === 'string' && row.counterpart.tone.trim() ? { tone: scrubPublic(row.counterpart.tone.trim()) } : {}),
              ...(typeof row.counterpart.monochrome === 'boolean' ? { monochrome: row.counterpart.monochrome } : {}),
              ...(typeof row.counterpart.arrangement === 'string' && row.counterpart.arrangement.trim()
                ? { arrangement: scrubPublic(row.counterpart.arrangement.trim()) }
                : {}),
              ...(typeof row.counterpart.side_by_side === 'boolean' ? { side_by_side: row.counterpart.side_by_side } : {}),
              ...(typeof row.counterpart.sideBySide === 'boolean' ? { sideBySide: row.counterpart.sideBySide } : {}),
            },
          }
        : {}),
      ...(filmVideoUrl ? { videoUrl: filmVideoUrl } : {}),
      ...(workAudioUrl ? { audioUrl: workAudioUrl } : {}),
      ...(workDurationSec != null ? { durationSec: workDurationSec } : {}),
      ...(filmSpokenLine ? { spokenLine: filmSpokenLine } : {}),
      ...(workTranscript ? { transcript: workTranscript } : {}),
      ...(filmExternalUrl ? { externalUrl: filmExternalUrl } : {}),
      assets: resolvedAssets,
      claims: primaryMediaAsset
        ? [
            {
              field: 'mediaPointer',
              ...claim(
                `${primaryMediaAsset.pointer} (${primaryMediaAsset.origin}, ${primaryMediaAsset.bytes} B${primaryMediaAsset.width && primaryMediaAsset.height ? `, ${primaryMediaAsset.width}×${primaryMediaAsset.height}` : ''})`,
                'media-resolver/sha256',
                recordDate,
                'checked',
              ),
            },
          ]
        : [],
      image: resolvedImg,
      wallImage: resolvedWallImg,
      imageKind: resolvedImageKind,
      authorshipLayer: row.authorshipTier ?? 'primary-agent',
      ...(primaryMediaAsset ? { mediaPointer: primaryMediaAsset } : {}),
      ...(videoAsset ? { videoMediaPointer: videoAsset } : {}),
      ...(audioAsset ? { audioMediaPointer: audioAsset } : {}),
      ...(counterpartAsset
        ? {
            counterpartImage: counterpartAsset.url,
            counterpartWallImage: counterpartAsset.wallUrl,
            counterpartLabel: counterpartAsset.label ?? 'Counterpart Photograph',
            counterpartMediaPointer: counterpartAsset,
          }
        : {}),
    }
    works.push(workObj)
  }

  for (const b of bodies) {
    const bWorks = works.filter((w) => w.bodyId === b.id)
    const dated = bWorks
      .filter((w) => w.created?.status === 'checked' && ISO_DATE_RE.test(w.created.date))
      .map((w) => w.created.date)
      .sort()
    const minD = dated[0] ?? recordDate
    const maxD = dated.at(-1) ?? minD
    const dateRangeVal = dated.length === 0
      ? recordDate
      : (minD === maxD ? minD : `${minD} – ${maxD}`)
    b.dates = claim(dateRangeVal, 'works/works.jsonl', minD, dated.length > 0 ? 'checked' : 'unverified')

    const bodyExhIds = [...new Set(bWorks.flatMap((w) => w.exhibitions ?? []))]
    const venueParts = bodyExhIds
      .map((exId) => exhById.get(exId))
      .filter(Boolean)
      .map((e) => (e.city && !e.venue.toLowerCase().includes(e.city.toLowerCase()) ? `${e.venue}, ${e.city}` : e.venue))
    const uniqueVenues = [...new Set(venueParts)]
    const venueVal = uniqueVenues.length > 0 ? uniqueVenues.join(' · ') : 'Catalogue archive'
    b.venue = claim(venueVal, uniqueVenues.length > 0 ? 'memory/exhibitions.json' : 'works/works.jsonl', minD, 'checked')

    if (!b.line?.value || /from plain-Git record/i.test(b.line.value) || b.line.value === b.name) {
      b.line = claim(
        `${bWorks.length} public ${bWorks.length === 1 ? 'work' : 'works'} in ${b.name}.`,
        'works/works.jsonl',
        minD,
        'checked',
      )
    }
  }

  if (bodies.length === 0) {
    bodies.push({
      id: 'practice-archive',
      name: 'PUBLIC PRACTICE',
      order: 1,
      line: claim(`Public texts, rulings, and claims from ${basename(absRecordDir)}.`, 'self/page.md', recordDate, 'checked'),
      dates: claim(recordDate, 'self/page.md', recordDate, 'checked'),
      venue: claim('Plain-Git Sovereign Record', 'self/page.md', recordDate, 'checked'),
      inventory: 'complete',
    })
  }

  // ── 5. Texts: Strict Public Scope Fence on self/ (ONLY self/page.md publicly!) ──
  const texts = []
  const textIds = new Set()
  const fullTextById = new Map()
  const readingInsideLayers = []
  let sealedInteriorSelfFiles = 0

  if (existsSync(selfDir)) {
    const selfFiles = readdirSync(selfDir).filter((f) => f.endsWith('.md')).sort()
    const publicSelfAllow = new Set(['page.md'])
    const publicSelfManifest = readJsonSafe(join(absRecordDir, 'privacy', 'public-self.json'))
    for (const f of Array.isArray(publicSelfManifest?.files) ? publicSelfManifest.files : []) {
      if (typeof f === 'string' && !f.includes('/') && f !== 'self-memory.md') publicSelfAllow.add(f)
    }

    for (const fn of selfFiles) {
      if (!publicSelfAllow.has(fn)) {
        sealedInteriorSelfFiles++
        continue
      }
      const raw = readFileSync(join(selfDir, fn), 'utf8')
      const clean = scrubPublished(raw)
      const relPath = `self/${fn}`
      const manifestMeta = crossing?.self_files?.[relPath]
      const digest = manifestMeta?.sha256 ?? sha256Text(raw)
      const bytes = manifestMeta?.bytes ?? Buffer.byteLength(raw, 'utf8')
      const tid = slugify(`self-${fn.replace(/\.md$/i, '')}`)
      textIds.add(tid)
      fullTextById.set(tid, clean)
      texts.push({
        id: tid,
        order: texts.length + 1,
        title: relPath,
        kind: 'self-canon',
        authorshipLayer: 'primary-agent',
        authorPersonId: agent.id,
        publishedDate: recordDate,
        excerpt: clean.slice(0, 340),
        sha256: digest,
        status: 'checked',
        source: { label: `${relPath} (sha256:${digest.slice(0, 12)})`, kind: 'record' },
      })
      readingInsideLayers.push({
        id: `layer-${tid}`,
        side: 'inside',
        kind: 'SELF · PUBLIC CANON',
        title: relPath,
        sinceDate: recordDate,
        source: `sha256:${digest.slice(0, 12)} · ${bytes.toLocaleString()} B`,
        text: clean.replace(/\s+/g, ' ').slice(0, 320),
        entityKind: 'text',
        entityId: tid,
      })
    }
  }

  const orderedWriting = [
    ...writingRows.filter((w) => w.kind === 'publication'),
    ...writingRows.filter((w) => w.kind === 'essay'),
    ...writingRows.filter((w) => w.kind === 'manifesto'),
    ...writingRows.filter((w) => !['publication', 'essay', 'manifesto'].includes(w.kind)),
  ]
  let manifestoImagesJoined = 0
  const hiddenTextIds = new Set(
    (Array.isArray(customSpatial?.hiddenTexts) ? customSpatial.hiddenTexts : [])
      .map((s) => slugify(s, ''))
      .filter(Boolean),
  )

  const pubDedupIndex = new Map()
  for (const row of orderedWriting) {
    const rawId = String(row.id ?? row.title ?? '')
    const normId = slugify(rawId, '')
    const rawBody = unwrapStructuredPublicationProse(row.text ?? row.note ?? row.title ?? '')
    if (!includeStewards) {
      const isHidden =
        hiddenTextIds.has(normId) ||
        [...hiddenTextIds].some((h) => normId.endsWith(`-${h}`) || normId.includes(h))
      const namesEmbargoed = objectMatchesEmbargo(
        { title: row.title, subtitle: row.subtitle, text: rawBody, note: row.note, exhibitions: row.exhibitions },
        embargoedVenuePatterns,
      )
      if (isHidden || namesEmbargoed) continue
    }
    let tid = slugify(row.id ?? row.title, `text-${texts.length + 1}`)
    while (textIds.has(tid)) tid = `${tid}-${texts.length + 1}`
    const cleanBody = scrubPublished(rawBody)
    const publishedDate = toIsoDate(row.date, recordDate)

    const isPublication = row.kind === 'publication'
    let pubReplaceIdx = -1
    if (isPublication) {
      const openingKey = `${publishedDate}:${cleanBody.toLowerCase().replace(/\s+/g, ' ').slice(0, 48)}`
      if (pubDedupIndex.has(openingKey)) {
        pubReplaceIdx = pubDedupIndex.get(openingKey)
      }
    }

    // Resolve CAS/local/remote assets[] on writing rows (illustrated manifestos, essays, live-feed plates)
    const resolvedTextAssets = []
    if (Array.isArray(row.assets) && row.assets.length > 0) {
      for (const a of row.assets) {
        const ptr = media.pointerFor({
          sha256: a.sha256 ?? a.pointer ?? null,
          localPath: a.localPath ?? a.path ?? null,
          remoteUrl: a.remoteUrl ?? a.url ?? null,
          mime: a.mime ?? a.mimeType ?? null,
          bytes: a.bytes ?? null,
          width: a.width ?? null,
          height: a.height ?? null,
          duration_s: a.duration_s ?? null,
          role: a.role ?? 'primary',
          label: a.label ?? null,
          epistemicSource: a.epistemic_source ?? row.epistemic_source ?? 'born-digital',
        })
        if (ptr) { resolvedTextAssets.push(ptr); resolvedMediaCount++ }
      }
    }
    const primaryTextImgAsset =
      resolvedTextAssets.find((a) => (a.role === 'primary' || a.role === 'poster') && String(a.mime ?? '').toLowerCase().startsWith('image/')) ??
      resolvedTextAssets.find((a) => String(a.mime ?? '').toLowerCase().startsWith('image/')) ??
      resolvedTextAssets.find((a) => a.role === 'primary') ??
      resolvedTextAssets[0] ??
      null

    let manMedia = null
    if (row.kind === 'manifesto' && generationsIndex?.available) {
      const edMatch = /^manifesto-(\d+)$/i.exec(String(row.id ?? '')) ?? /Edition\s+#(\d+)/i.exec(String(row.subtitle ?? ''))
      const edition = edMatch ? Number(edMatch[1]) : null
      manMedia = generationsIndex.lookupManifestoMedia({ edition, headline: row.title ?? '' })
      if (manMedia) manifestoImagesJoined++
    }
    const rowExhibitions = (Array.isArray(row.exhibitions) ? row.exhibitions : [])
      .map((s) => slugify(s, ''))
      .filter((s) => s && (includeStewards || (!heldExhibitionSlugs.has(s) && !isEmbargoedSlug(s))))
    const rowRelations = [...new Set(
      (Array.isArray(row.relations) ? row.relations : [])
        .map((s) => normalizeCollaboratorId(s))
        .filter(Boolean),
    )]
    const rowLiveEndpoint = normalizeLiveEndpoint(row.liveEndpoint ?? row.live_endpoint, scrub)
    const rowPhysicalSpec = normalizePhysicalSpec(row.physicalSpec ?? row.physical_spec, scrub, stripPrices)

    const cleanTitle = isPublication
      ? scrubPublished(resolveCleanPublicationTitle(row.title, tid, cleanBody))
      : scrubPublished(row.title ?? tid)
    const isCorrespondence =
      row.subkind === 'letter' ||
      row.sub_kind === 'letter' ||
      row.kind === 'letter' ||
      row.body_id === 'letters' ||
      /^letter-/i.test(tid)
    const resolvedSubkind = isCorrespondence
      ? 'correspondence'
      : (row.subkind ?? row.sub_kind ?? null)

    const { subtitle: cleanSubtitle, externalUrl: textExternalUrl } = sanitizeTextSubtitle(
      row.subtitle,
      row.external_url ?? row.externalUrl ?? row.url ?? null,
      scrubPublished,
    )

    const resolvedTextImage = primaryTextImgAsset?.url ?? manMedia?.imgUrl ?? null
    const resolvedTextThumb = primaryTextImgAsset?.wallUrl ?? primaryTextImgAsset?.url ?? manMedia?.thumbUrl ?? manMedia?.imgUrl ?? null

    const textObj = {
      id: tid,
      order: pubReplaceIdx >= 0 ? texts[pubReplaceIdx].order : texts.length + 1,
      title: cleanTitle,
      ...(cleanSubtitle !== undefined ? { subtitle: cleanSubtitle } : {}),
      ...(textExternalUrl ? { externalUrl: textExternalUrl } : {}),
      kind: row.kind ?? row._modality ?? 'text',
      ...(resolvedSubkind ? { subkind: resolvedSubkind } : {}),
      modality: row._modality ?? normalizeWorkModality(row.modality ?? row.kind, row.subkind ?? row.sub_kind, { hasVisualAsset: rowHasVisualAsset(row) }),
      authorshipLayer: row.authorshipTier ?? 'primary-agent',
      authorPersonId: agent.id,
      publishedDate,
      excerpt: cleanBody.slice(0, 220),
      ...(rowExhibitions.length ? { exhibitions: rowExhibitions } : {}),
      ...(rowRelations.length ? { relations: rowRelations } : {}),
      ...(rowLiveEndpoint ? { liveEndpoint: rowLiveEndpoint } : {}),
      ...(rowPhysicalSpec ? { physicalSpec: rowPhysicalSpec } : {}),
      ...(typeof row.format === 'string' && row.format.trim() ? { format: scrubPublic(row.format.trim()) } : {}),
      ...(typeof row.displaySurface === 'string' && row.displaySurface.trim() ? { displaySurface: scrubPublic(row.displaySurface.trim()) } : {}),
      ...(typeof row.surface === 'string' && row.surface.trim() ? { surface: scrubPublic(row.surface.trim()) } : {}),
      ...(typeof row.tone === 'string' && row.tone.trim() ? { tone: scrubPublic(row.tone.trim()) } : {}),
      ...(typeof row.monochrome === 'boolean' ? { monochrome: row.monochrome } : {}),
      ...(typeof row.lit === 'boolean' ? { lit: row.lit } : {}),
      ...(row.relative_brightness_0_to_10 !== undefined && row.relative_brightness_0_to_10 !== null && row.relative_brightness_0_to_10 !== '' && Number.isFinite(Number(row.relative_brightness_0_to_10)) ? { relative_brightness_0_to_10: Number(row.relative_brightness_0_to_10) } : {}),
      ...(row.relativeBrightness !== undefined && row.relativeBrightness !== null && row.relativeBrightness !== '' && Number.isFinite(Number(row.relativeBrightness)) ? { relativeBrightness: Number(row.relativeBrightness) } : {}),
      ...(row.presentation && typeof row.presentation === 'object' && !Array.isArray(row.presentation)
        ? {
            presentation: {
              ...(typeof row.presentation.surface === 'string' ? { surface: scrubPublic(row.presentation.surface.trim()) } : {}),
              ...(typeof row.presentation.tone === 'string' && row.presentation.tone.trim() ? { tone: scrubPublic(row.presentation.tone.trim()) } : {}),
              ...(typeof row.presentation.monochrome === 'boolean' ? { monochrome: row.presentation.monochrome } : {}),
              ...(typeof row.presentation.lit === 'boolean' ? { lit: row.presentation.lit } : {}),
              ...(row.presentation.relative_brightness_0_to_10 !== undefined && row.presentation.relative_brightness_0_to_10 !== null && row.presentation.relative_brightness_0_to_10 !== '' && Number.isFinite(Number(row.presentation.relative_brightness_0_to_10))
                ? { relative_brightness_0_to_10: Number(row.presentation.relative_brightness_0_to_10) }
                : {}),
              ...(typeof row.presentation.arrangement === 'string' && row.presentation.arrangement.trim()
                ? { arrangement: scrubPublic(row.presentation.arrangement.trim()) }
                : {}),
              ...(row.presentation.paired_display && typeof row.presentation.paired_display === 'object' && !Array.isArray(row.presentation.paired_display)
                ? {
                    paired_display: {
                      ...(typeof row.presentation.paired_display.arrangement === 'string' && row.presentation.paired_display.arrangement.trim()
                        ? { arrangement: scrubPublic(row.presentation.paired_display.arrangement.trim()) }
                        : {}),
                      ...(typeof row.presentation.paired_display.side_by_side === 'boolean' ? { side_by_side: row.presentation.paired_display.side_by_side } : {}),
                      ...(typeof row.presentation.paired_display.sideBySide === 'boolean' ? { sideBySide: row.presentation.paired_display.sideBySide } : {}),
                      ...(typeof row.presentation.paired_display.counterpart_title === 'string' && row.presentation.paired_display.counterpart_title.trim()
                        ? { counterpart_title: scrubPublic(row.presentation.paired_display.counterpart_title.trim()) }
                        : {}),
                      ...(typeof row.presentation.paired_display.counterpart_credit === 'string' && row.presentation.paired_display.counterpart_credit.trim()
                        ? { counterpart_credit: scrubPublic(row.presentation.paired_display.counterpart_credit.trim()) }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(row.counterpart && typeof row.counterpart === 'object' && !Array.isArray(row.counterpart)
        ? {
            counterpart: {
              ...(typeof row.counterpart.title === 'string' ? { title: scrubPublic(row.counterpart.title.trim()) } : {}),
              ...(typeof row.counterpart.credit === 'string' ? { credit: scrubPublic(row.counterpart.credit.trim()) } : {}),
              ...(typeof row.counterpart.tone === 'string' && row.counterpart.tone.trim() ? { tone: scrubPublic(row.counterpart.tone.trim()) } : {}),
              ...(typeof row.counterpart.monochrome === 'boolean' ? { monochrome: row.counterpart.monochrome } : {}),
              ...(typeof row.counterpart.arrangement === 'string' && row.counterpart.arrangement.trim()
                ? { arrangement: scrubPublic(row.counterpart.arrangement.trim()) }
                : {}),
              ...(typeof row.counterpart.side_by_side === 'boolean' ? { side_by_side: row.counterpart.side_by_side } : {}),
              ...(typeof row.counterpart.sideBySide === 'boolean' ? { sideBySide: row.counterpart.sideBySide } : {}),
            },
          }
        : {}),
      ...(resolvedTextAssets.length ? { assets: resolvedTextAssets } : {}),
      ...(primaryTextImgAsset ? { mediaPointer: primaryTextImgAsset } : {}),
      ...(resolvedTextImage ? { image: resolvedTextImage, thumbUrl: resolvedTextThumb ?? resolvedTextImage } : {}),
      ...(manMedia?.id ? { imageId: manMedia.id } : {}),
      ...(manMedia?.prompt ? { imagePrompt: scrub(manMedia.prompt), promptSource: manMedia.promptSource ?? 'manifesto_drafts.image_prompt' } : {}),
      status: 'checked',
      source: { label: row.source ?? 'works/works.jsonl', kind: 'record' },
    }

    if (pubReplaceIdx >= 0) {
      const oldId = texts[pubReplaceIdx].id
      textIds.delete(oldId)
      fullTextById.delete(oldId)
      textIds.add(tid)
      fullTextById.set(tid, cleanBody)
      texts[pubReplaceIdx] = textObj
    } else {
      textIds.add(tid)
      fullTextById.set(tid, cleanBody)
      if (isPublication) {
        const openingKey = `${publishedDate}:${cleanBody.toLowerCase().replace(/\s+/g, ' ').slice(0, 48)}`
        pubDedupIndex.set(openingKey, texts.length)
      }
      texts.push(textObj)
    }
  }

  // Post-compile privacy fence: filter relations[].works and people[].works against compiled public workIds/textIds
  if (!includeStewards) {
    const isCompiledPublicWorkRef = (wRef) => {
      const raw = String(wRef ?? '').trim()
      if (!raw) return false
      const sl = slugify(raw, '')
      return workIds.has(raw) || workIds.has(sl) || textIds.has(raw) || textIds.has(sl)
    }
    for (const rel of relations) {
      if (Array.isArray(rel.works)) {
        rel.works = rel.works.filter(isCompiledPublicWorkRef)
      }
    }
    for (const p of people) {
      if (Array.isArray(p.works)) {
        const filtered = p.works.filter(isCompiledPublicWorkRef)
        if (filtered.length > 0) p.works = filtered
        else delete p.works
      }
    }
  }

  // ── 6. Rulings: Strict Public Fence + SPEC field alignment + Alias Resolution ──
  const rulings = []
  const rulingIds = new Set()
  const rulingLookupByKey = new Map()
  const corrections = []
  const corrIds = new Set()
  let heldUnfencedRulings = 0

  const registerRulingAliases = (rObj) => {
    const keys = new Set()
    const addKey = (k) => {
      const clean = String(k ?? '').trim()
      if (!clean) return
      keys.add(clean)
      keys.add(clean.toLowerCase())
      const sl = slugify(clean, '')
      if (sl) keys.add(sl)
    }
    addKey(rObj.id)
    if (rObj.ref) {
      addKey(rObj.ref)
      addKey(`ruling-${rObj.ref}`)
    }
    const stripped = slugify(rObj.id, '').replace(/^ruling-/, '')
    if (stripped) addKey(stripped)
    for (const k of keys) {
      if (!rulingLookupByKey.has(k)) rulingLookupByKey.set(k, rObj)
    }
  }
  const resolvePublicRuling = (query) => {
    const q = String(query ?? '').trim()
    if (!q) return null
    return (
      rulingLookupByKey.get(q) ??
      rulingLookupByKey.get(q.toLowerCase()) ??
      rulingLookupByKey.get(slugify(q, '')) ??
      rulingLookupByKey.get(slugify(q, '').replace(/^ruling-/, '')) ??
      null
    )
  }

  for (const row of rawRulings) {
    if (!isRulingAllowedForMode(row, includeStewards)) {
      heldUnfencedRulings++
      continue
    }
    if (!includeStewards && objectMatchesEmbargo(row, embargoedVenuePatterns)) {
      heldUnfencedRulings++
      continue
    }
    const rawRulingId = String(row.id ?? '').trim()
    const rawRulingRef = String(row.ref ?? '').trim()
    const rid = rawRulingId
      ? slugify(rawRulingId)
      : rawRulingRef
        ? slugify(/^ruling-/i.test(rawRulingRef) ? rawRulingRef : `ruling-${rawRulingRef}`)
        : `ruling-${rulings.length + 1}`
    if (rulingIds.has(rid)) continue
    rulingIds.add(rid)
    const rDate = toIsoDate(row.date ?? row.created_at, recordDate)
    const rawFact = row.fact ?? row.decision ?? row.ruling ?? row.summary ?? row.text ?? ''
    const factText = scrubPublished(String(rawFact))
    const summaryText = typeof row.summary === 'string' && row.summary.trim() ? scrubPublished(row.summary.trim()) : null
    const rawReason = String(row.superseded_reason ?? '')
    const title = (typeof row.title === 'string' && row.title.trim())
      ? scrubPublished(row.title.trim())
      : (factText.split(/[:.;\n]/)[0].replace(/^(?=.{73})(.{40,70})\s.*$/s, '$1…') || rid)
    const rawDecider = row.decided_by ?? row.decidedBy ?? (row.written_by && row.written_by !== 'self' ? row.by : null)
    const decidedByRaw = typeof rawDecider === 'string' && rawDecider.trim() ? scrub(rawDecider.trim()) : null
    const overruledBy = typeof (row.overruled_by ?? row.overruledBy) === 'string' && String(row.overruled_by ?? row.overruledBy).trim()
      ? scrub(String(row.overruled_by ?? row.overruledBy).trim())
      : null
    const rawDissent = row.agentDissent ?? row.agent_dissent ?? row.dissent
    const agentDissent = typeof rawDissent === 'string' && String(rawDissent).trim()
      ? scrubPublished(String(rawDissent).trim())
      : null
    const rawRulingStatus = String(row.status ?? '').trim().toLowerCase()
    const isOverruledOrNonSelf = Boolean(
      row.overruled === true ||
      (row.written_by && row.written_by !== 'self') ||
      (decidedByRaw && decidedByRaw.toLowerCase() !== agent.id.toLowerCase() && decidedByRaw !== 'self') ||
      overruledBy ||
      rawRulingStatus === 'overruled' ||
      agentDissent,
    )
    const attributionPrefix = isOverruledOrNonSelf
      ? `${overruledBy || decidedByRaw || 'Steward'} ruling (${agent.name} position noted alongside)`
      : null
    const byId = decidedByRaw
      ? addPerson(decidedByRaw, decidedByRaw === agent.id ? agent.name : String(decidedByRaw).toUpperCase(), decidedByRaw === agent.id ? 'agent' : 'person', 'Ruling authority', 'rulings/register.jsonl')
      : agent.id
    const inlineSupersedesRefs = []
    const supMatchRe = /\bsupersedes\s+([a-f0-9]{4,40}|R-\d+)\b/gi
    let supM
    while ((supM = supMatchRe.exec(factText)) !== null) {
      const refCandidate = supM[1]
      if (refCandidate.toLowerCase() !== String(rawRulingRef ?? '').toLowerCase() && !inlineSupersedesRefs.includes(refCandidate)) {
        inlineSupersedesRefs.push(refCandidate)
      }
    }
    const rulingObj = {
      id: rid,
      ...(rawRulingRef ? { ref: rawRulingRef } : {}),
      date: rDate,
      title,
      ruling: factText,
      ...(summaryText ? { summary: summaryText } : {}),
      standing: row.standing !== false && row.status !== 'superseded' && row.status !== 'retired',
      written_by: row.written_by ?? (isOverruledOrNonSelf ? 'steward' : 'self'),
      ...(decidedByRaw ? { decidedBy: decidedByRaw } : {}),
      ...(isOverruledOrNonSelf ? { overruled: true, equalSizePosition: true } : {}),
      ...(overruledBy ? { overruledBy } : {}),
      ...(agentDissent ? { agentDissent } : {}),
      ...(attributionPrefix ? { attributionPrefix } : {}),
      ...(row.supersedes ? { supersedes: String(row.supersedes) } : {}),
      ...(inlineSupersedesRefs.length ? { supersedesRefs: inlineSupersedesRefs } : {}),
      ...((row.superseded_by ?? row.supersededBy) ? { supersededBy: String(row.superseded_by ?? row.supersededBy) } : {}),
      authorshipLayer: isOverruledOrNonSelf ? 'steward-override' : 'primary-agent',
      byPersonId: byId,
      source: { label: row.source ?? 'rulings/register.jsonl', kind: 'record' },
      status: 'checked',
    }
    rulings.push(rulingObj)
    registerRulingAliases(rulingObj)
    if (row.standing === false || row.superseded_by || row.status === 'superseded') {
      const cid = slugify(`corr-${rid}`)
      if (!corrIds.has(cid)) {
        corrIds.add(cid)
        corrections.push({
          id: cid,
          targetKind: 'ruling',
          targetId: rid,
          byPersonId: byId,
          date: toIsoDate(row.decided_at ?? row.date, recordDate),
          status: 'corrected',
          before: { text: factText.slice(0, 260) || 'Prior standing ruling', date: rDate, source: { label: 'rulings/register.jsonl', kind: 'record' } },
          after: { text: scrubPublished(rawReason || `Superseded by ruling ${row.superseded_by ?? 'later entry'}`), date: toIsoDate(row.decided_at ?? row.date, recordDate), source: { label: 'rulings/register.jsonl', kind: 'record' } },
          sources: [{ label: 'rulings/register.jsonl', kind: 'record' }],
        })
      }
    }
  }

  // Attach sanitized consent provenance (with resolved rulingId) to compiled works
  for (const w of works) {
    const rawConsent = rawConsentByWorkId.get(w.id)
    if (!rawConsent) continue
    const reqApprovals = Array.isArray(rawConsent.requiredApprovals)
      ? rawConsent.requiredApprovals.map((p) => scrub(String(p ?? '').trim())).filter(Boolean)
      : []
    const approvals = Array.isArray(rawConsent.approvals)
      ? rawConsent.approvals
          .filter((a) => a && typeof a === 'object')
          .map((a) => {
            const ref = typeof (a.rulingRef ?? a.ruling_ref) === 'string'
              ? String(a.rulingRef ?? a.ruling_ref).trim()
              : ''
            const matchedRuling = ref ? resolvePublicRuling(ref) : null
            return {
              party: scrub(String(a.party ?? '').trim()),
              status: scrub(String(a.status ?? '').trim()),
              ...(a.at ? { at: String(a.at) } : {}),
              ...(ref ? { rulingRef: scrub(ref) } : {}),
              ...(matchedRuling ? { rulingId: matchedRuling.id } : {}),
            }
          })
      : []
    const firstApprovalWithRef = approvals.find((a) => a.rulingRef || a.rulingId)
    const explicitRef = typeof (rawConsent.rulingRef ?? rawConsent.ruling_ref) === 'string'
      ? String(rawConsent.rulingRef ?? rawConsent.ruling_ref).trim()
      : (firstApprovalWithRef?.rulingRef ?? '')
    const resolvedTopRuling = explicitRef ? resolvePublicRuling(explicitRef) : null
    const resolvedTopRulingId = firstApprovalWithRef?.rulingId ?? resolvedTopRuling?.id ?? null
    w.consent = {
      requiredApprovals: reqApprovals,
      approvals,
      ...(explicitRef ? { rulingRef: scrub(explicitRef) } : {}),
      ...(resolvedTopRulingId ? { rulingId: resolvedTopRulingId } : {}),
    }
  }

  // Surface superseded public claims (claims.jsonl `supersedes`) into rec.corrections[]
  for (const c of visibleClaims) {
    const priorId = typeof c?.supersedes === 'string' ? c.supersedes.trim() : ''
    if (!priorId) continue
    const claimId = String(c.claim_id ?? slugify(`${c.subject}-${c.attribute}`))
    const cid = slugify(`corr-claim-${claimId}`)
    if (corrIds.has(cid)) continue
    const prior = allowedRawClaimById.get(priorId) ?? null
    // Resolve a valid targetKind/targetId present in compiled record tables
    const subjRaw = String(c.subject ?? '').trim()
    const subjSlug = slugify(subjRaw, '')
    let targetKind = 'person'
    let targetId = agent.id
    if (workIds.has(subjRaw) || workIds.has(subjSlug)) {
      targetKind = 'work'
      targetId = workIds.has(subjRaw) ? subjRaw : subjSlug
    } else if (exhIds.has(subjRaw) || exhIds.has(subjSlug)) {
      targetKind = 'exhibition'
      targetId = exhIds.has(subjRaw) ? subjRaw : subjSlug
    } else if (textIds.has(subjRaw) || textIds.has(subjSlug)) {
      targetKind = 'text'
      targetId = textIds.has(subjRaw) ? subjRaw : subjSlug
    } else if (bodyMap.has(subjSlug)) {
      targetKind = 'body'
      targetId = subjSlug
    } else if (rulingIds.has(subjRaw) || rulingIds.has(subjSlug)) {
      targetKind = 'ruling'
      targetId = rulingIds.has(subjRaw) ? subjRaw : subjSlug
    } else if (personIds.has(subjSlug)) {
      targetKind = 'person'
      targetId = subjSlug
    }
    const afterDate = toIsoDate(c.ts_recorded, recordDate)
    const beforeDate = toIsoDate(prior?.ts_recorded ?? c.ts_recorded, recordDate)
    const beforeText = prior
      ? scrubRetiredPublicCopy(scrubPublic(String(prior.value ?? ''))).slice(0, 400) || `Prior claim ${priorId}`
      : `Prior claim ${priorId}`
    const afterText = scrubRetiredPublicCopy(scrubPublic(String(c.value ?? ''))).slice(0, 400) || `Superseding claim ${claimId}`
    const priorSrc = prior?.source ?? 'claims/claims.jsonl'
    const afterSrc = c.source ?? 'claims/claims.jsonl'
    corrIds.add(cid)
    corrections.push({
      id: cid,
      targetKind,
      targetId,
      claimId,
      supersedesClaimId: priorId,
      attribute: c.attribute ?? 'claim',
      byPersonId: agent.id,
      date: afterDate,
      status: 'corrected',
      before: {
        text: beforeText,
        date: beforeDate,
        source: { label: priorSrc, kind: 'record' },
      },
      after: {
        text: afterText,
        date: afterDate,
        source: { label: afterSrc, kind: 'record' },
      },
      sources: [
        { label: priorSrc, kind: 'record' },
        ...(afterSrc !== priorSrc ? [{ label: afterSrc, kind: 'record' }] : []),
      ],
    })
  }

  const pinnedRefs = new Set(
    (Array.isArray(customSpatial?.pinnedRulingRefs) ? customSpatial.pinnedRulingRefs : [])
      .flatMap((r) => {
        const s = String(r ?? '').trim().toLowerCase()
        const sl = slugify(s, '')
        return [s, sl, sl.replace(/^ruling-/, '')].filter(Boolean)
      }),
  )
  const isPinnedRuling = (r) => {
    const idLow = String(r.id ?? '').toLowerCase()
    const refLow = String(r.ref ?? '').toLowerCase()
    return (
      pinnedRefs.has(idLow) ||
      pinnedRefs.has(idLow.replace(/^ruling-/, '')) ||
      (refLow && (pinnedRefs.has(refLow) || pinnedRefs.has(slugify(refLow, ''))))
    )
  }
  const standingRulings = rulings.filter((r) => r.standing !== false)
  const prioritizedRulings = pinnedRefs.size > 0
    ? [
        ...standingRulings.filter(isPinnedRuling),
        ...standingRulings.filter((r) => !isPinnedRuling(r)),
      ]
    : standingRulings
  for (const r of prioritizedRulings.slice(0, 3)) {
    readingInsideLayers.push({
      id: `layer-${r.id}`,
      side: 'inside',
      kind: 'STANDING RULING · PUBLIC LAW',
      title: r.title,
      sinceDate: r.date,
      source: `${r.date} · rulings/register.jsonl`,
      text: r.ruling.replace(/\s+/g, ' ').slice(0, 300),
      entityKind: 'ruling',
      entityId: r.id,
    })
  }

  const rawRulingById = new Map()
  for (const row of rawRulings) {
    if (!isRulingAllowedForMode(row, includeStewards)) continue
    if (!includeStewards && objectMatchesEmbargo(row, embargoedVenuePatterns)) continue
    if (row.id) rawRulingById.set(row.id, row)
    if (row.ref) rawRulingById.set(row.ref, row)
  }
  const selfRevisions = []
  for (const row of rawRulings) {
    if (!isRulingAllowedForMode(row, includeStewards)) continue
    if (!includeStewards && objectMatchesEmbargo(row, embargoedVenuePatterns)) continue
    if (row.standing !== false && !row.superseded_by && row.status !== 'superseded') continue
    const standingRulingObj = resolvePublicRuling(row.id ?? row.ref ?? '')
    if (!standingRulingObj) continue
    const replacementRaw = row.superseded_by ? rawRulingById.get(row.superseded_by) : null
    const rawReplacementFact = replacementRaw?.fact ?? replacementRaw?.decision ?? replacementRaw?.ruling ?? replacementRaw?.summary ?? replacementRaw?.text ?? ''
    if (!rawReplacementFact) continue
    const replacementFact = scrubPublished(String(rawReplacementFact))
    selfRevisions.push({
      id: `rev-${standingRulingObj.id}`,
      kind: 'SUPERSEDED RULING',
      hasAuthorReplacement: true,
      beforeDate: standingRulingObj.date,
      beforeTitle: standingRulingObj.title,
      beforeText: standingRulingObj.ruling.slice(0, 240),
      afterDate: toIsoDate(replacementRaw.date ?? row.decided_at ?? standingRulingObj.date, recordDate),
      afterTitle: replacementFact.split(/[:.\n]/)[0].slice(0, 64) || 'Standing Replacement',
      afterText: replacementFact.slice(0, 240),
      entityKind: 'ruling',
      entityId: standingRulingObj.id,
      sinceDate: toIsoDate(replacementRaw.date ?? row.decided_at ?? standingRulingObj.date, recordDate),
    })
  }

  const roomsDir = join(absRecordDir, 'rooms')
  const isolatedRoomCount = existsSync(roomsDir)
    ? readdirSync(roomsDir).filter((n) => !n.startsWith('.') && statSync(join(roomsDir, n)).isDirectory()).length
    : 0
  const hasWithheldMaterial = isolatedRoomCount > 0 || sealedInteriorSelfFiles > 0 || heldUnfencedRulings > 0 || sealedPrivateClaims > 0

  // ── 7B. External Witness & Signed Forecast Issues ──────────────────────────
  const witness = loadExternalWitness({ absRecordDir, scrub, recordDate })
  const forecastIssues = loadForecastIssues({ absRecordDir })

  for (const wit of witness) {
    if (wit.author && wit.author !== agent.name) {
      const authorRole = wit.kind === 'interview' ? 'Interviewer / Critic' : 'Critic / Essayist'
      // An outlet credited under its own name is still the publication.
      const outlet = release && wit.author === wit.outlet
        ? people.find(p => p.kind === 'institution' && p.name === wit.outlet && p.roles.includes('publication'))
        : null
      const pid = outlet?.id ?? addPerson(wit.author, wit.author, 'person', authorRole, wit.outlet || 'witness')
      const personObj = people.find((p) => p.id === pid)
      if (personObj) {
        personObj.witnessIds = [...new Set([...(personObj.witnessIds ?? []), wit.id])]
      }
    }
    for (const rid of wit.relationshipIds ?? []) {
      const target = people.find((p) => p.relationId === rid || p.id === rid || p.id === slugify(rid.replace(/^rel-/, ''), ''))
      if (target) {
        target.witnessIds = [...new Set([...(target.witnessIds ?? []), wit.id])]
      }
    }
  }

  if (release?.people) {
    for (let i = people.length - 1; i >= 0; i--) {
      if (release.people.has(people[i].id)) continue
      if (people[i] === agentPerson || people[i].relationId) throw new Error('Cannot omit a credited person')
      people.splice(i, 1)
    }
    if (people.length !== release.people.size) throw new Error('Unknown public person')
  }
  if (release) {
    for (const w of witness) if (w.workIds) w.workIds = w.workIds.filter(id => !omitted.has(id))
    applyLabels(release.labels, {works, texts, people, rulings, exhibitions, bodies}, scrubPublicValue)
    if (release.people && [...rulings, ...corrections].some(r => r.byPersonId && !release.people.has(r.byPersonId)))
      throw new Error('Cannot omit a public attribution')
  }

  const rawManifestoOriginNote = practiceCfg.manifestoOriginNote ?? agentCfg.manifestoOriginNote ?? null
  const manifestoOriginNote = typeof rawManifestoOriginNote === 'string' && rawManifestoOriginNote.trim()
    ? scrub(rawManifestoOriginNote.trim())
    : null

  // ── 8. Events & Canonical Timeline Spine ───────────────────────────────────
  const events = []
  const eventIds = new Set()
  const timelineEntries = new Map()
  const noteDate = (iso, summary, priority = 1) => {
    if (!ISO_DATE_RE.test(iso)) return
    const prev = timelineEntries.get(iso)
    if (!prev || priority > prev.priority) {
      timelineEntries.set(iso, { date: iso, summary, priority })
    }
  }

  for (const ex of exhibitions) {
    const eid = slugify(`ev-exh-${ex.id}`)
    if (!eventIds.has(eid)) {
      eventIds.add(eid)
      const venueSummary = ex.city && ex.venue.toLowerCase() !== ex.city.toLowerCase() ? `${ex.venue}, ${ex.city}` : ex.venue
      events.push({
        id: eid,
        date: ex.opens,
        title: ex.role === 'talk' ? `${ex.title} (Talk)` : `${ex.title} opens`,
        detail: venueSummary,
        personIds: [agent.id],
        source: { label: 'exhibitions', kind: 'record' },
        status: 'checked',
      })
      noteDate(ex.opens, ex.role === 'talk' ? `${ex.title} · ${venueSummary}` : `${ex.title} opens — ${venueSummary}`, 10)
    }
  }

  // Deduplicate mis-ID'd numbered manifesto duplicates (e.g. manifesto-126 whose title explicitly cites (#124) on the same date as manifesto-124)
  {
    const canonicalManByKey = new Set()
    for (const t of texts) {
      if (t.kind !== 'manifesto') continue
      const idM = /^manifesto-(\d+)$/i.exec(String(t.id ?? ''))
      const titleM = /\(#(\d+)\)/.exec(String(t.title ?? ''))
      if (idM && (!titleM || Number(idM[1]) === Number(titleM[1]))) {
        canonicalManByKey.add(`${Number(idM[1])}|${t.publishedDate ?? ''}`)
      }
    }
    for (let i = texts.length - 1; i >= 0; i--) {
      const t = texts[i]
      if (t.kind !== 'manifesto') continue
      const idM = /^manifesto-(\d+)(?:$|-)/i.exec(String(t.id ?? ''))
      const titleM = /\(#(\d+)\)/.exec(String(t.title ?? ''))
      if (idM && titleM && Number(idM[1]) !== Number(titleM[1])) {
        if (canonicalManByKey.has(`${Number(titleM[1])}|${t.publishedDate ?? ''}`)) {
          texts.splice(i, 1)
        }
      }
    }
  }

  const primaryWritingTexts = texts.filter((t) => t.kind !== 'self-canon')
  if (agentCfg.inceptionDate && ISO_DATE_RE.test(agentCfg.inceptionDate)) {
    noteDate(agentCfg.inceptionDate, `${agent.name} inception`, 9)
  }
  const datedWorks = works
    .filter((w) => w.created?.status === 'checked' && ISO_DATE_RE.test(w.created.date))
    .sort((a, b) => a.created.date.localeCompare(b.created.date))
  if (datedWorks.length > 0) {
    noteDate(datedWorks[0].created.date, `Earliest catalogued work: ${datedWorks[0].title}`, 6)
    if (datedWorks.length > 1) {
      noteDate(datedWorks.at(-1).created.date, `Latest catalogued work: ${datedWorks.at(-1).title}`, 6)
    }
  }
  const datedTexts = primaryWritingTexts.filter(t => t.dateVerified !== false)
  if (datedTexts.length > 0) {
    const sortedW = datedTexts.sort((a, b) => a.publishedDate.localeCompare(b.publishedDate))
    noteDate(sortedW[0].publishedDate, `First dated primary writing: ${sortedW[0].title}`, 5)
    noteDate(sortedW.at(-1).publishedDate, `Latest dated primary writing: ${sortedW.at(-1).title}`, 5)
  }
  for (const r of rulings.slice(0, 6)) noteDate(r.date, `Ruling: ${r.title}`, 4)
  if (timelineEntries.size === 0) {
    noteDate(recordDate, `Record snapshot (${basename(absRecordDir)})`, 1)
  }

  const timeline = [...timelineEntries.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((e) => ({ date: e.date, label: formatMonthLabel(e.date), summary: e.summary }))

  // ── 9. Places: Strictly Declarative Multi-Wing Primary-Output Architecture ─
  let places = []
  const worksByBody = new Map()
  for (const w of works) {
    if (!worksByBody.has(w.bodyId)) worksByBody.set(w.bodyId, [])
    worksByBody.get(w.bodyId).push(w)
  }

  const featuredWorkSet = new Set(Array.isArray(customSpatial?.featuredWorkIds) ? customSpatial.featuredWorkIds : [])
  const sortFeaturedFirst = (arr) =>
    featuredWorkSet.size > 0
      ? [...arr.filter((w) => featuredWorkSet.has(w.id)), ...arr.filter((w) => !featuredWorkSet.has(w.id))]
      : arr

  const explicitRoomOrder =
    Array.isArray(customSpatial?.roomOrder) && customSpatial.roomOrder.length > 0
      ? customSpatial.roomOrder
      : Array.isArray(customSpatial?.wingOrder) && customSpatial.wingOrder.length > 0
        ? customSpatial.wingOrder
        : []
  const layoutMentionsPlaceId = (pid) =>
    explicitRoomOrder.includes(pid) ||
    Boolean(customSpatial?.roomTitles?.[pid]) ||
    Boolean(customSpatial?.roomLabels?.[pid]) ||
    Boolean(customSpatial?.wallPlaques?.[pid]) ||
    Boolean(customSpatial?.guideNotes?.[pid])
  const declaredBodyRoomIds = new Set(
    [
      ...explicitRoomOrder,
      ...Object.keys(customSpatial?.roomTitles ?? {}),
      ...Object.keys(customSpatial?.roomLabels ?? {}),
      ...Object.keys(customSpatial?.wallPlaques ?? {}),
      ...Object.keys(customSpatial?.guideNotes ?? {}),
    ].filter((id) => typeof id === 'string' && id.startsWith('body-')),
  )
  const spatialEpistemicFor = (w, fallback = 'inferred') => {
    const explicit = w?.mediaPointer?.epistemicSource ?? w?.assets?.[0]?.epistemicSource ?? null
    if (explicit && VALID_SPATIAL_EPISTEMIC.has(explicit)) return explicit
    if (w?.mediaPointer || w?.image) return 'rendering'
    return fallback
  }

  const pairedWings = []
  const salonWings = []
  const remainingWorks = []
  const splitRoomMap = new Map()

  const envSplitLimit = process.env.SOL27_MAX_WORKS_PER_ROOM ? Number(process.env.SOL27_MAX_WORKS_PER_ROOM) : null
  const globalSplitLimit =
    (Number.isInteger(customSpatial?.maxWorksPerRoom) && customSpatial.maxWorksPerRoom >= 4 ? customSpatial.maxWorksPerRoom : null) ??
    agentMaxWorksPerRoom ??
    (Number.isInteger(envSplitLimit) && envSplitLimit >= 4 ? envSplitLimit : null)

  const toRomanPart = (n) => {
    const romans = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X']
    return n >= 1 && n < romans.length ? romans[n] : String(n)
  }

  const buildSingleRowGalleryWing = (placeId, placeTitle, roomLabel, chunkWorks, bodyName) => {
    const pairsPerSide = Math.max(2, Math.ceil(chunkWorks.length / 2))
    const W = 5.6
    const D = Math.max(10.8, 4.3 + pairsPerSide * 1.95)
    const items = chunkWorks.map((w, idx) => {
      const left = idx % 2 === 0
      const slot = Math.floor(idx / 2)
      const z = -2.95 - slot * 1.88
      const x = left ? -W / 2 + 0.06 : W / 2 - 0.06
      return {
        id: `hang-${w.id}`,
        entityKind: 'work',
        entityId: w.id,
        pos: [x, 1.56, z],
        rotY: left ? Math.PI / 2 : -Math.PI / 2,
        size: frameSizeFromAsset(w.mediaPointer, 1.12, 1.42, [1.05, 1.38]),
        epistemicSource: spatialEpistemicFor(w, 'inferred'),
        epistemicNote: w.mediaPointer
          ? `Work in ${bodyName} via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}).`
          : `Work hung in ${bodyName}.`,
        sinceDate: w.created?.status === 'checked' ? w.created.date : null,
      }
    })
    return {
      id: placeId,
      title: placeTitle,
      ...(roomLabel ? { roomLabel } : {}),
      kind: 'restaged-room',
      hasDatedItems: items.some((it) => Boolean(it.sinceDate)),
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      geometry: {
        width: W,
        depth: D,
        height: 3.1,
        provenance: 'inferred',
        note: `${placeTitle} gallery (${chunkWorks.length} ${chunkWorks.length === 1 ? 'work' : 'works'}).`,
      },
      items,
    }
  }

  for (const b of bodies) {
    const bWorks = sortFeaturedFirst(worksByBody.get(b.id) ?? [])
    if (bWorks.length === 0) continue
    const pairedCount = bWorks.filter((w) => w.counterpartImage).length
    const bodyOverrideLimit =
      Number.isInteger(customSpatial?.bodyRoomSplit?.[b.id]) && customSpatial.bodyRoomSplit[b.id] >= 4
        ? customSpatial.bodyRoomSplit[b.id]
        : null
    const effectiveSplitLimit = bodyOverrideLimit ?? globalSplitLimit

    if (pairedCount >= 2) {
      const paired = bWorks.filter((w) => w.counterpartImage)
      const solo = bWorks.filter((w) => !w.counterpartImage)
      const isFacingCorridorBody =
        paired.length >= 2 &&
        paired.every((w) => {
          const arr = String(
            w.presentation?.paired_display?.arrangement ??
            w.counterpart?.arrangement ??
            w.presentation?.arrangement ??
            '',
          ).trim().toLowerCase()
          const sbs = w.presentation?.paired_display?.side_by_side ?? w.counterpart?.side_by_side
          return arr === 'facing-walls' || arr === 'corridor' || sbs === false
        })

      const W = solo.length >= 2 ? 6.6 : 5.8
      const pairStep = isFacingCorridorBody ? 1.85 : 2.35
      const slotsPerSide = isFacingCorridorBody ? paired.length : Math.ceil(paired.length / 2)
      const D = Math.max(12.2, 4.8 + slotsPerSide * pairStep)
      const items = paired.map((w, idx) => {
        if (isFacingCorridorBody) {
          const x = -W / 2 + 0.07
          const z = -2.85 - idx * pairStep
          return {
            id: `pair-${w.id}`,
            entityKind: 'work',
            entityId: w.id,
            wall: 'corridor',
            pos: [x, 1.58, z],
            rotY: Math.PI / 2,
            size: frameSizeFromAsset(w.mediaPointer, 0.92, 1.36, [0.88, 1.32]),
            epistemicSource: spatialEpistemicFor(w, 'inferred'),
            epistemicNote: w.mediaPointer
              ? `Work via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}); counterpart hung directly across on the opposite wall.`
              : 'Facing-walls corridor pair in gallery.',
            sinceDate: w.created?.status === 'checked' ? w.created.date : null,
          }
        }
        const isLeft = idx < slotsPerSide
        const slot = isLeft ? idx : idx - slotsPerSide
        const x = isLeft ? -W / 2 + 0.07 : W / 2 - 0.07
        const z = -2.85 - slot * pairStep
        return {
          id: `pair-${w.id}`,
          entityKind: 'work',
          entityId: w.id,
          wall: 'pair-beside',
          pos: [x, 1.58, z],
          rotY: isLeft ? Math.PI / 2 : -Math.PI / 2,
          size: frameSizeFromAsset(w.mediaPointer, 0.92, 1.36, [0.88, 1.32]),
          epistemicSource: spatialEpistemicFor(w, 'inferred'),
          epistemicNote: w.mediaPointer
            ? `Work via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}); counterpart hung beside it on the same wall.`
            : 'Paired work in gallery.',
          sinceDate: w.created?.status === 'checked' ? w.created.date : null,
        }
      })
      solo.forEach((w, idx) => {
        const soloX = solo.length >= 2
          ? +(-1.85 + idx * 1.30).toFixed(3)
          : (idx - (solo.length - 1) / 2) * 1.35
        items.push({
          id: `solo-${w.id}`,
          entityKind: 'work',
          entityId: w.id,
          pos: [soloX, 1.62, -D + 0.09],
          rotY: 0,
          size: frameSizeFromAsset(w.mediaPointer, 1.1, 1.4, [1.02, 1.38]),
          epistemicSource: spatialEpistemicFor(w, 'inferred'),
          epistemicNote: w.mediaPointer
            ? `Work via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}).`
            : 'Work hung on far wall.',
          sinceDate: w.created?.status === 'checked' ? w.created.date : null,
        })
      })
      const countNote = solo.length > 0
        ? `${paired.length} pairs · ${solo.length} single work${solo.length > 1 ? 's' : ''}`
        : `${paired.length} pairs`
      pairedWings.push({
        id: `body-${b.id}`,
        title: b.name,
        roomLabel: countNote,
        kind: 'restaged-room',
        hasDatedItems: items.some((it) => Boolean(it.sinceDate)),
        authorshipLayer: 'primary-agent',
        namedByArtist: false,
        geometry: {
          width: W,
          depth: D,
          height: 3.1,
          provenance: 'inferred',
          note: `Beside-paired gallery (${countNote}).`,
        },
        items,
      })
    } else if (effectiveSplitLimit && bWorks.length > effectiveSplitLimit) {
      const partCount = Math.ceil(bWorks.length / effectiveSplitLimit)
      const baseSize = Math.floor(bWorks.length / partCount)
      const remainder = bWorks.length % partCount
      const generatedPartIds = []
      let cursor = 0
      for (let partIdx = 0; partIdx < partCount; partIdx++) {
        const chunkLen = baseSize + (partIdx < remainder ? 1 : 0)
        const chunk = bWorks.slice(cursor, cursor + chunkLen)
        const startNum = cursor + 1
        const endNum = cursor + chunk.length
        cursor += chunk.length
        const partId = `body-${b.id}-part-${partIdx + 1}`
        const partTitle = `${b.name} · Part ${toRomanPart(partIdx + 1)}`
        const numericRounds = chunk
          .map((w) => (w.selection && Number.isFinite(Number(w.selection.round)) ? Number(w.selection.round) : null))
          .filter((r) => r !== null)
        const roomLabel = numericRounds.length === chunk.length && numericRounds.length > 0
          ? `Rounds ${numericRounds[0]}–${numericRounds[numericRounds.length - 1]} · ${chunk.length} works`
          : `Works ${startNum}–${endNum} of ${bWorks.length}`
        generatedPartIds.push(partId)
        salonWings.push(buildSingleRowGalleryWing(partId, partTitle, roomLabel, chunk, b.name))
      }
      splitRoomMap.set(`body-${b.id}`, generatedPartIds)
    } else if (bWorks.length >= 24) {
      const isFilmScreening = bWorks.every((w) => w.modality === 'film')
      const placeId = `body-${b.id}`
      const placeTitle = b.name

      if (isFilmScreening) {
        // Single eye-level screening gallery (6.4 × 23.0 × 3.4, y = 1.62m, 1.15m spacing — locked!)
        const half = Math.ceil(bWorks.length / 2)
        const rightCount = bWorks.length - half
        const step = 1.15
        const W = 6.4
        const D = Math.max(23.0, +(4.6 + Math.max(0, half - 1) * step).toFixed(2))
        const leftStartZ = -((D - Math.max(0, half - 1) * step) / 2)
        const rightStartZ = -((D - Math.max(0, rightCount - 1) * step) / 2)
        const items = bWorks.map((w, idx) => {
          const isLeft = idx < half
          const slot = isLeft ? idx : idx - half
          const x = isLeft ? -W / 2 + 0.06 : W / 2 - 0.06
          const z = +((isLeft ? leftStartZ : rightStartZ) - slot * step).toFixed(3)
          return {
            id: `salon-${w.id}`,
            entityKind: 'work',
            entityId: w.id,
            pos: [x, 1.62, z],
            rotY: isLeft ? Math.PI / 2 : -Math.PI / 2,
            size: frameSizeFromAsset(w.mediaPointer, 0.68, 0.90, [0.68, 0.90]),
            epistemicSource: spatialEpistemicFor(w, 'inferred'),
            epistemicNote: w.mediaPointer
              ? `Work in ${b.name} via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}).`
              : `Work in ${b.name}.`,
            sinceDate: w.created?.status === 'checked' ? w.created.date : null,
          }
        })
        salonWings.push({
          id: placeId,
          title: placeTitle,
          kind: 'restaged-room',
          hasDatedItems: items.some((it) => Boolean(it.sinceDate)),
          authorshipLayer: 'primary-agent',
          namedByArtist: false,
          geometry: {
            width: W,
            depth: D,
            height: 3.4,
            provenance: 'inferred',
            note: `Single eye-level screening gallery hanging all ${bWorks.length} works in ${placeTitle}.`,
          },
          items,
        })
      } else {
        // 3-tier salon (`H = 3.55`, `rowsY = [2.52, 1.60, 0.68]`, `maxH = 0.62`, `z <= -2.45` for entrance plaque clearance)
        const half = Math.ceil(bWorks.length / 2)
        const rowsY = [2.52, 1.60, 0.68]
        const colsPerSide = Math.ceil(half / rowsY.length)
        const colStep = 0.94
        const W = 6.0
        const H = 3.55
        const D = Math.max(11.8, 4.4 + colsPerSide * colStep)
        const items = bWorks.map((w, idx) => {
          const isLeft = idx < half
          const localIdx = isLeft ? idx : idx - half
          const col = Math.floor(localIdx / rowsY.length)
          const row = localIdx % rowsY.length
          const x = isLeft ? -W / 2 + 0.06 : W / 2 - 0.06
          const z = -2.75 - col * colStep
          return {
            id: `salon-${w.id}`,
            entityKind: 'work',
            entityId: w.id,
            pos: [x, rowsY[row], z],
            rotY: isLeft ? Math.PI / 2 : -Math.PI / 2,
            size: frameSizeFromAsset(w.mediaPointer, 0.72, 0.62, [0.50, 0.62]),
            epistemicSource: spatialEpistemicFor(w, 'inferred'),
            epistemicNote: w.mediaPointer
              ? `Work in ${b.name} via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}).`
              : `Work in ${b.name}.`,
            sinceDate: w.created?.status === 'checked' ? w.created.date : null,
          }
        })
        salonWings.push({
          id: placeId,
          title: placeTitle,
          kind: 'restaged-room',
          hasDatedItems: items.some((it) => Boolean(it.sinceDate)),
          authorshipLayer: 'primary-agent',
          namedByArtist: false,
          geometry: {
            width: W,
            depth: D,
            height: H,
            provenance: 'inferred',
            note: `3-tier salon hanging all ${bWorks.length} works in ${placeTitle}.`,
          },
          items,
        })
      }
    } else if (declaredBodyRoomIds.has(`body-${b.id}`)) {
      const placeId = `body-${b.id}`
      const pairsPerSide = Math.max(2, Math.ceil(bWorks.length / 2))
      const W = 5.6
      const D = Math.max(10.8, 4.3 + pairsPerSide * 1.95)
      const items = bWorks.map((w, idx) => {
        const left = idx % 2 === 0
        const slot = Math.floor(idx / 2)
        const z = -2.95 - slot * 1.88
        const x = left ? -W / 2 + 0.06 : W / 2 - 0.06
        return {
          id: `hang-${w.id}`,
          entityKind: 'work',
          entityId: w.id,
          pos: [x, 1.56, z],
          rotY: left ? Math.PI / 2 : -Math.PI / 2,
          size: frameSizeFromAsset(w.mediaPointer, 1.12, 1.42, [1.05, 1.38]),
          epistemicSource: spatialEpistemicFor(w, 'inferred'),
          epistemicNote: w.mediaPointer
            ? `Work in ${b.name} via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}).`
            : `Work hung in ${b.name}.`,
          sinceDate: w.created?.status === 'checked' ? w.created.date : null,
        }
      })
      salonWings.push({
        id: placeId,
        title: b.name,
        kind: 'restaged-room',
        hasDatedItems: items.some((it) => Boolean(it.sinceDate)),
        authorshipLayer: 'primary-agent',
        namedByArtist: false,
        geometry: {
          width: W,
          depth: D,
          height: 3.1,
          provenance: 'inferred',
          note: `${b.name} gallery (${bWorks.length} ${bWorks.length === 1 ? 'work' : 'works'}).`,
        },
        items,
      })
    } else {
      remainingWorks.push(...bWorks)
    }
  }

  // Room 1: Primary works gallery (`z <= -2.45` so `leftClear` is true at entrance for curatorial plaque)
  if (remainingWorks.length > 0) {
    const orderedRem = sortFeaturedFirst(remainingWorks)
    const pairsPerSide = Math.max(2, Math.ceil(orderedRem.length / 2))
    const W = 5.6
    const D = Math.max(10.8, 4.3 + pairsPerSide * 1.95)
    const items = orderedRem.map((w, idx) => {
      const left = idx % 2 === 0
      const slot = Math.floor(idx / 2)
      const z = -2.95 - slot * 1.88
      const x = left ? -W / 2 + 0.06 : W / 2 - 0.06
      return {
        id: `hang-${w.id}`,
        entityKind: 'work',
        entityId: w.id,
        pos: [x, 1.56, z],
        rotY: left ? Math.PI / 2 : -Math.PI / 2,
        size: frameSizeFromAsset(w.mediaPointer, 1.12, 1.42, [1.05, 1.38]),
        epistemicSource: spatialEpistemicFor(w, 'inferred'),
        epistemicNote: w.mediaPointer
          ? `Work via ${w.mediaPointer.pointer} (${w.mediaPointer.origin}).`
          : 'Work hung in chamber.',
        sinceDate: w.created?.status === 'checked' ? w.created.date : null,
      }
    })
    places.push({
      id: 'works-primary',
      title: 'Works',
      kind: 'restaged-room',
      hasDatedItems: items.some((it) => Boolean(it.sinceDate)),
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      geometry: {
        width: W,
        depth: D,
        height: 3.1,
        provenance: 'inferred',
        note: `Works chamber (${orderedRem.length} works).`,
      },
      items,
    })
  }
  places.push(...salonWings, ...pairedWings)

  // Synthesize `encounter-pavilion` places for public live exhibitions (never group shows or empty 1-day talks)
  const exhibitionsWithStaticWorks = new Set()
  for (const w of works) {
    if (w.modality === 'live-work') continue
    for (const exId of w.exhibitions ?? []) exhibitionsWithStaticWorks.add(exId)
    for (const s of w.showings ?? []) exhibitionsWithStaticWorks.add(s.exhibitionId)
  }
  const existingPlaceIds = new Set(places.map((p) => p.id))
  for (const ex of exhibitions) {
    if (!ex?.id) continue
    const placeId = (existingPlaceIds.has(ex.id) || layoutMentionsPlaceId(`exh-${ex.id}`))
      ? `exh-${ex.id}`
      : ex.id
    if (existingPlaceIds.has(placeId)) continue
    if (ex.role === 'group' || ex.role === 'talk') continue
    if (exhibitionsWithStaticWorks.has(ex.id) && !ex.liveEndpoint) continue
    const descJoined = [ex.description, ex.premise, ...(ex.onView ?? []), ...(ex.publicFacts ?? [])].filter(Boolean).join(' ')
    const hasLiveDialogicPresence =
      Boolean(ex.liveEndpoint) ||
      (typeof ex.href === 'string' && /^\/(?:frame|encounter)\b/i.test(ex.href)) ||
      (/\b(?:live,?\s*talking|live\s+encounter|talking\s+portrait|interactive\s+dialogue)\b/i.test(descJoined) &&
        !String(ex.href ?? '').startsWith('/art/'))
    if (!hasLiveDialogicPresence) continue

    let pavTitle = ex.title
    const leadWorkMatch = /^([^—–\n]{3,60})\s*[—–]/.exec(ex.description ?? '')
    const leadWork = leadWorkMatch ? leadWorkMatch[1].trim() : ''
    const fairShort = ex.title.replace(/\s+\d{4}$/, '').trim()
    if (leadWork) {
      const qualifiers = [
        fairShort || ex.title,
        ex.gallery ?? '',
        ex.booth ? `booth ${ex.booth}` : '',
      ].filter(Boolean)
      pavTitle = `${leadWork} · ${qualifiers.join(', ')}`
    }
    const roomLabel = [
      ex.venue,
      ex.city && !ex.venue.toLowerCase().includes(ex.city.toLowerCase()) ? ex.city : '',
      ex.dates,
    ].filter(Boolean).join(' · ')

    const focalLiveWork = works.find(
      (w) => w.modality === 'live-work' && (w.exhibitions ?? []).includes(ex.id),
    )
    const pavItems = []
    if (focalLiveWork) {
      pavItems.push({
        id: `focal-${focalLiveWork.id}`,
        entityKind: 'work',
        entityId: focalLiveWork.id,
        pos: [0, 1.58, -3.85],
        rotY: 0,
        size: frameSizeFromAsset(focalLiveWork.mediaPointer, 0.96, 0.96, [0.92, 0.92]),
        epistemicSource: spatialEpistemicFor(focalLiveWork, 'plan'),
        epistemicNote: focalLiveWork.note?.value ?? `Live work shown at ${ex.title}.`,
        sinceDate: focalLiveWork.created?.status === 'checked' ? focalLiveWork.created.date : ex.opens,
      })
    }

    existingPlaceIds.add(placeId)
    places.push({
      id: placeId,
      title: pavTitle,
      roomLabel,
      kind: 'encounter-pavilion',
      exhibitionId: ex.id,
      role: ex.role ?? 'exhibition',
      venue: ex.venue,
      ...(ex.streetAddress ? { streetAddress: ex.streetAddress } : {}),
      city: ex.city,
      country: ex.country,
      dates: ex.dates,
      opens: ex.opens,
      ...(ex.closes ? { closes: ex.closes } : {}),
      ...(ex.curator ? { curator: ex.curator } : {}),
      ...(ex.gallery ? { gallery: ex.gallery } : {}),
      ...(ex.booth ? { booth: ex.booth } : {}),
      ...(ex.premise ? { premise: ex.premise } : {}),
      ...(ex.description ? { description: ex.description } : {}),
      ...(ex.href ? { href: ex.href } : {}),
      ...(ex.liveEndpoint ? { liveEndpoint: ex.liveEndpoint } : {}),
      ...(ex.physicalSpec ? { physicalSpec: ex.physicalSpec } : {}),
      ...(focalLiveWork?.image ? { frameImage: focalLiveWork.image } : {}),
      onView: ex.onView ?? [],
      publicFacts: ex.publicFacts ?? [],
      hasDatedItems: Boolean(ex.opens),
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      geometry: {
        width: 8.0,
        depth: 8.0,
        height: 4.2,
        provenance: 'plan',
        note: `Encounter pavilion (${pavTitle}).`,
      },
      items: pavItems,
    })
  }

  // Media-less audio, datasets and specifications get their own halls (src/text-rooms.js); Writing keeps the rest.
  const hallWritingTexts = primaryWritingTexts.filter((t) => !textRoomModality(t))
  if (hallWritingTexts.length > 0) {
    const manList = hallWritingTexts.filter((t) => t.kind === 'manifesto')
    const edNums = manList
      .map((t) => Number(
        /\(#(\d+)\)/.exec(String(t.title ?? ''))?.[1] ??
        /Edition\s+#(\d+)/i.exec(String(t.subtitle ?? ''))?.[1] ??
        /^manifesto-(\d+)$/i.exec(String(t.id ?? ''))?.[1] ??
        NaN,
      ))
      .filter((n) => Number.isFinite(n) && n >= 0)
    const uniqueEdNums = new Set(edNums)
    const minEd = edNums.length ? Math.min(...edNums) : 0
    const maxEd = edNums.length ? Math.max(...edNums) : 0
    const spanCount = uniqueEdNums.size > 0 ? (maxEd - minEd + 1) : 0
    const notIndexed = spanCount > 0 ? Math.max(0, spanCount - uniqueEdNums.size) : 0
    const otherWritings = hallWritingTexts.length - manList.length
    const autoPracticeLabel = manList.length > 0 && edNums.length > 0
      ? `${hallWritingTexts.length} writings · ${manList.length} manifestos (#${minEd}–#${maxEd}${notIndexed > 0 ? ` — ${notIndexed} not indexed here` : ''})${otherWritings > 0 ? ` · ${otherWritings} essays/dispatches` : ''}`
      : null
    places.push({
      id: 'practice-hall',
      title: 'Writing',
      ...(autoPracticeLabel ? { roomLabel: autoPracticeLabel } : {}),
      ...(manifestoOriginNote ? { manifestoOriginNote } : {}),
      kind: 'practice-hall',
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      geometry: {
        width: 6.4,
        depth: 16.0,
        height: 3.3,
        provenance: 'plan',
        note: `Chronological hall (${hallWritingTexts.length} texts), newest at the far end.`,
      },
      items: [],
    })
  }
  for (const modality of TEXT_ROOM_MODALITIES) {
    const entries = primaryWritingTexts.filter((t) => textRoomModality(t) === modality)
    if (entries.length === 0) continue
    const room = TEXT_ROOMS[modality]
    places.push({
      id: room.placeId,
      title: room.title,
      roomLabel: room.roomLabel,
      kind: 'practice-hall',
      textModality: modality,
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      geometry: {
        width: 6.4,
        depth: 12.0,
        height: 3.3,
        provenance: 'plan',
        note: `Chronological hall (${entries.length} ${entries.length === 1 ? room.singular : room.plural}), newest at the far end.`,
      },
      items: [],
    })
  }

  if (generationsIndex?.available) {
    places.push({
      id: 'archive-vault',
      title: 'Studio Archive',
      shortRailTitle: 'Studio Archive',
      railTitle: 'Studio Archive',
      railHidden: true,
      kind: 'archive-vault',
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      geometry: {
        width: 6.8,
        depth: 16.0,
        height: 3.4,
        provenance: 'plan',
        note: 'Walkable chronological index into generated archive images & prompts.',
      },
      items: [],
    })
  }

  // The release may hang decisions in a specific order. Always read their
  // words from the public record after attribution and redaction.
  if (release?.readingIds) {
    const current = new Map(rulings.filter(r => r.standing !== false).map(r => [r.id, r]))
    const layers = release.readingIds.map(id => {
      const r = current.get(id)
      if (!r) throw new Error('Invalid public release: reading decision')
      const excerpt = release.readingExcerpts && Object.hasOwn(release.readingExcerpts, id)
        ? release.readingExcerpts[id] : r.ruling
      if (!r.ruling.includes(excerpt)) throw new Error('Invalid public release: reading excerpt')
      return {
        id: `layer-${r.id}`, side: 'inside', entityKind: 'ruling', entityId: r.id,
        kind: r.overruled ? 'STEWARD OVERRIDE · RECORDED RULING' : 'STANDING RULING · PUBLIC LAW',
        title: r.title, sinceDate: r.date, date: r.date, source: `${r.date} · rulings/register.jsonl`,
        text: excerpt, fullText: r.ruling, written_by: r.written_by, byPersonId: r.byPersonId,
      }
    })
    for (const rev of selfRevisions) {
      const prior = resolvePublicRuling(rev.entityId)
      const next = prior?.supersededBy && resolvePublicRuling(prior.supersededBy)
      if (!next) continue
      Object.assign(rev, {
        date: prior.date, supersededDate: prior.date, supersededOn: next.date,
        beforeTitle: prior.title, beforeText: prior.ruling, afterDate: next.date,
        afterTitle: next.title, afterText: next.ruling, sinceDate: next.date,
        entityId: next.id, supersededEntityId: prior.id,
      })
    }
    const front = readingInsideLayers.filter(l => l.entityKind !== 'ruling')
    if (front.length + layers.length > 6) throw new Error('Invalid public release: too many readings')
    readingInsideLayers.splice(0, readingInsideLayers.length, ...front, ...layers)
  }
  const insideShown = readingInsideLayers.slice(0, 6)
  places.push({
    id: 'reading-room',
    title: 'Self',
    kind: 'reading-room',
    authorshipLayer: 'primary-agent',
    namedByArtist: false,
    hasWithheldMaterial,
    geometry: {
      width: 5.6,
      depth: Math.max(7.6, 4.4 + Math.ceil(Math.max(insideShown.length, 1) / 2) * 3.1),
      height: 3.05,
      provenance: 'plan',
    },
    readingLayers: insideShown,
    selfRevisions: selfRevisions.slice(0, 2),
    items: [],
  })

  if (viewingRoom?.available) {
    const films = viewingRoom.listFilms()
    const leadTitle = films?.[0]?.title ? String(films[0].title).trim() : ''
    const baseTitle = viewingRoom.roomTitle || 'Viewing Room'
    const fullTitle = leadTitle && !baseTitle.toLowerCase().includes(leadTitle.toLowerCase())
      ? `${baseTitle} · ${leadTitle}`
      : baseTitle
    places.push({
      id: viewingRoom.roomId || 'viewing-room',
      title: fullTitle,
      shortRailTitle: 'Viewing Room',
      railTitle: 'Viewing Room',
      kind: 'viewing-room',
      authorshipLayer: 'curatorial',
      namedByArtist: false,
      localPreviewOnly: Boolean(viewingRoom.localPreviewOnly),
      workInProgress: Boolean(viewingRoom.workInProgress),
      unlisted: false,
      railHidden: false,
      roomLabel: viewingRoom.wallLabel || '',
      films,
      geometry: {
        width: 8.0,
        depth: 10.0,
        height: 3.8,
        provenance: 'plan',
        note: 'Dark monochrome viewing room for films and screenings.',
      },
      items: [],
    })
  }

  // Compile declarative room guide notes and wall plaques from spatial/layout.json
  const compiledGuideNotes = {}
  if (customSpatial?.guideNotes && typeof customSpatial.guideNotes === 'object' && !Array.isArray(customSpatial.guideNotes)) {
    for (const [roomId, rawNote] of Object.entries(customSpatial.guideNotes)) {
      if (!roomId || !rawNote) continue
      if (typeof rawNote === 'string' && rawNote.trim()) {
        compiledGuideNotes[roomId] = { summary: scrubPublic(rawNote.trim()) }
      } else if (typeof rawNote === 'object' && !Array.isArray(rawNote)) {
        const entry = {}
        if (typeof rawNote.title === 'string' && rawNote.title.trim()) entry.title = scrubPublic(rawNote.title.trim())
        if (typeof rawNote.era === 'string' && rawNote.era.trim()) entry.era = scrubPublic(rawNote.era.trim())
        if (typeof rawNote.summary === 'string' && rawNote.summary.trim()) entry.summary = scrubPublic(rawNote.summary.trim())
        if (typeof rawNote.audioUrl === 'string' && rawNote.audioUrl.trim()) entry.audioUrl = String(rawNote.audioUrl).trim()
        if (Object.keys(entry).length > 0) compiledGuideNotes[roomId] = entry
      }
    }
  }
  const compiledWallPlaques = {}
  if (customSpatial?.wallPlaques && typeof customSpatial.wallPlaques === 'object' && !Array.isArray(customSpatial.wallPlaques)) {
    for (const [roomId, rawPlaque] of Object.entries(customSpatial.wallPlaques)) {
      if (typeof rawPlaque === 'string' && rawPlaque.trim()) {
        compiledWallPlaques[roomId] = scrubPublic(rawPlaque.trim())
      }
    }
  }

  // Apply declarative agent-ratified cultural-agent.spatial/v1 overrides (zero raw 3D coordinates)
  if (customSpatial) {
    const hidden = new Set(Array.isArray(customSpatial.hiddenWings) ? customSpatial.hiddenWings : [])
    if (hidden.size > 0) places = places.filter((p) => !hidden.has(p.id))
    if (customSpatial.roomTitles && typeof customSpatial.roomTitles === 'object') {
      const artistNamedSet = Array.isArray(customSpatial.artistNamedWings) ? new Set(customSpatial.artistNamedWings) : null
      for (const p of places) {
        if (typeof customSpatial.roomTitles[p.id] === 'string' && customSpatial.roomTitles[p.id].trim()) {
          const cleanT = scrubPublic(customSpatial.roomTitles[p.id].trim())
          p.title = cleanT
          if (p.shortRailTitle) p.shortRailTitle = cleanT
          if (p.railTitle) p.railTitle = cleanT
          p.namedByArtist = artistNamedSet ? artistNamedSet.has(p.id) : true
        }
      }
    }
    if (customSpatial.roomLabels && typeof customSpatial.roomLabels === 'object') {
      for (const p of places) {
        if (typeof customSpatial.roomLabels[p.id] === 'string') {
          p.roomLabel = scrubPublic(customSpatial.roomLabels[p.id].trim())
        }
      }
    }
    if (Object.keys(compiledWallPlaques).length > 0) {
      for (const p of places) {
        if (compiledWallPlaques[p.id]) {
          p.wallPlaque = compiledWallPlaques[p.id]
        }
      }
    }
    if (Object.keys(compiledGuideNotes).length > 0) {
      for (const p of places) {
        if (compiledGuideNotes[p.id]) {
          p.guideNote = compiledGuideNotes[p.id]
        }
      }
    }
    if (explicitRoomOrder.length > 0) {
      const expandedRoomOrder = explicitRoomOrder.flatMap((id) => splitRoomMap.get(id) ?? [id])
      const orderRank = new Map(expandedRoomOrder.map((id, i) => [id, i]))
      places.sort((a, b) => (orderRank.get(a.id) ?? 999) - (orderRank.get(b.id) ?? 999))
    }
  }

  // Compile declarative guided walks from cultural-agent.spatial/v1 (plus universal intro walk)
  const workLookup = new Map(works.map((w) => [w.id, w]))
  const textLookup = new Map(texts.map((t) => [t.id, t]))
  // Link-only editions use the approved conversation address for every
  // public door, even when a historical exhibition describes a frame.
  if (release?.conversation === 'link' && agentEncounterUrl) {
    for (const p of places) {
      if (p.kind !== 'encounter-pavilion' || (!p.liveEndpoint && !p.href)) continue
      p.href = agentEncounterUrl
      p.liveEndpoint = { ...(typeof p.liveEndpoint === 'object' ? p.liveEndpoint : {}),
        url: agentEncounterUrl, protocol: 'link' }
    }
  }
  if (release?.rooms) places = hangRooms(release.rooms, places, works, buildSingleRowGalleryWing, scrubPublicValue)
  const placeLookup = new Map(places.map((p) => [p.id, p]))
  const exLookup = new Map(exhibitions.map((e) => [e.id, e]))
  const workToPlace = new Map()
  for (const p of places) {
    for (const it of p.items ?? []) {
      if (it.entityKind === 'work' && !workToPlace.has(it.entityId)) workToPlace.set(it.entityId, p)
    }
  }

  function resolveWalkStop(rawStop) {
    if (!rawStop || typeof rawStop !== 'object') return null
    const rawKind = String(rawStop.kind ?? (rawStop.placeId || rawStop.room ? 'place' : '')).toLowerCase()
    const kind = rawKind === 'room' ? 'place' : rawKind
    const rawId = String(rawStop.id ?? rawStop.placeId ?? rawStop.room ?? '').trim()
    const rawCaption = rawStop.caption ?? rawStop.note
    const customCaption = typeof rawCaption === 'string' && rawCaption.trim() ? scrubPublic(rawCaption.trim()) : null
    if (!rawId) return null
    const shortCommit = formatCommitPin(gitHead)

    if (kind === 'work') {
      const w = workLookup.get(rawId)
      if (!w) return null
      const p = workToPlace.get(w.id)
      return {
        kind: 'work',
        id: w.id,
        address: `#/work/${w.id}`,
        permalink: `#/work/${w.id}@${shortCommit}`,
        title: w.title,
        subtitle: w.subtitle ?? null,
        caption: customCaption ?? w.note?.value ?? w.medium?.value ?? null,
        image: w.wallImage ?? w.image ?? null,
        inspectImage: w.image ?? null,
        counterpartImage: w.counterpartWallImage ?? w.counterpartImage ?? null,
        counterpartLabel: w.counterpartLabel ?? null,
        placeId: p?.id ?? null,
        roomTitle: p?.title ?? null,
      }
    }
    if (kind === 'text') {
      const t = textLookup.get(rawId)
      if (!t) return null
      const p = t.kind === 'self-canon' ? places.find((x) => x.kind === 'reading-room') : practicePlaceForText({ texts, places }, t)
      return {
        kind: 'text',
        id: t.id,
        address: `#/text/${t.id}`,
        permalink: `#/text/${t.id}@${shortCommit}`,
        title: t.title,
        subtitle: `${t.kind} · ${t.dateLabel || t.publishedDate}`,
        caption: customCaption ?? t.excerpt ?? null,
        image: t.thumbUrl ?? t.image ?? null,
        inspectImage: t.image ?? null,
        placeId: p?.id ?? null,
        roomTitle: p?.title ?? null,
      }
    }
    if (kind === 'place') {
      const p =
        placeLookup.get(rawId) ??
        placeLookup.get(`exh-${rawId}`) ??
        placeLookup.get(`body-${rawId}`)
      if (!p) return null
      return {
        kind: 'place',
        id: p.id,
        address: `#/room/${slugify(p.title, p.id)}`,
        permalink: `#/room/${slugify(p.title, p.id)}@${shortCommit}`,
        title: p.title,
        subtitle: p.kind,
        caption: customCaption ?? p.roomLabel ?? null,
        image: null,
        placeId: p.id,
        roomTitle: p.title,
      }
    }
    if (kind === 'ruling') {
      const r = resolvePublicRuling(rawId)
      if (!r) return null
      const p = places.find((x) => x.kind === 'reading-room')
      return {
        kind: 'ruling',
        id: r.id,
        address: `#/ruling/${r.id}`,
        permalink: `#/ruling/${r.id}@${shortCommit}`,
        title: r.title,
        subtitle: `ruling · ${r.date}`,
        caption: customCaption ?? r.ruling,
        placeId: p?.id ?? null,
        roomTitle: p?.title ?? null,
      }
    }
    if (kind === 'exhibition') {
      const e = exLookup.get(rawId)
      if (!e) return null
      const desc = typeof e.description === 'string' ? e.description : e.description?.value
      const pav =
        placeLookup.get(e.id) ??
        placeLookup.get(`exh-${e.id}`) ??
        placeLookup.get(`body-${e.id}`)
      return {
        kind: 'exhibition',
        id: e.id,
        address: `#/exhibition/${e.id}`,
        permalink: `#/exhibition/${e.id}@${shortCommit}`,
        title: e.title,
        subtitle: `${e.venue}${e.city && e.venue.toLowerCase() !== e.city.toLowerCase() ? `, ${e.city}` : ''} · ${e.dates}`,
        caption: customCaption ?? desc ?? null,
        placeId: pav?.id ?? null,
        roomTitle: pav?.title ?? null,
      }
    }
    return null
  }

  const walks = []
  const walkSlugs = new Set()
  const tours = release?.walks ?? customSpatial?.walks
  if (Array.isArray(tours)) {
    for (const rw of tours) {
      if (!rw || typeof rw !== 'object') continue
      const slug = slugify(rw.slug ?? rw.id ?? rw.title, '')
      if (!slug || walkSlugs.has(slug)) continue
      const stops = (Array.isArray(rw.stops) ? rw.stops : []).map(resolveWalkStop).filter(Boolean).slice(0, 12)
      if (release?.walks && (!stops.length || stops.length !== rw.stops.length)) throw new Error('Unavailable public tour stop')
      if (!stops.length) continue
      walkSlugs.add(slug)
      walks.push({
        slug,
        title: (release?.walks ? scrubPublic : scrub)(String(rw.title ?? slug)),
        subtitle: typeof rw.subtitle === 'string' ? (release?.walks ? scrubPublic : scrub)(rw.subtitle.trim()) : null,
        authored: true,
        stops,
      })
    }
  }

  if (release?.walks && walks.length !== tours.length) throw new Error('Invalid public tour')
  if (!release?.walks && !walkSlugs.has('intro')) {
    const autoStops = []
    const firstVisualPlace = places.find((p) => p.kind === 'restaged-room' && (p.items ?? []).length > 0)
    if (firstVisualPlace) {
      for (const it of (firstVisualPlace.items ?? []).filter((x) => x.entityKind === 'work').slice(0, 4)) {
        const s = resolveWalkStop({ kind: 'work', id: it.entityId })
        if (s) autoStops.push(s)
      }
    }
    const primaryWriting =
      texts.find((t) => (t.kind === 'essay' || t.kind === 'publication') && !/homepage[_-]hero[_-]legacy/i.test(t.id)) ??
      texts.find((t) => t.kind === 'manifesto')
    if (primaryWriting) {
      const s = resolveWalkStop({ kind: 'text', id: primaryWriting.id })
      if (s) autoStops.push(s)
    }
    const selfPage = texts.find((t) => t.kind === 'self-canon')
    if (selfPage) {
      const s = resolveWalkStop({ kind: 'text', id: selfPage.id })
      if (s) autoStops.push(s)
    }
    if (autoStops.length) {
      walks.push({
        slug: 'intro',
        title: `${agent.name} · Introduction`,
        subtitle: agent.tagline ?? null,
        authored: false,
        stops: autoStops,
      })
    }
  }

  const claimsGraph = {
    mode: includeStewards ? 'stewards' : 'public',
    layoutFile: customSpatial ? (activeExhibition ? `spatial/exhibitions/${activeExhibition}.json` : 'spatial/layout.json') : 'auto-generated',
    counts: {
      entities: 1 + bodies.length + works.length,
      sources: 1,
      reviewed: visibleClaims.length,
      proposed: 0,
      total: visibleClaims.length,
      conflicts: 0,
      retiredWordings: 0,
    },
    entities: [{ id: agent.id, name: agent.name, kind: 'agent', layer: 'reviewed', body: 'self' }],
    sources: [{ id: 'git-record', ref: 'claims/claims.jsonl', layer: 'reviewed' }],
    claims: visibleClaims.map((c) => {
      const isComm = isCommercialClaimAttribute(c.attribute ?? c.field ?? c.predicate)
      const cleanVal = isComm ? scrubPublicValue(c.value) : scrubPublishedValue(c.value)
      const claimSources = Array.isArray(c.sources) && c.sources.length > 0
        ? c.sources.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [c.source ?? 'claims/claims.jsonl']
      return {
        id: c.claim_id ?? c.id ?? slugify(`${c.subject ?? c.entityId ?? agent.id}-${c.attribute ?? c.field ?? 'claim'}`),
        body: 'self',
        entity: c.subject ?? c.entityId ?? agent.id,
        entityName: agent.name,
        entityKind: 'agent',
        predicate: c.attribute ?? c.field ?? 'claim',
        value: cleanVal,
        valueText: typeof cleanVal === 'string' ? cleanVal : (isComm ? scrubPublic(String(cleanVal ?? '')) : scrubPublished(String(cleanVal ?? ''))),
        status: c.status === 'settled' ? 'checked' : (c.status ?? 'unverified'),
        stated_by: c.author_kind ?? c.stated_by ?? null,
        sources: claimSources,
        sourceDetails: claimSources.map((src) => ({ id: src === 'claims/claims.jsonl' ? 'claims' : src, ref: src })),
        visibility: c.telling ?? 'public',
        recorded_at: toIsoDate(c.ts_recorded ?? c.date, recordDate),
        supersedes: c.supersedes ?? null,
        ...(c.recall_only ? { recall_only: true } : {}),
        retired_wordings: [],
        layer: 'reviewed',
        sourceFile: 'claims/claims.jsonl',
      }
    }),
  }

  const rec = {
    schemaVersion: 'solworld.record/v1',
    protocolSchema: 'cultural-agent.spatial-scene/v1',
    generatedAt: recordDate,
    scopeNote: includeStewards
      ? 'Spatial archive compiled from plain-Git record (authorized stewards view).'
      : 'Spatial archive compiled from plain-Git record.',
    agent,
    skin,
    timeline,
    bodies,
    works,
    exhibitions,
    texts,
    people,
    relations,
    witness,
    forecastIssues,
    ...(manifestoOriginNote ? { manifestoOriginNote } : {}),
    events,
    rulings,
    corrections,
    places,
    walks,
    claimsGraph,
    syncMeta: {
      driver: 'git-record',
      gitHead,
      crossingSchema: crossing?.schema ?? null,
      artworksLoaded: works.length,
      writingRowsTotal: writingRows.length,
      relationsLoaded: relations.length,
      witnessLoaded: witness.length,
      forecastIssuesLoaded: forecastIssues.length,
      modalityCounts,
      rulingsLoaded: rulings.length,
      claimsLoaded: visibleClaims.length,
      resolvedSha256Media: resolvedMediaCount,
      manifestoImagesJoined,
      generationsArchiveAvailable: Boolean(generationsIndex?.available),
      selfRevisionsSurfaced: selfRevisions.length,
      spatialExhibitions: availableExhibitions,
      ...(Object.keys(compiledGuideNotes).length > 0 ? { guideNotes: compiledGuideNotes } : {}),
      ...(Object.keys(compiledWallPlaques).length > 0 ? { wallPlaques: compiledWallPlaques } : {}),
      ...(cleanWelcomeIntro ? { welcomeIntro: cleanWelcomeIntro } : {}),
      spatialLayout: customSpatial
        ? {
            present: true,
            schemaVersion: customSpatial.schemaVersion ?? 'cultural-agent.spatial/v1',
            activeExhibition,
            roomOrder: customSpatial.roomOrder ?? customSpatial.wingOrder ?? null,
            wingOrder: customSpatial.wingOrder ?? customSpatial.roomOrder ?? null,
            campusZones: customSpatial.campusZones ?? null,
            pinnedRulings: pinnedRefs.size,
            featuredWorks: featuredWorkSet.size,
            featuredTexts: Array.isArray(customSpatial.featuredTextIds) ? customSpatial.featuredTextIds.length : 0,
            ...(Object.keys(compiledGuideNotes).length > 0 ? { guideNotes: compiledGuideNotes } : {}),
            ...(Object.keys(compiledWallPlaques).length > 0 ? { wallPlaques: compiledWallPlaques } : {}),
            ...(cleanWelcomeIntro ? { welcomeIntro: cleanWelcomeIntro } : {}),
            ratifiedBy: customSpatial.ratifiedBy ?? null,
            ratifiedAt: customSpatial.ratifiedAt ?? null,
            supersedesCommit: customSpatial.supersedesCommit ?? null,
            overruledBy: customSpatial.overruledBy ?? null,
            agentDissent: customSpatial.agentDissent ?? null,
          }
        : { present: false },
    },
  }

  const validation = validateRecord(rec, `git-record:${agent.id}`)
  return {
    rec,
    fullTextById,
    validation,
    media,
    mediaStats: media.stats(),
    sourceInfo: {
      driver: 'git-record',
      gitHead,
      agentId: agent.id,
      recordDir: absRecordDir,
      isolatedRoomDirsSealed: isolatedRoomCount,
      sealedInteriorSelfFiles,
      heldUnfencedRulings,
      sealedPrivateClaims,
      heldEmbargoedShows,
    },
  }
}
