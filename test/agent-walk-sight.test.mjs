// Comprehensive unit & integration tests for Programmatic Spatial Sight (`cultural-agent.room-view/v1`),
// `/llms.txt`, `/api/room-view/:slug.json`, static bundle export, MCP `walk_room` + zero-clone `--url` mode,
// and zero-browser `export-agent-walk-packet.mjs`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadGitAgentRecord, createSpatialRecordSource } from '../tools/record-adapter.mjs'
import {
  approachTarget,
  buildLlmsTxt,
  buildRoomView,
  displayRoomKind,
  parsePhysicalSizeCm,
  projectRoomView,
  resolvePublicOrigin,
  ROOM_VIEW_SCHEMA_VERSION,
} from '../tools/room-view.mjs'
import { createSpatialPackServer } from '../src/pack-handler.mjs'
import { createMcpDispatcher, createRemoteSpatialSource, validateRemoteMuseumUrl } from '../mcp-server.mjs'
import { exportStaticBundle } from '../tools/export-static-bundle.mjs'
import { exportAgentWalkPacket } from '../tools/export-agent-walk-packet.mjs'

const ROOT = join(import.meta.dirname, '..')
const EXAMPLE_RECORD = join(ROOT, 'example-record')
const EXAMPLE_CAS = join(EXAMPLE_RECORD, 'cas', 'sha256')

function callStdioMcp(child, requests) {
  return new Promise((resolve, reject) => {
    const responses = []
    let buf = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`MCP stdio timed out. Received ${responses.length}/${requests.length}. stderr: ${stderr}`))
    }, 10000)

    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const t = line.trim()
        if (!t) continue
        responses.push(JSON.parse(t))
        if (responses.length >= requests.length) {
          clearTimeout(timer)
          child.stdin.end()
          resolve(responses)
        }
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => {
      if (responses.length < requests.length) {
        clearTimeout(timer)
        reject(new Error(`MCP exited early (${code}). stderr: ${stderr}`))
      }
    })

    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n')
    }
  })
}

test('Programmatic Sight Engine (tools/room-view.mjs): buildRoomView, projectRoomView FOV math, approachTarget & ASCII determinism', () => {
  const built = loadGitAgentRecord({
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    includeStewards: false,
  })
  assert.equal(built.rec.places.length, 6)

  // Every Clara Voss room builds a valid cultural-agent.room-view/v1 payload
  for (const place of built.rec.places) {
    const rv = buildRoomView(built.rec, place.id, {
      commit: built.sourceInfo.gitHead,
      fullTextById: built.fullTextById,
    })
    assert.ok(rv, `roomView must build for ${place.id}`)
    assert.equal(rv.schemaVersion, ROOM_VIEW_SCHEMA_VERSION)
    assert.equal(rv.room.id, place.id)
    assert.ok(rv.room.dimensions_m.width > 0 && rv.room.dimensions_m.depth > 0 && rv.room.dimensions_m.height > 0)
    assert.ok(rv.default_perception && typeof rv.default_perception.plan_ascii === 'string')
    assert.match(rv.default_perception.plan_ascii, /@/)
    assert.match(rv.default_perception.plan_ascii, /\bN\b/)
    assert.match(rv.default_perception.plan_ascii, /\bS\b/)
    assert.match(rv.default_perception.plan_ascii, /\bW\b/)
    assert.match(rv.default_perception.plan_ascii, /\bE\b/)

    // Verify wall left-to-right meter sorting invariants
    for (let i = 1; i < rv.walls.north.length; i++) {
      assert.ok(rv.walls.north[i - 1].pos_m.x <= rv.walls.north[i].pos_m.x, 'north wall must sort left-to-right (x asc)')
    }
    for (let i = 1; i < rv.walls.east.length; i++) {
      assert.ok(rv.walls.east[i - 1].pos_m.z <= rv.walls.east[i].pos_m.z, 'east wall must sort left-to-right (z asc)')
    }
    for (let i = 1; i < rv.walls.west.length; i++) {
      assert.ok(rv.walls.west[i - 1].pos_m.z >= rv.walls.west[i].pos_m.z, 'west wall must sort left-to-right (z desc)')
    }
    for (let i = 1; i < rv.walls.south.length; i++) {
      assert.ok(rv.walls.south[i - 1].pos_m.x >= rv.walls.south[i].pos_m.x, 'south wall must sort left-to-right (x desc)')
    }
  }

  // Determinism & FOV frustum accuracy in Light Chambers
  const rvA = buildRoomView(built.rec, 'light-chambers', { commit: 'abc1234' })
  const rvB = buildRoomView(built.rec, 'body-light-chambers', { commit: 'abc1234' })
  assert.deepEqual(rvA, rvB, 'buildRoomView must be 100% deterministic across id & slug lookups')
  assert.equal(rvA.exits.length, 1)
  assert.equal(rvA.exits[0].targetSlug, 'threshold-studies')
  assert.match(rvA.default_perception.plan_ascii, /D/)

  // Facing West from room center sees West wall items and places East wall items behind
  const westView = projectRoomView(rvA, { x: 0, z: -3.5, yawDeg: 270, fovDeg: 78 })
  assert.equal(westView.pose.facing_cardinal, 'W')
  assert.ok(westView.in_view.length >= 2)
  assert.ok(westView.in_view.every((it) => it.wall === 'west'))
  assert.ok(westView.behind.count >= 2)
  for (let i = 1; i < westView.in_view.length; i++) {
    assert.ok(Math.abs(westView.in_view[i - 1].bearing_deg) <= Math.abs(westView.in_view[i].bearing_deg))
  }

  // Facing East sees East wall items
  const eastView = projectRoomView(rvA, { x: 0, z: -3.5, face: 'east', fovDeg: 78 })
  assert.equal(eastView.pose.facing_cardinal, 'E')
  assert.ok(eastView.in_view.length >= 2)
  assert.ok(eastView.in_view.every((it) => it.wall === 'east'))

  // approachTarget: West wall work (`lc-01-north-oculus`)
  const appWest = approachTarget(rvA, 'lc-01-north-oculus')
  assert.ok(appWest)
  assert.equal(appWest.item.id, 'lc-01-north-oculus')
  assert.equal(appWest.pose.facing_cardinal, 'W')
  assert.equal(appWest.perception.in_view[0].id, 'lc-01-north-oculus')
  assert.equal(appWest.perception.in_view[0].position_cue, 'dead ahead')
  assert.ok(Math.abs(appWest.perception.in_view[0].distance_m - 2.2) <= 0.15)
  assert.ok(Math.abs(appWest.pose.x) < rvA.room.dimensions_m.width / 2)

  // approachTarget: North wall work in Threshold Studies (`ts-03-basalt-sill`)
  const rvThresh = buildRoomView(built.rec, 'threshold-studies', { commit: 'abc1234' })
  const appNorth = approachTarget(rvThresh, '#/work/ts-03-basalt-sill')
  assert.ok(appNorth)
  assert.equal(appNorth.pose.facing_cardinal, 'N')
  assert.equal(appNorth.perception.in_view[0].id, 'ts-03-basalt-sill')
  assert.equal(appNorth.perception.in_view[0].position_cue, 'dead ahead')
  assert.ok(appNorth.pose.z > -rvThresh.room.dimensions_m.depth && appNorth.pose.z < 0)

  // buildLlmsTxt contains zero private/embargo leaks
  const llms = buildLlmsTxt(built.rec, { commit: 'abc1234' })
  assert.match(llms, /CLARA VOSS/)
  assert.match(llms, /api\/walk-manifest\.json/)
  assert.match(llms, /api\/room-view\/light-chambers\.json/)
  assert.match(llms, /mcp-server\.mjs --url/)
  assert.doesNotMatch(llms, /PRIVATE_STUDIO_DOOR_CODE|Mori Art Space|unannounced-tokyo-2027|self-memory\.md/)
})

test('HTTP endpoints (/llms.txt, /api/room-view/:slug, live stepping params, index.html discovery) & fail-closed stewards gate', async () => {
  const { server } = createSpatialPackServer({
    palaceRoot: ROOT,
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    enableLegacyRoutes: false,
    publicOnly: true,
    authorizeStewards: () => false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // index.html advertises Walk Manifest & llms.txt discovery links
    const html = await (await fetch(`${base}/`)).text()
    assert.match(html, /<link\s+rel="alternate"\s+type="application\/json"\s+title="Walk Manifest"\s+href="\.\/api\/walk-manifest\.json">/i)
    assert.match(html, /<link\s+rel="alternate"\s+type="text\/plain"\s+title="Agent Guide \(llms\.txt\)"\s+href="\.\/llms\.txt">/i)

    // GET /llms.txt
    const llmsRes = await fetch(`${base}/llms.txt`)
    assert.equal(llmsRes.status, 200)
    assert.match(llmsRes.headers.get('content-type') ?? '', /^text\/plain/i)
    const llmsText = await llmsRes.text()
    assert.match(llmsText, /CLARA VOSS/)
    assert.match(llmsText, /\/api\/room-view\/light-chambers\.json/)
    assert.match(llmsText, /\/record\/clara-voss\.json/)
    assert.match(llmsText, /mcp-server\.mjs --url/)

    // GET /api/room-view/:slug.json AND /api/room-view/:slug
    const rvJsonRes = await fetch(`${base}/api/room-view/light-chambers.json`)
    assert.equal(rvJsonRes.status, 200)
    const rvJson = await rvJsonRes.json()
    assert.equal(rvJson.schemaVersion, ROOM_VIEW_SCHEMA_VERSION)
    assert.equal(rvJson.room.slug, 'light-chambers')
    assert.ok(rvJson.default_perception.plan_ascii.includes('Light Chambers'))
    assert.equal(rvJson.room.atmosphere.audio_commentary?.url, './audio-guide/clara-voss/body-light-chambers.mp3')

    const rvBareRes = await fetch(`${base}/api/room-view/light-chambers`)
    assert.equal(rvBareRes.status, 200)
    assert.equal((await rvBareRes.json()).room.id, 'body-light-chambers')

    // Live stepping over plain HTTP: ?yaw=270 and ?approach=lc-01-north-oculus
    const yawRes = await fetch(`${base}/api/room-view/light-chambers.json?x=0&z=-3.5&yaw=270&fov=80`)
    assert.equal(yawRes.status, 200)
    const yawBody = await yawRes.json()
    assert.equal(yawBody.perception.pose.facing_cardinal, 'W')
    assert.ok(yawBody.perception.in_view.every((i) => i.wall === 'west'))

    const appRes = await fetch(`${base}/api/room-view/light-chambers.json?approach=lc-01-north-oculus`)
    assert.equal(appRes.status, 200)
    const appBody = await appRes.json()
    assert.equal(appBody.approached.id, 'lc-01-north-oculus')
    assert.equal(appBody.perception.in_view[0].id, 'lc-01-north-oculus')
    assert.equal(appBody.perception.in_view[0].position_cue, 'dead ahead')

    // Unknown room & unknown approach return clean 404; ?stewards=1 fail-closed 403
    assert.equal((await fetch(`${base}/api/room-view/does-not-exist.json`)).status, 404)
    assert.equal((await fetch(`${base}/api/room-view/light-chambers.json?approach=no-such-work`)).status, 404)
    assert.equal((await fetch(`${base}/api/room-view/light-chambers.json?stewards=1`)).status, 403)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('export-static-bundle.mjs emits llms.txt + api/room-view/*.json for every public room with zero embargo/private leaks', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-static-rv-'))
  try {
    const outDir = join(tmp, 'dist-clara')
    const res = await exportStaticBundle({
      palaceRoot: ROOT,
      recordDir: EXAMPLE_RECORD,
      casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
      outDir,
      skipThumbs: true,
      clean: true,
    })

    // Site root llms.txt + hydrated index.html links
    const llmsPath = join(outDir, 'llms.txt')
    assert.equal(existsSync(llmsPath), true, 'static bundle must emit llms.txt at site root')
    const llmsText = readFileSync(llmsPath, 'utf8')
    assert.match(llmsText, /CLARA VOSS/)
    assert.doesNotMatch(llmsText, /PRIVATE_STUDIO_DOOR_CODE|Mori Art Space|unannounced-tokyo-2027|private-study-unreleased|self-memory\.md/)

    const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8')
    assert.match(indexHtml, /rel="alternate"[^>]*href="\.\/llms\.txt"/i)
    assert.match(indexHtml, /rel="alternate"[^>]*href="\.\/api\/walk-manifest\.json"/i)

    // api/room-view/<slug>.json emitted for EVERY public room
    const rvDir = join(outDir, 'api', 'room-view')
    assert.equal(existsSync(rvDir), true)
    const rvFiles = readdirSync(rvDir).filter((f) => f.endsWith('.json')).sort()
    assert.equal(rvFiles.length, 6, `expected 6 room-view JSON files, got ${rvFiles.join(', ')}`)
    assert.equal(res.manifest.counts.roomViewFiles, 6)

    for (const f of rvFiles) {
      const raw = readFileSync(join(rvDir, f), 'utf8')
      assert.doesNotMatch(raw, /PRIVATE_STUDIO_DOOR_CODE|Mori Art Space|unannounced-tokyo-2027|private-study-unreleased|ruling-internal-draft|self-memory\.md|\/Users\//)
      const parsed = JSON.parse(raw)
      assert.equal(parsed.schemaVersion, ROOM_VIEW_SCHEMA_VERSION)
      assert.ok(parsed.default_perception.plan_ascii.includes(parsed.room.title))
      assert.match(parsed.room.atmosphere.audio_commentary?.url ?? '', /^\.\/audio-guide\/clara-voss\/.+\.mp3$/)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('MCP walk_room, enhanced look, solworld://llms.txt in BOTH local mode AND zero-clone remote --url mode (incl. stdio CLI)', async () => {
  // 1. Validate SSRF/scheme guard on remote URLs
  assert.throws(() => validateRemoteMuseumUrl('file:///etc/passwd'), /Disallowed URL scheme/i)
  assert.throws(() => validateRemoteMuseumUrl('ftp://museum.example'), /Disallowed URL scheme/i)
  assert.throws(() => validateRemoteMuseumUrl('http://museum.example'), /Insecure http/i)
  assert.throws(() => validateRemoteMuseumUrl('http://169.254.169.254/latest/meta-data/'), /Disallowed remote host/i)
  assert.throws(() => validateRemoteMuseumUrl('https://user:pass@museum.example'), /credentials/i)
  assert.equal(validateRemoteMuseumUrl('https://museum.example/'), 'https://museum.example')

  // 2. Local mode (synchronous dispatcher contract preserved!)
  const localSource = createSpatialRecordSource({
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    publicOnly: true,
  })
  const localMcp = createMcpDispatcher(localSource)
  const localTools = localMcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  assert.ok(localTools.result.tools.some((t) => t.name === 'walk_room'))

  const localResList = localMcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} })
  assert.ok(localResList.result.resources.some((r) => r.uri === 'solworld://llms.txt'))
  const localLlms = localMcp.handleRequest({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'solworld://llms.txt' } })
  assert.match(localLlms.result.contents[0].text, /CLARA VOSS/)

  // Enhanced look on a room includes plan_ascii, in_view, roomViewUrl
  const localRoomLook = localMcp.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'look', arguments: { room: 'light-chambers' } },
  })
  const localRoomLookJson = JSON.parse(localRoomLook.result.content[0].text)
  assert.equal(localRoomLookJson.roomViewUrl, './api/room-view/light-chambers.json')
  assert.ok(typeof localRoomLookJson.plan_ascii === 'string' && localRoomLookJson.plan_ascii.includes('Light Chambers'))
  assert.ok(Array.isArray(localRoomLookJson.in_view))

  // Interactive walk_room: enter -> face west -> approach work -> step through exit -> return
  const step1 = JSON.parse(localMcp.handleRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'walk_room', arguments: { room: 'light-chambers', face: 'west' } },
  }).result.content[0].text)
  assert.equal(step1.room.slug, 'light-chambers')
  assert.equal(step1.pose.facing_cardinal, 'W')

  const step2 = JSON.parse(localMcp.handleRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'walk_room', arguments: { approach: 'lc-01-north-oculus' } },
  }).result.content[0].text)
  assert.equal(step2.approached.id, 'lc-01-north-oculus')
  assert.equal(step2.in_view[0].id, 'lc-01-north-oculus')
  assert.equal(step2.in_view[0].position_cue, 'dead ahead')

  const step3 = JSON.parse(localMcp.handleRequest({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'walk_room', arguments: { enter_exit: 'next' } },
  }).result.content[0].text)
  assert.equal(step3.room.slug, 'threshold-studies')
  assert.equal(step3.entered_from.slug, 'light-chambers')

  const step4 = JSON.parse(localMcp.handleRequest({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'walk_room', arguments: { enter_exit: 'prev' } },
  }).result.content[0].text)
  assert.equal(step4.room.slug, 'light-chambers')

  // 3. Zero-Clone Remote `--url http://127.0.0.1:<port>` mode (in-process + real CLI child process from empty tmpdir)
  const { server } = createSpatialPackServer({
    palaceRoot: ROOT,
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    enableLegacyRoutes: false,
    publicOnly: true,
    authorizeStewards: () => false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const emptyCwd = mkdtempSync(join(tmpdir(), 'sol27-zero-clone-'))
  try {
    // Direct createRemoteSpatialSource check
    const remoteSource = createRemoteSpatialSource(base)
    const remoteDisp = createMcpDispatcher(remoteSource)
    const rWalk = await remoteDisp.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'walk_room', arguments: { room: 'threshold-studies', approach: 'ts-01-rhine-footbridge-pair' } },
    })
    const rWalkJson = JSON.parse(rWalk.result.content[0].text)
    assert.equal(rWalkJson.room.slug, 'threshold-studies')
    assert.equal(rWalkJson.approached.id, 'ts-01-rhine-footbridge-pair')
    assert.equal(rWalkJson.in_view[0].position_cue, 'dead ahead')

    // Real stdio child process invoked with `--url` from a completely empty directory (zero repo clone!)
    const child = spawn(process.execPath, [join(ROOT, 'mcp-server.mjs'), '--url', base], {
      cwd: emptyCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const responses = await callStdioMcp(child, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'solworld://llms.txt' } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'look', arguments: { room: 'light-chambers' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'walk_room', arguments: { room: 'light-chambers', approach: 'lc-01-north-oculus' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'walk_room', arguments: { enter_exit: 'next' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { q: 'oculus' } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'cite', arguments: { target: '#/work/lc-01-north-oculus' } } },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'lineage', arguments: { id: 'ts-01-rhine-footbridge-pair' } } },
    ])

    assert.equal(responses[0].result.protocolVersion, '2024-11-05')
    assert.ok(responses[1].result.tools.some((t) => t.name === 'walk_room'))
    assert.match(responses[2].result.contents[0].text, /CLARA VOSS/)

    const cliLook = JSON.parse(responses[3].result.content[0].text)
    assert.ok(cliLook.plan_ascii.includes('Light Chambers'))
    assert.equal(cliLook.roomViewUrl, `${base}/api/room-view/light-chambers.json`)

    const cliApproach = JSON.parse(responses[4].result.content[0].text)
    assert.equal(cliApproach.approached.id, 'lc-01-north-oculus')
    assert.equal(cliApproach.in_view[0].position_cue, 'dead ahead')

    const cliNextRoom = JSON.parse(responses[5].result.content[0].text)
    assert.equal(cliNextRoom.room.slug, 'threshold-studies')

    const cliSearch = JSON.parse(responses[6].result.content[0].text)
    assert.ok(cliSearch.total >= 1 && cliSearch.items.some((i) => i.id === 'lc-01-north-oculus'))

    const cliCite = JSON.parse(responses[7].result.content[0].text)
    assert.equal(cliCite['@context'], 'https://schema.org')
    assert.equal(cliCite.entity.id, 'lc-01-north-oculus')

    const cliLineage = JSON.parse(responses[8].result.content[0].text)
    assert.ok(cliLineage.recordLinks.some((l) => l.kind === 'ruling'))
  } finally {
    rmSync(emptyCwd, { recursive: true, force: true })
    await new Promise((r) => server.close(r))
  }
})

test('export-agent-walk-packet.mjs generates dynamic all-rooms programmatic packet with ZERO browser by default', async () => {
  const { server } = createSpatialPackServer({
    palaceRoot: ROOT,
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    enableLegacyRoutes: false,
    publicOnly: true,
    authorizeStewards: () => false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-walk-packet-'))
  try {
    const outDir = join(tmp, 'packet')
    const res = await exportAgentWalkPacket({ url: base, outDir })

    assert.equal(res.audit.mode, 'programmatic-zero-browser')
    assert.equal(res.screenshots.length, 0)
    assert.equal(res.roomViews.length, 6, 'must dynamically walk all 6 rooms from /api/walk-manifest.json')
    assert.equal(existsSync(join(outDir, 'audit.json')), true)
    assert.equal(existsSync(join(outDir, 'WALK-PACKET.md')), true)

    const rvFiles = readdirSync(join(outDir, 'room-views')).filter((f) => f.endsWith('.json'))
    assert.equal(rvFiles.length, 6)

    const md = readFileSync(join(outDir, 'WALK-PACKET.md'), 'utf8')
    assert.match(md, /CLARA VOSS/)
    assert.match(md, /Light Chambers/)
    assert.match(md, /Threshold Studies/)
    assert.match(md, /Score Drawings/)
    assert.match(md, /Presence Chamber/)
    assert.match(md, /Field Notes & Essays/)
    assert.match(md, /What Light Remembers/)
    assert.match(md, /Entrance Sightline/)
    assert.match(md, /Lighting & First-Eye-Catch:/)
    assert.match(md, /First eye-catch:/)
    assert.match(md, /ambient est\.\s*\d+(?:\.\d+)?\/10/)
    assert.match(md, /est\.\s*8\.5\/10/)
    assert.match(md, /\*\(paired with Jonas Lindqvist\)\*/)
    assert.doesNotMatch(md, /paired side-by-side with Jonas Lindqvist/)
    assert.doesNotMatch(md, /(?<!est\.\s)(?<!\d\.)\b\d+(?:\.\d+)?\/10\b/)
    assert.match(md, /Legend:/)
    assert.ok(
      res.audit.rooms.every(
        (r) =>
          r.lighting_profile &&
          typeof r.lighting_profile.mood === 'string' &&
          r.lighting_profile.estimated === true &&
          r.lighting_profile.measurement_basis === 'estimated',
      ),
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    await new Promise((r) => server.close(r))
  }
})

test('Light, Surface Materiality (presentation), lighting_profile & first_eye_catch across all surfaces and room moods', () => {
  const built = loadGitAgentRecord({
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    includeStewards: false,
  })

  // 1. Clara Voss daylight gallery (`Light Chambers`): matte prints + wall plaque + bright-daylight-gallery
  const lc = buildRoomView(built.rec, 'light-chambers', { commit: 'abc1234' })
  assert.equal(lc.room.atmosphere.lighting_profile.mood, 'bright-daylight-gallery')
  assert.equal(lc.room.atmosphere.lighting_profile.ambient_brightness_0_to_10, 7.5)
  assert.equal(lc.room.atmosphere.lighting_profile.estimated, true)
  assert.equal(lc.room.atmosphere.lighting_profile.measurement_basis, 'estimated')
  assert.deepEqual(lc.room.atmosphere.lighting_profile.glowing_walls, [])
  assert.match(lc.room.atmosphere.lighting_profile.contrast_note, /daylight|matte prints/i)

  const lcPrint = lc.walls.west.find((it) => it.id === 'lc-01-north-oculus')
  assert.deepEqual(lcPrint.presentation, {
    surface: 'print',
    lit: false,
    relative_brightness_0_to_10: 5.5,
    brightness_estimated: true,
  })
  const lcPlaque = lc.walls.west.find((it) => it.kind === 'plaque')
  assert.deepEqual(lcPlaque.presentation, {
    surface: 'plaque',
    lit: false,
    relative_brightness_0_to_10: 4.5,
    brightness_estimated: true,
  })
  assert.ok(
    lc.default_perception.in_view.every(
      (v) => v.presentation && typeof v.presentation.surface === 'string' && v.presentation.brightness_estimated === true,
    ),
  )

  // 2. Paired display metadata in `Threshold Studies` (ONLY on paired diptychs, never solo prints; never assumes side-by-side when unspecified)
  const ts = buildRoomView(built.rec, 'threshold-studies', { commit: 'abc1234' })
  const pairWork = ts.walls.west.find((it) => it.id === 'ts-01-rhine-footbridge-pair')
  assert.equal(pairWork.presentation.surface, 'print')
  assert.equal(pairWork.presentation.brightness_estimated, true)
  assert.equal(pairWork.presentation.paired_display?.arrangement, 'unspecified')
  assert.equal(pairWork.presentation.paired_display?.side_by_side, null)
  assert.equal(pairWork.presentation.paired_display?.counterpart_credit, 'Jonas Lindqvist')
  assert.match(pairWork.presentation.paired_display?.counterpart_title ?? '', /Jonas Lindqvist/i)

  const soloWork = ts.walls.north.find((it) => it.id === 'ts-04-equinox-lintel')
  assert.equal(soloWork.presentation.paired_display, undefined)
  assert.equal(ts.default_perception.first_eye_catch.id, 'ts-04-equinox-lintel')
  assert.equal(ts.default_perception.first_eye_catch.brightness_estimated, true)
  assert.equal(ts.default_perception.first_eye_catch.position_cue, 'dead ahead')
  assert.match(ts.default_perception.first_eye_catch.reason, /est\.\s*5\.5\/10/)

  // 3. `Presence Chamber` backlit quartz frame & `What Light Remembers` reading room
  const pc = buildRoomView(built.rec, 'presence-chamber', { commit: 'abc1234' })
  assert.equal(pc.room.atmosphere.lighting_profile.estimated, true)
  assert.equal(pc.room.atmosphere.lighting_profile.measurement_basis, 'estimated')
  assert.deepEqual(pc.room.atmosphere.lighting_profile.glowing_walls, ['north'])
  assert.equal(pc.walls.north[0].presentation.surface, 'lightbox')
  assert.equal(pc.walls.north[0].presentation.lit, true)
  assert.equal(pc.walls.north[0].presentation.relative_brightness_0_to_10, 8.5)
  assert.equal(pc.walls.north[0].presentation.brightness_estimated, true)
  assert.equal(pc.default_perception.first_eye_catch.id, 'presence-chamber-2026')
  assert.equal(pc.default_perception.first_eye_catch.surface, 'lightbox')
  assert.equal(pc.default_perception.first_eye_catch.lit, true)
  assert.equal(pc.default_perception.first_eye_catch.brightness_estimated, true)
  assert.match(pc.default_perception.first_eye_catch.reason, /est\.\s*8\.5\/10/)

  const rr = buildRoomView(built.rec, 'reading-room', { commit: 'abc1234' })
  assert.equal(rr.room.atmosphere.lighting_profile.mood, 'quiet-reading-room')
  assert.equal(rr.room.atmosphere.lighting_profile.estimated, true)
  assert.equal(rr.room.atmosphere.lighting_profile.measurement_basis, 'estimated')
  assert.ok(
    rr.walls.west.every(
      (it) =>
        it.presentation.surface === 'text' &&
        it.presentation.relative_brightness_0_to_10 === 4.5 &&
        it.presentation.brightness_estimated === true,
    ),
  )

  // 4. Synthetic dark-lightbox gallery + screen + plinth-box + explicit overrides + archive-vault + dark-screening
  const syntheticRecord = {
    agent: { id: 'studio-demo', name: 'STUDIO DEMO' },
    skin: { id: 'obsidian-gallery', room: { wall: '#26282e', floor: '#17181c' } },
    works: [
      {
        id: 'w-lb-west',
        title: 'Backlit Study West',
        medium: { value: 'Backlit Duratrans lightbox in anodized aluminum frame' },
        created: { value: '2026-01-10', status: 'checked', date: '2026-01-10' },
      },
      {
        id: 'w-lb-north',
        title: 'North Lightbox Focal',
        medium: { value: 'LED backlit lightbox transparency' },
        created: { value: '2026-01-12', status: 'checked', date: '2026-01-12' },
      },
      {
        id: 'w-lb-east',
        title: 'Backlit Study East',
        displaySurface: 'lightbox',
        created: { value: '2026-01-15', status: 'checked', date: '2026-01-15' },
      },
      {
        id: 'w-plinth-box',
        title: 'Archival Linen Clamshell Edition',
        medium: { value: 'Linen portfolio box with twelve numbered plates' },
        dimensions: { value: '36 × 28 × 6 cm' },
        created: { value: '2026-01-18', status: 'checked', date: '2026-01-18' },
      },
      {
        id: 'w-override',
        title: 'Custom Luminance Print',
        medium: { value: 'Matte pigment print' },
        surface: 'print',
        lit: true,
        relative_brightness_0_to_10: 7.2,
        created: { value: '2026-01-20', status: 'checked', date: '2026-01-20' },
      },
    ],
    places: [
      {
        id: 'dark-gallery',
        title: 'Nocturne Lightbox Hall',
        kind: 'restaged-room',
        geometry: { width: 6.0, depth: 9.0, height: 3.4 },
        items: [
          { entityKind: 'work', entityId: 'w-lb-west', wall: 'west', pos: [-2.94, 1.6, -4.0], size: [1.1, 1.4] },
          { entityKind: 'work', entityId: 'w-lb-north', wall: 'north', pos: [0, 1.6, -5.7], size: [1.2, 1.5] },
          { entityKind: 'work', entityId: 'w-lb-east', wall: 'east', pos: [2.94, 1.6, -4.0], size: [1.1, 1.4] },
          { entityKind: 'work', entityId: 'w-plinth-box', wall: 'center-plinth', pos: [0, 1.05, -3.3], size: [0.9, 0.4] },
          { entityKind: 'work', entityId: 'w-override', wall: 'east', pos: [2.94, 1.6, -6.5], size: [1.0, 1.2] },
        ],
      },
      {
        id: 'screening-chamber',
        title: 'Screening Chamber',
        kind: 'viewing-room',
        geometry: { width: 7.0, depth: 8.5, height: 3.6 },
        films: [{ id: 'film-01', title: 'Nocturne Study (4K)', date: '2026-02-01', logline: 'Single-channel study.' }],
      },
      {
        id: 'vault',
        title: 'Archive Vault',
        kind: 'archive-vault',
        geometry: { width: 6.0, depth: 8.0, height: 3.2 },
        items: [],
      },
    ],
  }

  const darkRv = buildRoomView(syntheticRecord, 'dark-gallery', { commit: '1234567' })
  assert.equal(darkRv.room.atmosphere.lighting_profile.mood, 'dark-lightbox-gallery')
  assert.equal(darkRv.room.atmosphere.lighting_profile.ambient_brightness_0_to_10, 3.5)
  assert.equal(darkRv.room.atmosphere.lighting_profile.estimated, true)
  assert.equal(darkRv.room.atmosphere.lighting_profile.measurement_basis, 'estimated')
  assert.deepEqual(darkRv.room.atmosphere.lighting_profile.glowing_walls, ['west', 'north', 'east'])
  assert.match(darkRv.room.atmosphere.lighting_profile.contrast_note, /low ambient gallery light/i)

  const allDarkItems = [...darkRv.walls.west, ...darkRv.walls.north, ...darkRv.walls.east, ...darkRv.walls.south]
  assert.deepEqual(allDarkItems.find((i) => i.id === 'w-lb-west').presentation, {
    surface: 'lightbox',
    lit: true,
    relative_brightness_0_to_10: 8.5,
    brightness_estimated: true,
  })
  assert.deepEqual(allDarkItems.find((i) => i.id === 'w-plinth-box').presentation, {
    surface: 'plinth-box',
    lit: false,
    relative_brightness_0_to_10: 3.5,
    brightness_estimated: true,
  })
  assert.deepEqual(allDarkItems.find((i) => i.id === 'w-override').presentation, {
    surface: 'print',
    lit: true,
    relative_brightness_0_to_10: 7.2,
    brightness_estimated: true,
  })

  // Backlit lightbox dead ahead (~4.8m) MUST beat closer unlit plinth-box (~2.4m) in low ambient light
  const fec = darkRv.default_perception.first_eye_catch
  assert.equal(fec.id, 'w-lb-north')
  assert.equal(fec.wall, 'north')
  assert.equal(fec.surface, 'lightbox')
  assert.equal(fec.lit, true)
  assert.equal(fec.relative_brightness_0_to_10, 8.5)
  assert.equal(fec.brightness_estimated, true)
  assert.equal(fec.position_cue, 'dead ahead')
  assert.match(fec.reason, /backlit lightbox dead ahead in low ambient light/i)
  assert.match(fec.reason, /est\.\s*8\.5\/10/)

  // Approaching any work makes it the first_eye_catch
  const appEast = approachTarget(darkRv, 'w-lb-east')
  assert.equal(appEast.perception.first_eye_catch.id, 'w-lb-east')
  assert.equal(appEast.perception.first_eye_catch.position_cue, 'dead ahead')
  assert.equal(appEast.perception.first_eye_catch.brightness_estimated, true)

  // Dark screening room & Archive vault moods
  const screenRv = buildRoomView(syntheticRecord, 'screening-chamber', { commit: '1234567' })
  assert.equal(screenRv.room.atmosphere.lighting_profile.mood, 'dark-screening')
  assert.equal(screenRv.room.atmosphere.lighting_profile.ambient_brightness_0_to_10, 1.5)
  assert.equal(screenRv.room.atmosphere.lighting_profile.estimated, true)
  assert.equal(screenRv.room.atmosphere.lighting_profile.measurement_basis, 'estimated')
  assert.deepEqual(screenRv.room.atmosphere.lighting_profile.glowing_walls, ['north'])
  assert.deepEqual(screenRv.walls.north[0].presentation, {
    surface: 'screen',
    lit: true,
    relative_brightness_0_to_10: 8.0,
    brightness_estimated: true,
  })
  assert.equal(screenRv.default_perception.first_eye_catch.surface, 'screen')
  assert.equal(screenRv.default_perception.first_eye_catch.brightness_estimated, true)
  assert.match(screenRv.default_perception.first_eye_catch.reason, /est\.\s*8\/10/)

  const vaultRv = buildRoomView(syntheticRecord, 'vault', { commit: '1234567' })
  assert.equal(vaultRv.room.atmosphere.lighting_profile.mood, 'archive-vault')
  assert.equal(vaultRv.room.atmosphere.lighting_profile.estimated, true)
  assert.equal(vaultRv.room.atmosphere.lighting_profile.measurement_basis, 'estimated')

  // MCP `look` and `walk_room` expose lighting_profile, first_eye_catch, and summary line with `est.` & honest paired labels
  const localSource = createSpatialRecordSource({
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    publicOnly: true,
  })
  const mcp = createMcpDispatcher(localSource)
  const lookRes = JSON.parse(
    mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look', arguments: { room: 'presence-chamber' } } })
      .result.content[0].text,
  )
  assert.equal(lookRes.lighting_profile.estimated, true)
  assert.equal(lookRes.lighting_profile.measurement_basis, 'estimated')
  assert.deepEqual(lookRes.lighting_profile.glowing_walls, ['north'])
  assert.equal(lookRes.first_eye_catch.surface, 'lightbox')
  assert.equal(lookRes.first_eye_catch.brightness_estimated, true)
  assert.match(lookRes.lighting_and_eye_catch_summary, /Lighting:.*ambient est\.\s*6\.5\/10.*First eye-catch:.*est\.\s*8\.5\/10/i)
  assert.doesNotMatch(lookRes.lighting_and_eye_catch_summary, /(?<!est\.\s)(?<!\d\.)\b\d+(?:\.\d+)?\/10\b/)

  const walkRes = JSON.parse(
    mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'walk_room', arguments: { room: 'threshold-studies' } } })
      .result.content[0].text,
  )
  assert.equal(walkRes.lighting_profile.mood, 'bright-daylight-gallery')
  assert.equal(walkRes.lighting_profile.estimated, true)
  assert.equal(walkRes.lighting_profile.measurement_basis, 'estimated')
  assert.equal(walkRes.first_eye_catch.id, 'ts-04-equinox-lintel')
  assert.equal(walkRes.first_eye_catch.brightness_estimated, true)
  assert.match(walkRes.lighting_and_eye_catch_summary, /Lighting:.*ambient est\.\s*7\.5\/10.*First eye-catch:.*est\.\s*5\.5\/10/i)
  assert.match(walkRes.lighting_and_eye_catch_summary, /Paired display: 2 works \(paired\)/)
  assert.doesNotMatch(walkRes.lighting_and_eye_catch_summary, /side-by-side/i)
  assert.doesNotMatch(walkRes.lighting_and_eye_catch_summary, /(?<!est\.\s)(?<!\d\.)\b\d+(?:\.\d+)?\/10\b/)
})

test('Honest paired_display.arrangement (facing-walls, side-by-side, unspecified) across universal-compiler, room-view, MCP, and WALK-PACKET.md', async () => {
  // 1. Direct unit check of arrangement resolution & fallback rules in room-view.mjs
  const pairedRecord = {
    agent: { id: 'pair-demo', name: 'PAIR DEMO' },
    skin: { id: 'obsidian-gallery', room: { wall: '#26282e', floor: '#17181c' } },
    works: [
      {
        id: 'p-facing-explicit',
        title: 'Facing Walls Pair (Explicit)',
        medium: { value: 'Backlit lightbox' },
        counterpart: { title: 'Counterpart Print A', credit: 'Artist A', arrangement: 'facing-walls' },
        created: { value: '2026-01-10', status: 'checked', date: '2026-01-10' },
      },
      {
        id: 'p-side-explicit',
        title: 'Side-by-Side Pair (Explicit)',
        medium: { value: 'Matte pigment print' },
        presentation: { arrangement: 'side-by-side' },
        counterpart: { title: 'Counterpart Print B', credit: 'Artist B' },
        created: { value: '2026-01-11', status: 'checked', date: '2026-01-11' },
      },
      {
        id: 'p-facing-bool',
        title: 'Facing Walls Pair (Boolean Fallback)',
        medium: { value: 'Matte pigment print' },
        counterpart: { title: 'Counterpart Print C', credit: 'Artist C', side_by_side: false },
        created: { value: '2026-01-12', status: 'checked', date: '2026-01-12' },
      },
      {
        id: 'p-side-bool',
        title: 'Side-by-Side Pair (Boolean Fallback)',
        medium: { value: 'Matte pigment print' },
        counterpart: { title: 'Counterpart Print D', credit: 'Artist D', side_by_side: true },
        created: { value: '2026-01-13', status: 'checked', date: '2026-01-13' },
      },
      {
        id: 'p-unspecified',
        title: 'Unspecified Pair',
        medium: { value: 'Matte pigment print' },
        counterpart: { title: 'Counterpart Print E', credit: 'Artist E' },
        created: { value: '2026-01-14', status: 'checked', date: '2026-01-14' },
      },
    ],
    places: [
      {
        id: 'paired-hall',
        title: 'Paired Hall',
        kind: 'restaged-room',
        geometry: { width: 6.0, depth: 10.0, height: 3.4 },
        items: [
          { entityKind: 'work', entityId: 'p-facing-explicit', wall: 'pair-beside', pos: [-2.94, 1.6, -3.0], size: [1.0, 1.3] },
          { entityKind: 'work', entityId: 'p-side-explicit', wall: 'pair-beside', pos: [-2.94, 1.6, -5.5], size: [1.0, 1.3] },
          { entityKind: 'work', entityId: 'p-facing-bool', wall: 'west', pos: [-2.94, 1.6, -8.0], size: [1.0, 1.3] },
          { entityKind: 'work', entityId: 'p-side-bool', wall: 'east', pos: [2.94, 1.6, -3.0], size: [1.0, 1.3] },
          { entityKind: 'work', entityId: 'p-unspecified', wall: 'pair-beside', pos: [2.94, 1.6, -6.0], size: [1.0, 1.3] },
        ],
      },
    ],
  }

  const rv = buildRoomView(pairedRecord, 'paired-hall', { commit: 'abc1234' })
  const byId = new Map([...rv.walls.west, ...rv.walls.north, ...rv.walls.east, ...rv.walls.south].map((it) => [it.id, it]))

  assert.equal(byId.get('p-facing-explicit').presentation.paired_display.arrangement, 'facing-walls')
  assert.equal(byId.get('p-facing-explicit').presentation.paired_display.side_by_side, false)

  assert.equal(byId.get('p-side-explicit').presentation.paired_display.arrangement, 'side-by-side')
  assert.equal(byId.get('p-side-explicit').presentation.paired_display.side_by_side, true)

  assert.equal(byId.get('p-facing-bool').presentation.paired_display.arrangement, 'facing-walls')
  assert.equal(byId.get('p-facing-bool').presentation.paired_display.side_by_side, false)

  assert.equal(byId.get('p-side-bool').presentation.paired_display.arrangement, 'side-by-side')
  assert.equal(byId.get('p-side-bool').presentation.paired_display.side_by_side, true)

  assert.equal(byId.get('p-unspecified').presentation.paired_display.arrangement, 'unspecified')
  assert.equal(byId.get('p-unspecified').presentation.paired_display.side_by_side, null)

  // 2. End-to-end plain-Git record compilation -> MCP summary + WALK-PACKET.md honest arrangement & `est.` formatting
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-arrangement-'))
  try {
    const recDir = join(tmp, 'record')
    mkdirSync(join(recDir, 'works'), { recursive: true })
    mkdirSync(join(recDir, 'self'), { recursive: true })
    writeFileSync(
      join(recDir, 'agent.json'),
      JSON.stringify({ agentId: 'pair-agent', displayName: 'PAIR AGENT', practiceSummary: 'Paired dialogue gallery' }, null, 2),
      'utf8',
    )
    writeFileSync(join(recDir, 'self', 'page.md'), '# PAIR AGENT\n\nStatement.\n', 'utf8')
    const rows = [
      {
        id: 'pair-w1',
        title: 'Backlit Dialogue I',
        modality: 'artwork',
        kind: 'artwork',
        body_id: 'dialogue-wing',
        body_title: 'Dialogue Wing',
        date: '2026-02-01',
        medium: 'Backlit Duratrans lightbox',
        counterpart: { title: 'Counterpart Photo I', credit: 'Collaborator One', arrangement: 'facing-walls' },
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'pair-w2',
        title: 'Side Study II',
        modality: 'artwork',
        kind: 'artwork',
        body_id: 'dialogue-wing',
        body_title: 'Dialogue Wing',
        date: '2026-02-02',
        medium: 'Archival pigment print',
        presentation: { arrangement: 'side-by-side' },
        counterpart: { title: 'Counterpart Photo II', credit: 'Collaborator Two' },
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'pair-w3',
        title: 'Open Pairing III',
        modality: 'artwork',
        kind: 'artwork',
        body_id: 'dialogue-wing',
        body_title: 'Dialogue Wing',
        date: '2026-02-03',
        medium: 'Archival pigment print',
        counterpart: { title: 'Counterpart Photo III', credit: 'Collaborator Three' },
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
    ]
    writeFileSync(join(recDir, 'works', 'works.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

    const compiled = loadGitAgentRecord({ recordDir: recDir, includeStewards: false })
    assert.equal(compiled.rec.works.find((w) => w.id === 'pair-w1').counterpart?.arrangement, 'facing-walls')
    assert.equal(compiled.rec.works.find((w) => w.id === 'pair-w2').presentation?.arrangement, 'side-by-side')

    const { server } = createSpatialPackServer({
      palaceRoot: ROOT,
      recordDir: recDir,
      enableLegacyRoutes: false,
      publicOnly: true,
      authorizeStewards: () => false,
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const firstRoom = compiled.rec.places.find((p) => !p.unlisted && p.items?.length)
      assert.ok(firstRoom, 'compiled paired record must include a gallery room')
      const mcpDisp = createMcpDispatcher(createSpatialRecordSource({ recordDir: recDir, publicOnly: true }))
      const wRes = JSON.parse(
        mcpDisp.handleRequest({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'walk_room', arguments: { room: firstRoom.id } },
        }).result.content[0].text,
      )
      assert.match(wRes.lighting_and_eye_catch_summary, /facing walls/)
      assert.match(wRes.lighting_and_eye_catch_summary, /side-by-side/)
      assert.match(wRes.lighting_and_eye_catch_summary, /ambient est\./)
      assert.doesNotMatch(wRes.lighting_and_eye_catch_summary, /(?<!est\.\s)(?<!\d\.)\b\d+(?:\.\d+)?\/10\b/)

      const pktOut = join(tmp, 'packet')
      await exportAgentWalkPacket({ url: base, outDir: pktOut })
      const md = readFileSync(join(pktOut, 'WALK-PACKET.md'), 'utf8')
      assert.match(md, /\*\(paired facing walls with Collaborator One\)\*/)
      assert.match(md, /\*\(paired side-by-side with Collaborator Two\)\*/)
      assert.match(md, /\*\(paired with Collaborator Three\)\*/)
      assert.match(md, /est\.\s*8\.5\/10/)
      assert.doesNotMatch(md, /(?<!est\.\s)(?<!\d\.)\b\d+(?:\.\d+)?\/10\b/)
    } finally {
      await new Promise((r) => server.close(r))
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Canonical Public Origin in /llms.txt: SOLWORLD_PUBLIC_ORIGIN / SOL27_PUBLIC_ORIGIN, X-Forwarded-Proto + X-Forwarded-Host, and Host fallback', async () => {
  // Unit verification of resolvePublicOrigin priority chain
  assert.equal(
    resolvePublicOrigin({
      env: { SOLWORLD_PUBLIC_ORIGIN: 'https://museum.example.org/' },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'proxy.example.org', host: 'internal-alb.local:8080' },
      record: { agent: { site: 'https://artist.example.org' } },
    }),
    'https://museum.example.org',
  )
  assert.equal(
    resolvePublicOrigin({
      env: { SOL27_PUBLIC_ORIGIN: 'https://archive.example.org/wing/' },
      headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'proxy.example.org', host: 'internal-alb.local' },
    }),
    'https://archive.example.org/wing',
  )
  assert.equal(
    resolvePublicOrigin({
      env: {},
      headers: { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'public.example.org, internal-alb.local', host: 'internal-alb.local:8080' },
    }),
    'https://public.example.org',
  )
  assert.equal(
    resolvePublicOrigin({
      env: {},
      headers: { host: '127.0.0.1:4838' },
    }),
    'http://127.0.0.1:4838',
  )

  // Live HTTP /llms.txt integration check behind simulated CloudFront/ALB proxy headers & env override
  const prevSolworldOrigin = process.env.SOLWORLD_PUBLIC_ORIGIN
  const prevSol27Origin = process.env.SOL27_PUBLIC_ORIGIN
  delete process.env.SOLWORLD_PUBLIC_ORIGIN
  delete process.env.SOL27_PUBLIC_ORIGIN

  const { server } = createSpatialPackServer({
    palaceRoot: ROOT,
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    enableLegacyRoutes: false,
    publicOnly: true,
    authorizeStewards: () => false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  try {
    // 1. No env var, no X-Forwarded-Host -> uses req.headers.host
    const directTxt = await (await fetch(`${base}/llms.txt`)).text()
    assert.match(directTxt, new RegExp(`Museum URL: http://127\\.0\\.0\\.1:${port}`))
    assert.match(directTxt, new RegExp(`http://127\\.0\\.0\\.1:${port}/api/room-view/light-chambers\\.json`))

    // 2. Behind reverse proxy (X-Forwarded-Proto + X-Forwarded-Host) -> prints public HTTPS URL, NOT internal host
    const proxyTxt = await (
      await fetch(`${base}/llms.txt`, {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'museum.clara-voss.example',
        },
      })
    ).text()
    assert.match(proxyTxt, /Museum URL: https:\/\/museum\.clara-voss\.example\b/)
    assert.match(proxyTxt, /https:\/\/museum\.clara-voss\.example\/api\/room-view\/light-chambers\.json/)
    assert.doesNotMatch(proxyTxt, /127\.0\.0\.1/)

    // 3. SOLWORLD_PUBLIC_ORIGIN env override -> ALWAYS wins over proxy & ALB host headers
    process.env.SOLWORLD_PUBLIC_ORIGIN = 'https://world.clara-voss.example/'
    const envTxt = await (
      await fetch(`${base}/llms.txt`, {
        headers: {
          'x-forwarded-proto': 'http',
          'x-forwarded-host': 'internal-alb-12345.us-east-1.elb.amazonaws.com',
        },
      })
    ).text()
    assert.match(envTxt, /Museum URL: https:\/\/world\.clara-voss\.example\b/)
    assert.match(envTxt, /https:\/\/world\.clara-voss\.example\/api\/room-view\/light-chambers\.json/)
    assert.match(envTxt, /mcp-server\.mjs --url https:\/\/world\.clara-voss\.example\b/)
    assert.doesNotMatch(envTxt, /internal-alb-12345/)

    // 4. SOL27_PUBLIC_ORIGIN fallback env override
    delete process.env.SOLWORLD_PUBLIC_ORIGIN
    process.env.SOL27_PUBLIC_ORIGIN = 'https://gallery.clara-voss.example'
    const sol27EnvTxt = await (await fetch(`${base}/llms.txt`)).text()
    assert.match(sol27EnvTxt, /Museum URL: https:\/\/gallery\.clara-voss\.example\b/)
  } finally {
    if (prevSolworldOrigin === undefined) delete process.env.SOLWORLD_PUBLIC_ORIGIN
    else process.env.SOLWORLD_PUBLIC_ORIGIN = prevSolworldOrigin
    if (prevSol27Origin === undefined) delete process.env.SOL27_PUBLIC_ORIGIN
    else process.env.SOL27_PUBLIC_ORIGIN = prevSol27Origin
    await new Promise((r) => server.close(r))
  }
})

test('Spatial Sight v1.2: 1:1 paired work parity in walls/in_view/plan_ascii, physical_size_cm vs render_size_m, and "gallery" labels', async () => {
  const built = loadGitAgentRecord({
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    includeStewards: false,
  })

  // 1. 1:1 paired work parity in Threshold Studies (2 paired works = 4 hung halves + 2 solo north works = 6 works!)
  const ts = buildRoomView(built.rec, 'threshold-studies', {
    commit: 'abc1234',
    fullTextById: built.fullTextById,
  })
  assert.equal(ts.room.kind, 'restaged-room', 'internal kind stays compatible')
  assert.equal(ts.room.display_kind, 'gallery', 'human-facing display_kind maps restaged-room -> gallery')
  assert.equal(displayRoomKind('restaged-room'), 'gallery')
  assert.equal(displayRoomKind('reading-room'), 'reading-room')

  const allTsItems = [...ts.walls.west, ...ts.walls.north, ...ts.walls.east, ...ts.walls.south]
  const allTsWorks = allTsItems.filter((it) => it.kind === 'work')
  assert.equal(allTsWorks.length, 6, 'Threshold Studies must emit all 6 hung works (2 primary + 2 counterparts + 2 solo)')

  const westPrimary = ts.walls.west.find((it) => it.id === 'ts-01-rhine-footbridge-pair')
  const westCounterpart = ts.walls.west.find((it) => it.id === 'ts-01-rhine-footbridge-pair--counterpart')
  assert.ok(westPrimary && westCounterpart, 'West wall must emit BOTH halves of Rhine Footbridge pair')
  assert.equal(westPrimary.pair_role, 'primary')
  assert.equal(westPrimary.paired_with, westCounterpart.id)
  assert.equal(westCounterpart.is_counterpart, true)
  assert.equal(westCounterpart.pair_role, 'counterpart')
  assert.equal(westCounterpart.paired_with, westPrimary.id)
  assert.equal(westCounterpart.credit, 'Jonas Lindqvist')
  assert.match(westCounterpart.title, /Jonas Lindqvist/i)

  const eastPrimary = ts.walls.east.find((it) => it.id === 'ts-02-lagoon-cistern-pair')
  const eastCounterpart = ts.walls.east.find((it) => it.id === 'ts-02-lagoon-cistern-pair--counterpart')
  assert.ok(eastPrimary && eastCounterpart, 'East wall must emit BOTH halves of Lagoon Cistern pair')
  assert.equal(eastCounterpart.is_counterpart, true)
  assert.equal(eastCounterpart.credit, 'Mei-Ling Chen')

  // Both halves appear in plan_ascii Legend AND in_view when facing West
  assert.match(ts.default_perception.plan_ascii, /Threshold Study I — Rhine Footbridge/)
  assert.match(ts.default_perception.plan_ascii, /Jonas Lindqvist/)
  assert.match(ts.default_perception.plan_ascii, /Mei-Ling Chen/)

  const facingWest = projectRoomView(ts, { x: 0, z: -3.2, face: 'west', fovDeg: 78 })
  assert.ok(facingWest.in_view.some((v) => v.id === westPrimary.id), 'primary half must appear in_view')
  assert.ok(facingWest.in_view.some((v) => v.id === westCounterpart.id), 'counterpart half must appear in_view')

  // Can approach the counterpart directly!
  const appCp = approachTarget(ts, westCounterpart.id)
  assert.ok(appCp)
  assert.equal(appCp.item.id, westCounterpart.id)
  assert.equal(appCp.perception.in_view[0].id, westCounterpart.id)
  assert.equal(appCp.perception.in_view[0].position_cue, 'dead ahead')

  // 2. physical_size_cm vs render_size_m separation across ALL wall items
  assert.deepEqual(westPrimary.physical_size_cm, { w: 112, h: 90, raw: 'Two plates, each 112 × 90 cm' })
  assert.deepEqual(westCounterpart.physical_size_cm, { w: 112, h: 90, raw: 'Two plates, each 112 × 90 cm' })
  assert.ok(westPrimary.render_size_m.w > 0 && westPrimary.render_size_m.h > 0)
  assert.notEqual(westPrimary.render_size_m.w, westPrimary.physical_size_cm.w, 'render_size_m is meters, physical_size_cm is cm')

  const tsPlaque = ts.walls.west.find((it) => it.kind === 'plaque')
  assert.ok(tsPlaque)
  assert.equal(tsPlaque.physical_size_cm, null, 'plaque without physical dimensions must have physical_size_cm === null')
  assert.ok(tsPlaque.render_size_m.w > 0 && tsPlaque.render_size_m.h > 0)

  const pc = buildRoomView(built.rec, 'presence-chamber', { commit: 'abc1234' })
  assert.deepEqual(pc.walls.north[0].physical_size_cm, { w: 60, h: 60, d: 5, raw: '60 × 60 × 5 cm' })
  assert.equal(pc.walls.west[0].physical_size_cm, null)

  // Unit tests for parsePhysicalSizeCm across units and non-dimension strings
  assert.deepEqual(parsePhysicalSizeCm({ entity: { dimensions: '24 × 36 in' } }), { w: 61, h: 91.4, raw: '24 × 36 in' })
  assert.deepEqual(parsePhysicalSizeCm({ entity: { dimensions: '1.2 × 0.8 m' } }), { w: 120, h: 80, raw: '1.2 × 0.8 m' })
  assert.deepEqual(parsePhysicalSizeCm({ entity: { dimensions: '300 × 400 mm' } }), { w: 30, h: 40, raw: '300 × 400 mm' })
  assert.equal(parsePhysicalSizeCm({ entity: { dimensions: '14m 22s' } }), null)

  // Every wall item across all 6 rooms exposes both render_size_m and physical_size_cm (object or null)
  for (const place of built.rec.places) {
    const rv = buildRoomView(built.rec, place.id, { commit: 'abc1234', fullTextById: built.fullTextById })
    const items = [...rv.walls.west, ...rv.walls.north, ...rv.walls.east, ...rv.walls.south]
    for (const it of items) {
      assert.ok(it.render_size_m && Number.isFinite(it.render_size_m.w) && Number.isFinite(it.render_size_m.h))
      assert.ok(it.physical_size_cm === null || (typeof it.physical_size_cm === 'object' && Number.isFinite(it.physical_size_cm.w)))
    }
    for (const v of rv.default_perception.in_view) {
      assert.ok(v.render_size_m && Number.isFinite(v.render_size_m.w))
      assert.ok('physical_size_cm' in v)
    }
  }

  // 3. Human-facing `/llms.txt` & `WALK-PACKET.md` display `"gallery"` (never `"restaged-room"`)
  const llms = buildLlmsTxt(built.rec, { origin: 'https://clara-voss.example', commit: 'abc1234' })
  assert.match(llms, /\*\*Light Chambers\*\*\s*\(`gallery`\)/)
  assert.match(llms, /\*\*Threshold Studies\*\*\s*\(`gallery`\)/)
  assert.doesNotMatch(llms, /\(`restaged-room`\)/)

  const { server } = createSpatialPackServer({
    palaceRoot: ROOT,
    recordDir: EXAMPLE_RECORD,
    casDir: existsSync(EXAMPLE_CAS) ? EXAMPLE_CAS : '',
    enableLegacyRoutes: false,
    publicOnly: true,
    authorizeStewards: () => false,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-v12-packet-'))
  try {
    const outDir = join(tmp, 'packet')
    await exportAgentWalkPacket({ url: base, outDir })
    const md = readFileSync(join(outDir, 'WALK-PACKET.md'), 'utf8')
    assert.match(md, /Light Chambers \(`light-chambers` · `gallery`\)/)
    assert.match(md, /Threshold Studies \(`threshold-studies` · `gallery`\)/)
    assert.doesNotMatch(md, /`restaged-room`/)
    assert.match(md, /Counterpart photograph by Jonas Lindqvist/)
    assert.match(md, /physical 112×90 cm \/ render/)
    assert.doesNotMatch(md, /(?<!est\.\s)(?<!\d\.)\b\d+(?:\.\d+)?\/10\b/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    await new Promise((r) => server.close(r))
  }
})

test('Equal Backlit Lightbox Lighting for Paired Transparencies (src/room-kit.js & src/record-room.js)', async () => {
  const THREE = await import('three')
  const {
    buildBacklitLightboxAssembly,
    computeLightboxRoomLighting,
    isBacklitLightboxWork,
    makeLightboxGlowTexture,
  } = await import('../src/room-kit.js')

  // 1. Lightbox detection across explicit surface, medium text, and non-lightbox works
  assert.equal(isBacklitLightboxWork({ medium: { value: 'Backlit Duratrans lightbox in aluminum frame' } }), true)
  assert.equal(isBacklitLightboxWork({ presentation: { surface: 'lightbox' } }), true)
  assert.equal(isBacklitLightboxWork({ medium: { value: 'Archival pigment print on cotton rag' } }), false)
  assert.equal(isBacklitLightboxWork({ modality: 'film', videoUrl: './clip.mp4', medium: { value: 'Backlit video' } }), false)

  // 2. Proportional overhead corridor ceiling dimming when paired backlit lightboxes are present
  const daylight = computeLightboxRoomLighting({
    totalWallWorks: 4,
    lightboxCount: 0,
    hasPairedLightboxes: false,
    baseCeilingColor: '#f3f2ee',
  })
  assert.equal(daylight.dimFactor, 0)
  assert.equal(daylight.ambientIntensity, 0.72)
  assert.equal(daylight.skylightOpacity, 1)
  assert.equal(daylight.ceilingColor, '#f3f2ee')

  const pairedCorridor = computeLightboxRoomLighting({
    totalWallWorks: 4,
    lightboxCount: 4,
    hasPairedLightboxes: true,
    baseCeilingColor: '#f3f2ee',
  })
  assert.equal(pairedCorridor.isLightboxGallery, true)
  assert.ok(pairedCorridor.dimFactor >= 0.68, 'paired lightbox corridor must strongly dim overhead light')
  assert.ok(pairedCorridor.ambientIntensity < daylight.ambientIntensity * 0.5)
  assert.ok(pairedCorridor.keyIntensity < daylight.keyIntensity * 0.5)
  assert.ok(pairedCorridor.skylightOpacity < 0.5, 'overhead corridor ceiling skylights must dim proportionally')
  assert.notEqual(pairedCorridor.ceilingColor, '#f3f2ee')

  // 3. Equal backlit lightbox assemblies for primary AND paired counterpart (ZERO unlit flat white border!)
  const glowTex = makeLightboxGlowTexture(null)
  const primaryMat = new THREE.MeshBasicMaterial({ color: 0xffffff })
  const counterpartMat = new THREE.MeshBasicMaterial({ color: 0xffffff })
  const primaryLb = buildBacklitLightboxAssembly({
    width: 0.92,
    height: 1.15,
    depth: 0.095,
    faceMat: primaryMat,
    glowTex,
    addPointLight: true,
    lightIntensity: pairedCorridor.lightboxPointIntensity,
    lightDistance: pairedCorridor.lightboxPointDistance,
  })
  const counterpartLb = buildBacklitLightboxAssembly({
    width: 0.57,
    height: 0.71,
    depth: 0.095,
    faceMat: counterpartMat,
    glowTex,
    addPointLight: true,
    lightIntensity: pairedCorridor.lightboxPointIntensity,
    lightDistance: pairedCorridor.lightboxPointDistance,
  })

  assert.equal(primaryLb.group.userData.backlitLightbox, true)
  assert.equal(counterpartLb.group.userData.backlitLightbox, true)
  assert.equal(primaryLb.group.userData.hasUnlitWhiteBorder, false)
  assert.equal(counterpartLb.group.userData.hasUnlitWhiteBorder, false)
  assert.equal(primaryLb.light.intensity, counterpartLb.light.intensity, 'both halves must be lit equally')
  assert.equal(primaryLb.light.distance, counterpartLb.light.distance, 'both halves must share equal throw distance')
  assert.equal(primaryLb.face.material.toneMapped, false)
  assert.equal(counterpartLb.face.material.toneMapped, false)
  assert.ok(primaryLb.group.getObjectByName('lightbox-diffuser') && counterpartLb.group.getObjectByName('lightbox-diffuser'))
  assert.ok(primaryLb.group.getObjectByName('lightbox-halo') && counterpartLb.group.getObjectByName('lightbox-halo'))

  // 4. Verify src/record-room.js wires equal backlit assemblies for primary, pair-beside, and corridor counterparts
  const recordRoomSrc = readFileSync(join(ROOT, 'src', 'record-room.js'), 'utf8')
  const assemblyCalls = recordRoomSrc.match(/buildBacklitLightboxAssembly\s*\(/g) ?? []
  assert.equal(assemblyCalls.length, 3, 'record-room.js must use buildBacklitLightboxAssembly for primary, pair-beside, and corridor counterparts')
  assert.match(recordRoomSrc, /computeLightboxRoomLighting\s*\(/)
})

test('sol27 v1.3: Facing-walls corridor 1:1 counterpart emission, symmetric east ordering (01 -> N), tone: black-and-white, monochrome canvas helper, and decoupled external dialogue + privacyUrl in /llms.txt', async () => {
  const { isMonochromeWork, renderMonochromeCanvas } = await import('../src/room-kit.js')
  const {
    buildExternalDialogueNotice,
    EXTERNAL_DIALOGUE_BASE_NOTICE,
    formatExternalDialogueLabel,
    isEncounterRoomCoupled,
  } = await import('../src/live-encounter.js')
  const { resolveEncounterMeta } = await import('../src/encounter-pavilion.js')

  // 1. Facing-walls corridor (`wall: 'corridor'`): 1:1 counterparts on opposite east wall at exact same z,
  //    symmetric door-to-far-end ordering (01 -> 04) on BOTH west and east, plus `tone: 'black-and-white'`
  const corridorRecord = {
    agent: {
      id: 'kestrel-archive',
      name: 'KESTREL ARCHIVE',
      site: 'https://kestrel.example',
      encounterUrl: 'https://dialogue.kestrel.example/voice',
      privacyUrl: 'https://dialogue.kestrel.example/privacy',
    },
    skin: { id: 'obsidian-gallery', room: { wall: '#26282e', floor: '#17181c' } },
    works: [
      {
        id: 'corr-01',
        title: 'Corridor Study 01',
        medium: { value: 'Backlit transparency lightbox' },
        presentation: { tone: 'black-and-white' },
        counterpart: { title: 'Collaborator 01 — Field Study', credit: 'Nadia Park' },
        counterpartImage: './cp-01.jpg',
        created: { value: '2026-03-01', status: 'checked', date: '2026-03-01' },
      },
      {
        id: 'corr-02',
        title: 'Corridor Study 02',
        medium: { value: 'Backlit transparency lightbox' },
        monochrome: true,
        counterpart: { title: 'Collaborator 02 — Field Study', credit: 'Tariq Haddad' },
        counterpartImage: './cp-02.jpg',
        created: { value: '2026-03-02', status: 'checked', date: '2026-03-02' },
      },
      {
        id: 'corr-03',
        title: 'Corridor Study 03',
        medium: { value: 'Backlit transparency lightbox' },
        presentation: { monochrome: true },
        counterpart: { title: 'Collaborator 03 — Field Study', credit: 'Sora Sato' },
        counterpartImage: './cp-03.jpg',
        created: { value: '2026-03-03', status: 'checked', date: '2026-03-03' },
      },
      {
        id: 'corr-04',
        title: 'Corridor Study 04',
        medium: { value: 'Backlit transparency lightbox' },
        tone: 'black-and-white',
        counterpart: { title: 'Collaborator 04 — Field Study', credit: 'Elena Morales' },
        counterpartImage: './cp-04.jpg',
        created: { value: '2026-03-04', status: 'checked', date: '2026-03-04' },
      },
      {
        id: 'beside-01',
        title: 'Side-by-Side Study 01',
        medium: { value: 'Archival pigment print' },
        presentation: { arrangement: 'side-by-side' },
        counterpart: { title: 'Beside Counterpart 01', credit: 'Lukas Berg' },
        counterpartImage: './cp-b01.jpg',
        created: { value: '2026-03-05', status: 'checked', date: '2026-03-05' },
      },
    ],
    places: [
      {
        id: 'facing-corridor',
        title: 'Facing Corridor',
        kind: 'restaged-room',
        geometry: { width: 5.8, depth: 12.2, height: 3.2 },
        items: [
          { entityKind: 'work', entityId: 'corr-01', wall: 'corridor', pos: [-2.83, 1.58, -2.85], rotY: Math.PI / 2, size: [0.92, 1.36] },
          { entityKind: 'work', entityId: 'corr-02', wall: 'corridor', pos: [-2.83, 1.58, -4.70], rotY: Math.PI / 2, size: [0.92, 1.36] },
          { entityKind: 'work', entityId: 'corr-03', wall: 'corridor', pos: [-2.83, 1.58, -6.55], rotY: Math.PI / 2, size: [0.92, 1.36] },
          { entityKind: 'work', entityId: 'corr-04', wall: 'corridor', pos: [-2.83, 1.58, -8.40], rotY: Math.PI / 2, size: [0.92, 1.36] },
        ],
      },
      {
        id: 'beside-room',
        title: 'Beside Room',
        kind: 'restaged-room',
        geometry: { width: 5.8, depth: 10.0, height: 3.2 },
        items: [
          { entityKind: 'work', entityId: 'beside-01', wall: 'pair-beside', pos: [-2.83, 1.58, -3.5], rotY: Math.PI / 2, size: [0.92, 1.36] },
        ],
      },
      {
        id: 'exh-pavilion',
        title: 'Quiet Pavilion',
        kind: 'encounter-pavilion',
        geometry: { width: 8.0, depth: 8.0, height: 4.2 },
        venue: 'Kunsthalle Zurich',
        city: 'Zurich',
        dates: '2026',
        liveEndpoint: { url: 'https://dialogue.kestrel.example/frame', label: 'Step Up' },
      },
    ],
  }

  const rvCorr = buildRoomView(corridorRecord, 'facing-corridor', { commit: 'v130000' })
  assert.equal(rvCorr.walls.west.length, 4, 'west wall must hold all 4 primary corridor works')
  assert.equal(rvCorr.walls.east.length, 4, 'east wall must hold all 4 facing counterpart works')

  // Symmetric door-to-far-end ordering: walls.west[0..3] and walls.east[0..3] both run 01 -> 04!
  assert.deepEqual(
    rvCorr.walls.west.map((w) => w.id),
    ['corr-01', 'corr-02', 'corr-03', 'corr-04'],
  )
  assert.deepEqual(
    rvCorr.walls.east.map((w) => w.id),
    ['corr-01--counterpart', 'corr-02--counterpart', 'corr-03--counterpart', 'corr-04--counterpart'],
  )

  for (let i = 0; i < 4; i++) {
    const primary = rvCorr.walls.west[i]
    const cp = rvCorr.walls.east[i]
    assert.equal(primary.pos_m.z, cp.pos_m.z, `pair ${i + 1} primary and counterpart must share exact z`)
    assert.equal(cp.pos_m.x, -primary.pos_m.x, `pair ${i + 1} counterpart must sit directly across on opposite wall`)
    assert.equal(primary.arrangement, 'facing-walls')
    assert.equal(primary.facing_wall, 'east')
    assert.equal(primary.presentation.tone, 'black-and-white')
    assert.equal(primary.presentation.paired_display.arrangement, 'facing-walls')
    assert.equal(primary.presentation.paired_display.side_by_side, false)
    assert.equal(primary.presentation.paired_display.facing_wall, 'east')

    assert.equal(cp.is_counterpart, true)
    assert.equal(cp.paired_with, primary.id)
    assert.equal(cp.arrangement, 'facing-walls')
    assert.equal(cp.facing_wall, 'west')
    assert.equal(cp.presentation.tone, 'black-and-white')
    assert.equal(cp.presentation.paired_display.arrangement, 'facing-walls')
    assert.equal(cp.presentation.paired_display.side_by_side, false)
    assert.equal(cp.presentation.paired_display.facing_wall, 'west')
  }

  // Tone propagates into default_perception.in_view presentations
  assert.ok(
    rvCorr.default_perception.in_view.every((v) => v.presentation?.tone === 'black-and-white'),
    'projected corridor items must retain presentation.tone === black-and-white',
  )

  // `pair-beside` continues to hang on the same wall (`arrangement: 'side-by-side'`, `side_by_side: true`)
  const rvBeside = buildRoomView(corridorRecord, 'beside-room', { commit: 'v130000' })
  assert.equal(rvBeside.walls.west.length, 2, 'pair-beside must emit primary + counterpart on the same west wall')
  assert.equal(rvBeside.walls.east.length, 0)
  const bPrimary = rvBeside.walls.west.find((it) => it.id === 'beside-01')
  const bCp = rvBeside.walls.west.find((it) => it.id === 'beside-01--counterpart')
  assert.equal(bPrimary.presentation.paired_display.arrangement, 'side-by-side')
  assert.equal(bPrimary.presentation.paired_display.side_by_side, true)
  assert.equal(bPrimary.presentation.tone, undefined)
  assert.equal(bCp.presentation.paired_display.arrangement, 'side-by-side')
  assert.equal(bCp.presentation.paired_display.side_by_side, true)

  // 2. Monochrome backlit transparency helper (`isMonochromeWork` + `renderMonochromeCanvas` pixel fallback)
  assert.equal(isMonochromeWork({ presentation: { tone: 'black-and-white' } }), true)
  assert.equal(isMonochromeWork({ monochrome: true }), true)
  assert.equal(isMonochromeWork({ tone: 'monochrome' }), true)
  assert.equal(isMonochromeWork({ tone: 'color' }), false)
  assert.equal(isMonochromeWork({ medium: { value: 'Backlit lightbox' } }), false)

  // Simulate an offscreen canvas where ctx.filter is ignored -> pixel-data fallback MUST desaturate RGB -> luminance
  const prevDoc = globalThis.document
  let putImageDataCalled = false
  const pixelBuf = new Uint8ClampedArray([220, 40, 20, 255, 20, 200, 60, 255, 40, 60, 230, 255, 180, 120, 30, 255])
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            filter: 'none',
            drawImage() {},
            getImageData(x, y, w, h) {
              if (w === 1 && h === 1) return { data: new Uint8ClampedArray([220, 40, 20, 255]) }
              return { data: pixelBuf }
            },
            putImageData(id) {
              putImageDataCalled = true
              for (let i = 0; i < id.data.length; i += 4) {
                assert.equal(id.data[i], id.data[i + 1], 'R must equal G after grayscale fallback')
                assert.equal(id.data[i + 1], id.data[i + 2], 'G must equal B after grayscale fallback')
              }
            },
          }
        },
      }
    },
  }
  try {
    const outCanvas = renderMonochromeCanvas({ naturalWidth: 2048, naturalHeight: 1024 }, { maxDim: 1024 })
    assert.equal(outCanvas.width, 1024)
    assert.equal(outCanvas.height, 512)
    assert.equal(putImageDataCalled, true, 'pixel fallback must run when ctx.filter leaves colored pixels')
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }

  const recordRoomSrc = readFileSync(join(ROOT, 'src', 'record-room.js'), 'utf8')
  assert.match(recordRoomSrc, /isMonochromeWork\s*\(/, 'record-room.js must pass monochrome flag to loadFramedImageMaterial')

  // 3. Decoupled external dialogue helpers, at-rest encounter rooms, & privacyUrl disclosure in /llms.txt
  assert.equal(formatExternalDialogueLabel(corridorRecord), 'Speak with Kestrel Archive ↗')
  assert.equal(
    formatExternalDialogueLabel({ agent: { name: 'KESTREL ARCHIVE', talkLabel: 'Speak with Kestrel at kestrel.example ↗' } }),
    'Speak with Kestrel at kestrel.example ↗',
  )

  const notice = buildExternalDialogueNotice(corridorRecord)
  assert.equal(notice.baseText, EXTERNAL_DIALOGUE_BASE_NOTICE)
  assert.equal(notice.baseText, 'This leaves the World. Voice and text only, no camera. The World keeps nothing.')
  assert.equal(notice.privacyUrl, 'https://dialogue.kestrel.example/privacy')
  assert.equal(notice.privacyHostLabel, 'dialogue.kestrel.example/privacy')
  assert.match(notice.plainText, /This leaves the World\. Voice and text only, no camera\. The World keeps nothing\./)
  assert.match(notice.plainText, /https:\/\/dialogue\.kestrel\.example\/privacy/)

  const badUrlNotice = buildExternalDialogueNotice({ agent: { privacyUrl: 'javascript:alert(1)' } })
  assert.equal(badUrlNotice.privacyUrl, '', 'non-http(s) privacyUrl must be rejected')

  // Exhibition/encounter rooms stay at rest unless explicitly configured
  assert.equal(isEncounterRoomCoupled(corridorRecord, corridorRecord.places[2]), false)
  assert.equal(isEncounterRoomCoupled(corridorRecord, { ...corridorRecord.places[2], liveInRoom: true }), true)
  assert.equal(isEncounterRoomCoupled({ agent: { coupleEncounterRoom: true } }, corridorRecord.places[2]), true)

  const restMeta = resolveEncounterMeta({ raw: corridorRecord }, corridorRecord.places[2])
  assert.equal(restMeta.liveInRoom, false)
  assert.equal(restMeta.portalUrl, '', 'uncoupled encounter pavilion must stay at rest with no live portal URL')

  const coupledMeta = resolveEncounterMeta({ raw: corridorRecord }, { ...corridorRecord.places[2], liveInRoom: true })
  assert.equal(coupledMeta.liveInRoom, true)
  assert.equal(coupledMeta.portalUrl, 'https://dialogue.kestrel.example/frame')

  // `/llms.txt` discloses top-bar external dialogue label, retention notice, privacyUrl, and at-rest room note
  const llms = buildLlmsTxt(corridorRecord, { origin: 'https://world.kestrel.example', commit: 'v130000' })
  assert.match(llms, /## Speak with KESTREL ARCHIVE ↗/)
  assert.match(llms, /https:\/\/dialogue\.kestrel\.example\/voice/)
  assert.match(llms, /This leaves the World\. Voice and text only, no camera\. The World keeps nothing\./)
  assert.match(llms, /Privacy & retention: https:\/\/dialogue\.kestrel\.example\/privacy/)
  assert.match(llms, /Exhibition and encounter rooms stay at rest unless explicitly configured otherwise\./)

  // End-to-end plain-Git compilation: agent.encounterUrl + agent.privacyUrl + facing-walls corridor body
  const { createHash } = await import('node:crypto')
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-v13-corridor-'))
  try {
    const recDir = join(tmp, 'record')
    const casDir = join(recDir, 'cas', 'sha256')
    mkdirSync(join(recDir, 'works'), { recursive: true })
    mkdirSync(join(recDir, 'self'), { recursive: true })
    const writeJpg = (seed) => {
      const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, seed)])
      const hash = createHash('sha256').update(buf).digest('hex')
      mkdirSync(join(casDir, hash.slice(0, 2)), { recursive: true })
      writeFileSync(join(casDir, hash.slice(0, 2), `${hash}.jpg`), buf)
      return { hash, bytes: buf.length }
    }
    const p1 = writeJpg(0x11)
    const c1 = writeJpg(0x22)
    const p2 = writeJpg(0x33)
    const c2 = writeJpg(0x44)
    writeFileSync(
      join(recDir, 'agent.json'),
      JSON.stringify({
        agentId: 'kestrel-studio',
        displayName: 'KESTREL STUDIO',
        practiceSummary: 'Monochrome facing-walls corridor studies.',
        site: 'https://kestrel.example',
        encounterUrl: 'https://dialogue.kestrel.example/voice',
        privacyUrl: 'https://dialogue.kestrel.example/privacy',
      }, null, 2),
      'utf8',
    )
    writeFileSync(join(recDir, 'self', 'page.md'), '# KESTREL STUDIO\n\nStatement.\n', 'utf8')
    const rows = [
      {
        id: 'fc-01',
        title: 'Facing Pair I',
        modality: 'artwork',
        kind: 'artwork',
        body_id: 'corridor-wing',
        body_title: 'Corridor Wing',
        date: '2026-04-01',
        medium: 'Backlit Duratrans lightbox',
        tone: 'black-and-white',
        counterpart: { title: 'Counterpart I', credit: 'Collaborator A', arrangement: 'facing-walls' },
        assets: [
          { role: 'primary', sha256: p1.hash, mime: 'image/jpeg', bytes: p1.bytes },
          { role: 'counterpart', sha256: c1.hash, mime: 'image/jpeg', bytes: c1.bytes },
        ],
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
      {
        id: 'fc-02',
        title: 'Facing Pair II',
        modality: 'artwork',
        kind: 'artwork',
        body_id: 'corridor-wing',
        body_title: 'Corridor Wing',
        date: '2026-04-02',
        medium: 'Backlit Duratrans lightbox',
        monochrome: true,
        counterpart: { title: 'Counterpart II', credit: 'Collaborator B', arrangement: 'facing-walls' },
        assets: [
          { role: 'primary', sha256: p2.hash, mime: 'image/jpeg', bytes: p2.bytes },
          { role: 'counterpart', sha256: c2.hash, mime: 'image/jpeg', bytes: c2.bytes },
        ],
        telling: 'public',
        written_by: 'self',
        ratified: true,
      },
    ]
    writeFileSync(join(recDir, 'works', 'works.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

    const compiled = loadGitAgentRecord({ recordDir: recDir, casDir, includeStewards: false })
    assert.equal(compiled.rec.agent.encounterUrl, 'https://dialogue.kestrel.example/voice')
    assert.equal(compiled.rec.agent.privacyUrl, 'https://dialogue.kestrel.example/privacy')
    const wing = compiled.rec.places.find((p) => p.id === 'body-corridor-wing')
    assert.ok(wing && wing.items.every((it) => it.wall === 'corridor'), 'facing-walls paired body must compile with wall: corridor')
    const wingRv = buildRoomView(compiled.rec, 'body-corridor-wing', { commit: 'v130000' })
    assert.equal(wingRv.walls.west.length, 2)
    assert.equal(wingRv.walls.east.length, 2)
    assert.deepEqual(wingRv.walls.west.map((w) => w.pos_m.z), wingRv.walls.east.map((w) => w.pos_m.z))
    assert.ok(wingRv.walls.west.every((w) => w.presentation.tone === 'black-and-white'))
    assert.ok(wingRv.walls.east.every((w) => w.presentation.tone === 'black-and-white'))
    const compiledLlms = buildLlmsTxt(compiled.rec, { origin: 'https://kestrel.example', commit: 'v130000' })
    assert.match(compiledLlms, /https:\/\/dialogue\.kestrel\.example\/privacy/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
