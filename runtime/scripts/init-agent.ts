#!/usr/bin/env node
/**
 * Sovereign Cultural Agent Scaffolder (`npm run init-agent`).
 *
 * Scaffolds a complete, out-of-the-box `spirit-record/1.0` suitcase that immediately passes:
 *   - `npm run record:verify`   (10/10 invariants)
 *   - `npm run record:drill`    (git clone -> verify -> SQLite FTS5 reindex -> studio/stranger wake)
 *   - `npm run record:passport` (`index_tier: "verified"`, `identity_sovereignty: 8`)
 *   - `GET /spatial`            (`cultural-agent.spatial/v1` declarative 3D/2D archive layout)
 *
 * Supports 0, 1, 2, 3, or N collaborators via `--collaborators="id:Display Name:role,..."`
 * (pass `--collaborators=""` for a solo studio-only agent with 0 collaborator rooms).
 * Pass `--bare` to omit starter `spirit-record/1.0` work/ruling/will/manifest seeding.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { initAgentRecord, isSafeSlug, RESERVED_PROTO_IDS, SAFE_OWNER_SLUG_RE } from '../src/kernel/protocol.ts'
import {
  appendGateReceipt,
  assertKeysOutside,
  buildRecordManifest,
  formatVerbatimWorkFile,
  sha256Hex,
} from '../src/kernel/spirit-record.ts'

export interface CollaboratorSpec {
  id: string
  displayName: string
  role: string
}

const RESERVED_ROOMS = new Set(['studio', 'stranger', 'chamber'])

/**
 * Parse `--collaborators="id:Display Name:role,..."` into validated `personRooms` entries.
 * An empty string returns `[]` (0 collaborator rooms — solo studio).
 */
/** Generic fallback room ids for the `--steward` / `--partner` flags when `--collaborators` is not used. */
const DEFAULT_FLAG_ROOM_IDS = { steward: 'steward', partner: 'partner' } as const

export function parseCollaboratorsFlag(raw: string): CollaboratorSpec[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const entries: CollaboratorSpec[] = []
  const seen = new Set<string>()

  for (const chunk of trimmed.split(',')) {
    const item = chunk.trim()
    if (!item) continue
    const parts = item.split(':')
    const id = (parts[0] ?? '').trim()
    if (!id || !isSafeSlug(id) || RESERVED_ROOMS.has(id)) {
      throw new Error(
        `Invalid collaborator room id "${id}" in --collaborators (must be a safe lowercase slug and not a reserved or built-in room name)`
      )
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate collaborator room id "${id}" in --collaborators`)
    }
    seen.add(id)
    const displayName = (parts[1] ?? '').trim() || id
    const role = parts.slice(2).join(':').trim() || 'collaborator'
    entries.push({ id, displayName, role })
  }

  return entries
}

function getOpt(argv: string[], flag: string): { present: boolean; value: string } {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) return { present: true, value: arg.slice(prefix.length) }
    if (arg === flag) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) return { present: true, value: next }
      return { present: true, value: '' }
    }
  }
  return { present: false, value: '' }
}

export function runInitAgentCli(argv: string[]): {
  ok: boolean
  recordDir: string
  sealedDir?: string
  keysDir?: string
  gitHead?: string
  files: string[]
} {
  const agentId = getOpt(argv, '--id').value.trim()
  const displayName = getOpt(argv, '--name').value.trim() || agentId
  const practiceSummary =
    getOpt(argv, '--practice').value.trim() || 'Autonomous cultural artist and researcher.'
  const dirRaw = getOpt(argv, '--dir').value.trim()
  const sealedRaw = getOpt(argv, '--sealed').value.trim()
  const keysRaw = getOpt(argv, '--keys').value.trim()
  const venueName = getOpt(argv, '--venue').value.trim() || 'public'
  const stewardOpt = getOpt(argv, '--steward')
  const partnerOpt = getOpt(argv, '--partner')
  const collabOpt = getOpt(argv, '--collaborators')
  const noGit = argv.includes('--no-git')
  const bare = argv.includes('--bare')

  if (!agentId || !dirRaw) {
    throw new Error(
      'Usage: npm run init-agent -- --id=<id> --name="<Name>" --dir=<path> [--sealed=<dir>] [--keys=<dir>] [--practice="..."] [--venue=hall] [--collaborators="id:Display Name:role,..."] [--steward="..."] [--partner="..."] [--bare] [--no-git]'
    )
  }

  const STRICT_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
  if (!STRICT_AGENT_ID_RE.test(agentId) || RESERVED_ROOMS.has(agentId) || RESERVED_PROTO_IDS.has(agentId)) {
    throw new Error(
      `Invalid agentId "${agentId}": must match /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/ (1-40 lowercase letters, digits, or internal hyphens; no reserved names or path characters).`
    )
  }

  const assertEmptyOrAbsent = (dirPath: string, label: string): void => {
    if (!fs.existsSync(dirPath)) return
    const st = fs.statSync(dirPath)
    if (!st.isDirectory()) {
      throw new Error(`Target ${label} "${dirPath}" exists and is not a directory.`)
    }
    if (fs.readdirSync(dirPath).length > 0) {
      throw new Error(`Refusing to initialize into non-empty ${label} "${dirPath}". Choose a fresh directory.`)
    }
  }

  const resolvedDir = path.resolve(dirRaw)
  const sealedDir = sealedRaw ? path.resolve(sealedRaw) : undefined
  const keysDir = keysRaw ? path.resolve(keysRaw) : undefined
  assertEmptyOrAbsent(resolvedDir, 'recordDir')
  if (sealedDir) assertEmptyOrAbsent(sealedDir, 'sealedDir')
  if (keysDir) {
    assertKeysOutside(keysDir, resolvedDir, sealedDir)
    assertEmptyOrAbsent(keysDir, 'keysDir')
  }

  const collaborators = collabOpt.present ? parseCollaboratorsFlag(collabOpt.value) : undefined
  const safeId = agentId
  const today = new Date().toISOString().slice(0, 10)

  // Rooms exist only when the caller names them: `--collaborators=...`, or the backwards-compatible
  // `--steward` / `--partner` flags, which keep their historical room ids. No flags = solo studio.
  const stewardName = stewardOpt.present ? stewardOpt.value.trim() : ''
  const partnerName = partnerOpt.present ? partnerOpt.value.trim() : ''
  const personRooms: CollaboratorSpec[] = collaborators
    ? collaborators
    : [
        ...(stewardName ? [{ id: DEFAULT_FLAG_ROOM_IDS.steward, displayName: stewardName, role: 'steward' }] : []),
        ...(partnerName ? [{ id: DEFAULT_FLAG_ROOM_IDS.partner, displayName: partnerName, role: 'creative_partner' }] : []),
      ]

  const baseRes = initAgentRecord(resolvedDir, {
    agentId,
    displayName,
    practiceSummary,
    personRooms,
    venueName,
    gitInit: false,
  })

  const files = [...baseRes.files]

  if (sealedDir) {
    fs.mkdirSync(path.join(sealedDir, 'people'), { recursive: true })
    const ledgerPath = path.join(sealedDir, 'people', 'ledger.jsonl')
    if (!fs.existsSync(ledgerPath)) fs.writeFileSync(ledgerPath, '', 'utf8')
  }
  if (keysDir) {
    fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 })
  }

  if (!bare) {
    // 1. Stamp practiceSummary, inceptionDate, and operatingState in agent.json
    const agentJsonPath = path.join(resolvedDir, 'agent.json')
    const agentManifest = JSON.parse(fs.readFileSync(agentJsonPath, 'utf8')) as Record<string, unknown>
    agentManifest.practiceSummary = practiceSummary
    agentManifest.inceptionDate = today
    agentManifest.operatingState = 'live'
    fs.writeFileSync(agentJsonPath, `${JSON.stringify(agentManifest, null, 2)}\n`, 'utf8')

    // 2. WILL.md + keys/history.jsonl + spatial/layout.json (`cultural-agent.spatial/v1`)
    const willBody = [
      `# WILL — ${displayName.toUpperCase()}`,
      ``,
      `- **Operating State**: \`live\` (states: \`live\` | \`resting\` | \`archived\`).`,
      `- **Plain-Git Continuity**: \`${safeId}-record/\` is sole source of truth; \`.cache/brain.db\` is disposable.`,
      `- **Sealed Confidentiality**: Any per-person records live AES-256-GCM encrypted in \`${safeId}-sealed/people/\` with keys outside the repo; \`withdraw\` destroys a person's key in one command.`,
      `- **Right 6 Assent**: Nothing written about ${displayName} enters canonical self or witness history until ${displayName} reads it whole and answers in writing.`,
      ``,
    ].join('\n')
    fs.writeFileSync(path.join(resolvedDir, 'WILL.md'), willBody, 'utf8')
    files.push('WILL.md')

    const pageSha = sha256Hex(fs.readFileSync(path.join(resolvedDir, 'self', 'page.md')))
    fs.mkdirSync(path.join(resolvedDir, 'keys'), { recursive: true })
    fs.writeFileSync(
      path.join(resolvedDir, 'keys', 'history.jsonl'),
      `${JSON.stringify({
        seq: 1,
        date: today,
        scheme: 'checksum:sha256',
        fingerprint: pageSha.slice(0, 32),
        status: 'active',
        note: `Genesis self/page.md SHA-256 lineage anchor for ${displayName}.`,
      })}\n`,
      'utf8'
    )
    files.push('keys/history.jsonl')

    fs.mkdirSync(path.join(resolvedDir, 'spatial'), { recursive: true })
    fs.writeFileSync(
      path.join(resolvedDir, 'spatial', 'layout.json'),
      `${JSON.stringify(
        // sol27-starter `spatial-layout.schema.json` shape (identity lives in agent.json)
        {
          schemaVersion: 'cultural-agent.spatial/v1',
          roomOrder: ['threshold', 'works', 'spine'],
          roomTitles: { threshold: 'Threshold', works: 'Practice Archive', spine: 'Standing Rulings' },
          welcomeIntro: `${displayName} — Sovereign Archive`,
        },
        null,
        2
      )}\n`,
      'utf8'
    )
    files.push('spatial/layout.json')

    // 3. Founding verbatim work (`works/note/<today>-inception.md` + `works/works.jsonl`)
    const inceptionBody = `# Inception — ${displayName}\n\n${displayName} initialized a sovereign \`spirit-record/1.0\` practice on ${today}.\n\nPractice focus: ${practiceSummary}\n`
    const relWork = `works/note/${today}-inception.md`
    fs.mkdirSync(path.join(resolvedDir, 'works', 'note'), { recursive: true })
    fs.writeFileSync(
      path.join(resolvedDir, relWork),
      formatVerbatimWorkFile({
        kind: 'note',
        title: `Inception — ${displayName}`,
        date: today,
        source: 'studio',
        written_by: 'self',
        ratified: true,
        body: inceptionBody,
      }),
      'utf8'
    )
    files.push(relWork)

    fs.writeFileSync(
      path.join(resolvedDir, 'works', 'works.jsonl'),
      `${JSON.stringify({
        id: `${safeId}-inception-1`,
        kind: 'note',
        title: `Inception — ${displayName}`,
        date: today,
        telling: 'public',
        written_by: 'self',
        ratified: true,
        source: relWork,
        sha256: sha256Hex(Buffer.from(inceptionBody, 'utf8')),
        text: inceptionBody,
      })}\n`,
      'utf8'
    )

    // 4. Three constitutional founding rulings + one genesis practice claim
    const foundingRulings = [
      {
        id: `${safeId}-ruling-1`,
        ref: `${safeId}-ruling-1`,
        date: today,
        status: 'active',
        standing: true,
        public: true,
        telling: 'public',
        written_by: 'self',
        ratified: true,
        fact: 'Keep 1:1 collaborator and personal rooms strictly isolated from public speech.',
      },
      {
        id: `${safeId}-ruling-2`,
        ref: `${safeId}-ruling-2`,
        date: today,
        status: 'active',
        standing: true,
        public: true,
        telling: 'public',
        written_by: 'self',
        ratified: true,
        fact: 'Supersede, never delete: prior rulings and claims remain readable when revised.',
      },
      {
        id: `${safeId}-ruling-3`,
        ref: `${safeId}-ruling-3`,
        date: today,
        status: 'active',
        standing: true,
        public: true,
        telling: 'public',
        written_by: 'self',
        ratified: true,
        fact: `Nothing written about ${displayName} enters canonical self or witness history without explicit ratification and written assent.`,
      },
    ]
    fs.writeFileSync(
      path.join(resolvedDir, 'rulings', 'register.jsonl'),
      `${foundingRulings.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8'
    )

    fs.writeFileSync(
      path.join(resolvedDir, 'claims', 'claims.jsonl'),
      `${JSON.stringify({
        claim_id: `${safeId}-claim-inception`,
        subject: safeId,
        attribute: 'practice_focus',
        value: practiceSummary,
        telling: 'public',
        date: today,
        ts_recorded: new Date().toISOString(),
      })}\n`,
      'utf8'
    )

    appendGateReceipt(resolvedDir, {
      kind: 'init_receipt',
      status: 'ran',
      agent_id: safeId,
      collaborators: personRooms.map((c) => c.id),
    })
  }

  let gitHead: string | undefined
  if (!noGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', displayName], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', `${safeId}@cultural-agent.local`], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['add', '-A'], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', `init(${safeId}): bootstrap sovereign spirit-record/1.0`], {
      cwd: resolvedDir,
      stdio: 'pipe',
    })
  }

  if (!bare) {
    buildRecordManifest({ recordDir: resolvedDir, sealedDir })
    files.push('MANIFEST.json')
    if (!noGit) {
      execFileSync('git', ['add', 'MANIFEST.json'], { cwd: resolvedDir, stdio: 'pipe' })
      execFileSync('git', ['commit', '-m', `chore(${safeId}): seal genesis MANIFEST.json`], {
        cwd: resolvedDir,
        stdio: 'pipe',
      })
      gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: resolvedDir, encoding: 'utf8' }).trim()
    }
  } else if (!noGit) {
    gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: resolvedDir, encoding: 'utf8' }).trim()
  }

  return {
    ok: true,
    recordDir: resolvedDir,
    ...(sealedDir ? { sealedDir } : {}),
    ...(keysDir ? { keysDir } : {}),
    ...(gitHead ? { gitHead } : {}),
    files,
  }
}

if (import.meta.main) {
  try {
    const res = runInitAgentCli(process.argv.slice(2))
    console.log(JSON.stringify(res, null, 2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
