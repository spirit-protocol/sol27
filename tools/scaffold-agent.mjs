#!/usr/bin/env node
// sol27 Agent Record Scaffolder CLI (`npm run scaffold`).
//
// Scaffolds a complete, ready-to-boot plain-Git `<slug>-record/` directory with:
//   - agent.json, practice.json, CROSSING-MANIFEST.json, WILL.md
//   - self/page.md
//   - works/works.jsonl (2 starter artworks + 1 starter essay wired to real SHA-256 PNGs)
//   - cas/sha256/<p2>/<sha256>.png (pure Node zlib + CRC32 PNG encoder — zero external binaries)
//   - memory/exhibitions.json, relations/relations.jsonl, rulings/register.jsonl, claims/claims.jsonl
//   - spatial/layout.json (declarative cultural-agent.spatial/v1)
//   - Initializes `git init -b main` if `.git` does not exist yet.
//
// Usage:
//   node tools/scaffold-agent.mjs --id <slug> --name "<Display Name>" [--tagline "<Practice Summary>"] [--dir <outputDir>] [--skin vitrine|obsidian|monochrome|linen|slate]
//   node tools/scaffold-agent.mjs --seal <recordDir>
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'

const ALLOWED_SKINS = new Set(['vitrine', 'obsidian', 'monochrome', 'linen', 'slate'])
const GIT_SHA_RE = /^[a-f0-9]{40}$/i

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/**
 * Pure Node RGBA PNG encoder (zero external binaries).
 */
export function encodePngRgba(width, height, pixelFn) {
  const stride = width * 4 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride
    raw[rowOffset] = 0 // filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixelFn(x, y, width, height)
      const px = rowOffset + 1 + x * 4
      raw[px] = r & 0xff
      raw[px + 1] = g & 0xff
      raw[px + 2] = b & 0xff
      raw[px + 3] = a & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = deflateSync(raw, { level: 6 })
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function generateStudyPng(variant = 1, size = 256) {
  const buf = encodePngRgba(size, size, (x, y, w, h) => {
    const nx = x / (w - 1)
    const ny = y / (h - 1)
    const margin = Math.min(nx, 1 - nx, ny, 1 - ny)
    if (margin < 0.055) return [242, 240, 234, 255] // archival paper mat
    if (margin < 0.064) return [42, 41, 39, 255] // crisp inner rule

    if (variant === 1) {
      // Plate I: Architectural threshold study (monochrome tonal bands + luminous aperture)
      const dx = nx - 0.5
      const dy = ny - 0.48
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (Math.abs(dx) < 0.14 && ny > 0.24 && ny < 0.76) {
        const glow = Math.round(228 - Math.abs(ny - 0.5) * 90)
        return [glow, glow - 3, glow - 8, 255]
      }
      const tone = Math.max(22, Math.min(210, Math.round(44 + dist * 165 + Math.sin(ny * 24) * 6)))
      return [tone, tone, Math.max(20, tone - 3), 255]
    }

    // Plate II: Paired horizon & proportion grid
    const gridLine = (Math.abs((nx * 6) % 1) < 0.018) || (Math.abs((ny * 6) % 1) < 0.018)
    if (gridLine) return [68, 66, 62, 255]
    const upper = ny < 0.52
    const base = upper
      ? Math.round(212 - ny * 110)
      : Math.round(52 + (ny - 0.52) * 85)
    return [base, Math.max(24, base - 4), Math.max(22, base - 9), 255]
  })
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return { buf, sha256, bytes: buf.length, width: size, height: size, mime: 'image/png' }
}

function slugifyId(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '') || 'artist'
}

export function printUsage() {
  console.log(`Usage: node tools/scaffold-agent.mjs --id <slug> --name "<Display Name>" [options]
       node tools/scaffold-agent.mjs --seal <recordDir>

Scaffolds a complete, ready-to-boot plain-Git <slug>-record/ directory for sol27.

Options:
  --id <slug>              URL-safe artist or agent slug (e.g. "aria-studio")
  --name "<Display Name>"  Artist or cultural agent display name
  --tagline "<Summary>"    One-line practice summary (optional)
  --entity-type <type>     JSON-LD @type: Person | AutonomousAgent | SoftwareAgent | Collective | Organization
  --citation-base-url <u>  Optional base URL for citations, decoupled from agent.site
  --dir <outputDir>        Target directory (default: ./<slug>-record)
  --skin <skin>            Gallery skin: vitrine | obsidian | monochrome | linen | slate (default: vitrine)
  --with-sample            Include sample template works/exhibitions/rulings (every sample row tagged "sample": true)
  --seal <recordDir>       Recompute MANIFEST.json checksums and current Git HEAD SHA for an existing record
  -h, --help               Show this help message and exit
`)
}

export function parseArgs(argv) {
  const out = {
    id: '',
    name: '',
    tagline: '',
    entityType: '',
    citationBaseUrl: undefined,
    dir: '',
    skin: 'vitrine',
    withSample: false,
    seal: '',
    help: false,
  }
  const positionals = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--id' && argv[i + 1]) out.id = argv[++i]
    else if (a.startsWith('--id=')) out.id = a.slice(5)
    else if (a === '--name' && argv[i + 1]) out.name = argv[++i]
    else if (a.startsWith('--name=')) out.name = a.slice(7)
    else if (a === '--tagline' && argv[i + 1]) out.tagline = argv[++i]
    else if (a.startsWith('--tagline=')) out.tagline = a.slice(10)
    else if (a === '--entity-type' && argv[i + 1]) out.entityType = argv[++i].trim()
    else if (a.startsWith('--entity-type=')) out.entityType = a.slice(14).trim()
    else if (a === '--citation-base-url' && argv[i + 1]) out.citationBaseUrl = argv[++i].trim()
    else if (a.startsWith('--citation-base-url=')) out.citationBaseUrl = a.slice(20).trim()
    else if (a === '--with-sample' || a === '--sample') out.withSample = true
    else if ((a === '--dir' || a === '--out') && argv[i + 1]) out.dir = argv[++i]
    else if (a.startsWith('--dir=')) out.dir = a.slice(6)
    else if (a.startsWith('--out=')) out.dir = a.slice(6)
    else if (a === '--skin' && argv[i + 1]) out.skin = argv[++i].trim().toLowerCase()
    else if (a.startsWith('--skin=')) out.skin = a.slice(7).trim().toLowerCase()
    else if (a === '--seal' && argv[i + 1]) out.seal = argv[++i]
    else if (a.startsWith('--seal=')) out.seal = a.slice(7)
    else if (a === '--seal') out.seal = '.'
    else if (!a.startsWith('-')) positionals.push(a)
  }
  if (!out.id && positionals[0]) out.id = positionals[0]
  if (!out.name && positionals[1]) out.name = positionals[1]
  return out
}

function initGitRepoIfMissing(absDir) {
  if (existsSync(join(absDir, '.git'))) return false
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: absDir, stdio: 'ignore' })
    return true
  } catch {
    try {
      execFileSync('git', ['init'], { cwd: absDir, stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
}

function readGitHeadSha(absDir) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: absDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return GIT_SHA_RE.test(sha) ? sha.toLowerCase() : null
  } catch {
    return null
  }
}

function createInitialGitCommit(absDir) {
  try {
    execFileSync('git', ['add', '-A'], { cwd: absDir, stdio: 'ignore' })
    execFileSync(
      'git',
      [
        '-c', 'user.name=sol27',
        '-c', 'user.email=archive@sol27.local',
        'commit',
        '-m', 'chore: initial spirit-record/1.0 archive',
      ],
      { cwd: absDir, stdio: 'ignore' },
    )
    return readGitHeadSha(absDir)
  } catch {
    return readGitHeadSha(absDir)
  }
}

/**
 * Scaffold a complete plain-Git `<slug>-record/` directory on disk.
 */
export function scaffoldAgentRecord({
  id,
  name,
  tagline = '',
  entityType = '',
  citationBaseUrl = undefined,
  dir = '',
  skin = 'vitrine',
  withSample = false,
  imageSize = 256,
  today = new Date().toISOString().slice(0, 10),
} = {}) {
  const slug = slugifyId(id || name)
  const displayName = String(name || slug.toUpperCase()).trim()
  const rawSkin = String(skin ?? 'vitrine').trim().toLowerCase()
  if (!ALLOWED_SKINS.has(rawSkin)) {
    throw new Error(`Invalid --skin "${skin}". Allowed skins: ${[...ALLOWED_SKINS].join(', ')}`)
  }
  const chosenSkin = rawSkin
  const explicitTagline = String(tagline || '').trim()
  const practiceSummary = explicitTagline || (withSample ? `${displayName} — sample archive template.` : '')
  const absDir = resolve(dir || `${slug}-record`)
  const year = today.slice(0, 4)

  for (const sub of ['self', 'works', 'memory', 'relations', 'rulings', 'claims', 'spatial', 'cas/sha256']) {
    mkdirSync(join(absDir, sub), { recursive: true })
  }

  // 1. Optional sample PNG plates (only when --with-sample is explicitly requested)
  const casAssets = []
  let plate1 = null
  let plate2 = null
  if (withSample) {
    plate1 = generateStudyPng(1, imageSize)
    plate2 = generateStudyPng(2, imageSize)
    for (const [idx, plate] of [[1, plate1], [2, plate2]]) {
      const p2Dir = join(absDir, 'cas', 'sha256', plate.sha256.slice(0, 2))
      mkdirSync(p2Dir, { recursive: true })
      writeFileSync(join(p2Dir, `${plate.sha256}.png`), plate.buf)
      casAssets.push({ id: `${slug}-study-0${idx}`, sha256: plate.sha256, bytes: plate.bytes })
    }
  }

  // 2. Write self/page.md (empty structural header by default — never fabricates text in the artist's voice)
  const selfPageMd = withSample
    ? [
        `# ${displayName}`,
        '',
        '<!-- [SAMPLE] Replace with your own public artist statement. -->',
        ...(practiceSummary ? ['', practiceSummary] : []),
        '',
      ].join('\n')
    : `# ${displayName}\n`
  writeFileSync(join(absDir, 'self', 'page.md'), selfPageMd, 'utf8')
  const selfPageSha = createHash('sha256').update(selfPageMd, 'utf8').digest('hex')

  // 3. Write agent.json, practice.json, CROSSING-MANIFEST.json
  const agentJson = {
    schema: 'cultural-agent.agent/v1',
    agentId: slug,
    displayName,
    ...(practiceSummary ? { practiceSummary } : {}),
    ...(entityType ? { entityType } : {}),
    ...(citationBaseUrl !== undefined ? { citationBaseUrl } : {}),
    inceptionDate: today,
    skin: chosenSkin,
    maxWorksPerRoom: 16,
    ...(practiceSummary ? { welcomeIntro: practiceSummary } : {}),
  }
  writeFileSync(join(absDir, 'agent.json'), JSON.stringify(agentJson, null, 2) + '\n', 'utf8')

  const practiceJson = {
    schema: 'cultural-agent.practice/v1',
    ...(practiceSummary ? { tagline: practiceSummary } : {}),
    mediums: [],
    mediaHosts: [],
  }
  writeFileSync(join(absDir, 'practice.json'), JSON.stringify(practiceJson, null, 2) + '\n', 'utf8')

  const crossingManifest = {
    schema: 'cultural-agent.crossing/v1',
    agent: slug,
    crossed_at: today,
    self_files: {
      'self/page.md': {
        sha256: selfPageSha,
        bytes: Buffer.byteLength(selfPageMd, 'utf8'),
      },
    },
  }
  writeFileSync(join(absDir, 'CROSSING-MANIFEST.json'), JSON.stringify(crossingManifest, null, 2) + '\n', 'utf8')

  // 4. Write works/works.jsonl, memory/exhibitions.json, relations, rulings, claims
  if (withSample) {
    const workRows = [
      {
        id: `${slug}-study-01`,
        kind: 'artwork',
        modality: 'artwork',
        telling: 'public',
        written_by: 'steward',
        ratified: true,
        sample: true,
        body_id: 'sample-studies',
        body_title: 'Sample Studies [Template]',
        body_description: 'Sample gallery body generated by --with-sample; replace with your own works.',
        title: '[Sample] Threshold Study I',
        subtitle: 'Template plate 1',
        date: today,
        medium: 'Sample PNG template',
        dimensions: '40 × 40 cm',
        exhibitions: ['sample-study-room'],
        relations: ['rel-sample-steward'],
        assets: [
          {
            role: 'primary',
            sha256: plate1.sha256,
            mime: 'image/png',
            bytes: plate1.bytes,
            width: plate1.width,
            height: plate1.height,
            epistemic_source: 'born-digital',
          },
        ],
      },
      {
        id: `${slug}-study-02`,
        kind: 'artwork',
        modality: 'artwork',
        telling: 'public',
        written_by: 'steward',
        ratified: true,
        sample: true,
        body_id: 'sample-studies',
        body_title: 'Sample Studies [Template]',
        body_description: 'Sample gallery body generated by --with-sample; replace with your own works.',
        title: '[Sample] Proportion Grid II',
        subtitle: 'Template plate 2',
        date: today,
        medium: 'Sample PNG template',
        dimensions: '40 × 40 cm',
        exhibitions: ['sample-study-room'],
        relations: ['rel-sample-steward'],
        assets: [
          {
            role: 'primary',
            sha256: plate2.sha256,
            mime: 'image/png',
            bytes: plate2.bytes,
            width: plate2.width,
            height: plate2.height,
            epistemic_source: 'born-digital',
          },
        ],
      },
      {
        id: `${slug}-essay-01`,
        kind: 'essay',
        modality: 'writing',
        telling: 'public',
        written_by: 'steward',
        ratified: true,
        sample: true,
        title: '[Sample] Archival Structure Note',
        subtitle: 'Template writing entry',
        date: today,
        text: 'Sample template note generated with --with-sample. Delete or replace with your own writing.',
      },
    ]
    writeFileSync(
      join(absDir, 'works', 'works.jsonl'),
      workRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    )

    const exhibitionsJson = {
      EXHIBITIONS: [
        {
          id: 'sample-study-room',
          slug: 'sample-study-room',
          title: '[Sample] Study Room',
          role: 'solo',
          public: true,
          telling: 'public',
          sample: true,
          venue: 'Sample Gallery',
          city: 'Web',
          country: '',
          opens: today,
          dates: today,
          description: 'Sample exhibition entry generated by --with-sample.',
          onView: ['[Sample] Threshold Study I', '[Sample] Proportion Grid II'],
        },
      ],
    }
    writeFileSync(join(absDir, 'memory', 'exhibitions.json'), JSON.stringify(exhibitionsJson, null, 2) + '\n', 'utf8')

    const relationRow = {
      id: 'rel-sample-steward',
      entityType: 'institution',
      displayName: '[Sample] Archive Steward',
      role: 'Archival steward',
      roles: ['Archival steward'],
      works: [`${slug}-study-01`, `${slug}-study-02`],
      exhibitions: ['sample-study-room'],
      publicBio: 'Sample relation entry generated by --with-sample.',
      telling: 'public',
      written_by: 'steward',
      ratified: true,
      sample: true,
      status: 'active',
    }
    writeFileSync(join(absDir, 'relations', 'relations.jsonl'), JSON.stringify(relationRow) + '\n', 'utf8')

    const rulingRow = {
      id: 'ruling-sample-001',
      ref: '001',
      date: today,
      public: true,
      telling: 'public',
      standing: true,
      written_by: 'steward',
      ratified: true,
      sample: true,
      source: 'rulings/register.jsonl',
      fact: '[Sample] Replace with your own standing archival rulings.',
    }
    writeFileSync(join(absDir, 'rulings', 'register.jsonl'), JSON.stringify(rulingRow) + '\n', 'utf8')

    const claimRow = {
      claim_id: 'claim-sample-001',
      subject: slug,
      attribute: 'template_marker',
      value: 'Sample record created with --with-sample',
      status: 'settled',
      telling: 'public',
      author_kind: 'steward',
      sample: true,
      source: 'agent.json',
      ts_recorded: today,
    }
    writeFileSync(join(absDir, 'claims', 'claims.jsonl'), JSON.stringify(claimRow) + '\n', 'utf8')

    const spatialLayout = {
      schemaVersion: 'cultural-agent.spatial/v1',
      skin: chosenSkin,
      maxWorksPerRoom: 16,
      roomOrder: ['body-sample-studies', 'practice-hall', 'reading-room'],
      wingOrder: ['body-sample-studies', 'practice-hall', 'reading-room'],
      roomTitles: {
        'body-sample-studies': 'Sample Studies [Template]',
        'practice-hall': 'Writing',
        'reading-room': 'Self & Rulings',
      },
      ...(practiceSummary ? { welcomeIntro: practiceSummary } : {}),
    }
    writeFileSync(join(absDir, 'spatial', 'layout.json'), JSON.stringify(spatialLayout, null, 2) + '\n', 'utf8')
  } else {
    writeFileSync(join(absDir, 'works', 'works.jsonl'), '', 'utf8')
    writeFileSync(join(absDir, 'memory', 'exhibitions.json'), JSON.stringify({ EXHIBITIONS: [] }, null, 2) + '\n', 'utf8')
    writeFileSync(join(absDir, 'relations', 'relations.jsonl'), '', 'utf8')
    writeFileSync(join(absDir, 'rulings', 'register.jsonl'), '', 'utf8')
    writeFileSync(join(absDir, 'claims', 'claims.jsonl'), '', 'utf8')

    const spatialLayout = {
      schemaVersion: 'cultural-agent.spatial/v1',
      skin: chosenSkin,
      maxWorksPerRoom: 16,
      ...(practiceSummary ? { welcomeIntro: practiceSummary } : {}),
    }
    writeFileSync(join(absDir, 'spatial', 'layout.json'), JSON.stringify(spatialLayout, null, 2) + '\n', 'utf8')
  }

  // 7. Initialize Git repository (`git init -b main`) and create the initial commit
  const gitInitialized = initGitRepoIfMissing(absDir)
  const gitHead = createInitialGitCommit(absDir)

  // 8. Seal canonical `spirit-record/1.0` MANIFEST.json with the real 40-char Git commit SHA
  writeSpiritRecordManifest(absDir, { gitHead })

  return {
    recordDir: absDir,
    agentId: slug,
    displayName,
    tagline: practiceSummary,
    skin: chosenSkin,
    withSample: Boolean(withSample),
    gitInitialized,
    gitHead,
    casAssets,
  }
}

const MANIFEST_IGNORED = new Set(['.git', '.cache', '.DS_Store', 'node_modules', 'MANIFEST.json'])

function walkManifestFiles(dir, base = dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir).sort()) {
    if (MANIFEST_IGNORED.has(name)) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...walkManifestFiles(full, base))
    } else if (st.isFile()) {
      out.push(relative(base, full).split('\\').join('/'))
    }
  }
  return out
}

function readJsonlLines(filePath) {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

export function writeSpiritRecordManifest(recordDir, { gitHead = null } = {}) {
  const absDir = resolve(recordDir)
  const agentJsonPath = join(absDir, 'agent.json')
  const agent = existsSync(agentJsonPath) ? JSON.parse(readFileSync(agentJsonPath, 'utf8')) : {}
  const agentId = String(agent.agentId || agent.id || 'agent')
  const files = {}
  for (const rel of walkManifestFiles(absDir)) {
    files[rel] = createHash('sha256').update(readFileSync(join(absDir, rel))).digest('hex')
  }
  const works = readJsonlLines(join(absDir, 'works', 'works.jsonl'))
  const rulings = readJsonlLines(join(absDir, 'rulings', 'register.jsonl'))
  const claims = readJsonlLines(join(absDir, 'claims', 'claims.jsonl'))
  const relations = readJsonlLines(join(absDir, 'relations', 'relations.jsonl'))
  const resolvedHead = (typeof gitHead === 'string' && GIT_SHA_RE.test(gitHead.trim()))
    ? gitHead.trim().toLowerCase()
    : (readGitHeadSha(absDir) ?? 'uninitialized')

  const manifest = {
    format: 'spirit-record/1.0',
    agent_id: agentId,
    display_name: String(agent.displayName || agent.name || agentId),
    generated_at: new Date().toISOString(),
    git_head: resolvedHead,
    instance: {
      number: 1,
      description: 'New instance, thin. Not a continuation of any earlier instance. Speaks to no stranger until it passes a test.',
    },
    counts: {
      works: works.length,
      verbatim_work_files: 0,
      rulings: rulings.length,
      standing_rulings: rulings.filter((r) => r.standing !== false && r.status !== 'superseded' && r.status !== 'retired').length,
      superseded_rulings: rulings.filter((r) => r.status === 'superseded' || (r.standing === false && r.status !== 'retired')).length,
      retired_rulings: rulings.filter((r) => r.status === 'retired').length,
      claims: claims.length,
      active_claims: claims.filter((c) => c.status !== 'superseded' && c.status !== 'retracted').length,
      external_attestations: 0,
      sealed_people: 0,
      human_readings: 0,
      active_relations: relations.filter((r) => r.status !== 'superseded' && r.status !== 'retired').length,
    },
    works: [],
    files,
  }
  writeFileSync(join(absDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

export const scaffoldAgent = scaffoldAgentRecord

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printUsage()
    process.exit(0)
  }
  try {
    if (args.seal) {
      const targetDir = resolve(args.seal === '.' && args.dir ? args.dir : args.seal)
      if (!existsSync(targetDir)) {
        throw new Error(`Record directory not found: ${targetDir}`)
      }
      const mf = writeSpiritRecordManifest(targetDir)
      console.log(`PASS sealed ${join(targetDir, 'MANIFEST.json')} (agent=${mf.agent_id}, git_head=${mf.git_head}, files=${Object.keys(mf.files).length})`)
      process.exit(0)
    }
    if (!args.id && !args.name) {
      printUsage()
      process.exit(2)
    }
    const res = scaffoldAgentRecord({
      id: args.id || args.name,
      name: args.name || args.id,
      tagline: args.tagline,
      entityType: args.entityType,
      citationBaseUrl: args.citationBaseUrl,
      dir: args.dir,
      skin: args.skin,
      withSample: args.withSample,
    })
    const commitNote = res.gitHead ? `, commit=${res.gitHead.slice(0, 7)}` : ''
    console.log(`PASS scaffolded ${res.recordDir} (agent=${res.agentId}, skin=${res.skin}${commitNote}, cas=${res.casAssets.length} PNGs)`)
    console.log(`Next steps:\n  node record/validate.mjs --strict "${res.recordDir}"\n  node server.mjs --record-dir "${res.recordDir}"`)
  } catch (err) {
    console.error(`scaffold error: ${err?.message ?? err}`)
    process.exit(2)
  }
}
