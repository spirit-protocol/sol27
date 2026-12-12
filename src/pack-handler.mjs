// Hardened Layer 3 Spatial Pack HTTP Handler (sol27-compatible zero-framework node:http).
//
// Security & performance invariants:
//   - Fail-closed stewards auth: `authorizeStewards` defaults to `() => false` (403 on unauthorized ?stewards=1).
//   - Optional local dev routes (/pack/*, /blob-art/*) are DISABLED by default (`enableLegacyRoutes: false`).
//   - Non-blocking async streaming + HTTP Range support (206 Partial Content) on /media/sha256/:hash,
//     plus optional `mediaHandler(req, res, { hash, width })` delegation to sharp WebP CAS.
//   - Dynamically hydrates index.html <title>, OpenGraph/Twitter meta tags, and #hud-agent from the active record.
//   - Zero module-level singletons: all state/caches live inside createSpatialPackHandler(opts).
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { extname, join, normalize } from 'node:path'
import { createSpatialRecordSource } from '../tools/record-adapter.mjs'
import { isValidSha256 } from '../tools/media-resolver.mjs'
import { loadPrivacyPatterns, scrubStreetAddress, scrubText } from '../tools/record/privacy-fence.mjs'
import { clampThumbWidth } from '../tools/thumb.mjs'
import { approachTarget, projectRoomView, resolvePublicOrigin } from '../tools/room-view.mjs'
import { createMcpDispatcher } from '../mcp-server.mjs'
import { createShelterProbe, GESTATION_PREVIEW_ROBOTS, gestationRefusalMessage } from '../tools/record/gestation.mjs'

const PALACE_ROOT = join(import.meta.dirname, '..')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.spz': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

const BULK_ENTITY_KINDS = new Set(['generation', 'motion', 'x-post', 'ig-post'])
const HASH_EXTRACT_RE = /(?:sha256:|\/media\/(?:sha256|cas)\/|cas:)([a-f0-9]{64})/gi
const BARE_HASH_RE = /^[a-f0-9]{64}$/i

function addHashesFromValue(set, val) {
  if (typeof val !== 'string' || !val) return
  const trimmed = val.trim()
  if (BARE_HASH_RE.test(trimmed)) {
    set.add(trimmed.toLowerCase())
    return
  }
  HASH_EXTRACT_RE.lastIndex = 0
  let m
  while ((m = HASH_EXTRACT_RE.exec(trimmed)) !== null) {
    set.add(m[1].toLowerCase())
  }
}

function collectHashesFromItem(set, item) {
  if (!item || typeof item !== 'object') return
  for (const key of [
    'sha256',
    'pointer',
    'image',
    'wallImage',
    'thumbUrl',
    'counterpartImage',
    'videoUrl',
    'audioUrl',
    'posterUrl',
    'frameImage',
    'url',
    'wallUrl',
  ]) {
    addHashesFromValue(set, item[key])
  }
  if (item.mediaPointer) collectHashesFromItem(set, item.mediaPointer)
  if (item.counterpartMediaPointer) collectHashesFromItem(set, item.counterpartMediaPointer)
  if (Array.isArray(item.assets)) {
    for (const a of item.assets) collectHashesFromItem(set, a)
  }
}

function collectPublicMediaHashes(rec) {
  const hashes = new Set()
  if (!rec || typeof rec !== 'object') return hashes
  if (rec.agent) collectHashesFromItem(hashes, rec.agent)
  for (const list of [rec.works, rec.texts, rec.exhibitions, rec.places]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      collectHashesFromItem(hashes, item)
      if (Array.isArray(item?.items)) {
        for (const child of item.items) collectHashesFromItem(hashes, child)
      }
      if (Array.isArray(item?.films)) {
        for (const film of item.films) collectHashesFromItem(hashes, film)
      }
    }
  }
  return hashes
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function createSpatialPackHandler(rawOptions = {}) {
  const {
    palaceRoot = PALACE_ROOT,
    recordDir = process.env.SOL27_RECORD_DIR ?? join(palaceRoot, 'example-record'),
    casDir: explicitCasDir = process.env.SOLWORLD_MEDIA_CAS ?? '',
    spatialLayoutPath = process.env.SOLWORLD_SPATIAL_LAYOUT ?? '',
    legacyPackDir = '',
    blobHost = '',
    mountPrefix = '',
    publicOrigin = '',
    allowHosts = [],
    enableLegacyRoutes = false,
    studioPreviewMode = false,
    authorizeStewards = () => false,
    mediaHandler = null,
    rateLimit = { burst: 60, refillPerMin: 30, bypassLoopback: true },
    maxPublicWidth = null,
    viewingRoom = null,
    extraAgents = {},
    allowGestationPreview = false,
  } = rawOptions

  const casDir =
    explicitCasDir ||
    (recordDir && existsSync(join(recordDir, 'cas', 'sha256')) ? join(recordDir, 'cas', 'sha256') : '')

  // When running in public cloud (`enableLegacyRoutes: false` explicitly passed, `--no-legacy`, `SOLWORLD_DISABLE_LEGACY=1`, or `NODE_ENV=production`),
  // strip private non-manifesto / non-film generation prompts in memory as well.
  const publicOnly = rawOptions.publicOnly !== undefined
    ? Boolean(rawOptions.publicOnly)
    : (rawOptions.enableLegacyRoutes === false || process.env.SOLWORLD_DISABLE_LEGACY === '1' || process.env.NODE_ENV === 'production')

  const staticRecordDir = enableLegacyRoutes ? join(palaceRoot, 'record') : ''
  const roots = [
    ['/three/', join(palaceRoot, 'node_modules/three/')],
    ['/spark/', join(palaceRoot, 'node_modules/@sparkjsdev/spark/dist/')],
    ['/src/', join(palaceRoot, 'src/')],
  ]

  const source = createSpatialRecordSource({
    recordDir,
    casDir,
    spatialLayoutPath,
    legacyPackDir,
    staticRecordDir,
    allowHosts,
    viewingRoom,
    publicOnly,
    publicOrigin: publicOrigin || process.env.SOLWORLD_PUBLIC_ORIGIN || process.env.SOL27_PUBLIC_ORIGIN || '',
  })

  // Every record this handler can serve gets its own shelter probe. extraAgentMap is refilled on each request
  // with only the extra agents that may be served right now (see the gestation check in handle()).
  const primaryShelterProbe = createShelterProbe(recordDir)
  const extraAgentEntries = []
  const extraAgentMap = new Map()
  if (extraAgents && typeof extraAgents === 'object') {
    for (const [k, v] of Object.entries(extraAgents)) {
      if (v && typeof v.getRecord === 'function') {
        extraAgentEntries.push([k.toLowerCase(), v, createShelterProbe(v.recordDir ?? '')])
        extraAgentMap.set(k.toLowerCase(), v)
      }
    }
  }
  const sourceForAgent = (agentParam) => {
    const k = String(agentParam ?? '').trim().toLowerCase()
    if (k && extraAgentMap.has(k)) return extraAgentMap.get(k)
    return source
  }

  const mcpDispatcher = createMcpDispatcher(source)
  const blobCache = new Map()
  const jsonGzipCache = new Map()
  const staticGzipCache = new Map()
  const rateBuckets = new Map()
  const genQueryRateBuckets = new Map()
  const genImgRateBuckets = new Map()

  const MCP_SECURITY_HEADERS = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'SAMEORIGIN',
  }
  const SECURITY_HEADERS = {
    ...MCP_SECURITY_HEADERS,
    'x-robots-tag': 'noai, noimageai',
  }
  const GENERATIONS_ROBOTS_HEADER = {
    'x-robots-tag': 'noindex, noimageindex, noarchive, noai, noimageai',
  }

  let cachedPublicHashKey = null
  let cachedPublicHashes = new Set()

  function getPublicMediaHashes() {
    const built = source.getRecord('', { includeStewards: false, source: 'git-record' })
    const head = built?.sourceInfo?.gitHead ?? 'no-git'
    const extraKeys = []
    for (const [k, v] of extraAgentMap) {
      if (!v.isAvailable || v.isAvailable()) {
        const eb = v.getRecord(k, { includeStewards: false })
        extraKeys.push(`${k}:${eb?.sourceInfo?.gitHead ?? 'none'}`)
      }
    }
    const cacheKey = `${head}|${extraKeys.join(',')}`
    if (cacheKey === cachedPublicHashKey) return cachedPublicHashes
    const hashes = collectPublicMediaHashes(built?.rec)
    for (const [k, v] of extraAgentMap) {
      if (!v.isAvailable || v.isAvailable()) {
        const eb = v.getRecord(k, { includeStewards: false })
        for (const h of collectPublicMediaHashes(eb?.rec)) hashes.add(h)
      }
    }
    cachedPublicHashKey = cacheKey
    cachedPublicHashes = hashes
    return hashes
  }

  const recordPrivacyPatterns = loadPrivacyPatterns(recordDir)

  function sanitizeEntityDocForPublic(doc, kind) {
    if (!doc || typeof doc !== 'object') return doc
    const scrubFence = (val) => (typeof val === 'string' ? scrubStreetAddress(scrubText(val, recordPrivacyPatterns)) : val)
    const scrubMarkersOnly = (val) => (typeof val === 'string' ? scrubText(val, recordPrivacyPatterns) : val)
    const next = { ...doc }
    if (kind === 'text') {
      for (const k of ['text', 'articleBody', 'description', 'excerpt', 'fullText', 'name', 'title', 'subtitle']) {
        if (typeof next[k] === 'string') next[k] = scrubFence(next[k])
      }
      if (next.entity && typeof next.entity === 'object') {
        const ent = { ...next.entity }
        for (const k of ['fullText', 'excerpt', 'title', 'subtitle', 'note', 'description', 'text']) {
          if (typeof ent[k] === 'string') ent[k] = scrubFence(ent[k])
        }
        next.entity = ent
      }
      return next
    }
    if (kind === 'claim') {
      for (const k of ['text', 'claimReviewed', 'name', 'title']) {
        if (typeof next[k] === 'string') next[k] = scrubFence(next[k])
      }
      if (next.entity && typeof next.entity === 'object') {
        const ent = { ...next.entity }
        for (const k of ['valueText', 'value', 'note', 'description', 'text']) {
          if (typeof ent[k] === 'string') ent[k] = scrubFence(ent[k])
        }
        next.entity = ent
      }
      return next
    }
    if (next.entity && typeof next.entity === 'object') {
      const ent = { ...next.entity }
      for (const k of ['note', 'publicBio', 'agentNote', 'fact', 'decision', 'summary', 'description']) {
        if (typeof ent[k] === 'string') ent[k] = scrubMarkersOnly(ent[k])
      }
      next.entity = ent
    }
    return next
  }

  function resolveMaxCapWidth() {
    return Number.isFinite(Number(maxPublicWidth)) && Number(maxPublicWidth) > 0
      ? clampThumbWidth(Number(maxPublicWidth))
      : null
  }

  function buildHtmlCspHeader(url) {
    const frameOrigins = new Set(["'self'"])
    const addHttpsOrigin = (rawUrl) => {
      if (typeof rawUrl !== 'string' || !rawUrl.trim()) return
      try {
        const u = new URL(rawUrl.trim())
        if (u.protocol === 'https:') {
          frameOrigins.add(u.origin)
          const bare = u.hostname.replace(/^www\./i, '')
          if (bare && bare.includes('.')) {
            frameOrigins.add(`https://${bare}`)
            frameOrigins.add(`https://www.${bare}`)
          }
        }
      } catch {
        // Ignore relative or non-URL strings
      }
    }
    const collectFromRecord = (rec) => {
      if (!rec) return
      addHttpsOrigin(rec.agent?.site ?? rec.agent?.website)
      for (const p of rec.places ?? []) {
        addHttpsOrigin(p?.liveEndpoint?.url)
      }
    }

    const reqAgent = String(url?.searchParams?.get('agent') ?? '').trim().toLowerCase()
    const primaryId = source.getPackInfo()?.drivers?.gitRecord?.agentId ?? ''
    if (reqAgent && extraAgentMap.has(reqAgent)) {
      collectFromRecord(extraAgentMap.get(reqAgent).getRecord(reqAgent, { includeStewards: false })?.rec)
    } else if (primaryId) {
      collectFromRecord(source.getRecord(primaryId, { includeStewards: false, source: 'git-record' })?.rec)
      for (const [k, v] of extraAgentMap) {
        if (!v.isAvailable || v.isAvailable()) {
          collectFromRecord(v.getRecord(k, { includeStewards: false })?.rec)
        }
      }
    }

    const frameSrc = [...frameOrigins].join(' ')
    return {
      'content-security-policy': `default-src 'self'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; frame-src ${frameSrc}; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'`,
    }
  }

  function resolveActiveRecordForHtml(url) {
    const reqAgent = String(url?.searchParams?.get('agent') ?? '').trim().toLowerCase()
    if (reqAgent && extraAgentMap.has(reqAgent)) {
      return extraAgentMap.get(reqAgent).getRecord(reqAgent, { includeStewards: false })
    }
    const primaryId = source.getPackInfo()?.drivers?.gitRecord?.agentId ?? ''
    if (primaryId) {
      return source.getRecord(primaryId, { includeStewards: false, source: 'git-record' })
    }
    return null
  }

  function hydrateIndexHtml(rawHtml, rec) {
    const agentName = String(rec?.agent?.name ?? '').trim()
    if (!agentName) return rawHtml
    const pageTitle = `${agentName} · Walkable Archive & Museum`
    const pageDesc = String(
      rec?.agent?.tagline ||
        rec?.agent?.welcomeIntro ||
        `Walk ${agentName}'s 3D galleries, catalogue raisonné, and canonical record. Built on sol27.`,
    ).trim()
    const escName = escapeHtml(agentName)
    const escTitle = escapeHtml(pageTitle)
    const escDesc = escapeHtml(pageDesc)

    return rawHtml
      .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escTitle}</title>`)
      .replace(/<meta\s+name="description"\s+content="[^"]*">/i, `<meta name="description" content="${escDesc}">`)
      .replace(/<meta\s+property="og:title"\s+content="[^"]*">/i, `<meta property="og:title" content="${escTitle}">`)
      .replace(/<meta\s+property="og:description"\s+content="[^"]*">/i, `<meta property="og:description" content="${escDesc}">`)
      .replace(/<meta\s+name="twitter:title"\s+content="[^"]*">/i, `<meta name="twitter:title" content="${escTitle}">`)
      .replace(/<meta\s+name="twitter:description"\s+content="[^"]*">/i, `<meta name="twitter:description" content="${escDesc}">`)
      .replace(/<span\s+id="hud-agent">[\s\S]*?<\/span>/i, `<span id="hud-agent">${escName}</span>`)
  }

  function extractClientIp(req) {
    const cfAddr = req.headers['cloudfront-viewer-address']
    if (typeof cfAddr === 'string' && cfAddr.trim()) {
      const cleaned = cfAddr.trim()
      const m = /^\[([^\]]+)\]:\d+$/.exec(cleaned) ?? /^([^:]+):\d+$/.exec(cleaned)
      return (m ? m[1] : cleaned).toLowerCase()
    }
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff.trim()) {
      const hops = xff.split(',').map((s) => s.trim()).filter(Boolean)
      if (hops.length) return hops[hops.length - 1].toLowerCase()
    }
    return String(req.socket?.remoteAddress ?? 'unknown').toLowerCase()
  }

  function checkBucketRateLimit(req, res, { buckets, burst, refillPerMin, retryAfterFixed = null, extraHeaders = null }) {
    if (!rateLimit || rateLimit === false) return true
    const rawIp = extractClientIp(req)
    const socketIp = String(req.socket?.remoteAddress ?? '').toLowerCase()
    const isDirectLoopback = (socketIp === '127.0.0.1' || socketIp === '::1' || socketIp === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'] && !req.headers['cloudfront-viewer-address']
    if (rateLimit.bypassLoopback !== false && isDirectLoopback) return true
    const safeBurst = Math.max(1, Number(burst))
    const refillPerMs = Math.max(1, Number(refillPerMin)) / 60000
    const now = Date.now()
    let b = buckets.get(rawIp)
    if (!b) {
      if (buckets.size >= 2000) buckets.delete(buckets.keys().next().value)
      b = { tokens: safeBurst, last: now }
      buckets.set(rawIp, b)
    } else {
      b.tokens = Math.min(safeBurst, b.tokens + (now - b.last) * refillPerMs)
      b.last = now
    }
    if (b.tokens < 1) {
      const retryAfterSec = retryAfterFixed ?? Math.max(1, Math.ceil((1 - b.tokens) / (refillPerMs * 1000)))
      res.writeHead(429, {
        ...SECURITY_HEADERS,
        ...(extraHeaders ?? {}),
        'content-type': TYPES['.json'],
        'retry-after': String(retryAfterSec),
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({ error: 'rate limit exceeded', retryAfterSec }))
      return false
    }
    b.tokens -= 1
    return true
  }

  function checkRateLimit(req, res, extraHeaders = null) {
    return checkBucketRateLimit(req, res, {
      buckets: rateBuckets,
      burst: rateLimit?.burst ?? 60,
      refillPerMin: rateLimit?.refillPerMin ?? 30,
      extraHeaders,
    })
  }

  function checkGenQueryRateLimit(req, res) {
    return checkBucketRateLimit(req, res, {
      buckets: genQueryRateBuckets,
      burst: rateLimit?.genQueryBurst ?? 60,
      refillPerMin: rateLimit?.genQueryRefillPerMin ?? 60,
      retryAfterFixed: 60,
      extraHeaders: GENERATIONS_ROBOTS_HEADER,
    })
  }

  function checkGenImgRateLimit(req, res) {
    return checkBucketRateLimit(req, res, {
      buckets: genImgRateBuckets,
      burst: rateLimit?.genImgBurst ?? 240,
      refillPerMin: rateLimit?.genImgRefillPerMin ?? 240,
      retryAfterFixed: 60,
      extraHeaders: GENERATIONS_ROBOTS_HEADER,
    })
  }

  function sendJson(req, res, obj, statusOrOpts = 200) {
    const opts = typeof statusOrOpts === 'number' ? { status: statusOrOpts } : (statusOrOpts ?? {})
    const status = opts.status ?? 200
    const baseEtag = opts.etag ?? null
    const cacheControl = opts.cacheControl ?? (baseEtag ? 'public, max-age=60, s-maxage=300' : 'no-store')
    const extraHeaders = opts.headers ?? {}

    const raw = Buffer.from(JSON.stringify(obj))
    const contentHash = baseEtag ? createHash('sha256').update(raw).digest('hex').slice(0, 12) : null
    const etag = baseEtag
      ? `"${String(baseEtag).replace(/^"|"$/g, '')}:${contentHash}"`
      : null

    if (etag && req?.headers?.['if-none-match'] === etag) {
      res.writeHead(304, { ...SECURITY_HEADERS, ...extraHeaders, etag, 'cache-control': cacheControl, vary: 'accept-encoding' })
      res.end()
      return
    }

    const acceptGzip = /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] ?? ''))
    let body
    let isGzipped = false
    if (etag && acceptGzip && jsonGzipCache.has(etag)) {
      body = jsonGzipCache.get(etag)
      isGzipped = true
    } else {
      if (acceptGzip && raw.length > 1024) {
        body = gzipSync(raw, { level: 6 })
        isGzipped = true
        if (etag) {
          if (jsonGzipCache.size >= 24) jsonGzipCache.delete(jsonGzipCache.keys().next().value)
          jsonGzipCache.set(etag, body)
        }
      } else {
        body = raw
      }
    }
    const headers = {
      ...SECURITY_HEADERS,
      ...extraHeaders,
      'content-type': TYPES['.json'],
      'content-length': body.length,
      'cache-control': cacheControl,
      vary: 'accept-encoding',
    }
    if (etag) headers.etag = etag
    if (isGzipped) headers['content-encoding'] = 'gzip'
    res.writeHead(status, headers)
    if (req?.method === 'HEAD') { res.end(); return }
    res.end(body)
  }

  function readRequestBody(req, maxBytes = 65536) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', (chunk) => {
        total += chunk.length
        if (total > maxBytes) {
          reject(Object.assign(new Error('request body too large'), { status: 413 }))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function fileFor(pathname) {
    if (pathname === '/' || pathname === '/index.html') return join(palaceRoot, 'index.html')
    let rel
    try { rel = normalize(decodeURIComponent(pathname)) } catch { return null }
    if (rel.includes('..') || /\.mjs$/i.test(rel)) return null
    for (const [prefix, root] of roots) {
      if (rel.startsWith(prefix)) return join(root, rel.slice(prefix.length))
    }
    return null
  }

  async function serveBlob(rawSub, res) {
    if (!enableLegacyRoutes || !blobHost) { res.writeHead(404).end(); return }
    const clean = rawSub.replace(/^\/+/, '')
    if (!clean || clean.includes('..') || !/\.(?:jpe?g|png|webp)$/i.test(clean)) {
      res.writeHead(404).end()
      return
    }
    const cached = blobCache.get(clean)
    if (cached) {
      res.writeHead(200, {
        'content-type': cached.type,
        'content-length': cached.buf.length,
        'cache-control': 'private, max-age=86400',
        'access-control-allow-origin': '*',
      })
      res.end(cached.buf)
      return
    }
    try {
      const up = await fetch(blobHost + clean)
      if (!up.ok) { res.writeHead(up.status).end(); return }
      const type = up.headers.get('content-type') || 'image/jpeg'
      if (!type.startsWith('image/')) { res.writeHead(415).end(); return }
      const buf = Buffer.from(await up.arrayBuffer())
      if (blobCache.size < 80) blobCache.set(clean, { buf, type })
      res.writeHead(200, {
        'content-type': type,
        'content-length': buf.length,
        'cache-control': 'private, max-age=86400',
        'access-control-allow-origin': '*',
      })
      res.end(buf)
    } catch {
      res.writeHead(502).end()
    }
  }

  async function checkStewardsAuth(req, url, res) {
    const wantsStewards = url.searchParams.get('stewards') === '1'
    if (!wantsStewards) return { ok: true, includeStewards: false }
    const allowed = Boolean(await authorizeStewards(req))
    if (!allowed) {
      sendJson(req, res, { error: 'stewards access requires authorization' }, 403)
      return { ok: false, includeStewards: false }
    }
    return { ok: true, includeStewards: true }
  }

  // Steward preview of a sheltered record: every response says noindex, nofollow, whatever headers the route sets.
  const PREVIEW_ROBOTS_VALUE = `${GESTATION_PREVIEW_ROBOTS}, noai, noimageai`
  function forcePreviewRobots(res) {
    res.setHeader('x-robots-tag', PREVIEW_ROBOTS_VALUE)
    const writeHead = res.writeHead
    res.writeHead = function (statusCode, ...rest) {
      const last = rest[rest.length - 1]
      if (last && typeof last === 'object' && !Array.isArray(last)) {
        const headers = {}
        for (const [k, v] of Object.entries(last)) if (k.toLowerCase() !== 'x-robots-tag') headers[k] = v
        headers['x-robots-tag'] = PREVIEW_ROBOTS_VALUE
        rest[rest.length - 1] = headers
      }
      return writeHead.call(this, statusCode, ...rest)
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1')
    let pathname = url.pathname
    if (mountPrefix) {
      const cleanPrefix = mountPrefix.replace(/\/+$/, '')
      if (pathname === cleanPrefix) {
        res.writeHead(301, { location: `${cleanPrefix}/${url.search}` }).end()
        return true
      }
      if (!pathname.startsWith(`${cleanPrefix}/`)) return false
      pathname = pathname.slice(cleanPrefix.length) || '/'
    }

    // ── Sheltered gestation (checked per request, so a record that returns to gestation closes at once) ──
    // Everything this handler serves (viewer, API, media, MCP) derives from the primary record, so a sheltered
    // primary closes all of it. A sheltered extra agent is simply not offered.
    const primarySheltered = primaryShelterProbe()
    if (primarySheltered && !allowGestationPreview) {
      const body = Buffer.from(JSON.stringify({ error: gestationRefusalMessage('This record'), gestation: true }))
      res.writeHead(503, {
        ...SECURITY_HEADERS,
        'x-robots-tag': PREVIEW_ROBOTS_VALUE,
        'content-type': TYPES['.json'],
        'content-length': body.length,
        'cache-control': 'no-store',
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return true
    }
    let shelteredServed = primarySheltered
    extraAgentMap.clear()
    for (const [k, v, probe] of extraAgentEntries) {
      const sheltered = probe()
      if (sheltered && !allowGestationPreview) continue
      shelteredServed = shelteredServed || sheltered
      extraAgentMap.set(k, v)
    }
    if (shelteredServed) forcePreviewRobots(res)

    // ── Read-Only MCP-over-HTTP (Streamable JSON-RPC 2.0) ────────────────────
    if (pathname === '/mcp') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type, accept',
        }).end()
        return true
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST, OPTIONS' }).end()
        return true
      }
      if (!checkRateLimit(req, res)) return true
      let rawBody
      try {
        rawBody = await readRequestBody(req, 65536)
      } catch (e) {
        sendJson(req, res, { jsonrpc: '2.0', id: null, error: { code: -32600, message: e.message } }, e.status ?? 400)
        return true
      }
      let msg
      try {
        msg = JSON.parse(rawBody)
      } catch {
        sendJson(req, res, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
        return true
      }
      const resp = await Promise.resolve(mcpDispatcher.handleRequest(msg))
      if (!resp) {
        res.writeHead(202, { 'access-control-allow-origin': '*' }).end()
        return true
      }
      const outBuf = Buffer.from(JSON.stringify(resp))
      res.writeHead(200, {
        ...MCP_SECURITY_HEADERS,
        'content-type': TYPES['.json'],
        'content-length': outBuf.length,
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      })
      res.end(outBuf)
      return true
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return true
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end()
      return true
    }
    if (pathname === '/og-preview.jpg') {
      const ogPath = join(palaceRoot, 'og-preview.jpg')
      if (!existsSync(ogPath) || !statSync(ogPath).isFile()) {
        res.writeHead(404).end()
        return true
      }
      const st = statSync(ogPath)
      const ogEtag = `"og:${st.size}:${Math.trunc(st.mtimeMs)}"`
      const ogCc = 'public, max-age=86400'
      if (req.headers['if-none-match'] === ogEtag) {
        res.writeHead(304, { ...SECURITY_HEADERS, etag: ogEtag, 'cache-control': ogCc }).end()
        return true
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'image/jpeg',
        'content-length': st.size,
        etag: ogEtag,
        'cache-control': ogCc,
      })
      if (req.method === 'HEAD') { res.end(); return true }
      createReadStream(ogPath).pipe(res)
      return true
    }
    const audioGuideMatch = /^\/audio-guide\/([a-z0-9_-]+)\/([a-z0-9_-]+\.mp3)$/i.exec(pathname)
    if (audioGuideMatch) {
      const recordAgPath = recordDir
        ? join(recordDir, 'audio-guide', audioGuideMatch[1], audioGuideMatch[2])
        : ''
      const palaceAgPath = join(palaceRoot, 'audio-guide', audioGuideMatch[1], audioGuideMatch[2])
      const agPath = recordAgPath && existsSync(recordAgPath) && statSync(recordAgPath).isFile()
        ? recordAgPath
        : palaceAgPath
      if (!existsSync(agPath) || !statSync(agPath).isFile()) {
        res.writeHead(404, SECURITY_HEADERS).end()
        return true
      }
      const st = statSync(agPath)
      const agEtag = `"ag:${st.size}:${Math.trunc(st.mtimeMs)}"`
      const agCc = 'public, max-age=86400'
      const range = req.headers.range
      if (range && /^bytes=\d*-\d*$/i.test(range)) {
        const [rawStart, rawEnd] = range.replace(/^bytes=/i, '').split('-')
        const start = rawStart ? parseInt(rawStart, 10) : 0
        const end = rawEnd ? Math.min(parseInt(rawEnd, 10), st.size - 1) : st.size - 1
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < st.size) {
          res.writeHead(206, {
            ...SECURITY_HEADERS,
            'content-type': 'audio/mpeg',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${st.size}`,
            'content-length': end - start + 1,
            etag: agEtag,
            'cache-control': agCc,
          })
          if (req.method === 'HEAD') { res.end(); return true }
          createReadStream(agPath, { start, end }).pipe(res)
          return true
        }
      }
      if (req.headers['if-none-match'] === agEtag) {
        res.writeHead(304, { ...SECURITY_HEADERS, etag: agEtag, 'cache-control': agCc }).end()
        return true
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'audio/mpeg',
        'accept-ranges': 'bytes',
        'content-length': st.size,
        etag: agEtag,
        'cache-control': agCc,
      })
      if (req.method === 'HEAD') { res.end(); return true }
      createReadStream(agPath).pipe(res)
      return true
    }

    // ── Cloud Healthcheck (AWS App Runner / ECS / ALB) ───────────────────────
    if (pathname === '/healthz') {
      const info = source.getPackInfo()
      sendJson(req, res, {
        ok: true,
        pack: info.pack,
        version: info.version,
        commit: info.drivers?.gitRecord?.gitHead ?? null,
      }, { cacheControl: 'no-store' })
      return true
    }

    // ── Layer 3 Spatial Pack API ─────────────────────────────────────────────
    if (pathname === '/api/pack-info.json') {
      const socketIp = String(req.socket?.remoteAddress ?? '').toLowerCase()
      const isDirectLoopback = (socketIp === '127.0.0.1' || socketIp === '::1' || socketIp === '::ffff:127.0.0.1') &&
        !req.headers['x-forwarded-for'] &&
        !req.headers['cloudfront-viewer-address']
      const packBase = source.getPackInfo()
      const primaryId = packBase?.drivers?.gitRecord?.agentId ?? 'artist'
      const availableAgents = [primaryId]
      for (const [k, v] of extraAgentMap) {
        if (!availableAgents.includes(k) && (!v.isAvailable || v.isAvailable())) availableAgents.push(k)
      }
      sendJson(req, res, {
        ...packBase,
        frameworkUrl: process.env.SOL27_FRAMEWORK_URL || 'https://github.com/spirit-protocol/sol27',
        frameworkLabel: 'Built on sol27',
        legacyRoutesEnabled: Boolean(enableLegacyRoutes),
        studioPreviewMode: Boolean(studioPreviewMode) && isDirectLoopback,
        ...(availableAgents.length > 1 ? { availableAgents } : {}),
        ...(primarySheltered ? { gestationPreview: true } : {}),
      })
      return true
    }

    // ── Unified Entity (JSON-LD + @commit pin) & Cross-Modal Lineage API ─────
    const entityMatch = /^\/api\/entity\/([a-z0-9-]+)\/([^/]+)\.json$/i.exec(pathname)
    if (entityMatch) {
      const kind = entityMatch[1].toLowerCase()
      const isBulkKind = BULK_ENTITY_KINDS.has(kind)
      const robotsHeaders = isBulkKind ? GENERATIONS_ROBOTS_HEADER : {}
      if (isBulkKind && !checkRateLimit(req, res, GENERATIONS_ROBOTS_HEADER)) return true
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      let entityId
      try { entityId = decodeURIComponent(entityMatch[2]) } catch {
        sendJson(req, res, { error: 'bad entity id' }, { status: 400, headers: robotsHeaders })
        return true
      }
      const targetSrc = sourceForAgent(url.searchParams.get('agent')) ?? source
      const rawDoc = targetSrc.getEntity(kind, entityId, { includeStewards: auth.includeStewards })
      if (!rawDoc) {
        sendJson(req, res, { error: 'entity not found' }, { status: 404, headers: robotsHeaders })
        return true
      }
      const doc = auth.includeStewards ? rawDoc : sanitizeEntityDocForPublic(rawDoc, kind)
      const etag = `"entity:${url.searchParams.get('agent') || 'primary'}:${kind}:${entityId}:${doc.commit ?? 'local'}:${auth.includeStewards ? 's' : 'p'}"`
      sendJson(req, res, doc, { etag, headers: robotsHeaders })
      return true
    }

    const lineageMatch = /^\/api\/lineage\/([^/]+)\.json$/i.exec(pathname)
    if (lineageMatch) {
      let lineageId
      try { lineageId = decodeURIComponent(lineageMatch[1]) } catch { sendJson(req, res, { error: 'bad lineage id' }, 400); return true }
      const targetSrc = sourceForAgent(url.searchParams.get('agent')) ?? source
      const lin = typeof targetSrc.getLineage === 'function'
        ? targetSrc.getLineage(lineageId)
        : source.getLineage(lineageId)
      sendJson(req, res, lin)
      return true
    }

    // ── Unified Cross-Modal Search, Walk Manifest (Data) & Public Record Diff ──
    if (pathname === '/api/search.json') {
      if (!checkRateLimit(req, res)) return true
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      const rawKinds = url.searchParams.get('kinds') ?? ''
      const kinds = rawKinds ? rawKinds.split(',').map((s) => s.trim()).filter(Boolean) : null
      const targetSrc = sourceForAgent(url.searchParams.get('agent')) ?? source
      const out = targetSrc.search({
        q: url.searchParams.get('q') ?? '',
        kinds,
        month: url.searchParams.get('month') ?? '',
        limit: Number(url.searchParams.get('limit') ?? 40),
        includeStewards: auth.includeStewards,
      })
      sendJson(req, res, out)
      return true
    }

    if (pathname === '/api/walk-manifest.json') {
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      const exhibitionSlug = url.searchParams.get('exhibition') ?? ''
      const room = url.searchParams.get('room') ?? ''
      const walk = url.searchParams.get('walk') ?? ''
      const agentKey = url.searchParams.get('agent') ?? ''
      const targetSrc = sourceForAgent(agentKey) ?? source
      const manifest = typeof targetSrc.getWalkManifest === 'function'
        ? targetSrc.getWalkManifest({ includeStewards: auth.includeStewards, exhibitionSlug, room, walk })
        : source.getWalkManifest({ includeStewards: auth.includeStewards, exhibitionSlug, room, walk })
      if (!manifest) { sendJson(req, res, { error: 'walk manifest unavailable' }, 404); return true }
      const etag = `"walk:${agentKey || 'primary'}:${manifest.commit}:${auth.includeStewards ? 's' : 'p'}:${exhibitionSlug || 'std'}:${room || 'all'}:${walk || 'all'}"`
      sendJson(req, res, manifest, { etag })
      return true
    }

    if (pathname === '/llms.txt') {
      const agentKey = url.searchParams.get('agent') ?? ''
      const exhibitionSlug = url.searchParams.get('exhibition') ?? ''
      const targetSrc = sourceForAgent(agentKey) ?? source
      const activeBuilt = resolveActiveRecordForHtml(url)
      const origin = resolvePublicOrigin({
        origin: publicOrigin,
        headers: req.headers,
        mountPrefix,
        record: activeBuilt?.rec ?? null,
      })
      const text = typeof targetSrc.getLlmsTxt === 'function'
        ? targetSrc.getLlmsTxt({ origin, exhibitionSlug })
        : source.getLlmsTxt({ origin, exhibitionSlug })
      if (!text) { res.writeHead(404, SECURITY_HEADERS).end(); return true }
      const body = Buffer.from(text, 'utf8')
      const etag = `"llms:${createHash('sha256').update(body).digest('hex').slice(0, 12)}"`
      const cc = 'public, max-age=60, s-maxage=300'
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ...SECURITY_HEADERS, etag, 'cache-control': cc }).end()
        return true
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'text/plain; charset=utf-8',
        'content-length': body.length,
        etag,
        'cache-control': cc,
      })
      if (req.method === 'HEAD') { res.end(); return true }
      res.end(body)
      return true
    }

    const roomViewMatch = /^\/api\/room-view\/([^/]+?)(?:\.json)?$/i.exec(pathname)
    if (roomViewMatch) {
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      let slugParam
      try { slugParam = decodeURIComponent(roomViewMatch[1]) } catch {
        sendJson(req, res, { error: 'bad room slug' }, 400)
        return true
      }
      const exhibitionSlug = url.searchParams.get('exhibition') ?? ''
      const agentKey = url.searchParams.get('agent') ?? ''
      const targetSrc = sourceForAgent(agentKey) ?? source
      const roomView = typeof targetSrc.getRoomView === 'function'
        ? targetSrc.getRoomView(slugParam, { includeStewards: auth.includeStewards, exhibitionSlug })
        : source.getRoomView(slugParam, { includeStewards: auth.includeStewards, exhibitionSlug })
      if (!roomView) {
        const manifest = typeof targetSrc.getWalkManifest === 'function'
          ? targetSrc.getWalkManifest({ includeStewards: auth.includeStewards, exhibitionSlug })
          : null
        sendJson(req, res, {
          error: `room not found: ${slugParam}`,
          availableRooms: (manifest?.rooms ?? []).map((r) => ({ id: r.id, slug: r.slug, title: r.title })),
        }, 404)
        return true
      }

      const approachParam = url.searchParams.get('approach')
      const hasPoseQuery =
        url.searchParams.has('x') ||
        url.searchParams.has('z') ||
        url.searchParams.has('yaw') ||
        url.searchParams.has('yaw_deg') ||
        url.searchParams.has('face') ||
        url.searchParams.has('fov') ||
        url.searchParams.has('fov_deg')
      const fovParam = url.searchParams.get('fov') ?? url.searchParams.get('fov_deg')
      const fovDeg = fovParam !== null && fovParam !== '' && Number.isFinite(Number(fovParam)) ? Number(fovParam) : 78

      if (approachParam && approachParam.trim()) {
        const approached = approachTarget(roomView, approachParam.trim(), { fovDeg })
        if (!approached) {
          sendJson(req, res, {
            error: `target not found in room "${roomView.room.slug}": ${approachParam}`,
            availableTargets: [
              ...roomView.walls.west,
              ...roomView.walls.north,
              ...roomView.walls.east,
              ...roomView.walls.south,
            ].map((it) => ({ marker: it.marker, id: it.id, title: it.title, wall: it.wall })),
          }, 404)
          return true
        }
        sendJson(req, res, {
          ...roomView,
          approached: approached.item,
          perception: approached.perception,
        }, { cacheControl: 'no-store' })
        return true
      }

      if (hasPoseQuery) {
        const perception = projectRoomView(roomView, {
          x: url.searchParams.get('x'),
          z: url.searchParams.get('z'),
          yawDeg: url.searchParams.get('yaw') ?? url.searchParams.get('yaw_deg'),
          face: url.searchParams.get('face'),
          fovDeg,
        })
        sendJson(req, res, {
          ...roomView,
          perception,
        }, { cacheControl: 'no-store' })
        return true
      }

      const etag = `"rv:${agentKey || 'primary'}:${roomView.room.slug}:${roomView.commit}:${auth.includeStewards ? 's' : 'p'}:${exhibitionSlug || 'std'}"`
      sendJson(req, res, roomView, { etag })
      return true
    }

    if (pathname === '/api/diff.json') {
      const from = url.searchParams.get('from') ?? 'HEAD~1'
      const to = url.searchParams.get('to') ?? 'HEAD'
      const diff = source.getDiff({ from, to })
      const status = diff.ok || diff.supported === false ? 200 : 400
      sendJson(req, res, diff, { status })
      return true
    }

    // ── Local-Preview Viewing Room API (OFF by default; strictly private/no-store) ──
    if (pathname === '/api/viewing-room/films.json') {
      if (!source.viewingRoom?.available) { res.writeHead(404).end(); return true }
      sendJson(req, res, {
        roomId: source.viewingRoom.roomId,
        roomTitle: source.viewingRoom.roomTitle,
        wallLabel: source.viewingRoom.wallLabel,
        localPreviewOnly: source.viewingRoom.localPreviewOnly,
        workInProgress: Boolean(source.viewingRoom.workInProgress),
        publicReleaseApproved: source.viewingRoom.publicReleaseApproved,
        films: source.viewingRoom.listFilms(),
      }, { cacheControl: source.viewingRoom.localPreviewOnly ? 'private, no-store' : 'public, max-age=60, stale-while-revalidate=300' })
      return true
    }

    const vrFileMatch = /^\/api\/viewing-room\/films\/([^/]+)\/(video\.mp4|video-light\.mp4|captions\.vtt|chapters\.vtt|manifest\.json|film\.jsonld|transcript\.md)$/i.exec(pathname)
    if (vrFileMatch) {
      if (!source.viewingRoom?.available) { res.writeHead(404).end(); return true }
      let filmId
      try { filmId = decodeURIComponent(vrFileMatch[1]) } catch { res.writeHead(400).end(); return true }
      const kindMap = {
        'video.mp4': 'video',
        'video-light.mp4': 'light-video',
        'captions.vtt': 'captions',
        'chapters.vtt': 'chapters',
        'manifest.json': 'manifest',
        'film.jsonld': 'jsonld',
        'transcript.md': 'transcript',
      }
      const kind = kindMap[vrFileMatch[2].toLowerCase()]
      const file = source.viewingRoom.getFilmFile(filmId, kind)
      if (!file) { res.writeHead(404).end(); return true }
      if (file.redirectUrl) {
        const loc = file.redirectUrl.startsWith('./') ? `/${file.redirectUrl.slice(2)}` : file.redirectUrl
        res.writeHead(302, { ...SECURITY_HEADERS, location: loc, 'cache-control': 'public, max-age=300' }).end()
        return true
      }
      const st = statSync(file.path)
      const total = st.size
      const baseHeaders = {
        ...SECURITY_HEADERS,
        'content-type': file.mime,
        'accept-ranges': 'bytes',
        'cache-control': source.viewingRoom.localPreviewOnly ? 'private, no-store' : 'public, max-age=300',
      }
      const rangeHeader = req.headers.range
      if (rangeHeader && /^bytes=\d*-\d*$/i.test(String(rangeHeader).trim())) {
        const [, rawStart, rawEnd] = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
        let start = rawStart === '' ? 0 : Number(rawStart)
        let end = rawEnd === '' ? total - 1 : Math.min(Number(rawEnd), total - 1)
        if (rawStart === '' && rawEnd !== '') {
          const suffixLen = Number(rawEnd)
          start = Math.max(0, total - suffixLen)
          end = total - 1
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
          res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${total}` }).end()
          return true
        }
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': end - start + 1,
        })
        if (req.method === 'HEAD') { res.end(); return true }
        createReadStream(file.path, { start, end }).pipe(res)
        return true
      }
      res.writeHead(200, { ...baseHeaders, 'content-length': total })
      if (req.method === 'HEAD') { res.end(); return true }
      createReadStream(file.path).pipe(res)
      return true
    }

    // ── Generated Outputs & Prompts Archive API (Studio, Chat, Early Archive, Manifestos) ──
    if (pathname === '/api/generations/summary.json') {
      sendJson(
        req,
        res,
        source.generations?.available ? source.generations.getSummary() : { available: false, total: 0 },
        { headers: GENERATIONS_ROBOTS_HEADER },
      )
      return true
    }
    if (pathname === '/api/generations/query.json') {
      if (!checkGenQueryRateLimit(req, res)) return true
      if (!source.generations?.available) {
        sendJson(req, res, { total: 0, page: 1, pages: 1, items: [] }, { headers: GENERATIONS_ROBOTS_HEADER })
        return true
      }
      const rawLimit = Number(url.searchParams.get('limit') ?? 24)
      const cappedLimit = Math.max(1, Math.min(24, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 24))
      sendJson(req, res, source.generations.query({
        modality: url.searchParams.get('modality') ?? 'images',
        era: url.searchParams.get('era') ?? 'all',
        month: url.searchParams.get('month') ?? '',
        q: url.searchParams.get('q') ?? '',
        hasPrompt: url.searchParams.get('hasPrompt') === '1',
        page: Number(url.searchParams.get('page') ?? 1),
        limit: cappedLimit,
      }), { headers: GENERATIONS_ROBOTS_HEADER })
      return true
    }
    if (pathname.startsWith('/api/generations/media/')) {
      if (!checkGenImgRateLimit(req, res)) return true
      if (!source.generations) { res.writeHead(404, { ...SECURITY_HEADERS, ...GENERATIONS_ROBOTS_HEADER }).end(); return true }
      let mediaId
      try { mediaId = decodeURIComponent(pathname.slice('/api/generations/media/'.length)) } catch {
        res.writeHead(400, { ...SECURITY_HEADERS, ...GENERATIONS_ROBOTS_HEADER }).end()
        return true
      }
      const ac = new AbortController()
      res.on('close', () => { if (!res.writableEnded) ac.abort() })
      const out = await source.generations.fetchMediaById(mediaId, { rangeHeader: req.headers.range ?? null, signal: ac.signal })
      if (!out.ok) {
        if (!res.headersSent && !res.destroyed) sendJson(req, res, { error: out.error }, { status: out.status, headers: GENERATIONS_ROBOTS_HEADER })
        return true
      }
      const headers = {
        ...SECURITY_HEADERS,
        ...GENERATIONS_ROBOTS_HEADER,
        'content-type': out.mime,
        'accept-ranges': out.acceptRanges || 'bytes',
        'cache-control': 'public, max-age=86400, s-maxage=604800',
        'access-control-allow-origin': '*',
      }
      if (out.contentLength) headers['content-length'] = out.contentLength
      if (out.contentRange) headers['content-range'] = out.contentRange
      res.writeHead(out.status, headers)
      if (req.method === 'HEAD' || !out.body) { ac.abort(); res.end(); return true }
      const nodeStream = Readable.fromWeb(out.body)
      nodeStream.on('error', () => { if (!res.destroyed) res.destroy() })
      res.on('close', () => { if (!nodeStream.destroyed) nodeStream.destroy() })
      nodeStream.pipe(res)
      return true
    }
    if (pathname.startsWith('/api/generations/img/')) {
      if (!checkGenImgRateLimit(req, res)) return true
      if (!source.generations) { res.writeHead(404, { ...SECURITY_HEADERS, ...GENERATIONS_ROBOTS_HEADER }).end(); return true }
      let imgId
      try { imgId = decodeURIComponent(pathname.slice('/api/generations/img/'.length)) } catch {
        res.writeHead(400, { ...SECURITY_HEADERS, ...GENERATIONS_ROBOTS_HEADER }).end()
        return true
      }
      const reqWidth = url.searchParams.has('w') ? Number(url.searchParams.get('w')) : null
      const maxCap = resolveMaxCapWidth()
      let width = Number.isFinite(reqWidth) && reqWidth > 0 ? clampThumbWidth(reqWidth) : null
      if (source.generations.isBulkArchiveImage?.(imgId)) {
        width = width ? Math.min(width, 512) : 512
      } else if (maxCap) {
        width = width ? Math.min(width, maxCap) : maxCap
      }
      const out = await source.generations.fetchImageById(imgId, { width })
      if (!out.ok) { sendJson(req, res, { error: out.error }, { status: out.status, headers: GENERATIONS_ROBOTS_HEADER }); return true }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...GENERATIONS_ROBOTS_HEADER,
        'content-type': out.mime,
        'content-length': out.bytes,
        'cache-control': out.immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=86400, s-maxage=604800',
        'access-control-allow-origin': '*',
      })
      if (req.method === 'HEAD') { res.end(); return true }
      res.end(out.buf)
      return true
    }

    const casImgMatch = /^\/media\/cas\/([a-f0-9]{64})$/i.exec(pathname)
    if (casImgMatch) {
      if (!checkGenImgRateLimit(req, res)) return true
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      const hash = casImgMatch[1].toLowerCase()
      const publicHashes = getPublicMediaHashes()
      const isAllowedCas = publicHashes.has(hash) || Boolean(source.generations?.isKnownCasHash?.(hash))
      if (!auth.includeStewards && !isAllowedCas) {
        sendJson(req, res, { error: 'cas asset not found' }, { status: 404, headers: GENERATIONS_ROBOTS_HEADER })
        return true
      }
      if (!source.generations) {
        sendJson(req, res, { error: 'cas asset not found' }, { status: 404, headers: GENERATIONS_ROBOTS_HEADER })
        return true
      }
      const reqWidth = url.searchParams.has('w') ? Number(url.searchParams.get('w')) : null
      const maxCap = resolveMaxCapWidth()
      const requestedWidth = Number.isFinite(reqWidth) && reqWidth > 0 ? clampThumbWidth(reqWidth) : null
      let width = maxCap
        ? (requestedWidth ? Math.min(requestedWidth, maxCap) : maxCap)
        : requestedWidth
      if (source.generations?.isBulkArchiveCasHash?.(hash) && !source.isCuratedWorkMediaHash?.(hash)) {
        width = width ? Math.min(width, 512) : 512
      }
      const out = await source.generations.readCasImageByHash(hash, { width })
      if (!out.ok) { sendJson(req, res, { error: out.error }, { status: out.status, headers: GENERATIONS_ROBOTS_HEADER }); return true }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...GENERATIONS_ROBOTS_HEADER,
        'content-type': out.mime,
        'content-length': out.bytes,
        'cache-control': 'public, max-age=31536000, immutable',
        'access-control-allow-origin': '*',
      })
      if (req.method === 'HEAD') { res.end(); return true }
      res.end(out.buf)
      return true
    }

    const mediaMatch = /^\/media\/sha256\/([a-f0-9]{64})$/i.exec(pathname)
    if (mediaMatch) {
      const hash = mediaMatch[1].toLowerCase()
      if (!isValidSha256(hash)) { sendJson(req, res, { error: 'invalid sha256 pointer' }, 400); return true }
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      const publicHashes = getPublicMediaHashes()
      const isPublicKnown = publicHashes.has(hash) || Boolean(source.generations?.isKnownCasHash?.(hash))
      if (!auth.includeStewards && !isPublicKnown) {
        sendJson(req, res, { error: 'sha256 pointer not found' }, 404)
        return true
      }
      const rawW = url.searchParams.has('w') ? Number(url.searchParams.get('w')) : null
      const maxCap = resolveMaxCapWidth()
      const requestedWidth = Number.isFinite(rawW) && rawW > 0 ? clampThumbWidth(rawW) : null
      let width = maxCap
        ? (requestedWidth ? Math.min(requestedWidth, maxCap) : maxCap)
        : requestedWidth
      const isBulkHashOnly = source.generations?.isBulkArchiveCasHash?.(hash) && !source.isCuratedWorkMediaHash?.(hash)
      if (isBulkHashOnly) {
        width = width ? Math.min(width, 512) : 512
      }
      if (typeof mediaHandler === 'function') {
        const handled = await mediaHandler(req, res, { hash, width })
        if (handled !== false) return true
      }
      const effectiveAllowlist = !auth.includeStewards
        ? (publicHashes.has(hash) ? publicHashes : new Set([...publicHashes, hash]))
        : null
      const out = await source.openMediaStream(hash, {
        rangeHeader: req.headers.range ?? null,
        width,
        publicOnly: !auth.includeStewards,
        publicMediaHashes: effectiveAllowlist,
      })
      if (!out.ok) {
        if (out.status === 416) {
          res.writeHead(416, { ...SECURITY_HEADERS, 'content-range': `bytes */${out.totalBytes}` }).end()
          return true
        }
        sendJson(req, res, { error: out.error }, out.status)
        return true
      }
      const isPublicAsset = isPublicKnown || source.isPublicMediaHash(out.sha256)
      const mediaCc = isPublicAsset ? 'public, max-age=31536000, immutable' : 'private, no-store'
      const etag = `"sha256:${out.sha256}${out.width ? `:w${out.width}` : ''}"`
      if (!req.headers.range && req.headers['if-none-match'] === etag) {
        out.stream?.destroy?.()
        res.writeHead(304, { ...SECURITY_HEADERS, etag, 'cache-control': mediaCc }).end()
        return true
      }
      const headers = {
        ...SECURITY_HEADERS,
        ...(isBulkHashOnly ? GENERATIONS_ROBOTS_HEADER : {}),
        'content-type': out.mime,
        'content-length': out.bytes,
        'accept-ranges': 'bytes',
        etag,
        'x-media-origin': out.origin,
        'cache-control': mediaCc,
        'access-control-allow-origin': '*',
      }
      if (out.range) {
        headers['content-range'] = `bytes ${out.range.start}-${out.range.end}/${out.totalBytes}`
      }
      res.writeHead(out.status, headers)
      if (req.method === 'HEAD') {
        out.stream?.destroy?.()
        res.end()
        return true
      }
      if (out.stream) {
        out.stream.on('error', () => { if (!res.destroyed) res.destroy() })
        res.on('close', () => { if (!out.stream.destroyed) out.stream.destroy() })
        out.stream.pipe(res)
      } else res.end(out.buf)
      return true
    }
    if (pathname.startsWith('/media/sha256/')) {
      sendJson(req, res, { error: 'invalid sha256 pointer' }, 400)
      return true
    }

    // ── Record & Claims Endpoints (fail-closed ?stewards=1 auth gate) ────────
    if (pathname === '/records.json') {
      const list = [...source.listRecords()]
      for (const [k, v] of extraAgentMap) {
        if (!list.includes(k) && (!v.isAvailable || v.isAvailable())) list.push(k)
      }
      sendJson(req, res, list)
      return true
    }

    if (pathname === '/api/claims-graph.json') {
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      sendJson(req, res, source.getClaimsGraph({ includeStewards: auth.includeStewards, source: 'git-record' }))
      return true
    }

    const recMatch = /^\/record\/([a-z0-9-]+)\.json$/.exec(pathname)
    if (recMatch) {
      const auth = await checkStewardsAuth(req, url, res)
      if (!auth.ok) return true
      const id = recMatch[1]
      const exhibitionSlug = url.searchParams.get('exhibition') ?? ''
      let built = extraAgentMap.has(id.toLowerCase())
        ? extraAgentMap.get(id.toLowerCase()).getRecord(id.toLowerCase(), { includeStewards: auth.includeStewards })
        : source.getRecord(id, { includeStewards: auth.includeStewards, source: 'git-record', exhibitionSlug })
      if (!built?.rec && enableLegacyRoutes) {
        built = source.getRecord(id, { includeStewards: auth.includeStewards, source: 'auto', exhibitionSlug })
      }
      if (!built?.rec) { res.writeHead(404).end(); return true }
      const head = built.sourceInfo?.gitHead ?? 'static'
      const etag = `"rec:${id}:git:${head}:${auth.includeStewards ? 's' : 'p'}:${exhibitionSlug || 'std'}"`
      sendJson(req, res, built.rec, {
        etag,
        cacheControl: auth.includeStewards ? 'private, no-store' : 'public, max-age=60, s-maxage=300',
      })
      return true
    }

    // ── Opt-In Local Routes (OFF by default in public deployments) ───────────
    if (enableLegacyRoutes && pathname.startsWith('/blob-art/')) {
      await serveBlob(pathname.slice('/blob-art/'.length), res)
      return true
    }
    if (pathname.startsWith('/pack/') || pathname.startsWith('/blob-art/') || pathname === '/places.json') {
      res.writeHead(404).end()
      return true
    }

    // ── Static Viewer & Whitelisted Files ────────────────────────────────────
    const filePath = fileFor(pathname)
    if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404).end()
      return true
    }
    const st = statSync(filePath)
    const ext = extname(filePath).toLowerCase()
    const isHtmlIndex = pathname === '/' || pathname === '/index.html'
    if (isHtmlIndex) {
      const activeBuilt = resolveActiveRecordForHtml(url)
      const activeHead = activeBuilt?.sourceInfo?.gitHead ?? 'no-git'
      const activeAgent = activeBuilt?.rec?.agent?.id ?? 'default'
      const htmlEtag = `"idx:${Math.trunc(st.mtimeMs)}:${activeAgent}:${String(activeHead).slice(0, 12)}"`
      const cspHeader = buildHtmlCspHeader(url)
      if (req.headers['if-none-match'] === htmlEtag) {
        res.writeHead(304, { ...SECURITY_HEADERS, ...cspHeader, etag: htmlEtag, 'cache-control': 'no-cache', vary: 'accept-encoding' }).end()
        return true
      }
      const hydrated = hydrateIndexHtml(readFileSync(filePath, 'utf8'), activeBuilt?.rec ?? null)
      const rawBuf = Buffer.from(hydrated, 'utf8')
      const wantsGzipHtml = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))
      const bodyBuf = wantsGzipHtml ? gzipSync(rawBuf, { level: 6 }) : rawBuf
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...cspHeader,
        'content-type': TYPES['.html'],
        'content-length': bodyBuf.length,
        ...(wantsGzipHtml ? { 'content-encoding': 'gzip' } : {}),
        etag: htmlEtag,
        vary: 'accept-encoding',
        'cache-control': 'no-cache',
      })
      if (req.method === 'HEAD') { res.end(); return true }
      res.end(bodyBuf)
      return true
    }

    const big = /\.(spz|glb|jpe?g|png|webp|m4a)$/i.test(filePath)
    const isCompressible = /\.(js|css|html|json|svg)$/i.test(ext)
    const staticCc = ext === '.html' ? 'no-cache' : big ? 'public, max-age=3600' : 'public, max-age=300'
    const staticEtag = `"st:${st.size}:${Math.trunc(st.mtimeMs)}"`
    if (req.headers['if-none-match'] === staticEtag) {
      res.writeHead(304, { ...SECURITY_HEADERS, etag: staticEtag, 'cache-control': staticCc, vary: 'accept-encoding' }).end()
      return true
    }
    const cspHeader = ext === '.html' ? buildHtmlCspHeader(url) : {}
    const wantsGzip = isCompressible && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))
    if (wantsGzip) {
      const cacheKey = `${filePath}:${Math.trunc(st.mtimeMs)}`
      let gz = staticGzipCache.get(cacheKey)
      if (!gz) {
        gz = gzipSync(readFileSync(filePath), { level: 6 })
        if (staticGzipCache.size >= 48) staticGzipCache.delete(staticGzipCache.keys().next().value)
        staticGzipCache.set(cacheKey, gz)
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...cspHeader,
        'content-type': TYPES[ext] ?? 'application/octet-stream',
        'content-length': gz.length,
        'content-encoding': 'gzip',
        etag: staticEtag,
        vary: 'accept-encoding',
        'cache-control': staticCc,
      })
      if (req.method === 'HEAD') { res.end(); return true }
      res.end(gz)
      return true
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...cspHeader,
      'content-type': TYPES[ext] ?? 'application/octet-stream',
      'content-length': st.size,
      etag: staticEtag,
      'cache-control': staticCc,
      'accept-ranges': 'bytes',
    })
    if (req.method === 'HEAD') { res.end(); return true }
    createReadStream(filePath).pipe(res)
    return true
  }

  return { handle, source }
}

export function createSpatialPackServer(options = {}) {
  const pack = createSpatialPackHandler(options)
  const server = createServer((req, res) => {
    Promise.resolve(pack.handle(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': TYPES['.json'] })
        res.end(JSON.stringify({ error: err?.message ?? 'internal error' }))
      }
    })
  })
  return { server, ...pack }
}
