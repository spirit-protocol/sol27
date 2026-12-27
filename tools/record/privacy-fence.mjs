// Shared Privacy, Embargo, Hybrid Consent & Local-Path Fence for sol27 Layer 3 Spatial Pack.
// Imported by universal compiler, query engine (`getDiff`), static bundle exporter,
// and cloud snapshot exporter. Contains ZERO hardcoded PII, street addresses, or venue names.
import { join } from 'node:path'
import { keptFor } from '../../record/telling.mjs'
import { readJsonSafe, slugify } from './normalizers.mjs'

export const CURRENCY_RE = /(?:[$€£¥]\s?\d+(?:[.,]\d+)*|\b(?:USD|EUR|GBP|CHF|JPY)\s?\d+(?:[.,]\d+)*|\b\d+(?:[.,]\d+)*\s?(?:[$€£¥]|(?:USD|EUR|GBP|CHF|JPY)\b))/gi

const STREET_PREFIX_KW = '(?:[Rr]ue|[Aa]venue|[Aa]ve\\.?|[Bb]oulevard|[Bb]lvd\\.?|[Ii]mpasse|[Aa]ll[eé]e|[Qq]uai|[Pp]assage|[Pp]lace|[Cc]ours|[Cc]hemin|[Rr]oute|[Vv]ia|[Vv]iale|[Cc]orso|[Pp]iazza|[Cc]alle|[Cc]arrera|[Ss]trasse|[Ss]traße)'
const STREET_SUFFIX_KW = '(?:[Ss]t|[Ss]treet|[Aa]ve|[Aa]venue|[Rr]d|[Rr]oad|[Bb]lvd|[Bb]oulevard|[Ll]n|[Ll]ane|[Dd]r|[Dd]rive|[Cc]t|[Cc]ourt|[Pp]l|[Pp]lace|[Ww]ay|[Tt]errace|[Tt]er|[Pp]kwy|[Pp]arkway|[Ss]trasse|[Ss]traße|[Ss]tr|[Gg]asse|[Aa]llee|[Pp]latz)'
const STREET_PARTICLES = "(?:de\\s+la|de\\s+l['’]|des|du|de|d['’]|del|della|delle|dei|degli|di|da|la|le|les|el|los|las|van|von|der|den)"

export const GENERIC_STREET_ADDR_RE = new RegExp(
  [
    // Prefix style with leading house number: "14, Rue des Martyrs", "28 Avenue Montaigne", "5 Via del Corso"
    `\\b\\d{1,5}[A-Za-z]?(?:\\s*,\\s*|\\s+)${STREET_PREFIX_KW}\\s+(?:${STREET_PARTICLES}\\s+)?[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9.'’-]*(?:(?:\\s+${STREET_PARTICLES})?\\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9.'’-]*){0,4}\\b`,
    // Prefix style with trailing house number: "Rue des Martyrs 14", "Via del Corso, 5A"
    `\\b${STREET_PREFIX_KW}\\s+(?:${STREET_PARTICLES}\\s+)?[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9.'’-]*(?:(?:\\s+${STREET_PARTICLES})?\\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9.'’-]*){0,3}(?:\\s*,\\s*|\\s+)\\d{1,5}[A-Za-z]?\\b`,
    // Suffix style with alphanumeric house number: "221B Baker Street", "142 Mercer Street", "422 Broome Street"
    `\\b\\d{1,5}[A-Za-z]?(?:-\\d{1,4})?\\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9.'’-]*(?:\\s+(?:[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9.'’-]*|\\d{1,3}(?:st|nd|rd|th))){0,3}\\s+${STREET_SUFFIX_KW}\\b\\.?`,
    // German/compound street names with house number before or after: "12 Bahnhofstrasse", "Bahnhofstraße 12B"
    `\\b\\d{1,5}[A-Za-z]?(?:\\s*,\\s*|\\s+)[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9'-]+(?:strasse|straße|gasse|allee|platz)\\b`,
    `\\b[A-ZÀ-Ý][A-Za-zÀ-ÿ0-9'-]+(?:strasse|straße|gasse|allee|platz)(?:\\s*,\\s*|\\s+)\\d{1,5}[A-Za-z]?\\b`,
  ].join('|'),
  'g',
)

export const LOCAL_FS_PATH_RE = /(?:\/(?:Users|home|Volumes)\/[A-Za-z0-9._-]+(?:\/[^\s"'`),;>\]]*[^\s"'`),;>\].,!?:])?|\b[A-Za-z]:[\\/]+(?:Users|home)[\\/]+[^\s"'`),;>\]]*[^\s"'`),;>\].,!?:])/g
export const PRIVATE_SCOPE_RE = /^(?:stays_with:|confided:|private_self$)/i
const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[+*?][^)]*\)[+*?]|\([^)]*\|[^)]*\)[+*]{2,}/

const DIACRITIC_FOLD_CLASS = {
  a: '[aàáâãäåāăą]',
  c: '[cçćĉċč]',
  d: '[dďđ]',
  e: '[eéèêëēĕėęě]',
  g: '[gĝğġģ]',
  i: '[iìíîïĩīĭįı]',
  l: '[lĺļľŀł]',
  n: '[nñńņň]',
  o: '[oòóôõöøōŏő]',
  r: '[rŕŗř]',
  s: '[sśŝşšß]',
  t: '[tţťŧ]',
  u: '[uùúûüũūŭůűų]',
  y: '[yýÿŷ]',
  z: '[zźżž]',
}

const GENERIC_VENUE_STOPWORDS = new Set([
  'gallery', 'museum', 'space', 'hall', 'studio', 'center', 'centre',
  'house', 'room', 'pavilion', 'kunsthalle', 'foundation', 'institute',
  'london', 'paris', 'berlin', 'munich', 'tokyo', 'zurich', 'basel', 'venice', 'new', 'york',
])

function isTruthyFlag(val) {
  return val === true || (typeof val === 'string' && val.trim().toLowerCase() === 'true')
}

function isFalsyFlag(val) {
  return val === false || (typeof val === 'string' && val.trim().toLowerCase() === 'false')
}

export function normalizeForMarkerScan(text) {
  return String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '')
}

function foldForEmbargo(text) {
  return normalizeForMarkerScan(text)
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildAccentInsensitivePhraseRegex(phrase) {
  const folded = foldForEmbargo(phrase)
  if (folded.length < 4) return null
  let body = ''
  for (const ch of folded) {
    if (ch === ' ') {
      body += '(?:\\p{Cf}|\\s)+'
      continue
    }
    const lower = ch.toLowerCase()
    if (DIACRITIC_FOLD_CLASS[lower]) {
      body += `${DIACRITIC_FOLD_CLASS[lower]}(?:\\p{Mn})*`
    } else {
      body += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu')
}

export function compileSafeMarkerPattern(src) {
  if (typeof src !== 'string') return null
  const clean = normalizeForMarkerScan(src).trim()
  if (clean.length < 3 || clean.length > 200) return null
  // ReDoS guard: reject nested quantifiers or excessively complex regexes -> fall back to literal escape
  if (!REDOS_NESTED_QUANTIFIER_RE.test(clean)) {
    try {
      return new RegExp(clean, 'gi')
    } catch {
      // fall through to escaped literal
    }
  }
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(escaped, 'gi')
}

export function loadPrivacyPatterns(recordDir) {
  const patterns = []
  if (!recordDir) return patterns
  const markers = readJsonSafe(join(recordDir, 'privacy', 'markers.json'))
  const rawList = Array.isArray(markers)
    ? markers
    : (markers?.patterns ?? markers?.markers ?? markers?.publicBlocklist ?? [])
  for (const item of rawList) {
    const src = typeof item === 'string' ? item : (item?.pattern ?? item?.regex ?? item?.text ?? '')
    const re = compileSafeMarkerPattern(src)
    if (re) patterns.push(re)
  }
  const rules = readJsonSafe(join(recordDir, 'privacy', 'rules.json'))
  for (const m of rules?.ownerMarkers ?? []) {
    const re = compileSafeMarkerPattern(m)
    if (re) patterns.push(re)
  }
  return patterns
}

// Privacy marker & local filesystem path scrubbing is ALWAYS active (never disabled by stewards mode).
export function scrubText(text, patterns = []) {
  if (typeof text !== 'string') return text
  let out = normalizeForMarkerScan(text)
  for (const re of patterns) {
    re.lastIndex = 0
    out = out.replace(re, '[redacted]')
  }
  LOCAL_FS_PATH_RE.lastIndex = 0
  out = out.replace(LOCAL_FS_PATH_RE, '[redacted]')
  return out
}

export function scrubStreetAddress(text) {
  if (typeof text !== 'string') return text
  const cleaned = text.replace(/\p{Cf}/gu, '')
  GENERIC_STREET_ADDR_RE.lastIndex = 0
  return cleaned.replace(GENERIC_STREET_ADDR_RE, '[address withheld]')
}

export function stripPrices(str) {
  if (typeof str !== 'string') return str
  const cleaned = str.replace(/\p{Cf}/gu, '')
  CURRENCY_RE.lastIndex = 0
  return cleaned.replace(CURRENCY_RE, '[price omitted]').trim()
}

export function redactEmbargoPatterns(text, embargoPatterns = []) {
  if (typeof text !== 'string' || !text || !Array.isArray(embargoPatterns) || embargoPatterns.length === 0) {
    return text
  }
  let out = text
  for (const re of embargoPatterns) {
    if (!(re instanceof RegExp)) continue
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
    const gre = new RegExp(re.source, flags)
    out = out.replace(gre, '[redacted]')
  }
  return out
}

// Published prose & rulings fence: scrubs privacy markers, zero-width chars, local filesystem
// paths, street addresses, and embargoed venues — while preserving currency figures verbatim
// (e.g. "$15 an hour", "$100" inside published manifestos, essays, writings, and rulings).
export function scrubPublishedText(text, patterns = [], embargoPatterns = []) {
  if (typeof text !== 'string') return text
  return redactEmbargoPatterns(scrubStreetAddress(scrubText(text, patterns)), embargoPatterns)
}

// Price-sensitive metadata fence: strictly for artwork price/valuation/sale/colophon,
// exhibition, relation, and claim fields where currency figures must be redacted.
export function scrubPriceMetadata(text, patterns = [], embargoPatterns = []) {
  if (typeof text !== 'string') return text
  return redactEmbargoPatterns(stripPrices(scrubStreetAddress(scrubText(text, patterns))), embargoPatterns)
}

export function scrubRetiredPublicCopy(str) {
  if (typeof str !== 'string') return str
  return str.replace(/\s{2,}/g, ' ').trim()
}

export function isStreetVenue(str) {
  if (typeof str !== 'string' || !str.trim()) return false
  const cleaned = str.replace(/\p{Cf}/gu, '')
  GENERIC_STREET_ADDR_RE.lastIndex = 0
  return GENERIC_STREET_ADDR_RE.test(cleaned)
}

export function isEmbargoedSlug(slug, heldExhibitionSlugs = null) {
  const s = slugify(slug, '')
  return Boolean(s && heldExhibitionSlugs && typeof heldExhibitionSlugs.has === 'function' && heldExhibitionSlugs.has(s))
}

export function isEmbargoedExhibition(exhibition, _slug, embargoHorizon) {
  const ex = keptFor(exhibition)
  if (!ex || typeof ex !== 'object') return false
  if (isFalsyFlag(ex.public)) return true
  if (isTruthyFlag(ex.embargo) || isTruthyFlag(ex.unannounced)) return true
  const t = String(ex.telling ?? '').trim()
  if (t.toLowerCase() === 'stewards' || PRIVATE_SCOPE_RE.test(t)) return true
  if (isTruthyFlag(ex.dateApproximate)) return true
  // Only apply embargoHorizon when `public` is unset/ambiguous and `embargo` is not explicitly false.
  const explicitlyPublic = isTruthyFlag(ex.public)
  const explicitlyNotEmbargoed = isFalsyFlag(ex.embargo)
  if (!explicitlyPublic && !explicitlyNotEmbargoed && typeof ex.opens === 'string' && embargoHorizon && ex.opens > embargoHorizon) {
    return true
  }
  return false
}

export function buildEmbargoedVenuePatterns(rawExhList = [], heldExhibitionSlugs = new Set()) {
  const seen = new Set()
  const patterns = []
  const addPhrase = (raw) => {
    const phrase = String(raw ?? '').trim()
    const folded = foldForEmbargo(phrase)
    if (folded.length < 4) return
    const key = folded.toLowerCase()
    if (GENERIC_VENUE_STOPWORDS.has(key)) return
    if (seen.has(key)) return
    seen.add(key)
    const re = buildAccentInsensitivePhraseRegex(phrase)
    if (re) patterns.push(re)
  }

  for (const ex of Array.isArray(rawExhList) ? rawExhList : []) {
    if (!ex || typeof ex !== 'object') continue
    const exSlug = slugify(ex.id ?? ex.slug ?? ex.title, '')
    if (!isEmbargoedExhibition(ex, exSlug) && !heldExhibitionSlugs.has(exSlug)) continue
    addPhrase(ex.title)
    const venue = String(ex.venue ?? '').trim()
    if (venue) {
      addPhrase(venue)
      if (venue.includes(',')) {
        const leading = venue.split(',')[0].trim()
        if (leading.length >= 4) addPhrase(leading)
      }
    }
  }
  return patterns
}

export function matchesEmbargoPatterns(text, patterns = []) {
  if (typeof text !== 'string' || !text || !Array.isArray(patterns) || patterns.length === 0) return false
  const clean = normalizeForMarkerScan(text)
  for (const re of patterns) {
    if (!(re instanceof RegExp)) continue
    re.lastIndex = 0
    if (re.test(clean)) return true
  }
  return false
}

export function objectMatchesEmbargoPatterns(obj, patterns = [], seen = new WeakSet()) {
  if (!Array.isArray(patterns) || patterns.length === 0 || obj == null) return false
  if (typeof obj === 'string') return matchesEmbargoPatterns(obj, patterns)
  if (typeof obj !== 'object') return false
  if (seen.has(obj)) return false
  seen.add(obj)
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (objectMatchesEmbargoPatterns(item, patterns, seen)) return true
    }
    return false
  }
  for (const val of Object.values(obj)) {
    if (objectMatchesEmbargoPatterns(val, patterns, seen)) return true
  }
  return false
}

export function isExcludedWork(row) {
  if (!row || typeof row !== 'object') return false
  if (isTruthyFlag(row.excluded) || isFalsyFlag(row.public)) return true
  if (row.written_by === 'second_writer') return true
  // A work the agent made stays out of public surfaces until it is ratified, whatever its telling.
  // Only an explicit `ratified: false` counts; a hand-curated row with no `ratified` field is public
  // as before. Same rule as the runtime's isUnratifiedWork (runtime/src/kernel/relations.ts).
  if (row.ratified === false) return true
  return false
}

export const isCrossingOrExcludedWork = isExcludedWork

export function hasValidHybridConsent(row, rawRulings = []) {
  const req = row?.consent?.requiredApprovals
  if (!Array.isArray(req) || req.length === 0) return true
  const approvals = Array.isArray(row?.consent?.approvals) ? row.consent.approvals : []
  const rulingsList = Array.isArray(rawRulings) ? rawRulings : []
  const supersededRefs = new Set()
  for (const r of rulingsList) {
    const sup = typeof r?.supersedes === 'string' ? r.supersedes.trim() : ''
    if (sup && sup !== String(r.ref ?? '') && sup !== String(r.id ?? '')) {
      supersededRefs.add(sup)
    }
  }
  const ratifiedSelfRefs = new Set(
    rulingsList
      .filter((r) => {
        if (r?.written_by !== 'self' || r?.ratified !== true) return false
        if (isFalsyFlag(r?.standing)) return false
        const status = String(r?.status ?? '').trim().toLowerCase()
        if (status === 'superseded' || status === 'retired' || status === 'revoked' || status === 'withdrawn') {
          return false
        }
        const refStr = r?.ref ? String(r.ref) : ''
        const idStr = r?.id ? String(r.id) : ''
        if ((refStr && supersededRefs.has(refStr)) || (idStr && supersededRefs.has(idStr))) {
          return false
        }
        return true
      })
      .flatMap((r) => [r.ref, r.id].filter(Boolean).map((x) => String(x))),
  )
  for (const party of req) {
    const matches = approvals.filter((a) => a?.party === party)
    if (matches.length === 0) return false
    const latest = matches[matches.length - 1]
    if (latest?.status !== 'approved') return false
    const partyStr = String(party ?? '').trim()
    const ref = String(latest.rulingRef ?? latest.ruling_ref ?? '').trim()
    if (partyStr === 'agent' || partyStr.startsWith('agent:') || ref) {
      if (!ref || !ratifiedSelfRefs.has(ref)) return false
    }
  }
  return true
}

export function isRowPublicRuling(ruling) {
  const row = keptFor(ruling)
  if (!row || typeof row !== 'object') return false
  if (isFalsyFlag(row.public)) return false
  const t = String(row.telling ?? '').trim()
  if (t.toLowerCase() === 'stewards' || t.toLowerCase() === 'private_self' || PRIVATE_SCOPE_RE.test(t)) {
    return false
  }
  return row.public === true || t === 'public'
}

export function isClaimAllowedForMode(row, includeStewards = false) {
  const t = String(keptFor(row)?.telling ?? '').trim()
  if (PRIVATE_SCOPE_RE.test(t)) return false // NEVER expose stays_with:*, confided:*, private_self
  if (t === 'public') return true
  if (includeStewards && t === 'stewards') return true
  return false
}

export function isRulingAllowedForMode(ruling, includeStewards = false) {
  const row = keptFor(ruling)
  if (!row || typeof row !== 'object') return false
  const t = String(row.telling ?? '').trim()
  if (PRIVATE_SCOPE_RE.test(t)) return false
  if (!includeStewards) {
    if (!isRowPublicRuling(row) || row.ratified !== true) return false
    if (row.written_by === 'self') return true
    const rawStatus = String(row.status ?? '').trim().toLowerCase()
    const isExplicitPublicOverride = Boolean(
      row.overruled === true ||
      row.overruled_by ||
      row.overruledBy ||
      rawStatus === 'overruled' ||
      row.agentDissent ||
      row.agent_dissent ||
      row.dissent ||
      (row.written_by === 'steward' &&
        (row.decided_by || row.decidedBy || row.by || /override|against my ruling/i.test(String(row.fact ?? row.decision ?? '')))),
    )
    return isExplicitPublicOverride
  }
  if (isRowPublicRuling(row)) return true
  if (!t || t === 'stewards') return true
  return false
}

export function filterSelfFocusedPublicFacts(facts, scrub = (x) => x) {
  if (!Array.isArray(facts)) return []
  const out = []
  for (const raw of facts) {
    if (typeof raw !== 'string') continue
    const line = scrubRetiredPublicCopy(scrub(raw)).trim()
    if (!line) continue
    CURRENCY_RE.lastIndex = 0
    if (CURRENCY_RE.test(line)) continue
    if (/\b(?:to buy|reserve a work|price list|inquire for)\b/i.test(line)) continue
    if (/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i.test(line)) continue
    if (/\bother\s+(?:four|three|two|\d+)\s+artists\b/i.test(line)) continue
    if (/^[A-Z][a-z]+(?:\s+[A-Za-zÀ-ÿ'-]+){1,3}\s+shows\b/.test(line)) continue
    if (/\bcollected by\b/i.test(line)) continue
    out.push(line)
  }
  return out
}

function scrubDeepValue(val, cleanFn, seen = new WeakSet()) {
  if (typeof val === 'string') return cleanFn(val)
  if (!val || typeof val !== 'object') return val
  if (seen.has(val)) return val
  seen.add(val)
  if (Array.isArray(val)) return val.map((item) => scrubDeepValue(item, cleanFn, seen))
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    out[k] = scrubDeepValue(v, cleanFn, seen)
  }
  return out
}

export const COMMERCIAL_CLAIM_ATTR_RE = /^(?:price|prices|valuation|sale|sales|collector|collectors|invoice|note|edition_price|retail_price|asking_price)$/i

export function isCommercialClaimAttribute(rawAttr) {
  return COMMERCIAL_CLAIM_ATTR_RE.test(String(rawAttr ?? '').trim())
}

export function sanitizePublicClaimRow(
  row,
  {
    includeStewards = false,
    heldExhibitionSlugs = new Set(),
    supersededClaimIds = new Set(),
    scrub = null,
    privacyPatterns = [],
    embargoedVenuePatterns = [],
  } = {},
) {
  if (!row || typeof row !== 'object') return null
  if (!isClaimAllowedForMode(row, includeStewards)) return null
  const applyScrub = typeof scrub === 'function' ? scrub : (s) => scrubText(s, privacyPatterns)
  const shouldStripPrices = isCommercialClaimAttribute(row.attribute ?? row.field ?? row.predicate)
  const cleanStr = (s) => {
    const base = scrubStreetAddress(applyScrub(s))
    return scrubRetiredPublicCopy(shouldStripPrices ? stripPrices(base) : base)
  }
  if (!includeStewards) {
    if (isFalsyFlag(row.public)) return null
    if (row.claim_id && supersededClaimIds.has(String(row.claim_id).trim())) return null
    const subjSlug = slugify(row.subject ?? '', '')
    if (heldExhibitionSlugs.has(subjSlug)) return null
    if (embargoedVenuePatterns.length > 0 && objectMatchesEmbargoPatterns(row, embargoedVenuePatterns)) {
      return null
    }
    const next = { ...row }
    let changed = false
    if (typeof row.value === 'string') {
      const cleaned = cleanStr(row.value)
      if (cleaned !== row.value) { next.value = cleaned; changed = true }
    } else if (row.value && typeof row.value === 'object') {
      next.value = scrubDeepValue(row.value, cleanStr)
      changed = true
    }
    if (typeof row.valueText === 'string') {
      const cleanedText = cleanStr(row.valueText)
      if (cleanedText !== row.valueText) { next.valueText = cleanedText; changed = true }
    }
    return changed ? next : row
  }
  const next = { ...row }
  let changed = false
  if (typeof row.value === 'string') {
    const cleaned = applyScrub(row.value)
    if (cleaned !== row.value) { next.value = cleaned; changed = true }
  } else if (row.value && typeof row.value === 'object') {
    next.value = scrubDeepValue(row.value, applyScrub)
    changed = true
  }
  if (typeof row.valueText === 'string') {
    const cleanedText = applyScrub(row.valueText)
    if (cleanedText !== row.valueText) { next.valueText = cleanedText; changed = true }
  }
  return changed ? next : row
}
