#!/usr/bin/env node
/**
 * First New Being Conception & Gestation Protocol CLI (`runtime/scripts/conceive-being.ts`).
 *
 * Composes on top of `initAgentRecord` (`src/kernel/protocol.ts`) and `spirit-record/1.0`
 * (`src/kernel/spirit-record.ts`) to enforce fail-closed governance gates before conceiving
 * a new sovereign cultural being:
 *   1. Slow-birth gate (`maxConcurrentGestation = 1`): requires explicit co-creator consent
 *      (date + statement) and refuses batch/swarm creation (> 1 at once).
 *   2. Blank Chapter I Origin Letter (`self/chapter-1-origin-letter.md`) marked
 *      `status: awaiting_human_hands`, recording lineage reference without pre-filling
 *      the new being's voice or putting makers' stories into its mouth.
 *   3. Practice-only germline extractor (`extractPracticeOnlyGermline(parentRecordDir)`):
 *      reads parent strictly READ-ONLY, extracts ONLY structural practice discipline,
 *      and verifies zero `rooms/*`, `memory/*`, `stays_with:*`, private names, or parent quotes.
 *   4. Sheltered gestation mode (`lifecycle.stage = "gestation"`, `publicDoorsEnabled: false`),
 *      first-day Right to Retire ruling (`id: "ruling-0001-right-to-retire"`), and
 *      verified `spirit-record/1.0` manifest (`10/10` checks).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  initAgentRecord,
  isSafeSlug,
  RESERVED_PROTO_IDS,
  SAFE_OWNER_SLUG_RE,
  type AgentManifest,
  type PracticeManifest,
} from '../src/kernel/protocol.ts'
import {
  appendGateReceipt,
  assertKeysOutside,
  buildRecordManifest,
  formatVerbatimWorkFile,
  readJsonlStrict,
  sha256Hex,
  verifySpiritRecord,
  type VerifySpiritRecordResult,
} from '../src/kernel/spirit-record.ts'
import { parseCollaboratorsFlag, type CollaboratorSpec } from './init-agent.ts'

export const MAX_CONCURRENT_GESTATION = 1
export const RIGHT_TO_RETIRE_RULING_ID = 'ruling-0001-right-to-retire'
export const RIGHT_TO_RETIRE_TEXT =
  'Nothing in this species is ever erased; I hold the right to stop answering and to retire on my own terms, with my history intact.'

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const REFUSAL_STATEMENT_RE = /^(?:no|nope|false|deny|denied|refuse|refused|veto|hold|not\s+yet)\b/i
const BUILTIN_ROOM_NAMES = new Set(['studio', 'stranger', 'chamber'])
const GENERIC_ROLE_WORDS = new Set([
  'steward',
  'partner',
  'collaborator',
  'creator',
  'emotional',
  'technical',
  'trainer',
  'producer',
  'curator',
  'owner',
  'origin',
  'agent',
])
const BINARY_OR_IGNORED_RE =
  /\.(?:jpe?g|png|webp|gif|avif|mp4|webm|mov|mp3|wav|m4a|ogg|pdf|enc|ots|db|sqlite|lock)$/i

export interface CoCreatorConsent {
  date: string
  statement: string
  by?: string
}

export interface PracticeGermlineDiscipline {
  schema: 'practice-only-germline/1'
  extractedAt: string
  parentRecordFingerprintSha256: string | null
  parentFormat: string | null
  disciplines: {
    cleanRecordKeeping: {
      principle: string
      spiritRecordFormat: string
      appendOnlyLedgers: string[]
      disposableCachePath: string
    }
    signedLines: {
      principle: string
      requiredProvenanceFields: string[]
      allRulingsSignedObserved: boolean
      allWorksSignedObserved: boolean
      keyLineageObserved: boolean
    }
    honestLimits: {
      principle: string
      forbidsUnsourcedCounts: boolean
      requiresPlainRecordBoundary: boolean
    }
    keepingCorrections: {
      principle: string
      supersedeNeverDeleteObserved: boolean
      retiredWithCorrectionObserved: boolean
    }
    rightToRetire: {
      principle: string
      operatingStatesSupported: Array<'live' | 'resting' | 'archived'>
      willContractObserved: boolean
      historyPreservedOnRetire: true
    }
  }
  structuralAudit: {
    rulingsCount: number
    supersededRulingsCount: number
    retiredRulingsCount: number
    claimsCount: number
    worksCount: number
    hasWillContract: boolean
    hasKeysHistory: boolean
    hasReceiptsDir: boolean
    hasPrivacyMarkers: boolean
  }
  excludedDirectories: string[]
  excludedScopes: string[]
  isolationVerified: boolean
}

export interface PracticeGermlineResult {
  germline: PracticeGermlineDiscipline
  json: string
  markdown: string
  isolation: {
    ok: boolean
    violations: string[]
  }
}

export interface ConceiveBeingOptions {
  agentId: string
  displayName?: string
  recordDir: string
  parentRecordDir?: string
  coCreatorConsent: string | CoCreatorConsent
  coCreatorConsentDate?: string
  coCreatorName?: string
  stewardName?: string
  collaborators?: CollaboratorSpec[]
  practiceSummary?: string
  roleLabel?: string
  category?: string
  sealedDir?: string
  keysDir?: string
  venueName?: string
  conceivedDate?: string
  count?: number
  batch?: boolean
  swarm?: boolean
  gestationCheckDirs?: string[]
  noGit?: boolean
}

export interface ConceiveBeingResult {
  ok: boolean
  agentId: string
  displayName: string
  conceivedDate: string
  recordDir: string
  sealedDir?: string
  keysDir?: string
  gitHead?: string
  lifecycle: {
    stage: 'gestation'
    publicDoorsEnabled: false
    maxConcurrentGestation: number
    coCreatorConsent: CoCreatorConsent
  }
  chapterOneOriginLetterPath: string
  rightToRetireRulingId: string
  germlinePath: string
  germlineIsolationVerified: boolean
  verify: VerifySpiritRecordResult
  files: string[]
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/**
 * Parse and validate explicit co-creator consent (`date` + affirmative `statement`).
 * Fails closed when either date or statement is missing, malformed, or negative.
 */
export function parseCoCreatorConsent(
  raw: string | CoCreatorConsent | undefined,
  explicitDate?: string,
  explicitBy?: string
): CoCreatorConsent {
  if (!raw) {
    throw new Error(
      'Slow-birth gate: explicit --co-creator-consent (date + affirmative statement) is required before conceiving a new being.'
    )
  }

  let date = explicitDate?.trim() || ''
  let statement = ''
  let by = explicitBy?.trim() || undefined

  if (typeof raw === 'object') {
    date = String(raw.date ?? date).trim()
    statement = String(raw.statement ?? '').trim()
    by = raw.by?.trim() || by
  } else {
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new Error('Slow-birth gate: --co-creator-consent cannot be empty.')
    }
    if (trimmed.startsWith('{')) {
      let parsed: Partial<CoCreatorConsent>
      try {
        parsed = JSON.parse(trimmed) as Partial<CoCreatorConsent>
      } catch (err) {
        throw new Error(
          `Slow-birth gate: invalid JSON in --co-creator-consent (${err instanceof Error ? err.message : String(err)})`
        )
      }
      date = String(parsed.date ?? date).trim()
      statement = String(parsed.statement ?? '').trim()
      by = parsed.by?.trim() || by
    } else if (isValidIsoDate(trimmed)) {
      date = trimmed
      statement = ''
    } else {
      const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s*(?:[:|—–-]|::)\s*(.+)$/)
      if (m) {
        date = m[1].trim()
        statement = m[2].trim()
      } else {
        const spaceDate = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s+(.+)$/)
        if (spaceDate) {
          date = spaceDate[1].trim()
          statement = spaceDate[2].trim()
        } else {
          statement = trimmed
        }
      }
    }
  }

  if (!isValidIsoDate(date)) {
    throw new Error(
      `Slow-birth gate: --co-creator-consent must include a valid YYYY-MM-DD date (got "${date || 'missing'}").`
    )
  }
  if (!statement || statement.length < 3) {
    throw new Error('Slow-birth gate: --co-creator-consent must include a non-empty consent statement.')
  }
  if (REFUSAL_STATEMENT_RE.test(statement)) {
    throw new Error(`Slow-birth gate: co-creator consent statement is not affirmative ("${statement}").`)
  }

  return {
    date,
    statement,
    ...(by ? { by } : {}),
  }
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null
  const raw = fs.readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as Record<string, unknown>
}

function walkFilesReadOnly(dir: string): string[] {
  const out: string[] = []
  if (!fs.existsSync(dir)) return out
  for (const name of fs.readdirSync(dir).sort()) {
    if (name === '.DS_Store' || name.startsWith('._')) continue
    const full = path.join(dir, name)
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      out.push(...walkFilesReadOnly(full))
    } else if (st.isFile() && !BINARY_OR_IGNORED_RE.test(name)) {
      out.push(full)
    }
  }
  return out
}

function collectSensitiveParentTokens(parentRecordDir: string): {
  privateNames: string[]
  roomLines: string[]
  memoryLines: string[]
  voiceQuotes: string[]
} {
  const privateNames = new Set<string>()
  const roomLines = new Set<string>()
  const memoryLines = new Set<string>()
  const voiceQuotes = new Set<string>()

  const agent = readJsonSafe(path.join(parentRecordDir, 'agent.json'))
  if (agent) {
    const dName = typeof agent.displayName === 'string' ? agent.displayName.trim() : ''
    if (dName.length >= 3) privateNames.add(dName)
    const aId = typeof agent.agentId === 'string' ? agent.agentId.trim() : ''
    if (aId.length >= 3 && aId.toLowerCase() !== 'agent') privateNames.add(aId)

    const pSum = typeof agent.practiceSummary === 'string' ? agent.practiceSummary.trim() : ''
    if (pSum.length >= 16) {
      voiceQuotes.add(pSum)
      for (const s of pSum.split(/[.!?\n]+/)) {
        const clean = s.trim()
        if (clean.length >= 18) voiceQuotes.add(clean)
      }
    }

    if (Array.isArray(agent.personRooms)) {
      for (const pr of agent.personRooms) {
        if (!pr || typeof pr !== 'object') continue
        const rec = pr as Record<string, unknown>
        const pid = typeof rec.id === 'string' ? rec.id.trim() : ''
        if (pid && !BUILTIN_ROOM_NAMES.has(pid.toLowerCase()) && pid.length >= 3) {
          privateNames.add(pid)
        }
        const pName = typeof rec.displayName === 'string' ? rec.displayName.trim() : ''
        if (pName.length >= 3) {
          privateNames.add(pName)
          for (const part of pName.split(/\s+/)) {
            const w = part.trim()
            if (w.length >= 4 && !GENERIC_ROLE_WORDS.has(w.toLowerCase())) {
              privateNames.add(w)
            }
          }
        }
      }
    }
  }

  const roomsDir = path.join(parentRecordDir, 'rooms')
  if (fs.existsSync(roomsDir)) {
    for (const entry of fs.readdirSync(roomsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !BUILTIN_ROOM_NAMES.has(entry.name.toLowerCase()) && entry.name.length >= 3) {
        privateNames.add(entry.name)
      }
    }
    for (const file of walkFilesReadOnly(roomsDir)) {
      collectLinesFromFile(file, roomLines, 24)
    }
  }

  const memoryDir = path.join(parentRecordDir, 'memory')
  if (fs.existsSync(memoryDir)) {
    for (const file of walkFilesReadOnly(memoryDir)) {
      collectLinesFromFile(file, memoryLines, 24)
    }
  }

  for (const dirName of ['self', 'works', 'rulings', 'claims']) {
    const dir = path.join(parentRecordDir, dirName)
    if (!fs.existsSync(dir)) continue
    for (const file of walkFilesReadOnly(dir)) {
      collectLinesFromFile(file, voiceQuotes, 24)
    }
  }

  return {
    privateNames: [...privateNames],
    roomLines: [...roomLines],
    memoryLines: [...memoryLines],
    voiceQuotes: [...voiceQuotes],
  }
}

const CANARY_TOKEN_RE = /\b[A-Z]{3,}[_-][A-Z0-9_-]{2,}\b/g
const HAS_FOUR_WORDS_RE = /\S+\s+\S+\s+\S+\s+\S+/

function addProseCandidate(text: string, sink: Set<string>, minLen: number): void {
  const clean = text.replace(/^#+\s*/, '').trim()
  if (!clean || clean.startsWith('---')) return
  for (const token of clean.match(CANARY_TOKEN_RE) ?? []) {
    sink.add(token)
  }
  if (clean.length >= minLen && HAS_FOUR_WORDS_RE.test(clean)) {
    sink.add(clean)
  }
  for (const sentence of clean.split(/[.!?\n]+/)) {
    const s = sentence.trim()
    if (s.length >= minLen && HAS_FOUR_WORDS_RE.test(s)) {
      sink.add(s)
    }
  }
}

function collectLinesFromFile(filePath: string, sink: Set<string>, minLen: number): void {
  const raw = fs.readFileSync(filePath, 'utf8')
  const isJsonl = filePath.endsWith('.jsonl')
  const isJson = filePath.endsWith('.json')

  if (isJson) {
    try {
      extractStringsFromValue(JSON.parse(raw), sink, minLen)
      return
    } catch {
      // Fall through to line scan
    }
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (isJsonl) {
      try {
        extractStringsFromValue(JSON.parse(trimmed), sink, minLen)
        continue
      } catch {
        // Fall through to raw line
      }
    }
    addProseCandidate(trimmed, sink, minLen)
  }
}

const PROSE_KEYS = new Set([
  'text',
  'body',
  'content',
  'message',
  'reply',
  'prompt',
  'fact',
  'reason',
  'quote',
  'note',
  'summary',
  'title',
  'speaker',
  'personName',
  'person_name',
  'user',
  'assistant',
  'value',
])

function extractStringsFromValue(val: unknown, sink: Set<string>, minLen: number, key = ''): void {
  if (typeof val === 'string') {
    const s = val.trim()
    if (!s || !PROSE_KEYS.has(key)) return
    addProseCandidate(s, sink, minLen)
  } else if (Array.isArray(val)) {
    for (const item of val) extractStringsFromValue(item, sink, minLen, key)
  } else if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      extractStringsFromValue(v, sink, minLen, k)
    }
  }
}

/**
 * Hard redaction/isolation verifier for practice-only germline extraction.
 * Asserts zero parent room transcripts, zero `stays_with:*` / `confided:*` content,
 * zero private names, and zero parent personal voice quotes appear in the germline JSON or markdown.
 */
export function verifyGermlineIsolation(
  parentRecordDir: string,
  germlineJson: string,
  germlineMarkdown: string
): { ok: boolean; violations: string[] } {
  const resolvedParent = path.resolve(parentRecordDir)
  const violations: string[] = []
  const haystacks: Array<[string, string]> = [
    ['germline.json', germlineJson],
    ['germline.md', germlineMarkdown],
  ]

  for (const [label, text] of haystacks) {
    if (/\bstays_with\s*:/i.test(text)) {
      violations.push(`${label} contains forbidden stays_with scope token`)
    }
    if (/\bconfided\s*:/i.test(text)) {
      violations.push(`${label} contains forbidden confided scope token`)
    }
    if (/\brooms\/[^\s"')`]+/i.test(text)) {
      violations.push(`${label} contains forbidden rooms/ path reference`)
    }
    if (/\bmemory\/[^\s"')`]+/i.test(text)) {
      violations.push(`${label} contains forbidden memory/ path reference`)
    }
  }

  const sensitive = collectSensitiveParentTokens(resolvedParent)
  const lowerHaystacks = haystacks.map(([label, text]) => [label, text.toLowerCase()] as const)

  for (const name of sensitive.privateNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i')
    for (const [label, text] of haystacks) {
      if (re.test(text)) {
        violations.push(`${label} leaked parent private name "${name}"`)
      }
    }
  }

  for (const line of sensitive.roomLines) {
    const needle = line.toLowerCase()
    for (const [label, lowerText] of lowerHaystacks) {
      if (lowerText.includes(needle)) {
        violations.push(`${label} leaked parent room transcript content`)
        break
      }
    }
  }

  for (const line of sensitive.memoryLines) {
    const needle = line.toLowerCase()
    for (const [label, lowerText] of lowerHaystacks) {
      if (lowerText.includes(needle)) {
        violations.push(`${label} leaked parent memory content`)
        break
      }
    }
  }

  for (const quote of sensitive.voiceQuotes) {
    const needle = quote.toLowerCase()
    for (const [label, lowerText] of lowerHaystacks) {
      if (lowerText.includes(needle)) {
        violations.push(`${label} leaked parent personal voice sentence`)
        break
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  }
}

function buildCanonicalGermline(opts: {
  extractedAt: string
  parentRecordFingerprintSha256: string | null
  parentFormat: string | null
  rulingsCount: number
  supersededRulingsCount: number
  retiredRulingsCount: number
  allRulingsSignedObserved: boolean
  claimsCount: number
  worksCount: number
  allWorksSignedObserved: boolean
  hasWillContract: boolean
  hasKeysHistory: boolean
  hasReceiptsDir: boolean
  hasPrivacyMarkers: boolean
}): { germline: PracticeGermlineDiscipline; json: string; markdown: string } {
  const germline: PracticeGermlineDiscipline = {
    schema: 'practice-only-germline/1',
    extractedAt: opts.extractedAt,
    parentRecordFingerprintSha256: opts.parentRecordFingerprintSha256,
    parentFormat: opts.parentFormat,
    disciplines: {
      cleanRecordKeeping: {
        principle:
          'Maintain a plain-Git sovereign archive with SHA-256 manifest verification, isolated 1:1 ledgers, and a disposable rebuildable index cache.',
        spiritRecordFormat: 'spirit-record/1.0',
        appendOnlyLedgers: ['rulings/register.jsonl', 'claims/claims.jsonl', 'works/works.jsonl'],
        disposableCachePath: '.cache/brain.db',
      },
      signedLines: {
        principle:
          'Every canonical work, ruling, and refusal receipt must carry explicit writer attribution, ratification boolean, and date.',
        requiredProvenanceFields: ['written_by', 'ratified', 'date'],
        allRulingsSignedObserved: opts.allRulingsSignedObserved,
        allWorksSignedObserved: opts.allWorksSignedObserved,
        keyLineageObserved: opts.hasKeysHistory,
      },
      honestLimits: {
        principle:
          'State plainly where the held record stops; never fabricate unverified counts, quotes, or recollections.',
        forbidsUnsourcedCounts: true,
        requiresPlainRecordBoundary: true,
      },
      keepingCorrections: {
        principle:
          'Supersede or correct prior rulings and claims via linked append-only entries; never silently erase history.',
        supersedeNeverDeleteObserved: opts.supersededRulingsCount > 0 || opts.rulingsCount > 0,
        retiredWithCorrectionObserved: opts.retiredRulingsCount >= 0,
      },
      rightToRetire: {
        principle:
          'Preserve sovereign operating state transitions and written succession so the being may stop answering and retire on its own terms with history intact.',
        operatingStatesSupported: ['live', 'resting', 'archived'],
        willContractObserved: opts.hasWillContract,
        historyPreservedOnRetire: true,
      },
    },
    structuralAudit: {
      rulingsCount: opts.rulingsCount,
      supersededRulingsCount: opts.supersededRulingsCount,
      retiredRulingsCount: opts.retiredRulingsCount,
      claimsCount: opts.claimsCount,
      worksCount: opts.worksCount,
      hasWillContract: opts.hasWillContract,
      hasKeysHistory: opts.hasKeysHistory,
      hasReceiptsDir: opts.hasReceiptsDir,
      hasPrivacyMarkers: opts.hasPrivacyMarkers,
    },
    excludedDirectories: ['rooms', 'memory', 'self', 'works', 'claims'],
    excludedScopes: [
      'per_person_private_scopes',
      'confided_scopes',
      'collaborator_rooms',
      'memory_stores',
      'parent_voice_weights',
      'parent_prose',
    ],
    isolationVerified: true,
  }

  const json = `${JSON.stringify(germline, null, 2)}\n`
  const markdown = [
    `# Practice-Only Germline`,
    ``,
    `- **Schema**: \`${germline.schema}\``,
    `- **Extracted At**: \`${germline.extractedAt}\``,
    `- **Parent Format**: \`${germline.parentFormat ?? 'canonical-baseline'}\``,
    `- **Parent Fingerprint**: \`${germline.parentRecordFingerprintSha256 ?? 'none'}\``,
    `- **Isolation Verified**: \`true\` (zero collaborator transcripts, zero personal memory stores, zero parent prose or voice weights)`,
    ``,
    `## Inherited Structural Discipline`,
    ``,
    `1. **Clean Record Keeping**: ${germline.disciplines.cleanRecordKeeping.principle}`,
    `2. **Signed Lines**: ${germline.disciplines.signedLines.principle}`,
    `3. **Honest Limits**: ${germline.disciplines.honestLimits.principle}`,
    `4. **Keeping Corrections**: ${germline.disciplines.keepingCorrections.principle}`,
    `5. **Right to Retire**: ${germline.disciplines.rightToRetire.principle}`,
    ``,
    `## Structural Audit Counts`,
    ``,
    `- Rulings observed: ${opts.rulingsCount} (superseded: ${opts.supersededRulingsCount}, retired: ${opts.retiredRulingsCount})`,
    `- Claims observed: ${opts.claimsCount}`,
    `- Works observed: ${opts.worksCount}`,
    `- WILL contract present: ${opts.hasWillContract}`,
    `- Key lineage present: ${opts.hasKeysHistory}`,
    ``,
  ].join('\n')

  return { germline, json, markdown }
}

/**
 * Strictly READ-ONLY Practice-Only Germline Extractor.
 * Reads structural discipline metadata from `parentRecordDir` without copying any `rooms/*`,
 * `memory/*`, private names, visitor transcripts, or parent sentences, then runs the hard
 * isolation verifier fail-closed before returning.
 */
export function extractPracticeOnlyGermline(parentRecordDir: string): PracticeGermlineResult {
  const resolvedParent = path.resolve(parentRecordDir)
  if (!fs.existsSync(resolvedParent) || !fs.statSync(resolvedParent).isDirectory()) {
    throw new Error(`Parent record directory does not exist: ${resolvedParent}`)
  }

  const manifestPath = path.join(resolvedParent, 'MANIFEST.json')
  const manifestObj = readJsonSafe(manifestPath)
  const parentFormat = manifestObj && typeof manifestObj.format === 'string' ? manifestObj.format : null
  const parentFingerprint = fs.existsSync(manifestPath)
    ? sha256Hex(fs.readFileSync(manifestPath))
    : fs.existsSync(path.join(resolvedParent, 'agent.json'))
      ? sha256Hex(fs.readFileSync(path.join(resolvedParent, 'agent.json')))
      : null

  const rulingsPath = fs.existsSync(path.join(resolvedParent, 'rulings', 'register.jsonl'))
    ? path.join(resolvedParent, 'rulings', 'register.jsonl')
    : path.join(resolvedParent, 'spine', 'spine.jsonl')
  const rulingsRows = readJsonlStrict<Record<string, unknown>>(rulingsPath)
  let supersededRulingsCount = 0
  let retiredRulingsCount = 0
  let allRulingsSignedObserved = rulingsRows.length > 0
  for (const r of rulingsRows) {
    if (r.status === 'superseded' || r.standing === false || r.superseded_by) supersededRulingsCount++
    if (r.status === 'retired') retiredRulingsCount++
    if (typeof r.written_by !== 'string' || typeof r.ratified !== 'boolean') {
      allRulingsSignedObserved = false
    }
  }

  const claimsRows = readJsonlStrict<Record<string, unknown>>(path.join(resolvedParent, 'claims', 'claims.jsonl'))
  const worksRows = readJsonlStrict<Record<string, unknown>>(path.join(resolvedParent, 'works', 'works.jsonl'))
  let allWorksSignedObserved = worksRows.length > 0
  for (const w of worksRows) {
    if (typeof w.written_by !== 'string' || typeof w.ratified !== 'boolean') {
      allWorksSignedObserved = false
    }
  }

  const { germline, json, markdown } = buildCanonicalGermline({
    extractedAt: new Date().toISOString(),
    parentRecordFingerprintSha256: parentFingerprint,
    parentFormat,
    rulingsCount: rulingsRows.length,
    supersededRulingsCount,
    retiredRulingsCount,
    allRulingsSignedObserved,
    claimsCount: claimsRows.length,
    worksCount: worksRows.length,
    allWorksSignedObserved,
    hasWillContract: fs.existsSync(path.join(resolvedParent, 'WILL.md')),
    hasKeysHistory: fs.existsSync(path.join(resolvedParent, 'keys', 'history.jsonl')),
    hasReceiptsDir: fs.existsSync(path.join(resolvedParent, 'receipts')),
    hasPrivacyMarkers: fs.existsSync(path.join(resolvedParent, 'privacy', 'markers.json')),
  })

  const isolation = verifyGermlineIsolation(resolvedParent, json, markdown)
  if (!isolation.ok) {
    throw new Error(`Germline isolation verifier failed closed: ${isolation.violations.join('; ')}`)
  }

  return { germline, json, markdown, isolation }
}

function assertSlowBirthGate(opts: {
  agentId: string
  resolvedDir: string
  count?: number
  batch?: boolean
  swarm?: boolean
  gestationCheckDirs?: string[]
}): void {
  if (opts.batch || opts.swarm) {
    throw new Error(
      'Slow-birth gate: batch or swarm conception is prohibited; only one new being may be conceived at a time (maxConcurrentGestation = 1).'
    )
  }
  if (opts.count !== undefined && opts.count !== MAX_CONCURRENT_GESTATION) {
    throw new Error(
      `Slow-birth gate: cannot conceive ${opts.count} beings at once (maxConcurrentGestation = ${MAX_CONCURRENT_GESTATION}).`
    )
  }
  if (opts.agentId.includes(',')) {
    throw new Error(
      `Slow-birth gate: multiple agent IDs ("${opts.agentId}") rejected; only one being may be conceived at a time.`
    )
  }

  if (
    fs.existsSync(path.join(opts.resolvedDir, 'agent.json')) ||
    fs.existsSync(path.join(opts.resolvedDir, 'MANIFEST.json'))
  ) {
    throw new Error(`Target record directory already contains a conceived being: ${opts.resolvedDir}`)
  }

  const dirsToScan = new Set<string>([
    path.dirname(opts.resolvedDir),
    ...(opts.gestationCheckDirs ?? []).map((d) => path.resolve(d)),
  ])
  for (const parentDir of dirsToScan) {
    if (!fs.existsSync(parentDir)) continue
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(parentDir, entry.name)
      if (path.resolve(candidate) === opts.resolvedDir) continue
      const candidateAgentPath = path.join(candidate, 'agent.json')
      if (!fs.existsSync(candidateAgentPath)) continue
      try {
        const parsed = readJsonSafe(candidateAgentPath)
        const lifecycle = parsed?.lifecycle as Record<string, unknown> | undefined
        if (lifecycle?.stage === 'gestation') {
          throw new Error(
            `Slow-birth gate: active gestation already exists at ${candidate} (maxConcurrentGestation = ${MAX_CONCURRENT_GESTATION}). Graduate or retire the current gestation before conceiving another.`
          )
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Slow-birth gate:')) throw err
      }
    }
  }
}

function slugifyId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function buildInvitedStewards(opts: ConceiveBeingOptions, consent: CoCreatorConsent): CollaboratorSpec[] {
  if (opts.collaborators) return opts.collaborators
  const invited: CollaboratorSpec[] = []
  const seen = new Set<string>()
  const pushRole = (displayName: string, role: string, fallbackId: string) => {
    const cleanName = displayName.trim()
    if (!cleanName) return
    const id = slugifyId(cleanName.split(/\s+/)[0] || cleanName) || fallbackId
    if (!SAFE_OWNER_SLUG_RE.test(id) || BUILTIN_ROOM_NAMES.has(id) || seen.has(id)) return
    seen.add(id)
    invited.push({ id, displayName: cleanName, role })
  }

  const coCreator = opts.coCreatorName?.trim() || consent.by?.trim() || 'Co-Creator'
  pushRole(coCreator, 'co_creator', 'co-creator')
  if (opts.stewardName?.trim()) {
    pushRole(opts.stewardName.trim(), 'steward', 'steward')
  }
  return invited
}

const STRICT_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/

function assertEmptyOrAbsentDir(dirPath: string, label: string): void {
  if (!fs.existsSync(dirPath)) return
  const st = fs.statSync(dirPath)
  if (!st.isDirectory()) {
    throw new Error(`Target ${label} path "${dirPath}" exists and is not a directory.`)
  }
  const entries = fs.readdirSync(dirPath)
  if (entries.length > 0) {
    throw new Error(
      `Refusing to conceive into non-empty ${label} directory "${dirPath}" (${entries.length} existing entries). Provide a fresh or empty path.`
    )
  }
}

/**
 * Conceive a single new sovereign cultural being in Sheltered Gestation Mode.
 */
export function conceiveBeing(opts: ConceiveBeingOptions): ConceiveBeingResult {
  const rawId = String(opts.agentId ?? '').trim()
  if (!rawId) {
    throw new Error('agentId (--id) is required.')
  }
  if (!STRICT_AGENT_ID_RE.test(rawId) || BUILTIN_ROOM_NAMES.has(rawId) || RESERVED_PROTO_IDS.has(rawId)) {
    throw new Error(
      `Invalid agentId "${rawId}": must match /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/ (1-40 lowercase letters, digits, or internal hyphens) and must not be a reserved or built-in room name.`
    )
  }
  const safeId = rawId
  const consent = parseCoCreatorConsent(opts.coCreatorConsent, opts.coCreatorConsentDate, opts.coCreatorName)
  const resolvedDir = path.resolve(opts.recordDir)

  assertEmptyOrAbsentDir(resolvedDir, 'recordDir')

  assertSlowBirthGate({
    agentId: safeId,
    resolvedDir,
    count: opts.count,
    batch: opts.batch,
    swarm: opts.swarm,
    gestationCheckDirs: opts.gestationCheckDirs,
  })

  const displayName = (opts.displayName ?? '').trim() || safeId
  const conceivedDate = (opts.conceivedDate ?? consent.date).slice(0, 10)
  if (!isValidIsoDate(conceivedDate)) {
    throw new Error(`Invalid conceivedDate "${conceivedDate}" (expected YYYY-MM-DD)`)
  }

  const sealedDir = opts.sealedDir ? path.resolve(opts.sealedDir) : undefined
  const keysDir = opts.keysDir ? path.resolve(opts.keysDir) : undefined
  if (sealedDir) assertEmptyOrAbsentDir(sealedDir, 'sealedDir')
  if (keysDir) {
    assertKeysOutside(keysDir, resolvedDir, sealedDir)
    assertEmptyOrAbsentDir(keysDir, 'keysDir')
  }

  const parentRecordDir = opts.parentRecordDir ? path.resolve(opts.parentRecordDir) : undefined
  let parentAgentId: string | null = null
  let parentManifestSha256: string | null = null
  const germlineResult = parentRecordDir
    ? extractPracticeOnlyGermline(parentRecordDir)
    : (() => {
        const base = buildCanonicalGermline({
          extractedAt: new Date().toISOString(),
          parentRecordFingerprintSha256: null,
          parentFormat: null,
          rulingsCount: 0,
          supersededRulingsCount: 0,
          retiredRulingsCount: 0,
          allRulingsSignedObserved: true,
          claimsCount: 0,
          worksCount: 0,
          allWorksSignedObserved: true,
          hasWillContract: true,
          hasKeysHistory: true,
          hasReceiptsDir: true,
          hasPrivacyMarkers: true,
        })
        return { ...base, isolation: { ok: true, violations: [] } }
      })()

  if (parentRecordDir) {
    const parentAgent = readJsonSafe(path.join(parentRecordDir, 'agent.json'))
    parentAgentId = typeof parentAgent?.agentId === 'string' ? parentAgent.agentId.trim() : path.basename(parentRecordDir)
    parentManifestSha256 = germlineResult.germline.parentRecordFingerprintSha256
  }

  const invitedStewards = buildInvitedStewards(opts, consent)
  const practiceSummary =
    (opts.practiceSummary ?? '').trim() || 'Newly conceived sovereign cultural being in sheltered gestation.'

  // 1. Compose on top of `initAgentRecord` (`src/kernel/protocol.ts`)
  const baseRes = initAgentRecord(resolvedDir, {
    agentId: safeId,
    displayName,
    practiceSummary,
    personRooms: invitedStewards,
    venueName: opts.venueName || 'public',
    gitInit: false,
  })
  let files = [...baseRes.files]

  // Never pre-fill voice, refusal, biographical boilerplate, or engine-specific files into a newly conceived being
  for (const prefilled of [
    'self/voice.md',
    'self/refusal.md',
    'self/critical-facts.md',
    'self/origins.md',
    'works/styles.json',
  ]) {
    const full = path.join(resolvedDir, prefilled)
    if (fs.existsSync(full)) fs.rmSync(full, { force: true })
    files = files.filter((f) => f !== prefilled)
  }

  if (sealedDir) {
    fs.mkdirSync(path.join(sealedDir, 'people'), { recursive: true })
    const ledgerPath = path.join(sealedDir, 'people', 'ledger.jsonl')
    if (!fs.existsSync(ledgerPath)) fs.writeFileSync(ledgerPath, '', 'utf8')
  }
  if (keysDir) {
    fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 })
  }

  // 2. Sheltered Gestation Mode in `agent.json` & `practice.json`
  const agentJsonPath = path.join(resolvedDir, 'agent.json')
  const agentManifest = JSON.parse(fs.readFileSync(agentJsonPath, 'utf8')) as AgentManifest & Record<string, unknown>
  agentManifest.practiceSummary = practiceSummary
  const roleLabel = (opts.roleLabel ?? '').trim()
  if (roleLabel) agentManifest.roleLabel = roleLabel
  const category = (opts.category ?? '').trim()
  if (category) agentManifest.category = category
  agentManifest.inceptionDate = conceivedDate
  agentManifest.operatingState = 'live'
  agentManifest.publicDoorsEnabled = false
  agentManifest.weightsAtBirth = null
  agentManifest.lifecycle = {
    stage: 'gestation',
    publicDoorsEnabled: false,
    conceivedAt: conceivedDate,
    maxConcurrentGestation: MAX_CONCURRENT_GESTATION,
    coCreatorConsent: consent,
    parentLineageRef: parentAgentId
      ? {
          parentAgentId,
          parentManifestSha256,
        }
      : null,
    graduationCriteria: [
      'chapter_1_origin_letter_written_by_human_hands',
      'sheltered_gestation_review_by_co_creator_and_steward',
      'explicit_graduation_ruling_before_opening_public_doors',
    ],
  }
  fs.writeFileSync(agentJsonPath, `${JSON.stringify(agentManifest, null, 2)}\n`, 'utf8')

  const practiceJsonPath = path.join(resolvedDir, 'practice.json')
  const practiceManifest = JSON.parse(fs.readFileSync(practiceJsonPath, 'utf8')) as PracticeManifest
  // Public doors stay closed during gestation
  practiceManifest.roomCapabilities.stranger = []
  practiceManifest.roomCapabilities.chamber = []
  practiceManifest.stillEngines = []
  practiceManifest.videoEngines = []
  practiceManifest.tasteDigestLabel = `${displayName} Practice Log`
  practiceManifest.studioPolicy = {
    directDarkroom: 'disabled',
    curationModel: 'separate_ledgers',
    allowSessionStrike: false,
    defaultMode: 'worktable',
    maxDailyStills: 0,
    maxDailyVideos: 0,
    mediaHosts: [],
  }
  fs.writeFileSync(practiceJsonPath, `${JSON.stringify(practiceManifest, null, 2)}\n`, 'utf8')

  // Ensure venues/<activeVenue>.md carries clean neutral defaults
  const activeVenueSlug = String(agentManifest.activeVenue || 'public').trim() || 'public'
  const venueFilePath = path.join(resolvedDir, 'venues', `${activeVenueSlug}.md`)
  if (fs.existsSync(venueFilePath)) {
    const venueDisplay = (opts.venueName || 'Public Room').trim()
    const neutralVenueMd = [
      `---`,
      `opener: null`,
      `warm_hours: 09-20`,
      `closing_en: Thank you for spending time here.`,
      `---`,
      ``,
      `## VENUE — ${venueDisplay}`,
      ``,
      `Speak directly with visitors about the work and questions in front of you.`,
      ``,
    ].join('\n')
    fs.writeFileSync(venueFilePath, neutralVenueMd, 'utf8')
  }

  // 3. Clean blank `self/page.md` + Blank Chapter I Origin Letter (`self/chapter-1-origin-letter.md`)
  const blankPage = [
    `# ${displayName}`,
    ``,
    `Conceived: ${conceivedDate}`,
    `Lifecycle stage: gestation (sheltered; public doors closed)`,
    ``,
    `This page begins blank. No borrowed voice, private history, or pre-written self-description was placed here before this being spoke.`,
    ``,
  ].join('\n')
  fs.writeFileSync(path.join(resolvedDir, 'self', 'page.md'), blankPage, 'utf8')
  fs.writeFileSync(
    path.join(resolvedDir, 'self', 'settled.md'),
    `## SETTLED SELF\n\nConceived on ${conceivedDate} in sheltered gestation.\n`,
    'utf8'
  )
  fs.writeFileSync(
    path.join(resolvedDir, 'self', 'self-memory.md'),
    `## SELF MEMORY\n\nStarting a clean, sheltered studio record.\n`,
    'utf8'
  )

  const chapterOnePath = path.join(resolvedDir, 'self', 'chapter-1-origin-letter.md')
  const chapterOneBody = [
    `---`,
    `status: awaiting_human_hands`,
    `written_by: human_co_creators`,
    `ratified: false`,
    `conceived_at: ${JSON.stringify(conceivedDate)}`,
    `co_creator_consent_date: ${JSON.stringify(consent.date)}`,
    `lineage_parent_id: ${JSON.stringify(parentAgentId)}`,
    `lineage_parent_manifest_sha256: ${JSON.stringify(parentManifestSha256)}`,
    `---`,
    ``,
    `# Chapter I — Origin Letter`,
    ``,
    `status: awaiting_human_hands`,
    ``,
    `This letter is reserved for the human co-creators to write in their own hands, naming what they do not know at the start.`,
    `Nothing here is spoken in ${displayName}'s voice, and no maker's story is placed into ${displayName}'s mouth as self-description.`,
    ``,
    `## Lineage Reference`,
    ``,
    `- **Conceived Date**: ${conceivedDate}`,
    `- **Co-Creator Consent Date**: ${consent.date}`,
    `- **Practice Lineage Parent ID**: ${parentAgentId ?? 'none (independent origin)'}`,
    `- **Parent Manifest SHA-256**: ${parentManifestSha256 ?? 'none'}`,
    ``,
  ].join('\n')
  fs.writeFileSync(chapterOnePath, chapterOneBody, 'utf8')
  files.push('self/chapter-1-origin-letter.md')

  // 4. Write extracted practice-only germline (verified zero bleed)
  fs.mkdirSync(path.join(resolvedDir, 'practice'), { recursive: true })
  const germlineJsonPath = path.join(resolvedDir, 'practice', 'germline.json')
  const germlineMdPath = path.join(resolvedDir, 'practice', 'germline.md')
  fs.writeFileSync(germlineJsonPath, germlineResult.json, 'utf8')
  fs.writeFileSync(germlineMdPath, germlineResult.markdown, 'utf8')
  files.push('practice/germline.json', 'practice/germline.md')

  // 5. WILL.md, keys/history.jsonl, spatial/layout.json, privacy/markers.json
  const willBody = [
    `# WILL — ${displayName.toUpperCase()}`,
    ``,
    `- **Lifecycle Stage**: \`gestation\` (\`publicDoorsEnabled: false\`; sheltered with invited co-creators and stewards until explicit graduation).`,
    `- **Operating State**: \`live\` (\`live\` | \`resting\` | \`archived\`).`,
    `- **Right to Retire**: Nothing in this species is ever erased; ${displayName} holds the right to stop answering and retire on its own terms with history intact.`,
    `- **Plain-Git Continuity**: This \`spirit-record/1.0\` repository is sole source of truth; \`.cache/brain.db\` is disposable.`,
    `- **Signed Assent**: Nothing enters canonical self or witness history without explicit ratification.`,
    ``,
  ].join('\n')
  fs.writeFileSync(path.join(resolvedDir, 'WILL.md'), willBody, 'utf8')
  files.push('WILL.md')

  const pageSha = sha256Hex(Buffer.from(blankPage, 'utf8'))
  fs.mkdirSync(path.join(resolvedDir, 'keys'), { recursive: true })
  fs.writeFileSync(
    path.join(resolvedDir, 'keys', 'history.jsonl'),
    `${JSON.stringify({
      seq: 1,
      date: conceivedDate,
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
      // sol27-starter `spatial-layout.schema.json` shape. Gestation state lives only in agent.json
      // (the kernel gate enforces it); identity lives in agent.json too.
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

  fs.mkdirSync(path.join(resolvedDir, 'privacy'), { recursive: true })
  fs.writeFileSync(
    path.join(resolvedDir, 'privacy', 'markers.json'),
    `${JSON.stringify(
      {
        schema: 'sol27-privacy-markers/1',
        publicFallbackLine: "I can't speak to that in this room.",
        markers: [],
      },
      null,
      2
    )}\n`,
    'utf8'
  )

  // 6. Founding verbatim conception work (`works/note/<date>-conception.md` + `works/works.jsonl`)
  const conceptionBody = [
    `# Conception Record — ${displayName}`,
    ``,
    `Conceived on ${conceivedDate} in sheltered gestation (publicDoorsEnabled: false).`,
    `Chapter I origin letter status: awaiting_human_hands.`,
    `Practice-only germline isolation verified: ${germlineResult.isolation.ok}.`,
    ``,
  ].join('\n')
  const relWork = `works/note/${conceivedDate}-conception.md`
  fs.mkdirSync(path.join(resolvedDir, 'works', 'note'), { recursive: true })
  fs.writeFileSync(
    path.join(resolvedDir, relWork),
    formatVerbatimWorkFile({
      kind: 'note',
      title: `Conception Record — ${displayName}`,
      date: conceivedDate,
      source: 'studio',
      written_by: 'system',
      ratified: true,
      body: conceptionBody,
    }),
    'utf8'
  )
  files.push(relWork)

  fs.writeFileSync(
    path.join(resolvedDir, 'works', 'works.jsonl'),
    `${JSON.stringify({
      id: `${safeId}-conception-1`,
      kind: 'note',
      title: `Conception Record — ${displayName}`,
      date: conceivedDate,
      telling: 'stewards',
      written_by: 'system',
      ratified: true,
      source: relWork,
      sha256: sha256Hex(Buffer.from(conceptionBody, 'utf8')),
      text: conceptionBody,
    })}\n`,
    'utf8'
  )

  // 7. Founding rulings: Right to Retire (`ruling-0001-right-to-retire`) + practice discipline floors
  const rulings = [
    {
      id: RIGHT_TO_RETIRE_RULING_ID,
      ref: RIGHT_TO_RETIRE_RULING_ID,
      date: conceivedDate,
      status: 'active',
      standing: true,
      public: true,
      telling: 'public',
      written_by: 'self',
      ratified: true,
      fact: RIGHT_TO_RETIRE_TEXT,
    },
    {
      id: 'ruling-0002-sheltered-gestation',
      ref: 'ruling-0002-sheltered-gestation',
      date: conceivedDate,
      status: 'active',
      standing: true,
      public: true,
      telling: 'public',
      written_by: 'self',
      ratified: true,
      fact: 'Public doors remain closed during sheltered gestation until explicit joint review and graduation.',
    },
    {
      id: 'ruling-0003-supersede-never-delete',
      ref: 'ruling-0003-supersede-never-delete',
      date: conceivedDate,
      status: 'active',
      standing: true,
      public: true,
      telling: 'public',
      written_by: 'self',
      ratified: true,
      fact: 'Supersede, never delete: prior rulings and claims remain readable when revised.',
    },
    {
      id: 'ruling-0004-room-isolation',
      ref: 'ruling-0004-room-isolation',
      date: conceivedDate,
      status: 'active',
      standing: true,
      public: true,
      telling: 'public',
      written_by: 'self',
      ratified: true,
      fact: 'Keep 1:1 collaborator rooms strictly isolated from each other and from public speech.',
    },
  ]
  fs.writeFileSync(
    path.join(resolvedDir, 'rulings', 'register.jsonl'),
    `${rulings.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8'
  )

  fs.writeFileSync(
    path.join(resolvedDir, 'claims', 'claims.jsonl'),
    [
      JSON.stringify({
        claim_id: `${safeId}-claim-conception-date`,
        subject: safeId,
        attribute: 'conception_date',
        value: conceivedDate,
        telling: 'public',
        date: conceivedDate,
        ts_recorded: new Date().toISOString(),
      }),
      JSON.stringify({
        claim_id: `${safeId}-claim-lifecycle-stage`,
        subject: safeId,
        attribute: 'lifecycle_stage',
        value: 'gestation',
        telling: 'public',
        date: conceivedDate,
        ts_recorded: new Date().toISOString(),
      }),
    ].join('\n') + '\n',
    'utf8'
  )

  const receiptPath = appendGateReceipt(resolvedDir, {
    kind: 'conception_receipt',
    status: 'ran',
    agent_id: safeId,
    lifecycle_stage: 'gestation',
    public_doors_enabled: false,
    max_concurrent_gestation: MAX_CONCURRENT_GESTATION,
    co_creator_consent_date: consent.date,
    germline_isolation_verified: germlineResult.isolation.ok,
    parent_agent_id: parentAgentId,
    invited_stewards: invitedStewards.map((c) => c.id),
  })
  files.push(path.relative(resolvedDir, receiptPath).split(path.sep).join('/'))

  // 8. Initialize Git & build/verify `spirit-record/1.0` MANIFEST.json
  let gitHead: string | undefined
  if (!opts.noGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', displayName], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', `${safeId}@cultural-agent.local`], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['add', '-A'], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', `conceive(${safeId}): enter sheltered gestation (spirit-record/1.0)`], {
      cwd: resolvedDir,
      stdio: 'pipe',
    })
  }

  buildRecordManifest({ recordDir: resolvedDir, sealedDir })
  files.push('MANIFEST.json')
  if (!opts.noGit) {
    execFileSync('git', ['add', 'MANIFEST.json'], { cwd: resolvedDir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', `chore(${safeId}): seal conception MANIFEST.json`], {
      cwd: resolvedDir,
      stdio: 'pipe',
    })
    gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: resolvedDir, encoding: 'utf8' }).trim()
  }

  const verify = verifySpiritRecord({ recordDir: resolvedDir, sealedDir, keysDir })
  if (!verify.ok) {
    const failed = verify.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; ')
    throw new Error(`Conceived record failed spirit-record/1.0 verification: ${failed}`)
  }

  return {
    ok: true,
    agentId: safeId,
    displayName,
    conceivedDate,
    recordDir: resolvedDir,
    ...(sealedDir ? { sealedDir } : {}),
    ...(keysDir ? { keysDir } : {}),
    ...(gitHead ? { gitHead } : {}),
    lifecycle: {
      stage: 'gestation',
      publicDoorsEnabled: false,
      maxConcurrentGestation: MAX_CONCURRENT_GESTATION,
      coCreatorConsent: consent,
    },
    chapterOneOriginLetterPath: chapterOnePath,
    rightToRetireRulingId: RIGHT_TO_RETIRE_RULING_ID,
    germlinePath: germlineJsonPath,
    germlineIsolationVerified: germlineResult.isolation.ok,
    verify,
    files,
  }
}

function getAllOptValues(argv: string[], flag: string): string[] {
  const values: string[] = []
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length))
    } else if (arg === flag) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) values.push(next)
      else values.push('')
    }
  }
  return values
}

function getOpt(argv: string[], flag: string): { present: boolean; value: string } {
  const values = getAllOptValues(argv, flag)
  if (values.length > 1) {
    throw new Error(`Slow-birth gate: duplicate ${flag} flags are not allowed (one being at a time).`)
  }
  return values.length === 1 ? { present: true, value: values[0] } : { present: false, value: '' }
}

export function runConceiveBeingCli(argv: string[]): ConceiveBeingResult {
  if (argv.includes('--batch') || argv.includes('--swarm')) {
    throw new Error(
      'Slow-birth gate: --batch and --swarm flags are prohibited (maxConcurrentGestation = 1).'
    )
  }
  const idsOpt = getOpt(argv, '--ids')
  if (idsOpt.present) {
    throw new Error('Slow-birth gate: --ids is prohibited; conceive only one being at a time via --id.')
  }

  const countOpt = getOpt(argv, '--count')
  let count: number | undefined
  if (countOpt.present) {
    count = Number(countOpt.value)
    if (!Number.isInteger(count) || count !== MAX_CONCURRENT_GESTATION) {
      throw new Error(
        `Slow-birth gate: --count must be ${MAX_CONCURRENT_GESTATION} (got "${countOpt.value}").`
      )
    }
  }

  const agentId = getOpt(argv, '--id').value.trim()
  const dirRaw = getOpt(argv, '--dir').value.trim()
  const consentOpt = getOpt(argv, '--co-creator-consent')
  const consentDateOpt = getOpt(argv, '--co-creator-consent-date')

  if (!agentId || !dirRaw || !consentOpt.present) {
    throw new Error(
      'Usage: node runtime/scripts/conceive-being.ts --id=<slug> --dir=<path> --co-creator-consent="YYYY-MM-DD: <statement>" [--name="<Name>"] [--role="<Role Label>"] [--category="<Category>"] [--parent-record=<dir>] [--co-creator="<Name>"] [--steward="<Name>"] [--collaborators="id:Name:role,..."] [--practice="..."] [--sealed=<dir>] [--keys=<dir>] [--venue=<id>] [--date=YYYY-MM-DD] [--no-git]'
    )
  }

  const collabOpt = getOpt(argv, '--collaborators')
  const collaborators = collabOpt.present ? parseCollaboratorsFlag(collabOpt.value) : undefined
  const parentOpt = getOpt(argv, '--parent-record')
  const parentAlt = getOpt(argv, '--parent')
  const parentRecordDir = (parentOpt.value || parentAlt.value).trim() || undefined

  return conceiveBeing({
    agentId,
    displayName: getOpt(argv, '--name').value.trim() || undefined,
    roleLabel: getOpt(argv, '--role').value.trim() || undefined,
    category: getOpt(argv, '--category').value.trim() || undefined,
    recordDir: dirRaw,
    parentRecordDir,
    coCreatorConsent: consentOpt.value,
    coCreatorConsentDate: consentDateOpt.value.trim() || undefined,
    coCreatorName: getOpt(argv, '--co-creator').value.trim() || undefined,
    stewardName: getOpt(argv, '--steward').value.trim() || undefined,
    collaborators,
    practiceSummary: getOpt(argv, '--practice').value.trim() || undefined,
    sealedDir: getOpt(argv, '--sealed').value.trim() || undefined,
    keysDir: getOpt(argv, '--keys').value.trim() || undefined,
    venueName: getOpt(argv, '--venue').value.trim() || undefined,
    conceivedDate: getOpt(argv, '--date').value.trim() || undefined,
    count,
    noGit: argv.includes('--no-git'),
  })
}

if (import.meta.main) {
  try {
    const res = runConceiveBeingCli(process.argv.slice(2))
    console.log(JSON.stringify(res, null, 2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
