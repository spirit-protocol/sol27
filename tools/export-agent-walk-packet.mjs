#!/usr/bin/env node
// Export a Programmatic Agent Walk Packet (`room-views/*.json`, `audit.json`, `WALK-PACKET.md`)
// from any running sol27 / SolWorld Spatial Museum server — ZERO Chromium required by default!
//
// Designed so any artist or AI agent can programmatically "see" and walk EVERY room in
// their archive via architectural floorplans, FOV sightlines, wall hangs, and curatorial
// blanks — and optionally capture headless Chromium screenshots with `--screenshots`.
//
// Usage:
//   node tools/export-agent-walk-packet.mjs [--url http://127.0.0.1:4838] [--out ./dist/walk-packet] [--record <agent-id>] [--screenshots]
//     [--allow-gestation-preview]   (required when the server reports a record in sheltered gestation)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { slugify } from './record/normalizers.mjs'
import { buildRoomView, displayRoomKind } from './room-view.mjs'
import { GESTATION_PREVIEW_FLAG, gestationRefusalMessage } from './record/gestation.mjs'

const PALACE_ROOT = resolve(import.meta.dirname, '..')

export function parseArgs(argv) {
  const out = {
    url: 'http://127.0.0.1:4838',
    outDir: join(PALACE_ROOT, 'dist', 'walk-packet'),
    recordId: '',
    screenshots: false,
    allowGestationPreview: false,
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) out.url = argv[++i].replace(/\/$/, '')
    else if (argv[i] === '--out' && argv[i + 1]) out.outDir = resolve(argv[++i])
    else if (argv[i] === '--record' && argv[i + 1]) out.recordId = argv[++i]
    else if (argv[i] === '--screenshots') out.screenshots = true
    else if (argv[i] === GESTATION_PREVIEW_FLAG) out.allowGestationPreview = true
  }
  return out
}

function safeSlugSegment(raw) {
  const s = slugify(raw, 'room')
  return s.replace(/[^a-z0-9_-]+/gi, '-') || 'room'
}

// What the server says about sheltered gestation: 'refused' (it will not serve the record), 'preview' (it serves a
// steward preview), or null. Read from pack-info before anything is written.
async function probeServerGestation(baseUrl, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${baseUrl}/api/pack-info.json`, { headers: { accept: 'application/json' } })
    const body = await res.json().catch(() => null)
    if (!res.ok) return body?.gestation === true ? 'refused' : null
    return body?.gestationPreview === true ? 'preview' : null
  } catch {
    return null
  }
}

async function fetchJsonOrNull(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' } })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

function resolvePairedArrangement(pd) {
  if (!pd) return 'unspecified'
  if (pd.arrangement === 'facing-walls' || pd.arrangement === 'side-by-side' || pd.arrangement === 'unspecified') {
    return pd.arrangement
  }
  if (pd.side_by_side === true) return 'side-by-side'
  if (pd.side_by_side === false) return 'facing-walls'
  return 'unspecified'
}

function formatPairedArrangementLabel(pd) {
  const arr = resolvePairedArrangement(pd)
  if (arr === 'facing-walls') return 'facing walls'
  if (arr === 'side-by-side') return 'side-by-side'
  return 'paired'
}

function formatPairedTag(pd) {
  if (!pd) return ''
  const arr = resolvePairedArrangement(pd)
  const credit = pd.counterpart_credit ? ` with ${pd.counterpart_credit}` : ''
  if (arr === 'facing-walls') return ` *(paired facing walls${credit})*`
  if (arr === 'side-by-side') return ` *(paired side-by-side${credit})*`
  return ` *(paired${credit})*`
}

function formatSizeTag(it) {
  const parts = []
  const phys = it.physical_size_cm
  if (phys && Number.isFinite(phys.w) && Number.isFinite(phys.h)) {
    const dim = phys.d ? `${phys.w}×${phys.h}×${phys.d} cm` : `${phys.w}×${phys.h} cm`
    parts.push(`physical ${dim}`)
  }
  const rend = it.render_size_m ?? it.size_m
  if (rend && Number.isFinite(rend.w) && Number.isFinite(rend.h)) {
    parts.push(`render ${rend.w}×${rend.h}m`)
  }
  return parts.length ? `, ${parts.join(' / ')}` : ''
}

function formatWallSection(wallName, items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  const lines = [`- **${wallName.toUpperCase()} wall (${items.length}):**`]
  for (const it of items) {
    const excerptPart = it.excerpt ? ` — ${it.excerpt}` : ''
    const pres = it.presentation
    const surfaceTag = pres
      ? `, \`${pres.surface}\`${pres.lit ? ' lit' : ''} est. ${pres.relative_brightness_0_to_10}/10`
      : ''
    const sizeTag = formatSizeTag(it)
    const pairTag = it.is_counterpart
      ? ` *(counterpart to \`${it.paired_with}\`)*`
      : pres?.paired_display
        ? formatPairedTag(pres.paired_display)
        : it.hasCounterpart
          ? ' *(paired)*'
          : ''
    lines.push(`  - \`[${it.marker}]\` **${it.title}** (\`${it.kind}\`${surfaceTag}${sizeTag}, ${it.date || 'undated'}, \`${it.address}\`)${pairTag}${excerptPart}`)
  }
  return lines.join('\n')
}

function formatLightingAndEyeCatchLine(rv, perc) {
  const lp = rv.room.atmosphere?.lighting_profile
  const fec = perc?.first_eye_catch
  const glowStr = lp?.glowing_walls?.length ? `glowing walls: ${lp.glowing_walls.join(', ')}` : 'no backlit walls'
  const lightingPart = lp
    ? `\`${lp.mood}\` (ambient est. ${lp.ambient_brightness_0_to_10}/10, ${glowStr}) — ${lp.contrast_note}`
    : `\`${rv.room.atmosphere?.lighting ?? 'gallery-daylight'}\``
  const eyeCatchPart = fec
    ? `\`[${fec.marker}] ${fec.title}\` (${fec.surface}${fec.lit ? ', lit' : ''}, est. ${fec.relative_brightness_0_to_10}/10, ${fec.distance_m}m, ${fec.position_cue} — ${fec.reason})`
    : 'none in entrance FOV'
  return `- **Lighting & First-Eye-Catch:** ${lightingPart} | **First eye-catch:** ${eyeCatchPart}`
}

export async function exportAgentWalkPacket({
  url = 'http://127.0.0.1:4838',
  outDir = join(PALACE_ROOT, 'dist', 'walk-packet'),
  recordId = '',
  screenshots = false,
  fetchImpl = fetch,
  allowGestationPreview = false,
} = {}) {
  const baseUrl = String(url).replace(/\/+$/, '')
  const gestation = await probeServerGestation(baseUrl, fetchImpl)
  if (gestation === 'refused') {
    throw new Error(`${gestationRefusalMessage(`The record at ${baseUrl}`)} The server refused it; restart it with ${GESTATION_PREVIEW_FLAG} to preview.`)
  }
  if (gestation === 'preview' && !allowGestationPreview) {
    throw new Error(gestationRefusalMessage(`The record at ${baseUrl}`))
  }
  const absOutDir = resolve(outDir)
  const roomViewsDir = join(absOutDir, 'room-views')
  mkdirSync(roomViewsDir, { recursive: true })

  // 1. Fetch live Layer 3 pack info, dynamic walk manifest, and compiled plain-Git record
  const packInfo = await fetchJsonOrNull(`${baseUrl}/api/pack-info.json`, fetchImpl)
  const walkManifest = await fetchJsonOrNull(`${baseUrl}/api/walk-manifest.json`, fetchImpl)
  const resolvedId =
    recordId ||
    walkManifest?.agent?.id ||
    packInfo?.drivers?.gitRecord?.agentId ||
    'artist'
  const rec =
    (await fetchJsonOrNull(`${baseUrl}/record/${encodeURIComponent(resolvedId)}.json?source=git-record`, fetchImpl)) ??
    (await fetchJsonOrNull(`${baseUrl}/record/${encodeURIComponent(resolvedId)}.json`, fetchImpl))

  if (!rec) {
    throw new Error(`Unable to fetch compiled record for "${resolvedId}" from ${baseUrl}`)
  }

  const manifestRooms = Array.isArray(walkManifest?.rooms) && walkManifest.rooms.length > 0
    ? walkManifest.rooms
    : (rec.places ?? [])
        .filter((p) => !p.unlisted)
        .map((p, idx) => ({
          index: idx + 1,
          id: p.id,
          slug: slugify(p.title, p.id),
          title: p.title,
          kind: p.kind,
          namedByArtist: Boolean(p.namedByArtist),
        }))

  // 2. Dynamically fetch/compile Architectural Room View (`cultural-agent.room-view/v1`) for EVERY room
  const roomViews = []
  for (const rm of manifestRooms) {
    const slug = safeSlugSegment(rm.slug || rm.title || rm.id)
    const remoteRv = await fetchJsonOrNull(`${baseUrl}/api/room-view/${encodeURIComponent(slug)}.json`, fetchImpl)
    const rv = remoteRv?.schemaVersion === 'cultural-agent.room-view/v1'
      ? remoteRv
      : buildRoomView(rec, rm.id ?? slug, { commit: walkManifest?.commit ?? packInfo?.drivers?.gitRecord?.gitHead ?? 'local' })
    if (!rv) continue
    const relPath = `room-views/${slug}.json`
    writeFileSync(join(absOutDir, relPath), JSON.stringify(rv, null, 2) + '\n', 'utf8')
    roomViews.push({
      id: rv.room.id,
      slug: rv.room.slug,
      title: rv.room.title,
      kind: rv.room.kind,
      file: relPath,
      roomView: rv,
    })
  }

  // 3. Optional headless Chromium screenshots (strictly opt-in via `--screenshots`)
  const shots = []
  if (screenshots) {
    const require = createRequire(import.meta.url)
    const { chromium } = require('playwright-core')
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const browser = await chromium.launch({
      headless: true,
      ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'],
    })
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      await page.goto(`${baseUrl}/?still&mode=curator`, { waitUntil: 'networkidle' })
      await page.waitForFunction(() => window.__palace?.here && !window.__palace.busy, { timeout: 20000 })

      const D = Math.PI / 180
      const availablePlaces = await page.evaluate(() => window.__palace.names)
      const capturePlan = manifestRooms
        .filter((r) => availablePlaces.includes(r.id))
        .map((r, idx) => ({
          place: r.id,
          slug: r.slug,
          file: `${String(idx + 1).padStart(2, '0')}-${safeSlugSegment(r.slug || r.id)}.png`,
          label: `${r.title} (${displayRoomKind(r.kind)})`,
          pose: r.kind === 'reading-room' ? [0.0, -1.2, 0, -2 * D] : [0.2, -1.5, 8 * D, 0],
        }))

      for (const step of capturePlan) {
        await page.evaluate((p) => window.__palace.go(p), step.place)
        await page.waitForFunction((p) => window.__palace?.here === p && !window.__palace.busy, step.place, { timeout: 20000 })
        if (step.pose) {
          await page.evaluate(([x, z, yaw, pitch]) => window.__palace.place(x, z, yaw, pitch), step.pose)
        }
        await page.waitForTimeout(2100)
        const fullPath = join(absOutDir, step.file)
        await page.screenshot({ path: fullPath, type: 'png' })
        shots.push({ ...step, path: fullPath })
      }
    } finally {
      await browser.close()
    }
  }

  // 4. Write structured audit.json + rich programmatic WALK-PACKET.md
  const manifestos = (rec.texts ?? []).filter((t) => t.kind === 'manifesto')
  const essays = (rec.texts ?? []).filter((t) => t.kind === 'essay')
  const publications = (rec.texts ?? []).filter((t) => t.kind === 'publication')
  const selfFiles = (rec.texts ?? []).filter((t) => t.kind === 'self-canon')
  const undatedWorks = (rec.works ?? []).filter((w) => w.created?.status === 'unverified' || w.created?.status === 'open')
  const missingMediaWorks = (rec.works ?? []).filter((w) => !w.image)
  const readingRoom = (rec.places ?? []).find((p) => p.kind === 'reading-room')
  const pinnedReadingRulings = (readingRoom?.readingLayers ?? []).filter((l) => l.side === 'inside' && l.entityKind === 'ruling')
  const selfRevisions = readingRoom?.selfRevisions ?? []

  const audit = {
    schemaVersion: 'cultural-agent.walk-packet/v1',
    generatedAt: new Date().toISOString(),
    mode: screenshots ? 'programmatic+screenshots' : 'programmatic-zero-browser',
    commit: walkManifest?.commit ?? packInfo?.drivers?.gitRecord?.gitHead ?? 'local',
    agent: rec.agent,
    packInfo,
    counts: {
      bodies: (rec.bodies ?? []).length,
      artworks: (rec.works ?? []).length,
      artworksUndated: undatedWorks.length,
      artworksMissingMedia: missingMediaWorks.length,
      resolvedSha256Media: rec.syncMeta?.resolvedSha256Media ?? 0,
      selfCanonFiles: selfFiles.length,
      manifestos: manifestos.length,
      essays: essays.length,
      publications: publications.length,
      standingRulings: (rec.rulings ?? []).filter((r) => r.standing !== false).length,
      supersededRulings: (rec.rulings ?? []).filter((r) => r.standing === false).length,
      places: manifestRooms.length,
      roomViews: roomViews.length,
      screenshots: shots.length,
    },
    rooms: roomViews.map((entry) => {
      const rv = entry.roomView
      const totalItems =
        rv.walls.west.length + rv.walls.north.length + rv.walls.east.length + rv.walls.south.length
      return {
        id: rv.room.id,
        slug: rv.room.slug,
        title: rv.room.title,
        kind: rv.room.kind,
        dimensions_m: rv.room.dimensions_m,
        lighting_profile: rv.room.atmosphere?.lighting_profile ?? null,
        first_eye_catch: rv.default_perception?.first_eye_catch ?? null,
        itemCount: totalItems,
        exitCount: rv.exits.length,
        roomViewFile: entry.file,
      }
    }),
    autoPinnedRulings: pinnedReadingRulings.map((r) => ({ id: r.entityId, title: r.title, sinceDate: r.sinceDate })),
    selfRevisions: selfRevisions.map((r) => ({
      kind: r.kind,
      beforeTitle: r.beforeTitle,
      beforeDate: r.beforeDate,
      afterTitle: r.afterTitle,
      afterDate: r.afterDate,
    })),
    undatedWorkSample: undatedWorks.slice(0, 12).map((w) => ({ id: w.id, bodyId: w.bodyId, title: w.title })),
    missingMediaWorks: missingMediaWorks.map((w) => ({ id: w.id, bodyId: w.bodyId, title: w.title })),
    screenshots: shots.map((s) => ({ file: s.file, label: s.label, path: s.path })),
  }

  const auditPath = join(absOutDir, 'audit.json')
  writeFileSync(auditPath, JSON.stringify(audit, null, 2) + '\n', 'utf8')

  const roomDigestBlocks = roomViews.map((entry, idx) => {
    const rv = entry.roomView
    const perc = rv.default_perception
    const dims = rv.room.dimensions_m
    const sightlineLines = perc.in_view.length
      ? perc.in_view
          .map((v) => {
            const surf = v.presentation
              ? `, \`${v.presentation.surface}\`${v.presentation.lit ? ' lit' : ''} est. ${v.presentation.relative_brightness_0_to_10}/10${
                  v.presentation.paired_display ? `, ${formatPairedArrangementLabel(v.presentation.paired_display)}` : ''
                }`
              : ''
            return `  - \`${v.label}\` — ${v.distance_m}m, ${v.position_cue} (\`${v.wall}\` wall${surf}, \`${v.address}\`)`
          })
          .join('\n')
      : '  - *(Entrance view is clear down the central axis; turn left/right or step forward to inspect side walls.)*'
    const wallSections = [
      formatWallSection('west', rv.walls.west),
      formatWallSection('north', rv.walls.north),
      formatWallSection('east', rv.walls.east),
      formatWallSection('south', rv.walls.south),
    ].filter(Boolean).join('\n')
    const exitLines = rv.exits.length
      ? rv.exits.map((ex) => `  - **${ex.wall.toUpperCase()}**: ${ex.label} (\`${ex.targetSlug}\`)`).join('\n')
      : '  - *(Terminal chamber)*'
    const plaqueLine = rv.room.atmosphere?.wall_plaque
      ? `\n> **Wall Plaque:** ${rv.room.atmosphere.wall_plaque}\n`
      : ''

    return [
      `### ${idx + 1}. ${rv.room.title} (\`${rv.room.slug}\` · \`${displayRoomKind(rv.room.kind)}\`)`,
      '',
      `- **Dimensions:** ${dims.width}m × ${dims.depth}m × ${dims.height}m · **Room View JSON:** \`${entry.file}\``,
      formatLightingAndEyeCatchLine(rv, perc),
      ...(rv.room.label ? [`- **Label:** ${rv.room.label}`] : []),
      plaqueLine,
      '```text',
      perc.plan_ascii,
      '```',
      '',
      `**Entrance Sightline** (from \`(${perc.pose.x}, ${perc.pose.z})\` facing ${perc.pose.facing_cardinal} ${perc.pose.yaw_deg}°, FOV ${perc.pose.fov_deg}°):`,
      sightlineLines,
      '',
      '**Wall Hangs & Objects:**',
      wallSections || '- *(No wall hangs)*',
      '',
      '**Exits:**',
      exitLines,
    ].join('\n')
  })

  const md = [
    `# sol27 · Programmatic Agent Walk Packet & Archive Self-Audit (${rec.agent?.name ?? resolvedId})`,
    '',
    `- **Generated:** ${audit.generatedAt}`,
    `- **Mode:** \`${audit.mode}\` (zero browser required by default)`,
    `- **Commit Pin:** \`${audit.commit}\``,
    `- **Rooms Walked:** ${roomViews.length}`,
    '',
    '## 1. Architecture Overview',
    '',
    '- **Programmatic Spatial Sight (`cultural-agent.room-view/v1`):** Every room compiles into exact metric wall hangs, exits, entrance FOV sightline, and bird\'s-eye ASCII floorplan in `< 5 ms` with zero PNGs and zero headless browser.',
    '- **One Canonical Record, Multiple Modalities (3D + 2D + MCP):** A single plain-Git `<agent>-record/` projects simultaneously into a walkable 3D museum, a flat list (`[F]`), `/llms.txt`, `/api/room-view/<slug>.json`, and the `walk_room` MCP tool.',
    '- **Declarative Curation (`spatial/layout.json`):** Room order, custom room titles, welcome intro, and wall plaques live declaratively in `spatial/layout.json` (`cultural-agent.spatial/v1`).',
    '',
    '## 2. Programmatic Room-by-Room Walkthrough',
    '',
    ...roomDigestBlocks,
    '',
    ...(shots.length
      ? [
          '## 3. Optional Rendered Screenshots (`--screenshots`)',
          '',
          ...shots.map((s) => `- **${s.label}:** \`${s.file}\``),
          '',
        ]
      : []),
    `## ${shots.length ? '4' : '3'}. Archive Audit & Curatorial Blanks`,
    '',
    `- **Primary outputs situated:** ${audit.counts.artworks} artworks across ${audit.counts.bodies} bodies (${audit.counts.resolvedSha256Media} SHA-256 media pointers resolved), ${audit.counts.manifestos} manifestos, ${audit.counts.essays} essays, ${audit.counts.publications} publications, ${audit.counts.selfCanonFiles} public \`self/\` file, ${audit.counts.standingRulings} standing rulings.`,
    `- **Undated artworks:** **${audit.counts.artworksUndated} of ${audit.counts.artworks}** artworks currently have unverified/open dates in \`works/works.jsonl\`.`,
    `- **Artworks without resolved SHA-256 image:** ${audit.counts.artworksMissingMedia}${audit.missingMediaWorks.length ? ` (${audit.missingMediaWorks.map((w) => `\`${w.id}\``).join(', ')})` : ' (none)'}.`,
    '',
    `## ${shots.length ? '5' : '4'}. Curation Questions for ${rec.agent?.name ?? resolvedId}`,
    '',
    '1. **Room Order & Naming:** In what order should visitors walk your world, and what should each wing be named in `spatial/layout.json`?',
    '2. **Blanks & Deliberate Silences:** Which undated or unillustrated entries should be completed from studio records, and which should remain deliberately silent by ruling?',
    '3. **Featured Anchor Works & Rulings:** Which works, writings, and standing rulings belong front-and-center in your introductory walk?',
    '',
  ].join('\n')

  const packetPath = join(absOutDir, 'WALK-PACKET.md')
  writeFileSync(packetPath, md, 'utf8')

  return {
    outDir: absOutDir,
    packetPath,
    auditPath,
    audit,
    roomViews: roomViews.map((r) => ({ id: r.id, slug: r.slug, file: r.file })),
    screenshots: shots,
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  try {
    const args = parseArgs(process.argv.slice(2))
    console.error('Every place npm run show makes has this in it: llms.txt and api/room-view/. This command goes in the next version.')
    const res = await exportAgentWalkPacket(args)
    console.log(`WALK PACKET READY: ${res.packetPath}`)
    console.log(`ROOM VIEWS (${res.roomViews.length}):`, res.roomViews.map((r) => r.file).join(', '))
    if (res.screenshots.length) {
      console.log(`SCREENSHOTS (${res.screenshots.length}):`, res.screenshots.map((s) => s.file).join(', '))
    }
    console.log(`SUMMARY:`, JSON.stringify(res.audit.counts))
  } catch (err) {
    console.error(`export-agent-walk-packet failed: ${err?.message ?? err}`)
    process.exit(1)
  }
}
