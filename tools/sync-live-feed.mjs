#!/usr/bin/env node
// Universal Live Public Feed Sync for sol27 (Daily / Nightly Auto-Sync).
//
// Ingests newly published works, editions, or essays from any allowlisted HTTPS
// JSON feed into a plain-Git spirit-record/1.0 archive:
//   1. Fetches the feed from `--api-url` (HTTPS + explicit host allowlist).
//   2. Enforces optional `--cutoff YYYY-MM-DD`, dynamic exhibition embargoes from
//      `memory/exhibitions.json`, and marker/path scrubbing from `privacy/`.
//   3. Downloads each new item's plate from allowlisted media hosts, optionally
//      transcodes to compact WebP via ffmpeg, hashes with SHA-256, and stores it
//      in `<casDir>/<ab>/<hash>.<ext>`.
//   4. Appends only brand-new items (idempotent by id/edition) to:
//        - `<recordDir>/works/works.jsonl` (with universal `assets: [{ sha256 }]`)
//        - `<packDir>/generations/images.jsonl` (optional, when `--pack-dir` is given)
//
// Usage:
//   node tools/sync-live-feed.mjs \
//     --record-dir ./example-record \
//     --cas-dir ./example-record/cas/sha256 \
//     --api-url https://artist.example/api/editions?limit=50 \
//     [--allow-hosts cdn.artist.example] \
//     [--pack-dir ./pack] \
//     [--kind manifesto] \
//     [--body-id daily-editions] \
//     [--body-title "Daily Editions"] \
//     [--cutoff 2025-07-01] \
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
  readJsonSafe,
  readJsonlSafe,
  slugify,
  sniffMime,
} from './record/normalizers.mjs'
import {
  buildEmbargoedVenuePatterns,
  isEmbargoedExhibition,
  loadPrivacyPatterns,
  scrubStreetAddress,
  scrubText,
} from './record/privacy-fence.mjs'

const execFileAsync = promisify(execFile)

const PRIVATE_SCOPE_RE = /\b(?:stays_with:|confided:|private_self|PRIVATE STUDIO MEMORY)\b/i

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

function buildAllowHostSet(apiUrl, extraHosts = []) {
  const set = new Set()
  try {
    if (apiUrl) set.add(new URL(apiUrl).hostname.toLowerCase())
  } catch {
    // validated separately
  }
  for (const h of extraHosts) {
    const clean = String(h ?? '').trim().toLowerCase()
    if (clean) set.add(clean)
  }
  return set
}

function isAllowedUrl(urlStr, allowSet) {
  try {
    const u = new URL(urlStr)
    return u.protocol === 'https:' && allowSet.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

function extForMime(mime) {
  if (mime === 'image/webp') return '.webp'
  if (mime === 'image/png') return '.png'
  if (mime === 'image/jpeg') return '.jpg'
  return '.webp'
}

async function transcodeToWebpIfPossible(buf, mime) {
  if (mime === 'image/webp') return { buf, mime }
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
  for (const ex of list) {
    const slug = slugify(ex?.id ?? ex?.slug ?? ex?.title ?? '')
    if (isEmbargoedExhibition(ex, slug)) heldSlugs.add(slug)
  }
  return buildEmbargoedVenuePatterns(list, heldSlugs)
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

export async function syncLiveFeed({
  recordDir,
  casDir,
  packDir = null,
  apiUrl = '',
  allowHosts = [],
  kind = 'manifesto',
  bodyId = 'daily-editions',
  bodyTitle = 'Daily Editions',
  medium = 'Daily Edition (text + plate)',
  cutoff = '1970-01-01',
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
    if (!apiUrl || !isAllowedUrl(apiUrl, allowSet)) {
      throw new Error(`Invalid or non-HTTPS feed URL: ${apiUrl}`)
    }
    const res = await fetchImpl(apiUrl, {
      headers: { accept: 'application/json', 'user-agent': 'sol27-live-sync/1.0' },
    })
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
    if (!rawBody) {
      skipped.push({ id, edition, reason: 'empty_body' })
      continue
    }

    const combinedRaw = `${rawTitle}\n${rawBody}`
    if (PRIVATE_SCOPE_RE.test(combinedRaw)) {
      skipped.push({ id, edition, reason: 'privacy_fence:private_scope' })
      continue
    }
    if (embargoPatterns.some((re) => { re.lastIndex = 0; return re.test(combinedRaw) })) {
      skipped.push({ id, edition, reason: 'privacy_fence:embargoed_venue' })
      continue
    }

    const title = scrubStreetAddress(scrubText(rawTitle, privacyPatterns))
    const cleanBody = scrubStreetAddress(scrubText(rawBody, privacyPatterns))

    let assetMeta = null
    const rawImgUrl = String(rawItem.imageUrl ?? rawItem.image ?? rawItem.plateUrl ?? '').trim()
    if (rawImgUrl) {
      if (!isAllowedUrl(rawImgUrl, allowSet)) {
        skipped.push({ id, edition, reason: 'disallowed_image_host' })
        continue
      }
      const imgRes = await fetchImpl(rawImgUrl, {
        headers: { 'user-agent': 'sol27-live-sync/1.0' },
      })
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
      newWorkRows.push({
        id,
        kind,
        body_id: rawItem.body_id ?? bodyId,
        body_title: rawItem.body_title ?? bodyTitle,
        title,
        subtitle: edition != null ? `Edition #${edition} · published` : (rawItem.subtitle ?? null),
        date: isoDate,
        medium: rawItem.medium ?? medium,
        dimensions: rawItem.dimensions ?? null,
        note: null,
        text: cleanBody,
        ...(assetMeta
          ? {
              assets: [
                {
                  role: 'primary',
                  sha256: assetMeta.sha256,
                  mime: assetMeta.mime,
                  bytes: assetMeta.bytes,
                  epistemic_source: 'live-feed',
                },
              ],
            }
          : {}),
        telling: 'public',
        source: apiUrl || 'live-feed',
        written_by: 'self',
        ratified: true,
        modality: rawItem.modality ?? (kind === 'manifesto' || kind === 'essay' ? 'writing' : 'visual'),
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

    addedItems.push({ id, edition, date: isoDate, title, casSha256: assetMeta?.sha256 ?? null })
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
    kind: 'manifesto',
    bodyId: 'daily-editions',
    bodyTitle: 'Daily Editions',
    cutoff: '1970-01-01',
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
    else if (a === '--summary-out') out.summaryOut = argv[++i]
    else if (a === '--dry-run') out.dryRun = true
  }
  return out
}

const isMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const args = parseCli(process.argv.slice(2))
  const summary = await syncLiveFeed(args)
  if (args.summaryOut) {
    writeFileSync(resolve(args.summaryOut), JSON.stringify(summary, null, 2) + '\n')
  }
  console.log(JSON.stringify(summary, null, 2))
}
