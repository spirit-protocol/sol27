import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

test('probe-world: SSRF & protocol guards block private IPs, metadata IPs, loopback by default, and non-http(s) schemes', async () => {
  assert.equal(isBlockedIp('169.254.169.254'), true)
  assert.equal(isBlockedIp('10.0.0.1'), true)
  assert.equal(isBlockedIp('172.16.5.4'), true)
  assert.equal(isBlockedIp('192.168.1.10'), true)
  assert.equal(isBlockedIp('127.0.0.1', { allowLoopback: false }), true)
  assert.equal(isBlockedIp('127.0.0.1', { allowLoopback: true }), false)
  assert.equal(isBlockedIp('::1', { allowLoopback: false }), true)
  assert.equal(isBlockedIp('::1', { allowLoopback: true }), false)
  assert.equal(isBlockedIp('93.184.216.34'), false)

  await assert.rejects(() => validateProbeOrigin('javascript:alert(1)'), /Unsupported protocol/i)
  await assert.rejects(() => validateProbeOrigin('file:///etc/passwd'), /Unsupported protocol/i)
  await assert.rejects(() => validateProbeOrigin('http://user:pass@example.com'), /credentials/i)
  await assert.rejects(() => validateProbeOrigin('http://127.0.0.1:4838'), /Disallowed IP/i)
  await assert.rejects(() => validateProbeOrigin('http://localhost:4838'), /Loopback/i)
  await assert.rejects(() => validateProbeOrigin('http://169.254.169.254/latest/meta-data/'), /Disallowed IP/i)

  // DNS rebinding to private IP must be refused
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

test('export-showcase: respects sheltered default (public-only Nursery) and enables full preview with allowGestationPreview', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-showcase-'))
  try {
    // 1. Default export excludes sheltered beings (only kestrel-index + slate-archive)
    const pubOut = join(tmp, 'public-showcase')
    const pubRes = await exportShowcase({ outDir: pubOut, allowGestationPreview: false })
    assert.equal(pubRes.isPreview, false)
    assert.equal(pubRes.nursery.beings.length, 2)
    assert.equal(existsSync(join(pubOut, 'GESTATION-PREVIEW.json')), false)
    assert.equal(existsSync(join(pubOut, 'index.html')), true)
    assert.equal(existsSync(join(pubOut, 'venue', 'index.html')), true)
    assert.equal(existsSync(join(pubOut, 'nursery', 'index.html')), true)
    assert.equal(existsSync(join(pubOut, 'llms.txt')), true)
    assert.equal(existsSync(join(pubOut, 'api', 'room-view', 'live-venue.json')), true)

    // 2. Preview export includes all 4 synthetic Nursery beings + noindex + GESTATION-PREVIEW.json + configurable retrospective URL
    const prevOut = join(tmp, 'preview-showcase')
    const prevRes = await exportShowcase({
      outDir: prevOut,
      retrospectiveName: 'Reference Retrospective',
      retrospectiveUrl: 'https://retrospective.example',
      retrospectiveRoomViewPath: '/api/room-view/gallery-1.json',
      allowGestationPreview: true,
    })
    assert.equal(prevRes.isPreview, true)
    assert.equal(prevRes.nursery.beings.length, 4)
    assert.equal(existsSync(join(prevOut, 'GESTATION-PREVIEW.json')), true)
    assert.match(readFileSync(join(prevOut, 'robots.txt'), 'utf8'), /Disallow: \//)
    const html = readFileSync(join(prevOut, 'index.html'), 'utf8')
    assert.match(html, /noindex, nofollow/)
    assert.match(html, /https:\/\/retrospective\.example/)
    assert.match(html, /Signal Desk/)
    assert.match(html, /The Nursery \(4 Beings\)/)
    assert.match(html, /Paste-a-Link Dual-Sight Validator/)

    // Reject javascript: retrospectiveUrl
    await assert.rejects(
      () => exportShowcase({ outDir: join(tmp, 'bad-retro'), retrospectiveUrl: 'javascript:alert(1)' }),
      /Invalid retrospectiveUrl/i,
    )

    // 3. Hygiene check on showcase HTML + draft front-door files: zero forbidden terms / fundraising / token language
    const allDocs = [
      html,
      readFileSync(join(ROOT, 'docs', 'front-door', 'LLMS-RECIPE.txt'), 'utf8'),
      readFileSync(join(ROOT, 'docs', 'front-door', 'THIRTY-SECONDS.md'), 'utf8'),
    ].join('\n')
    assert.doesNotMatch(allDocs, /\b(?:token|tokenomics|tge|fundrais|investor|investment|abraham|gene kogan|eden)\b/i)

    // 4. Local showcase preview server serves /llms.txt, /api/room-view/live-venue.json, and live /api/probe
    const server = createShowcaseServer({ outDir: prevOut, allowLoopbackProbe: true, isPreview: true })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`
    try {
      // Self-probe the showcase server via probeWorldUrl (proves auto-discovery from /llms.txt -> /api/room-view/live-venue.json)
      const selfProbe = await probeWorldUrl(base, { allowLoopback: true })
      assert.equal(selfProbe.dualSightCompliant, true)
      assert.equal(selfProbe.checks.llmsTxt.ok, true)
      assert.equal(selfProbe.checks.roomView.ok, true)
      assert.equal(selfProbe.checks.roomView.roomTitle, 'Signal Desk · Synthetic Live Venue')

      // HTTP /api/probe rejects blocked metadata IP and succeeds on loopback self
      const badRes = await fetch(`${base}/api/probe?url=${encodeURIComponent('http://169.254.169.254/')}`)
      assert.equal(badRes.status, 400)

      const okRes = await fetch(`${base}/api/probe?url=${encodeURIComponent(base)}`)
      assert.equal(okRes.status, 200)
      const okJson = await okRes.json()
      assert.equal(okJson.ok, true)
      assert.equal(okJson.probe.dualSightCompliant, true)
      assert.equal(okRes.headers.get('x-robots-tag'), 'noindex, nofollow')
    } finally {
      await new Promise((r) => server.close(r))
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
