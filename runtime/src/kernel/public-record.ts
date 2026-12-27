/**
 * What a public turn may read of the record (`runtime/src/kernel/public-record.ts`).
 *
 * The wall between a stranger and the rest of the house. A public turn (its prompt and its recall)
 * reads the record only through this module, which can open the files named here and no others, and
 * hands out only what is public: rows that say `telling: "public"`, are not marked otherwise, are
 * ratified where that applies and have the consents they need, with every line that carries one of
 * the record's privacy markers taken out. Rooms, journals, self-memory, the sealed store and the
 * private recall index are not on the list, so no mislabelled row in them can be read at all.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { keptFor, tellingOfText } from '../../../record/telling.mjs'
import { dropPrivateLinesForPublic } from './privacy-parity.ts'
import {
  activeClaims,
  collectActiveRatifiedRulingRefs,
  evaluateWorkConsentGate,
  isActiveRatifiedRuling,
  isStandingLaw,
  loadAgentExhibitions,
  loadSymbientRelations,
} from './relations.ts'

/** The agent's own notes on how it speaks and what it will not do. Every private room has them whole. */
export const SELF_NOTES = ['self/voice.md', 'self/refusal.md'] as const

/** The record's files this module opens. */
export const PUBLIC_FILES = [
  'self/page.md',
  'self/settled.md',
  'self/settled-conduct.md',
  ...SELF_NOTES,
  'rulings/register.jsonl',
  'claims/claims.jsonl',
  'works/works.jsonl',
  'memory/curated.jsonl',
  'relations/relations.jsonl',
  'memory/relations.jsonl',
  'exhibitions/exhibitions.json',
  'memory/exhibitions.json',
] as const

/** Settings a public turn also loads, through their own readers in `protocol.ts` and `stop.ts`. */
export const PUBLIC_SETTINGS = /^(?:agent\.json|practice\.json|stop\.json|privacy\/markers\.json|venues\/[^/]+\.md|rooms\/chamber\/venue\.md)$/

type Row = Record<string, unknown>
type PublicFile = (typeof PUBLIC_FILES)[number]

/** The file's text, or null when it is missing or cannot be read. */
function open(recordDir: string, file: PublicFile): string | null {
  try {
    return fs.readFileSync(path.join(recordDir, file), 'utf8')
  } catch {
    return null
  }
}

function rows(recordDir: string, file: PublicFile): Row[] {
  const out: Row[] = []
  for (const line of (open(recordDir, file) ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = keptFor(JSON.parse(line)) as Row
      if (row && typeof row === 'object') out.push(row)
    } catch {
      // a line that is not a row is not public
    }
  }
  return out
}

/** The row says it is public, and nothing on it says otherwise. No word on it means private. */
const saysPublic = (r: Row): boolean =>
  r.telling === 'public' && r.public !== false && r.ratified !== false && (!r.visibility || r.visibility === 'public')

/**
 * The fields of a row that may be shown, without any line that carries a privacy marker. Null when a
 * whole field had to go: what is left would mislead.
 */
function shown(recordDir: string, row: object, fields: readonly string[]): Row | null {
  const out: Row = { telling: 'public' }
  for (const field of fields) {
    const value = (row as Row)[field]
    if (value === undefined || value === null) continue
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    const clean = dropPrivateLinesForPublic(text, recordDir)
    if (text.trim() && !clean.trim()) return null
    out[field] = typeof value === 'string' ? clean : value
  }
  return out
}

const FIELDS = {
  rulings: ['ref', 'id', 'date', 'text', 'statement', 'fact', 'decision', 'ruling', 'summary', 'status', 'domain'],
  claims: ['claim_id', 'subject', 'attribute', 'value', 'status', 'ts_recorded'],
  works: [
    ...['id', 'title', 'subtitle', 'kind', 'date', 'text', 'note', 'artist_note', 'prompt', 'medium', 'dimensions', 'edition_number'],
    ...['body_id', 'body_title', 'image_path', 'image_url', 'image_cid', 'subject_image_path', 'sha256', 'written_by', 'heard_outside'],
  ],
  memory: ['id', 'category', 'source', 'date', 'text'],
  relations: ['id', 'displayName', 'entityType', 'role', 'roles', 'activeRange', 'works', 'exhibitions', 'publicBio', 'agentNote'],
  exhibitions: ['slug', 'title', 'venue', 'city', 'dates', 'opens', 'curator', 'description', 'premise', 'onView', 'publicFacts'],
} as const

export type PublicShelf = keyof typeof FIELDS

/** The public rows of one shelf. */
export function publicRows(recordDir: string, shelf: PublicShelf): Row[] {
  const law = (r: Row) => isStandingLaw(r) && isActiveRatifiedRuling(r)
  const pick: Record<PublicShelf, () => object[]> = {
    rulings: () => rows(recordDir, 'rulings/register.jsonl').filter((r) => saysPublic(r) && law(r)),
    claims: () => activeClaims(rows(recordDir, 'claims/claims.jsonl')).filter(saysPublic),
    works: () => {
      const ratified = collectActiveRatifiedRulingRefs(rows(recordDir, 'rulings/register.jsonl'))
      return rows(recordDir, 'works/works.jsonl').filter((w) => saysPublic(w) && evaluateWorkConsentGate(w, ratified).ok)
    },
    memory: () => rows(recordDir, 'memory/curated.jsonl').filter(saysPublic),
    relations: () => {
      const file = open(recordDir, 'relations/relations.jsonl') === null ? 'memory/relations.jsonl' : 'relations/relations.jsonl'
      const said = new Set(rows(recordDir, file).filter(saysPublic).map((r) => r.id))
      return loadSymbientRelations(recordDir).filter((r) => said.has(r.id))
    },
    exhibitions: () => loadAgentExhibitions(recordDir, { publicOnly: true }),
  }
  return pick[shelf]().map((r) => shown(recordDir, r, FIELDS[shelf])).filter((r): r is Row => r !== null)
}

/** The page the agent wrote for everyone. A public room does not open without it. */
export function publicPage(recordDir: string): { text: string; raw: string } {
  const raw = open(recordDir, 'self/page.md')
  if (raw === null) throw new Error('Public room cannot open: self/page.md is unreadable')
  return { text: dropPrivateLinesForPublic(raw.trim(), recordDir), raw: raw.trim() }
}

/** A note of the agent's about itself, public only if its front matter says `ratified: true` and `telling: public`. */
export function publicSelfNote(recordDir: string, file: 'self/settled.md' | 'self/settled-conduct.md' | (typeof SELF_NOTES)[number]): string {
  const text = open(recordDir, file) ?? ''
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
  if (!/^ratified:\s*true\s*$/m.test(front) || !/^telling:\s*public\s*$/m.test(front) || tellingOfText(text, '') !== 'public') return ''
  return dropPrivateLinesForPublic(text.trim(), recordDir)
}

/** Changes whenever a file the public index is built from does. Looks at the files, opens none. */
export function publicFingerprint(recordDir: string): string {
  const hash = crypto.createHash('sha256')
  for (const file of [...PUBLIC_FILES, 'privacy/markers.json']) {
    const st = fs.statSync(path.join(recordDir, file), { bigint: true, throwIfNoEntry: false })
    hash.update(`${file} ${st ? `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs}` : 'none'}\n`)
  }
  return hash.digest('hex')
}
