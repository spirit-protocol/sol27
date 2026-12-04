// Shared Privacy, Embargo, Hybrid Consent & Local-Path Fence for sol27 Layer 3 Spatial Pack.
// Imported by universal compiler, query engine (`getDiff`), static bundle exporter,
// and cloud snapshot exporter. Contains ZERO hardcoded PII, street addresses, or venue names.
import { join } from 'node:path'
import { readJsonSafe, slugify } from './normalizers.mjs'

export const CURRENCY_RE = /(?:[$€£]\s?\d[\d.,]*|\b(?:USD|EUR|GBP)\s?\d[\d.,]*)/gi
export const GENERIC_STREET_ADDR_RE = /\b\d{1,5}\s+[A-Z][A-Za-z0-9.-]*(?:\s+[A-Z][A-Za-z0-9.-]*){0,3}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Ct|Court|Pl|Place)\b\.?/g
export const LOCAL_FS_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`),;>\]]*[^\s"'`),;>\].,!?:])?/g
export const PRIVATE_SCOPE_RE = /^(?:stays_with:|confided:|private_self$)/i
const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[+*?][^)]*\)[+*?]|\([^)]*\|[^)]*\)[+*]{2,}/

export function normalizeForMarkerScan(text) {
  return String(text ?? '').normalize('NFKC')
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
    out = out.replace(re, '[redacted]')
  }
  out = out.replace(LOCAL_FS_PATH_RE, '[redacted]')
  return out
}

export function scrubStreetAddress(text) {
  if (typeof text !== 'string') return text
  return text.replace(GENERIC_STREET_ADDR_RE, '[address withheld]')
}

export function stripPrices(str) {
  if (typeof str !== 'string') return str
  return str.replace(CURRENCY_RE, '[price omitted]').trim()
}

export function scrubRetiredPublicCopy(str) {
  if (typeof str !== 'string') return str
  return str.replace(/\s{2,}/g, ' ').trim()
}

export function isStreetVenue(str) {
  if (typeof str !== 'string' || !str.trim()) return false
  GENERIC_STREET_ADDR_RE.lastIndex = 0
  return GENERIC_STREET_ADDR_RE.test(str)
}

export function isEmbargoedSlug(slug, heldExhibitionSlugs = null) {
  const s = slugify(slug, '')
  return Boolean(s && heldExhibitionSlugs && typeof heldExhibitionSlugs.has === 'function' && heldExhibitionSlugs.has(s))
}

export function isEmbargoedExhibition(ex, _slug, embargoHorizon) {
  if (!ex || typeof ex !== 'object') return false
  if (ex.public === false) return true
  if (ex.embargo === true || ex.unannounced === true) return true
  const t = String(ex.telling ?? '').trim()
  if (t === 'stewards' || PRIVATE_SCOPE_RE.test(t)) return true
  if (ex.dateApproximate === true) return true
  if (typeof ex.opens === 'string' && embargoHorizon && ex.opens > embargoHorizon) return true
  return false
}

export function buildEmbargoedVenuePatterns(rawExhList = [], heldExhibitionSlugs = new Set()) {
  return (Array.isArray(rawExhList) ? rawExhList : [])
    .filter((ex) => {
      if (!ex || typeof ex !== 'object') return false
      const exSlug = slugify(ex.id ?? ex.slug ?? ex.title, '')
      return ex.public === false || ex.embargo === true || ex.unannounced === true || heldExhibitionSlugs.has(exSlug)
    })
    .flatMap((ex) => {
      const tokens = []
      const title = String(ex.title ?? '').trim()
      const venue = String(ex.venue ?? '').trim()
      if (title.length >= 4) tokens.push(title)
      const firstWord = venue.split(/[,\s.]+/)[0]?.trim()
      if (firstWord && firstWord.length >= 5 && !/^(?:gallery|museum|space|hall|studio|london|paris|berlin|munich|tokyo|new)$/i.test(firstWord)) {
        tokens.push(firstWord)
      }
      return tokens
    })
    .map((tok) => new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'))
}

export function isExcludedWork(row) {
  if (!row || typeof row !== 'object') return false
  if (row.excluded === true || row.public === false) return true
  if (row.written_by === 'second_writer') return true
  return false
}

export const isCrossingOrExcludedWork = isExcludedWork

export function hasValidHybridConsent(row, rawRulings = []) {
  const req = row?.consent?.requiredApprovals
  if (!Array.isArray(req) || req.length === 0) return true
  const approvals = Array.isArray(row?.consent?.approvals) ? row.consent.approvals : []
  const ratifiedSelfRefs = new Set(
    (rawRulings ?? [])
      .filter((r) => r?.written_by === 'self' && r?.ratified === true)
      .flatMap((r) => [r.ref, r.id].filter(Boolean).map((x) => String(x))),
  )
  for (const party of req) {
    const matches = approvals.filter((a) => a?.party === party)
    if (matches.length === 0) return false
    const latest = matches[matches.length - 1]
    if (latest?.status !== 'approved') return false
    if (String(party).startsWith('agent:')) {
      const ref = String(latest.rulingRef ?? latest.ruling_ref ?? '')
      if (!ref || !ratifiedSelfRefs.has(ref)) return false
    }
  }
  return true
}

export function isRowPublicRuling(row) {
  return row?.public === true || row?.telling === 'public'
}

export function isClaimAllowedForMode(row, includeStewards = false) {
  const t = String(row?.telling ?? '').trim()
  if (PRIVATE_SCOPE_RE.test(t)) return false // NEVER expose stays_with:*, confided:*, private_self
  if (t === 'public') return true
  if (includeStewards && t === 'stewards') return true
  return false
}

export function isRulingAllowedForMode(row, includeStewards = false) {
  const t = String(row?.telling ?? '').trim()
  if (PRIVATE_SCOPE_RE.test(t)) return false
  if (isRowPublicRuling(row)) return true
  if (includeStewards && (!t || t === 'stewards')) return true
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

export function sanitizePublicClaimRow(
  row,
  { includeStewards = false, heldExhibitionSlugs = new Set(), supersededClaimIds = new Set() } = {},
) {
  if (!row || typeof row !== 'object') return null
  if (!isClaimAllowedForMode(row, includeStewards)) return null
  if (!includeStewards) {
    if (row.public === false) return null
    if (row.claim_id && supersededClaimIds.has(String(row.claim_id).trim())) return null
    const subjSlug = slugify(row.subject ?? '', '')
    if (heldExhibitionSlugs.has(subjSlug)) return null
    if (typeof row.value === 'string') {
      const cleaned = scrubRetiredPublicCopy(scrubStreetAddress(row.value))
      if (cleaned !== row.value) return { ...row, value: cleaned }
    }
  }
  return row
}
