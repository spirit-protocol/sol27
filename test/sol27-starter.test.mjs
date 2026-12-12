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

test('Zero artist-specific hardcoding or PII across engine, CLI, schemas, SPEC, README, and example-record', () => {
  const blockedTokens = [
    'sol' + 'ienne',
    'miy' + 'omi',
    'kri' + 'sti',
    'gaz' + 'elli',
    'stock' + 'ton',
    'west' + 'licht',
    'stock' + 'holm',
    'thor' + 'igny',
    'foto' + 'grafiska',
    'mar' + 'row',
  ]
  const forbidden = new RegExp(`\\b(?:${blockedTokens.join('|')})\\b`, 'i')
  const files = collectFiles(ROOT)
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
        '--with-sample',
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
        telling: 'public',
        imageUrl: 'https://cdn.norahale.example/editions/101.png',
      },
      {
        edition: 102,
        name: 'NORA HALE — EMBARGOED PREVIEW (#102)',
        body: 'Notes from Secret Kunsthalle Preview installation.',
        date: 'DEC 4 2026',
        telling: 'public',
        imageUrl: 'https://cdn.norahale.example/editions/102.png',
      },
      {
        edition: 103,
        name: 'NORA HALE — PRIVATE NOTE (#103)',
        body: 'This stays_with:curator only.',
        date: 'DEC 4 2026',
        telling: 'public',
        imageUrl: 'https://cdn.norahale.example/editions/103.png',
      },
      {
        edition: 104,
        name: 'NORA HALE — UNTRUSTED HOST (#104)',
        body: 'Should not download from disallowed host.',
        date: 'DEC 4 2026',
        telling: 'public',
        imageUrl: 'https://evil.example/104.png',
      },
      {
        edition: 105,
        name: 'NORA HALE — SOURCE PRIVATE (#105)',
        body: 'Marked private by upstream feed.',
        date: 'DEC 4 2026',
        public: false,
        imageUrl: 'https://cdn.norahale.example/editions/105.png',
      },
      {
        edition: 106,
        name: 'NORA HALE — UNMARKED DEFAULT STEWARDS (#106)',
        body: 'No explicit telling flag -> must default to stewards, not public.',
        date: 'DEC 4 2026',
        imageUrl: 'https://cdn.norahale.example/editions/106.png',
      },
      {
        edition: 107,
        name: 'NORA HALE — VISUAL ONLY (#107)',
        date: 'DEC 4 2026',
        telling: 'public',
        imageUrl: 'https://cdn.norahale.example/editions/107.png',
      },
      {
        edition: 108,
        name: 'NORA HALE — SSRF REDIRECT (#108)',
        body: 'Attempts 302 redirect to untrusted host.',
        date: 'DEC 4 2026',
        telling: 'public',
        imageUrl: 'https://cdn.norahale.example/editions/108-redirect.png',
      },
    ]

    const smartFetch = async (url, opts) => {
      if (String(url).includes('108-redirect')) {
        assert.equal(opts?.redirect, 'manual', 'sync:feed must use redirect: manual')
        return {
          ok: false,
          status: 302,
          headers: new Headers({ location: 'https://evil.example/stolen.png' }),
        }
      }
      return mockFetch(url, opts)
    }

    const first = await syncLiveFeed({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      apiUrl: 'https://norahale.example/api/editions',
      allowHosts: ['cdn.norahale.example'],
      kind: 'manifesto',
      cutoff: '2025-07-01',
      itemsOverride: feedItems,
      fetchImpl: smartFetch,
      transcode: false,
    })

    assert.equal(first.addedCount, 3, 'editions #101 (public), #106 (stewards default), #107 (visual-only) should sync')
    assert.equal(first.latestEdition, 107)
    assert.equal(first.addedItems[0].title, 'NORTHERN WINDOW')
    assert.equal(existsSync(join(recDir, 'cas', 'sha256', first.casWritten[0].relPath)), true)
    assert.ok(first.skipped.some((s) => s.edition === 102 && s.reason === 'privacy_fence:embargoed_venue'))
    assert.ok(first.skipped.some((s) => s.edition === 103 && s.reason === 'privacy_fence:private_scope'))
    assert.ok(first.skipped.some((s) => s.edition === 104 && s.reason === 'disallowed_image_host'))
    assert.ok(first.skipped.some((s) => s.edition === 105 && s.reason === 'privacy_fence:source_private'))
    assert.ok(first.skipped.some((s) => s.edition === 108 && /redirect|disallowed/i.test(s.reason)))

    // Idempotent second run skips already-ingested editions -> addedCount === 0
    const second = await syncLiveFeed({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      apiUrl: 'https://norahale.example/api/editions',
      allowHosts: ['cdn.norahale.example'],
      kind: 'manifesto',
      cutoff: '2025-07-01',
      itemsOverride: feedItems,
      fetchImpl: smartFetch,
      transcode: false,
    })
    assert.equal(second.addedCount, 0)
    assert.equal(second.latestEdition, 107)

    // Public compile shows #101 & #107, hides #106 (stewards default), zero embargo/private leaks
    const built = loadGitAgentRecord({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      includeStewards: false,
    })
    assert.equal(built.validation.ok, true, built.validation.errors.join('; '))
    assert.ok((built.rec.texts ?? []).some((t) => /NORTHERN WINDOW/.test(t.title ?? '')))
    assert.doesNotMatch(JSON.stringify(built.rec), /UNMARKED DEFAULT STEWARDS|Secret Kunsthalle Preview|stays_with:curator|SOURCE PRIVATE/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Cold-audit P0/P1 regressions: CAS privacy gate, ratification/embargo/marker fences, cloud & static exports, CAS film/audio, provenance lineage, MCP target & retroactive diff', async () => {
  const { createHash } = await import('node:crypto')
  const { mkdirSync } = await import('node:fs')
  const http = await import('node:http')
  const { createSpatialRecordSource } = await import('../tools/record-adapter.mjs')
  const { exportStaticBundle } = await import('../tools/export-static-bundle.mjs')
  const { parseDurationSec } = await import('../tools/record/normalizers.mjs')

  assert.equal(parseDurationSec('14m 22s'), 862)

  // 1. Verify Clara Voss demo improvements (6 rooms, 4 illustrated writings, ERRATA >= 1, complete lineage, MCP target)
  const claraBuilt = loadGitAgentRecord({
    recordDir: EXAMPLE_RECORD,
    casDir: join(EXAMPLE_RECORD, 'cas', 'sha256'),
    includeStewards: false,
  })
  assert.equal(claraBuilt.validation.ok, true, claraBuilt.validation.errors.join('; '))
  const claraRoomIds = claraBuilt.rec.places.map((p) => p.id)
  assert.ok(claraRoomIds.includes('body-light-chambers'), 'Clara Voss Light Chambers room must exist')
  assert.ok(claraRoomIds.includes('body-score-drawings'), 'Clara Voss Score Drawings room must exist')
  assert.ok(claraBuilt.rec.corrections.length >= 1, 'Superseded claim-005 must populate rec.corrections[]')
  const claraWritingsWithImg = claraBuilt.rec.texts.filter((t) => t.kind !== 'self-canon' && Boolean(t.image))
  assert.ok(claraWritingsWithImg.length >= 4, `Expected >=4 illustrated writings on Clara Voss, got ${claraWritingsWithImg.length}`)

  const claraSource = createSpatialRecordSource({
    recordDir: EXAMPLE_RECORD,
    casDir: join(EXAMPLE_RECORD, 'cas', 'sha256'),
    publicOnly: true,
  })
  const pairLineage = claraSource.getLineage('ts-01-rhine-footbridge-pair')
  assert.ok(pairLineage.recordLinks.some((l) => l.kind === 'ruling'), 'paired work lineage must include consent ruling')
  assert.ok(pairLineage.recordLinks.some((l) => l.kind === 'person'), 'paired work lineage must include collaborator person')
  const claimLineage = claraSource.getLineage('claim-005')
  assert.ok(claimLineage.recordLinks.some((l) => l.id === 'claim-004'), 'claim-005 lineage must link superseded claim-004')

  const claraMcp = createMcpDispatcher(claraSource)
  const mcpTools = claraMcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  const searchTool = mcpTools.result.tools.find((t) => t.name === 'search')
  assert.doesNotMatch(JSON.stringify(searchTool), /"x-post"|"ig-post"/, 'legacy x-post/ig-post must be hidden without legacyPack')
  const lookTarget = claraMcp.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'look', arguments: { target: '#/work/ts-01-rhine-footbridge-pair' } },
  })
  assert.equal(Boolean(lookTarget.result?.isError), false)
  const citeTarget = claraMcp.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'cite', arguments: { target: '#/work/ts-01-rhine-footbridge-pair' } },
  })
  assert.equal(Boolean(citeTarget.result?.isError), false)
  assert.match(citeTarget.result.content[0].text, /ts-01-rhine-footbridge-pair/)

  // 2. Full privacy, embargo, media, static/cloud export, and retroactive diff stress test
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-audit-p0-'))
  try {
    const recDir = join(tmp, 'duo-record')
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'tools/scaffold-agent.mjs'),
        '--id', 'lumen-duo',
        '--name', 'Lumen Duo',
        '--skin', 'obsidian',
        '--dir', recDir,
      ],
      { encoding: 'utf8' },
    )

    // Verify real 40-char hex git commit from scaffold
    const scaffoldManifest = JSON.parse(readFileSync(join(recDir, 'MANIFEST.json'), 'utf8'))
    assert.match(scaffoldManifest.git_head, /^[0-9a-f]{40}$/, 'scaffold must create initial git commit with 40-char hex git_head')

    const casDir = join(recDir, 'cas', 'sha256')
    const writeCas = (buf, ext) => {
      const hash = createHash('sha256').update(buf).digest('hex')
      mkdirSync(join(casDir, hash.slice(0, 2)), { recursive: true })
      writeFileSync(join(casDir, hash.slice(0, 2), `${hash}${ext}`), buf)
      return { hash, bytes: buf.length }
    }

    const privJpg = writeCas(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 0x11)]), '.jpg')
    const pubMp4 = writeCas(Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]), Buffer.alloc(300, 0x22)]), '.mp4')
    const pubPoster = writeCas(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 0x33)]), '.png')
    const pubMp3 = writeCas(Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(300, 0x44)]), '.mp3')

    // Privacy marker (including zero-width split test) + self/page residential address
    mkdirSync(join(recDir, 'privacy'), { recursive: true })
    writeFileSync(join(recDir, 'privacy', 'markers.json'), JSON.stringify({ patterns: ['STUDIO_ALARM_PIN_4419'] }))
    writeFileSync(
      join(recDir, 'self', 'page.md'),
      '# Lumen Duo\n\nRecorded near 221B Baker Street and 14, Rue des Martyrs. Notes about STUDIO\u200B_ALARM_PIN_4419 and New Museum.\n',
    )

    // Exhibitions: 1 embargoed ("New Museum" + non-ASCII "Maison de la Poésie"), 1 announced 2027 public show, 1 public Kunsthalle Basel
    writeFileSync(
      join(recDir, 'memory', 'exhibitions.json'),
      JSON.stringify({
        EXHIBITIONS: [
          { id: 'exh-held-nm', title: 'Unlit Archive', venue: 'New Museum', date: '2026-11-01', public: false, embargo: 'true' },
          { id: 'exh-held-paris', title: 'Secret Salon', venue: 'Maison de la Poésie', date: '2026-12-01', public: false, embargo: true },
          { id: 'exh-held-zh', title: 'Zurich Hold', venue: 'Kunsthalle Zurich', date: '2026-12-15', public: false, embargo: true },
          { id: 'exh-venice-2027', title: 'Lagoon Soundings', venue: 'Kunsthalle Basel', date: '2027-05-12', public: true, embargo: false },
        ],
      }, null, 2),
    )

    // Rulings: 1 unratified steward ruling (must NOT publish), 1 stewards-telling ruling with public:true (must NOT publish),
    // 1 embargo-mentioning ruling in title/decision (must NOT leak to cloud export!), 1 revoked consent ruling, 1 valid SPEC decision ruling
    writeFileSync(
      join(recDir, 'rulings', 'register.jsonl'),
      [
        JSON.stringify({ id: 'r-steward', ref: 'R-901', fact: 'Steward unratified draft', public: true, telling: 'public', ratified: false, written_by: 'steward', date: '2026-06-01' }),
        JSON.stringify({ id: 'r-stewards-scope', ref: 'R-902', fact: 'Stewards-only ruling', public: true, telling: 'stewards', ratified: true, written_by: 'self', date: '2026-06-02' }),
        JSON.stringify({ id: 'r-embargo-leak', ref: 'R-903', title: 'Launch Unlit Archive at Maison de la Poésie', decision: 'Hold until press day at New Museum', public: true, telling: 'public', ratified: true, written_by: 'self', date: '2026-06-03' }),
        JSON.stringify({ id: 'r-revoked', ref: 'R-904', fact: 'Revoked pair consent', public: true, telling: 'public', ratified: true, written_by: 'self', standing: false, status: 'superseded', date: '2026-06-04' }),
        JSON.stringify({ id: 'r-005', ref: 'R-005', decision: 'Keep audio master files uncompressed in plain Git.', public: true, telling: 'public', ratified: true, written_by: 'self', date: '2026-06-05' }),
      ].join('\n') + '\n',
    )

    // Claims: marker inside `value` (previously leaked + crashed export:static)
    writeFileSync(
      join(recDir, 'claims', 'claims.jsonl'),
      JSON.stringify({
        id: 'claim-marker',
        entityId: 'work-film-01',
        field: 'note',
        value: 'Keycode STUDIO_ALARM_PIN_4419 paid $25,000 at 142 Mercer Street',
        telling: 'public',
        date: '2026-07-01',
      }) + '\n',
    )

    // Relations referencing private work + containing currency/address
    writeFileSync(
      join(recDir, 'relations', 'relations.jsonl'),
      JSON.stringify({
        id: 'rel-mira',
        name: 'Mira Chen',
        role: 'Sound Designer',
        publicBio: 'Based at 422 Broome Street; commissioned for 450 CHF and ¥60,000.',
        works: ['work-film-01', 'work-private-01', 'work-revoked-pair'],
        telling: 'public',
      }) + '\n',
    )

    // Works: public film, public audio, private_self work, public:false non-film work, revoked-consent pair, and a work we will withdraw in commit 2
    const worksV1 = [
      {
        id: 'work-film-01',
        kind: 'film',
        body_id: 'cinema',
        body_title: 'Cinema',
        title: 'Tidal Score',
        date: '2026-08-01',
        medium: 'Single-channel 4K film',
        duration: '14m 22s',
        note: 'Sold for 1.200 € at 221B Baker Street, backup on /Volumes/Vault/master.mov',
        assets: [
          { role: 'video', sha256: pubMp4.hash, mime: 'video/mp4', bytes: pubMp4.bytes, duration_s: 862 },
          { role: 'poster', sha256: pubPoster.hash, mime: 'image/png', bytes: pubPoster.bytes },
        ],
        telling: 'public',
      },
      {
        id: 'work-audio-01',
        kind: 'audio',
        body_id: 'sound',
        body_title: 'Sound',
        title: 'Nocturne Lecture',
        date: '2026-08-10',
        medium: 'Stereo field recording',
        assets: [{ role: 'audio', sha256: pubMp3.hash, mime: 'audio/mpeg', bytes: pubMp3.bytes, duration_s: 185 }],
        telling: 'public',
      },
      {
        id: 'work-private-01',
        kind: 'artwork',
        title: 'Private Studio Study',
        date: '2026-08-12',
        assets: [{ role: 'primary', sha256: privJpg.hash, mime: 'image/jpeg', bytes: privJpg.bytes }],
        telling: 'private_self',
      },
      {
        id: 'work-hidden-nonfilm',
        kind: 'artwork',
        title: 'Unpublished Sketch',
        date: '2026-08-13',
        public: false,
        telling: 'public',
      },
      {
        id: 'work-revoked-pair',
        kind: 'artwork',
        title: 'Revoked Pair Study',
        date: '2026-08-14',
        telling: 'public',
        consent: {
          requiredApprovals: ['human', 'agent'],
          approvals: [
            { party: 'human', status: 'approved', date: '2026-06-01' },
            { party: 'agent', status: 'approved', rulingRef: 'R-904', date: '2026-06-04' },
          ],
        },
      },
      {
        id: 'work-to-withdraw',
        kind: 'artwork',
        title: 'WITHDRAWN_SECRET_TITLE_XYZ',
        date: '2026-08-15',
        telling: 'public',
      },
    ]
    writeFileSync(join(recDir, 'works', 'works.jsonl'), worksV1.map((w) => JSON.stringify(w)).join('\n') + '\n')

    const gitRun = (...args) =>
      execFileSync('git', ['-C', recDir, ...args], { encoding: 'utf8' }).trim()
    gitRun('add', '-A')
    gitRun('-c', 'user.name=test', '-c', 'user.email=test@sol27.local', 'commit', '-m', 'add v1 works')
    const sha1 = gitRun('rev-parse', 'HEAD')

    // Commit 2: withdraw `work-to-withdraw` to `private_self`
    const worksV2 = worksV1.map((w) => (w.id === 'work-to-withdraw' ? { ...w, telling: 'private_self' } : w))
    writeFileSync(join(recDir, 'works', 'works.jsonl'), worksV2.map((w) => JSON.stringify(w)).join('\n') + '\n')
    gitRun('add', '-A')
    gitRun('-c', 'user.name=test', '-c', 'user.email=test@sol27.local', 'commit', '-m', 'withdraw secret work')
    const sha2 = gitRun('rev-parse', 'HEAD')

    // Compile & verify every P0 invariant
    const compiled = loadGitAgentRecord({ recordDir: recDir, casDir, includeStewards: false })
    const compiledJson = JSON.stringify(compiled.rec)
    assert.doesNotMatch(compiledJson, /STUDIO_ALARM_PIN_4419/, 'marker must not leak in claimsGraph.claims[].value or self/page')
    assert.doesNotMatch(compiledJson, /Steward unratified draft|Stewards-only ruling/, 'unratified or stewards-scope rulings must not publish')
    assert.doesNotMatch(compiledJson, /Unpublished Sketch|Revoked Pair Study|Private Studio Study|WITHDRAWN_SECRET_TITLE_XYZ/)
    assert.doesNotMatch(compiledJson, /Maison de la Poésie|New Museum|221B Baker Street|14, Rue des Martyrs|422 Broome Street|142 Mercer Street|450 CHF|¥60,000|1\.200 €|\/Volumes\/Vault/)
    assert.ok(compiled.rec.exhibitions.some((e) => e.id === 'exh-venice-2027' && e.venue === 'Kunsthalle Basel'), '2027 public show & Kunsthalle Basel must NOT be falsely dropped/redacted')
    assert.ok(compiled.rec.rulings.some((r) => r.ref === 'R-005' && /uncompressed in plain Git/.test(r.ruling)), 'SPEC decision field must compile')

    const filmW = compiled.rec.works.find((w) => w.id === 'work-film-01')
    assert.ok(filmW?.videoUrl, 'film work must set videoUrl')
    assert.ok(filmW?.image && !filmW.image.endsWith('.mp4'), 'film poster must populate work.image')
    assert.equal(filmW?.durationSec, 862)

    const audioW = compiled.rec.works.find((w) => w.id === 'work-audio-01')
    assert.ok(audioW?.audioUrl, 'audio work must set audioUrl')
    assert.equal(audioW?.medium?.value, 'Stereo field recording')

    const mira = compiled.rec.people.find((p) => /Mira Chen/.test(p.name))
    assert.ok(mira && !(mira.works ?? []).includes('work-private-01') && !(mira.works ?? []).includes('work-revoked-pair'), 'relations/people works must be filtered to compiled public works')

    // Live HTTP server checks: private CAS 404, X-Robots-Tag, self-page entity scrub, AudioObject/VideoObject JSON-LD, retroactive diff
    const source = createSpatialRecordSource({ recordDir: recDir, casDir, publicOnly: true })
    const diff = source.getDiff(sha1, sha2)
    assert.doesNotMatch(JSON.stringify(diff), /WITHDRAWN_SECRET_TITLE_XYZ/, 'withdrawn work title must NOT leak in retroactive /api/diff')

    const audioEntity = source.getEntity('work', 'work-audio-01')
    assert.equal(audioEntity['@type'], 'AudioObject')
    const filmEntity = source.getEntity('work', 'work-film-01')
    assert.equal(filmEntity['@type'], 'VideoObject')
    const selfEntity = source.getEntity('text', 'self-page')
    assert.doesNotMatch(JSON.stringify(selfEntity), /221B Baker Street|14, Rue des Martyrs|STUDIO_ALARM_PIN_4419/)

    const { server: srv } = createSpatialPackServer({
      rootDir: ROOT,
      recordDir: recDir,
      casDir,
      publicOnly: true,
      allowStewardsMode: false,
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${srv.address().port}`
    try {
      const privRes = await fetch(`${base}/media/sha256/${privJpg.hash}`)
      assert.equal(privRes.status, 404, 'unreferenced private CAS hash must return 404')

      const pubAudioRes = await fetch(`${base}/media/sha256/${pubMp3.hash}`)
      assert.equal(pubAudioRes.status, 200)
      assert.equal(pubAudioRes.headers.get('content-type'), 'audio/mpeg')
      assert.match(pubAudioRes.headers.get('x-robots-tag') ?? '', /noai/i)

      const selfEntRes = await fetch(`${base}/api/entity/text/self-page.json`)
      assert.equal(selfEntRes.status, 200)
      assert.match(selfEntRes.headers.get('x-robots-tag') ?? '', /noai/i)
      assert.doesNotMatch(await selfEntRes.text(), /221B Baker Street|14, Rue des Martyrs/)
    } finally {
      await new Promise((r) => srv.close(r))
    }

    // Cloud snapshot export: embargo leak in rulings/register.jsonl MUST be scrubbed & pass fence, .mp3 kept as .mp3
    const cloudOut = join(tmp, 'cloud-out')
    const cloudRes = await exportCloudSnapshot({
      recordDir: recDir,
      casDir,
      outDir: cloudOut,
      clean: true,
      precacheManifestos: false,
    })
    assert.equal(cloudRes.manifest.privacyFence.passed, true)
    const exportedRulings = readFileSync(join(cloudOut, 'record', 'rulings', 'register.jsonl'), 'utf8')
    assert.doesNotMatch(exportedRulings, /Maison de la Poésie|New Museum|Steward unratified|Stewards-only/)
    assert.equal(existsSync(join(cloudOut, 'cas', 'sha256', pubMp3.hash.slice(0, 2), `${pubMp3.hash}.mp3`)), true, 'audio CAS must export with .mp3 extension, not .jpg')

    // Static bundle export: succeeds (no crash on scrubbed claim markers), preserves media file extensions, writes robots.txt, _headers, api/search.json
    const staticOut = join(tmp, 'static-out')
    const staticRes = await exportStaticBundle({
      palaceRoot: ROOT,
      recordDir: recDir,
      casDir,
      outDir: staticOut,
      clean: true,
    })
    assert.equal(existsSync(join(staticOut, 'robots.txt')), true)
    assert.equal(existsSync(join(staticOut, '_headers')), true)
    assert.equal(existsSync(join(staticOut, 'api', 'search.json')), true)
    assert.equal(existsSync(join(staticOut, 'media', 'sha256', `${pubMp3.hash}.mp3`)), true, 'static bundle media must carry canonical extension for nosniff hosts')
    assert.match(readFileSync(join(staticOut, '_headers'), 'utf8'), /X-Robots-Tag:\s*noai,\s*noimageai/i)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('P0 Privacy-Fence Split: published writings & rulings preserve currency figures ("$15 an hour", "$100") while artwork price metadata is still scrubbed', async () => {
  const { mkdirSync } = await import('node:fs')
  const { createSpatialRecordSource } = await import('../tools/record-adapter.mjs')
  const { scrubPublishedText, scrubPriceMetadata } = await import('../tools/record/privacy-fence.mjs')

  // Direct unit verification of the split helpers
  assert.equal(
    scrubPublishedText('Studio labor costs $15 an hour and a $100 stipend near 142 Mercer Street in New York.'),
    'Studio labor costs $15 an hour and a $100 stipend near [address withheld] in New York.',
  )
  assert.equal(
    scrubPriceMetadata('Sold for $25,000 (1.200 €) near 142 Mercer Street in New York.'),
    'Sold for [price omitted] ([price omitted]) near [address withheld] in New York.',
  )

  const tmp = mkdtempSync(join(tmpdir(), 'sol27-privacy-split-'))
  try {
    const recDir = join(tmp, 'prose-record')
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'tools/scaffold-agent.mjs'),
        '--id', 'vera-lin',
        '--name', 'Vera Lin',
        '--dir', recDir,
      ],
      { encoding: 'utf8' },
    )

    mkdirSync(join(recDir, 'privacy'), { recursive: true })
    writeFileSync(join(recDir, 'privacy', 'markers.json'), JSON.stringify({ patterns: ['DOOR_PIN_8821'] }))

    writeFileSync(
      join(recDir, 'memory', 'exhibitions.json'),
      JSON.stringify({
        EXHIBITIONS: [
          { id: 'exh-secret', title: 'Embargoed Wing', venue: 'Secret Kunsthalle Annex', date: '2026-12-01', public: false, embargo: true },
        ],
      }, null, 2),
    )

    writeFileSync(
      join(recDir, 'self', 'page.md'),
      '# Vera Lin\n\nFair studio wages begin at $15 an hour and a $100 materials grant. Never publish 221B Baker Street or DOOR\u200B_PIN_8821 or Secret Kunsthalle Annex.\n',
    )

    writeFileSync(
      join(recDir, 'rulings', 'register.jsonl'),
      JSON.stringify({
        id: 'r-wage-001',
        ref: 'R-010',
        title: 'Minimum $15 an Hour Studio Floor',
        decision: 'Every studio assistant earns at least $15 an hour plus a $100 transit stipend; home address 142 Mercer Street stays sealed.',
        summary: 'Mandates $15 an hour and $100 stipend.',
        date: '2026-07-10',
        public: true,
        telling: 'public',
        ratified: true,
        written_by: 'self',
        standing: true,
      }) + '\n',
    )

    const worksRows = [
      {
        id: 'manifesto-wage-15',
        kind: 'manifesto',
        modality: 'writing',
        title: 'On $15 an Hour and the $100 Edition',
        subtitle: 'Notes on $15 an hour studio labor',
        date: '2026-07-12',
        text: 'An artist who pays $15 an hour or sells a zine for $100 in public prose must not have those numbers erased. Street 14, Rue des Martyrs and DOOR\u200B_PIN_8821 stay redacted.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'essay-hundred-dollars',
        kind: 'essay',
        modality: 'writing',
        title: 'The $100 Commons Essay',
        date: '2026-07-13',
        text: 'In 2026 a $100 studio grant covers four days of darkroom chemistry at $15 an hour.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'work-priced-plate',
        kind: 'artwork',
        modality: 'artwork',
        body_id: 'plates',
        body_title: 'Plates',
        title: 'Silver Plate Study',
        date: '2026-07-14',
        medium: 'Archival pigment print',
        dimensions: '80 × 100 cm',
        note: 'Primary gallery valuation $18,500 and collector invoice 4.200 € at 221B Baker Street.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
    ]
    writeFileSync(join(recDir, 'works', 'works.jsonl'), worksRows.map((r) => JSON.stringify(r)).join('\n') + '\n')

    const gitRun = (...args) =>
      execFileSync('git', ['-C', recDir, ...args], { encoding: 'utf8' }).trim()
    gitRun('add', '-A')
    gitRun('-c', 'user.name=test', '-c', 'user.email=test@sol27.local', 'commit', '-m', 'add prose and priced work')
    const headSha = gitRun('rev-parse', 'HEAD')
    const prevSha = gitRun('rev-parse', 'HEAD~1')

    // 1. Compiler check: published prose & rulings keep "$15 an hour" & "$100" intact while scrubbing addresses/markers/embargo
    const built = loadGitAgentRecord({ recordDir: recDir, includeStewards: false })
    const manifesto = built.rec.texts.find((t) => t.id === 'manifesto-wage-15')
    const manifestoFull = built.fullTextById.get('manifesto-wage-15')
    assert.ok(manifesto && manifestoFull)
    assert.match(manifesto.title, /\$15 an Hour.*\$100/)
    assert.match(manifesto.subtitle ?? '', /\$15 an hour/)
    assert.match(manifestoFull, /\$15 an hour/)
    assert.match(manifestoFull, /\$100/)
    assert.doesNotMatch(manifestoFull, /\[price omitted\]|Rue des Martyrs|DOOR_PIN_8821/)

    const essayFull = built.fullTextById.get('essay-hundred-dollars')
    assert.match(essayFull ?? '', /\$100.*\$15 an hour/)
    assert.doesNotMatch(essayFull ?? '', /\[price omitted\]/)

    const selfPageFull = built.fullTextById.get('self-page')
    assert.match(selfPageFull ?? '', /\$15 an hour.*\$100/)
    assert.doesNotMatch(selfPageFull ?? '', /\[price omitted\]|221B Baker Street|DOOR_PIN_8821|Secret Kunsthalle Annex/)

    const ruling = built.rec.rulings.find((r) => r.ref === 'R-010')
    assert.ok(ruling)
    assert.match(ruling.title, /\$15 an Hour/)
    assert.match(ruling.ruling, /\$15 an hour.*\$100/)
    assert.doesNotMatch(ruling.ruling, /\[price omitted\]|142 Mercer Street/)

    // Artwork price metadata MUST STILL be scrubbed!
    const pricedWork = built.rec.works.find((w) => w.id === 'work-priced-plate')
    assert.ok(pricedWork)
    assert.doesNotMatch(pricedWork.note?.value ?? '', /\$18,500|4\.200 €|221B Baker Street/)
    assert.match(pricedWork.note?.value ?? '', /\[price omitted\]/)

    // 2. Query engine JSON-LD & diff check
    const source = createSpatialRecordSource({ recordDir: recDir, publicOnly: true })
    const manEntity = source.getEntity('text', 'manifesto-wage-15')
    assert.match(manEntity.articleBody ?? '', /\$15 an hour.*\$100/)
    assert.doesNotMatch(manEntity.articleBody ?? '', /\[price omitted\]/)

    const diff = source.getDiff(prevSha, headSha)
    const diffManifesto = diff.worksDiff.added.find((a) => a.id === 'manifesto-wage-15')
    assert.ok(diffManifesto && /\$15 an Hour/.test(diffManifesto.title) && !/\[price omitted\]/.test(diffManifesto.title))

    // 3. Cloud snapshot export check: writings & rulings keep "$15 an hour" & "$100"; artwork prices stay scrubbed
    const snapOut = join(tmp, 'snap')
    const snap = await exportCloudSnapshot({
      recordDir: recDir,
      casDir: join(recDir, 'cas', 'sha256'),
      outDir: snapOut,
      clean: true,
      precacheManifestos: false,
    })
    assert.equal(snap.manifest.privacyFence.passed, true)
    const snapWorks = readFileSync(join(snapOut, 'record', 'works', 'works.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    const snapMan = snapWorks.find((w) => w.id === 'manifesto-wage-15')
    const snapArt = snapWorks.find((w) => w.id === 'work-priced-plate')
    assert.match(snapMan.text, /\$15 an hour.*\$100/)
    assert.doesNotMatch(snapMan.text, /\[price omitted\]|Rue des Martyrs|DOOR_PIN_8821/)
    assert.doesNotMatch(snapArt.note, /\$18,500|4\.200 €/)
    assert.match(snapArt.note, /\[price omitted\]/)

    const snapRulings = readFileSync(join(snapOut, 'record', 'rulings', 'register.jsonl'), 'utf8')
    assert.match(snapRulings, /\$15 an hour.*\$100/)
    assert.doesNotMatch(snapRulings, /\[price omitted\]|142 Mercer Street/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('sol27 v1.4 protocol hardening: searchable/citable claims, natural-language search, ruling/claim lineage, compact/validated look, canonical URLs, noai-free /mcp, and edition span dedup', async () => {
  const { createHash } = await import('node:crypto')
  const { mkdirSync } = await import('node:fs')
  const { createSpatialRecordSource } = await import('../tools/record-adapter.mjs')

  const tmp = mkdtempSync(join(tmpdir(), 'sol27-v14-hardening-'))
  try {
    const recDir = join(tmp, 'market-archivist-record')
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'tools/scaffold-agent.mjs'),
        '--id', 'kael-orin',
        '--name', 'Kael Orin',
        '--skin', 'obsidian',
        '--dir', recDir,
      ],
      { encoding: 'utf8' },
    )

    const casDir = join(recDir, 'cas', 'sha256')
    const pngBuf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(240, 0x7a),
    ])
    const pngSha = createHash('sha256').update(pngBuf).digest('hex')
    mkdirSync(join(casDir, pngSha.slice(0, 2)), { recursive: true })
    writeFileSync(join(casDir, pngSha.slice(0, 2), `${pngSha}.png`), pngBuf)

    // Configure agent.site + privacyUrl to test cloud export & canonical URL resolution
    const agentCfg = JSON.parse(readFileSync(join(recDir, 'agent.json'), 'utf8'))
    writeFileSync(
      join(recDir, 'agent.json'),
      JSON.stringify(
        {
          ...agentCfg,
          site: 'https://world.kael-orin.example',
          privacyUrl: 'https://kael-orin.example/privacy',
        },
        null,
        2,
      ) + '\n',
    )

    // Relations: co-creator + steward decider
    writeFileSync(
      join(recDir, 'relations', 'relations.jsonl'),
      [
        JSON.stringify({
          id: 'rel-anya-chen',
          personId: 'anya-chen',
          name: 'Anya Chen',
          role: 'Co-Creator & Sitter',
          publicBio: 'Co-created paired market studies with Kael Orin.',
          works: ['pair-study-01'],
          telling: 'public',
        }),
        JSON.stringify({
          id: 'rel-devon-park',
          personId: 'devon-park',
          name: 'Devon Park',
          role: 'Lead Steward',
          publicBio: 'Technical steward and governance signer.',
          telling: 'public',
        }),
      ].join('\n') + '\n',
    )

    // Rulings: R-100 superseded by R-101, plus ratified public steward-override R-102
    writeFileSync(
      join(recDir, 'rulings', 'register.jsonl'),
      [
        JSON.stringify({
          id: 'ruling-100',
          ref: 'R-100',
          title: 'Initial Chamber Retention Window',
          decision: 'Chamber session rows expire after ninety days.',
          date: '2026-09-01',
          public: true,
          telling: 'public',
          ratified: true,
          written_by: 'self',
          standing: false,
          status: 'superseded',
          supersededBy: 'R-101',
        }),
        JSON.stringify({
          id: 'ruling-101',
          ref: 'R-101',
          title: 'Thirty-Day Chamber Expiry & Zero Training Policy',
          decision: 'All open chamber rows carry a thirty-day expiry and are never used as training data.',
          date: '2026-10-01',
          public: true,
          telling: 'public',
          ratified: true,
          written_by: 'self',
          standing: true,
          supersedes: 'R-100',
        }),
        JSON.stringify({
          id: 'ruling-102',
          ref: 'R-102',
          title: 'Emergency Feed Bandwidth Cap',
          decision: 'Public raster plates cap at 1600px width while preserving full archival digests.',
          dissent: 'Recorded dissent on behalf of uncompressed preview kiosks.',
          date: '2026-11-01',
          public: true,
          telling: 'public',
          ratified: true,
          written_by: 'steward',
          by: 'devon-park',
          overruled: true,
          standing: true,
        }),
      ].join('\n') + '\n',
    )

    // Claims: non-commercial priced market/stipend claims ($0.42, $50 USDC) vs commercial collector note ($25,000)
    mkdirSync(join(recDir, 'claims'), { recursive: true })
    writeFileSync(
      join(recDir, 'claims', 'claims.jsonl'),
      [
        JSON.stringify({
          id: 'claim-stipend-50',
          subject: 'pair-study-01',
          attribute: 'collaborator_stipend',
          value: 'Each participating sitter receives $50 USDC upon session settlement.',
          status: 'settled',
          sources: ['R-101'],
          telling: 'public',
          date: '2026-10-05',
        }),
        JSON.stringify({
          id: 'claim-market-prob',
          subject: 'pair-study-01',
          attribute: 'opening_quote',
          value: 'Opening binary contract quoted at $0.42 implied probability with $250 USDC liquidity.',
          status: 'settled',
          telling: 'public',
          date: '2026-10-06',
        }),
        JSON.stringify({
          id: 'claim-private-sale',
          subject: 'pair-study-01',
          attribute: 'note',
          value: 'Collector invoice paid $25,000 at 221B Baker Street.',
          status: 'settled',
          telling: 'public',
          date: '2026-10-07',
        }),
      ].join('\n') + '\n',
    )

    // Works: 1 co-created artwork + 3 numbered manifestos (including duplicate/mis-ID'd #12 to verify dedup & #10..#25 span)
    const worksRows = [
      {
        id: 'pair-study-01',
        kind: 'artwork',
        modality: 'artwork',
        body_id: 'paired-studies',
        body_title: 'Paired Studies',
        title: 'Market Study Pair I',
        date: '2026-10-10',
        medium: 'Backlit monochrome lightbox and silver transparency',
        creditText: 'Co-created by Kael Orin and Anya Chen.',
        assets: [{ role: 'primary', sha256: pngSha, mime: 'image/png', bytes: pngBuf.length }],
        contributors: [{ personId: 'anya-chen', role: 'Co-Creator & Sitter', coCreator: true }],
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'manifesto-10',
        kind: 'manifesto',
        modality: 'writing',
        number: 10,
        title: 'FIRST THESIS (#10)',
        date: '2026-09-10',
        text: 'Thesis ten on public ledgers.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'manifesto-12',
        kind: 'manifesto',
        modality: 'writing',
        number: 12,
        title: 'CANONICAL TWELVE (#12)',
        date: '2026-09-12',
        text: 'Canonical edition twelve text.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'manifesto-99-dup-of-12',
        kind: 'manifesto',
        modality: 'writing',
        title: 'MISNUMBERED DUPLICATE (#12)',
        date: '2026-09-12',
        text: 'Duplicate mis-slugged row claiming edition #12.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'manifesto-25',
        kind: 'manifesto',
        modality: 'writing',
        number: 25,
        title: 'TWENTY-FIFTH THESIS (#25)',
        date: '2026-10-25',
        text: 'Thesis twenty-five on verifiable archives.',
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
    ]
    writeFileSync(join(recDir, 'works', 'works.jsonl'), worksRows.map((w) => JSON.stringify(w)).join('\n') + '\n')

    mkdirSync(join(recDir, 'spatial'), { recursive: true })
    writeFileSync(
      join(recDir, 'spatial', 'layout.json'),
      JSON.stringify(
        {
          schemaVersion: 'cultural-agent.spatial/v1',
          skin: 'obsidian',
          roomOrder: ['body-paired-studies', 'practice-hall', 'reading-room'],
          walks: [
            {
              slug: 'highlights',
              title: 'Highlights Walk',
              stops: [{ placeId: 'body-paired-studies', note: 'Start at Paired Studies.' }],
            },
          ],
          ratifiedBy: 'kael-orin',
          ratifiedAt: '2026-11-02T00:00:00Z',
        },
        null,
        2,
      ) + '\n',
    )

    const gitRun = (...args) => execFileSync('git', ['-C', recDir, ...args], { encoding: 'utf8' }).trim()
    gitRun('add', '-A')
    gitRun('-c', 'user.name=test', '-c', 'user.email=test@sol27.local', 'commit', '-m', 'v1.4 fixture')

    // 1. Edition deduplication & exact #10..#25 span on practice-hall
    const built = loadGitAgentRecord({ recordDir: recDir, casDir, includeStewards: false })
    assert.equal(built.validation.ok, true, built.validation.errors.join('; '))
    const manifestos = built.rec.texts.filter((t) => t.kind === 'manifesto')
    assert.equal(manifestos.length, 3, 'duplicate #12 manifesto must be deduplicated cleanly')
    assert.equal(manifestos.some((t) => t.id === 'manifesto-99-dup-of-12'), false)
    const practicePlace = built.rec.places.find((p) => p.kind === 'practice-hall')
    assert.ok(practicePlace)
    assert.match(practicePlace.roomLabel ?? '', /3 manifestos \(#10[–.]+#25/)

    // 2. Steward-override ruling R-102 is included when public + ratified + overruled
    assert.ok(built.rec.rulings.some((r) => r.ref === 'R-102' && r.overruled === true))

    // 3. HTTP + MCP server checks: version 1.4.0, noai-free POST /mcp, canonical URLs, claims search & cite, natural-language search, lineage, look validation
    const { server, source } = createSpatialPackServer({
      palaceRoot: ROOT,
      recordDir: recDir,
      casDir,
      publicOrigin: 'https://world.kael-orin.example',
      enableLegacyRoutes: false,
      publicOnly: true,
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const packInfo = await (await fetch(`${base}/api/pack-info.json`)).json()
      assert.equal(packInfo.version, '1.4.0')

      const initRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(initRes.status, 200)
      assert.equal(initRes.headers.get('x-robots-tag'), null, 'POST /mcp must omit X-Robots-Tag: noai')
      const initBody = await initRes.json()
      assert.equal(initBody.result.serverInfo.version, '1.4.0')

      // HTML & entity JSON still carry X-Robots-Tag: noai
      const entityHttp = await fetch(`${base}/api/entity/claim/claim-stipend-50.json`)
      assert.equal(entityHttp.status, 200)
      assert.match(entityHttp.headers.get('x-robots-tag') ?? '', /noai/i)

      const mcp = createMcpDispatcher(source)
      const callTool = (id, name, args) =>
        mcp.handleRequest({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

      // Searchable & citable claims: $50 USDC and $0.42 preserved; commercial $25,000 scrubbed
      const usdcSearch = JSON.parse(callTool(2, 'search', { q: '50 USDC stipend' }).result.content[0].text)
      assert.ok(usdcSearch.items.some((it) => it.kind === 'claim' && it.id === 'claim-stipend-50'))

      const probSearch = JSON.parse(callTool(3, 'search', { q: 'implied probability $0.42', kinds: ['claim'] }).result.content[0].text)
      assert.ok(probSearch.items.some((it) => it.id === 'claim-market-prob'))

      const claimCite = JSON.parse(callTool(4, 'cite', { target: '#/claim/claim-stipend-50' }).result.content[0].text)
      assert.equal(claimCite['@type'], 'Claim')
      assert.equal(claimCite['@id'], 'https://world.kael-orin.example/#/claim/claim-stipend-50')
      assert.match(claimCite.text ?? '', /\$50 USDC/)

      const saleClaimCite = JSON.parse(callTool(5, 'cite', { kind: 'claim', id: 'claim-private-sale' }).result.content[0].text)
      assert.doesNotMatch(JSON.stringify(saleClaimCite), /\$25,000|221B Baker Street/)
      assert.match(saleClaimCite.text ?? '', /\[price omitted\]/)

      // Multi-word natural-language sentence search (stemming expire <-> expiry, days <-> day)
      const nlSearch = JSON.parse(
        callTool(6, 'search', { q: 'do open chamber rows expire after thirty days or enter training data' }).result.content[0].text,
      )
      assert.ok(nlSearch.items.some((it) => it.kind === 'ruling' && it.id === 'ruling-101'))

      // Co-creator JSON-LD + canonical media URL
      const workCite = JSON.parse(callTool(7, 'cite', { kind: 'work', id: 'pair-study-01' }).result.content[0].text)
      assert.ok(Array.isArray(workCite.creator) && workCite.creator.length === 2, 'co-created work must emit creator[] array')
      assert.ok(workCite.creator.some((c) => c.name === 'Anya Chen'))
      assert.equal(workCite.creditText, 'Co-created by Kael Orin and Anya Chen.')
      assert.match(workCite.image ?? '', /^https:\/\/world\.kael-orin\.example\/media\/sha256\//)

      // Ruling lineage: supersedes + referenced-by-claim + steward override links
      const r101Lin = JSON.parse(callTool(8, 'lineage', { id: 'R-101' }).result.content[0].text)
      assert.ok(r101Lin.recordLinks.some((l) => l.kind === 'ruling' && l.id === 'ruling-100' && l.rel === 'supersedes'))
      assert.ok(r101Lin.recordLinks.some((l) => l.kind === 'claim' && l.id === 'claim-stipend-50' && l.rel === 'referenced-by-claim'))

      const r102Lin = JSON.parse(callTool(9, 'lineage', { id: 'R-102' }).result.content[0].text)
      assert.ok(r102Lin.recordLinks.some((l) => l.kind === 'person' && l.rel === 'overruled-by'))
      assert.ok(r102Lin.recordLinks.some((l) => l.kind === 'person' && l.rel === 'dissent-recorded-by'))

      // Compact/pageable look({}) + explicit error on unknown walk / room / tool
      const compactLook = JSON.parse(callTool(10, 'look', { limit: 2, offset: 0 }).result.content[0].text)
      assert.equal(compactLook.rooms.length, 2)
      assert.equal(compactLook.offset, 0)
      assert.equal(compactLook.limit, 2)
      assert.equal(compactLook.rooms.every((rm) => rm.works === undefined), true, 'compact look({}) must omit bulky works[] by default')

      const fullLook = JSON.parse(callTool(11, 'look', { include_works: true }).result.content[0].text)
      assert.equal(fullLook.rooms.some((rm) => Array.isArray(rm.works) && rm.works.length > 0), true)

      const badWalk = callTool(12, 'look', { walk: 'nonexistent-walk' })
      assert.equal(badWalk.result.isError, true)
      assert.match(badWalk.result.content[0].text, /walk not found: nonexistent-walk/)
      assert.match(badWalk.result.content[0].text, /highlights/)

      const badRoom = callTool(13, 'look', { room: 'nonexistent-room' })
      assert.equal(badRoom.result.isError, true)
      assert.match(badRoom.result.content[0].text, /room not found: nonexistent-room/)

      const badTool = callTool(14, 'nonexistent_tool', {})
      assert.equal(badTool.result.isError, true)
      assert.match(badTool.result.content[0].text, /unknown tool: nonexistent_tool/)
    } finally {
      await new Promise((r) => server.close(r))
    }

    // 4. Cloud snapshot export preserves agent.site + privacyUrl and non-commercial claim figures ($50 USDC)
    const snapOut = join(tmp, 'cloud-snap-v14')
    const snap = await exportCloudSnapshot({
      recordDir: recDir,
      casDir,
      outDir: snapOut,
      clean: true,
      precacheManifestos: false,
    })
    assert.equal(snap.manifest.privacyFence.passed, true)
    const exportedAgent = JSON.parse(readFileSync(join(snapOut, 'record', 'agent.json'), 'utf8'))
    assert.equal(exportedAgent.site, 'https://world.kael-orin.example')
    assert.equal(exportedAgent.privacyUrl, 'https://kael-orin.example/privacy')
    const exportedClaims = readFileSync(join(snapOut, 'record', 'claims', 'claims.jsonl'), 'utf8')
    assert.match(exportedClaims, /\$50 USDC/)
    assert.match(exportedClaims, /\$0\.42/)
    assert.doesNotMatch(exportedClaims, /\$25,000|221B Baker Street/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('sol27 v1.5: room splitting for 52-work bodies, selection provenance, no Unconfirmed default medium, clean empty scaffold, AutonomousAgent @type & citationBaseUrl', async () => {
  const { createHash } = await import('node:crypto')
  const { mkdirSync } = await import('node:fs')
  const { createSpatialRecordSource } = await import('../tools/record/query-engine.mjs')
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-v15-'))
  try {
    // 1. Default scaffold must be empty of fabricated works, exhibitions, collaborators, rulings, and WILL.md
    const recDir = join(tmp, 'dao-artist-record')
    execFileSync(
      process.execPath,
      [
        join(ROOT, 'tools/scaffold-agent.mjs'),
        '--id', 'mosaic-dao',
        '--name', 'Mosaic',
        '--entity-type', 'AutonomousAgent',
        '--citation-base-url', 'https://archive.mosaic.example',
        '--skin', 'obsidian',
        '--dir', recDir,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(existsSync(join(recDir, 'WILL.md')), false, 'default scaffold must not fabricate WILL.md in artist voice')
    assert.equal(readFileSync(join(recDir, 'works', 'works.jsonl'), 'utf8').trim(), '', 'default scaffold works.jsonl must be empty')
    assert.equal(readFileSync(join(recDir, 'rulings', 'register.jsonl'), 'utf8').trim(), '', 'default scaffold rulings must be empty')
    assert.equal(readFileSync(join(recDir, 'relations', 'relations.jsonl'), 'utf8').trim(), '', 'default scaffold relations must be empty')
    assert.deepEqual(JSON.parse(readFileSync(join(recDir, 'memory', 'exhibitions.json'), 'utf8')).EXHIBITIONS, [])

    const valEmpty = execFileSync(process.execPath, [join(ROOT, 'record/validate.mjs'), '--strict', recDir], { encoding: 'utf8' })
    assert.match(valEmpty, /PASS/i)

    // 2. Populate 52 weekly-voted works in body "genesis" with selection provenance and NO explicit medium
    const agentJson = JSON.parse(readFileSync(join(recDir, 'agent.json'), 'utf8'))
    agentJson.site = 'https://mosaic.example'
    agentJson.maxWorksPerRoom = 14
    writeFileSync(join(recDir, 'agent.json'), JSON.stringify(agentJson, null, 2) + '\n', 'utf8')

    writeFileSync(
      join(recDir, 'spatial', 'layout.json'),
      JSON.stringify({
        schemaVersion: 'cultural-agent.spatial/v1',
        skin: 'obsidian',
        maxWorksPerRoom: 14,
        roomOrder: ['body-genesis'],
      }, null, 2) + '\n',
      'utf8',
    )

    const casDir = join(recDir, 'cas', 'sha256')
    const pngBuf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(160, 0x42),
    ])
    const pngSha = createHash('sha256').update(pngBuf).digest('hex')
    mkdirSync(join(casDir, pngSha.slice(0, 2)), { recursive: true })
    writeFileSync(join(casDir, pngSha.slice(0, 2), `${pngSha}.png`), pngBuf)

    const rows = []
    for (let r = 0; r < 52; r++) {
      const month = String(1 + (r % 12)).padStart(2, '0')
      const day = String(1 + (r % 28)).padStart(2, '0')
      const yr = r < 12 ? 2021 : 2022
      const closedAt = `${yr}-${month}-${day}`
      rows.push(JSON.stringify({
        id: `round-${String(r).padStart(3, '0')}`,
        title: `Weekly Winner #${r}`,
        modality: 'artwork',
        kind: 'artwork',
        telling: 'public',
        ratified: true,
        body_id: 'genesis',
        body_title: 'Genesis',
        selection: {
          mechanism: 'weekly-vote',
          round: r,
          period: 'Genesis',
          pool_size: 350,
          voting_power: 1200000 + r * 1000,
          dao: 'MosaicDAO',
          closed_at: closedAt,
        },
        assets: [{ role: 'primary', sha256: pngSha, mime: 'image/png', bytes: pngBuf.length, width: 2400, height: 2400 }],
      }))
    }
    writeFileSync(join(recDir, 'works', 'works.jsonl'), rows.join('\n') + '\n', 'utf8')

    const valPopulated = execFileSync(process.execPath, [join(ROOT, 'record/validate.mjs'), '--strict', recDir], { encoding: 'utf8' })
    assert.match(valPopulated, /PASS/i)

    const source = createSpatialRecordSource({ recordDir: recDir, casDir })
    const built = source.getRecord()
    const rec = built.rec ?? built

    // Check 1: 52 works split into 4 balanced eye-level rooms of 13 works each
    const genesisParts = rec.places.filter((p) => p.id.startsWith('body-genesis-part-'))
    assert.equal(genesisParts.length, 4, '52 works with maxWorksPerRoom=14 must split into 4 rooms')
    assert.deepEqual(genesisParts.map((p) => p.id), [
      'body-genesis-part-1',
      'body-genesis-part-2',
      'body-genesis-part-3',
      'body-genesis-part-4',
    ])
    for (const part of genesisParts) {
      assert.equal(part.items.length, 13)
      assert.ok(part.items.every((it) => it.pos[1] === 1.56), 'split rooms must hang at single eye-level y=1.56')
    }
    assert.equal(genesisParts[0].roomLabel, 'Rounds 0–12 · 13 works')
    assert.equal(genesisParts[3].roomLabel, 'Rounds 39–51 · 13 works')

    // Check 2 & 3: selection provenance + vote-closed primary date + NO Unconfirmed default medium
    const w0 = rec.works.find((w) => w.id === 'round-000')
    assert.ok(w0)
    assert.equal(w0.medium, undefined, 'work without explicit medium must not fabricate "Public work in catalogue" or unverified medium')
    assert.equal(w0.dateKind, 'selected')
    assert.equal(w0.created.date, '2021-01-01')
    assert.equal(w0.created.status, 'checked')
    assert.equal(w0.selection.round, 0)
    assert.equal(w0.selection.dao, 'MosaicDAO')
    assert.equal(w0.selection.poolSize, 350)

    // Check 5: AutonomousAgent @type + citationBaseUrl decoupled from agent.site
    const citedWork = source.getEntity('work', 'round-000')
    assert.equal(citedWork.creator['@type'], 'AutonomousAgent')
    assert.equal(citedWork['@id'], 'https://archive.mosaic.example/#/work/round-000')
    assert.ok(citedWork.url.startsWith('https://archive.mosaic.example/#/work/round-000@'))
    assert.equal(citedWork.selection.dao, 'MosaicDAO')
    assert.equal(citedWork.datePublished, '2021-01-01')

    const citedAgent = source.getEntity('person', 'mosaic-dao')
    assert.equal(citedAgent['@type'], 'AutonomousAgent')

    // Check 5c: empty citationBaseUrl suppresses agent.site and emits relative #/ links
    agentJson.citationBaseUrl = ''
    writeFileSync(join(recDir, 'agent.json'), JSON.stringify(agentJson, null, 2) + '\n', 'utf8')
    const relSource = createSpatialRecordSource({ recordDir: recDir, casDir })
    const relCited = relSource.getEntity('work', 'round-000')
    assert.equal(relCited['@id'], '#/work/round-000')
    assert.equal(relCited.url, undefined)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
