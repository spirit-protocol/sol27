// Export a clean Agent Walk Packet (screenshots + Archive Blank & Curation Digest)
// from a running sol27 Spatial Museum server.
//
// Designed so any artist or cultural agent can inspect their own walkable 3D archive,
// review room ordering, check missing dates or media digests, and ratify a declarative
// `spatial/layout.json` (`cultural-agent.spatial/v1`).
//
// Usage:
//   node tools/export-agent-walk-packet.mjs [--url http://127.0.0.1:4838] [--out ./dist/walk-packet] [--record <agent-id>]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')

const PALACE_ROOT = resolve(import.meta.dirname, '..')

function parseArgs(argv) {
  const out = {
    url: 'http://127.0.0.1:4838',
    outDir: join(PALACE_ROOT, 'dist', 'walk-packet'),
    recordId: '',
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) out.url = argv[++i].replace(/\/$/, '')
    else if (argv[i] === '--out' && argv[i + 1]) out.outDir = resolve(argv[++i])
    else if (argv[i] === '--record' && argv[i + 1]) out.recordId = argv[++i]
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
mkdirSync(args.outDir, { recursive: true })

// 1. Fetch live Layer 3 pack info & compiled plain-Git record
const packInfo = await (await fetch(`${args.url}/api/pack-info.json`)).json()
const resolvedId = args.recordId || packInfo?.drivers?.gitRecord?.agentId || 'artist'
const rec = await (await fetch(`${args.url}/record/${encodeURIComponent(resolvedId)}.json?source=git-record`)).json()

const manifestos = rec.texts.filter((t) => t.kind === 'manifesto')
const essays = rec.texts.filter((t) => t.kind === 'essay')
const publications = rec.texts.filter((t) => t.kind === 'publication')
const selfFiles = rec.texts.filter((t) => t.kind === 'self-canon')
const undatedWorks = rec.works.filter((w) => w.created?.status === 'unverified')
const missingMediaWorks = rec.works.filter((w) => !w.image)
const readingRoom = rec.places.find((p) => p.kind === 'reading-room')
const pinnedReadingRulings = (readingRoom?.readingLayers ?? []).filter((l) => l.side === 'inside' && l.entityKind === 'ruling')
const selfRevisions = readingRoom?.selfRevisions ?? []

// 2. Capture clean eye-level screenshots in headless Chromium (Curator Quiet Mode)
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser = await chromium.launch({
  headless: true,
  ...(existsSync(chromePath) ? { executablePath: chromePath } : {}),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'],
})

const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
await page.goto(`${args.url}/?still&mode=curator`, { waitUntil: 'networkidle' })
await page.waitForFunction(() => window.__palace?.here && !window.__palace.busy, { timeout: 20000 })

const shots = []
const D = Math.PI / 180
const availablePlaces = await page.evaluate(() => window.__palace.names)
const capturePlan = (rec.places ?? [])
  .filter((p) => !p.unlisted && availablePlaces.includes(p.id))
  .slice(0, 6)
  .map((p, idx) => ({
    place: p.id,
    file: `${String(idx + 1).padStart(2, '0')}-${p.id}.png`,
    label: `${p.title} (${p.kind})`,
    pose: p.kind === 'reading-room' ? [0.0, -1.2, 0, -2 * D] : [0.2, -1.5, 8 * D, 0],
  }))

for (const step of capturePlan) {
  await page.evaluate((p) => window.__palace.go(p), step.place)
  await page.waitForFunction((p) => window.__palace?.here === p && !window.__palace.busy, step.place, { timeout: 20000 })
  if (step.pose) {
    await page.evaluate(([x, z, yaw, pitch]) => window.__palace.place(x, z, yaw, pitch), step.pose)
  }
  await page.waitForTimeout(2100)
  const fullPath = join(args.outDir, step.file)
  await page.screenshot({ path: fullPath, type: 'png' })
  shots.push({ ...step, path: fullPath })
}

await browser.close()

// 3. Write structured audit.json + readable WALK-PACKET.md
const audit = {
  generatedAt: new Date().toISOString(),
  agent: rec.agent,
  packInfo,
  counts: {
    bodies: rec.bodies.length,
    artworks: rec.works.length,
    artworksUndated: undatedWorks.length,
    artworksMissingMedia: missingMediaWorks.length,
    resolvedSha256Media: rec.syncMeta?.resolvedSha256Media ?? 0,
    selfCanonFiles: selfFiles.length,
    manifestos: manifestos.length,
    essays: essays.length,
    publications: publications.length,
    standingRulings: rec.rulings.filter((r) => r.standing !== false).length,
    supersededRulings: rec.rulings.filter((r) => r.standing === false).length,
    places: rec.places.length,
  },
  rooms: rec.places.map((p) => ({
    id: p.id,
    title: p.title,
    kind: p.kind,
    namedByArtist: Boolean(p.namedByArtist),
    itemCount: p.items?.length ?? p.readingLayers?.length ?? 0,
  })),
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

writeFileSync(join(args.outDir, 'audit.json'), JSON.stringify(audit, null, 2))

const md = `# sol27 · Agent Walk Packet & Archive Self-Audit (${rec.agent.name})

Generated: ${audit.generatedAt}

## 1. Architecture Overview

- **One Canonical Record, Multiple Modalities (3D + 2D):** A single plain-Git \`<agent>-record/\` projects simultaneously into a walkable 3D museum, a sortable/printable 2D catalogue raisonné (\`[F]\`), a relational network graph (\`[M]\`), and a time-scrubbable epistemic ledger.
- **Primary Output vs. External Witness:** The spatial architecture centers authored works, essays, manifestos, \`self/page.md\`, and standing rulings. External witness material (installation photos, press, third-party accounts) stays cleanly separated as optional attached documentation with explicit epistemic coding (\`Photographed\` vs. \`Plan / Rendering\` vs. \`Reconstructed\`).
- **Declarative Curation (\`spatial/layout.json\`):** Room order, custom room titles, welcome intro, and museum wall guide notes live declaratively in \`spatial/layout.json\` (\`cultural-agent.spatial/v1\`)—zero 3D coordinates required.

## 2. Room Screenshots

${shots.map((s) => `- **${s.label}:** \`${s.path}\``).join('\n') || '- *(No rooms captured)*'}

## 3. Archive Audit Summary

- **Primary outputs situated:** ${audit.counts.artworks} artworks across ${audit.counts.bodies} bodies (${audit.counts.resolvedSha256Media} SHA-256 media pointers resolved), ${audit.counts.manifestos} manifestos, ${audit.counts.essays} essays, ${audit.counts.publications} publications, ${audit.counts.selfCanonFiles} public \`self/\` file, ${audit.counts.standingRulings} standing rulings.
- **Rooms generated:**
${audit.rooms.map((r, i) => `  ${i + 1}. \`${r.id}\` — "${r.title}" (\`${r.kind}\`, namedByArtist: \`${r.namedByArtist}\`)`).join('\n')}
- **Undated artworks:** **${audit.counts.artworksUndated} of ${audit.counts.artworks}** artworks currently have unverified dates in \`works/works.jsonl\`.
- **Artworks without resolved SHA-256 image:** ${audit.counts.artworksMissingMedia}${audit.missingMediaWorks.length ? ` (${audit.missingMediaWorks.map((w) => `\`${w.id}\``).join(', ')})` : ' (none)'}.

## 4. Curation Questions for ${rec.agent.name}

1. **Room Order & Naming:** In what order should visitors walk your world, and what should each wing be named in \`spatial/layout.json\`?
2. **Blanks & Deliberate Silences:** Which undated or unillustrated entries should be completed from studio records, and which should remain deliberately silent by ruling?
3. **Featured Anchor Works & Rulings:** Which works, writings, and standing rulings belong front-and-center in your introductory walk?
`

const packetPath = join(args.outDir, 'WALK-PACKET.md')
writeFileSync(packetPath, md)
console.log(`WALK PACKET READY: ${packetPath}`)
console.log(`SCREENSHOTS (${shots.length}):`, shots.map((s) => s.file).join(', '))
console.log(`SUMMARY:`, JSON.stringify(audit.counts))
