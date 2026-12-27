// Lazy, Read-Only Generations & Prompt Archive Indexer for sol27 Layer 3 Spatial Pack.
// Indexes <recordDir>/generations/images.jsonl (or optional local pack mirror) once on demand:
//   - Strict privacy & primary-output filter:
//       * ONLY kind === 'image' (excludes user uploads & third-party installation photographs)
//       * ONLY access === 'hosted' (excludes withheld visitor uploads)
//       * NEVER includes room === 'visitor'; scrubs room === 'owner' | 'internal' -> null
//       * Strictly requires valid ISO YYYY-MM-DD >= '2025-07-01' across ALL 4 streams
//       * Excludes excluded/non-public works and `second_writer` rows
//       * When `publicOnly === true`, strips prompts/notes on all non-manifesto images and non-film videos
//   - Joins manifesto editions to their generated image & exact image_prompt
//   - Exposes allowlisted HTTPS image relay by indexed id (zero arbitrary SSRF)
//
// Zero module-level singletons: call createGenerationsIndex(opts) per runtime.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createThumbCache } from './thumb.mjs'
import { keptFor } from '../record/telling.mjs'
import { extractPostCutoffIsoDate, parseCasSha256, sniffMime } from './record/normalizers.mjs'
import { isCrossingOrExcludedWork, PRIVATE_SCOPE_RE, scrubText } from './record/privacy-fence.mjs'
import { readRelease } from './record/release.mjs'

const DEFAULT_IMG_ALLOW_HOSTS = new Set([
  'gateway.pinata.cloud',
  'ipfs.io',
  'dweb.link',
  'cloudflare-ipfs.com',
  'w3s.link',
])

const CAS_EXTS = ['.webp', '.jpg', '.jpeg', '.png']

const KNOWN_STYLE_LABELS = new Map([
  ['grain', 'Grain'],
  ['dissolution', 'Dissolution'],
  ['threshold', 'Threshold'],
  ['proximity', 'Proximity'],
  ['specimen', 'Specimen'],
  ['manifesto', 'Manifesto'],
  ['gemini', 'Gemini'],
  ['gemini-ref', 'Gemini Ref'],
  ['gemini-edit', 'Gemini Edit'],
  ['gpt image 2', 'GPT Image 2'],
  ['gpt image 2.5', 'GPT Image 2.5'],
  ['gpt image 2.5 (edit)', 'GPT Image 2.5 (Edit)'],
  ['nano banana 2', 'Nano Banana 2'],
  ['nano banana 2 (edit)', 'Nano Banana 2 (Edit)'],
  ['nano banana pro', 'Nano Banana Pro'],
])

export function normalizeStyleLabel(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const key = trimmed.toLowerCase()
  if (KNOWN_STYLE_LABELS.has(key)) return KNOWN_STYLE_LABELS.get(key)
  return trimmed
    .split(/\s+/)
    .map((word) => {
      if (/^(?:GPT|AI|HD|3D|LoRA|FLUX)$/i.test(word)) return word.toUpperCase()
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    })
    .join(' ')
}

function normalizeFilmKeys(rawId) {
  const clean = String(rawId ?? '').trim().toLowerCase()
  if (!clean) return []
  const keys = new Set([clean])
  const dash = clean.replace(/_/g, '-')
  const under = clean.replace(/-/g, '_')
  keys.add(dash)
  keys.add(under)
  const bare = dash.replace(/^film-/, '')
  if (bare) {
    keys.add(bare)
    keys.add(`film-${bare}`)
    keys.add(`film_${bare}`)
  }
  return [...keys]
}

// Older packs used a provider name as the early-period class. Match its
// lowercase SHA-256 on input only, so old packs need no rewrite and that
// provider label never ships in public source, query results or new packs.
const legacyEarlyClassDigest = 'e24ef8f938288781086e27a9433a4d0472a1dbaac31cfe54be2c3525fa30cb2e'
export function publicArchiveClass(value) {
  const key = String(value ?? '').trim().toLowerCase()
  if (key.startsWith('early') || (key.length === 4 &&
      createHash('sha256').update(key).digest('hex') === legacyEarlyClassDigest)) return 'early'
  return value
}

function normalizeEra(rawClass) {
  const c = String(rawClass ?? '').toLowerCase()
  if (c.startsWith('studio')) return 'studio'
  if (c.startsWith('chat') || c.includes('room')) return 'chat'
  if (c === 'early') return 'early'
  if (c === 'manifesto') return 'manifesto'
  if (c === 'ig' || c === 'instagram') return 'social'
  if (c && c !== 'rg' && !c.includes('photograph')) return 'chat'
  return 'other'
}

function sanitizeRoomField(rawRoom) {
  const clean = typeof rawRoom === 'string' ? rawRoom.trim() : ''
  if (!clean || clean === 'owner' || clean === 'internal' || clean === 'visitor') return null
  return clean
}

export function createGenerationsIndex({
  recordDir = '',
  legacyPackDir = '',
  casDir = '',
  allowHosts = [],
  maxImageCache = 120,
  release = readRelease(recordDir),
  publicOnly = false,
} = {}) {
  if (release) publicOnly = true
  const early = release?.earlyEra?.id ?? 'early'
  const hostSet = new Set([
    ...DEFAULT_IMG_ALLOW_HOSTS,
    ...allowHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean),
  ])

  const candidatePaths = [
    recordDir ? join(resolve(recordDir), 'generations', 'images.jsonl') : '',
    legacyPackDir ? join(resolve(legacyPackDir), 'generations', 'images.jsonl') : '',
  ].filter(Boolean)

  const indexPath = candidatePaths.find((p) => existsSync(p)) ?? null
  const baseRoot = indexPath ? resolve(indexPath, '../..') : (legacyPackDir && existsSync(legacyPackDir) ? resolve(legacyPackDir) : null)

  const casRoots = [
    casDir ? resolve(casDir) : '',
    recordDir ? join(resolve(recordDir), 'cas', 'sha256') : '',
    recordDir ? join(resolve(recordDir), 'cas') : '',
    recordDir ? join(resolve(recordDir), '.cache', 'media', 'sha256') : '',
    recordDir ? resolve(recordDir, '..', 'cas', 'sha256') : '',
    recordDir ? resolve(recordDir, '..', 'cas') : '',
    legacyPackDir ? resolve(legacyPackDir, '..', 'cas', 'sha256') : '',
    legacyPackDir ? resolve(legacyPackDir, '..', 'cas') : '',
  ].filter((d, i, arr) => d && arr.indexOf(d) === i && existsSync(d))

  function resolveCasFilePath(hash) {
    const h = String(hash ?? '').trim().toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(h)) return null
    const p2 = h.slice(0, 2)
    for (const root of casRoots) {
      for (const ext of CAS_EXTS) {
        const direct = join(root, p2, `${h}${ext}`)
        if (existsSync(direct)) return direct
        const nested = join(root, 'sha256', p2, `${h}${ext}`)
        if (existsSync(nested)) return nested
        const flat = join(root, `${h}${ext}`)
        if (existsSync(flat)) return flat
      }
    }
    return null
  }

  let loaded = false
  let items = []
  let motionItems = []
  let xItems = []
  let igItems = []
  let heldPrivateVoiceCount = 0

  const byId = new Map()
  const omitted = new Set()
  const byCanonicalUrl = new Map()
  const knownCasHashes = new Set()
  const nonBulkCasHashes = new Set()
  const filmByKey = new Map()
  const filmTitleCounts = new Map()
  const filmByUniqueTitle = new Map()
  const motionBySourceStill = new Map()
  const xByEdition = new Map()
  const mediaById = new Map()
  const manifestoByEdition = new Map()
  const manifestoByHeadline = new Map()
  let summaryCache = null
  const imgBufCache = new Map()
  const thumbs = createThumbCache()

  function isHostAllowed(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return false
    try {
      const u = new URL(urlStr)
      return u.protocol === 'https:' && hostSet.has(u.hostname.toLowerCase())
    } catch {
      return false
    }
  }

  // A row kept for one person or for the agent is in no index. The public one also needs any word on it to be `public`.
  function isHeld(row) {
    const telling = String(row.telling ?? '').trim()
    return PRIVATE_SCOPE_RE.test(telling) || Boolean(publicOnly && telling && telling !== 'public')
  }

  function omittedImage(url) {
    return omitted.size > 0 && (omitted.has(String(url ?? '').trim()) || omitted.has(parseCasSha256(url)))
  }

  function registerAsset({ id, filePath = null, remoteUrl = null, casSha256 = null } = {}) {
    const cleanId = String(id ?? '').trim()
    if (!cleanId) return null
    const casHash = casSha256 ? String(casSha256).trim().toLowerCase() : parseCasSha256(remoteUrl)
    if (omittedImage(remoteUrl) || omitted.has(casHash)) return null
    if (casHash) {
      knownCasHashes.add(casHash)
      nonBulkCasHashes.add(casHash)
    }
    const existing = byId.get(cleanId)
    if (!existing) {
      byId.set(cleanId, {
        id: cleanId,
        ...(filePath && existsSync(filePath) ? { localFilePath: filePath } : {}),
        ...(casHash ? { casSha256: casHash } : {}),
        ...(remoteUrl && isHostAllowed(remoteUrl) ? { canonicalUrl: remoteUrl } : {}),
      })
    } else {
      if (filePath && existsSync(filePath) && !existing.localFilePath) existing.localFilePath = filePath
      if (casHash && !existing.casSha256) existing.casSha256 = casHash
      if (remoteUrl && isHostAllowed(remoteUrl) && !existing.canonicalUrl) existing.canonicalUrl = remoteUrl
    }
    return {
      imgUrl: `./api/generations/img/${encodeURIComponent(cleanId)}`,
      thumbUrl: `./api/generations/img/${encodeURIComponent(cleanId)}?w=512`,
    }
  }

  function registerVideo({ id, url, fallbackMime = 'video/mp4' } = {}) {
    const cleanId = String(id ?? '').trim()
    if (!cleanId || !isHostAllowed(url) || isCrossingOrExcludedWork({ id: cleanId, url })) return null
    if (!mediaById.has(cleanId)) {
      mediaById.set(cleanId, { url, fallbackMime })
    }
    return `./api/generations/media/${encodeURIComponent(cleanId)}`
  }

  function ensureLoaded() {
    if (loaded) return
    loaded = true
    if (indexPath) {
      const lines = readFileSync(indexPath, 'utf8').split('\n')
      for (const rawLine of lines) {
        if (!rawLine) continue
        let r
        try { r = keptFor(JSON.parse(rawLine)) } catch { continue }

        // Social mirrors belong to the separately published post, never to the image set.
        if (r.kind !== 'image') continue
        const archiveClass = publicArchiveClass(r.class)
        const era = archiveClass === 'early' ? early : normalizeEra(archiveClass)
        if (era === 'other' || era === 'social') continue

        if (isHeld(r) || (release?.images && (!release.images.has(String(r.id)) || isCrossingOrExcludedWork(r) ||
            r.room === 'visitor' || r.access !== 'hosted'))) {
          for (const url of [r.canonical_url, r.stored_url, r.cas_sha256]) {
            if (typeof url === 'string' && url.trim()) omitted.add(parseCasSha256(url) ?? url.trim())
          }
          continue
        }
        if (r.access !== 'hosted') continue
        if (r.room === 'visitor') continue
        const url = r.canonical_url || r.stored_url || ''
        const casSha256 = (typeof r.cas_sha256 === 'string' && /^[a-f0-9]{64}$/i.test(r.cas_sha256.trim()) ? r.cas_sha256.trim().toLowerCase() : null)
          ?? parseCasSha256(url)
        if (!casSha256 && !isHostAllowed(url)) continue

        const id = String(r.id ?? '')
        if (!id || byId.has(id)) continue

        // Strict ISO YYYY-MM-DD >= '2025-07-01' cutoff (excludes undated & pre-July 2025 test runs)
        const date = extractPostCutoffIsoDate(r, ['date', 'created_at'])
        if (!date) continue
        if (casSha256) knownCasHashes.add(casSha256)
        const month = date.slice(0, 7)
        const normalizedStyle = normalizeStyleLabel(r.style)
        const isManifesto = era === 'manifesto' || Boolean(r.manifesto)
        if (casSha256 && isManifesto) nonBulkCasHashes.add(casSha256)
        const allowPromptText = !publicOnly || isManifesto

        const entry = {
          id,
          era,
          rawClass: era === early ? early : archiveClass ?? era,
          date,
          month,
          room: sanitizeRoomField(r.room),
          prompt: allowPromptText && typeof r.prompt === 'string' && r.prompt.trim() ? scrubText(r.prompt.trim()) : null,
          promptSource: allowPromptText ? (r.prompt_source ?? null) : null,
          engine: r.engine ?? null,
          tool: r.tool ?? null,
          style: normalizedStyle,
          seed: r.seed ?? null,
          loraScale: r.lora_scale ?? null,
          description: allowPromptText && typeof r.description === 'string' && r.description.trim() ? scrubText(r.description.trim()) : null,
          herNote: allowPromptText && typeof r.her_note === 'string' && r.her_note.trim() ? scrubText(r.her_note.trim()) : null,
          curated: Boolean(r.curated),
          width: Number.isFinite(r.width) ? r.width : null,
          height: Number.isFinite(r.height) ? r.height : null,
          manifesto: r.manifesto ?? null,
          ...(casSha256 ? { casSha256 } : {}),
          canonicalUrl: casSha256 ? `cas:${casSha256}` : url,
          imgUrl: `./api/generations/img/${encodeURIComponent(id)}`,
          thumbUrl: `./api/generations/img/${encodeURIComponent(id)}?w=384`,
        }

        items.push(entry)
        byId.set(id, entry)
        if (url && !byCanonicalUrl.has(url)) byCanonicalUrl.set(url, entry)

        if (era === 'manifesto' && entry.manifesto) {
          if (entry.manifesto.edition != null) manifestoByEdition.set(Number(entry.manifesto.edition), entry)
          if (entry.manifesto.headline) manifestoByHeadline.set(String(entry.manifesto.headline).trim().toLowerCase(), entry)
        }
      }

      items.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    }

    // 2. Load generated videos & forecast films (excluding private voice, visitor rooms, crossing, undated & pre-July 2025)
    const videosPath = baseRoot ? join(baseRoot, 'generations', 'videos.jsonl') : ''
    if (videosPath && existsSync(videosPath)) {
      for (const rawLine of readFileSync(videosPath, 'utf8').split('\n')) {
        if (!rawLine) continue
        let v
        try { v = keptFor(JSON.parse(rawLine)) } catch { continue }
        const rawKind = String(v.kind ?? '').toLowerCase()
        if (isHeld(v)) continue
        if (rawKind.includes('audio') || rawKind.includes('voice')) { heldPrivateVoiceCount++; continue }
        if (v.room === 'visitor') continue
        if (isCrossingOrExcludedWork(v)) continue
        const url = v.canonical_url || v.stored_url
        if (!isHostAllowed(url)) continue
        const id = String(v.id ?? '')
        if (!id || mediaById.has(id)) continue

        const date = extractPostCutoffIsoDate(v, ['date', 'created_at'])
        if (!date) continue

        const isFilm = rawKind.includes('film')
        const allowVideoText = !publicOnly || isFilm
        let stillImgUrl = null
        let fullPosterImgUrl = null
        let sourceStillGenId = null

        const rawStill = v.source_still || v.source_still_url || null
        if (rawStill && !omittedImage(rawStill) && isHostAllowed(rawStill)) {
          const matchedImg = byCanonicalUrl.get(rawStill)
          if (matchedImg) {
            sourceStillGenId = matchedImg.id
            stillImgUrl = matchedImg.thumbUrl
            fullPosterImgUrl = matchedImg.imgUrl
          } else {
            const stillId = `still-${id}`
            byId.set(stillId, { id: stillId, canonicalUrl: rawStill })
            stillImgUrl = `./api/generations/img/${encodeURIComponent(stillId)}?w=384`
            fullPosterImgUrl = `./api/generations/img/${encodeURIComponent(stillId)}`
          }
        }

        const rawPoster = v.poster_url || v.poster || null
        if (!stillImgUrl && !omittedImage(rawPoster) && typeof rawPoster === 'string' && rawPoster.trim()) {
          const pStr = rawPoster.trim()
          const posterCas = parseCasSha256(pStr)
          const posterId = `poster-${id}`
          if (posterCas) {
            knownCasHashes.add(posterCas)
            byId.set(posterId, { id: posterId, casSha256: posterCas, canonicalUrl: `cas:${posterCas}` })
            stillImgUrl = `./api/generations/img/${encodeURIComponent(posterId)}?w=384`
            fullPosterImgUrl = `./api/generations/img/${encodeURIComponent(posterId)}`
          } else if (pStr.startsWith('/') && recordDir) {
            const localFile = join(resolve(recordDir), pStr.replace(/^\/+/, ''))
            if (existsSync(localFile)) {
              byId.set(posterId, { id: posterId, localFilePath: localFile })
              stillImgUrl = `./api/generations/img/${encodeURIComponent(posterId)}?w=384`
              fullPosterImgUrl = `./api/generations/img/${encodeURIComponent(posterId)}`
            }
          } else if (isHostAllowed(pStr)) {
            byId.set(posterId, { id: posterId, canonicalUrl: pStr })
            stillImgUrl = `./api/generations/img/${encodeURIComponent(posterId)}?w=384`
            fullPosterImgUrl = `./api/generations/img/${encodeURIComponent(posterId)}`
          }
        }

        mediaById.set(id, { url, fallbackMime: 'video/mp4' })
        const rawPrompt = typeof v.prompt === 'string' && v.prompt.trim() ? scrubText(v.prompt.trim()) : null
        const promptText = allowVideoText ? rawPrompt : null
        const spokenLine = allowVideoText
          ? (typeof v.spoken_line === 'string' && v.spoken_line.trim()
              ? scrubText(v.spoken_line.trim())
              : (isFilm ? rawPrompt : null))
          : null
        const descText = allowVideoText && typeof v.description === 'string' && v.description.trim()
          ? scrubText(v.description.trim())
          : null

        const mEntry = {
          id,
          era: isFilm ? 'film' : 'motion',
          rawClass: v.kind ?? (isFilm ? 'film' : 'video'),
          room: sanitizeRoomField(v.room),
          title: v.title ? scrubText(String(v.title)) : (isFilm ? id : `${v.engine ?? 'Generated Video'} · ${date}`),
          date,
          month: date.slice(0, 7),
          prompt: promptText,
          spokenLine,
          promptSource: allowVideoText ? (v.prompt_source ?? null) : null,
          description: descText,
          engine: v.engine ?? null,
          tool: v.tool ?? null,
          durationSec: v.duration_sec ?? v.duration_s ?? (v.duration_requested ? Number(v.duration_requested) : null),
          bytes: v.bytes ?? null,
          sha256: v.sha256 ?? null,
          externalUrl: v.external_url ?? v.ig ?? null,
          sourceStillGenId,
          posterUrl: fullPosterImgUrl ?? stillImgUrl,
          imgUrl: fullPosterImgUrl ?? stillImgUrl,
          thumbUrl: stillImgUrl,
          videoUrl: `./api/generations/media/${encodeURIComponent(id)}`,
        }
        motionItems.push(mEntry)
        if (isFilm) {
          for (const key of normalizeFilmKeys(id)) {
            if (!filmByKey.has(key)) filmByKey.set(key, mEntry)
          }
          const tKey = String(mEntry.title ?? '').trim().toLowerCase()
          if (tKey) filmTitleCounts.set(tKey, (filmTitleCounts.get(tKey) ?? 0) + 1)
        }
        if (rawStill && !omittedImage(rawStill)) {
          const arr = motionBySourceStill.get(rawStill) ?? []
          arr.push(mEntry)
          motionBySourceStill.set(rawStill, arr)
        }
      }
      for (const m of motionItems) {
        if (m.era !== 'film') continue
        const tKey = String(m.title ?? '').trim().toLowerCase()
        if (tKey && filmTitleCounts.get(tKey) === 1) {
          filmByUniqueTitle.set(tKey, m)
        }
      }
      motionItems.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    }

    // 3. Load public posted X stream (status === 'posted' & date >= '2025-07-01' only)
    const xPath = baseRoot ? join(baseRoot, 'writing', 'x-posts.jsonl') : ''
    if (xPath && existsSync(xPath)) {
      for (const rawLine of readFileSync(xPath, 'utf8').split('\n')) {
        if (!rawLine) continue
        let p
        try { p = keptFor(JSON.parse(rawLine)) } catch { continue }
        if (p.status !== 'posted' || isHeld(p)) continue
        const date = extractPostCutoffIsoDate(p, ['date', 'posted_at', 'created_at'])
        if (!date) continue
        const xEntry = {
          id: String(p.id ?? p.tweet_id ?? xItems.length + 1),
          era: 'x',
          date,
          month: date.slice(0, 7),
          postType: p.type ?? p.post_type ?? 'post',
          text: scrubText(String(p.text ?? '').trim()),
          editionNumber: p.edition_number ?? null,
          externalUrl: p.url ?? null,
        }
        xItems.push(xEntry)
        if (xEntry.editionNumber != null) {
          const arr = xByEdition.get(Number(xEntry.editionNumber)) ?? []
          arr.push(xEntry)
          xByEdition.set(Number(xEntry.editionNumber), arr)
        }
      }
      xItems.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    }

    // 4. Load public Instagram posts (date >= '2025-07-01' only, with Blob image mirrors)
    const igPath = baseRoot ? join(baseRoot, 'writing', 'instagram.jsonl') : ''
    if (igPath && existsSync(igPath)) {
      for (const rawLine of readFileSync(igPath, 'utf8').split('\n')) {
        if (!rawLine) continue
        let p
        try { p = keptFor(JSON.parse(rawLine)) } catch { continue }
        const date = extractPostCutoffIsoDate(p, ['date', 'timestamp', 'created_at'])
        if (!date || isHeld(p)) continue
        const id = String(p.id ?? p.ig_media_id ?? igItems.length + 1)
        const firstBlob = Array.isArray(p.blob_urls)
          ? p.blob_urls.find((u) => isHostAllowed(u))
          : ([p.media_url, p.image_url].find((u) => isHostAllowed(u)) ?? null)
        let imgUrl = null
        if (firstBlob && !omittedImage(firstBlob)) {
          const igImgId = `ig-${id}`
          byId.set(igImgId, { id: igImgId, canonicalUrl: firstBlob })
          imgUrl = `./api/generations/img/${encodeURIComponent(igImgId)}?w=384`
        }
        igItems.push({
          id,
          era: 'instagram',
          date,
          month: date.slice(0, 7),
          mediaType: p.media_type ?? 'IMAGE',
          text: scrubText(String(p.caption ?? p.text ?? '').trim()),
          externalUrl: p.permalink ?? p.url ?? null,
          imgUrl,
        })
      }
      igItems.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
    }
  }

  function lookupManifestoMedia({ edition = null, headline = '' } = {}) {
    ensureLoaded()
    if (edition != null && manifestoByEdition.has(Number(edition))) {
      return manifestoByEdition.get(Number(edition))
    }
    const key = String(headline ?? '').trim().toLowerCase()
    if (key && manifestoByHeadline.has(key)) return manifestoByHeadline.get(key)
    return null
  }

  function lookupFilmMedia({ id = '', title = '' } = {}) {
    ensureLoaded()
    let matched = null
    for (const key of normalizeFilmKeys(id)) {
      if (filmByKey.has(key)) {
        matched = filmByKey.get(key)
        break
      }
    }
    if (!matched && title) {
      const tKey = String(title).trim().toLowerCase()
      if (tKey && filmByUniqueTitle.has(tKey)) matched = filmByUniqueTitle.get(tKey)
    }
    if (!matched) return null
    return {
      id: matched.id,
      videoUrl: matched.videoUrl,
      posterUrl: matched.posterUrl ?? matched.imgUrl ?? null,
      thumbUrl: matched.thumbUrl ?? matched.posterUrl ?? null,
      durationSec: matched.durationSec ?? null,
      spokenLine: matched.spokenLine ?? matched.prompt ?? null,
      externalUrl: matched.externalUrl ?? null,
      date: matched.date ?? null,
    }
  }

  function getSummary() {
    ensureLoaded()
    if (summaryCache) return summaryCache
    if (!indexPath) return { available: false, total: 0 }

    const eraCounts = { studio: 0, chat: 0, [early]: 0, manifesto: 0 }
    const promptCounts = { studio: 0, chat: 0, [early]: 0, manifesto: 0 }
    const monthMap = new Map()
    const engineCounts = new Map()
    const styleBuckets = new Map()

    for (const it of items) {
      eraCounts[it.era] = (eraCounts[it.era] ?? 0) + 1
      if (it.prompt) promptCounts[it.era] = (promptCounts[it.era] ?? 0) + 1
      if (it.engine) engineCounts.set(it.engine, (engineCounts.get(it.engine) ?? 0) + 1)
      if (it.style) {
        const label = normalizeStyleLabel(it.style)
        if (label) {
          const sKey = label.toLowerCase()
          const prev = styleBuckets.get(sKey)
          if (prev) prev.count++
          else styleBuckets.set(sKey, { name: label, count: 1 })
        }
      }

      if (!monthMap.has(it.month)) {
        monthMap.set(it.month, {
          month: it.month,
          total: 0,
          withPrompt: 0,
          studio: 0,
          chat: 0,
          [early]: 0,
          manifesto: 0,
          samples: [],
          promptedSamples: [],
          _manifestoPrompted: [],
        })
      }
      const m = monthMap.get(it.month)
      m.total++
      m[it.era] = (m[it.era] ?? 0) + 1
      if (it.prompt) m.withPrompt++
      const fixed = release?.samples?.[it.month]
      if (fixed ? fixed.includes(it.id) : m.samples.length < 6 && it.era !== 'manifesto') {
        m.samples.push({ id: it.id, imgUrl: it.thumbUrl, fullImgUrl: it.imgUrl, era: it.era, date: it.date, prompt: it.prompt, engine: it.engine, style: it.style, description: it.description })
      }
      if (it.prompt && m.promptedSamples.length < 6 && (it.era === 'studio' || it.era === 'chat')) {
        m.promptedSamples.push({ id: it.id, imgUrl: it.thumbUrl, fullImgUrl: it.imgUrl, era: it.era, date: it.date, prompt: it.prompt, engine: it.engine, style: it.style, seed: it.seed, loraScale: it.loraScale, description: it.description })
      } else if (it.prompt && it.era === 'manifesto' && m._manifestoPrompted.length < 6) {
        m._manifestoPrompted.push({
          id: it.id,
          imgUrl: it.thumbUrl,
          fullImgUrl: it.imgUrl,
          era: it.era,
          date: it.date,
          prompt: it.prompt,
          engine: it.engine,
          style: it.style,
          seed: it.seed,
          loraScale: it.loraScale,
          description: it.description,
          ...(it.manifesto ? { manifesto: it.manifesto } : {}),
        })
      }
    }

    for (const [month, order] of Object.entries(release?.samples ?? {})) {
      const samples = monthMap.get(month)?.samples ?? []
      if (order.length !== samples.length) throw new Error('Unavailable public sample')
      samples.sort((a,b) => order.indexOf(a.id) - order.indexOf(b.id))
    }
    const months = [...monthMap.values()]
      .filter((m) => m.month !== 'undated')
      .map((m) => {
        // Fill remaining promptedSamples from illustrated manifestos when studio/chat prompts are absent (e.g. publicOnly cloud mode)
        if (m.promptedSamples.length < 6 && m._manifestoPrompted.length > 0) {
          m.promptedSamples.push(...m._manifestoPrompted.slice(0, 6 - m.promptedSamples.length))
        }
        delete m._manifestoPrompted
        return m
      })
      .sort((a, b) => a.month.localeCompare(b.month))
    const undated = 0

    const motionWithPrompt = motionItems.filter((m) => m.era === 'motion' && Boolean(m.prompt)).length
    summaryCache = {
      available: true,
      total: items.length,
      withPrompt: Object.values(promptCounts).reduce((a, b) => a + b, 0) + motionWithPrompt,
      ...(release?.earlyEra ? {earlyEra:release.earlyEra} : {}),
      eraCounts,
      promptCounts,
      modalities: {
        images: items.length,
        films: motionItems.filter((m) => m.era === 'film').length,
        motion: motionItems.filter((m) => m.era === 'motion').length,
        motionTotal: motionItems.length,
        motionWithPrompt,
        xPosts: xItems.length,
        igPosts: igItems.length,
      },
      motionSamples: motionItems.filter((m) => m.imgUrl || m.era === 'film').slice(0, 8),
      undated,
      months,
      topEngines: [...engineCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count })),
      topStyles: [...styleBuckets.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 10),
    }
    return summaryCache
  }

  function query({ modality = 'images', era = 'all', month = '', q = '', hasPrompt = false, page = 1, limit = 24 } = {}) {
    ensureLoaded()
    const cleanMod = String(modality ?? 'images').toLowerCase()
    const cleanQ = String(q ?? '').trim().toLowerCase()
    const cleanEra = String(publicArchiveClass(era) === 'early' ? early : publicArchiveClass(era) ?? 'all').toLowerCase()
    const cleanMonth = String(month ?? '').trim()
    const safeLimit = Math.max(1, Math.min(24, Number(limit) || 24))
    const safePage = Math.max(1, Number(page) || 1)

    if (cleanMod === 'motion' || cleanMod === 'films') {
      const matched = motionItems.filter((it) => {
        if (cleanMod === 'films' && it.era !== 'film') return false
        if (cleanEra === 'film' && it.era !== 'film') return false
        if (cleanEra === 'motion' && it.era !== 'motion') return false
        if (cleanMonth && it.month !== cleanMonth) return false
        if (hasPrompt && !it.prompt) return false
        if (cleanQ && !`${it.title ?? ''} ${it.prompt ?? ''} ${it.engine ?? ''}`.toLowerCase().includes(cleanQ)) return false
        return true
      })
      const total = matched.length
      const pages = Math.max(1, Math.ceil(total / safeLimit))
      const start = (safePage - 1) * safeLimit
      return { modality: cleanMod, total, page: safePage, pages, limit: safeLimit, items: matched.slice(start, start + safeLimit) }
    }

    if (cleanMod === 'x') {
      const matched = xItems.filter((it) => {
        if (cleanMonth && it.month !== cleanMonth) return false
        if (cleanQ && !`${it.text} ${it.postType}`.toLowerCase().includes(cleanQ)) return false
        return true
      })
      const total = matched.length
      const pages = Math.max(1, Math.ceil(total / safeLimit))
      const start = (safePage - 1) * safeLimit
      return { modality: 'x', total, page: safePage, pages, limit: safeLimit, items: matched.slice(start, start + safeLimit) }
    }

    if (cleanMod === 'instagram') {
      const matched = igItems.filter((it) => {
        if (cleanMonth && it.month !== cleanMonth) return false
        if (cleanQ && !it.text.toLowerCase().includes(cleanQ)) return false
        return true
      })
      const total = matched.length
      const pages = Math.max(1, Math.ceil(total / safeLimit))
      const start = (safePage - 1) * safeLimit
      return { modality: 'instagram', total, page: safePage, pages, limit: safeLimit, items: matched.slice(start, start + safeLimit) }
    }

    const matched = []
    for (const it of items) {
      if (cleanEra !== 'all') {
        if (cleanEra === 'studio-chat') {
          if (it.era !== 'studio' && it.era !== 'chat') continue
        } else if (it.era !== cleanEra) continue
      }
      if (cleanMonth && it.month !== cleanMonth) continue
      if (hasPrompt && !it.prompt) continue
      if (cleanQ) {
        const hay = `${it.prompt ?? ''} ${it.description ?? ''} ${it.style ?? ''} ${it.engine ?? ''} ${it.herNote ?? ''} ${it.manifesto?.headline ?? ''}`.toLowerCase()
        if (!hay.includes(cleanQ)) continue
      }
      matched.push(it)
    }

    const total = matched.length
    const pages = Math.max(1, Math.ceil(total / safeLimit))
    const start = (safePage - 1) * safeLimit
    const slice = matched.slice(start, start + safeLimit).map(({ canonicalUrl: _u, ...pub }) => pub)
    return { modality: 'images', total, page: safePage, pages, limit: safeLimit, items: slice }
  }

  async function readDiskImage(cacheId, filePath, { width = null } = {}) {
    if (!filePath || !existsSync(filePath)) return null
    const cacheKey = width ? `${cacheId}:w${width}` : cacheId
    const cached = imgBufCache.get(cacheKey)
    if (cached) return { ok: true, status: 200, ...cached, immutable: true }
    try {
      let buf = await readFile(filePath)
      let mime = sniffMime(buf, filePath)
      if (width && thumbs.available && mime !== 'image/svg+xml') {
        const resized = await thumbs.resizeFile(cacheId, filePath, width)
        if (resized && existsSync(resized.path)) {
          buf = await readFile(resized.path)
          mime = resized.mime || sniffMime(buf, resized.path)
        }
      }
      const res = { buf, mime, bytes: buf.length, immutable: true }
      if (imgBufCache.size >= maxImageCache) imgBufCache.delete(imgBufCache.keys().next().value)
      imgBufCache.set(cacheKey, res)
      return { ok: true, status: 200, ...res }
    } catch {
      return null
    }
  }

  async function readCasImageByHash(hash, { width = null } = {}) {
    ensureLoaded()
    const h = String(hash ?? '').trim().toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(h)) return { ok: false, status: 400, error: 'invalid sha256 hash' }
    const filePath = resolveCasFilePath(h)
    if (!filePath) return { ok: false, status: 404, error: 'cas asset not found' }
    const res = await readDiskImage(`cas:${h}`, filePath, { width })
    return res ?? { ok: false, status: 500, error: 'cas asset unreadable' }
  }

  function isKnownCasHash(hash) {
    ensureLoaded()
    const h = String(hash ?? '').trim().toLowerCase()
    return knownCasHashes.has(h)
  }

  function isBulkArchiveCasHash(hash) {
    ensureLoaded()
    const h = String(hash ?? '').trim().toLowerCase()
    return knownCasHashes.has(h) && !nonBulkCasHashes.has(h)
  }

  function isBulkArchiveImage(id) {
    ensureLoaded()
    const entry = byId.get(String(id ?? ''))
    if (!entry) return false
    return entry.era === 'chat' || entry.era === 'studio' || entry.era === early
  }

  async function fetchImageById(id, { width = null } = {}) {
    ensureLoaded()
    const entry = byId.get(String(id ?? ''))
    if (!entry) return { ok: false, status: 404, error: 'generation image not found' }
    const isBulkArchive = entry.era === 'chat' || entry.era === 'studio' || entry.era === early
    const reqWidth = Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : null
    const effectiveWidth = isBulkArchive ? (reqWidth ? Math.min(reqWidth, 512) : 512) : reqWidth
    const cacheKey = effectiveWidth ? `${entry.id}:w${effectiveWidth}` : entry.id
    const cached = imgBufCache.get(cacheKey)
    if (cached) return { ok: true, status: 200, ...cached }

    if (entry.casSha256) {
      const casFile = resolveCasFilePath(entry.casSha256)
      if (casFile) {
        const diskRes = await readDiskImage(entry.id, casFile, { width: effectiveWidth })
        if (diskRes) return diskRes
      }
    }

    if (entry.localFilePath && existsSync(entry.localFilePath)) {
      const diskRes = await readDiskImage(entry.id, entry.localFilePath, { width: effectiveWidth })
      if (diskRes) return diskRes
    }

    if (!entry.canonicalUrl || entry.canonicalUrl.startsWith('cas:')) {
      return { ok: false, status: 404, error: 'cas image file missing on disk' }
    }

    const fetchOne = async (targetUrl) => {
      if (!isHostAllowed(targetUrl)) throw new Error('disallowed host')
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12000)
      try {
        const up = await fetch(targetUrl, { signal: ctrl.signal })
        if (!up.ok) throw new Error(`http ${up.status}`)
        const mime = (up.headers.get('content-type') || 'image/jpeg').split(';')[0]
        if (!mime.startsWith('image/')) throw new Error('non-image')
        const buf = Buffer.from(await up.arrayBuffer())
        return { buf, mime, bytes: buf.length }
      } finally {
        clearTimeout(timer)
      }
    }

    const ipfsMatch = /\/ipfs\/([A-Za-z0-9]+)$/.exec(entry.canonicalUrl)
    const urls = ipfsMatch
      ? [
          `https://dweb.link/ipfs/${ipfsMatch[1]}`,
          `https://ipfs.io/ipfs/${ipfsMatch[1]}`,
          `https://w3s.link/ipfs/${ipfsMatch[1]}`,
          `https://cloudflare-ipfs.com/ipfs/${ipfsMatch[1]}`,
          entry.canonicalUrl,
        ]
      : [entry.canonicalUrl]

    try {
      let result = imgBufCache.get(entry.id)
      if (!result) {
        result = urls.length > 1 ? await Promise.any(urls.map(fetchOne)) : await fetchOne(urls[0])
        if (imgBufCache.size >= maxImageCache) imgBufCache.delete(imgBufCache.keys().next().value)
        imgBufCache.set(entry.id, result)
      }
      if (effectiveWidth && thumbs.available && result.mime !== 'image/svg+xml') {
        const resized = await thumbs.resizeBuffer(entry.id, result.buf, effectiveWidth)
        if (resized) {
          if (imgBufCache.size >= maxImageCache) imgBufCache.delete(imgBufCache.keys().next().value)
          imgBufCache.set(cacheKey, resized)
          return { ok: true, status: 200, ...resized }
        }
      }
      return { ok: true, status: 200, ...result }
    } catch {
      return { ok: false, status: 502, error: 'upstream image unavailable' }
    }
  }

  function getEntityById(id) {
    ensureLoaded()
    const key = String(id ?? '')
    const img = byId.get(key)
    if (img && img.era) {
      const { canonicalUrl: _u, ...pub } = img
      return { kind: 'generation', ...pub }
    }
    const mot = motionItems.find((m) => m.id === key)
    if (mot) {
      const { sourceStillUrl: _s, ...pubMot } = mot
      return { kind: 'motion', ...pubMot }
    }
    const xp = xItems.find((x) => x.id === key)
    if (xp) return { kind: 'x-post', ...xp }
    const ig = igItems.find((x) => x.id === key)
    if (ig) return { kind: 'ig-post', ...ig }
    return null
  }

  function getLineage({ id = '', edition = null } = {}) {
    ensureLoaded()
    const derivedFrom = []
    const derivedInto = []
    const siblingPosts = []

    const edNum = edition != null
      ? Number(edition)
      : (/^manifesto-(\d+)$/i.exec(String(id))?.[1] ? Number(/^manifesto-(\d+)$/i.exec(String(id))[1]) : null)

    if (edNum != null) {
      const man = manifestoByEdition.get(edNum)
      if (man) {
        derivedFrom.push({ kind: 'generation', id: man.id, rel: 'manifesto-image', date: man.date, imgUrl: man.thumbUrl, fullImgUrl: man.imgUrl, prompt: man.prompt, promptSource: man.promptSource })
      }
      for (const xp of xByEdition.get(edNum) ?? []) {
        siblingPosts.push({ kind: 'x-post', id: xp.id, rel: 'published-on-x', date: xp.date, text: xp.text, externalUrl: xp.externalUrl })
      }
    }

    const img = byId.get(String(id))
    if (img) {
      if (img.canonicalUrl) {
        for (const mot of motionBySourceStill.get(img.canonicalUrl) ?? []) {
          derivedInto.push({ kind: 'motion', id: mot.id, rel: 'animated-from-still', date: mot.date, title: mot.title, prompt: mot.prompt, videoUrl: mot.videoUrl, imgUrl: mot.imgUrl })
        }
      }
      if (img.manifesto?.edition != null && edNum == null) {
        const mEd = Number(img.manifesto.edition)
        derivedInto.push({ kind: 'text', id: `manifesto-${mEd}`, rel: 'illustrates-manifesto', date: img.date, title: img.manifesto.headline ?? `Manifesto #${mEd}` })
        for (const xp of xByEdition.get(mEd) ?? []) {
          siblingPosts.push({ kind: 'x-post', id: xp.id, rel: 'published-on-x', date: xp.date, text: xp.text, externalUrl: xp.externalUrl })
        }
      }
    }

    const xpMatch = xItems.find((x) => x.id === String(id))
    if (xpMatch?.editionNumber != null && edNum == null) {
      const mEd = Number(xpMatch.editionNumber)
      derivedFrom.push({ kind: 'text', id: `manifesto-${mEd}`, rel: 'publishes-manifesto', date: xpMatch.date, title: `Manifesto #${mEd}` })
      const man = manifestoByEdition.get(mEd)
      if (man) {
        derivedFrom.push({ kind: 'generation', id: man.id, rel: 'manifesto-image', date: man.date, imgUrl: man.thumbUrl, fullImgUrl: man.imgUrl, prompt: man.prompt, promptSource: man.promptSource })
      }
    }

    const mot = motionItems.find((m) => m.id === String(id))
    if (mot?.sourceStillGenId) {
      const srcImg = byId.get(mot.sourceStillGenId)
      if (srcImg) {
        derivedFrom.push({ kind: 'generation', id: srcImg.id, rel: 'source-still', date: srcImg.date, imgUrl: srcImg.thumbUrl, fullImgUrl: srcImg.imgUrl, prompt: srcImg.prompt })
      }
    }

    return { id, derivedFrom, derivedInto, siblingPosts }
  }

  async function fetchMediaById(id, { rangeHeader = null, signal = null } = {}) {
    ensureLoaded()
    const cleanId = String(id ?? '')
    if (isCrossingOrExcludedWork({ id: cleanId })) {
      return { ok: false, status: 404, error: 'media item not found' }
    }
    const entry = mediaById.get(cleanId)
    if (!entry || !isHostAllowed(entry.url)) return { ok: false, status: 404, error: 'media item not found' }
    try {
      const headers = rangeHeader ? { Range: rangeHeader } : {}
      const up = await fetch(entry.url, { headers, ...(signal ? { signal } : {}) })
      if (!up.ok && up.status !== 206) return { ok: false, status: up.status, error: 'upstream media unavailable' }
      const mime = (up.headers.get('content-type') || entry.fallbackMime).split(';')[0]
      return {
        ok: true,
        status: up.status,
        body: up.body,
        mime,
        contentLength: up.headers.get('content-length'),
        contentRange: up.headers.get('content-range'),
        acceptRanges: up.headers.get('accept-ranges') || 'bytes',
      }
    } catch {
      return { ok: false, status: 502, error: 'upstream media fetch error' }
    }
  }

  // Reject a stale selection before exposing any of the index, even to a direct lookup.
  if (release?.images || release?.samples) {
    ensureLoaded()
    if (release.images && items.length !== release.images.size) throw new Error('Unavailable public image')
    if (release.samples) {
      if (!indexPath) throw new Error('Unavailable public sample')
      getSummary()
    }
  }

  return {
    available: Boolean(indexPath),
    publicOnly: Boolean(publicOnly),
    lookupManifestoMedia,
    lookupFilmMedia,
    registerAsset,
    registerVideo,
    isKnownCasHash,
    isBulkArchiveCasHash,
    isBulkArchiveImage,
    readCasImageByHash,
    getSummary,
    query,
    fetchImageById,
    fetchMediaById,
    getEntityById,
    getLineage,
  }
}
