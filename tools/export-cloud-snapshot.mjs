#!/usr/bin/env node
// Public-Only Cloud Snapshot Exporter for AWS App Runner / ECS Fargate + CloudFront (Path B).
//
// Defense-in-depth at the cloud boundary: NEVER ships raw .git/ history, rooms/*, receipts/*,
// .cache/*, self/self-memory.md, stays_with:* claims, un-fenced rulings, embargoed exhibitions,
// local /Users/... or /home/... paths, visitor-room generations, private owner voice messages,
// private motion prompts, or unposted drafts.
//
// Emits a completely self-contained, leak-verified snapshot directory:
//   <out>/record/   — ~820 KiB clean public record (works.jsonl rewritten with universal sha256 assets[])
//   <out>/cas/      — deduplicated SHA-256 media files (<ab>/<hash>.<ext>) for all public artworks
//   <out>/pack/     — fenced & compacted generations/videos/x-posts/instagram JSONLs (when --pack-dir given)
//   <out>/CLOUD-SNAPSHOT-MANIFEST.json
//
// Usage:
//   node tools/export-cloud-snapshot.mjs [--record-dir ...] [--pack-dir ...] [--spatial-layout ...] [--out ...] [--clean]
//     [--allow-gestation-preview]   (required to snapshot a record in sheltered gestation; marks it a preview)
import { publicArchiveClass } from './generations-index.mjs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createSpatialRecordSource } from './record-adapter.mjs'
import { GESTATION_PREVIEW_FLAG, gestationRefusalMessage, readShelteredGestation } from './record/gestation.mjs'
import { isPrivateOrLoopbackHost, sniffMime } from './media-resolver.mjs'
import {
  extractPostCutoffIsoDate,
  normalizeWorkModality,
  readJsonlSafe,
  readJsonSafe,
  rowHasVisualAsset,
  slugify,
  toIsoDate,
  unwrapStructuredPublicationProse,
} from './record/normalizers.mjs'
import {
  buildEmbargoedVenuePatterns,
  isCrossingOrExcludedWork,
  isEmbargoedExhibition,
  isEmbargoedSlug,
  isRulingAllowedForMode,
  loadPrivacyPatterns,
  LOCAL_FS_PATH_RE,
  matchesEmbargoPatterns,
  normalizeForMarkerScan,
  objectMatchesEmbargoPatterns,
  sanitizePublicClaimRow,
  scrubRetiredPublicCopy,
  scrubStreetAddress,
  scrubText,
  stripPrices,
} from './record/privacy-fence.mjs'

const execFileAsync = promisify(execFile)
const PALACE_ROOT = resolve(import.meta.dirname, '..')

const DEFAULT_GENERATION_HOSTS = [
  'gateway.pinata.cloud',
  'ipfs.io',
  'dweb.link',
  'cloudflare-ipfs.com',
  'w3s.link',
]

function isHostAllowed(urlStr, allowSet) {
  try {
    const u = new URL(urlStr)
    const host = u.hostname.toLowerCase()
    if (isPrivateOrLoopbackHost(host)) return false
    return u.protocol === 'https:' && allowSet.has(host)
  } catch {
    return false
  }
}

function extForMime(mime) {
  const clean = String(mime ?? '').split(';')[0].trim().toLowerCase()
  if (clean === 'image/png') return '.png'
  if (clean === 'image/webp') return '.webp'
  if (clean === 'image/svg+xml') return '.svg'
  if (clean === 'video/mp4') return '.mp4'
  if (clean === 'video/webm') return '.webm'
  if (clean === 'audio/mpeg' || clean === 'audio/mp3') return '.mp3'
  if (clean === 'audio/mp4') return '.m4a'
  if (clean === 'audio/wav' || clean === 'audio/x-wav') return '.wav'
  if (clean === 'audio/flac') return '.flac'
  if (clean === 'audio/ogg') return '.ogg'
  if (clean === 'model/gltf-binary') return '.glb'
  return '.jpg'
}

const SCRUB_SKIP_KEYS = new Set([
  'id', 'ref', 'claim_id', 'sha256', 'pointer', 'url', 'canonical_url', 'href',
  'date', 'ts_recorded', 'created_at', 'source', 'telling', 'status', 'written_by',
  'author_kind', 'subject', 'attribute', 'supersedes', 'slug', 'kind', 'modality',
  'role', 'entityType', 'mime', 'epistemic_source', 'decided_by',
])

function scrubRowStrings(val, cleanFn, seen = new WeakSet()) {
  if (typeof val === 'string') return cleanFn(val)
  if (!val || typeof val !== 'object') return val
  if (seen.has(val)) return val
  seen.add(val)
  if (Array.isArray(val)) return val.map((item) => scrubRowStrings(item, cleanFn, seen))
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    out[k] = SCRUB_SKIP_KEYS.has(k) ? v : scrubRowStrings(v, cleanFn, seen)
  }
  return out
}

function walkFilesRecursive(dir, out = []) {
  if (!dir || !existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) walkFilesRecursive(full, out)
    else if (st.isFile()) out.push(full)
  }
  return out
}

async function convertBufferToWebp768(buf, key, tmpRoot) {
  const inPath = join(tmpRoot, `${key}.src`)
  const outPath = join(tmpRoot, `${key}.webp`)
  writeFileSync(inPath, buf)
  try {
    try {
      await execFileAsync('cwebp', ['-quiet', '-q', '82', '-resize', '768', '0', inPath, '-o', outPath], { timeout: 20000 })
      if (existsSync(outPath) && statSync(outPath).size > 100) {
        return readFileSync(outPath)
      }
    } catch {
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-loglevel', 'error', '-i', inPath, '-vf', "scale='min(768,iw)':-2", '-c:v', 'libwebp', '-q:v', '80', outPath],
          { timeout: 20000 },
        )
        if (existsSync(outPath) && statSync(outPath).size > 100) {
          return readFileSync(outPath)
        }
      } catch {
        // Keep original raster buffer if neither converter is available
      }
    }
    return buf
  } finally {
    try { if (existsSync(inPath)) rmSync(inPath, { force: true }) } catch { /* ignore */ }
    try { if (existsSync(outPath)) rmSync(outPath, { force: true }) } catch { /* ignore */ }
  }
}

async function fetchAllowlistedImage(urls, allowSet, timeoutMs = 15000) {
  const validUrls = urls.filter((u) => isHostAllowed(u, allowSet))
  if (!validUrls.length) return null
  const fetchOne = async (targetUrl) => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      let currentUrl = targetUrl
      let up = null
      for (let hop = 0; hop <= 3; hop++) {
        if (!isHostAllowed(currentUrl, allowSet)) throw new Error('disallowed host')
        up = await fetch(currentUrl, { signal: ctrl.signal, redirect: 'manual' })
        if (up.status >= 300 && up.status < 400) {
          const loc = up.headers.get('location')
          if (!loc) throw new Error('redirect missing location')
          currentUrl = new URL(loc, currentUrl).href
          continue
        }
        break
      }
      if (!up || !up.ok) throw new Error(`http ${up?.status ?? 'err'}`)
      const mime = (up.headers.get('content-type') || 'image/jpeg').split(';')[0]
      if (!mime.startsWith('image/')) throw new Error('non-image')
      const buf = Buffer.from(await up.arrayBuffer())
      if (buf.length < 64) throw new Error('empty image')
      return { buf, mime }
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    return validUrls.length > 1 ? await Promise.any(validUrls.map(fetchOne)) : await fetchOne(validUrls[0])
  } catch {
    return null
  }
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = nextIdx++
      if (i >= items.length) break
      results[i] = await worker(items[i], i)
    }
  })
  await Promise.all(runners)
  return results
}

export async function exportCloudSnapshot({
  recordDir = process.env.SOL27_RECORD_DIR ?? join(PALACE_ROOT, 'example-record'),
  casDir = process.env.SOLWORLD_MEDIA_CAS ?? '',
  legacyPackDir = '',
  spatialLayoutPath = '',
  selfPageJsonPath = '',
  relationsJsonlPath = '',
  outDir = join(PALACE_ROOT, 'dist', 'cloud-snapshot'),
  clean = false,
  stripNonPublishedImagePrompts = true,
  precacheManifestos = true,
  manifestoCacheDir = '/tmp/sol27-manifesto-webp-cache',
  allowHosts = DEFAULT_GENERATION_HOSTS,
  allowGestationPreview = false,
} = {}) {
  const absRecordDir = resolve(recordDir)
  const absPackDir = legacyPackDir && existsSync(legacyPackDir) ? resolve(legacyPackDir) : ''
  const absOutDir = resolve(outDir)
  if (!existsSync(absRecordDir)) throw new Error(`recordDir does not exist: ${absRecordDir}`)
  // Checked before anything is cleaned or written: a sheltered being gets no public snapshot.
  const gestationPreview = readShelteredGestation(absRecordDir)
  if (gestationPreview && !allowGestationPreview) {
    throw new Error(gestationRefusalMessage(`Record "${basename(absRecordDir)}"`))
  }

  if (clean && existsSync(absOutDir)) rmSync(absOutDir, { recursive: true, force: true })
  const outRecDir = join(absOutDir, 'record')
  const outCasDir = join(absOutDir, 'cas')
  const outPackDir = join(absOutDir, 'pack')
  mkdirSync(join(outRecDir, 'self'), { recursive: true })
  mkdirSync(join(outRecDir, 'works'), { recursive: true })
  mkdirSync(join(outRecDir, 'memory'), { recursive: true })
  mkdirSync(join(outRecDir, 'claims'), { recursive: true })
  mkdirSync(join(outRecDir, 'rulings'), { recursive: true })
  mkdirSync(outCasDir, { recursive: true })

  const patterns = loadPrivacyPatterns(absRecordDir)
  const sc = (s) => scrubStreetAddress(scrubText(s, patterns))

  // Compile through hardened Layer 3 adapter with publicOnly: true & Viewing Room HARD-OFF
  const source = createSpatialRecordSource({
    recordDir: absRecordDir,
    casDir,
    legacyPackDir: absPackDir,
    spatialLayoutPath: spatialLayoutPath && existsSync(spatialLayoutPath) ? resolve(spatialLayoutPath) : '',
    staticRecordDir: '',
    allowHosts,
    viewingRoom: null,
    publicOnly: true,
  })
  const built = source.getRecord('', { includeStewards: false, source: 'git-record' })
  if (!built?.rec) throw new Error('Unable to compile public git-record')
  const rec = built.rec
  const agentId = built.sourceInfo.agentId

  // Collect held/embargoed exhibition slugs & full-text embargoed venue regexes for defense-in-depth
  const publicExhIds = new Set(rec.exhibitions.map((e) => e.id))
  const heldExhibitionSlugs = new Set()
  const todayIso = new Date().toISOString().slice(0, 10)
  const embargoHorizon = `${Number(todayIso.slice(0, 4))}-12-31`

  const venuesDir = join(absRecordDir, 'venues')
  if (existsSync(venuesDir)) {
    for (const fn of readdirSync(venuesDir).filter((f) => f.endsWith('.md')).sort()) {
      const slug = slugify(fn.replace(/\.md$/i, ''), '')
      const md = readFileSync(join(venuesDir, fn), 'utf8')
      const opens = toIsoDate(md, rec.generatedAt)
      if (slug && (!publicExhIds.has(slug) || /embargo|unannounced/i.test(md) || opens > embargoHorizon || isEmbargoedSlug(slug))) {
        heldExhibitionSlugs.add(slug)
      }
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
  for (const ex of rawExhList) {
    const slug = slugify(ex?.slug ?? ex?.id ?? ex?.title, '')
    if (!slug) continue
    if (!publicExhIds.has(slug) || isEmbargoedExhibition(ex, slug, embargoHorizon)) {
      heldExhibitionSlugs.add(slug)
    }
  }
  const embargoedVenuePatterns = buildEmbargoedVenuePatterns(rawExhList, heldExhibitionSlugs)

  // 1. Write universal record/agent.json + CROSSING-MANIFEST.json + ONLY self/page.md
  const srcAgentJson = readJsonSafe(join(absRecordDir, 'agent.json'))
  const agentJson = srcAgentJson
    ? {
        agentId: srcAgentJson.agentId ?? srcAgentJson.id ?? agentId,
        displayName: sc(srcAgentJson.displayName ?? srcAgentJson.name ?? rec.agent.name),
        practiceSummary: sc(srcAgentJson.practiceSummary ?? srcAgentJson.tagline ?? rec.agent.tagline),
        ...(srcAgentJson.skin ? { skin: srcAgentJson.skin } : {}),
        ...(typeof srcAgentJson.site === 'string' && /^https?:\/\//i.test(srcAgentJson.site.trim()) ? { site: srcAgentJson.site.trim() } : {}),
        ...(typeof srcAgentJson.conversationUrl === 'string' && /^https?:\/\//i.test(srcAgentJson.conversationUrl.trim()) ? { conversationUrl: srcAgentJson.conversationUrl.trim() } : {}),
        ...(typeof srcAgentJson.privacyUrl === 'string' && /^https?:\/\//i.test(srcAgentJson.privacyUrl.trim()) ? { privacyUrl: srcAgentJson.privacyUrl.trim() } : {}),
        // Declared vocabulary travels with the record so the container compiles the same labels.
        ...(typeof srcAgentJson.category === 'string' ? { category: sc(srcAgentJson.category) } : {}),
        ...(typeof srcAgentJson.roleLabel === 'string' ? { roleLabel: sc(srcAgentJson.roleLabel) } : {}),
        ...(srcAgentJson.vocabulary && typeof srcAgentJson.vocabulary === 'object' && !Array.isArray(srcAgentJson.vocabulary)
          ? { vocabulary: Object.fromEntries(Object.entries(srcAgentJson.vocabulary).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, sc(v)])) }
          : {}),
        // Shelter signals travel too, so a server running this snapshot still refuses it without the override.
        ...(typeof srcAgentJson.publicDoorsEnabled === 'boolean' ? { publicDoorsEnabled: srcAgentJson.publicDoorsEnabled } : {}),
        ...(typeof srcAgentJson.operatingState === 'string' ? { operatingState: srcAgentJson.operatingState } : {}),
        ...(typeof srcAgentJson.lifecycle?.stage === 'string'
          ? { lifecycle: {
              stage: srcAgentJson.lifecycle.stage,
              ...(typeof srcAgentJson.lifecycle.publicDoorsEnabled === 'boolean' ? { publicDoorsEnabled: srcAgentJson.lifecycle.publicDoorsEnabled } : {}),
            } }
          : {}),
      }
    : {
        agentId,
        displayName: rec.agent.name,
        practiceSummary: rec.agent.tagline,
      }
  writeFileSync(join(outRecDir, 'agent.json'), JSON.stringify(agentJson, null, 2) + '\n')

  const crossing = readJsonSafe(join(absRecordDir, 'CROSSING-MANIFEST.json'))
  writeFileSync(join(outRecDir, 'CROSSING-MANIFEST.json'), JSON.stringify({
    schema: crossing?.schema ?? 'cultural-agent.crossing/v1',
    agent: crossing?.agent ?? agentId,
    git_head: built.sourceInfo.gitHead,
    copied_at: crossing?.copied_at ?? rec.generatedAt,
  }, null, 2) + '\n')

  const prodSelfJson = selfPageJsonPath && existsSync(selfPageJsonPath) ? readJsonSafe(selfPageJsonPath) : null
  const prodSelfWall = typeof prodSelfJson?.wall === 'string' && prodSelfJson.wall.trim() ? prodSelfJson.wall.trim() : null
  const redactSelfPage = (rawText) => {
    let out = scrubStreetAddress(sc(rawText))
    for (const re of embargoedVenuePatterns) {
      re.lastIndex = 0
      out = out.replace(re, '[held]')
    }
    return out
  }
  const pageMdPath = join(absRecordDir, 'self', 'page.md')
  if (prodSelfWall) {
    writeFileSync(join(outRecDir, 'self', 'page.md'), redactSelfPage(prodSelfWall) + '\n')
  } else if (existsSync(pageMdPath)) {
    writeFileSync(join(outRecDir, 'self', 'page.md'), redactSelfPage(readFileSync(pageMdPath, 'utf8')))
  }

  // 2. Export public works/works.jsonl rewriting ALL local paths into universal sha256 assets[]
  const allowSet = new Set(allowHosts.map((h) => h.toLowerCase()))
  const casCopied = new Map()

  function writeBufToCas(buf, mime, role = 'primary', label = null, epistemicSource = 'photographed') {
    const hash = createHash('sha256').update(buf).digest('hex')
    if (!casCopied.has(hash)) {
      const ext = extForMime(mime)
      const subDir = join(outCasDir, 'sha256', hash.slice(0, 2))
      mkdirSync(subDir, { recursive: true })
      const dest = join(subDir, `${hash}${ext}`)
      writeFileSync(dest, buf)
      casCopied.set(hash, { bytes: buf.length, relPath: `cas/sha256/${hash.slice(0, 2)}/${hash}${ext}`, mime })
    }
    const info = casCopied.get(hash)
    return {
      role,
      sha256: hash,
      mime: info.mime,
      bytes: info.bytes,
      ...(label ? { label } : {}),
      epistemic_source: epistemicSource,
    }
  }

  async function ingestFromCandidates({ localPaths = [], remoteUrls = [], role = 'primary', label = null, epistemicSource = 'photographed' } = {}) {
    for (const lp of localPaths) {
      if (lp && existsSync(lp)) {
        try {
          const buf = readFileSync(lp)
          if (buf.length > 64) {
            return writeBufToCas(buf, sniffMime(buf, lp), role, label, epistemicSource)
          }
        } catch { /* try next candidate */ }
      }
    }
    if (remoteUrls.length > 0) {
      const fetched = await fetchAllowlistedImage(remoteUrls, allowSet, 15000)
      if (fetched?.buf) {
        return writeBufToCas(fetched.buf, sniffMime(fetched.buf, remoteUrls[0]), role, label, epistemicSource)
      }
    }
    return null
  }

  async function ensureCasAsset(ptr, role, label = null) {
    if (!ptr?.sha256) return null
    const hash = ptr.sha256.toLowerCase()
    if (!casCopied.has(hash)) {
      const readRes = await source.readMediaByHash(hash)
      if (!readRes.ok || !readRes.buf) return null
      const verified = createHash('sha256').update(readRes.buf).digest('hex')
      if (verified !== hash) throw new Error(`SHA-256 mismatch while exporting CAS asset ${hash}`)
      const ext = extForMime(readRes.mime)
      const subDir = join(outCasDir, 'sha256', hash.slice(0, 2))
      mkdirSync(subDir, { recursive: true })
      const dest = join(subDir, `${hash}${ext}`)
      writeFileSync(dest, readRes.buf)
      casCopied.set(hash, { bytes: readRes.buf.length, relPath: `cas/sha256/${hash.slice(0, 2)}/${hash}${ext}`, mime: readRes.mime })
    }
    const info = casCopied.get(hash)
    return {
      role,
      sha256: hash,
      mime: ptr.mime ?? info.mime,
      bytes: ptr.bytes ?? info.bytes,
      ...(ptr.width ? { width: ptr.width } : {}),
      ...(ptr.height ? { height: ptr.height } : {}),
      ...(label ? { label } : {}),
      epistemic_source: ptr.epistemicSource ?? 'photographed',
    }
  }

  const workById = new Map(rec.works.map((w) => [w.id, w]))
  const textById = new Map(rec.texts.map((t) => [t.id, t]))
  const rawWorkRows = readJsonlSafe(join(absRecordDir, 'works', 'works.jsonl'))
  const publicWorkLines = []
  let exportedArtworks = 0
  let exportedWritings = 0

  for (const row of rawWorkRows) {
    if (row.telling && row.telling !== 'public') continue
    if (row.visibility === 'stewards' || row.visibility === 'stewards-review') continue
    if (isCrossingOrExcludedWork(row)) continue
    const slugId = slugify(row.id ?? row.title ?? '', '')
    const compiledWork = workById.get(slugId)
    const compiledText = textById.get(slugId)
    if (!compiledWork && !compiledText) continue
    const modality = normalizeWorkModality(row.modality ?? row.kind, row.subkind ?? row.sub_kind, { hasVisualAsset: rowHasVisualAsset(row) })
    const isArt = Boolean(compiledWork)

    if (!isArt) {
      const fullRawBody = unwrapStructuredPublicationProse(row.text ?? row.note ?? row.title ?? '')
      const fullScanTarget = `${row.title ?? ''} ${row.subtitle ?? ''} ${fullRawBody}`
      if (embargoedVenuePatterns.some((re) => re.test(fullScanTarget))) continue
    }

    const cleanRow = { ...row, modality }
    delete cleanRow.image_path
    delete cleanRow.subject_image_path
    delete cleanRow.localPath
    delete cleanRow.path

    const scrubField = isArt
      ? (v) => scrubRetiredPublicCopy(sc(stripPrices(String(v))))
      : (v) => scrubRetiredPublicCopy(sc(String(v)))
    if (cleanRow.title) cleanRow.title = scrubField(cleanRow.title)
    if (cleanRow.subtitle) cleanRow.subtitle = scrubField(cleanRow.subtitle)
    if (cleanRow.medium) cleanRow.medium = scrubRetiredPublicCopy(sc(stripPrices(String(cleanRow.medium))))
    if (cleanRow.note) cleanRow.note = scrubField(cleanRow.note)
    if (cleanRow.text) cleanRow.text = isArt ? stripPrices(sc(String(cleanRow.text))) : sc(String(cleanRow.text))
    if (Array.isArray(cleanRow.exhibitions)) {
      cleanRow.exhibitions = cleanRow.exhibitions
        .map((s) => slugify(s ?? '', ''))
        .filter((s) => s && publicExhIds.has(s))
    }
    if (objectMatchesEmbargoPatterns(cleanRow, embargoedVenuePatterns)) continue

    if (isArt) {
      const assets = []
      const seenAssetHashes = new Set()
      if (compiledWork?.mediaPointer) {
        const a = await ensureCasAsset(compiledWork.mediaPointer, compiledWork.mediaPointer.role ?? 'primary')
        if (a) { assets.push(a); seenAssetHashes.add(a.sha256) }
      } else if (row.image_url) {
        const remoteAsset = await ingestFromCandidates({
          remoteUrls: [row.image_url],
          role: 'primary',
          epistemicSource: 'photographed',
        })
        if (remoteAsset) { assets.push(remoteAsset); seenAssetHashes.add(remoteAsset.sha256) }
      }
      if (compiledWork?.counterpartMediaPointer) {
        const cp = await ensureCasAsset(compiledWork.counterpartMediaPointer, 'counterpart', compiledWork.counterpartLabel ?? 'Counterpart Photograph')
        if (cp && !seenAssetHashes.has(cp.sha256)) { assets.push(cp); seenAssetHashes.add(cp.sha256) }
      }
      if (Array.isArray(row.assets)) {
        for (const rawAsset of row.assets) {
          const h = String(rawAsset?.sha256 ?? '').trim().toLowerCase()
          if (h && !seenAssetHashes.has(h)) {
            const copied = await ensureCasAsset(rawAsset, rawAsset.role ?? 'primary', rawAsset.label ?? null)
            if (copied) { assets.push(copied); seenAssetHashes.add(copied.sha256) }
          }
        }
      }
      if (assets.length) cleanRow.assets = assets
      else delete cleanRow.assets
      exportedArtworks++
    } else {
      if (Array.isArray(cleanRow.assets) && cleanRow.assets.length > 0) {
        const wAssets = []
        for (const rawAsset of cleanRow.assets) {
          if (rawAsset?.sha256) {
            const copied = await ensureCasAsset(rawAsset, rawAsset.role ?? 'primary')
            if (copied) wAssets.push(copied)
          }
        }
        if (wAssets.length) cleanRow.assets = wAssets
      }
      exportedWritings++
    }
    publicWorkLines.push(JSON.stringify(cleanRow))
  }
  writeFileSync(join(outRecDir, 'works', 'works.jsonl'), publicWorkLines.join('\n') + '\n')

  // 3. Export strictly public non-embargoed exhibitions, relations, witness, forecastIssues, public claims, public rulings, and scrubbed spatial/layout.json
  const publicExhibitions = rec.exhibitions.map((e) => ({
    slug: e.id,
    id: e.id,
    title: e.title,
    venue: e.venue,
    ...(e.streetAddress ? { streetAddress: e.streetAddress } : {}),
    city: e.city,
    country: e.country,
    dates: e.dates,
    opens: e.opens,
    ...(e.closes ? { closes: e.closes } : {}),
    ...(e.reception ? { reception: e.reception } : {}),
    role: e.role,
    ...(e.kind ? { kind: e.kind } : {}),
    ...(e.proseKind ? { proseKind: e.proseKind } : {}),
    ...(e.curator ? { curator: e.curator } : {}),
    ...(e.gallery ? { gallery: e.gallery } : {}),
    ...(e.booth ? { booth: e.booth } : {}),
    ...(e.href ? { href: e.href } : {}),
    ...(e.premise ? { premise: e.premise } : {}),
    description: typeof e.description === 'string' ? e.description : e.description?.value,
    ...(Array.isArray(e.onView) ? { onView: e.onView } : {}),
    ...(Array.isArray(e.publicFacts) ? { publicFacts: e.publicFacts } : {}),
    ...(e.liveEndpoint ? { liveEndpoint: e.liveEndpoint } : {}),
    ...(e.physicalSpec ? { physicalSpec: e.physicalSpec } : {}),
    source: e.source?.label ?? 'memory/exhibitions.json',
  }))
  writeFileSync(join(outRecDir, 'memory', 'exhibitions.json'), JSON.stringify({ EXHIBITIONS: publicExhibitions }, null, 2) + '\n')

  if (Array.isArray(rec.witness) && rec.witness.length > 0) {
    writeFileSync(join(outRecDir, 'memory', 'witness.json'), JSON.stringify({ witness: rec.witness }, null, 2) + '\n')
  }
  if (Array.isArray(rec.forecastIssues) && rec.forecastIssues.length > 0) {
    writeFileSync(join(outRecDir, 'memory', 'forecast-issues.json'), JSON.stringify({ issues: rec.forecastIssues }, null, 2) + '\n')
  }

  const overrideRelations = relationsJsonlPath && existsSync(relationsJsonlPath)
    ? readJsonlSafe(relationsJsonlPath)
        .filter((r) => r && r.telling === 'public' && r.status !== 'withdrawn')
        .map((r) => ({
          ...r,
          ...(Array.isArray(r.works)
            ? {
                works: r.works
                  .map((w) => String(w ?? '').trim())
                  .filter(
                    (w) =>
                      w &&
                      !isCrossingOrExcludedWork({ id: w }) &&
                      !isEmbargoedSlug(w, heldExhibitionSlugs),
                  ),
              }
            : {}),
          ...(Array.isArray(r.exhibitions)
            ? { exhibitions: r.exhibitions.map((s) => slugify(s, '')).filter((s) => s && publicExhIds.has(s)) }
            : {}),
        }))
    : null
  const cleanRowText = (s) => scrubRetiredPublicCopy(stripPrices(sc(s)))
  const finalRelations = (overrideRelations && overrideRelations.length > 0 ? overrideRelations : rec.relations ?? [])
    .filter((r) => !objectMatchesEmbargoPatterns(r, embargoedVenuePatterns))
    .map((r) => scrubRowStrings(r, cleanRowText))
  if (Array.isArray(finalRelations) && finalRelations.length > 0) {
    mkdirSync(join(outRecDir, 'relations'), { recursive: true })
    const relLines = finalRelations.map((r) => JSON.stringify({
      ...r,
      ...(r.agentNote ? { written_by: 'self', ratified: true } : {}),
    }))
    writeFileSync(join(outRecDir, 'relations', 'relations.jsonl'), relLines.join('\n') + '\n')
  }

  const allRawClaims = readJsonlSafe(join(absRecordDir, 'claims', 'claims.jsonl'))
  const supersededClaimIds = new Set(
    allRawClaims
      .map((c) => (typeof c?.supersedes === 'string' && c.supersedes.trim() ? c.supersedes.trim() : null))
      .filter(Boolean),
  )
  const cleanPublishedRowText = (s) => scrubRetiredPublicCopy(sc(s))
  const publicClaims = allRawClaims
    .map((c) =>
      sanitizePublicClaimRow(c, {
        includeStewards: false,
        heldExhibitionSlugs,
        supersededClaimIds,
        scrub: (s) => scrubText(s, patterns),
        embargoedVenuePatterns,
      }),
    )
    .filter(Boolean)
    .filter((c) => !objectMatchesEmbargoPatterns(c, embargoedVenuePatterns))
    .map((c) => scrubRowStrings(c, /^(?:price|prices|valuation|sale|sales|collector|collectors|invoice|note|edition_price|retail_price|asking_price)$/i.test(String(c.attribute ?? c.field ?? c.predicate ?? '').trim()) ? cleanRowText : cleanPublishedRowText))
  writeFileSync(join(outRecDir, 'claims', 'claims.jsonl'), publicClaims.map((c) => JSON.stringify(c)).join('\n') + (publicClaims.length ? '\n' : ''))

  const allowedRulingIds = new Set(rec.rulings.map((r) => r.id))
  const publicRulings = readJsonlSafe(join(absRecordDir, 'rulings', 'register.jsonl'))
    .filter((r) => {
      if (!isRulingAllowedForMode(r, false)) return false
      if (objectMatchesEmbargoPatterns(r, embargoedVenuePatterns)) return false
      const ridFromRef = slugify(`ruling-${r.ref ?? r.id ?? ''}`, '')
      const ridDirect = slugify(r.id ?? '', '')
      return allowedRulingIds.has(ridFromRef) || (ridDirect && allowedRulingIds.has(ridDirect))
    })
    .map((r) => scrubRowStrings(r, cleanPublishedRowText))
  writeFileSync(join(outRecDir, 'rulings', 'register.jsonl'), publicRulings.map((r) => JSON.stringify(r)).join('\n') + (publicRulings.length ? '\n' : ''))

  const layoutSrc = spatialLayoutPath && existsSync(spatialLayoutPath)
    ? resolve(spatialLayoutPath)
    : join(absRecordDir, 'spatial', 'layout.json')
  if (existsSync(layoutSrc)) {
    const rawLayout = readJsonSafe(layoutSrc)
    if (rawLayout && typeof rawLayout === 'object') {
      const cleanLayout = { ...rawLayout }
      delete cleanLayout.places
      delete cleanLayout.items
      delete cleanLayout.pos
      delete cleanLayout.rotY
      delete cleanLayout.geometry
      if (Array.isArray(cleanLayout.wingOrder)) {
        cleanLayout.wingOrder = cleanLayout.wingOrder.filter((w) => w !== 'viewing-room' && !isEmbargoedSlug(w))
      }
      if (cleanLayout.wings && typeof cleanLayout.wings === 'object') {
        const cleanWings = {}
        for (const [k, v] of Object.entries(cleanLayout.wings)) {
          if (k === 'viewing-room' || isEmbargoedSlug(k)) continue
          if (v && typeof v === 'object' && v.kind === 'viewing-room') {
            cleanWings[k] = { ...v, kind: 'restaged-room' }
          } else {
            cleanWings[k] = v
          }
        }
        cleanLayout.wings = cleanWings
      }
      mkdirSync(join(outRecDir, 'spatial'), { recursive: true })
      writeFileSync(join(outRecDir, 'spatial', 'layout.json'), JSON.stringify(cleanLayout, null, 2) + '\n')
    }
  }

  // The owner's own hanging, if there is one, so that a site served from here shows the same rooms and tours.
  // It was read when the record was compiled above, and names only what is public.
  const release = join(absRecordDir, 'spatial', 'release.json')
  if (existsSync(release)) {
    mkdirSync(join(outRecDir, 'spatial'), { recursive: true })
    writeFileSync(join(outRecDir, 'spatial', 'release.json'), readFileSync(release, 'utf8'))
  }

  // 4. Optional: Export fenced & compacted public pack/ JSONLs
  const packCounts = {
    images: 0,
    videos: 0,
    xPosts: 0,
    igPosts: 0,
    droppedVisitor: 0,
    droppedPrivateVoice: 0,
    droppedUnpostedX: 0,
    manifestosCached: 0,
    manifestosCacheFailed: 0,
  }
  let packRawBytes = 0

  if (absPackDir) {
    mkdirSync(join(outPackDir, 'generations'), { recursive: true })
    mkdirSync(join(outPackDir, 'writing'), { recursive: true })

    // 4a. generations/images.jsonl (strict ISO >= '2025-07-01', no undated, no owner/internal room, non-manifesto prompts stripped)
    const imgSrc = join(absPackDir, 'generations', 'images.jsonl')
    if (existsSync(imgSrc)) {
      const compactEntries = []
      const manifestoIndices = []
      for (const line of readFileSync(imgSrc, 'utf8').split('\n')) {
        if (!line.trim()) continue
        let r
        try { r = JSON.parse(line) } catch { continue }
        if (r.room === 'visitor' || r.kind !== 'image' || r.access !== 'hosted') {
          if (r.room === 'visitor') packCounts.droppedVisitor++
          continue
        }
        const rawClass = String(r.class ?? '').toLowerCase()
        if (rawClass === 'user_upload' || rawClass === 'visitor_photo' || rawClass === 'rg' || rawClass.includes('photograph')) {
          packCounts.droppedVisitor++
          continue
        }
        const isoDate = extractPostCutoffIsoDate(r, ['date', 'created_at'])
        if (!isoDate) continue
        const url = r.canonical_url || r.stored_url || ''
        if (!url || !isHostAllowed(url, allowSet)) continue
        const isPublishedManifesto = Boolean(r.manifesto || rawClass === 'manifesto')
        const keepPromptText = !stripNonPublishedImagePrompts || isPublishedManifesto
        const safeRoom = typeof r.room === 'string' && r.room.trim() && r.room !== 'owner' && r.room !== 'internal' && r.room !== 'visitor'
          ? r.room.trim()
          : null
        const compact = {
          id: r.id,
          kind: 'image',
          access: 'hosted',
          class: publicArchiveClass(r.class),
          date: isoDate,
          ...(r.created_at ? { created_at: r.created_at } : {}),
          canonical_url: url,
          ...(safeRoom ? { room: safeRoom } : {}),
          ...(r.curated ? { curated: true } : {}),
          ...(keepPromptText && r.prompt ? { prompt: sc(String(r.prompt)) } : {}),
          ...(keepPromptText && r.prompt_source ? { prompt_source: r.prompt_source } : {}),
          ...(keepPromptText && r.description ? { description: sc(String(r.description)) } : {}),
          ...(keepPromptText && r.her_note ? { her_note: sc(String(r.her_note)) } : {}),
          ...(r.style ? { style: r.style } : {}),
          ...(r.lora_scale != null ? { lora_scale: r.lora_scale } : {}),
          ...(r.engine ? { engine: r.engine } : {}),
          ...(r.tool ? { tool: r.tool } : {}),
          ...(r.seed != null ? { seed: r.seed } : {}),
          ...(r.width ? { width: r.width } : {}),
          ...(r.height ? { height: r.height } : {}),
          ...(r.sha256 ? { sha256: r.sha256 } : {}),
          ...(r.manifesto ? { manifesto: r.manifesto } : {}),
        }
        if (isPublishedManifesto) manifestoIndices.push(compactEntries.length)
        compactEntries.push(compact)
        packCounts.images++
      }

      if (precacheManifestos && manifestoIndices.length > 0) {
        mkdirSync(manifestoCacheDir, { recursive: true })
        const tmpConvertDir = join(tmpdir(), `solworld-webp-${process.pid}`)
        mkdirSync(tmpConvertDir, { recursive: true })
        try {
          await runPool(manifestoIndices, 12, async (entryIdx) => {
            const entry = compactEntries[entryIdx]
            const origUrl = entry.canonical_url
            const ipfsMatch = /\/ipfs\/([A-Za-z0-9]+)/.exec(origUrl)
            const cacheKey = ipfsMatch
              ? ipfsMatch[1]
              : createHash('sha256').update(origUrl).digest('hex').slice(0, 32)
            const cachedWebpPath = join(manifestoCacheDir, `${cacheKey}.webp`)
            let webpBuf = null
            if (existsSync(cachedWebpPath)) {
              try {
                const b = readFileSync(cachedWebpPath)
                if (b.length > 64) webpBuf = b
              } catch { /* re-fetch */ }
            }
            if (!webpBuf) {
              const candidateUrls = ipfsMatch
                ? [
                    `https://gateway.pinata.cloud/ipfs/${ipfsMatch[1]}`,
                    `https://dweb.link/ipfs/${ipfsMatch[1]}`,
                    `https://ipfs.io/ipfs/${ipfsMatch[1]}`,
                    `https://cloudflare-ipfs.com/ipfs/${ipfsMatch[1]}`,
                    `https://w3s.link/ipfs/${ipfsMatch[1]}`,
                  ]
                : [origUrl]
              const fetched = await fetchAllowlistedImage(candidateUrls, allowSet, 15000)
              if (fetched?.buf) {
                webpBuf = await convertBufferToWebp768(fetched.buf, cacheKey, tmpConvertDir)
                try { writeFileSync(cachedWebpPath, webpBuf) } catch { /* cache write best-effort */ }
              }
            }
            if (webpBuf) {
              const mime = sniffMime(webpBuf, '.webp')
              const casAsset = writeBufToCas(webpBuf, mime, 'manifesto-thumb')
              entry.canonical_url = `cas:${casAsset.sha256}`
              entry.cas_sha256 = casAsset.sha256
              packCounts.manifestosCached++
            } else {
              packCounts.manifestosCacheFailed++
            }
          })
        } finally {
          try { rmSync(tmpConvertDir, { recursive: true, force: true }) } catch { /* ignore */ }
        }
      }

      const txt = compactEntries.map((c) => JSON.stringify(c)).join('\n') + '\n'
      writeFileSync(join(outPackDir, 'generations', 'images.jsonl'), txt)
      packRawBytes += Buffer.byteLength(txt, 'utf8')
    }

    // 4b. generations/videos.jsonl (exclude crossing, require ISO >= '2025-07-01', strip non-film prompts/descriptions, never emit owner/internal room)
    const vidSrc = join(absPackDir, 'generations', 'videos.jsonl')
    if (existsSync(vidSrc)) {
      const outLines = []
      for (const r of readJsonlSafe(vidSrc)) {
        const cls = String(r.class ?? r.classification ?? r.kind ?? '').toLowerCase()
        if (cls.includes('voice') || cls.includes('audio') || r.room === 'visitor') {
          packCounts.droppedPrivateVoice++
          continue
        }
        if (isCrossingOrExcludedWork(r)) continue
        const isoDate = extractPostCutoffIsoDate(r, ['date', 'created_at'])
        if (!isoDate) continue
        const url = r.canonical_url ?? r.video_url ?? r.url ?? ''
        if (!url || !isHostAllowed(url, allowSet)) continue

        const isFilm = String(r.kind ?? '').toLowerCase().includes('film')
        let exportedPosterUrl = null
        const rawPoster = r.poster_url || r.poster || null
        if (typeof rawPoster === 'string' && rawPoster.trim()) {
          const pStr = rawPoster.trim()
          if (isHostAllowed(pStr, allowSet)) {
            exportedPosterUrl = pStr
          }
        }

        const cleanVideo = {
          id: r.id,
          ...(r.kind ? { kind: r.kind } : {}),
          ...(r.class ? { class: publicArchiveClass(r.class) } : {}),
          ...(r.access ? { access: r.access } : {}),
          date: isoDate,
          ...(r.created_at ? { created_at: r.created_at } : {}),
          canonical_url: url,
          ...(r.title ? { title: sc(String(r.title)) } : {}),
          // ONLY preserve prompt / spoken_line on public forecast films; strip prompt, prompt_source, description on all kind:'video' motion rows
          ...(isFilm && r.prompt ? { prompt: sc(String(r.prompt)) } : {}),
          ...(isFilm && r.spoken_line ? { spoken_line: sc(String(r.spoken_line)) } : {}),
          ...(r.engine ? { engine: r.engine } : {}),
          ...(r.tool ? { tool: r.tool } : {}),
          ...(r.duration_s != null ? { duration_s: r.duration_s } : {}),
          ...(r.duration_sec != null ? { duration_sec: r.duration_sec } : {}),
          ...(r.duration_requested != null ? { duration_requested: r.duration_requested } : {}),
          ...(r.bytes != null ? { bytes: r.bytes } : {}),
          ...(r.sha256 ? { sha256: r.sha256 } : {}),
          ...(r.source_still && isHostAllowed(r.source_still, allowSet) ? { source_still: r.source_still } : {}),
          ...(r.source_still_url && isHostAllowed(r.source_still_url, allowSet) ? { source_still_url: r.source_still_url } : {}),
          ...(exportedPosterUrl ? { poster_url: exportedPosterUrl, poster: exportedPosterUrl } : {}),
          ...(r.external_url || r.ig ? { external_url: r.external_url ?? r.ig } : {}),
        }
        outLines.push(JSON.stringify(cleanVideo))
        packCounts.videos++
      }
      const txt = outLines.join('\n') + '\n'
      writeFileSync(join(outPackDir, 'generations', 'videos.jsonl'), txt)
      packRawBytes += Buffer.byteLength(txt, 'utf8')
    }

    // 4c. writing/x-posts.jsonl (strictly posted & ISO >= '2025-07-01')
    const xSrc = join(absPackDir, 'writing', 'x-posts.jsonl')
    if (existsSync(xSrc)) {
      const outLines = []
      for (const r of readJsonlSafe(xSrc)) {
        if (r.status !== 'posted') { packCounts.droppedUnpostedX++; continue }
        const isoDate = extractPostCutoffIsoDate(r, ['date', 'posted_at', 'created_at'])
        if (!isoDate) continue
        const cleanX = {
          id: r.id,
          status: 'posted',
          date: isoDate,
          ...(r.posted_at ? { posted_at: r.posted_at } : {}),
          ...(r.created_at ? { created_at: r.created_at } : {}),
          ...(r.type ? { type: r.type } : {}),
          ...(r.post_type ? { post_type: r.post_type } : {}),
          ...(r.edition_number != null ? { edition_number: r.edition_number } : {}),
          ...(r.tweet_id ? { tweet_id: r.tweet_id } : {}),
          ...(r.url ? { url: r.url } : {}),
          text: sc(String(r.text ?? '')),
        }
        outLines.push(JSON.stringify(cleanX))
        packCounts.xPosts++
      }
      const txt = outLines.join('\n') + '\n'
      writeFileSync(join(outPackDir, 'writing', 'x-posts.jsonl'), txt)
      packRawBytes += Buffer.byteLength(txt, 'utf8')
    }

    // 4d. writing/instagram.jsonl (strict ISO >= '2025-07-01')
    const igSrc = join(absPackDir, 'writing', 'instagram.jsonl')
    if (existsSync(igSrc)) {
      const outLines = []
      for (const r of readJsonlSafe(igSrc)) {
        const isoDate = extractPostCutoffIsoDate(r, ['date', 'timestamp', 'created_at'])
        if (!isoDate) continue
        const allowedBlobs = Array.isArray(r.blob_urls) ? r.blob_urls.filter((u) => isHostAllowed(u, allowSet)) : []
        const cleanIg = {
          id: r.id,
          date: isoDate,
          ...(r.timestamp ? { timestamp: r.timestamp } : {}),
          ...(r.created_at ? { created_at: r.created_at } : {}),
          ...(r.media_type ? { media_type: r.media_type } : {}),
          ...(r.permalink ? { permalink: r.permalink } : {}),
          ...(r.url ? { url: r.url } : {}),
          ...(allowedBlobs.length ? { blob_urls: allowedBlobs } : {}),
          ...(r.media_url && isHostAllowed(r.media_url, allowSet) ? { media_url: r.media_url } : {}),
          ...(r.image_url && isHostAllowed(r.image_url, allowSet) ? { image_url: r.image_url } : {}),
          ...(r.caption ? { caption: sc(String(r.caption)) } : {}),
          ...(r.text ? { text: sc(String(r.text)) } : {}),
        }
        outLines.push(JSON.stringify(cleanIg))
        packCounts.igPosts++
      }
      const txt = outLines.join('\n') + '\n'
      writeFileSync(join(outPackDir, 'writing', 'instagram.jsonl'), txt)
      packRawBytes += Buffer.byteLength(txt, 'utf8')
    }
  }

  // 5. Automated defense-in-depth leak assertion across ALL emitted record, spatial & pack files
  const auditFileSet = new Set([
    ...walkFilesRecursive(outRecDir),
    ...walkFilesRecursive(outPackDir),
  ])
  const auditFiles = [...auditFileSet].sort()

  const FORBIDDEN = [
    '/Users/',
    '/home/',
    '/Volumes/',
    'self-memory.md',
    'stays_with:',
    'confided:',
    'private_self',
    'viewing-room',
    '/api/viewing-room/',
  ]
  const violations = []
  for (const f of auditFiles) {
    const rawContent = readFileSync(f, 'utf8')
    const content = normalizeForMarkerScan(rawContent)
    for (const bad of FORBIDDEN) {
      if (content.includes(bad)) {
        violations.push(`forbidden token "${bad}" found in ${f}`)
      }
    }
    LOCAL_FS_PATH_RE.lastIndex = 0
    if (LOCAL_FS_PATH_RE.test(content)) {
      violations.push(`local filesystem path matched in ${f}`)
    }
    for (const re of patterns) {
      re.lastIndex = 0
      if (re.test(content)) {
        violations.push(`privacy marker pattern ${re} matched in ${f}`)
      }
    }
    if (matchesEmbargoPatterns(content, embargoedVenuePatterns)) {
      for (const re of embargoedVenuePatterns) {
        re.lastIndex = 0
        if (re.test(content)) {
          violations.push(`embargoed venue/title pattern ${re} matched in ${f}`)
        }
      }
    }
  }
  if (existsSync(join(outRecDir, '.git')) || existsSync(join(outRecDir, 'rooms'))) {
    violations.push('forbidden private directory (.git or rooms) present in exported record')
  }

  const casBytes = [...casCopied.values()].reduce((a, b) => a + b.bytes, 0)
  const recordOnlyFiles = auditFiles.filter((f) => f.startsWith(outRecDir))
  const recordBytes = recordOnlyFiles.reduce((a, f) => a + statSync(f).size, 0)
  const fencePassed = violations.length === 0
  const manifest = {
    schemaVersion: 'solworld.cloud-snapshot/v1',
    generatedAt: new Date().toISOString(),
    ...(gestationPreview ? { gestationPreview: true } : {}),
    agentId,
    sourceCommit: built.sourceInfo.gitHead,
    casKeyLayout: 'sha256/<p2>/<sha256>.<ext>',
    privacyFence: {
      passed: fencePassed,
      scannedFiles: auditFiles.length,
      privacyMarkersVerified: patterns.length,
      embargoPatternsVerified: embargoedVenuePatterns.length,
      ...(violations.length ? { violations } : {}),
      gitHistoryExcluded: true,
      privateRoomsExcluded: true,
      interiorSelfExcluded: true,
      localPathsStripped: true,
    },
    counts: {
      artworks: exportedArtworks,
      writings: exportedWritings,
      exhibitions: publicExhibitions.length,
      witness: rec.witness?.length ?? 0,
      forecastIssues: rec.forecastIssues?.length ?? 0,
      claims: publicClaims.length,
      rulings: publicRulings.length,
      casAssets: casCopied.size,
      ...packCounts,
    },
    sizes: {
      recordKB: Number((recordBytes / 1024).toFixed(1)),
      casMB: Number((casBytes / 1024 / 1024).toFixed(2)),
      packMB: Number((packRawBytes / 1024 / 1024).toFixed(2)),
    },
    containerEnv: {
      HOST: '0.0.0.0',
      PORT: '8080',
      SOLWORLD_DISABLE_LEGACY: '1',
      SOL27_RECORD_DIR: '/data/record',
      SOLWORLD_MEDIA_CAS: '/data/cas/sha256',
      ...(absPackDir ? { SOLWORLD_PACK: '/data/pack' } : {}),
    },
  }
  writeFileSync(join(absOutDir, 'CLOUD-SNAPSHOT-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n')
  if (!fencePassed) {
    const err = new Error(`Cloud snapshot privacy fence FAILED (${violations.length} violation(s)): ${violations[0]}`)
    err.manifest = manifest
    err.violations = violations
    throw err
  }
  return { outDir: absOutDir, manifest }
}

function parseArgs(argv) {
  const out = { clean: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--record-dir' && argv[i + 1]) out.recordDir = argv[++i]
    else if (a === '--cas-dir' && argv[i + 1]) out.casDir = argv[++i]
    else if (a === '--pack-dir' && argv[i + 1]) out.legacyPackDir = argv[++i]
    else if (a === '--spatial-layout' && argv[i + 1]) out.spatialLayoutPath = argv[++i]
    else if (a === '--self-page' && argv[i + 1]) out.selfPageJsonPath = argv[++i]
    else if (a === '--relations-jsonl' && argv[i + 1]) out.relationsJsonlPath = argv[++i]
    else if (a === '--out' && argv[i + 1]) out.outDir = argv[++i]
    else if (a === '--clean') out.clean = true
    else if (a === '--skip-manifesto-cache') out.precacheManifestos = false
    else if (a === GESTATION_PREVIEW_FLAG) out.allowGestationPreview = true
  }
  return out
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  let result
  try {
    result = await exportCloudSnapshot(args)
  } catch (err) {
    console.error(`export-cloud-snapshot failed: ${err?.message ?? err}`)
    process.exit(1)
  }
  const { outDir, manifest } = result
  if (manifest.gestationPreview) {
    console.warn('GESTATION PREVIEW: steward preview of a sheltered record; a server running it still needs --allow-gestation-preview.')
  }
  console.log(`CLOUD SNAPSHOT READY: ${outDir}`)
  console.log(JSON.stringify(manifest, null, 2))
}
