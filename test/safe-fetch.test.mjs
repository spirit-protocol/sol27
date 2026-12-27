import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { fetchBoundedText, isBlockedIp, validateOrigin } from '../tools/safe-fetch.mjs'

test('safe-fetch refuses private IPs, IPv4-mapped/transition IPv6, loopback by default, and non-http(s) schemes', async () => {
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

  await assert.rejects(() => validateOrigin('javascript:alert(1)'), /Unsupported protocol/i)
  await assert.rejects(() => validateOrigin('file:///etc/passwd'), /Unsupported protocol/i)
  await assert.rejects(() => validateOrigin('http://user:pass@example.com'), /credentials/i)
  await assert.rejects(() => validateOrigin('http://127.0.0.1:4838'), /Disallowed IP/i)
  await assert.rejects(() => validateOrigin('http://localhost:4838'), /Loopback/i)
  await assert.rejects(() => validateOrigin('http://169.254.169.254/latest/meta-data/'), /Disallowed IP/i)

  // URL-normalized IPv4-mapped and transition IPv6 URLs must be rejected
  for (const badUrl of [
    'http://[::ffff:127.0.0.1]:4838/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[2002:a9fe:a9fe::]/',
  ]) {
    await assert.rejects(() => validateOrigin(badUrl, { allowLoopback: false }), /Disallowed IP/i, `Expected rejection for ${badUrl}`)
  }

  // DNS resolution to private IP must be refused
  await assert.rejects(
    () =>
      validateOrigin('https://rebind.example', {
        lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /disallowed IP/i,
  )
})

test('safe-fetch pins the address it checked, stops at the byte cap and at the clock, and refuses redirects', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/room.json') return res.end('{"title":"Pinned Room"}')
    if (req.url === '/too-big-length') {
      res.writeHead(200, { 'Content-Length': String(1024 * 1024) })
      return res.end('x'.repeat(1024))
    }
    if (req.url === '/too-big-stream') {
      for (let i = 0; i < 40; i++) res.write('a'.repeat(1024))
      return res.end()
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      return res.end()
    }
    if (req.url === '/never-ends') return res.write('a')
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  try {
    await assert.rejects(() => validateOrigin(`http://[::ffff:127.0.0.1]:${port}/`), /Disallowed IP/i)

    // The name is looked up once; a second answer pointing at the metadata address is never asked for.
    let lookups = 0
    const pinned = await validateOrigin(`http://rebind-test.example:${port}/`, {
      allowLoopback: true,
      lookupImpl: async () => [{ address: ++lookups === 1 ? '127.0.0.1' : '169.254.169.254', family: 4 }],
    })
    assert.equal((await fetchBoundedText(pinned, '/room.json')).text, '{"title":"Pinned Room"}')
    assert.equal((await fetchBoundedText(pinned, '/room.json')).ok, true)
    assert.equal(lookups, 1)

    for (const [path, error] of [
      ['/too-big-length', 'response_too_large'],
      ['/too-big-stream', 'response_too_large'],
      ['/redirect', 'redirect_disallowed'],
      ['/never-ends', 'timeout'],
    ]) {
      const res = await fetchBoundedText(pinned, path, { maxBytes: 4096, timeoutMs: 1500 })
      assert.deepEqual([res.ok, res.error, res.text], [false, error, ''], path)
    }
    const missing = await fetchBoundedText(pinned, '/nothing')
    assert.deepEqual([missing.ok, missing.status, missing.error], [false, 404, null])
  } finally {
    srv.closeAllConnections()
    await new Promise((r) => srv.close(r))
  }
})
