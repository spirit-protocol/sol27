// End-to-end test suite for the standalone `sol27` Spatial Museum & Plain-Git Record Starter Kit.
// Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadGitAgentRecord } from '../tools/record-adapter.mjs'
import { createSpatialPackServer } from '../src/pack-handler.mjs'
import { createMcpDispatcher } from '../mcp-server.mjs'
import { exportCloudSnapshot } from '../tools/export-cloud-snapshot.mjs'

const ROOT = join(import.meta.dirname, '..')
const EXAMPLE_RECORD = join(ROOT, 'example-record')

function collectFiles(dir, skip = new Set(['node_modules', '.git', 'test'])) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...collectFiles(full, skip))
    else if (/\.(?:m?js|json|jsonl|html|css|md|yml|yaml|sh|Dockerfile)$/i.test(entry) || entry === 'Dockerfile') {
      out.push(full)
    }
  }
  return out
}

test('Zero artist-specific hardcoding or PII across engine, CLI, schemas, SPEC, and example-record', () => {
  const forbidden = /\b(?:solienne|miyomi|kristi|gazelli|stockton|westlicht|stockholm|thorigny|marrow)\b/i
  const files = collectFiles(ROOT).filter((f) => !f.endsWith('/README.md'))
  assert.ok(files.length >= 35, `expected >= 35 tracked text files, got ${files.length}`)
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    assert.doesNotMatch(content, forbidden, `artist-specific string leaked in ${file}`)
  }
})

test('example-record (Clara Voss) passes CLI validation, compiles cleanly, and enforces the public/private fence', () => {
  assert.equal(existsSync(EXAMPLE_RECORD), true, 'example-record/ must exist')

  // 1. CLI validator passes on example-record directory
  const valOut = execFileSync(process.execPath, [join(ROOT, 'record/validate.mjs'), EXAMPLE_RECORD], {
    encoding: 'utf8',
  })
  assert.match(valOut, /PASS/i)

  // 2. Compile in public mode (includeStewards: false)
  const casDir = join(EXAMPLE_RECORD, 'cas', 'sha256')
  const built = loadGitAgentRecord({
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(casDir) ? casDir : '',
    includeStewards: false,
  })
  assert.equal(built.validation.ok, true, built.validation.errors.join('; '))
  assert.equal(built.rec.agent.id, 'clara-voss')
  assert.equal(built.rec.agent.name, 'CLARA VOSS')
  assert.ok(built.rec.works.length >= 8, `expected >= 8 public artworks, got ${built.rec.works.length}`)
  assert.ok(built.rec.texts.length >= 3, `expected >= 3 public writings, got ${built.rec.texts.length}`)
  assert.ok(built.rec.exhibitions.length >= 2, `expected >= 2 public exhibitions, got ${built.rec.exhibitions.length}`)
  assert.ok(built.rec.rulings.length >= 3, `expected >= 3 public ratified rulings, got ${built.rec.rulings.length}`)
  assert.ok(built.rec.places.length >= 4, `expected >= 4 walkable rooms, got ${built.rec.places.length}`)

  // 3. Verify public/private fence holds embargoed exhibitions, private works, internal rulings, and self-memory.md
  const serialized = JSON.stringify(built.rec)
  assert.equal(serialized.includes('PRIVATE STUDIO MEMORY'), false, 'self-memory.md must never leak')
  assert.equal(serialized.includes('PRIVATE_STUDIO_DOOR_CODE_9941'), false, 'privacy/markers.json tokens must be scrubbed')
  assert.equal(serialized.includes('unannounced-tokyo-2027'), false, 'public:false embargoed exhibition must be held')
  assert.equal(serialized.includes('Mori Art Space'), false, 'embargoed exhibition venue must be held')
  assert.equal(serialized.includes('private-study-unreleased'), false, 'stays_with:* work must be excluded')
  assert.equal(serialized.includes('ruling-internal-draft'), false, 'non-public ruling must be excluded')
  assert.equal(serialized.includes('/Users/'), false, 'local filesystem paths must never appear in compiled JSON')
})

test('HTTP server, dynamic OG meta hydration, SHA-256 CAS media, audio guide MP3s, JSON-LD cite, and MCP tools work on example-record', async () => {
  const casDir = join(EXAMPLE_RECORD, 'cas', 'sha256')
  const { server, source } = createSpatialPackServer({
    palaceRoot: ROOT,
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(casDir) ? casDir : '',
    enableLegacyRoutes: false,
    publicOnly: true,
    authorizeStewards: () => false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // Root HTML hydrates Clara Voss metadata & omits noindex
    const htmlRes = await fetch(`${base}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.doesNotMatch(html, /noindex/i)
    assert.match(html, /CLARA VOSS/i)

    // /api/pack-info.json exposes frameworkUrl ("Built on sol27")
    const info = await (await fetch(`${base}/api/pack-info.json`)).json()
    assert.equal(info.drivers.gitRecord.agentId, 'clara-voss')
    assert.match(info.frameworkUrl ?? '', /^https:\/\/github\.com\//)

    // Static .mjs server source blocked & ?stewards=1 fail-closed
    assert.equal((await fetch(`${base}/src/pack-handler.mjs`)).status, 404)
    assert.equal((await fetch(`${base}/record/clara-voss.json?stewards=1`)).status, 403)

    // /og-preview.jpg & /record/clara-voss.json & ?w=512 SHA-256 media
    assert.equal((await fetch(`${base}/og-preview.jpg`)).status, 200)
    const rec = await (await fetch(`${base}/record/clara-voss.json`)).json()
    const workWithHash = rec.works.find((w) => w.mediaPointer?.sha256)
    assert.ok(workWithHash, 'expected artwork with SHA-256 mediaPointer')
    const mediaRes = await fetch(`${base}/media/sha256/${workWithHash.mediaPointer.sha256}?w=512`)
    assert.equal(mediaRes.status, 200)
    assert.match(mediaRes.headers.get('content-type') ?? '', /^image\//)

    // Audio guide MP3 Range streaming
    const audioDir = join(ROOT, 'audio-guide', 'clara-voss')
    if (existsSync(audioDir)) {
      const mp3Files = readdirSync(audioDir).filter((f) => f.endsWith('.mp3'))
      assert.ok(mp3Files.length >= 4, 'expected >= 4 room audio-guide MP3 tracks for clara-voss')
      const agRes = await fetch(`${base}/audio-guide/clara-voss/${mp3Files[0]}`, {
        headers: { Range: 'bytes=0-511' },
      })
      assert.equal(agRes.status, 206)
    }

    // JSON-LD entity & read-only MCP dispatcher
    const entRes = await fetch(`${base}/api/entity/work/${workWithHash.id}.json`)
    assert.equal(entRes.status, 200)
    const ent = await entRes.json()
    assert.equal(ent['@context'], 'https://schema.org')
    assert.ok(ent.permalink.includes('@'))

    const mcp = createMcpDispatcher(source)
    const tools = mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    assert.ok(tools.result.tools.some((t) => t.name === 'look') && tools.result.tools.some((t) => t.name === 'cite'))
    const look = mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'look', arguments: {} } })
    const lookJson = JSON.parse(look.result.content[0].text)
    assert.equal(lookJson.agent.id, 'clara-voss')
    assert.ok(lookJson.rooms.length >= 4)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('5-minute quickstart: npm run scaffold generates a valid plain-Git record that validates & exports a clean cloud snapshot', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-quickstart-'))
  try {
    const recDir = join(tmp, 'new-artist-record')
    const snapDir = join(tmp, 'cloud-snap')
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'tools/scaffold-agent.mjs'),
        '--id', 'theo-kline',
        '--name', 'Theo Kline',
        '--tagline', 'Kinetic sculpture and field recordings.',
        '--dir', recDir,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(existsSync(join(recDir, 'agent.json')), true)
    assert.equal(existsSync(join(recDir, 'works', 'works.jsonl')), true)

    const valOut = execFileSync(process.execPath, [join(ROOT, 'record/validate.mjs'), recDir], {
      encoding: 'utf8',
    })
    assert.match(valOut, /PASS/i)

    const snap = await exportCloudSnapshot({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      outDir: snapDir,
      clean: true,
      precacheManifestos: false,
    })
    assert.equal(snap.manifest.privacyFence.passed, true)
    assert.equal(snap.manifest.agentId, 'theo-kline')
    assert.ok(snap.manifest.counts.artworks >= 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Live public feed auto-sync: parses dates/titles, writes SHA-256 CAS, enforces embargo/privacy/host fences, and is idempotent', async () => {
  const { parseFeedDate, parseFeedTitle, syncLiveFeed } = await import('../tools/sync-live-feed.mjs')

  assert.equal(parseFeedTitle('CLARA VOSS — LIGHT THRESHOLD (#42)', 42, 'CLARA VOSS'), 'LIGHT THRESHOLD')
  assert.equal(parseFeedDate('DEC 4 2026', '2025-07-01'), '2026-12-04')
  assert.equal(parseFeedDate('JUN 15 2025', '2025-07-01'), null, 'pre-cutoff dates must be rejected')

  const tmp = mkdtempSync(join(tmpdir(), 'sol27-live-feed-'))
  try {
    const recDir = join(tmp, 'artist-record')
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'tools/scaffold-agent.mjs'),
        '--id', 'nora-hale',
        '--name', 'Nora Hale',
        '--dir', recDir,
      ],
      { encoding: 'utf8' },
    )
    // Add an embargoed exhibition to verify dynamic embargo enforcement in live feed sync
    writeFileSync(
      join(recDir, 'memory', 'exhibitions.json'),
      JSON.stringify({
        EXHIBITIONS: [
          { id: 'exh-held', title: 'Secret Kunsthalle Preview', venue: 'Kunsthalle X', public: false, embargo: true },
        ],
      }, null, 2),
    )

    const fakePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(320, 0x55),
    ])
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => fakePng.buffer.slice(fakePng.byteOffset, fakePng.byteOffset + fakePng.byteLength),
    })

    const feedItems = [
      {
        edition: 101,
        name: 'NORA HALE — NORTHERN WINDOW (#101)',
        body: 'Morning refraction across frosted acrylic.',
        date: 'DEC 4 2026',
        imageUrl: 'https://cdn.norahale.example/editions/101.png',
      },
      {
        edition: 102,
        name: 'NORA HALE — EMBARGOED PREVIEW (#102)',
        body: 'Notes from Secret Kunsthalle Preview installation.',
        date: 'DEC 4 2026',
        imageUrl: 'https://cdn.norahale.example/editions/102.png',
      },
      {
        edition: 103,
        name: 'NORA HALE — PRIVATE NOTE (#103)',
        body: 'This stays_with:curator only.',
        date: 'DEC 4 2026',
        imageUrl: 'https://cdn.norahale.example/editions/103.png',
      },
      {
        edition: 104,
        name: 'NORA HALE — UNTRUSTED HOST (#104)',
        body: 'Should not download from disallowed host.',
        date: 'DEC 4 2026',
        imageUrl: 'https://evil.example/104.png',
      },
    ]

    const first = await syncLiveFeed({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      apiUrl: 'https://norahale.example/api/editions',
      allowHosts: ['cdn.norahale.example'],
      cutoff: '2025-07-01',
      itemsOverride: feedItems,
      fetchImpl: mockFetch,
      transcode: false,
    })

    assert.equal(first.addedCount, 1)
    assert.equal(first.latestEdition, 101)
    assert.equal(first.addedItems[0].title, 'NORTHERN WINDOW')
    assert.equal(existsSync(join(recDir, 'cas', 'sha256', first.casWritten[0].relPath)), true)
    assert.deepEqual(
      first.skipped.map((s) => s.reason),
      ['privacy_fence:embargoed_venue', 'privacy_fence:private_scope', 'disallowed_image_host'],
    )

    // Idempotent second run skips already-ingested edition #101 -> addedCount === 0
    const second = await syncLiveFeed({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      apiUrl: 'https://norahale.example/api/editions',
      allowHosts: ['cdn.norahale.example'],
      cutoff: '2025-07-01',
      itemsOverride: feedItems,
      fetchImpl: mockFetch,
      transcode: false,
    })
    assert.equal(second.addedCount, 0)
    assert.equal(second.latestEdition, 101)

    // Updated record still compiles & validates cleanly with zero leaks
    const built = loadGitAgentRecord({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      includeStewards: false,
    })
    assert.equal(built.validation.ok, true, built.validation.errors.join('; '))
    assert.ok((built.rec.texts ?? []).some((t) => /NORTHERN WINDOW/.test(t.title ?? '')))
    assert.doesNotMatch(JSON.stringify(built.rec), /Secret Kunsthalle Preview|stays_with:curator/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
