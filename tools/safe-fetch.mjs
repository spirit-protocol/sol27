// Read a small text file from an address somebody else gave us, without being turned against our own network.
//
//   - Only http:// and https://, no embedded credentials, no redirects.
//   - Private, link-local, metadata, CGNAT, transition (IPv4-mapped, NAT64, 6to4, Teredo) and, unless
//     `allowLoopback: true`, loopback addresses are refused.
//   - The address that was checked is the address the socket uses, so DNS rebinding cannot redirect a request.
//   - Reading stops at a byte cap and a wall-clock limit.
import http from 'node:http'
import https from 'node:https'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

export const MAX_RESPONSE_BYTES = 256 * 1024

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

export async function validateOrigin(rawUrl, { allowLoopback = false, lookupImpl = dnsLookup } = {}) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) throw new Error('An address is required.')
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

/**
 * GET one path from an address `validateOrigin` approved. The socket is pinned to the address checked there, a
 * redirect is refused (`location` says where to, unchecked), and reading stops at `maxBytes`. Never throws:
 * `error` says what went wrong, or is null.
 */
export function fetchBounded(resolved, pathStr, { timeoutMs = 4000, maxBytes = MAX_RESPONSE_BYTES, headers = {} } = {}) {
  return new Promise((resolvePromise) => {
    let settled = false
    let status = 0
    let type = ''
    let location = ''
    const done = (error, bytes = Buffer.alloc(0)) => {
      if (settled) return
      settled = true
      clearTimeout(wallTimer)
      resolvePromise({ ok: !error && status >= 200 && status < 300, status, type, location, bytes, error })
    }
    const stop = (error) => {
      done(error)
      req.destroy()
    }

    const transport = resolved.protocol === 'https:' ? https : http
    const req = transport.request(
      {
        hostname: resolved.hostname,
        port: resolved.port,
        path: pathStr,
        method: 'GET',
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
          'User-Agent': 'sol27-world/1.0',
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        status = res.statusCode ?? 0
        type = res.headers['content-type'] ?? ''
        location = res.headers.location ?? ''
        if (status >= 300 && status < 400) return stop('redirect_disallowed')
        if (Number(res.headers['content-length'] ?? 0) > maxBytes) return stop('response_too_large')
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > maxBytes) return stop('response_too_large')
          chunks.push(chunk)
        })
        res.on('end', () => done(null, Buffer.concat(chunks)))
        res.on('error', (err) => done(String(err?.message || err)))
      },
    )
    const wallTimer = setTimeout(() => stop('timeout'), timeoutMs)
    req.on('error', (err) => done(String(err?.message || err)))
    req.end()
  })
}

/** The same, for a small text. */
export async function fetchBoundedText(resolved, pathStr, limits) {
  const { ok, status, bytes, error } = await fetchBounded(resolved, pathStr, limits)
  return { ok, status, text: bytes.toString('utf8'), error }
}
