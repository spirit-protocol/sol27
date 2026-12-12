import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  extractRoomViewPathsFromLlmsTxt,
  isBlockedIp,
  probeWorldUrl,
  validateProbeOrigin,
} from '../tools/probe-world.mjs'
import { createShowcaseServer, exportShowcase } from '../tools/export-showcase.mjs'

const ROOT = resolve(import.meta.dirname, '..')

function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}

test('endpoint discovery includes retries in elapsed time and makes no schema claim', async () => {
  const paths = []
  const result = await probeWorldUrl('http://127.0.0.1:4838', {
    allowLoopback: true,
    fetchImpl: async url => {
      await new Promise(resolve => setTimeout(resolve, 20))
      paths.push(new URL(url).pathname)
      return new Response(['/api/room-view/first.json /api/room-view/second.json', '[]', '{}'][paths.length - 1])
    },
  })
  assert.deepEqual(paths, ['/llms.txt', '/api/room-view/first.json', '/api/room-view/second.json'])
  assert.ok(result.elapsedMs >= 50)
  assert.equal(result.endpointsFound, true)
  assert.equal(result.checks.roomView.schemaVersion, null)
  assert.equal(result.checks.roomView.roomTitle, null)
  assert.equal(Object.keys(result).some(key => /compli/i.test(key)), false)
})

test('probe-world: SSRF & protocol guards block private IPs, IPv4-mapped/transition IPv6, loopback by default, and non-http(s) schemes', async () => {
  assert.equal(isBlockedIp('169.254.169.254'), true)
  assert.equal(isBlockedIp('10.0.0.1'), true)
  assert.equal(isBlockedIp('172.16.5.4'), true)
  assert.equal(isBlockedIp('192.168.1.10'), true)
  assert.equal(isBlockedIp('192.0.0.1'), true)
  assert.equal(isBlockedIp('198.18.0.1'), true)
  assert.equal(isBlockedIp('127.0.0.1', { allowLoopback: false }), true)
  assert.equal(isBlockedIp('127.0.0.1', { allowLoopback: true }), false)
  assert.equal(isBlockedIp('::1', { allowLoopback: false }), true)
  assert.equal(isBlockedIp('::1', { allowLoopback: true }), false)
  assert.equal(isBlockedIp('93.184.216.34'), false)
  assert.equal(isBlockedIp('2606:4700:4700::1111'), false)

  // IPv4-mapped, IPv4-compatible, NAT64, 6to4, Teredo, and zone-ID IPv6 bypasses must all be blocked
  for (const addr of [
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:0:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.1',
    '::127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::a9fe:a9fe',
    '2002:a9fe:a9fe::',
    '2001:0:a9fe:a9fe::1',
    'fe80::1%lo0',
  ]) {
    assert.equal(isBlockedIp(addr, { allowLoopback: false }), true, `Expected blocked IP: ${addr}`)
  }

  await assert.rejects(() => validateProbeOrigin('javascript:alert(1)'), /Unsupported protocol/i)
  await assert.rejects(() => validateProbeOrigin('file:///etc/passwd'), /Unsupported protocol/i)
  await assert.rejects(() => validateProbeOrigin('http://user:pass@example.com'), /credentials/i)
  await assert.rejects(() => validateProbeOrigin('http://127.0.0.1:4838'), /Disallowed IP/i)
  await assert.rejects(() => validateProbeOrigin('http://localhost:4838'), /Loopback/i)
  await assert.rejects(() => validateProbeOrigin('http://169.254.169.254/latest/meta-data/'), /Disallowed IP/i)

  // URL-normalized IPv4-mapped and transition IPv6 URLs must be rejected
  for (const badUrl of [
    'http://[::ffff:127.0.0.1]:4838/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[2002:a9fe:a9fe::]/',
  ]) {
    await assert.rejects(() => validateProbeOrigin(badUrl, { allowLoopback: false }), /Disallowed IP/i, `Expected rejection for ${badUrl}`)
  }

  // DNS resolution to private IP must be refused
  await assert.rejects(
    () =>
      validateProbeOrigin('https://rebind.example', {
        lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /disallowed IP/i,
  )

  const paths = extractRoomViewPathsFromLlmsTxt('See /api/room-view/what-i-hold.json and /api/room-view/live-venue.json')
  assert.deepEqual(paths, ['/api/room-view/what-i-hold.json', '/api/room-view/live-venue.json'])
})

test('probe-world: pins resolved IP (prevents DNS rebinding), caps streaming/Content-Length size, blocks redirects & IPv4-mapped loopback', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/llms.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('# Test World\nRoom: /api/room-view/main.json\n')
      return
    }
    if (req.url === '/api/room-view/main.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ schemaVersion: 'sol27.room-view/v1', room: { title: 'Pinned Room' } }))
      return
    }
    if (req.url === '/api/room-view/too-big-cl.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(1024 * 1024) })
      res.end('x'.repeat(1024))
      return
    }
    if (req.url === '/api/room-view/too-big-stream.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      for (let i = 0; i < 40; i++) res.write('a'.repeat(1024))
      res.end()
      return
    }
    if (req.url === '/api/room-view/redirect.json') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()

  try {
    // 1. End-to-end IPv4-mapped IPv6 loopback bypass must be refused when allowLoopback:false
    await assert.rejects(
      () => probeWorldUrl(`http://[::ffff:127.0.0.1]:${port}/`, { allowLoopback: false }),
      /Disallowed IP/i,
    )

    // 2. DNS rebinding check: lookupImpl is called ONCE; even if a 2nd call would return metadata IP,
    // all subsequent HTTP requests connect to the originally pinned IP without re-resolving.
    let lookupCalls = 0
    const pinnedRes = await probeWorldUrl(`http://rebind-test.example:${port}/`, {
      allowLoopback: true,
      lookupImpl: async () => {
        lookupCalls += 1
        if (lookupCalls === 1) return [{ address: '127.0.0.1', family: 4 }]
        return [{ address: '169.254.169.254', family: 4 }]
      },
    })
    assert.equal(lookupCalls, 1)
    assert.equal(pinnedRes.endpointsFound, true)
    assert.equal(pinnedRes.checks.roomView.roomTitle, 'Pinned Room')

    // 3. Content-Length over maxBytes is rejected before buffering
    const clRes = await probeWorldUrl(`http://127.0.0.1:${port}/`, {
      allowLoopback: true,
      roomViewPath: '/api/room-view/too-big-cl.json',
      maxBytes: 4096,
    })
    assert.equal(clRes.checks.roomView.ok, false)
    assert.equal(clRes.checks.roomView.error, 'response_too_large')

    // 4. Chunked stream without Content-Length over maxBytes is aborted early
    const streamRes = await probeWorldUrl(`http://127.0.0.1:${port}/`, {
      allowLoopback: true,
      roomViewPath: '/api/room-view/too-big-stream.json',
      maxBytes: 4096,
    })
    assert.equal(streamRes.checks.roomView.ok, false)
    assert.equal(streamRes.checks.roomView.error, 'response_too_large')

    // 5. Redirects are refused
    const redirRes = await probeWorldUrl(`http://127.0.0.1:${port}/`, {
      allowLoopback: true,
      roomViewPath: '/api/room-view/redirect.json',
    })
    assert.equal(redirRes.checks.roomView.ok, false)
    assert.equal(redirRes.checks.roomView.error, 'redirect_disallowed')
  } finally {
    await new Promise((r) => srv.close(r))
  }
})

test('export-showcase: respects sheltered default, cleans stale preview files, blocks XSS & CSRF/Host/symlink attacks', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-showcase-'))
  try {
    // 1. Preview export then public re-export into the SAME directory must leave zero sheltered being names or preview markers
    const sharedOut = join(tmp, 'shared-showcase')
    const firstPrev = await exportShowcase({ outDir: sharedOut, allowGestationPreview: true })
    assert.equal(firstPrev.isPreview, true)
    assert.equal(firstPrev.nursery.beings.length, 4)
    assert.equal(existsSync(join(sharedOut, 'GESTATION-PREVIEW.json')), true)
    assert.equal(existsSync(join(sharedOut, 'nursery', 'GESTATION-PREVIEW.json')), true)

    assert.ok(walkFiles(sharedOut).some((file) => /cedar-brief|Cedar Brief/i.test(readFileSync(file, 'utf8'))), 'Preview must contain sheltered fixture before checking removal')
    assert.ok(walkFiles(sharedOut).some((file) => /loam-ledger|Loam Ledger/i.test(readFileSync(file, 'utf8'))), 'Preview must contain both sheltered fixtures before checking removal')

    const pubRes = await exportShowcase({ outDir: sharedOut, allowGestationPreview: false })
    assert.equal(pubRes.isPreview, false)
    assert.equal(pubRes.manifest.worlds[0].requiresSeparateServer, true)
    assert.equal(pubRes.manifest.worlds[0].exampleOrigin, 'http://127.0.0.1:4838')
    const defaultHtml = readFileSync(join(sharedOut, 'index.html'), 'utf8')
    assert.match(defaultHtml, /Example from the included venue/)
    assert.doesNotMatch(defaultHtml, /data-probe-self|data-probe-url="http:\/\/127|value="https:\/\/world\.example"/)
    assert.match(defaultHtml, /--port 4838/)
    assert.match(defaultHtml, /127\.0\.0\.1:4842/)
    assert.equal(pubRes.nursery.beings.length, 2)
    assert.equal(existsSync(join(sharedOut, 'GESTATION-PREVIEW.json')), false)
    assert.equal(existsSync(join(sharedOut, 'robots.txt')), false)
    assert.equal(existsSync(join(sharedOut, '_headers')), false)
    assert.equal(existsSync(join(sharedOut, 'nursery', 'GESTATION-PREVIEW.json')), false)
    assert.equal(existsSync(join(sharedOut, 'nursery', 'robots.txt')), false)
    assert.equal(existsSync(join(sharedOut, 'nursery', '_headers')), false)
    for (const filePath of walkFiles(sharedOut)) {
      const text = readFileSync(filePath, 'utf8')
      assert.doesNotMatch(text, /\b(?:cedar-brief|loam-ledger|Cedar Brief|Loam Ledger)\b/i, `Sheltered being leaked in ${filePath}`)
    }

    // 2. Preview export includes all 4 synthetic Nursery beings + noindex + XSS-safe retrospectiveUrl + strips # DRAFT header
    const prevOut = join(tmp, 'preview-showcase')
    const xssRetroUrl = "https://retrospective.example/');globalThis.PWNED=1;('"
    const prevRes = await exportShowcase({
      outDir: prevOut,
      retrospectiveName: 'Reference Retrospective',
      retrospectiveUrl: xssRetroUrl,
      retrospectiveRoomViewPath: '/api/room-view/gallery-1.json',
      allowGestationPreview: true,
    })
    assert.equal(prevRes.isPreview, true)
    assert.equal(prevRes.nursery.beings.length, 4)
    assert.equal(existsSync(join(prevOut, 'GESTATION-PREVIEW.json')), true)
    assert.match(readFileSync(join(prevOut, 'robots.txt'), 'utf8'), /Disallow: \//)
    const html = readFileSync(join(prevOut, 'index.html'), 'utf8')
    assert.match(html, /noindex, nofollow/)
    assert.match(html, /Signal Desk/)
    assert.match(html, /The Nursery \(4 Beings\)/)
    assert.match(html, /Guide and room JSON found/)
    assert.match(html, /p\.elapsedMs/)
    assert.doesNotMatch(html, /compliant|data-probe-self|Dual Sight ✓/i)
    assert.doesNotMatch(html, /\bonclick=/i, 'Showcase HTML must not use inline onclick handlers')
    assert.match(html, /data-probe-url="/)
    assert.doesNotMatch(html, /# DRAFT/i, 'Internal # DRAFT header should be stripped from rendered showcase HTML')

    // Reject javascript: retrospectiveUrl
    await assert.rejects(
      () => exportShowcase({ outDir: join(tmp, 'bad-retro'), retrospectiveUrl: 'javascript:alert(1)' }),
      /Invalid retrospectiveUrl/i,
    )

    // Check both exports and draft docs using terms supplied outside the repository.
    const list = process.env.SOL27_SHOWCASE_TERMS_PATH
    if (list) {
      const terms = readFileSync(list, 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
      assert.ok(terms.length)
      for (const file of [...walkFiles(sharedOut), ...walkFiles(prevOut), ...walkFiles(join(ROOT, 'docs/front-door'))]) {
        const doc = readFileSync(file, 'utf8').toLowerCase()
        assert.ok(!terms.some(term => doc.includes(term.toLowerCase())), 'Restricted term in ' + file)
      }
    }

    // 4. Default createShowcaseServer blocks loopback probing, resists malformed URI crashes, Host rebinding, CSRF & symlink escape
    const secretFile = join(tmp, 'outside-secret.txt')
    writeFileSync(secretFile, 'TOP-SECRET-OUTSIDE', 'utf8')
    const outsideDir = join(tmp, 'outside-dir')
    rmSync(outsideDir, { recursive: true, force: true })
    const secretDir = mkdtempSync(join(tmpdir(), 'sol27-secret-'))
    writeFileSync(join(secretDir, 'leak.txt'), 'SYMLINK-LEAK', 'utf8')
    symlinkSync(secretDir, join(prevOut, 'linked-dir'))

    const defaultServer = createShowcaseServer({ outDir: prevOut, isPreview: true })
    await new Promise((r) => defaultServer.listen(0, '127.0.0.1', r))
    const defaultPort = defaultServer.address().port
    const defaultBase = `http://127.0.0.1:${defaultPort}`
    try {
      // Loopback probe is blocked by default
      const loopRes = await fetch(`${defaultBase}/api/probe?url=${encodeURIComponent(defaultBase)}`)
      assert.equal(loopRes.status, 400)

      // Malformed percent-encoding returns 400 and does NOT crash the server
      const badUriRes = await fetch(`${defaultBase}/%E0%A4%A`)
      assert.equal(badUriRes.status, 400)

      // Server is still alive after malformed URI
      const aliveRes = await fetch(`${defaultBase}/llms.txt`)
      assert.equal(aliveRes.status, 200)

      // Symlinked directory escape is blocked
      const symRes = await fetch(`${defaultBase}/linked-dir/leak.txt`)
      assert.ok(symRes.status === 403 || symRes.status === 404)

      // Cross-site Sec-Fetch-Site and foreign Origin are rejected with 403
      const csrfRes = await fetch(`${defaultBase}/api/probe?url=https://example.com`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      })
      assert.equal(csrfRes.status, 403)

      const foreignOriginRes = await fetch(`${defaultBase}/api/probe?url=https://example.com`, {
        headers: { Origin: 'https://evil.example' },
      })
      assert.equal(foreignOriginRes.status, 403)

      // Foreign Host header (DNS rebinding against local preview server) is rejected with 403
      const rebindStatus = await new Promise((resolveStatus, rejectErr) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: defaultPort, path: '/llms.txt', method: 'GET', headers: { Host: 'evil.example:4842' } },
          (res) => {
            res.resume()
            resolveStatus(res.statusCode)
          },
        )
        req.on('error', rejectErr)
        req.end()
      })
      assert.equal(rebindStatus, 403)
    } finally {
      await new Promise((r) => defaultServer.close(r))
      rmSync(secretDir, { recursive: true, force: true })
    }

    // 5. With allowLoopbackProbe: true, server self-probes cleanly
    const server = createShowcaseServer({ outDir: prevOut, allowLoopbackProbe: true, isPreview: true })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`
    try {
      const selfProbe = await probeWorldUrl(base, { allowLoopback: true })
      assert.equal(selfProbe.endpointsFound, true)
      assert.equal(selfProbe.checks.llmsTxt.ok, true)
      assert.equal(selfProbe.checks.roomView.ok, true)
      assert.equal(selfProbe.checks.roomView.roomTitle, 'Signal Desk · Synthetic Live Venue')

      const badRes = await fetch(`${base}/api/probe?url=${encodeURIComponent('http://169.254.169.254/')}`)
      assert.equal(badRes.status, 400)

      const okRes = await fetch(`${base}/api/probe?url=${encodeURIComponent(base)}`)
      assert.equal(okRes.status, 200)
      const okJson = await okRes.json()
      assert.equal(okJson.ok, true)
      assert.equal(okJson.probe.endpointsFound, true)
      assert.equal(okRes.headers.get('x-robots-tag'), 'noindex, nofollow')
    } finally {
      await new Promise((r) => server.close(r))
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
