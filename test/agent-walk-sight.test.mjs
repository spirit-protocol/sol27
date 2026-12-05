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
  projectRoomView,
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
    assert.match(md, /Legend:/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
    await new Promise((r) => server.close(r))
  }
})
