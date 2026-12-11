// Cross-platform async image thumbnailer & disk cache for Layer 3 Spatial Pack.
// Auto-detects the best available image resizer once at init:
//   1. `sharp` npm package (optional dynamic import — fastest, JPEG + WebP)
//   2. macOS `/usr/bin/sips` (zero-dependency local macOS path)
//   3. Linux ImageMagick (`magick` or `convert`) or `ffmpeg` (on PATH)
//   4. Graceful fallback (returns original file/buffer without crashing)
//
// Caches resized thumbnails on disk (configurable via `SOLWORLD_THUMB_CACHE`) with
// bounded concurrency so multi-work salons and archive contact sheets stay fast on
// macOS dev machines and Linux/AWS containers alike.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync } from 'node:fs'
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, extname, join } from 'node:path'

const SIPS_BIN = '/usr/bin/sips'
const ALLOWED_WIDTHS = [256, 384, 512, 768, 1024, 1600, 2048, 2400, 3200, 4096]
const EXEC_TIMEOUT_MS = 15000

const EXT_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
}

function findExecutableOnPath(cmd) {
  const pathEnv = process.env.PATH || ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, cmd)
    try {
      if (existsSync(candidate)) {
        accessSync(candidate, fsConstants.X_OK)
        return candidate
      }
    } catch {
      // Not executable; keep scanning PATH
    }
  }
  return null
}

function canResolveSharp() {
  try {
    const req = createRequire(import.meta.url)
    req.resolve('sharp')
    return true
  } catch {
    return false
  }
}

function sniffBufferMime(buf) {
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
    if (buf.subarray(0, 6).toString('ascii') === 'GIF89a' || buf.subarray(0, 6).toString('ascii') === 'GIF87a') return 'image/gif'
  }
  return 'application/octet-stream'
}

function guessPathMime(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase()
  return EXT_MIME[ext] ?? 'application/octet-stream'
}

function probeAvailableBackends() {
  const found = []
  if (canResolveSharp()) found.push({ name: 'sharp', bin: null })
  if (existsSync(SIPS_BIN)) found.push({ name: 'sips', bin: SIPS_BIN })
  const magickBin = findExecutableOnPath('magick')
  if (magickBin) found.push({ name: 'magick', bin: magickBin })
  const convertBin = findExecutableOnPath('convert')
  if (convertBin) found.push({ name: 'convert', bin: convertBin })
  const ffmpegBin = findExecutableOnPath('ffmpeg')
  if (ffmpegBin) found.push({ name: 'ffmpeg', bin: ffmpegBin })
  return found
}

// Detect available resizers once per process.
const PROBED_BACKENDS = probeAvailableBackends()

export function detectThumbBackend() {
  return PROBED_BACKENDS[0]?.name ?? 'none'
}

export function clampThumbWidth(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  for (const w of ALLOWED_WIDTHS) {
    if (n <= w) return w
  }
  return ALLOWED_WIDTHS[ALLOWED_WIDTHS.length - 1]
}

export const clampWidth = clampThumbWidth

function runExec(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export function createThumbCache({
  cacheDir = process.env.SOLWORLD_THUMB_CACHE || join(tmpdir(), 'solworld-thumbs'),
  maxConcurrency = 4,
  format = 'jpeg',
  backend = 'auto',
} = {}) {
  const resolvedCacheDir = cacheDir || process.env.SOLWORLD_THUMB_CACHE || join(tmpdir(), 'solworld-thumbs')
  mkdirSync(resolvedCacheDir, { recursive: true })

  // Build ordered candidate chain for this instance (supports explicit override for tests).
  let candidates
  if (backend === 'none') {
    candidates = []
  } else if (backend && backend !== 'auto') {
    const match = PROBED_BACKENDS.find((b) => b.name === backend)
    candidates = match ? [match] : []
  } else {
    candidates = [...PROBED_BACKENDS]
  }

  let activeIndex = 0
  let activeBackend = candidates[0]?.name ?? 'none'
  let sharpPromise = null

  function getSharp() {
    if (!sharpPromise) {
      sharpPromise = import('sharp')
        .then((mod) => mod?.default ?? mod ?? null)
        .catch(() => null)
    }
    return sharpPromise
  }

  function advanceFallbackBackend() {
    if (activeIndex + 1 < candidates.length) {
      activeIndex++
      activeBackend = candidates[activeIndex].name
      return candidates[activeIndex]
    }
    activeBackend = 'none'
    return null
  }

  function outputSpecFor(backendName) {
    const wantsWebp = format === 'webp' && (backendName === 'sharp' || backendName === 'magick' || backendName === 'convert')
    return wantsWebp
      ? { ext: '.webp', mime: 'image/webp', fmt: 'webp' }
      : { ext: '.jpg', mime: 'image/jpeg', fmt: 'jpeg' }
  }

  const inflight = new Map()
  let active = 0
  const queue = []
  let hits = 0
  let misses = 0
  let resized = 0
  let fallbacks = 0
  let errors = 0

  function runQueued(fn) {
    return new Promise((resolve, reject) => {
      const exec = () => {
        active++
        fn().then(resolve, reject).finally(() => {
          active--
          if (queue.length > 0) queue.shift()()
        })
      }
      if (active < maxConcurrency) exec()
      else queue.push(exec)
    })
  }

  async function runCliBackend(entry, inputPath, tmpOut, width, fmt) {
    if (entry.name === 'sips') {
      await runExec(entry.bin, [
        '-Z', String(width),
        '-s', 'format', 'jpeg',
        '-s', 'formatOptions', '78',
        inputPath,
        '--out', tmpOut,
      ])
      return
    }
    if (entry.name === 'magick' || entry.name === 'convert') {
      const prefix = fmt === 'webp' ? 'webp:' : 'jpeg:'
      await runExec(entry.bin, [
        `${inputPath}[0]`,
        '-auto-orient',
        '-strip',
        '-resize', `${width}x${width}>`,
        '-quality', fmt === 'webp' ? '80' : '78',
        `${prefix}${tmpOut}`,
      ])
      return
    }
    if (entry.name === 'ffmpeg') {
      await runExec(entry.bin, [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-i', inputPath,
        '-frames:v', '1',
        '-vf', `scale='min(${width},iw)':'min(${width},ih)':force_original_aspect_ratio=decrease`,
        '-q:v', '5',
        '-f', 'mjpeg',
        tmpOut,
      ])
      return
    }
    throw new Error(`Unsupported thumbnail backend: ${entry.name}`)
  }

  async function runResizeToFile(inputPathOrBuf, outPath, width, spec) {
    const tmpOut = `${outPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${spec.ext}`
    let tmpIn = null
    try {
      let current = candidates[activeIndex] ?? null
      if (current?.name === 'sharp') {
        const sharpFn = await getSharp()
        if (sharpFn) {
          let pipeline = sharpFn(inputPathOrBuf)
            .rotate()
            .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
          pipeline = spec.fmt === 'webp'
            ? pipeline.webp({ quality: 80 })
            : pipeline.jpeg({ quality: 78 })
          await pipeline.toFile(tmpOut)
          await rename(tmpOut, outPath)
          return true
        }
        // Dynamic import failed at runtime (e.g. native addon unavailable) — fall through to next CLI backend.
        current = advanceFallbackBackend()
      }

      if (!current) return false

      let srcPath = inputPathOrBuf
      if (Buffer.isBuffer(inputPathOrBuf)) {
        tmpIn = join(resolvedCacheDir, `.tmp-in-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.img`)
        await writeFile(tmpIn, inputPathOrBuf)
        srcPath = tmpIn
      }

      await runCliBackend(current, srcPath, tmpOut, width, spec.fmt)
      await rename(tmpOut, outPath)
      return true
    } finally {
      unlink(tmpOut).catch(() => {})
      if (tmpIn) unlink(tmpIn).catch(() => {})
    }
  }

  async function fallbackFile(inputPath) {
    try {
      const st = await stat(inputPath)
      if (!st.isFile() || st.size <= 0) return null
      fallbacks++
      return { path: inputPath, mime: guessPathMime(inputPath), bytes: st.size, fallback: true }
    } catch {
      return null
    }
  }

  function fallbackBuffer(buf) {
    fallbacks++
    return { buf, mime: sniffBufferMime(buf), bytes: buf.length, fallback: true }
  }

  /**
   * Resize a local file path to max dimension `width`, cached on disk by key+width.
   * Returns `{ path, mime, bytes }` (or `{ path: inputPath, mime, bytes, fallback: true }` if no resizer is installed),
   * or `null` if width/input is invalid.
   */
  async function resizeFile(key, inputPath, requestedWidth) {
    const w = clampThumbWidth(requestedWidth)
    if (!w || !inputPath || !existsSync(inputPath)) return null
    if (activeBackend === 'none') return fallbackFile(inputPath)

    const spec = outputSpecFor(activeBackend)
    const safeKey = createHash('sha256').update(String(key)).digest('hex').slice(0, 32)
    const outPath = join(resolvedCacheDir, `${safeKey}-w${w}${spec.ext}`)
    try {
      const st = await stat(outPath)
      if (st.size > 0) {
        hits++
        return { path: outPath, mime: spec.mime, bytes: st.size }
      }
    } catch {
      // Cache miss
    }

    misses++
    const jobKey = `file:${safeKey}:${w}:${spec.ext}`
    if (inflight.has(jobKey)) return inflight.get(jobKey)

    const p = runQueued(async () => {
      try {
        const ok = await runResizeToFile(inputPath, outPath, w, spec)
        if (!ok) return fallbackFile(inputPath)
        const st = await stat(outPath)
        if (st.size > 0) {
          resized++
          return { path: outPath, mime: spec.mime, bytes: st.size }
        }
        return fallbackFile(inputPath)
      } catch {
        errors++
        return fallbackFile(inputPath)
      } finally {
        inflight.delete(jobKey)
      }
    })
    inflight.set(jobKey, p)
    return p
  }

  /**
   * Resize an in-memory image Buffer and cache on disk.
   * Returns `{ buf, mime, bytes }` (or `{ buf, mime, bytes, fallback: true }` if no resizer is installed),
   * or `null` if width/buffer is invalid.
   */
  async function resizeBuffer(key, buf, requestedWidth) {
    const w = clampThumbWidth(requestedWidth)
    if (!w || !Buffer.isBuffer(buf) || buf.length < 32) return null
    if (activeBackend === 'none') return fallbackBuffer(buf)

    const spec = outputSpecFor(activeBackend)
    const safeKey = createHash('sha256').update(String(key)).digest('hex').slice(0, 32)
    const outPath = join(resolvedCacheDir, `${safeKey}-w${w}${spec.ext}`)
    try {
      const cached = await readFile(outPath)
      if (cached.length > 0) {
        hits++
        return { buf: cached, mime: spec.mime, bytes: cached.length }
      }
    } catch {
      // Cache miss
    }

    misses++
    const jobKey = `buf:${safeKey}:${w}:${spec.ext}`
    if (inflight.has(jobKey)) return inflight.get(jobKey)

    const p = runQueued(async () => {
      try {
        const ok = await runResizeToFile(buf, outPath, w, spec)
        if (!ok) return fallbackBuffer(buf)
        const outBuf = await readFile(outPath)
        if (outBuf.length > 0) {
          resized++
          return { buf: outBuf, mime: spec.mime, bytes: outBuf.length }
        }
        return fallbackBuffer(buf)
      } catch {
        errors++
        return fallbackBuffer(buf)
      } finally {
        inflight.delete(jobKey)
      }
    })
    inflight.set(jobKey, p)
    return p
  }

  function stats() {
    return {
      backend: activeBackend,
      available: activeBackend !== 'none',
      cacheDir: resolvedCacheDir,
      maxConcurrency,
      format: outputSpecFor(activeBackend).fmt,
      hits,
      misses,
      resized,
      fallbacks,
      errors,
      inflight: inflight.size,
    }
  }

  return {
    get available() { return activeBackend !== 'none' },
    get backend() { return activeBackend },
    resizeFile,
    resizeBuffer,
    clampWidth: clampThumbWidth,
    stats,
  }
}
