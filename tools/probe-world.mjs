#!/usr/bin/env node
// Zero-dependency Dual-Sight Protocol Validator (`sol27`).
//
// Probes any public World URL for Dual-Sight compliance:
//   1. GET <origin>/llms.txt                  (agent entrypoint)
//   2. GET <origin>/api/room-view/<slug>.json (programmatic spatial sight)
//
// Security:
//   - Only http:// and https:// URLs are permitted (no embedded credentials, no redirects).
//   - Uses Node's `net.BlockList` across IPv4 and IPv6 (including IPv4-mapped IPv6 `::ffff:0:0/96`,
//     IPv4-compatible `::/96`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, cloud metadata `169.254.0.0/16`,
//     RFC1918, CGNAT, and loopback unless `allowLoopback: true`).
//   - Pins the resolved & verified IP address directly into the HTTP(S) socket `lookup` hook so
//     DNS rebinding cannot redirect a subsequent request to an internal IP.
//   - Enforces streaming response-size caps (`MAX_RESPONSE_BYTES` = 256 KB) and rejects oversized
//     `Content-Length` headers before buffering.
//
// Usage:
//   node tools/probe-world.mjs https://world.example [--room-view /api/room-view/index.json] [--allow-loopback]
import http from 'node:http'
import https from 'node:https'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MAX_RESPONSE_BYTES = 256 * 1024
const ROOM_VIEW_RE = /\/api\/room-view\/[a-z0-9][a-z0-9._-]*\.json/gi

function buildBlockLists({ allowLoopback = false } = {}) {
  // Keep IPv4 and IPv6 BlockLists separate because Node's BlockList maps IPv4 lookups into ::ffff:0:0/96.
  const v4 = new BlockList()
  v4.addSubnet('0.0.0.0', 8, 'ipv4')
  v4.addSubnet('10.0.0.0', 8, 'ipv4')
  v4.addSubnet('100.64.0.0', 10, 'ipv4')
  if (!allowLoopback) v4.addSubnet('127.0.0.0', 8, 'ipv4')
  v4.addSubnet('169.254.0.0', 16, 'ipv4')
  v4.addSubnet('172.16.0.0', 12, 'ipv4')
  v4.addSubnet('192.0.0.0', 24, 'ipv4')
  v4.addSubnet('192.0.2.0', 24, 'ipv4')
  v4.addSubnet('192.168.0.0', 16, 'ipv4')
  v4.addSubnet('198.18.0.0', 15, 'ipv4')
  v4.addSubnet('198.51.100.0', 24, 'ipv4')
  v4.addSubnet('203.0.113.0', 24, 'ipv4')
  v4.addSubnet('224.0.0.0', 4, 'ipv4')
  v4.addSubnet('240.0.0.0', 4, 'ipv4')

  // IPv6 reserved / loopback / transition mechanisms (IPv4-mapped, IPv4-compat, NAT64, 6to4, Teredo) / ULA / link-local / multicast
  const v6 = new BlockList()
  v6.addSubnet('::', 96, 'ipv6')
  if (!allowLoopback) v6.addAddress('::1', 'ipv6')
  v6.addSubnet('::ffff:0:0', 96, 'ipv6')
  v6.addSubnet('::ffff:0:0:0', 96, 'ipv6')
  v6.addSubnet('64:ff9b::', 96, 'ipv6')
  v6.addSubnet('64:ff9b:1::', 48, 'ipv6')
  v6.addSubnet('100::', 64, 'ipv6')
  v6.addSubnet('2001::', 32, 'ipv6')
  v6.addSubnet('2001:db8::', 32, 'ipv6')
  v6.addSubnet('2002::', 16, 'ipv6')
  v6.addSubnet('fc00::', 7, 'ipv6')
  v6.addSubnet('fe80::', 10, 'ipv6')
  v6.addSubnet('ff00::', 8, 'ipv6')
  return { v4, v6 }
}

const STRICT_BLOCKLISTS = buildBlockLists({ allowLoopback: false })
const LOOPBACK_OK_BLOCKLISTS = buildBlockLists({ allowLoopback: true })

export function isBlockedIp(ip, { allowLoopback = false } = {}) {
  const raw = String(ip || '').trim().toLowerCase()
  if (!raw || raw.includes('%')) return true
  const kind = isIP(raw)
  if (kind === 0) return true
  // Explicitly allow canonical ::1 when allowLoopback is true (::/96 covers ::1)
  if (allowLoopback && (raw === '::1' || raw === '127.0.0.1')) return false
  const lists = allowLoopback ? LOOPBACK_OK_BLOCKLISTS : STRICT_BLOCKLISTS
  return kind === 4 ? lists.v4.check(raw, 'ipv4') : lists.v6.check(raw, 'ipv6')
}

export async function validateProbeOrigin(rawUrl, { allowLoopback = false, lookupImpl = dnsLookup } = {}) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) throw new Error('A world URL is required.')
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}": only http: and https: are allowed.`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.')
  }

  const host = parsed.hostname.toLowerCase()
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  let pinnedIp = ''
  let pinnedFamily = 4

  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    if (!allowLoopback) {
      throw new Error('Loopback hostnames are disabled unless allowLoopback is enabled.')
    }
    pinnedIp = '127.0.0.1'
    pinnedFamily = 4
  } else if (isIP(bareHost)) {
    if (isBlockedIp(bareHost, { allowLoopback })) {
      throw new Error(`Disallowed IP address: ${bareHost}`)
    }
    pinnedIp = bareHost
    pinnedFamily = isIP(bareHost)
  } else {
    let records
    try {
      records = await lookupImpl(bareHost, { all: true })
    } catch (err) {
      throw new Error(`DNS lookup failed for ${bareHost}: ${err?.message ?? err}`)
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`No DNS records found for ${bareHost}`)
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address, { allowLoopback })) {
        throw new Error(`Host ${bareHost} resolves to a disallowed IP address (${rec.address}).`)
      }
    }
    pinnedIp = records[0].address
    pinnedFamily = records[0].family || isIP(pinnedIp) || 4
  }

  return {
    origin: `${parsed.protocol}//${parsed.host}`,
    protocol: parsed.protocol,
    hostname: bareHost,
    hostHeader: parsed.host,
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    pinnedIp,
    pinnedFamily,
  }
}

async function fetchPinnedBoundedText(resolved, pathStr, { timeoutMs = 4000, maxBytes = MAX_RESPONSE_BYTES, fetchImpl = null } = {}) {
  const fullUrl = `${resolved.origin}${pathStr}`
  const started = Date.now()

  // Optional custom fetchImpl hook (used in unit tests) with streaming byte cap
  if (typeof fetchImpl === 'function') {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(fullUrl, {
        signal: controller.signal,
        redirect: 'error',
        headers: { Accept: 'application/json, text/plain;q=0.9, */*;q=0.1', 'User-Agent': 'sol27-dual-sight-validator/1.0' },
      })
      const cl = Number(res.headers?.get?.('content-length') ?? 0)
      if (Number.isFinite(cl) && cl > maxBytes) {
        await res.body?.cancel?.().catch(() => {})
        return { ok: false, status: res.status, latencyMs: Date.now() - started, bytes: cl, contentType: '', text: '', error: 'response_too_large' }
      }
      const chunks = []
      let total = 0
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            return { ok: false, status: res.status, latencyMs: Date.now() - started, bytes: total, contentType: '', text: '', error: 'response_too_large' }
          }
          chunks.push(Buffer.from(value))
        }
      } else {
        const ab = await res.arrayBuffer()
        if (ab.byteLength > maxBytes) {
          return { ok: false, status: res.status, latencyMs: Date.now() - started, bytes: ab.byteLength, contentType: '', text: '', error: 'response_too_large' }
        }
        total = ab.byteLength
        chunks.push(Buffer.from(ab))
      }
      return {
        ok: res.ok,
        status: res.status,
        latencyMs: Date.now() - started,
        bytes: total,
        contentType: res.headers?.get?.('content-type') || '',
        text: Buffer.concat(chunks).toString('utf8'),
        error: null,
      }
    } catch (err) {
      return { ok: false, status: 0, latencyMs: Date.now() - started, bytes: 0, contentType: '', text: '', error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err) }
    } finally {
      clearTimeout(timer)
    }
  }

  // Native http/https request pinned strictly to `resolved.pinnedIp` (prevents DNS rebinding)
  return new Promise((resolvePromise) => {
    let settled = false
    let wallTimer = null
    const done = (result) => {
      if (settled) return
      settled = true
      if (wallTimer) clearTimeout(wallTimer)
      resolvePromise(result)
    }

    const transport = resolved.protocol === 'https:' ? https : http
    const req = transport.request(
      {
        hostname: resolved.hostname,
        port: resolved.port,
        path: pathStr,
        method: 'GET',
        timeout: timeoutMs,
        ...(resolved.protocol === 'https:' && !isIP(resolved.hostname) ? { servername: resolved.hostname } : {}),
        lookup: (_h, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb
          if (opts && typeof opts === 'object' && opts.all) {
            callback(null, [{ address: resolved.pinnedIp, family: resolved.pinnedFamily }])
          } else {
            callback(null, resolved.pinnedIp, resolved.pinnedFamily)
          }
        },
        headers: {
          Host: resolved.hostHeader,
          Accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
          'User-Agent': 'sol27-dual-sight-validator/1.0',
          Connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          res.destroy()
          return done({ ok: false, status, latencyMs: Date.now() - started, bytes: 0, contentType: '', text: '', error: 'redirect_disallowed' })
        }
        const cl = Number(res.headers['content-length'] ?? 0)
        if (Number.isFinite(cl) && cl > maxBytes) {
          res.destroy()
          return done({ ok: false, status, latencyMs: Date.now() - started, bytes: cl, contentType: '', text: '', error: 'response_too_large' })
        }
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > maxBytes) {
            res.destroy()
            return done({ ok: false, status, latencyMs: Date.now() - started, bytes: total, contentType: '', text: '', error: 'response_too_large' })
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          done({
            ok: status >= 200 && status < 300,
            status,
            latencyMs: Date.now() - started,
            bytes: total,
            contentType: String(res.headers['content-type'] || ''),
            text: Buffer.concat(chunks).toString('utf8'),
            error: null,
          })
        })
        res.on('error', (err) => {
          done({ ok: false, status, latencyMs: Date.now() - started, bytes: total, contentType: '', text: '', error: String(err?.message || err) })
        })
      },
    )

    wallTimer = setTimeout(() => {
      req.destroy()
      done({ ok: false, status: 0, latencyMs: Date.now() - started, bytes: 0, contentType: '', text: '', error: 'timeout' })
    }, timeoutMs)
    wallTimer.unref?.()

    req.on('timeout', () => {
      req.destroy()
      done({ ok: false, status: 0, latencyMs: Date.now() - started, bytes: 0, contentType: '', text: '', error: 'timeout' })
    })
    req.on('error', (err) => {
      done({ ok: false, status: 0, latencyMs: Date.now() - started, bytes: 0, contentType: '', text: '', error: String(err?.message || err) })
    })
    req.end()
  })
}

export function extractRoomViewPathsFromLlmsTxt(llmsText) {
  if (typeof llmsText !== 'string' || !llmsText) return []
  const matches = llmsText.match(ROOM_VIEW_RE) ?? []
  return [...new Set(matches)]
}

export async function probeWorldUrl(
  rawUrl,
  {
    roomViewPath = '',
    allowLoopback = false,
    timeoutMs = 4000,
    maxBytes = MAX_RESPONSE_BYTES,
    fetchImpl = null,
    lookupImpl = dnsLookup,
    includeSnippets = false,
  } = {},
) {
  const resolved = await validateProbeOrigin(rawUrl, { allowLoopback, lookupImpl })
  const llmsRes = await fetchPinnedBoundedText(resolved, '/llms.txt', { timeoutMs, maxBytes, fetchImpl })
  const llmsOk = llmsRes.ok && llmsRes.text.trim().length > 0

  const discovered = llmsOk ? extractRoomViewPathsFromLlmsTxt(llmsRes.text) : []
  const explicitPath = typeof roomViewPath === 'string' && /^\/(?!\/)/.test(roomViewPath.trim())
    ? roomViewPath.trim()
    : ''

  const candidatePaths = explicitPath
    ? [explicitPath]
    : [...discovered.slice(0, 3), '/api/room-view/what-i-hold.json', '/api/room-view/index.json']
  const uniqueCandidates = [...new Set(candidatePaths)]

  let roomRes = null
  let roomJson = null
  let checkedRoomUrl = `${resolved.origin}${uniqueCandidates[0]}`

  for (const pathCandidate of uniqueCandidates) {
    const attempt = await fetchPinnedBoundedText(resolved, pathCandidate, { timeoutMs, maxBytes, fetchImpl })
    checkedRoomUrl = `${resolved.origin}${pathCandidate}`
    roomRes = attempt
    if (attempt.ok && attempt.text) {
      try {
        const parsed = JSON.parse(attempt.text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          roomJson = parsed
          break
        }
      } catch {
        roomJson = null
      }
    }
  }

  const roomOk = Boolean(roomJson)
  const online = llmsOk || roomOk || llmsRes.status > 0 || (roomRes?.status ?? 0) > 0
  const dualSightCompliant = llmsOk && roomOk
  const latencies = [llmsRes.ok ? llmsRes.latencyMs : Infinity, roomRes?.ok ? roomRes.latencyMs : Infinity]
  const latencyMs = Math.min(...latencies)

  const report = {
    schema: 'sol27.dual-sight-probe/v1',
    origin: resolved.origin,
    online,
    dualSightCompliant,
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
    discoveredRoomViews: discovered.slice(0, 12),
    checks: {
      llmsTxt: {
        url: `${resolved.origin}/llms.txt`,
        ok: llmsOk,
        status: llmsRes.status,
        bytes: llmsRes.bytes,
        error: llmsRes.error,
      },
      roomView: {
        url: checkedRoomUrl,
        ok: roomOk,
        status: roomRes?.status ?? 0,
        schemaVersion: roomJson?.schemaVersion ?? roomJson?.protocol ?? null,
        roomTitle: roomJson?.room?.title ?? roomJson?.title ?? roomJson?.room_id ?? null,
        error: roomRes?.error ?? (roomRes?.ok && !roomOk ? 'invalid_json' : null),
      },
    },
    probedAt: new Date().toISOString(),
  }

  if (includeSnippets) {
    report.snippets = {
      llmsTxt: llmsOk ? llmsRes.text.slice(0, 1200) : null,
      roomViewKeys: roomJson ? Object.keys(roomJson).slice(0, 20) : [],
    }
  }

  return report
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  const argv = process.argv.slice(2)
  const allowLoopback = argv.includes('--allow-loopback')
  const rvIdx = argv.indexOf('--room-view')
  const roomViewPath = rvIdx >= 0 && argv[rvIdx + 1] ? argv[rvIdx + 1] : ''
  const target = argv.find((a) => !a.startsWith('-') && a !== roomViewPath)
  if (!target) {
    console.error('Usage: node tools/probe-world.mjs <https://world.example> [--room-view /api/room-view/index.json] [--allow-loopback]')
    process.exit(2)
  }
  try {
    const result = await probeWorldUrl(target, { roomViewPath, allowLoopback, includeSnippets: true })
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.dualSightCompliant ? 0 : 1)
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: String(err?.message ?? err) }, null, 2))
    process.exit(2)
  }
}
