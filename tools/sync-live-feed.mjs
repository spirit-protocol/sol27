#!/usr/bin/env node
// Universal Live Public Feed Sync for sol27 (Daily / Nightly Auto-Sync).
//
// Ingests newly published works, editions, or essays from any allowlisted HTTPS
// JSON feed into a plain-Git spirit-record/1.0 archive:
//   1. Fetches the feed from `--api-url` (HTTPS + explicit host allowlist, manual redirect validation).
//   2. Honors source privacy flags (`public: false`, `visibility: 'private'`, `telling != 'public'`);
//      defaults to `telling: 'stewards'`, `ratified: false` unless the item declares `telling: 'public'`
//      or `--trust-public` is explicitly passed.
//   3. Enforces optional `--cutoff YYYY-MM-DD`, dynamic exhibition embargoes from
//      `memory/exhibitions.json`, and marker/price/address scrubbing across all string fields.
//   4. Downloads each new item's plate from allowlisted media hosts (re-validating redirects),
//      optionally transcodes to compact WebP via ffmpeg, hashes with SHA-256, and stores it
//      in `<casDir>/<ab>/<hash>.<ext>`.
//   5. Appends only brand-new items (idempotent by id/edition) to:
//        - `<recordDir>/works/works.jsonl` (with schema-valid `modality` & `epistemic_source: 'born-digital'`)
//        - `<packDir>/generations/images.jsonl` (optional, when `--pack-dir` is given)
//
// Usage:
//   node tools/sync-live-feed.mjs \
//     --record-dir ./example-record \
//     --cas-dir ./example-record/cas/sha256 \
//     --api-url https://artist.example/api/editions?limit=50 \
//     [--allow-hosts cdn.artist.example] \
//     [--pack-dir ./pack] \
//     [--kind edition] \
//     [--body-id daily-editions] \
//     [--body-title "Daily Editions"] \
//     [--cutoff 2025-07-01] \
//     [--trust-public] \
//     [--allow-http-loopback] \
//     [--summary-out ./sync-summary.json] \
//     [--dry-run]
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  extractPostCutoffIsoDate,
  normalizeWorkModality,
  readJsonSafe,
  readJsonlSafe,
  slugify,
  sniffMime,
  WORK_MODALITIES,
} from './record/normalizers.mjs'
import {
  buildEmbargoedVenuePatterns,
  isEmbargoedExhibition,
  loadPrivacyPatterns,
  PRIVATE_SCOPE_RE as FENCE_PRIVATE_SCOPE_RE,
  scrubStreetAddress,
  scrubText,
  stripPrices,
} from './record/privacy-fence.mjs'

const execFileAsync = promisify(execFile)

const PRIVATE_SCOPE_TEXT_RE = /\b(?:stays_with:|confided:|private_self|PRIVATE STUDIO MEMORY)\b/i
const VALID_MODALITIES = new Set(WORK_MODALITIES)

const MONTH_MAP = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
}

export function parseFeedTitle(rawTitle = '', edition = null, artistPrefix = '') {
  let s = String(rawTitle ?? '').trim()
  if (artistPrefix) {
    const escaped = artistPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    s = s.replace(new RegExp(`^${escaped}\\s*[—–\\-:]\\s*`, 'i'), '')
  }
  s = s.replace(/\s*\(#\d+\)\s*$/, '')
  s = s.replace(/\s*#\d+\s*$/, '')
  return s.trim() || (edition != null ? `Edition #${edition}` : 'Untitled Work')
}

export function parseFeedDate(rawDate = '', cutoff = '1970-01-01') {
  const s = String(rawDate ?? '').trim()
  if (!s) return null
  const isoDirect = extractPostCutoffIsoDate({ date: s }, ['date'], cutoff)
  if (isoDirect) return isoDirect
  const m = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s)
  if (m) {
    const mm = MONTH_MAP[m[1].toUpperCase()]
    if (!mm) return null
    const dd = String(Number(m[2])).padStart(2, '0')
    const iso = `${m[3]}-${mm}-${dd}`
    return extractPostCutoffIsoDate({ date: iso }, ['date'], cutoff)
  }
  return null
}

function normalizeHostname(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
}

function isLoopbackHost(hostname) {
  const h = normalizeHostname(hostname)
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true
  if (/^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(h)) return true
  return false
}

function isPrivateOrLoopbackHost(hostname) {
  const h = normalizeHostname(hostname)
  if (!h) return true
  if (isLoopbackHost(h)) return true
  if (h === '0.0.0.0' || h === '::') return true
  if (h.endsWith('.local') || h.endsWith('.internal')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 10) return true
    if (a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 0) return true
  }
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true
  if (/^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(h)) return true
  return false
}

function buildAllowHostSet(apiUrl, extraHosts = []) {
  const set = new Set()
  try {
    if (apiUrl) set.add(normalizeHostname(new URL(apiUrl).hostname))
  } catch {
    // validated separately
  }
  for (const h of extraHosts) {
    const clean = normalizeHostname(h)
    if (clean) set.add(clean)
  }
  return set
}

function isAllowedUrl(urlStr, allowSet, { allowHttpLoopback = false } = {}) {
  try {
    const u = new URL(urlStr)
    const host = normalizeHostname(u.hostname)
    if (!allowSet.has(host)) return false
    if (u.protocol === 'http:') {
      return Boolean(allowHttpLoopback && isLoopbackHost(host))
    }
    if (u.protocol === 'https:') {
      if (isPrivateOrLoopbackHost(host)) {
        return Boolean(allowHttpLoopback && isLoopbackHost(host))
      }
      return true
    }
    return false
  } catch {
    return false
  }
}

async function fetchWithSafeRedirects(
  urlStr,
  init,
  { allowSet, allowHttpLoopback = false, fetchImpl = globalThis.fetch, maxRedirects = 5 } = {},
) {
  let currentUrl = urlStr
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isAllowedUrl(currentUrl, allowSet, { allowHttpLoopback })) {
      return { ok: false, blocked: true, reason: 'disallowed_redirect_host', url: currentUrl }
    }
    const res = await fetchImpl(currentUrl, { ...init, redirect: 'manual' })
    const status = Number(res?.status ?? 0)
    if (status >= 300 && status < 400) {
      const loc = res?.headers?.get?.('location')
      if (!loc) {
        return { ok: false, blocked: true, reason: 'redirect_missing_location', status, url: currentUrl }
      }
      let nextUrl
      try {
        nextUrl = new URL(loc, currentUrl).toString()
      } catch {
        return { ok: false, blocked: true, reason: 'redirect_invalid_location', status, url: currentUrl }
      }
      if (!isAllowedUrl(nextUrl, allowSet, { allowHttpLoopback })) {
        return { ok: false, blocked: true, reason: 'disallowed_redirect_host', status, url: nextUrl }
      }
      currentUrl = nextUrl
      continue
    }
    return { ok: true, res, url: currentUrl }
  }
  return { ok: false, blocked: true, reason: 'too_many_redirects', url: currentUrl }
}

function extForMime(mime) {
  if (mime === 'image/webp') return '.webp'
  if (mime === 'image/png') return '.png'
  if (mime === 'image/jpeg') return '.jpg'
  if (mime === 'video/mp4') return '.mp4'
  if (mime === 'audio/mpeg') return '.mp3'
  return '.webp'
}

async function transcodeToWebpIfPossible(buf, mime) {
  if (!mime.startsWith('image/') || mime === 'image/webp' || mime === 'image/svg+xml') return { buf, mime }
  const id = createHash('sha256').update(buf).digest('hex').slice(0, 12)
  const inPath = join(tmpdir(), `sol27-feed-in-${id}${extForMime(mime)}`)
  const outPath = join(tmpdir(), `sol27-feed-out-${id}.webp`)
  try {
    writeFileSync(inPath, buf)
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-vf',
        "scale='min(1024,iw)':-2",
        '-c:v',
        'libwebp',
        '-quality',
        '82',
        outPath,
      ],
      { timeout: 25000 },
    )
    if (existsSync(outPath)) {
      const webpBuf = readFileSync(outPath)
      if (webpBuf.length > 0 && webpBuf.length < buf.length) {
        return { buf: webpBuf, mime: 'image/webp' }
      }
    }
  } catch {
    // ffmpeg optional — fall back to verified original bytes
  } finally {
    try { rmSync(inPath, { force: true }) } catch {}
    try { rmSync(outPath, { force: true }) } catch {}
  }
  return { buf, mime }
}

function normalizeCasShaDir(casDir) {
  const abs = resolve(casDir)
  return basename(abs) === 'sha256' ? abs : join(abs, 'sha256')
}

function loadEmbargoPatterns(recordDir) {
  const rawExh = readJsonSafe(join(recordDir, 'memory', 'exhibitions.json'))
  const list = Array.isArray(rawExh) ? rawExh : (rawExh?.EXHIBITIONS ?? rawExh?.exhibitions ?? [])
  const heldSlugs = new Set()
  const extra = []
  for (const ex of list) {
    if (!ex || typeof ex !== 'object') continue
    const slug = slugify(ex?.id ?? ex?.slug ?? ex?.title ?? '')
    const isHeld =
      ex.public === false ||
      ex.embargo === true ||
      String(ex.embargo ?? '').toLowerCase() === 'true' ||
      ex.unannounced === true ||
      isEmbargoedExhibition(ex, slug)
    if (!isHeld) continue
    if (slug) heldSlugs.add(slug)
    for (const rawTok of [ex.title, ex.venue]) {
      const tok = String(rawTok ?? '').trim()
      if (tok.length >= 4) {
        extra.push(new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
      }
    }
  }
  return [...buildEmbargoedVenuePatterns(list, heldSlugs), ...extra]
}

function resolveItemId(item, kind) {
  const edNum = Number(item?.edition ?? item?.editionNumber ?? item?.manifestoId)
  if (Number.isFinite(edNum) && edNum > 0) {
    return { id: `${kind}-${edNum}`, edition: edNum }
  }
  const rawId = String(item?.id ?? item?.slug ?? '').trim()
  if (rawId) return { id: slugify(rawId), edition: null }
  return { id: null, edition: null }
}

function resolveWorkModality(rawItem, kind, assetMime = '') {
  const rawMod = typeof rawItem?.modality === 'string' ? rawItem.modality.trim().toLowerCase() : ''
  if (rawMod && VALID_MODALITIES.has(rawMod)) return rawMod
  if (rawMod === 'image' || rawMod === 'visual') return 'artwork'
  // The fetched asset's mime is what this caller knows about visual assets (the raw item has no assets[] yet).
  const hasVisualAsset = assetMime.startsWith('image/') || assetMime.startsWith('video/')
  if (rawMod) return normalizeWorkModality(rawMod, '', { hasVisualAsset })
  if (assetMime.startsWith('video/')) return 'film'
  if (assetMime.startsWith('audio/')) return 'audio'
  return normalizeWorkModality(kind, '', { hasVisualAsset })
}

function resolveSourcePrivacy(rawItem, trustPublic) {
  const rawTelling = typeof rawItem?.telling === 'string' ? rawItem.telling.trim() : ''
  const rawVisibility = typeof rawItem?.visibility === 'string' ? rawItem.visibility.trim().toLowerCase() : ''
  const explicitPrivate =
    rawItem?.public === false ||
    String(rawItem?.public ?? '').trim().toLowerCase() === 'false' ||
    rawVisibility === 'private' ||
    rawVisibility === 'internal' ||
    FENCE_PRIVATE_SCOPE_RE.test(rawTelling)

  if (explicitPrivate) {
    return { skip: true, reason: 'privacy_fence:source_private' }
  }

  if (rawTelling && rawTelling !== 'public') {
    return { skip: false, telling: 'stewards', ratified: false }
  }
  if (rawVisibility === 'stewards' || rawVisibility === 'stewards-review') {
    return { skip: false, telling: 'stewards', ratified: false }
  }

  if (rawTelling === 'public' || trustPublic) {
    const ratified = rawItem?.ratified === false ? false : true
    return { skip: false, telling: 'public', ratified }
  }

  return { skip: false, telling: 'stewards', ratified: false }
}

export async function syncLiveFeed({
  recordDir,
  casDir,
  packDir = null,
  apiUrl = '',
  allowHosts = [],
  kind = 'edition',
  bodyId = 'daily-editions',
  bodyTitle = 'Daily Editions',
  medium = 'Digital edition',
  cutoff = '1970-01-01',
  trustPublic = false,
  allowHttpLoopback = false,
  dryRun = false,
  fetchImpl = globalThis.fetch,
  transcode = true,
  itemsOverride = null,
} = {}) {
  if (!recordDir || !casDir) {
    throw new Error('syncLiveFeed requires --record-dir and --cas-dir')
  }

  const absRecordDir = resolve(recordDir)
  const worksPath = join(absRecordDir, 'works', 'works.jsonl')
  const casShaDir = normalizeCasShaDir(casDir)
  const imagesPath = packDir ? join(resolve(packDir), 'generations', 'images.jsonl') : null

  if (!existsSync(worksPath)) throw new Error(`Missing works.jsonl: ${worksPath}`)

  const agentMeta = readJsonSafe(join(absRecordDir, 'agent.json')) ?? {}
  const artistPrefix = String(agentMeta.name ?? agentMeta.displayName ?? '').trim()
  const privacyPatterns = loadPrivacyPatterns(absRecordDir)
  const embargoPatterns = loadEmbargoPatterns(absRecordDir)
  const allowSet = buildAllowHostSet(apiUrl, allowHosts)

  const sanitizeString = (val) => {
    if (typeof val !== 'string') return ''
    return stripPrices(scrubStreetAddress(scrubText(val, privacyPatterns))).trim()
  }

  const existingWorks = readJsonlSafe(worksPath)
  const existingImages = imagesPath && existsSync(imagesPath) ? readJsonlSafe(imagesPath) : []

  const seenWorkIds = new Set()
  const seenEditions = new Set()
  let existingMaxEdition = 0
  for (const w of existingWorks) {
    if (w?.id) seenWorkIds.add(String(w.id))
    const m = new RegExp(`^${kind}-(\\d+)$`, 'i').exec(String(w?.id ?? ''))
    if (m) {
      const n = Number(m[1])
      seenEditions.add(n)
      if (n > existingMaxEdition) existingMaxEdition = n
    }
  }

  const seenImageEditions = new Set()
  for (const img of existingImages) {
    const ed = Number(img?.manifesto?.edition ?? img?.edition)
    if (Number.isFinite(ed) && ed > 0) seenImageEditions.add(ed)
  }

  let items = itemsOverride
  if (!Array.isArray(items)) {
    if (!apiUrl || !isAllowedUrl(apiUrl, allowSet, { allowHttpLoopback })) {
      throw new Error(
        `Disallowed feed URL "${apiUrl}": HTTPS on a public allowlisted host is required (pass --allow-http-loopback for local http://127.0.0.1 or http://localhost dev feeds).`,
      )
    }
    const fetched = await fetchWithSafeRedirects(
      apiUrl,
      { headers: { accept: 'application/json', 'user-agent': 'sol27-live-sync/1.0' } },
      { allowSet, allowHttpLoopback, fetchImpl },
    )
    if (fetched.blocked) {
      throw new Error(`Blocked feed redirect (${fetched.reason}) to ${fetched.url}`)
    }
    const res = fetched.res
    if (!res.ok) {
      throw new Error(`Feed API returned HTTP ${res.status} for ${apiUrl}`)
    }
    const payload = await res.json()
    items = Array.isArray(payload)
      ? payload
      : (payload?.items ?? payload?.editions ?? payload?.works ?? [])
  }

  // Sort oldest -> newest when numeric editions exist so appends stay chronological
  const ordered = [...items].sort((a, b) => {
    const ea = Number(a?.edition ?? a?.editionNumber ?? a?.manifestoId ?? 0)
    const eb = Number(b?.edition ?? b?.editionNumber ?? b?.manifestoId ?? 0)
    if (ea && eb && ea !== eb) return ea - eb
    return String(a?.date ?? '').localeCompare(String(b?.date ?? ''))
  })

  const newWorkRows = []
  const newImageRows = []
  const addedItems = []
  const casWritten = []
  const skipped = []

  for (const rawItem of ordered) {
    const { id, edition } = resolveItemId(rawItem, kind)
    if (!id) {
      skipped.push({ id: null, reason: 'missing_id' })
      continue
    }

    const needWork = !seenWorkIds.has(id) && (edition == null || !seenEditions.has(edition))
    const needPackImg = Boolean(imagesPath) && edition != null && !seenImageEditions.has(edition)
    if (!needWork && !needPackImg) continue

    const privacy = resolveSourcePrivacy(rawItem, trustPublic)
    if (privacy.skip) {
      skipped.push({ id, edition, reason: privacy.reason })
      continue
    }

    const isoDate = parseFeedDate(
      rawItem.date ?? rawItem.formattedDate ?? rawItem.publishedAt ?? rawItem.createdAt,
      cutoff,
    )
    if (!isoDate) {
      skipped.push({ id, edition, reason: 'invalid_or_pre_cutoff_date' })
      continue
    }

    const rawTitle = parseFeedTitle(rawItem.title ?? rawItem.name ?? rawItem.headline, edition, artistPrefix)
    const rawBody = String(rawItem.body ?? rawItem.text ?? rawItem.description ?? rawItem.note ?? '').trim()
    const rawImgUrl = String(rawItem.imageUrl ?? rawItem.image ?? rawItem.plateUrl ?? '').trim()
    const rawSubtitle = typeof rawItem.subtitle === 'string' ? rawItem.subtitle.trim() : ''
    const rawMedium = typeof rawItem.medium === 'string' ? rawItem.medium.trim() : medium
    const rawDimensions = typeof rawItem.dimensions === 'string' ? rawItem.dimensions.trim() : ''

    // Allow visual-only items when imageUrl is present; reject only if both body and imageUrl are empty
    if (!rawBody && !rawImgUrl) {
      skipped.push({ id, edition, reason: 'empty_body' })
      continue
    }

    const combinedRaw = [rawTitle, rawSubtitle, rawMedium, rawDimensions, rawBody].filter(Boolean).join('\n')
    if (PRIVATE_SCOPE_TEXT_RE.test(combinedRaw)) {
      skipped.push({ id, edition, reason: 'privacy_fence:private_scope' })
      continue
    }
    if (embargoPatterns.some((re) => { re.lastIndex = 0; return re.test(combinedRaw) })) {
      skipped.push({ id, edition, reason: 'privacy_fence:embargoed_venue' })
      continue
    }

    const title = sanitizeString(rawTitle) || (edition != null ? `Edition #${edition}` : 'Untitled Work')
    const cleanBody = sanitizeString(rawBody)
    const cleanSubtitle = sanitizeString(rawSubtitle) || (edition != null ? `Edition #${edition} · published` : '')
    const cleanMedium = sanitizeString(rawMedium)
    const cleanDimensions = sanitizeString(rawDimensions)
    const cleanBodyTitle = sanitizeString(String(rawItem.body_title ?? bodyTitle))

    let assetMeta = null
    if (rawImgUrl) {
      if (!isAllowedUrl(rawImgUrl, allowSet, { allowHttpLoopback })) {
        skipped.push({ id, edition, reason: 'disallowed_image_host' })
        continue
      }
      const imgFetched = await fetchWithSafeRedirects(
        rawImgUrl,
        { headers: { 'user-agent': 'sol27-live-sync/1.0' } },
        { allowSet, allowHttpLoopback, fetchImpl },
      )
      if (imgFetched.blocked) {
        skipped.push({ id, edition, reason: imgFetched.reason })
        continue
      }
      const imgRes = imgFetched.res
      if (!imgRes.ok) {
        skipped.push({ id, edition, reason: `image_http_${imgRes.status}` })
        continue
      }
      let imgBuf = Buffer.from(await imgRes.arrayBuffer())
      if (imgBuf.length < 256) {
        skipped.push({ id, edition, reason: 'image_too_small' })
        continue
      }
      let mime = sniffMime(imgBuf) || 'image/png'
      if (transcode) {
        const converted = await transcodeToWebpIfPossible(imgBuf, mime)
        imgBuf = converted.buf
        mime = converted.mime
      }
      const hash = createHash('sha256').update(imgBuf).digest('hex')
      const ext = extForMime(mime)
      const relPath = `${hash.slice(0, 2)}/${hash}${ext}`
      const dest = join(casShaDir, relPath)
      if (!dryRun && !existsSync(dest)) {
        mkdirSync(join(casShaDir, hash.slice(0, 2)), { recursive: true })
        writeFileSync(dest, imgBuf)
      }
      assetMeta = { role: 'primary', sha256: hash, mime, bytes: imgBuf.length, relPath }
      casWritten.push({ id, edition, sha256: hash, relPath, bytes: imgBuf.length, mime })
    }

    if (needWork) {
      const modality = resolveWorkModality(rawItem, kind, assetMeta?.mime ?? '')
      const assetRole = assetMeta?.mime?.startsWith('video/')
        ? 'video'
        : assetMeta?.mime?.startsWith('audio/')
          ? 'audio'
          : 'primary'
      newWorkRows.push({
        id,
        kind,
        modality,
        body_id: slugify(rawItem.body_id ?? bodyId, 'daily-editions'),
        ...(cleanBodyTitle ? { body_title: cleanBodyTitle } : {}),
        title,
        ...(cleanSubtitle ? { subtitle: cleanSubtitle } : {}),
        date: isoDate,
        ...(cleanMedium ? { medium: cleanMedium } : {}),
        ...(cleanDimensions ? { dimensions: cleanDimensions } : {}),
        ...(cleanBody ? { text: cleanBody } : {}),
        ...(assetMeta
          ? {
              assets: [
                {
                  role: assetRole,
                  sha256: assetMeta.sha256,
                  mime: assetMeta.mime,
                  bytes: assetMeta.bytes,
                  epistemic_source: 'born-digital',
                },
              ],
            }
          : {}),
        telling: privacy.telling,
        source: apiUrl || 'live-feed',
        written_by: 'self',
        ratified: privacy.ratified,
      })
      seenWorkIds.add(id)
      if (edition != null) seenEditions.add(edition)
    }

    if (needPackImg && assetMeta) {
      newImageRows.push({
        id: `${kind}-img-${edition}`,
        kind: 'image',
        access: 'hosted',
        class: kind,
        date: isoDate,
        created_at: `${isoDate}T09:30:00.000Z`,
        canonical_url: `cas:${assetMeta.sha256}`,
        manifesto: {
          id,
          edition,
          headline: title,
          status: 'published',
        },
        cas_sha256: assetMeta.sha256,
      })
      seenImageEditions.add(edition)
    }

    addedItems.push({
      id,
      edition,
      date: isoDate,
      title,
      telling: privacy.telling,
      ratified: privacy.ratified,
      casSha256: assetMeta?.sha256 ?? null,
    })
  }

  if (!dryRun && newWorkRows.length > 0) {
    const prefix = readFileSync(worksPath, 'utf8').trimEnd()
    const body = newWorkRows.map((r) => JSON.stringify(r)).join('\n')
    writeFileSync(worksPath, prefix ? `${prefix}\n${body}\n` : `${body}\n`)
  }

  if (!dryRun && imagesPath && newImageRows.length > 0) {
    mkdirSync(join(resolve(packDir), 'generations'), { recursive: true })
    const prefix = existsSync(imagesPath) ? readFileSync(imagesPath, 'utf8').trimEnd() : ''
    const body = newImageRows.map((r) => JSON.stringify(r)).join('\n')
    writeFileSync(imagesPath, prefix ? `${prefix}\n${body}\n` : `${body}\n`)
  }

  const latestEdition = Math.max(
    existingMaxEdition,
    ...addedItems.map((i) => Number(i.edition ?? 0)),
  )

  return {
    addedCount: addedItems.length,
    newWorkCount: newWorkRows.length,
    newImageCount: newImageRows.length,
    addedItems,
    casWritten,
    skipped,
    existingMaxEdition,
    latestEdition,
    dryRun,
  }
}

function parseCli(argv) {
  const out = {
    recordDir: null,
    casDir: null,
    packDir: null,
    apiUrl: process.env.LIVE_FEED_URL ?? '',
    allowHosts: String(process.env.LIVE_FEED_ALLOW_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    kind: 'edition',
    bodyId: 'daily-editions',
    bodyTitle: 'Daily Editions',
    cutoff: '1970-01-01',
    trustPublic: process.env.LIVE_FEED_TRUST_PUBLIC === 'true' || process.env.LIVE_FEED_TRUST_PUBLIC === '1',
    allowHttpLoopback: false,
    summaryOut: null,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--record-dir') out.recordDir = argv[++i]
    else if (a === '--cas-dir') out.casDir = argv[++i]
    else if (a === '--pack-dir') out.packDir = argv[++i]
    else if (a === '--api-url') out.apiUrl = argv[++i]
    else if (a === '--allow-hosts') {
      out.allowHosts.push(
        ...String(argv[++i] ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
    } else if (a === '--kind') out.kind = argv[++i]
    else if (a === '--body-id') out.bodyId = argv[++i]
    else if (a === '--body-title') out.bodyTitle = argv[++i]
    else if (a === '--cutoff') out.cutoff = argv[++i]
    else if (a === '--trust-public') out.trustPublic = true
    else if (a === '--allow-http-loopback') out.allowHttpLoopback = true
    else if (a === '--summary-out') out.summaryOut = argv[++i]
    else if (a === '--dry-run') out.dryRun = true
  }
  return out
}

const isMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  try {
    const args = parseCli(process.argv.slice(2))
    const summary = await syncLiveFeed(args)
    if (args.summaryOut) {
      writeFileSync(resolve(args.summaryOut), JSON.stringify(summary, null, 2) + '\n')
    }
    console.log(JSON.stringify(summary, null, 2))
  } catch (err) {
    console.error(`sync:feed error: ${err?.message ?? err}`)
    process.exit(1)
  }
}
