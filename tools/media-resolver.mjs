// SHA-256 Content-Addressed Media Pointer Resolver for Layer 3 Spatial Pack.
// Aligned with sol27 v2.0-rc2 (cultural-agent.media-pointer.v1):
//   - Async streaming + HTTP Range support (206 Partial Content) — zero sync readFileSync on GET
//   - Supports universal assets[] metadata (role, sha256, mime, bytes, width, height, duration_s)
//   - Supports ?w=<px> wall-thumbnail query hints (delegatable to sol27 sharp WebP pipeline)
//   - Resolution order:
//       1. Local CAS (<recordDir>/.cache/media/sha256/<ab>/<hash> or SOLWORLD_MEDIA_CAS)
//       2. Record-local public works media (<recordDir>/works/**)
//       3. Optional read-only solworld-pack mirror (indexed by sha256)
//       4. Allowlisted https:// remote hosts (from practice.json mediaHosts; verified on fetch)
//
// Zero module-level singletons: call createMediaResolver(opts) per runtime/recordDir.
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { createThumbCache } from './thumb.mjs'

const SHA256_RE = /^[a-f0-9]{64}$/
const MEDIA_EXT_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.spz': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
}

const PACK_MEDIA_ALLOW_PREFIX = [
  'works/images/',
  'exhibitions/photos/',
  'exhibitions/press-photos/',
  'media/',
]

export function isValidSha256(h) {
  return typeof h === 'string' && SHA256_RE.test(h.toLowerCase())
}

export function normalizeSha256(input) {
  if (typeof input !== 'string') return null
  const clean = input.trim().replace(/^sha256:/i, '').toLowerCase()
  return SHA256_RE.test(clean) ? clean : null
}

export function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true
  }
  // Numeric/hex/octal obfuscated IPv4 hostnames (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(h)) return true
  // IPv4 literal check
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  // IPv6 literal check
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h === '0:0:0:0:0:0:0:0') return true
    if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(h)) return true
    if (/^fe[89ab][0-9a-f]:/i.test(h)) return true
    if (h.startsWith('::ffff:')) {
      const mapped = h.slice(7)
      return isPrivateOrLoopbackHost(mapped)
    }
  }
  return false
}

export function sniffMime(buf, fallbackPath = '') {
  if (Buffer.isBuffer(buf) && buf.length >= 3) {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav'
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'fLaC') return 'audio/flac'
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg'
    if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm'
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'glTF') return 'model/gltf-binary'
    if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'audio/mpeg' // ID3v2 MP3
    if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0x00) return 'audio/mpeg' // MPEG audio frame sync
    if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
      const brand = buf.subarray(8, 12).toString('ascii').toLowerCase()
      if (brand === 'm4a ' || brand === 'm4b ' || extname(fallbackPath).toLowerCase() === '.m4a') {
        return 'audio/mp4'
      }
      return 'video/mp4'
    }
    const headTxt = buf.subarray(0, Math.min(buf.length, 64)).toString('utf8').trimStart()
    if (headTxt.startsWith('<svg') || (headTxt.startsWith('<?xml') && headTxt.includes('<svg'))) {
      return 'image/svg+xml'
    }
  }
  const ext = extname(fallbackPath).toLowerCase()
  return MEDIA_EXT_MIME[ext] ?? 'application/octet-stream'
}

export function sniffFileMime(filePath) {
  let fd = null
  try {
    fd = openSync(filePath, 'r')
    const hdr = Buffer.alloc(64)
    const n = readSync(fd, hdr, 0, 64, 0)
    if (n > 0) return sniffMime(hdr.subarray(0, n), filePath)
  } catch {
    // Fall back to extension lookup
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
  return MEDIA_EXT_MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function isInsideRoot(candidatePath, rootDir) {
  if (!candidatePath || !rootDir) return false
  const rel = relative(resolve(rootDir), resolve(candidatePath))
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)
}

function walkMediaFiles(rootDir, maxDepth = 4, depth = 0, out = []) {
  if (!rootDir || !existsSync(rootDir) || depth > maxDepth) return out
  for (const name of readdirSync(rootDir)) {
    if (name.startsWith('.')) continue
    const full = join(rootDir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) {
      walkMediaFiles(full, maxDepth, depth + 1, out)
    } else if (st.isFile()) {
      const ext = extname(name).toLowerCase()
      if (MEDIA_EXT_MIME[ext]) out.push({ full, bytes: st.size, mime: MEDIA_EXT_MIME[ext] })
    }
  }
  return out
}

export function parseByteRange(rangeHeader, totalBytes) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
  if (!m) return { invalid: true }
  const [, rawStart, rawEnd] = m
  let start, end
  if (rawStart === '' && rawEnd !== '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true }
    start = Math.max(0, totalBytes - suffix)
    end = totalBytes - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? totalBytes - 1 : Math.min(totalBytes - 1, Number(rawEnd))
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalBytes) {
    return { invalid: true }
  }
  return { start, end, length: end - start + 1 }
}

export function createMediaResolver({
  recordDir = '',
  casDir = '',
  legacyPackDir = '',
  allowHosts = [],
  maxRemoteCache = 64,
  publicOnly = false,
  publicMediaHashes = null,
} = {}) {
  const resolvedRecordDir = recordDir ? resolve(recordDir) : ''
  const candidateCasDirs = [
    casDir ? resolve(casDir) : '',
    resolvedRecordDir ? join(resolvedRecordDir, 'cas', 'sha256') : '',
    resolvedRecordDir ? join(resolvedRecordDir, 'cas') : '',
    resolvedRecordDir ? join(resolvedRecordDir, '.cache', 'media', 'sha256') : '',
  ].filter((d, i, arr) => d && arr.indexOf(d) === i)
  const resolvedPackDir = legacyPackDir ? resolve(legacyPackDir) : ''
  const hostSet = new Set(allowHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean))
  const thumbs = createThumbCache()
  let defaultPublicHashes = publicMediaHashes instanceof Set ? publicMediaHashes : null

  // hash -> { filePath?, remoteUrl?, mime, bytes, width?, height?, duration_s?, origin, verifiedAtIndex }
  const byHash = new Map()
  const pathToHash = new Map()
  const urlToHash = new Map()
  const fileNameToHash = new Map()
  const remoteBufCache = new Map()

  const counts = { cas: 0, recordWorks: 0, packMirror: 0, remoteAllowlist: 0 }

  function setPublicMediaHashes(hashSet) {
    defaultPublicHashes = hashSet instanceof Set ? hashSet : null
  }

  function isHashAllowed(h, { publicOnly: callPublicOnly = false, publicMediaHashes: callAllowlist = null } = {}) {
    const allowlist = callAllowlist instanceof Set ? callAllowlist : defaultPublicHashes
    const enforce = Boolean(callPublicOnly || publicOnly || callAllowlist instanceof Set || defaultPublicHashes instanceof Set)
    if (!enforce) return true
    if (!allowlist) return false
    return allowlist.has(h)
  }

  function registerHash(hash, entry) {
    const h = normalizeSha256(hash)
    if (!h) return null
    const existing = byHash.get(h)
    const rank = { cas: 4, 'record-works': 3, 'pack-mirror': 2, 'remote-allowlist': 1 }
    if (!existing || (rank[entry.origin] ?? 0) > (rank[existing.origin] ?? 0)) {
      byHash.set(h, { ...existing, ...entry, sha256: h })
    } else {
      if (entry.remoteUrl && !existing.remoteUrl) existing.remoteUrl = entry.remoteUrl
      if (entry.width && !existing.width) existing.width = entry.width
      if (entry.height && !existing.height) existing.height = entry.height
      if (entry.duration_s && !existing.duration_s) existing.duration_s = entry.duration_s
    }
    return h
  }

  function sniffPngDimensions(filePath) {
    let fd = null
    try {
      fd = openSync(filePath, 'r')
      const hdr = Buffer.alloc(24)
      const n = readSync(fd, hdr, 0, 24, 0)
      if (n >= 24 && hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4e && hdr[3] === 0x47) {
        const w = hdr.readUInt32BE(16)
        const h = hdr.readUInt32BE(20)
        if (w > 0 && h > 0) return { width: w, height: h }
      }
    } catch {
      // Ignore header read failures
    } finally {
      if (fd !== null) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
    return null
  }

  // 1. Index local CAS stores (<recordDir>/cas/sha256/<ab>/<hash>[.ext], explicit casDir, or .cache/media/sha256)
  const indexedCasPaths = new Set()
  for (const casRoot of candidateCasDirs) {
    if (!existsSync(casRoot)) continue
    const scanCas = (dir, depth = 0) => {
      if (depth > 3) return
      for (const name of readdirSync(dir)) {
        if (name.startsWith('.')) continue
        const full = join(dir, name)
        const absFull = resolve(full)
        if (indexedCasPaths.has(absFull)) continue
        let st
        try { st = statSync(full) } catch { continue }
        if (st.isDirectory()) { scanCas(full, depth + 1); continue }
        if (!st.isFile()) continue
        const stem = name.replace(/\.[a-z0-9]+$/i, '').toLowerCase()
        if (!SHA256_RE.test(stem)) continue
        indexedCasPaths.add(absFull)
        const mime = sniffFileMime(full)
        const dims = mime === 'image/png' ? sniffPngDimensions(full) : null
        registerHash(stem, {
          filePath: full,
          mime,
          bytes: st.size,
          ...(dims ? dims : {}),
          origin: 'cas',
          verifiedAtIndex: true,
        })
        pathToHash.set(absFull, stem)
        counts.cas++
      }
    }
    scanCas(casRoot)
  }

  // 2. Index record-local public works media (<recordDir>/works/**)
  const recordWorksDir = resolvedRecordDir ? join(resolvedRecordDir, 'works') : ''
  if (recordWorksDir && existsSync(recordWorksDir)) {
    for (const item of walkMediaFiles(recordWorksDir, 3)) {
      try {
        const buf = readFileSync(item.full)
        const h = sha256Buffer(buf)
        const mime = sniffMime(buf, item.full)
        registerHash(h, { filePath: item.full, mime, bytes: item.bytes, origin: 'record-works', verifiedAtIndex: true })
        pathToHash.set(resolve(item.full), h)
        pathToHash.set(relative(resolvedRecordDir, item.full), h)
        fileNameToHash.set(item.full.split(sep).pop(), h)
        counts.recordWorks++
      } catch {
        // Ignore unreadable entries
      }
    }
  }

  // 3. Index optional read-only legacy pack mirror by SHA-256
  if (resolvedPackDir && existsSync(resolvedPackDir)) {
    const imgManifestPath = join(resolvedPackDir, 'works', 'images-manifest.json')
    if (existsSync(imgManifestPath)) {
      try {
        const rows = JSON.parse(readFileSync(imgManifestPath, 'utf8'))
        for (const row of Array.isArray(rows) ? rows : []) {
          const h = normalizeSha256(row.sha256)
          if (!h || !row.file) continue
          const filePath = join(resolvedPackDir, 'works', 'images', row.file)
          if (!existsSync(filePath)) continue
          const mime = MEDIA_EXT_MIME[extname(row.file).toLowerCase()] ?? sniffFileMime(filePath)
          registerHash(h, { filePath, mime, bytes: row.bytes ?? statSync(filePath).size, origin: 'pack-mirror', verifiedAtIndex: true })
          pathToHash.set(resolve(filePath), h)
          pathToHash.set(`works/images/${row.file}`, h)
          fileNameToHash.set(row.file, h)
          if (row.url) urlToHash.set(row.url, h)
          counts.packMirror++
        }
      } catch {
        // Ignore malformed manifest
      }
    }

    const packManifestPath = join(resolvedPackDir, 'MANIFEST.json')
    if (existsSync(packManifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(packManifestPath, 'utf8'))
        for (const entry of manifest?.entries ?? []) {
          if (!entry?.path || !entry?.sha256) continue
          if (!PACK_MEDIA_ALLOW_PREFIX.some((p) => entry.path.startsWith(p))) continue
          const ext = extname(entry.path).toLowerCase()
          if (!MEDIA_EXT_MIME[ext]) continue
          const h = normalizeSha256(entry.sha256)
          if (!h) continue
          const filePath = join(resolvedPackDir, entry.path)
          if (!existsSync(filePath)) continue
          if (!byHash.has(h)) counts.packMirror++
          registerHash(h, { filePath, mime: MEDIA_EXT_MIME[ext], bytes: entry.bytes ?? 0, origin: 'pack-mirror', verifiedAtIndex: true })
          pathToHash.set(resolve(filePath), h)
          pathToHash.set(entry.path, h)
        }
      } catch {
        // Ignore malformed MANIFEST.json
      }
    }
  }

  function isHostAllowed(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return false
    try {
      const u = new URL(urlStr)
      if (u.protocol !== 'https:') return false
      const host = u.hostname.toLowerCase()
      if (isPrivateOrLoopbackHost(host)) return false
      return hostSet.has(host)
    } catch {
      return false
    }
  }

  async function fetchAllowlistedManual(initialUrl, maxRedirects = 3) {
    let currentUrl = initialUrl
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (!isHostAllowed(currentUrl)) {
        return { ok: false, status: 403, error: 'redirect to disallowed host blocked' }
      }
      const up = await fetch(currentUrl, { redirect: 'manual' })
      if (up.status >= 300 && up.status < 400) {
        const loc = up.headers.get('location')
        if (!loc) return { ok: false, status: 502, error: 'upstream redirect missing location' }
        let nextUrl
        try {
          nextUrl = new URL(loc, currentUrl).href
        } catch {
          return { ok: false, status: 502, error: 'invalid upstream redirect location' }
        }
        if (!isHostAllowed(nextUrl)) {
          return { ok: false, status: 403, error: 'redirect to disallowed host blocked' }
        }
        currentUrl = nextUrl
        continue
      }
      return { ok: true, response: up, finalUrl: currentUrl }
    }
    return { ok: false, status: 502, error: 'too many upstream redirects' }
  }

  function pointerFor({
    sha256 = null,
    localPath = null,
    remoteUrl = null,
    mime = null,
    bytes = null,
    width = null,
    height = null,
    duration_s = null,
    role = 'primary',
    label = null,
    epistemicSource = 'photographed',
    thumbWidth = 512,
  } = {}) {
    let h = normalizeSha256(sha256)

    if (!h && localPath && typeof localPath === 'string') {
      const cleanLocal = localPath.trim()
      h = pathToHash.get(cleanLocal) ?? pathToHash.get(resolve(cleanLocal)) ?? null
      if (!h && resolvedRecordDir) {
        const candidate = resolve(resolvedRecordDir, cleanLocal)
        h = pathToHash.get(candidate) ?? null
        if (!h && isInsideRoot(candidate, recordWorksDir) && existsSync(candidate) && statSync(candidate).isFile()) {
          const buf = readFileSync(candidate)
          h = sha256Buffer(buf)
          const sniffed = sniffMime(buf, candidate)
          registerHash(h, { filePath: candidate, mime: sniffed, bytes: buf.length, origin: 'record-works', verifiedAtIndex: true })
          pathToHash.set(candidate, h)
          counts.recordWorks++
        }
      }
      if (!h) {
        const base = cleanLocal.split('/').pop()
        if (base && fileNameToHash.has(base)) h = fileNameToHash.get(base)
      }
    }

    if (!h && remoteUrl && urlToHash.has(remoteUrl)) {
      h = urlToHash.get(remoteUrl)
    }

    if (h && remoteUrl && isHostAllowed(remoteUrl)) {
      const had = byHash.has(h)
      registerHash(h, {
        remoteUrl,
        mime: mime ?? MEDIA_EXT_MIME[extname(new URL(remoteUrl).pathname).toLowerCase()] ?? 'application/octet-stream',
        bytes: bytes ?? 0,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(duration_s ? { duration_s } : {}),
        origin: 'remote-allowlist',
      })
      if (!had) counts.remoteAllowlist++
    }

    if (!h) return null
    const entry = byHash.get(h)
    if (!entry) return null
    const finalMime = mime ?? entry.mime ?? 'application/octet-stream'
    const isImage = finalMime.startsWith('image/') && finalMime !== 'image/svg+xml'
    return {
      schema: 'cultural-agent.media-pointer.v1',
      role,
      ...(label ? { label } : {}),
      pointer: `sha256:${h}`,
      sha256: h,
      url: `./media/sha256/${h}`,
      wallUrl: isImage && thumbWidth ? `./media/sha256/${h}?w=${thumbWidth}` : `./media/sha256/${h}`,
      mime: finalMime,
      bytes: bytes ?? entry.bytes ?? 0,
      ...(width ?? entry.width ? { width: width ?? entry.width } : {}),
      ...(height ?? entry.height ? { height: height ?? entry.height } : {}),
      ...(duration_s ?? entry.duration_s ? { duration_s: duration_s ?? entry.duration_s } : {}),
      epistemicSource,
      origin: entry.origin,
    }
  }

  function resolveMeta(hash, opts = {}) {
    const h = normalizeSha256(hash)
    if (!h) return null
    if (!isHashAllowed(h, opts)) return null
    return byHash.get(h) ?? null
  }

  function resolveCasPath(hash, opts = {}) {
    const h = normalizeSha256(hash)
    if (!h) return null
    if (!isHashAllowed(h, opts)) return null
    const entry = byHash.get(h)
    return entry?.filePath ?? null
  }

  // Async non-blocking stream opener with HTTP Range support (200 or 206 Partial Content) + ?w= thumbnailing.
  async function openStreamByHash(
    hash,
    { rangeHeader = null, width = null, publicOnly: callPublicOnly = false, publicMediaHashes: callAllowlist = null } = {},
  ) {
    const h = normalizeSha256(hash)
    if (!h) return { ok: false, status: 400, error: 'invalid sha256 hash' }
    if (!isHashAllowed(h, { publicOnly: callPublicOnly, publicMediaHashes: callAllowlist })) {
      return { ok: false, status: 404, error: 'sha256 pointer not found' }
    }
    const entry = byHash.get(h)
    if (!entry) return { ok: false, status: 404, error: 'sha256 pointer not found' }

    if (entry.filePath) {
      let servePath = entry.filePath
      let servedWidth = null
      let mime = entry.mime && entry.mime !== 'application/octet-stream'
        ? entry.mime
        : sniffFileMime(entry.filePath)
      const isRaster = mime.startsWith('image/') && mime !== 'image/svg+xml'
      if (width && isRaster && thumbs.available) {
        const resized = await thumbs.resizeFile(h, entry.filePath, width)
        if (resized) { servePath = resized.path; mime = resized.mime; servedWidth = resized.width ?? width }
      }
      let st
      try { st = await stat(servePath) } catch { st = null }
      if (st && st.isFile()) {
        const totalBytes = st.size
        const range = parseByteRange(rangeHeader, totalBytes)
        if (range?.invalid) {
          return { ok: false, status: 416, totalBytes, error: 'range not satisfiable' }
        }
        const stream = range
          ? createReadStream(servePath, { start: range.start, end: range.end })
          : createReadStream(servePath)
        return {
          ok: true,
          status: range ? 206 : 200,
          stream,
          mime,
          bytes: range ? range.length : totalBytes,
          totalBytes,
          range,
          sha256: h,
          width: servedWidth,
          origin: servePath !== entry.filePath ? `${entry.origin}+thumb` : entry.origin,
        }
      }
    }

    if (entry.remoteUrl && isHostAllowed(entry.remoteUrl)) {
      const res = await readByHash(h, {
        verifyIntegrity: true,
        publicOnly: callPublicOnly,
        publicMediaHashes: callAllowlist,
      })
      if (!res.ok) return res
      const totalBytes = res.buf.length
      const range = parseByteRange(rangeHeader, totalBytes)
      if (range?.invalid) return { ok: false, status: 416, totalBytes, error: 'range not satisfiable' }
      const slice = range ? res.buf.subarray(range.start, range.end + 1) : res.buf
      return {
        ok: true,
        status: range ? 206 : 200,
        buf: slice,
        mime: res.mime,
        bytes: slice.length,
        totalBytes,
        range,
        sha256: h,
        origin: res.origin,
      }
    }

    return { ok: false, status: 404, error: 'no resolvable backing store' }
  }

  // Async buffer read (used for integrity verification tests & remote fallback).
  async function readByHash(
    hash,
    { verifyIntegrity = true, publicOnly: callPublicOnly = false, publicMediaHashes: callAllowlist = null } = {},
  ) {
    const h = normalizeSha256(hash)
    if (!h) return { ok: false, status: 400, error: 'invalid sha256 hash' }
    if (!isHashAllowed(h, { publicOnly: callPublicOnly, publicMediaHashes: callAllowlist })) {
      return { ok: false, status: 404, error: 'sha256 pointer not found' }
    }
    const entry = byHash.get(h)
    if (!entry) return { ok: false, status: 404, error: 'sha256 pointer not found' }

    if (entry.filePath && existsSync(entry.filePath)) {
      const buf = await readFile(entry.filePath)
      if (verifyIntegrity) {
        const actual = sha256Buffer(buf)
        if (actual !== h) return { ok: false, status: 500, error: `integrity mismatch for sha256:${h}` }
      }
      const mime = (!entry.mime || entry.mime === 'application/octet-stream')
        ? sniffMime(buf, entry.filePath)
        : entry.mime
      return { ok: true, status: 200, buf, mime, bytes: buf.length, sha256: h, origin: entry.origin }
    }

    if (entry.remoteUrl && isHostAllowed(entry.remoteUrl)) {
      const cached = remoteBufCache.get(h)
      if (cached) return { ok: true, status: 200, ...cached, sha256: h, origin: 'remote-allowlist' }
      try {
        const fetched = await fetchAllowlistedManual(entry.remoteUrl)
        if (!fetched.ok) return fetched
        const up = fetched.response
        if (!up.ok) return { ok: false, status: up.status, error: 'upstream remote fetch failed' }
        const buf = Buffer.from(await up.arrayBuffer())
        if (verifyIntegrity) {
          const actual = sha256Buffer(buf)
          if (actual !== h) return { ok: false, status: 502, error: 'remote sha256 mismatch' }
        }
        const headerMime = up.headers.get('content-type')?.split(';')[0]?.trim() || ''
        const sniffed = sniffMime(buf, fetched.finalUrl)
        const mime = (headerMime && headerMime !== 'application/octet-stream') ? headerMime : sniffed
        if (remoteBufCache.size >= maxRemoteCache) {
          const firstKey = remoteBufCache.keys().next().value
          remoteBufCache.delete(firstKey)
        }
        remoteBufCache.set(h, { buf, mime, bytes: buf.length })
        return { ok: true, status: 200, buf, mime, bytes: buf.length, sha256: h, origin: 'remote-allowlist' }
      } catch {
        return { ok: false, status: 502, error: 'remote fetch error' }
      }
    }

    return { ok: false, status: 404, error: 'no resolvable backing store' }
  }

  function stats() {
    return {
      indexedHashes: byHash.size,
      thumbnailsEnabled: thumbs.available,
      packMirrorAvailable: Boolean(resolvedPackDir && existsSync(resolvedPackDir)),
      counts: { ...counts },
    }
  }

  return {
    pointerFor,
    resolveMeta,
    resolveCasPath,
    openStreamByHash,
    serveMedia: openStreamByHash,
    readByHash,
    setPublicMediaHashes,
    isHostAllowed,
    stats,
  }
}
