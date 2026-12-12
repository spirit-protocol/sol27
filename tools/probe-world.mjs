#!/usr/bin/env node
// Zero-dependency Dual-Sight Protocol Validator (`sol27`).
//
// Probes any public World URL for Dual-Sight compliance:
//   1. GET <origin>/llms.txt                 (agent entrypoint)
//   2. GET <origin>/api/room-view/<slug>.json (programmatic spatial sight)
//
// Security:
//   - Only http:// and https:// URLs are permitted.
//   - Rejects cloud-metadata, private RFC1918, link-local, multicast, and loopback hosts by default
//     (including post-DNS-resolution IP checks to prevent DNS rebinding).
//   - Loopback (127.0.0.1 / ::1 / localhost) is permitted only when `allowLoopback: true` is passed
//     explicitly for local development preview.
//
// Usage:
//   node tools/probe-world.mjs https://world.example [--room-view /api/room-view/index.json] [--allow-loopback]
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_RESPONSE_BYTES = 256 * 1024
const ROOM_VIEW_RE = /\/api\/room-view\/[a-z0-9][a-z0-9._-]*\.json/gi

export function isLoopbackIp(ip) {
  const s = String(ip || '').trim().toLowerCase()
  return s === '127.0.0.1' || s.startsWith('127.') || s === '::1' || s === '::ffff:127.0.0.1'
}

export function isBlockedIp(ip, { allowLoopback = false } = {}) {
  const raw = String(ip || '').trim().toLowerCase()
  if (!raw) return true
  const s = raw.startsWith('::ffff:') ? raw.slice(7) : raw

  if (isLoopbackIp(raw) || isLoopbackIp(s)) {
    return !allowLoopback
  }

  // IPv4 private, link-local (incl. 169.254.169.254 metadata), CGNAT, 0.0.0.0/8, multicast/reserved
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }

  // IPv6 unspecified, unique-local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if (s === '::' || s === '0:0:0:0:0:0:0:0') return true
  if (/^(?:fc|fd|fe[89ab]|ff)/i.test(s)) return true
  return false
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
  if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    if (!allowLoopback) {
      throw new Error('Loopback hostnames are disabled unless allowLoopback is enabled.')
    }
  } else if (isIP(bareHost)) {
    if (isBlockedIp(bareHost, { allowLoopback })) {
      throw new Error(`Disallowed IP address: ${bareHost}`)
    }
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
  }

  return `${parsed.protocol}//${parsed.host}`
}

async function fetchBoundedText(url, { timeoutMs = 4000, fetchImpl = fetch } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      redirect: 'error',
      headers: { Accept: 'application/json, text/plain;q=0.9, */*;q=0.1', 'User-Agent': 'sol27-dual-sight-validator/1.0' },
    })
    const buf = await res.arrayBuffer()
    const sliced = buf.byteLength > MAX_RESPONSE_BYTES ? buf.slice(0, MAX_RESPONSE_BYTES) : buf
    const text = new TextDecoder('utf-8', { fatal: false }).decode(sliced)
    return {
      ok: res.ok,
      status: res.status,
      latencyMs: Date.now() - started,
      bytes: buf.byteLength,
      contentType: res.headers?.get?.('content-type') || '',
      text,
      error: null,
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      bytes: 0,
      contentType: '',
      text: '',
      error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err),
    }
  } finally {
    clearTimeout(timer)
  }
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
    fetchImpl = fetch,
    lookupImpl = dnsLookup,
    includeSnippets = false,
  } = {},
) {
  const origin = await validateProbeOrigin(rawUrl, { allowLoopback, lookupImpl })
  const llmsUrl = `${origin}/llms.txt`
  const llmsRes = await fetchBoundedText(llmsUrl, { timeoutMs, fetchImpl })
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
  let checkedRoomUrl = `${origin}${uniqueCandidates[0]}`

  for (const pathCandidate of uniqueCandidates) {
    const candidateUrl = `${origin}${pathCandidate}`
    const attempt = await fetchBoundedText(candidateUrl, { timeoutMs, fetchImpl })
    checkedRoomUrl = candidateUrl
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
    origin,
    online,
    dualSightCompliant,
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
    discoveredRoomViews: discovered.slice(0, 12),
    checks: {
      llmsTxt: {
        url: llmsUrl,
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
    console.error('Usage: node tools/probe-world.mjs <https://world.example> [--room-view /api/room-view/slug.json] [--allow-loopback]')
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
