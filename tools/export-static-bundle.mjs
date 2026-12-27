#!/usr/bin/env node
// Public-only, privacy-fenced static bundle exporter for AWS S3 + CloudFront.
//
// Reads a plain-Git cultural-agent record via createSpatialRecordSource() strictly in
// public mode (`includeStewards: false`, `publicOnly: true`, zero private rooms, zero
// `self/self-memory.md`, zero sealed counts, zero local filesystem paths) and writes a
// self-contained static site ready to sync to S3 behind CloudFront:
//   - Viewer assets: index.html, og-preview.jpg, robots.txt, _headers, audio-guide/<agent>/*.mp3, src/*.{js,css}, three/*, spark/*
//   - Static API JSON: api/pack-info.json, api/walk-manifest.json, api/search.json, records.json,
//     record/<agentId>.json, api/entity/<kind>/<id>.json, api/lineage/<id>.json
//   - Public SHA-256 media: media/sha256/<hash>.<ext>, pre-baked media/sha256/w512/<hash>.<ext>,
//     and media/sha256/manifest.json
//   - DEPLOY-MANIFEST.json with exact file counts, byte/MB totals, Cache-Control map, and `revision`
//     (one digest over what the agent published: the same record gives the same revision)
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSpatialRecordSource } from './record-adapter.mjs'
import { loadPrivacyPatterns } from './record/privacy-fence.mjs'
import { isValidSha256 } from './media-resolver.mjs'
import { clampThumbWidth, createThumbCache } from './thumb.mjs'
import { buildLlmsTxt, buildRoomView } from './room-view.mjs'
import {
  GESTATION_PREVIEW_FLAG,
  GESTATION_PREVIEW_ROBOTS,
  gestationRefusalMessage,
  readShelteredGestation,
} from './record/gestation.mjs'

const PALACE_ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_OUT_DIR = join(PALACE_ROOT, 'dist', 'static-bundle')
const SHA256_URL_RE = /(?:\.|^)\/media\/sha256\/([a-f0-9]{64})(?:\.[a-z0-9]+)?(?:\?w=(\d+))?/i
const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'application/pdf': '.pdf',
}

function extForMime(mime) {
  const clean = String(mime ?? '').split(';')[0].trim().toLowerCase()
  return MIME_TO_EXT[clean] ?? (clean.startsWith('image/') ? '.jpg' : '.bin')
}

const STATIC_ROBOTS_TXT = [
  'User-agent: *',
  'Allow: /',
  '',
  'User-agent: GPTBot',
  'Disallow: /',
  '',
  'User-agent: ChatGPT-User',
  'Disallow: /',
  '',
  'User-agent: CCBot',
  'Disallow: /',
  '',
  'User-agent: ClaudeBot',
  'Disallow: /',
  '',
  'User-agent: anthropic-ai',
  'Disallow: /',
  '',
  'User-agent: Google-Extended',
  'Disallow: /',
  '',
  'User-agent: Bytespider',
  'Disallow: /',
  '',
  'User-agent: PerplexityBot',
  'Disallow: /',
  '',
].join('\n')

const STATIC_HEADERS_FILE = [
  '/*',
  '  X-Robots-Tag: noai, noimageai',
  '  X-Content-Type-Options: nosniff',
  '  X-Frame-Options: SAMEORIGIN',
  '  Referrer-Policy: strict-origin-when-cross-origin',
  '',
  '/media/sha256/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '',
  '/three/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '',
  '/spark/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '',
  '/record/*',
  '  Cache-Control: public, max-age=60, stale-while-revalidate=300',
  '',
  '/api/*',
  '  Cache-Control: public, max-age=60, stale-while-revalidate=300',
  '',
  '/llms.txt',
  '  Cache-Control: public, max-age=60, stale-while-revalidate=300',
  '',
  '/index.html',
  '  Cache-Control: no-cache, must-revalidate',
  '',
].join('\n')
// A gestation preview must never be indexed or read as a public release.
const PREVIEW_ROBOTS_TXT = ['User-agent: *', 'Disallow: /', ''].join('\n')
const PREVIEW_ROBOTS_META = '<meta name="robots" content="noindex,nofollow">'
const FORBIDDEN_PUBLIC_LEAKS = [
  '/Users/',
  '/home/',
  'self-memory.md',
  'isolatedRoomDirsSealed',
  'sealedInteriorSelfFiles',
  'heldUnfencedRulings',
  'sealedPrivateClaims',
  'stays_with:',
  'confided:',
  'private_self',
  'viewing-room',
  '/api/viewing-room/',
]

const CACHE_CONTROL_RULES = {
  'media/sha256/*': 'public, max-age=31536000, immutable',
  'three/*': 'public, max-age=31536000, immutable',
  'spark/*': 'public, max-age=31536000, immutable',
  'og-preview.jpg': 'public, max-age=86400',
  'audio-guide/*': 'public, max-age=86400',
  'src/*': 'public, max-age=3600, must-revalidate',
  'record/*': 'public, max-age=60, stale-while-revalidate=300',
  'records.json': 'public, max-age=60, stale-while-revalidate=300',
  'api/*': 'public, max-age=60, stale-while-revalidate=300',
  'llms.txt': 'public, max-age=60, stale-while-revalidate=300',
  'index.html': 'no-cache, must-revalidate',
  'DEPLOY-MANIFEST.json': 'no-cache, must-revalidate',
}

export function printUsage() {
  console.log(`Usage: node tools/export-static-bundle.mjs [options]

Exports a public-only, privacy-fenced sol27 static bundle ready for S3 + CloudFront or any static host.

Options:
  --record-dir <dir>       Path to plain-Git <agent>-record repository
                           (default: $SOL27_RECORD_DIR or ./example-record)
  --cas-dir <dir>          Optional SHA-256 media CAS directory (default: $SOLWORLD_MEDIA_CAS or <recordDir>/cas/sha256)
  --pack-dir <dir>         Optional read-only media mirror for SHA-256 resolution
  --spatial-layout <file>  Optional cultural-agent.spatial/v1 layout JSON override
  --out <dir>              Output bundle directory
                           (default: ./dist/static-bundle)
  --thumb-width <px>       Pre-baked wall thumbnail width (default: 512)
  --skip-thumbs            Skip generating pre-baked wall thumbnails
  --clean                  Remove existing output directory before exporting
  ${GESTATION_PREVIEW_FLAG}
                           Export a record in sheltered gestation as a marked, non-indexable steward
                           preview (refused without this flag)
  -h, --help               Show this help message and exit
`)
}

export function parseArgs(argv) {
  const out = {
    recordDir: process.env.SOL27_RECORD_DIR ?? join(PALACE_ROOT, 'example-record'),
    casDir: process.env.SOLWORLD_MEDIA_CAS ?? '',
    legacyPackDir: process.env.SOLWORLD_PACK ?? process.env.SOLWORLD_PACK_DIR ?? '',
    spatialLayoutPath: process.env.SOLWORLD_SPATIAL_LAYOUT ?? '',
    outDir: DEFAULT_OUT_DIR,
    thumbWidth: 512,
    skipThumbs: false,
    clean: false,
    allowGestationPreview: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--record-dir' && argv[i + 1]) out.recordDir = resolve(argv[++i])
    else if (a === '--cas-dir' && argv[i + 1]) out.casDir = resolve(argv[++i])
    else if (a === '--pack-dir' && argv[i + 1]) out.legacyPackDir = resolve(argv[++i])
    else if (a === '--spatial-layout' && argv[i + 1]) out.spatialLayoutPath = resolve(argv[++i])
    else if (a === '--out' && argv[i + 1]) out.outDir = resolve(argv[++i])
    else if (a === '--thumb-width' && argv[i + 1]) out.thumbWidth = Number(argv[++i])
    else if (a === '--max-width' && argv[i + 1]) out.maxWidth = Number(argv[++i])
    else if (a === '--skip-thumbs') out.skipThumbs = true
    else if (a === '--clean') out.clean = true
    else if (a === GESTATION_PREVIEW_FLAG) out.allowGestationPreview = true
    else throw new Error(`Unknown or incomplete option: ${a}`)
  }
  return out
}

function isSafePathSegment(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') && !id.includes('\\') && !id.includes('..') && !id.includes('\0')
}

function collectPublicSha256Hashes(rec) {
  const hashes = new Set()
  const add = (candidate) => {
    if (typeof candidate !== 'string') return
    const clean = candidate.trim().replace(/^sha256:/i, '').toLowerCase()
    if (isValidSha256(clean)) {
      hashes.add(clean)
      return
    }
    const m = SHA256_URL_RE.exec(candidate)
    if (m && isValidSha256(m[1].toLowerCase())) hashes.add(m[1].toLowerCase())
  }

  for (const w of rec.works ?? []) {
    add(w.mediaPointer?.sha256)
    add(w.counterpartPointer?.sha256)
    add(w.counterpartMediaPointer?.sha256)
    add(w.image)
    add(w.wallImage)
    add(w.videoUrl)
    add(w.audioUrl)
    add(w.counterpartImage)
    add(w.counterpartWallImage)
    for (const a of w.assets ?? []) add(a?.sha256)
  }
  for (const t of rec.texts ?? []) {
    add(t.mediaPointer?.sha256)
    add(t.image)
    add(t.thumbUrl)
    for (const a of t.assets ?? []) add(a?.sha256)
  }
  for (const ex of rec.exhibitions ?? []) {
    add(ex.mediaPointer?.sha256)
    add(ex.image)
    for (const m of ex.media ?? []) add(m?.src)
  }
  for (const p of rec.places ?? []) {
    add(p.frameImage)
    for (const it of p.items ?? []) {
      add(it.mediaPointer?.sha256)
      add(it.image)
      add(it.wallImage)
    }
  }
  return [...hashes].sort()
}

function rewriteStaticMediaUrls(value, bakedThumbByHash, origPathByHash = new Map()) {
  if (typeof value === 'string') {
    const thumbMatch = /^\.?\/media\/sha256\/([a-f0-9]{64})\?w=\d+$/i.exec(value)
    if (thumbMatch) {
      const h = thumbMatch[1].toLowerCase()
      return bakedThumbByHash.get(h) ?? origPathByHash.get(h) ?? `./media/sha256/${h}`
    }
    const origMatch = /^\.?\/media\/sha256\/([a-f0-9]{64})$/i.exec(value)
    if (origMatch) {
      const h = origMatch[1].toLowerCase()
      return origPathByHash.get(h) ?? `./media/sha256/${h}`
    }
    return value
  }
  if (Array.isArray(value)) return value.map((item) => rewriteStaticMediaUrls(item, bakedThumbByHash, origPathByHash))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string' && /^\.?\/api\/generations\//i.test(v)) continue
      out[k] = rewriteStaticMediaUrls(v, bakedThumbByHash, origPathByHash)
    }
    return out
  }
  return value
}

function assertPublicPrivacyFence(label, jsonText, forbiddenPaths, privacyPatterns = []) {
  for (const needle of FORBIDDEN_PUBLIC_LEAKS) {
    if (jsonText.includes(needle)) {
      throw new Error(`Privacy fence violation in ${label}: forbidden marker "${needle}" detected`)
    }
  }
  for (const re of privacyPatterns) {
    re.lastIndex = 0
    if (re.test(jsonText)) {
      throw new Error(`Privacy fence violation in ${label}: privacy marker pattern matched`)
    }
  }
  for (const absPath of forbiddenPaths) {
    if (absPath && jsonText.includes(absPath)) {
      throw new Error(`Privacy fence violation in ${label}: local filesystem path leaked`)
    }
  }
}

async function runPool(items, concurrency, worker) {
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function copyViewerAssets(palaceRoot, outDir, agentId, agentMeta = null, recordDir = '', { gestationPreview = false } = {}) {
  let files = 0
  let bytes = 0

  const copyOne = (srcPath, relDest) => {
    if (!existsSync(srcPath) || !statSync(srcPath).isFile()) return
    const dest = join(outDir, relDest)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(srcPath, dest)
    files++
    bytes += statSync(dest).size
  }

  const writeTextFile = (relDest, text) => {
    const dest = join(outDir, relDest)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, text, 'utf8')
    files++
    bytes += Buffer.byteLength(text, 'utf8')
  }

  // 1. Hydrated index.html + og-preview.jpg + agent-scoped audio-guide/*.mp3 (excluding local-only viewing-room.mp3)
  const indexSrc = join(palaceRoot, 'index.html')
  if (existsSync(indexSrc) && statSync(indexSrc).isFile()) {
    let html = readFileSync(indexSrc, 'utf8')
    const agentName = String(agentMeta?.name ?? '').trim()
    if (agentName) {
      const escName = escapeHtml(agentName)
      const escTitle = escName
      const escDesc = escapeHtml(
        String(agentMeta?.tagline || `The rooms, works and words of ${agentName}. Made with sol27.`).trim(),
      )
      html = html
        .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escTitle}</title>`)
        .replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
        .replace(/<meta\s+property="og:title"\s+content="[^"]*">/i, `<meta property="og:title" content="${escTitle}">`)
        .replace(/<meta\s+property="og:description"\s+content="[^"]*">/i, `<meta property="og:description" content="${escDesc}">`)
        .replace(/<meta\s+name="twitter:title"\s+content="[^"]*">/i, `<meta name="twitter:title" content="${escTitle}">`)
        .replace(/<meta\s+name="twitter:description"\s+content="[^"]*">/i, `<meta name="twitter:description" content="${escDesc}">`)
        .replace(/<span\s+id="hud-agent">[\s\S]*?<\/span>/i, `<span id="hud-agent">${escName}</span>`)
    }
    if (gestationPreview) html = html.replace(/<meta\s+charset="[^"]*">/i, (m) => `${m}\n${PREVIEW_ROBOTS_META}`)
    const indexDest = join(outDir, 'index.html')
    mkdirSync(dirname(indexDest), { recursive: true })
    writeFileSync(indexDest, html, 'utf8')
    files++
    bytes += statSync(indexDest).size
  }
  copyOne(join(palaceRoot, 'og-preview.jpg'), 'og-preview.jpg')
  writeTextFile('robots.txt', gestationPreview ? PREVIEW_ROBOTS_TXT : STATIC_ROBOTS_TXT)
  writeTextFile('_headers', gestationPreview
    ? STATIC_HEADERS_FILE.replace('  X-Robots-Tag: noai, noimageai', `  X-Robots-Tag: ${GESTATION_PREVIEW_ROBOTS}, noai, noimageai`)
    : STATIC_HEADERS_FILE)

  // Copy audio-guide MP3 tracks from <recordDir>/audio-guide/ (priority) and <palaceRoot>/audio-guide/<agentId>/
  const copiedAudio = new Set()
  const audioDirs = [
    ...(recordDir ? [join(resolve(recordDir), 'audio-guide', agentId), join(resolve(recordDir), 'audio-guide')] : []),
    join(palaceRoot, 'audio-guide', agentId),
  ]
  for (const dir of audioDirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
    for (const name of readdirSync(dir).sort()) {
      if (!name.toLowerCase().endsWith('.mp3')) continue
      if (/^viewing-room\./i.test(name)) continue
      if (copiedAudio.has(name)) continue
      const full = join(dir, name)
      if (!statSync(full).isFile()) continue
      copyOne(full, join('audio-guide', agentId, name))
      copiedAudio.add(name)
    }
  }

  // 2. Client-side src/*.js and src/*.css (strictly skip Node server *.mjs modules and local-only viewing-room*.js)
  const srcDir = join(palaceRoot, 'src')
  if (existsSync(srcDir)) {
    for (const name of readdirSync(srcDir).sort()) {
      const ext = extname(name).toLowerCase()
      if (ext !== '.js' && ext !== '.css') continue
      if (name === 'viewing-room.js' || name === 'viewing-room-3d.js') continue
      copyOne(join(srcDir, name), join('src', name))
    }
  }

  // 3. Three.js runtime ES modules referenced by index.html importmap + GLTFLoader
  const threeFiles = [
    'build/three.module.js',
    'build/three.core.js',
    'examples/jsm/loaders/GLTFLoader.js',
    'examples/jsm/utils/BufferGeometryUtils.js',
    'examples/jsm/utils/SkeletonUtils.js',
  ]
  const threeRoot = join(palaceRoot, 'node_modules/three')
  for (const rel of threeFiles) {
    copyOne(join(threeRoot, rel), join('three', rel))
  }

  // 4. SparkJS runtime module
  const sparkRoot = join(palaceRoot, 'node_modules/@sparkjsdev/spark/dist')
  copyOne(join(sparkRoot, 'spark.module.js'), 'spark/spark.module.js')
  const sparkAssetsDir = join(sparkRoot, 'assets')
  if (existsSync(sparkAssetsDir)) {
    for (const name of readdirSync(sparkAssetsDir).sort()) {
      if (name.endsWith('.map')) continue
      copyOne(join(sparkAssetsDir, name), join('spark/assets', name))
    }
  }

  return { files, bytes }
}

export async function exportStaticBundle({
  palaceRoot = PALACE_ROOT,
  recordDir,
  casDir = '',
  legacyPackDir = '',
  spatialLayoutPath = '',
  outDir = DEFAULT_OUT_DIR,
  thumbWidth = 512,
  maxWidth = null,
  skipThumbs = false,
  clean = false,
  allowGestationPreview = false,
  world = '',
  talk = '',
} = {}) {
  if (!recordDir || !existsSync(recordDir)) {
    throw new Error(`Record directory not found: ${recordDir || '(not specified)'}`)
  }
  // Checked before anything is cleaned or written: a sheltered being gets no public bundle.
  const gestationPreview = readShelteredGestation(resolve(recordDir))
  if (gestationPreview && !allowGestationPreview) {
    throw new Error(gestationRefusalMessage(`Record "${basename(resolve(recordDir))}"`))
  }
  const clampedWidth = clampThumbWidth(thumbWidth) ?? 512
  const absOutDir = resolve(outDir)

  if (clean && existsSync(absOutDir)) {
    rmSync(absOutDir, { recursive: true, force: true })
  }
  mkdirSync(absOutDir, { recursive: true })

  // Initialize Layer 3 source strictly in universal public mode (Viewing Room HARD-OFF, publicOnly: true)
  const source = createSpatialRecordSource({
    recordDir,
    casDir,
    legacyPackDir,
    spatialLayoutPath,
    staticRecordDir: '',
    viewingRoom: null,
    publicOnly: true,
  })

  const rawPackInfo = source.getPackInfo()
  if (!rawPackInfo?.drivers?.gitRecord?.available) {
    throw new Error(`Plain-Git record unavailable at ${recordDir}`)
  }
  const agentId = rawPackInfo.drivers.gitRecord.agentId
  if (!isSafePathSegment(agentId)) {
    throw new Error(`Unsafe or missing agentId: ${String(agentId)}`)
  }

  const built = source.getRecord(agentId, { includeStewards: false, source: 'git-record' })
  if (!built?.rec) {
    throw new Error(`Failed to compile public record for agent "${agentId}"`)
  }
  const rawRec = built.rec
  const rawWalkManifest = source.getWalkManifest({ includeStewards: false })
  const privacyPatterns = loadPrivacyPatterns(resolve(recordDir))
  const forbiddenPaths = [resolve(recordDir), casDir ? resolve(casDir) : '', legacyPackDir ? resolve(legacyPackDir) : '', homedir()].filter(Boolean)

  // 1. Copy viewer static assets (including hydrated index.html, og-preview.jpg, robots.txt, _headers & audio-guide/)
  const viewerStats = copyViewerAssets(palaceRoot, absOutDir, agentId, rawRec.agent, recordDir, { gestationPreview })

  // 2. Export ONLY public-referenced SHA-256 media + pre-baked wall thumbnails
  const publicHashes = collectPublicSha256Hashes(rawRec)
  const mediaOutDir = join(absOutDir, 'media/sha256')
  const thumbsOutDir = join(mediaOutDir, `w${clampedWidth}`)
  mkdirSync(mediaOutDir, { recursive: true })
  if (!skipThumbs) mkdirSync(thumbsOutDir, { recursive: true })

  const thumbCache = createThumbCache()
  const bakedThumbByHash = new Map()
  const origPathByHash = new Map()
  const mediaEntries = []
  const missingHashes = []
  let mediaOriginalBytes = 0
  let mediaThumbBytes = 0

  await runPool(publicHashes, 6, async (hash) => {
    const res = await source.readMediaByHash(hash, { verifyIntegrity: true })
    if (!res.ok || !res.buf) {
      missingHashes.push(hash)
      return
    }
    const isRaster = res.mime.startsWith('image/') && res.mime !== 'image/svg+xml'
    let mainBuf = res.buf
    let mainMime = res.mime
    if (maxWidth && Number.isFinite(Number(maxWidth)) && isRaster && thumbCache.available) {
      const capW = clampThumbWidth(Number(maxWidth))
      const capped = await thumbCache.resizeBuffer(hash, res.buf, capW)
      if (capped && !capped.fallback && capped.buf?.length > 0) {
        mainBuf = capped.buf
        mainMime = capped.mime
      }
    }
    const mainExt = extForMime(mainMime)
    const origRel = `media/sha256/${hash}${mainExt}`
    const origDest = join(absOutDir, origRel)
    await writeFile(origDest, mainBuf)
    mediaOriginalBytes += mainBuf.length
    origPathByHash.set(hash, `./${origRel}`)

    const entry = {
      sha256: hash,
      mime: mainMime,
      bytes: mainBuf.length,
      path: origRel,
      thumbPath: null,
      thumbMime: null,
      thumbBytes: 0,
    }

    if (!skipThumbs && isRaster && thumbCache.available) {
      const resized = await thumbCache.resizeBuffer(hash, res.buf, clampedWidth)
      if (resized && !resized.fallback && resized.buf?.length > 0) {
        const ext = resized.mime === 'image/webp' ? '.webp' : resized.mime === 'image/png' ? '.png' : '.jpg'
        const thumbRel = `media/sha256/w${clampedWidth}/${hash}${ext}`
        await writeFile(join(absOutDir, thumbRel), resized.buf)
        entry.thumbPath = thumbRel
        entry.thumbMime = resized.mime
        entry.thumbBytes = resized.buf.length
        mediaThumbBytes += resized.buf.length
        bakedThumbByHash.set(hash, `./${thumbRel}`)
      }
    }

    mediaEntries.push(entry)
  })

  mediaEntries.sort((a, b) => a.sha256.localeCompare(b.sha256))
  missingHashes.sort()

  const jsonCounts = { apiFiles: 0, roomViewFiles: 0, entityFiles: 0, entityWorks: 0, entityTexts: 0, lineageFiles: 0 }
  let jsonBytes = 0
  const digestByPath = new Map()
  const digest = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`

  async function writeCheckedJson(relPath, obj) {
    const text = JSON.stringify(obj)
    assertPublicPrivacyFence(relPath, text, forbiddenPaths, privacyPatterns)
    digestByPath.set(relPath, digest(text))
    const full = join(absOutDir, relPath)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, text, 'utf8')
    jsonBytes += Buffer.byteLength(text, 'utf8')
    return Buffer.byteLength(text, 'utf8')
  }

  const mediaManifest = {
    schemaVersion: 'solworld.media-manifest/v1',
    generatedAt: new Date().toISOString(),
    thumbWidth: skipThumbs ? null : clampedWidth,
    totals: {
      count: mediaEntries.length,
      originalBytes: mediaOriginalBytes,
      originalMB: Number((mediaOriginalBytes / (1024 * 1024)).toFixed(3)),
      thumbCount: bakedThumbByHash.size,
      thumbBytes: mediaThumbBytes,
      thumbMB: Number((mediaThumbBytes / (1024 * 1024)).toFixed(3)),
      totalBytes: mediaOriginalBytes + mediaThumbBytes,
      totalMB: Number(((mediaOriginalBytes + mediaThumbBytes) / (1024 * 1024)).toFixed(3)),
      missingCount: missingHashes.length,
    },
    entries: mediaEntries,
    missingHashes,
  }
  await writeCheckedJson('media/sha256/manifest.json', mediaManifest)
  jsonCounts.apiFiles++

  const staticRec = rewriteStaticMediaUrls(rawRec, bakedThumbByHash, origPathByHash)
  if (talk) staticRec.agent = { ...staticRec.agent, encounterUrl: talk }
  staticRec.places = (staticRec.places ?? []).filter((p) => p.kind !== 'archive-vault')
  if (staticRec.syncMeta) staticRec.syncMeta.generationsArchiveAvailable = false
  const staticWalkManifest = rawWalkManifest ? rewriteStaticMediaUrls(rawWalkManifest, bakedThumbByHash, origPathByHash) : null
  if (staticWalkManifest?.rooms) {
    staticWalkManifest.rooms = staticWalkManifest.rooms.filter((r) => r.kind !== 'archive-vault')
    staticWalkManifest.roomCount = staticWalkManifest.rooms.length
  }
  const rawSearchIndex = source.search({ q: '', limit: 100, includeStewards: false })
  const staticSearchIndex = rewriteStaticMediaUrls(rawSearchIndex, bakedThumbByHash, origPathByHash)
  const staticPackInfo = {
    ...rawPackInfo,
    staticBundle: true,
    ...(world ? { world } : {}),
    ...(gestationPreview ? { gestationPreview: true } : {}),
    legacyRoutesEnabled: false,
    studioPreviewMode: false,
    drivers: {
      gitRecord: rawPackInfo.drivers.gitRecord,
      legacyPack: { available: false },
    },
    media: {
      indexedHashes: mediaEntries.length,
      thumbnailsEnabled: !skipThumbs && bakedThumbByHash.size > 0,
      prebakedThumbWidth: skipThumbs ? null : clampedWidth,
      prebakedThumbCount: bakedThumbByHash.size,
    },
  }

  await writeCheckedJson('api/pack-info.json', staticPackInfo)
  jsonCounts.apiFiles++
  await writeCheckedJson('api/generations/summary.json', { available: false, total: 0 })
  jsonCounts.apiFiles++
  await writeCheckedJson('api/search.json', staticSearchIndex)
  jsonCounts.apiFiles++
  if (staticWalkManifest) {
    await writeCheckedJson('api/walk-manifest.json', staticWalkManifest)
    jsonCounts.apiFiles++
  }
  await writeCheckedJson('records.json', [agentId])
  jsonCounts.apiFiles++
  await writeCheckedJson(`record/${agentId}.json`, staticRec)
  jsonCounts.apiFiles++

  // Emit static Architectural Room Views (`api/room-view/<slug>.json`) for every public room
  const emittedRoomViewSlugs = new Set()
  for (const place of staticRec.places ?? []) {
    if (!place || place.unlisted || place.kind === 'archive-vault') continue
    const audioRel = `audio-guide/${agentId}/${place.id}.mp3`
    const audioGuideUrl = existsSync(join(absOutDir, audioRel)) ? `./${audioRel}` : null
    const rv = buildRoomView(staticRec, place.id, {
      commit: rawPackInfo.drivers.gitRecord.gitHead ?? 'local',
      fullTextById: built.fullTextById,
      audioGuideUrl,
    })
    if (!rv || !isSafePathSegment(rv.room?.slug) || emittedRoomViewSlugs.has(rv.room.slug)) continue
    emittedRoomViewSlugs.add(rv.room.slug)
    await writeCheckedJson(`api/room-view/${rv.room.slug}.json`, rewriteStaticMediaUrls(rv, bakedThumbByHash, origPathByHash))
    jsonCounts.roomViewFiles++
  }

  // Emit privacy-fenced `/llms.txt` agent guidebook at site root (omitted from a gestation preview: it exists
  // to invite crawlers and agents in)
  if (!gestationPreview) {
    const llmsText = buildLlmsTxt(staticRec, {
      world,
      commit: rawPackInfo.drivers.gitRecord.gitHead ?? 'local',
    })
    assertPublicPrivacyFence('llms.txt', llmsText, forbiddenPaths, privacyPatterns)
    digestByPath.set('llms.txt', digest(llmsText))
    await writeFile(join(absOutDir, 'llms.txt'), llmsText, 'utf8')
    jsonBytes += Buffer.byteLength(llmsText, 'utf8')
    jsonCounts.apiFiles++
  }

  const entityCollections = [
    ['work', rawRec.works ?? []],
    ['text', rawRec.texts ?? []],
    ['ruling', rawRec.rulings ?? []],
    ['exhibition', rawRec.exhibitions ?? []],
    ['body', rawRec.bodies ?? []],
    ['person', rawRec.people ?? []],
    ['relation', rawRec.relations ?? []],
    ['place', (rawRec.places ?? []).filter((p) => p.kind !== 'archive-vault')],
  ]

  for (const [kind, rows] of entityCollections) {
    for (const row of rows) {
      if (!isSafePathSegment(row?.id)) continue
      const doc = source.getEntity(kind, row.id, { includeStewards: false })
      if (!doc) continue
      const rewritten = rewriteStaticMediaUrls(doc, bakedThumbByHash, origPathByHash)
      await writeCheckedJson(`api/entity/${kind}/${row.id}.json`, rewritten)
      jsonCounts.entityFiles++
      if (kind === 'work') jsonCounts.entityWorks++
      if (kind === 'text') jsonCounts.entityTexts++
    }
  }

  const lineageIds = new Set()
  for (const w of rawRec.works ?? []) {
    if (isSafePathSegment(w?.id)) lineageIds.add(w.id)
  }
  for (const t of rawRec.texts ?? []) {
    if (isSafePathSegment(t?.id)) lineageIds.add(t.id)
  }
  for (const id of [...lineageIds].sort()) {
    const lineage = source.getLineage(id)
    await writeCheckedJson(`api/lineage/${id}.json`, rewriteStaticMediaUrls(lineage, bakedThumbByHash, origPathByHash))
    jsonCounts.lineageFiles++
  }

  const totalFilesWithoutManifest =
    viewerStats.files +
    jsonCounts.apiFiles +
    jsonCounts.roomViewFiles +
    jsonCounts.entityFiles +
    jsonCounts.lineageFiles +
    mediaEntries.length +
    bakedThumbByHash.size

  const totalBytesWithoutManifest = viewerStats.bytes + jsonBytes + mediaOriginalBytes + mediaThumbBytes

  // The media manifest carries the time of the export; the media themselves are named by digest in the record.
  const walkDigest = digestByPath.get('api/walk-manifest.json')
  digestByPath.delete('media/sha256/manifest.json')
  const revision = digest([...digestByPath].map(([rel, sum]) => `${sum} ${rel}\n`).sort().join(''))

  const deployManifest = {
    schemaVersion: 'solworld.static-bundle/v1',
    generatedAt: new Date().toISOString(),
    ...(gestationPreview ? { gestationPreview: true, robots: GESTATION_PREVIEW_ROBOTS } : {}),
    agent: {
      id: agentId,
      name: rawRec.agent?.name ?? agentId,
    },
    gitHead: rawPackInfo.drivers.gitRecord.gitHead ?? null,
    revision,
    walkDigest,
    privacyFence: {
      publicOnly: true,
      stewardsIncluded: false,
      legacyRoutesExcluded: true,
      privateRoomsExcluded: true,
      interiorSelfMemoryExcluded: true,
      sealedCountsOmitted: true,
      verifiedZeroForbiddenLeaks: true,
    },
    thumbnailer: {
      skipped: Boolean(skipThumbs),
      width: skipThumbs ? null : clampedWidth,
      backend: thumbCache.stats().backend,
    },
    counts: {
      totalFiles: totalFilesWithoutManifest + 1,
      viewerAssets: viewerStats.files,
      apiFiles: jsonCounts.apiFiles,
      roomViewFiles: jsonCounts.roomViewFiles,
      entityFiles: jsonCounts.entityFiles,
      entityWorks: jsonCounts.entityWorks,
      entityTexts: jsonCounts.entityTexts,
      lineageFiles: jsonCounts.lineageFiles,
      mediaOriginals: mediaEntries.length,
      mediaThumbs: bakedThumbByHash.size,
      mediaMissing: missingHashes.length,
    },
    size: {
      totalBytes: totalBytesWithoutManifest,
      totalMB: Number((totalBytesWithoutManifest / (1024 * 1024)).toFixed(3)),
      viewerBytes: viewerStats.bytes,
      jsonBytes,
      mediaOriginalBytes,
      mediaThumbBytes,
    },
    cacheControl: CACHE_CONTROL_RULES,
  }

  const manifestText = JSON.stringify(deployManifest, null, 2) + '\n'
  assertPublicPrivacyFence('DEPLOY-MANIFEST.json', manifestText, forbiddenPaths, privacyPatterns)
  writeFileSync(join(absOutDir, 'DEPLOY-MANIFEST.json'), manifestText, 'utf8')

  return { outDir: absOutDir, manifest: deployManifest }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.help) {
      printUsage()
      process.exit(0)
    }
    console.error('npm run show -- --house=<home> is the new name for this. The old one goes in the next version.')
    const { outDir, manifest } = await exportStaticBundle(args)
    if (manifest.gestationPreview) {
      console.warn('GESTATION PREVIEW: steward preview of a sheltered record (noindex, nofollow); not a public release.')
    }
    console.log(`STATIC BUNDLE READY: ${outDir}`)
    console.log(
      `AGENT: ${manifest.agent.id}@${String(manifest.gitHead ?? 'local').slice(0, 7)}  ` +
      `FILES: ${manifest.counts.totalFiles}  SIZE: ${manifest.size.totalMB} MB`,
    )
    console.log(
      `BREAKDOWN: viewer=${manifest.counts.viewerAssets}, api=${manifest.counts.apiFiles}, ` +
      `entities=${manifest.counts.entityFiles} (works=${manifest.counts.entityWorks}, texts=${manifest.counts.entityTexts}), ` +
      `lineage=${manifest.counts.lineageFiles}, media=${manifest.counts.mediaOriginals} originals + ${manifest.counts.mediaThumbs} thumbs` +
      (manifest.counts.mediaMissing ? ` (${manifest.counts.mediaMissing} missing)` : ''),
    )
  } catch (err) {
    console.error(`export-static-bundle failed: ${err?.message ?? err}`)
    process.exit(1)
  }
}
