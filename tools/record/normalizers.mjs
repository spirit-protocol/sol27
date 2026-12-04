// Shared record normalization, modality mapping, CAS/MIME sniffing & claim builders.
// Universal across all plain-Git cultural agent records (zero per-agent PII or venue names).
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
export const RAW_URL_SUBTITLE_RE = /^(?:https?:\/\/|\/p\/)/i
const CAS_POINTER_RE = /^(?:cas:|sha256:|\/media\/cas\/)([a-f0-9]{64})$/i

const EXT_MIME = {
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
}

export const WORK_MODALITIES = Object.freeze([
  'artwork',
  'writing',
  'film',
  'live-work',
  'edition',
  'social-dispatch',
  'audio',
  'specification',
  'dataset',
])

const MODALITY_ALIASES = new Map([
  ['artwork', 'artwork'],
  ['still', 'artwork'],
  ['print', 'artwork'],
  ['writing', 'writing'],
  ['manifesto', 'writing'],
  ['essay', 'writing'],
  ['poem', 'writing'],
  ['note', 'writing'],
  ['text', 'writing'],
  ['letter', 'writing'],
  ['criticism', 'writing'],
  ['film', 'film'],
  ['video', 'film'],
  ['motion', 'film'],
  ['live-work', 'live-work'],
  ['live_work', 'live-work'],
  ['installation', 'live-work'],
  ['encounter', 'live-work'],
  ['edition', 'edition'],
  ['box', 'edition'],
  ['multiple', 'edition'],
  ['social-dispatch', 'social-dispatch'],
  ['social_dispatch', 'social-dispatch'],
  ['publication', 'social-dispatch'],
  ['dispatch', 'social-dispatch'],
  ['x-post', 'social-dispatch'],
  ['ig-post', 'social-dispatch'],
  ['audio', 'audio'],
  ['sound', 'audio'],
  ['music', 'audio'],
  ['specification', 'specification'],
  ['missing_market_spec', 'specification'],
  ['missing-market-spec', 'specification'],
  ['spec', 'specification'],
  ['dataset', 'dataset'],
  ['index', 'dataset'],
])

export const VISUAL_WORK_MODALITIES = new Set(['artwork', 'edition', 'live-work', 'film', 'audio'])

export function normalizeWorkModality(rawKind, rawSubkind = '') {
  const candidates = [rawKind, rawSubkind]
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue
    const key = c.trim().toLowerCase()
    if (MODALITY_ALIASES.has(key)) return MODALITY_ALIASES.get(key)
    const kebab = key.replace(/_/g, '-')
    if (MODALITY_ALIASES.has(kebab)) return MODALITY_ALIASES.get(kebab)
  }
  return 'artwork'
}

export function readJsonSafe(p) {
  if (!p || !existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

export function readJsonlSafe(p) {
  if (!p || !existsSync(p)) return []
  try {
    return readFileSync(p, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch {
    return []
  }
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

export function parseCasSha256(str) {
  if (typeof str !== 'string') return null
  const m = CAS_POINTER_RE.exec(str.trim())
  return m ? m[1].toLowerCase() : null
}

export function sniffMime(buf, hint = '') {
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
    if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4'
  }
  return EXT_MIME[extname(String(hint ?? '')).toLowerCase()] ?? 'image/jpeg'
}

export function slugify(s, fallback = 'item') {
  const out = String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return out || fallback
}

export function toIsoDate(raw, fallback = '2026-01-01') {
  if (!raw || typeof raw !== 'string') return fallback
  const m = raw.match(/(\d{4}-\d{2}-\d{2})/)
  if (m) return m[1]
  const ym = raw.match(/^(\d{4})-(\d{2})$/)
  if (ym) return `${ym[1]}-${ym[2]}-01`
  const yr = raw.match(/\b(20\d{2})\b/)
  if (yr) return `${yr[1]}-01-01`
  return fallback
}

/**
 * Extract a strict ISO YYYY-MM-DD date from candidate fields, returning null when undated
 * or strictly earlier than `cutoff` (defaults to '2025-07-01').
 */
export function extractPostCutoffIsoDate(
  row,
  fields = ['date', 'created_at'],
  cutoff = '2025-07-01',
) {
  if (!row || typeof row !== 'object') return null
  for (const f of fields) {
    const raw = row[f]
    if (typeof raw !== 'string') continue
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim())
    if (m) {
      return m[1] >= cutoff ? m[1] : null
    }
  }
  return null
}

export function formatMonthLabel(iso) {
  if (!ISO_DATE_RE.test(iso ?? '')) return String(iso ?? '')
  const [y, m, d] = iso.split('-')
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const mn = months[Math.max(0, Math.min(11, Number(m) - 1))] ?? m
  return `${Number(d)} ${mn} ${y}`
}

export function formatShortMonthYear(iso) {
  if (!ISO_DATE_RE.test(iso ?? '')) return ''
  const [y, m] = iso.split('-')
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${months[Math.max(0, Math.min(11, Number(m) - 1))] ?? m} ${y}`
}

export function parseDurationSec(raw) {
  if (Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw)
  const m = /(\d+(?:\.\d+)?)\s*s\b/i.exec(String(raw ?? ''))
  return m ? Number(m[1]) : null
}

/**
 * Unwrap structured JSON publications ({ thesis, claims[] }) into clean readable prose
 * while keeping every authored word completely untouched.
 */
export function unwrapStructuredPublicationProse(raw) {
  const s = String(raw ?? '').trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return String(raw ?? '')
  try {
    const obj = JSON.parse(s)
    if (typeof obj?.thesis !== 'string') return String(raw ?? '')
    const parts = [obj.thesis.trim()]
    if (Array.isArray(obj.claims)) {
      for (const cl of obj.claims) {
        if (!cl?.text) continue
        const head = [cl.horizonLabel, cl.dueDate ? `Due ${cl.dueDate}` : ''].filter(Boolean).join(' · ')
        parts.push(head ? `${head}\n${String(cl.text).trim()}` : String(cl.text).trim())
      }
    }
    return parts.filter(Boolean).join('\n\n')
  } catch {
    return String(raw ?? '')
  }
}

export function firstHeadingOrLine(md) {
  for (const line of String(md ?? '').split('\n')) {
    const clean = line.replace(/^#+\s*/, '').trim()
    if (clean) return clean
  }
  return ''
}

export function claim(value, sourceLabel, date, status = 'checked', extra = {}) {
  const out = {
    value,
    source: { label: sourceLabel, kind: extra.sourceKind ?? 'record', ...(extra.url ? { url: extra.url } : {}) },
    date: ISO_DATE_RE.test(date ?? '') ? date : toIsoDate(date),
    status,
  }
  if (status === 'stated') out.statedBy = extra.statedBy ?? sourceLabel
  if (extra.note) out.note = extra.note
  return out
}

export function frameSizeFromAsset(asset, maxW, maxH, defaultSize) {
  const w = Number(asset?.width ?? 0)
  const h = Number(asset?.height ?? 0)
  if (w > 0 && h > 0) {
    const ratio = w / h
    if (ratio >= maxW / maxH) return [+maxW.toFixed(3), +(maxW / ratio).toFixed(3)]
    return [+(maxH * ratio).toFixed(3), +maxH.toFixed(3)]
  }
  return defaultSize
}

export function normalizeEntityType(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'agent') return 'agent'
  if (s === 'institution' || s === 'organization' || s === 'org' || s === 'gallery' || s === 'venue' || s === 'museum') return 'institution'
  return 'human'
}

export function normalizeLiveEndpoint(raw, scrub = (x) => x) {
  if (!raw) return null
  if (typeof raw === 'string' && raw.trim()) {
    return { url: raw.trim(), protocol: 'web', status: 'live' }
  }
  if (typeof raw === 'object') {
    const url = typeof raw.url === 'string' ? raw.url.trim() : ''
    if (!url) return null
    return {
      url,
      ...(raw.protocol ? { protocol: scrub(String(raw.protocol)) } : {}),
      ...(raw.status ? { status: scrub(String(raw.status)) } : {}),
    }
  }
  return null
}

export function normalizePhysicalSpec(raw, scrub = (x) => x, stripFn = (x) => x) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const clean = scrub(stripFn(raw)).trim()
    return clean || null
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {}
    for (const [k, v] of Object.entries(raw)) {
      if (v === undefined || v === null) continue
      out[k] = typeof v === 'string' ? scrub(stripFn(v)) : v
    }
    return Object.keys(out).length ? out : null
  }
  return null
}

/**
 * Strip raw URL/route subtitles (`/^(?:https?:\/\/|\/p\/)/i`) on compiled texts while
 * preserving the URL in `externalUrl` if not already set.
 */
export function sanitizeTextSubtitle(rawSubtitle, existingExternalUrl = null, scrub = (x) => x) {
  if (typeof rawSubtitle !== 'string') {
    return { subtitle: undefined, externalUrl: existingExternalUrl || null }
  }
  const trimmed = rawSubtitle.trim()
  if (!trimmed) {
    return { subtitle: '', externalUrl: existingExternalUrl || null }
  }
  if (RAW_URL_SUBTITLE_RE.test(trimmed)) {
    return {
      subtitle: '',
      externalUrl: existingExternalUrl || trimmed,
    }
  }
  return {
    subtitle: scrub(trimmed),
    externalUrl: existingExternalUrl || null,
  }
}
