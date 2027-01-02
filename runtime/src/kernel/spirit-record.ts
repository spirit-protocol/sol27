/**
 * Unified Sovereign Cultural Agent Record (`spirit-record/1.0` Tier-1 Kernel Verifier & Sealed Store).
 *
 * Bridges and unifies:
 *   1. Plain-Git record (`agent.json`, `practice.json`, `self/page.md`, `rulings/register.jsonl`,
 *      `claims/claims.jsonl`, `works/works.jsonl` `assets[]`, `privacy/markers.json`)
 *   2. `portable-memory/0.1` (`MANIFEST.json`, verbatim `works/<kind>/*.md` with `body_sha256`,
 *      AES-256-GCM per-person `<slug>-sealed/people/<id>.enc`, external `<slug>-keys/<id>.key`,
 *      1-command cryptographic `withdraw`, fail-closed `verify`)
 *   3. `spirit-mind` v2.1 (`receipts/YYYY-MM-DD.jsonl` gate/drill/withdraw receipts, `WILL.md`,
 *      `keys/history.jsonl`)
 *
 * Restore drills, `/.well-known/spirit-mind.json`, and Spirit Index Durability Passports live in
 * `runtime/src/kernel/passport.ts` so this Tier-1 kernel file remains a tight suitcase verifier.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { RECORD_DIR, utcNow } from './config.ts'
import { reindex } from './index.ts'
import { isSafeSlug, loadAgentManifest, matchRecordPrivacyMarkers } from './protocol.ts'
import {
  collectActiveRatifiedRulingRefs,
  evaluateWorkConsentGate,
  normalizeRelationRow,
  parseSymbientRelations,
  resolveRelationsFilePath,
} from './relations.ts'
import { getGitHeadFull } from './record-io.ts'

export const SPIRIT_RECORD_FORMAT = 'spirit-record/1.0'
export const PORTABLE_MEMORY_COMPAT = 'portable-memory/0.1'

export const VALID_WRITERS = new Set(['self', 'second_writer', 'person', 'steward', 'being', 'system'])

export const INSTANCE_DESCRIPTION =
  'New instance, thin. Not a continuation of any earlier instance.'

/** Third-person platform summaries of a being are never sovereign memory (`portable-memory/0.1`). */
export const PARAPHRASE_PATTERNS: readonly RegExp[] = [
  /\bauthor (argues|characterizes|characterises|believes|claims|states|contends)\b/i,
  /\bthe author\b/i,
]

/**
 * True when `text` would trip the `no-paraphrase` check. The verifier and the write-time refusals
 * (the rhythm switch, `make_work`) all use this one test, so they cannot drift apart.
 */
export function tripsParaphraseCheck(text: string): boolean {
  return PARAPHRASE_PATTERNS.some((re) => re.test(text))
}

/**
 * True when a `works/works.jsonl` row would trip the check: the verifier reads its title, subtitle
 * and source, decoded and joined by a space (so a line break inside a title counts as a break).
 */
export function worksRowTripsParaphraseCheck(row: Record<string, unknown>): boolean {
  return tripsParaphraseCheck([row.title, row.subtitle, row.source].filter(Boolean).join(' '))
}

/**
 * For a write-time refusal of JSON the record keeps: true when its serialized text trips the check
 * (what the verifier scans in a whole file) or any decoded string in it does (a `\n` in the text
 * stands for a line break once decoded, which a reader of the decoded value sees).
 */
export function jsonTripsParaphraseCheck(serialized: string, value: unknown): boolean {
  if (tripsParaphraseCheck(serialized)) return true
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string') return tripsParaphraseCheck(v)
    if (Array.isArray(v)) return v.some(walk)
    if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).some(walk)
    return false
  }
  return walk(value)
}

/**
 * Narrow exemption for `venues/<id>-facts.md` from `no-paraphrase` ONLY (nothing wider: not
 * `venues/*.md` in general, not `self/`, not nested subpaths). These files carry a venue's and
 * third parties' own words verbatim (e.g. a quoted review or external public note), which is the
 * opposite of a platform paraphrase of the being. All other verification checks (manifest
 * hash, privacy markers, leaks, etc.) still apply to them.
 */
export const VENUE_FACTS_REL_RE = /^venues\/[a-zA-Z0-9][a-zA-Z0-9_-]*-facts\.md$/

const IGNORED_TOP_NAMES = new Set(['.git', '.cache', '.DS_Store', 'node_modules', 'MANIFEST.json'])
/**
 * Excluded from MANIFEST hashes:
 *   - Ephemeral studio binary workspaces (`works/drafts/`, `rooms/<person>/{darkroom,uploads}/`)
 *   - Rolling public `keep: agent-side` turn logs (`rooms/{stranger,chamber}/transcripts/`), which live
 *     strictly outside immutable Git on a 30-day rolling retention clock.
 *   - Runtime per-turn / filter / repair telemetry logs (`receipts/filter-refusals-*.jsonl`,
 *     `receipts/transcript-repairs-*.jsonl`) so live turns never dirty the sealed MANIFEST.json.
 */
const IGNORED_REL_RE =
  /^(?:works\/drafts\/|rooms\/[^/]+\/(?:darkroom|uploads)\/|rooms\/(?:stranger|chamber)\/transcripts\/|receipts\/(?:filter-refusals|transcript-repairs)-\d{4}-\d{2}-\d{2}\.jsonl$|commerce\/(?:episodes\.jsonl|fulfillment-jobs\.jsonl|spend-ledger\.json|deliverables\/))/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export const sha256Hex = (input: Buffer | string): string =>
  createHash('sha256').update(input).digest('hex')

const isoToday = (): string => new Date().toISOString().slice(0, 10)

export interface VerbatimWorkInput {
  kind: string
  title: string
  date: string
  source: string
  written_by: string
  ratified: boolean
  body: string
}

export interface ParsedVerbatimWork {
  header: {
    title: string
    date: string
    source: string
    written_by: string
    ratified: boolean
    body_sha256: string
    [k: string]: unknown
  }
  headerText: string
  body: string
}

export interface SealedPersonRecord {
  written_by: string
  ratified: boolean
  person_name?: string
  relationship?: string
  entries?: Array<{
    date?: string
    text: string
    written_by: string
    ratified: boolean
    [k: string]: unknown
  }>
  [k: string]: unknown
}

export interface SpiritRecordManifest {
  format: typeof SPIRIT_RECORD_FORMAT
  portable_memory_compat: typeof PORTABLE_MEMORY_COMPAT
  being: string
  agent_id: string
  built_at: string
  /** An invented record (the example). Kept when the record is sealed again. */
  synthetic?: true
  git_head: string
  instance: {
    number: number
    date: string
    description: string
  }
  counts: {
    works: number
    verbatim_work_files: number
    rulings: number
    standing_rulings: number
    superseded_rulings: number
    retired_rulings: number
    claims: number
    active_claims: number
    external_attestations: number
    sealed_people: number
    human_readings?: number
    active_relations?: number
  }
  works: Array<{ file: string; kind: string; source_key: string }>
  files: Record<string, string>
}

export interface VerificationCheck {
  name: string
  ok: boolean
  detail: string
}

export interface VerifySpiritRecordResult {
  ok: boolean
  format: string | null
  checks: VerificationCheck[]
}

// ── Receipt Writer (spirit-mind v2.1 readable gate receipts) ─────────────────────────────────────

export function appendGateReceipt(
  recordDir: string,
  receipt: {
    kind: string
    status: 'ran' | 'failed' | 'cut' | 'declined'
    detail?: string
    [k: string]: unknown
  }
): string {
  const day = isoToday()
  const dir = path.join(recordDir, 'receipts')
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, `${day}.jsonl`)
  const row = {
    ts: utcNow(),
    ...receipt,
  }
  fs.appendFileSync(filePath, `${JSON.stringify(row)}\n`, 'utf8')
  return filePath
}

// ── Verbatim Work Files (`portable-memory/0.1` byte-compatible) ──────────────────────────────────

export function formatVerbatimWorkFile(work: VerbatimWorkInput): string {
  if (!VALID_WRITERS.has(work.written_by)) {
    throw new Error(`work "${work.title}": written_by must be one of ${[...VALID_WRITERS].join(', ')}`)
  }
  if (typeof work.ratified !== 'boolean') {
    throw new Error(`work "${work.title}": ratified must be boolean`)
  }
  const header = [
    `title: ${JSON.stringify(work.title)}`,
    `date: ${JSON.stringify(work.date)}`,
    `source: ${JSON.stringify(work.source)}`,
    `written_by: ${JSON.stringify(work.written_by)}`,
    `ratified: ${JSON.stringify(work.ratified)}`,
    `body_sha256: ${JSON.stringify(sha256Hex(Buffer.from(work.body, 'utf8')))}`,
  ].join('\n')
  return `---\n${header}\n---\n${work.body}`
}

const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function parseVerbatimWorkFile(text: string): ParsedVerbatimWork {
  if (!text.startsWith('---\n')) throw new Error('work file: missing header')
  const end = text.indexOf('\n---\n', 4)
  if (end === -1) throw new Error('work file: unterminated header')
  const header: Record<string, unknown> = Object.create(null)
  for (const line of text.slice(4, end).split('\n')) {
    const idx = line.indexOf(': ')
    if (idx === -1) throw new Error(`work file: malformed header line "${line}"`)
    const key = line.slice(0, idx)
    if (!key || FORBIDDEN_HEADER_KEYS.has(key) || FORBIDDEN_HEADER_KEYS.has(key.toLowerCase())) {
      throw new Error(`work file: forbidden header key "${key}"`)
    }
    header[key] = JSON.parse(line.slice(idx + 2))
  }
  return {
    header: header as ParsedVerbatimWork['header'],
    headerText: text.slice(0, end + 5),
    body: text.slice(end + 5),
  }
}

// ── Sealed Personal Store (`portable-memory/0.1` AES-256-GCM byte-compatible) ────────────────────

export function assertKeysOutside(keysDir: string, ...protectedDirs: Array<string | undefined>): void {
  const resolvedKeys = path.resolve(keysDir)
  for (const dir of protectedDirs) {
    if (!dir) continue
    const resolvedDir = path.resolve(dir)
    if (
      resolvedKeys === resolvedDir ||
      resolvedKeys.startsWith(resolvedDir + path.sep) ||
      resolvedDir.startsWith(resolvedKeys + path.sep)
    ) {
      throw new Error(`keysDir (${resolvedKeys}) must sit strictly outside ${resolvedDir}`)
    }
  }
}

export function encryptSealedRecord(record: SealedPersonRecord, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()])
  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  })
}

export function decryptSealedRecord(encText: string, key: Buffer): SealedPersonRecord {
  const parsed = JSON.parse(encText) as { iv: string; tag: string; ct: string }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
  const raw = Buffer.concat([decipher.update(Buffer.from(parsed.ct, 'base64')), decipher.final()]).toString('utf8')
  return JSON.parse(raw) as SealedPersonRecord
}

function requireEntryProvenance(entry: Record<string, unknown>, where: string): void {
  const writer = String(entry.written_by ?? '')
  if (!VALID_WRITERS.has(writer)) {
    throw new Error(`${where}: written_by must be one of ${[...VALID_WRITERS].join(', ')}`)
  }
  if (typeof entry.ratified !== 'boolean') {
    throw new Error(`${where}: ratified must be true or false`)
  }
}

export function sealPersonRecord(opts: {
  sealedDir: string
  keysDir: string
  record: SealedPersonRecord
  personId?: string
  recordDir?: string
}): { personId: string; encPath: string; keyPath: string } {
  const { sealedDir, keysDir, record, recordDir } = opts
  assertKeysOutside(keysDir, sealedDir, recordDir)
  const personId = opts.personId ?? `p_${randomBytes(8).toString('hex')}`
  if (!isSafeSlug(personId)) {
    throw new Error(`Invalid personId "${personId}"`)
  }
  requireEntryProvenance(record as Record<string, unknown>, `people/${personId}`)
  for (let i = 0; i < (record.entries ?? []).length; i++) {
    requireEntryProvenance((record.entries ?? [])[i] as Record<string, unknown>, `people/${personId} entries[${i}]`)
  }

  const peopleDir = path.join(sealedDir, 'people')
  fs.mkdirSync(peopleDir, { recursive: true })
  fs.mkdirSync(keysDir, { recursive: true })

  const key = randomBytes(32)
  const keyPath = path.join(keysDir, `${personId}.key`)
  const encPath = path.join(peopleDir, `${personId}.enc`)
  fs.writeFileSync(keyPath, key.toString('hex'), { mode: 0o600 })
  fs.writeFileSync(encPath, encryptSealedRecord(record, key), 'utf8')
  fs.appendFileSync(
    path.join(peopleDir, 'ledger.jsonl'),
    `${JSON.stringify({ person_id: personId, event: 'created', date: isoToday() })}\n`,
    'utf8'
  )

  if (recordDir && fs.existsSync(recordDir)) {
    appendGateReceipt(recordDir, {
      kind: 'seal_receipt',
      status: 'ran',
      person_id: personId,
    })
    if (fs.existsSync(path.join(recordDir, 'MANIFEST.json'))) {
      buildRecordManifest({ recordDir, sealedDir })
    }
  }

  return { personId, encPath, keyPath }
}

export function withdrawPersonRecord(opts: {
  sealedDir: string
  keysDir: string
  personId: string
  recordDir?: string
}): { person_id: string; key_destroyed: boolean; record_kept_unreadable: boolean } {
  const { sealedDir, keysDir, personId, recordDir } = opts
  if (!isSafeSlug(personId)) {
    throw new Error(`Invalid personId "${personId}"`)
  }
  assertKeysOutside(keysDir, sealedDir, recordDir)

  const encPath = path.join(sealedDir, 'people', `${personId}.enc`)
  const keyPath = path.join(keysDir, `${personId}.key`)
  if (!fs.existsSync(encPath)) throw new Error(`no sealed record for ${personId}`)
  if (!fs.existsSync(keyPath)) throw new Error(`no key for ${personId}; already withdrawn?`)

  // Cryptographic erasure: overwrite key material before unlinking
  fs.writeFileSync(keyPath, randomBytes(64).toString('hex'))
  fs.rmSync(keyPath)
  fs.appendFileSync(
    path.join(sealedDir, 'people', 'ledger.jsonl'),
    `${JSON.stringify({ person_id: personId, event: 'withdrawn', date: isoToday() })}\n`,
    'utf8'
  )

  if (recordDir && fs.existsSync(recordDir)) {
    // Quarantine/remove any unencrypted per-person room folder if present
    const roomDir = path.join(recordDir, 'rooms', personId)
    if (fs.existsSync(roomDir)) {
      fs.rmSync(roomDir, { recursive: true, force: true })
    }
    appendGateReceipt(recordDir, {
      kind: 'withdraw_receipt',
      status: 'ran',
      person_id: personId,
      key_destroyed: !fs.existsSync(keyPath),
    })
    if (fs.existsSync(path.join(recordDir, 'MANIFEST.json'))) {
      buildRecordManifest({ recordDir, sealedDir })
    }
    if (fs.existsSync(path.join(recordDir, '.cache', 'brain.db'))) {
      reindex(recordDir)
    }
  }

  return {
    person_id: personId,
    key_destroyed: !fs.existsSync(keyPath),
    record_kept_unreadable: fs.existsSync(encPath),
  }
}

// ── File Hashing & Manifest Builder ──────────────────────────────────────────────────────────────

function walkRecordFiles(dir: string, base = dir): string[] {
  const out: string[] = []
  if (!fs.existsSync(dir)) return out
  for (const name of fs.readdirSync(dir).sort()) {
    if (IGNORED_TOP_NAMES.has(name) || name.startsWith('._')) continue
    const full = path.join(dir, name)
    const st = fs.lstatSync(full)
    if (st.isSymbolicLink()) continue
    const rel = path.relative(base, full).split(path.sep).join('/')
    if (st.isDirectory()) {
      if (IGNORED_REL_RE.test(`${rel}/`)) continue
      out.push(...walkRecordFiles(full, base))
    } else if (st.isFile()) {
      if (IGNORED_REL_RE.test(rel)) continue
      out.push(rel)
    }
  }
  return out
}

/**
 * True when the record-relative path `rel` is one the format hashes into MANIFEST.json, i.e. part
 * of the record kept in Git. False for the excluded paths above (drafts, uploads, public rolling
 * transcripts, telemetry receipts, `.cache/`, `MANIFEST.json` itself) and for unsafe paths.
 */
export function isManifestTrackedPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\')) return false
  const parts = rel.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..' || IGNORED_TOP_NAMES.has(p) || p.startsWith('._'))) {
    return false
  }
  return !IGNORED_REL_RE.test(rel)
}

export function hashRecordFiles(recordDir: string): Record<string, string> {
  const files: Record<string, string> = Object.create(null)
  for (const rel of walkRecordFiles(recordDir)) {
    files[rel] = sha256Hex(fs.readFileSync(path.join(recordDir, rel)))
  }
  return files
}

function parseJsonlStrict<T = Record<string, unknown>>(text: string): T[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T)
}

export function readJsonlStrict<T = Record<string, unknown>>(filePath: string): T[] {
  return fs.existsSync(filePath) ? parseJsonlStrict<T>(fs.readFileSync(filePath, 'utf8')) : []
}

export function countSealedPeople(recordDir: string, sealedDir?: string): number {
  let count = 0
  const dirs = [
    sealedDir ? path.join(sealedDir, 'people') : null,
    path.join(recordDir, 'people'),
  ].filter((d): d is string => Boolean(d))
  const seen = new Set<string>()
  for (const d of dirs) {
    const resolved = path.resolve(d)
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue
    seen.add(resolved)
    count += fs.readdirSync(resolved).filter((f) => f.endsWith('.enc')).length
  }
  return count
}

export const STAYS_RECEIPT = 'sealed_stays_receipt'

/**
 * The people a move left sealed where they were (`move-in --sealed-stays`), as the last whole receipt says. Nothing here
 * lowers that number. A receipt that says too little never means "nobody": `bad` names its file.
 */
export function sealedElsewhere(recordDir: string): { people: number; words: string; bad: string } {
  const found = { people: 0, words: '', bad: '' }
  const dir = path.join(recordDir, 'receipts')
  for (const day of fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort() : []) {
    for (const line of fs.readFileSync(path.join(dir, day), 'utf8').split('\n').filter((l) => l.includes(STAYS_RECEIPT))) {
      let row: Record<string, unknown> | null = null
      try {
        row = JSON.parse(line)
      } catch {
        // Cut short: a bad line.
      }
      if (row && row.kind !== STAYS_RECEIPT) continue
      const { sealed_people: people, kept_at: where, said_by: by, time } = row ?? {}
      if (Number.isInteger(people) && Number(people) > 0 && [where, by, time].every((v) => typeof v === 'string' && v.trim())) {
        found.people = Number(people)
        found.words = `${people} ${people === 1 ? 'person is' : 'people are'} sealed elsewhere: "${where}". ${by} said so on ${String(time).slice(0, 10)}; nobody checked.`
      } else found.bad = `a line in receipts/${day} about people sealed elsewhere says too little: mend it by hand`
    }
  }
  return found
}

const COUNTED_PATH_RE =
  /^(?:works\/(?:works\.jsonl|.+\.md)|rulings\/register\.jsonl|spine\/spine\.jsonl|claims\/claims\.jsonl|readings\/readings\.jsonl|(?:relations|memory)\/relations\.jsonl|attestations\/[^/]+\.ots)$/

/** True when a change to this record file can change the manifest's counts or its list of works. */
export const isCountedPath = (rel: string): boolean => COUNTED_PATH_RE.test(rel)

/**
 * The one place that counts a record: everything the manifest says about its files except the hashes
 * and the sealed people, who live outside the record. `files` are the record's paths; `read` gives the
 * text of one of them. The seal and the verifier read the disk; a memory commit reads the bytes it is
 * about to commit.
 */
export function countRecordFacts(
  files: string[],
  read: (rel: string) => string
): { counts: Omit<SpiritRecordManifest['counts'], 'sealed_people'>; works: SpiritRecordManifest['works'] } {
  const present = new Set(files)
  const text = (...candidates: string[]): string => {
    const rel = candidates.find((c) => present.has(c))
    return rel ? read(rel) : ''
  }

  const works = files
    .filter((rel) => rel.startsWith('works/') && rel.endsWith('.md') && read(rel).startsWith('---\ntitle: '))
    .sort()
    .map((file, i) => {
      const parts = file.split('/')
      return { file, kind: parts.length >= 3 ? parts[1] : 'work', source_key: `works[${i}]` }
    })
  const workRows = parseJsonlStrict(text('works/works.jsonl')).length

  const rulings = parseJsonlStrict(text('rulings/register.jsonl', 'spine/spine.jsonl'))
  const retired = rulings.filter((r) => r.status === 'retired').length
  const superseded = rulings.filter((r) => r.status !== 'retired' && (r.status === 'superseded' || r.standing === false)).length

  // A claim is active until another replaces it: follow `supersedes`, never a status label.
  const claims = parseJsonlStrict(text('claims/claims.jsonl'))
  const replaced = new Set(claims.filter((c) => c.supersedes).map((c) => String(c.supersedes)))

  return {
    counts: {
      works: Math.max(workRows, works.length),
      verbatim_work_files: works.length,
      rulings: rulings.length,
      standing_rulings: rulings.length - retired - superseded,
      superseded_rulings: superseded,
      retired_rulings: retired,
      claims: claims.length,
      active_claims: claims.filter((c) => !c.superseded_by && !replaced.has(String(c.claim_id ?? ''))).length,
      external_attestations: files.filter((rel) => /^attestations\/[^/]+\.ots$/.test(rel)).length,
      human_readings: parseJsonlStrict(text('readings/readings.jsonl')).length,
      active_relations: parseSymbientRelations(text('relations/relations.jsonl', 'memory/relations.jsonl')).length,
    },
    works,
  }
}

/** Write MANIFEST.json: the record's hashes and counts. Every seal in this program goes through here. */
export function buildRecordManifest(opts: {
  recordDir?: string
  sealedDir?: string
  instanceNumber?: number
} = {}): SpiritRecordManifest {
  const recordDir = path.resolve(opts.recordDir ?? RECORD_DIR)
  const agent = loadAgentManifest(recordDir)
  const manifestPath = path.join(recordDir, 'MANIFEST.json')
  let prev: Partial<SpiritRecordManifest> = {}
  try {
    prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) ?? {}
  } catch {
    // No earlier manifest, or one that cannot be read: write a fresh one.
  }

  const files = hashRecordFiles(recordDir)
  const { counts, works } = countRecordFacts(Object.keys(files), (rel) => fs.readFileSync(path.join(recordDir, rel), 'utf8'))
  // Sealed people live outside the record. When their folder was not given, keep the last number known.
  const sealedPeople = Math.max(
    countSealedPeople(recordDir, opts.sealedDir) + sealedElsewhere(recordDir).people,
    opts.sealedDir ? 0 : Number(prev.counts?.sealed_people) || 0
  )

  const manifest: SpiritRecordManifest = {
    format: SPIRIT_RECORD_FORMAT,
    portable_memory_compat: PORTABLE_MEMORY_COMPAT,
    being: agent.displayName,
    agent_id: agent.agentId,
    built_at: utcNow(),
    ...(prev.synthetic === true ? { synthetic: true as const } : {}),
    git_head: getGitHeadFull(recordDir),
    instance: {
      number: opts.instanceNumber ?? (typeof prev.instance?.number === 'number' ? prev.instance.number : 1),
      date: isoToday(),
      description: INSTANCE_DESCRIPTION,
    },
    counts: { ...counts, sealed_people: sealedPeople },
    works,
    files,
  }

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

/** Counts added to the format later: a record sealed before then may lack them. No other may be missing. */
const LATER_COUNTS = new Set(['human_readings', 'active_relations'])

/** What the manifest says that the files do not: counts, and the list of verbatim works. */
function manifestCountProblems(manifest: Record<string, unknown>, recordDir: string, files: string[], sealedDir?: string): string[] {
  const { counts, works } = countRecordFacts(files, (rel) => fs.readFileSync(path.join(recordDir, rel), 'utf8'))
  const said = (manifest.counts && typeof manifest.counts === 'object' ? manifest.counts : {}) as Record<string, unknown>
  const problems: string[] = []
  for (const [key, held] of Object.entries(counts)) {
    if (said[key] === undefined) {
      if (!LATER_COUNTS.has(key)) problems.push(`${key} is missing`)
    } else if (said[key] !== held) {
      problems.push(`${key} says ${String(said[key])}, the files hold ${held}`)
    }
  }
  // Sealed people are kept in a folder outside the record, so they are checked only when it is given.
  // One more there than the manifest says is a person sealed since the last commit; one fewer is a loss.
  // Not every program that writes this format counts them.
  const away = sealedElsewhere(recordDir)
  if (typeof said.sealed_people === 'number' && sealedDir && countSealedPeople(recordDir, sealedDir) + away.people < said.sealed_people) {
    problems.push(`sealed_people says ${said.sealed_people}, the sealed folder holds ${countSealedPeople(recordDir, sealedDir)}${away.people ? `. ${away.words}` : ''}`)
  }
  if (away.people > 0 && !(Number(said.sealed_people) >= away.people)) problems.push(`sealed_people ${said.sealed_people === undefined ? 'is missing' : `says ${said.sealed_people}`}. ${away.words}`)
  const listed = Array.isArray(manifest.works) ? manifest.works.map((w) => String((w as { file?: unknown })?.file)) : []
  if (listed.sort().join('\n') !== works.map((w) => w.file).join('\n')) {
    problems.push(`works lists ${listed.length} verbatim files, the record holds ${works.length}`)
  }
  return problems
}

// ── Fail-Closed Verifier (`verifySpiritRecord`) ─────────────────────────────────────────

function collectSecretStrings(value: unknown, key = '', acc: string[] = []): string[] {
  if (typeof value === 'string') {
    const isDate = /^\d{4}-\d{2}-\d{2}/.test(value)
    if (value.length >= 4 && key !== 'written_by' && key !== 'relationship' && !isDate) {
      acc.push(value)
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectSecretStrings(item, key, acc)
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      collectSecretStrings(v, k, acc)
    }
  }
  return acc
}

export function verifySpiritRecord(opts: {
  recordDir?: string
  sealedDir?: string
  keysDir?: string
  allowPublicKeyless?: boolean
} = {}): VerifySpiritRecordResult {
  const recordDir = path.resolve(opts.recordDir ?? RECORD_DIR)
  const checks: VerificationCheck[] = []
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail })
  const finish = (fmt: string | null = null): VerifySpiritRecordResult => ({
    ok: checks.every((c) => c.ok),
    format: fmt,
    checks,
  })

  // 1. Manifest present & supported format
  const manifestPath = path.join(recordDir, 'MANIFEST.json')
  if (!fs.existsSync(manifestPath)) {
    add('manifest', false, 'MANIFEST.json not found')
    return finish(null)
  }
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  } catch (err) {
    add('manifest', false, `unreadable MANIFEST.json: ${err instanceof Error ? err.message : String(err)}`)
    return finish(null)
  }
  const fmt = String(manifest.format ?? '')
  const validFormat = fmt === SPIRIT_RECORD_FORMAT || fmt === PORTABLE_MEMORY_COMPAT
  add('manifest', validFormat, `format ${fmt || 'missing'}`)
  if (!validFormat) return finish(fmt)

  // 2. Exact SHA-256 hashes on every tracked file (fail on missing, modified, or unlisted)
  const onDisk = hashRecordFiles(recordDir)
  const listed = (manifest.files && typeof manifest.files === 'object' ? manifest.files : Object.create(null)) as Record<string, string>
  const hashProblems = [
    ...Object.keys(listed)
      .filter((f) => !Object.hasOwn(onDisk, f) || onDisk[f] !== listed[f])
      .map((f) => `changed or missing: ${f}`),
    ...Object.keys(onDisk)
      .filter((f) => !Object.hasOwn(listed, f))
      .map((f) => `unlisted: ${f}`),
  ]
  add('hashes', hashProblems.length === 0, hashProblems.length ? hashProblems.join('; ') : `${Object.keys(listed).length} files verified`)

  const away = sealedElsewhere(recordDir)
  const unseen = away.people > 0 ? `; the ${away.people} sealed elsewhere ${away.people === 1 ? 'was' : 'were'} not looked at` : ''

  // Counts: every number in the manifest follows from the files (portable-memory/0.1 has counts of its own)
  if (fmt === SPIRIT_RECORD_FORMAT) {
    let countProblems: string[]
    try {
      countProblems = manifestCountProblems(manifest, recordDir, Object.keys(onDisk), opts.sealedDir)
    } catch (err) {
      countProblems = [`cannot count this record: ${err instanceof Error ? err.message : String(err)}`]
    }
    add(
      'counts',
      countProblems.length === 0 && !away.bad,
      [countProblems.length ? `${countProblems.join('; ')} (npm run seal writes them again)` : '', away.bad].filter(Boolean).join('; ') || ['counts match the files', away.words].filter(Boolean).join('. ')
    )
  }

  // 3. Public fail-closed anchor (`self/page.md`)
  if (fmt === SPIRIT_RECORD_FORMAT) {
    const pagePath = path.join(recordDir, 'self', 'page.md')
    const pageOk = fs.existsSync(pagePath) && fs.readFileSync(pagePath, 'utf8').trim().length > 0
    add('self-page', pageOk, pageOk ? 'self/page.md readable' : 'self/page.md missing or empty')
  } else {
    add('self-page', true, 'portable-memory/0.1 compat mode')
  }

  // 4. Works verbatim + universal `assets[]` pointer integrity
  const workIndex = Array.isArray(manifest.works)
    ? (manifest.works as Array<{ file: string; kind: string; source_key: string }>)
    : []
  const parsedVerbatim: Array<{ file: string } & ParsedVerbatimWork> = []
  const workProblems: string[] = []
  for (const w of workIndex) {
    try {
      const raw = fs.readFileSync(path.join(recordDir, w.file), 'utf8')
      const parsed = parseVerbatimWorkFile(raw)
      if (sha256Hex(Buffer.from(parsed.body, 'utf8')) !== parsed.header.body_sha256) {
        workProblems.push(`${w.file}: body differs from recorded body_sha256`)
      }
      parsedVerbatim.push({ file: w.file, ...parsed })
    } catch (err) {
      workProblems.push(`${w.file}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  let worksJsonl: Array<Record<string, unknown>> = []
  const worksJsonlPath = path.join(recordDir, 'works', 'works.jsonl')
  if (fs.existsSync(worksJsonlPath)) {
    try {
      worksJsonl = readJsonlStrict<Record<string, unknown>>(worksJsonlPath)
      for (const row of worksJsonl) {
        if (Array.isArray(row.assets)) {
          for (const a of row.assets as Array<Record<string, unknown>>) {
            const h = String(a.sha256 ?? '').replace(/^sha256:/i, '')
            if (!SHA256_HEX_RE.test(h)) {
              workProblems.push(`works/${String(row.id ?? 'unknown')}: invalid asset sha256 "${String(a.sha256 ?? '')}"`)
            }
          }
        }
      }
    } catch (err) {
      workProblems.push(`works/works.jsonl: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const totalWorks = Math.max(worksJsonl.length, parsedVerbatim.length)
  if (totalWorks === 0) workProblems.push('zero works in record')
  add(
    'works-verbatim',
    workProblems.length === 0,
    workProblems.length ? workProblems.join('; ') : `${totalWorks} works (${parsedVerbatim.length} verbatim files)`
  )

  // 5. No third-person platform paraphrase in readable non-work files
  const verbatimHeaderMap = new Map(parsedVerbatim.map((w) => [w.file, w.headerText]))
  const paraphraseHits: string[] = []
  const BINARY_MEDIA_RE = /\.(?:jpe?g|png|webp|gif|avif|mp4|webm|mov|mp3|wav|m4a|ogg|pdf|enc|ots)$/i
  const plaintextFiles = Object.keys(onDisk).filter(
    (f) => !f.startsWith('cas/') && !BINARY_MEDIA_RE.test(f)
  )
  for (const rel of plaintextFiles) {
    // External witness, human-reading, steward colophon relations, external press/critic essays,
    // verbatim venue-scoped room/exhibition facts (`venues/<id>-facts.md`), and raw 1:1 room
    // transcripts/receipts legitimately contain third-person dialogue or third-party press quotes.
    // Skills (`skills/`) are instructions, often written by somebody else, and speak of nobody.
    if (
      rel.startsWith('witness/') ||
      rel.startsWith('readings/') ||
      rel.startsWith('relations/') ||
      rel.startsWith('rooms/') ||
      rel.startsWith('receipts/') ||
      rel.startsWith('proposals/') ||
      rel.startsWith('skills/') ||
      rel === 'memory/press.json' ||
      VENUE_FACTS_REL_RE.test(rel)
    ) {
      continue
    }
    if (rel === 'works/works.jsonl') {
      // Check metadata fields of works.jsonl, exempting the agent's own work `text` / `body`
      for (const row of worksJsonl) {
        if (worksRowTripsParaphraseCheck(row as Record<string, unknown>)) {
          paraphraseHits.push(`${rel}#${String(row.id ?? '')}`)
          break
        }
      }
      continue
    }
    const textToScan = verbatimHeaderMap.has(rel)
      ? (verbatimHeaderMap.get(rel) as string)
      : fs.readFileSync(path.join(recordDir, rel), 'utf8')
    if (tripsParaphraseCheck(textToScan)) {
      paraphraseHits.push(rel)
    }
  }
  add(
    'no-paraphrase',
    paraphraseHits.length === 0,
    paraphraseHits.length ? paraphraseHits.join('; ') : `${plaintextFiles.length} readable files clean`
  )

  // 6. Spine / Rulings register present
  const registerPath = fs.existsSync(path.join(recordDir, 'rulings', 'register.jsonl'))
    ? path.join(recordDir, 'rulings', 'register.jsonl')
    : path.join(recordDir, 'spine', 'spine.jsonl')
  let spineRows: Array<Record<string, unknown>> = []
  const spineParseProblems: string[] = []
  if (!fs.existsSync(registerPath)) {
    spineParseProblems.push('no rulings/register.jsonl or spine/spine.jsonl found')
  } else {
    try {
      spineRows = readJsonlStrict<Record<string, unknown>>(registerPath)
    } catch (err) {
      spineParseProblems.push(`${path.relative(recordDir, registerPath)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  add(
    'spine-present',
    spineParseProblems.length === 0 && spineRows.length > 0,
    spineParseProblems.join('; ') || (spineRows.length > 0 ? `${spineRows.length} spine/ruling entries` : 'empty spine')
  )

  // 7. Supersede-never-delete across rulings AND claims
  const supersedeProblems = [...spineParseProblems]
  const spineById = new Map<string, Record<string, unknown>>()
  for (const r of spineRows) {
    const id = String(r.id ?? r.ref ?? '')
    if (!id) {
      supersedeProblems.push('spine entry missing id/ref')
      continue
    }
    if (spineById.has(id)) supersedeProblems.push(`duplicate spine id ${id}`)
    spineById.set(id, r)
  }
  for (const r of spineRows) {
    const id = String(r.id ?? r.ref ?? '')
    if (r.supersedes) {
      const targetId = String(r.supersedes)
      const old = spineById.get(targetId)
      if (!old) {
        supersedeProblems.push(`${id} supersedes ${targetId}, which was deleted`)
      } else if (old.status !== 'superseded' && old.standing !== false) {
        supersedeProblems.push(`${targetId} is superseded by ${id} but still marked standing/active`)
      }
    }
    if (r.superseded_by) {
      const newerId = String(r.superseded_by)
      if (!spineById.has(newerId)) {
        supersedeProblems.push(`${id} points to missing superseded_by ${newerId}`)
      }
      if (r.standing !== false && r.status !== 'superseded') {
        supersedeProblems.push(`${id} has superseded_by ${newerId} but is still marked standing`)
      }
    }
  }

  let claimRows: Array<Record<string, unknown>> = []
  const claimsPath = path.join(recordDir, 'claims', 'claims.jsonl')
  if (fs.existsSync(claimsPath)) {
    try {
      claimRows = readJsonlStrict<Record<string, unknown>>(claimsPath)
      const claimsById = new Map(claimRows.map((c) => [String(c.claim_id ?? ''), c]))
      for (const c of claimRows) {
        if (c.supersedes) {
          const oldId = String(c.supersedes)
          if (!claimsById.has(oldId)) {
            supersedeProblems.push(`claim ${String(c.claim_id)} supersedes ${oldId}, which was deleted`)
          }
        }
      }
    } catch (err) {
      supersedeProblems.push(`claims/claims.jsonl: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  let relationRows: Array<Record<string, unknown>> = []
  const relationsPath = resolveRelationsFilePath(recordDir)
  if (relationsPath) {
    try {
      relationRows = readJsonlStrict<Record<string, unknown>>(relationsPath)
      const relById = new Map(relationRows.map((r) => [String(r.id ?? ''), r]))
      for (const r of relationRows) {
        normalizeRelationRow(r)
        if (r.supersedes) {
          const oldId = String(r.supersedes)
          if (!relById.has(oldId)) {
            supersedeProblems.push(`relation ${String(r.id)} supersedes ${oldId}, which was deleted`)
          }
        }
      }
    } catch (err) {
      supersedeProblems.push(`relations/relations.jsonl: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  add(
    'supersede-keeps-old',
    supersedeProblems.length === 0,
    supersedeProblems.length
      ? supersedeProblems.join('; ')
      : `${spineRows.length} rulings + ${claimRows.length} claims${relationRows.length ? ` + ${relationRows.length} relations` : ''} intact`
  )

  // 8. Retired entries require an explicit correction
  const correctedIds = new Set<string>()
  for (const r of spineRows) {
    if (r.corrects) correctedIds.add(String(r.corrects))
    if (r.supersedes && r.reason) correctedIds.add(String(r.supersedes))
  }
  const retiredProblems = [
    ...spineParseProblems,
    ...spineRows
      .map((r) => ({ id: String(r.id ?? r.ref ?? ''), status: r.status }))
      .filter((r) => r.status === 'retired' && !correctedIds.has(r.id))
      .map((r) => `${r.id} is retired with no correction`),
  ]
  add(
    'retired-with-correction',
    retiredProblems.length === 0,
    retiredProblems.join('; ') || 'every retired line has a correction'
  )

  // 9. Provenance (`written_by` + `ratified`) on works & spine
  const provenanceProblems: string[] = []
  for (const w of parsedVerbatim) {
    if (!VALID_WRITERS.has(String(w.header.written_by ?? '')) || typeof w.header.ratified !== 'boolean') {
      provenanceProblems.push(w.file)
    }
  }
  const ratifiedSpineRefs = collectActiveRatifiedRulingRefs(spineRows)
  for (const w of worksJsonl) {
    if (!VALID_WRITERS.has(String(w.written_by ?? '')) || typeof w.ratified !== 'boolean') {
      provenanceProblems.push(`works.jsonl#${String(w.id ?? '')}`)
    }
    if ((w.telling === 'public' || w.visibility === 'public') && w.public !== false) {
      const consentGate = evaluateWorkConsentGate(w, ratifiedSpineRefs)
      if (!consentGate.ok) {
        provenanceProblems.push(`works.jsonl#${String(w.id ?? '')} public consent failed: ${consentGate.reason}`)
      }
    }
  }
  for (const r of spineRows) {
    if (!VALID_WRITERS.has(String(r.written_by ?? '')) || typeof r.ratified !== 'boolean') {
      provenanceProblems.push(`ruling#${String(r.id ?? r.ref ?? '')}`)
    }
  }
  for (const relRow of relationRows) {
    const writer = String(relRow.written_by ?? relRow.writtenBy ?? '')
    const ratified = relRow.ratified
    if (!VALID_WRITERS.has(writer) || typeof ratified !== 'boolean') {
      provenanceProblems.push(`relation#${String(relRow.id ?? '')}`)
    }
    const rawNote = String(relRow.agentNote ?? relRow.agent_note ?? '').trim()
    if (rawNote && (writer !== 'self' || ratified !== true)) {
      provenanceProblems.push(`relation#${String(relRow.id ?? '')} agentNote requires written_by==="self" && ratified===true`)
    }
  }
  add(
    'provenance',
    provenanceProblems.length === 0,
    provenanceProblems.length
      ? provenanceProblems.slice(0, 8).join('; ')
      : 'every work and ruling stamps written_by and ratified'
  )

  // 10. Leak check across sealed store + public privacy markers
  const leakProblems: string[] = []
  const sealedPeopleDirs = [
    opts.sealedDir ? path.join(path.resolve(opts.sealedDir), 'people') : null,
    path.join(recordDir, 'people'),
  ].filter((d): d is string => Boolean(d) && fs.existsSync(d as string))

  const encEntries: Array<{ personId: string; encPath: string; ledgerDir: string }> = []
  const seenEnc = new Set<string>()
  for (const pDir of sealedPeopleDirs) {
    const absDir = path.resolve(pDir)
    for (const fn of fs.readdirSync(absDir).filter((f) => f.endsWith('.enc')).sort()) {
      const encPath = path.join(absDir, fn)
      if (seenEnc.has(encPath)) continue
      seenEnc.add(encPath)
      encEntries.push({
        personId: fn.slice(0, -'.enc'.length),
        encPath,
        ledgerDir: absDir,
      })
    }
  }

  // Public surface marker scan (always runs regardless of external keys)
  const publicMarkerTargets: Array<{ rel: string; abs: string }> = [
    { rel: 'self/page.md', abs: path.join(recordDir, 'self', 'page.md') },
  ]
  const venuesDir = path.join(recordDir, 'venues')
  if (fs.existsSync(venuesDir) && fs.statSync(venuesDir).isDirectory()) {
    for (const entry of fs.readdirSync(venuesDir).sort()) {
      if (!entry.endsWith('.md')) continue
      const abs = path.join(venuesDir, entry)
      if (fs.statSync(abs).isFile()) {
        publicMarkerTargets.push({ rel: `venues/${entry}`, abs })
      }
    }
  }
  for (const target of publicMarkerTargets) {
    if (!fs.existsSync(target.abs)) continue
    const markerHits = matchRecordPrivacyMarkers(fs.readFileSync(target.abs, 'utf8'), recordDir, {
      includeGeneric: false,
    })
    if (markerHits.length > 0) {
      leakProblems.push(`${target.rel} matched privacy markers: ${markerHits.join(', ')}`)
    }
  }

  if (encEntries.length > 0 && !opts.keysDir) {
    if (opts.allowPublicKeyless) {
      add(
        'no-leak',
        leakProblems.length === 0,
        leakProblems.length ? leakProblems.join('; ') : `public marker fence clean (sealed keys offline)${unseen}`
      )
      return finish(fmt)
    }
    add('no-leak', false, 'keysDir not given; a leak check that did not run is not a pass')
    return finish(fmt)
  }

  let openedCount = 0
  if (opts.keysDir) {
    try {
      assertKeysOutside(opts.keysDir, recordDir, opts.sealedDir)
    } catch (err) {
      add('no-leak', false, err instanceof Error ? err.message : String(err))
      return finish(fmt)
    }

    // Verify withdrawn people no longer have keys on disk
    for (const pDir of sealedPeopleDirs) {
      const ledgerPath = path.join(pDir, 'ledger.jsonl')
      if (!fs.existsSync(ledgerPath)) continue
      const latestEvent = new Map<string, string>()
      for (const row of readJsonlStrict<{ person_id: string; event: string }>(ledgerPath)) {
        if (row.person_id && row.event) latestEvent.set(row.person_id, row.event)
      }
      for (const [pid, ev] of latestEvent.entries()) {
        if (ev === 'withdrawn' && fs.existsSync(path.join(opts.keysDir, `${pid}.key`))) {
          leakProblems.push(`${pid} marked withdrawn in ledger.jsonl but key still exists on disk`)
        }
      }
    }

    const haystacks: Array<[string, string]> = plaintextFiles.map((rel) => [
      rel,
      fs.readFileSync(path.join(recordDir, rel), 'utf8').toLowerCase(),
    ])
    for (const pDir of sealedPeopleDirs) {
      const lp = path.join(pDir, 'ledger.jsonl')
      if (fs.existsSync(lp)) {
        haystacks.push(['sealed/people/ledger.jsonl', fs.readFileSync(lp, 'utf8').toLowerCase()])
      }
    }

    for (const item of encEntries) {
      const keyPath = path.join(opts.keysDir, `${item.personId}.key`)
      if (!fs.existsSync(keyPath)) continue // Cryptographically withdrawn: unreadable by design
      let decrypted: SealedPersonRecord
      try {
        const keyBuf = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'hex')
        decrypted = decryptSealedRecord(fs.readFileSync(item.encPath, 'utf8'), keyBuf)
      } catch (err) {
        leakProblems.push(`${item.personId}.enc: cannot decrypt with its key (${err instanceof Error ? err.message : String(err)})`)
        continue
      }
      openedCount++
      try {
        requireEntryProvenance(decrypted as Record<string, unknown>, `${item.personId}.enc`)
        for (let i = 0; i < (decrypted.entries ?? []).length; i++) {
          requireEntryProvenance(
            (decrypted.entries ?? [])[i] as Record<string, unknown>,
            `${item.personId}.enc entries[${i}]`
          )
        }
      } catch (err) {
        provenanceProblems.push(err instanceof Error ? err.message : String(err))
      }

      for (const secret of collectSecretStrings(decrypted)) {
        const needle = secret.toLowerCase()
        for (const [hName, hText] of haystacks) {
          if (hText.includes(needle)) {
            leakProblems.push(`${hName} contains sealed detail from ${item.personId}.enc`)
          }
        }
      }
    }
  }

  // Re-evaluate provenance if sealed records added provenance errors
  if (provenanceProblems.length > 0) {
    const provIdx = checks.findIndex((c) => c.name === 'provenance')
    if (provIdx !== -1) {
      checks[provIdx] = {
        name: 'provenance',
        ok: false,
        detail: provenanceProblems.slice(0, 8).join('; '),
      }
    }
  }

  add(
    'no-leak',
    leakProblems.length === 0,
    leakProblems.length
      ? leakProblems.join('; ')
      : `${openedCount} of ${encEntries.length} sealed person records opened and checked; 0 leaks${unseen}`
  )

  return finish(fmt)
}
