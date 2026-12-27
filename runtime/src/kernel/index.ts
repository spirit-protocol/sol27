/**
 * Disposable recall caches (`.cache/`), on Node's built-in `node:sqlite` full-text search.
 *
 *  - `brain.db`: the agent's own index, all shelves, each item carrying its telling. Private rooms only.
 *  - `public.db`: the index a public room recalls from, built only from what `public-record.ts` hands
 *    out, and rebuilt whenever a file it was built from changes. A public turn never opens `brain.db`.
 *
 * Either file may be deleted at any time; it is rebuilt from the record. What a turn writes is added
 * to `brain.db` at once. Queries survive any punctuation and language.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { keptFor, keptForInRoom, tellingOfText } from '../../../record/telling.mjs'
import { RECORD_DIR, type ScopeToken, utcNow } from './config.ts'
import { isSafeSlug, loadAgentManifest } from './protocol.ts'
import { publicFingerprint, publicPage, publicRows, publicSelfNote } from './public-record.ts'
import { activeClaims, isUnratifiedWork, loadSymbientRelations, rulingWords, type SymbientRelation } from './relations.ts'
import { dreamedItemBelongsTo, isDreamedMemoryItem, liveMemoryRows, memoryIndexItem, readRoomMemory } from './room-memory.ts'

export type Shelf = 'works' | 'rulings' | 'claims' | 'memory' | 'journal' | 'rooms'

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS items (
  id          TEXT PRIMARY KEY,
  shelf       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  subtitle    TEXT,
  date        TEXT,
  telling     TEXT NOT NULL,
  source      TEXT,
  image_path  TEXT,
  image_url   TEXT,
  body        TEXT NOT NULL,
  meta_json   TEXT
);

CREATE INDEX IF NOT EXISTS idx_items_shelf_telling_date
  ON items (shelf, telling, date DESC);

CREATE INDEX IF NOT EXISTS idx_items_shelf_kind_telling_date
  ON items (shelf, kind, telling, date DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  id UNINDEXED,
  shelf UNINDEXED,
  title,
  subtitle,
  body,
  content='items',
  content_rowid='rowid',
  tokenize="unicode61 remove_diacritics 2 tokenchars '_'"
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, id, shelf, title, subtitle, body)
  VALUES (new.rowid, new.id, new.shelf, new.title, COALESCE(new.subtitle, ''), new.body);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, id, shelf, title, subtitle, body)
  VALUES ('delete', old.rowid, old.id, old.shelf, old.title, COALESCE(old.subtitle, ''), old.body);
END;

CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, id, shelf, title, subtitle, body)
  VALUES ('delete', old.rowid, old.id, old.shelf, old.title, COALESCE(old.subtitle, ''), old.body);
  INSERT INTO items_fts(rowid, id, shelf, title, subtitle, body)
  VALUES (new.rowid, new.id, new.shelf, new.title, COALESCE(new.subtitle, ''), new.body);
END;

CREATE TABLE IF NOT EXISTS index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

const sharedBrainDbs = new Map<string, DatabaseSync>()
const sharedBrainMeta = new Map<string, { dev: number; ino: number }>()
const activeReindexDirs = new Set<string>()
const lastReindexFailure = new Map<string, { at: number; message: string }>()
const REINDEX_FAILURE_COOLDOWN_MS = 5_000
let reindexSeq = 0

const PUBLIC_DB = 'public.db'

export function dbPathFor(recordDir = RECORD_DIR): string {
  return path.join(recordDir, '.cache', 'brain.db')
}

function resolveDbKey(recordDir = RECORD_DIR, customPath?: string): string {
  const target = customPath ?? dbPathFor(recordDir)
  return target === ':memory:' ? ':memory:' : path.resolve(target)
}

/**
 * Configure SQLite connection pragmas for concurrent WAL safety:
 *  - `busy_timeout = 5000` (set first so WAL negotiation waits instead of throwing SQLITE_BUSY)
 *  - `journal_mode = WAL` (gracefully ignored on `:memory:` or read-only files)
 *  - `synchronous = NORMAL`
 */
export function configureSqlitePragmas(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout = 5000;')
  try {
    db.exec('PRAGMA journal_mode = WAL;')
  } catch {
    // Gracefully ignore on :memory: or read-only databases
  }
  try {
    db.exec('PRAGMA synchronous = NORMAL;')
  } catch {
    // Gracefully ignore on read-only databases
  }
}

export function openDb(recordDir = RECORD_DIR, customPath?: string): DatabaseSync {
  const target = customPath ?? dbPathFor(recordDir)
  if (target !== ':memory:') {
    fs.mkdirSync(path.dirname(target), { recursive: true })
  }
  const db = new DatabaseSync(target)
  configureSqlitePragmas(db)
  return db
}

/**
 * Return a persistent shared SQLite handle for `target` (keyed by `path.resolve(target)`),
 * verifying the handle is still open and the underlying file was not unlinked or replaced.
 */
export function getSharedDb(recordDir = RECORD_DIR, customPath?: string): DatabaseSync {
  const key = resolveDbKey(recordDir, customPath)
  const cached = sharedBrainDbs.get(key)
  if (cached) {
    let valid = cached.isOpen
    if (valid && key !== ':memory:') {
      try {
        const st = fs.statSync(key)
        const meta = sharedBrainMeta.get(key)
        if (!meta || st.dev !== meta.dev || st.ino !== meta.ino) {
          valid = false
        }
      } catch {
        valid = false
      }
    }
    if (valid) return cached
    sharedBrainDbs.delete(key)
    sharedBrainMeta.delete(key)
    try {
      if (cached.isOpen) cached.close()
    } catch {
      // Ignore close errors on stale handle
    }
  }

  const db = openDb(recordDir, key)
  if (key !== ':memory:') {
    try {
      const st = fs.statSync(key)
      sharedBrainMeta.set(key, { dev: st.dev, ino: st.ino })
    } catch {
      // Ignore stat failure
    }
  }
  sharedBrainDbs.set(key, db)
  return db
}

/** Close the record's open indexes (both), or the one at `customPath`. */
export function closeSharedDb(recordDir = RECORD_DIR, customPath?: string): void {
  for (const target of customPath ? [customPath] : [dbPathFor(recordDir), path.join(recordDir, '.cache', PUBLIC_DB)]) {
    const key = resolveDbKey(recordDir, target)
    const db = sharedBrainDbs.get(key)
    sharedBrainDbs.delete(key)
    sharedBrainMeta.delete(key)
    try {
      if (db?.isOpen) db.close()
    } catch {
      // Ignore close errors on already-closed handles
    }
  }
}

export function closeAllSharedDbs(): void {
  for (const [key, db] of sharedBrainDbs.entries()) {
    sharedBrainDbs.delete(key)
    sharedBrainMeta.delete(key)
    try {
      if (db.isOpen) db.close()
    } catch {
      // Ignore close errors during process exit
    }
  }
}

process.once('exit', closeAllSharedDbs)

/**
 * Punctuation-safe multilingual OR query builder for FTS5.
 * Strips all FTS5 operator syntax (quotes, colons, dashes, parens, *) and extracts Unicode words.
 */
function extractFtsTerms(query: string): string[] {
  const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? []
  const seen = new Set<string>()
  const terms: string[] = []
  for (const raw of tokens) {
    if (raw.length < 2) continue
    const lower = raw.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    terms.push(`"${raw.replace(/"/g, '')}"`)
    if (terms.length >= 16) break
  }
  return terms
}

export function sanitizeFtsQuery(query: string): string {
  return extractFtsTerms(query).join(' OR ')
}

export function sanitizeFtsAndQuery(query: string): string {
  const terms = extractFtsTerms(query)
  return terms.length >= 2 && terms.length <= 7 ? terms.join(' AND ') : ''
}

export function sanitizeFtsPhraseQuery(query: string): string {
  const rawTokens = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.replace(/"/g, '')).filter(Boolean)
  return rawTokens.length >= 2 && rawTokens.length <= 5 ? `"${rawTokens.join(' ')}"` : ''
}

export const LARGE_FILE_MESSAGE_THRESHOLD = 60_000

/** Clip giant file messages (>60k chars) to first 20k + last 5k with explicit omitted-chars note for FTS5/recall safety. */
export function clipLargeFileExcerpt(
  text: string,
  headChars = 20_000,
  tailChars = 5_000
): { text: string; clipped: boolean; fullChars: number } {
  if (text.length <= LARGE_FILE_MESSAGE_THRESHOLD) return { text, clipped: false, fullChars: text.length }
  const omitted = Math.max(0, text.length - headChars - tailChars)
  return {
    text: `${text.slice(0, headChars)}\n\n[large file message: ${omitted.toLocaleString('en-US')} characters omitted of ${text.length.toLocaleString('en-US')} total — first ${headChars.toLocaleString('en-US')} and last ${tailChars.toLocaleString('en-US')} characters shown; full text preserved in history.jsonl]\n\n${text.slice(-tailChars)}`,
    clipped: true,
    fullChars: text.length,
  }
}

export interface IndexItem {
  id: string
  shelf: Shelf
  kind: string
  title: string
  subtitle?: string | null
  date?: string | null
  telling: string
  source?: string | null
  image_path?: string | null
  image_url?: string | null
  body: string
  meta_json?: string | null
}

function upsertItem(db: DatabaseSync, item: IndexItem): void {
  // Delete before insert so FTS5 contentless-sync triggers fire cleanly on updates
  db.prepare('DELETE FROM items WHERE id = ?').run(item.id)
  db.prepare(
    `INSERT INTO items (id, shelf, kind, title, subtitle, date, telling, source, image_path, image_url, body, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    item.id,
    item.shelf,
    item.kind,
    item.title,
    item.subtitle ?? null,
    item.date ?? null,
    item.telling,
    item.source ?? null,
    item.image_path ?? null,
    item.image_url ?? null,
    item.body,
    item.meta_json ?? null
  )
}

export function readJsonl<T = Record<string, unknown>>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return []
  const out: T[] = []
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      out.push(keptFor(JSON.parse(line)) as T)
    } catch {
      // Skip malformed line without silently swallowing during reindex diagnostics
    }
  }
  return out
}

export interface ReindexStats {
  works: number
  rulings: number
  claims: number
  memory: number
  journal: number
  rooms: number
  totalItems: number
  reindexedAt: string
  durationMs: number
}

// ── What each kind of row looks like in an index ───────────────────────────────────────────────

type Row = Record<string, unknown>
const text = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v))
const said = (v: unknown, before: string) => (typeof v === 'string' && v.trim() ? `${before}${v.trim()}` : null)
const joined = (parts: unknown[], by: string) => parts.filter(Boolean).map(String).join(by)
const edition = (w: Row) => (text(w.edition_number) === null ? null : `Edition ${String(w.edition_number)}`)

export function workItem(w: Row): IndexItem {
  const id = String(w.id)
  return {
    id: `work:${id}`,
    shelf: 'works',
    kind: String(w.kind ?? 'artwork'),
    title: String(w.title ?? id),
    subtitle: joined([edition(w), w.body_title, w.subtitle], ' · ') || null,
    date: text(w.date),
    telling: String(w.telling ?? 'private_self'),
    source: String(w.source ?? 'works/works.jsonl'),
    image_path: text(w.image_path),
    image_url: text(w.image_url),
    body: joined(
      [
        ...[edition(w), w.title, w.subtitle, w.body_title, w.medium, w.dimensions, w.note, w.text, w.artist_note, w.prompt],
        w.image_cid ? `Still IPFS CID: ${String(w.image_cid)}` : null,
      ],
      '\n\n'
    ),
    meta_json: JSON.stringify({
      work_id: id,
      ...(w.heard_outside === true ? { heard_outside: true } : {}),
      edition_number: w.edition_number ?? null,
      image_cid: w.image_cid ?? null,
      body_id: w.body_id ?? null,
      body_title: w.body_title ?? null,
      subject_image_path: w.subject_image_path ?? null,
      sha256: w.sha256 ?? null,
      engine: w.engine ?? null,
      ...(isUnratifiedWork(w) ? { ratified: false } : {}),
    }),
  }
}

/** The drafts of a room as they stand: `rooms/<room>/drafts.jsonl`, the last line of each. */
export const draftsOf = (recordDir: string, room: string): Row[] => [
  ...new Map(readJsonl<Row>(path.join(recordDir, 'rooms', room, 'drafts.jsonl')).map((d) => [d.id, d])).values(),
]
export const draftItem = (room: string, d: Row): IndexItem => ({ ...workItem({ ...d, kind: 'draft', source: `rooms/${room}/drafts.jsonl` }), telling: keptForInRoom(d, room) })

/** Standing and superseded rulings, and the dated notes beside them. */
function rulingItem(r: Row): IndexItem {
  const ref = String(r.ref ?? r.id)
  const words = rulingWords(r)
  const heading = words.match(/^([^\n(]{3,110}?)(?:\s*\([^)\n]*\)\s*:|:)/)
  const isNote = String(r.category ?? '').trim().toLowerCase() === 'note'
  const standing = r.standing !== false && r.status !== 'superseded' && r.status !== 'retired'
  const by = r.superseded_by ? ` by ${String(r.superseded_by)}` : ''
  const history =
    !standing && (by || r.superseded_reason)
      ? `\n[History — superseded${by}${r.superseded_reason ? `: ${String(r.superseded_reason)}` : ''}]`
      : ''
  return {
    id: `ruling:${ref}`,
    shelf: 'rulings',
    kind: `${standing ? 'standing' : 'superseded'}_${isNote ? 'note' : 'ruling'}`,
    title: `${ref} · ${heading ? heading[1].trim() : words.split('\n')[0].slice(0, 100)}`,
    subtitle: joined(
      [r.date, isNote ? 'note (not a ruling)' : null, r.decided_by ? `by ${String(r.decided_by)}` : null, standing ? 'standing' : `superseded${by}`],
      ' · '
    ),
    date: text(r.date),
    telling: text(typeof r.telling === 'string' ? r.telling.trim() : null) ?? (r.public === true ? 'public' : 'mine_to_tell'),
    source: 'rulings/register.jsonl',
    body: joined([`${words}${history}`, said(r.agent_dissent ?? r.agentDissent, 'I disagreed: ')], '\n'),
    meta_json: JSON.stringify({
      ref,
      standing,
      superseded_by: r.superseded_by ?? null,
      superseded_reason: r.superseded_reason ?? null,
      category: r.category ?? null,
      domain: r.domain ?? null,
    }),
  }
}

function claimItem(c: Row): IndexItem {
  return {
    id: `claim:${String(c.claim_id)}`,
    shelf: 'claims',
    kind: String(c.status ?? 'checked'),
    title: `${String(c.subject)}.${String(c.attribute)}`,
    subtitle: joined([c.status ?? 'checked', c.source], ' · '),
    date: String(c.ts_recorded ?? '').slice(0, 10),
    telling: String(c.telling ?? 'private_self'),
    source: 'claims/claims.jsonl',
    body: `${String(c.subject)} ${String(c.attribute)}: ${String(c.value)}`,
    meta_json: JSON.stringify({ claim_id: c.claim_id, subject: c.subject, attribute: c.attribute, value: c.value, supersedes: c.supersedes ?? null }),
  }
}

/** Symbient and cultural relations sit beside the claims. */
function relationItem(rel: SymbientRelation): IndexItem {
  return {
    id: `relation:${rel.id}`,
    shelf: 'claims',
    kind: 'relation',
    title: `${rel.displayName} (${rel.entityType} · ${rel.role})`,
    subtitle:
      joined(
        [
          rel.activeRange.from ? `${rel.activeRange.from}–${rel.activeRange.to ?? 'present'}` : null,
          rel.exhibitions.length ? `shows: ${rel.exhibitions.join(', ')}` : null,
        ],
        ' · '
      ) || null,
    date: rel.activeRange.from,
    telling: rel.telling,
    source: 'relations/relations.jsonl',
    body: joined([rel.displayName, rel.roles.join(' '), rel.publicBio, rel.agentNote, ...rel.exhibitions, ...rel.works], ' — '),
    meta_json: JSON.stringify(rel),
  }
}

function memoryItem(m: Row): IndexItem {
  return {
    id: `mem:${String(m.id)}`,
    shelf: 'memory',
    kind: String(m.category ?? 'memory'),
    title: `${String(m.category ?? 'memory')} (${String(m.source ?? '')})`,
    subtitle: text(m.date),
    date: text(m.date),
    telling: String(m.telling ?? 'mine_to_tell'),
    source: String(m.source ?? 'memory/curated.jsonl'),
    body: String(m.text ?? ''),
  }
}

/** An exhibition is public unless it says otherwise. */
function exhibitionItem(ex: Row): IndexItem {
  const said = typeof ex.telling === 'string' ? ex.telling.trim() : ''
  const withheld = ex.public === false || (said !== '' && said !== 'public')
  const list = (v: unknown, by: string) => (Array.isArray(v) ? v.map(String).join(by) : '')
  const onView = list(ex.onView, '; ')
  return {
    id: `mem:exhibition:${String(ex.slug)}`,
    shelf: 'memory',
    kind: 'exhibition',
    title: String(ex.title ?? ex.slug),
    subtitle: joined([ex.venue, ex.city, ex.dates], ' · ') || 'memory/exhibitions.json',
    date: text(ex.opens),
    telling: withheld ? (said && said !== 'public' ? said : 'stewards') : 'public',
    source: 'memory/exhibitions.json',
    body: joined(
      [
        ...[ex.title, ex.venue, ex.city, ex.dates, ex.curator ? `Curator: ${String(ex.curator)}` : null, ex.description, ex.premise],
        ...[onView ? `On view: ${onView}` : null, list(ex.publicFacts, ' '), ex.acquirableNote],
      ],
      '\n'
    ),
    meta_json: JSON.stringify(ex),
  }
}

/** A note the agent wrote with `remember` (`rooms/<room>/notes.jsonl`). */
export function noteItem(room: string, n: Row): IndexItem {
  const date = text(n.date)
  return {
    id: String(n.id),
    shelf: 'journal',
    kind: String(n.kind ?? 'journal'),
    title: `Note (${date ?? 'no date'})`,
    subtitle: null,
    date,
    telling: keptForInRoom(n, room),
    source: `rooms/${room}/notes.jsonl`,
    body: String(n.text ?? ''),
    meta_json: n.heard_outside === true ? JSON.stringify({ heard_outside: true }) : null,
  }
}

/** A line somebody said, in a room's transcript. `nth` tells apart lines of one day that carry no turn id. */
export function spokenItem(room: string, day: string, row: Row, nth = 0): IndexItem {
  const ex = clipLargeFileExcerpt(String(row.text))
  return {
    id: `room:${room}:turn:${row.turnId ? `${String(row.turnId)}:${String(row.role)}` : String(row.id ?? `${day}:${nth}`)}`,
    shelf: 'rooms',
    kind: 'live_turn',
    title: `${room} · ${String(row.speaker ?? row.role)} (${day})`,
    subtitle: liveTurnSubtitle(row),
    date: day,
    telling: keptForInRoom(row, room),
    source: `rooms/${room}/transcripts/${day}.jsonl`,
    body: ex.text,
    meta_json: ex.clipped ? JSON.stringify({ has_large_file: true, full_chars: ex.fullChars }) : null,
  }
}

function docItem(id: string, rel: string, telling: string, body: string): IndexItem {
  return { id: `mem:${id}`, shelf: 'memory', kind: id, title: id, subtitle: rel, date: null, telling, source: rel, body }
}

// ── What no reader above knows by name ──────────────────────────────────────────────────────────

/** Files that have a reader of their own, or that every private room wakes with. */
const READ_ELSEWHERE =
  /^(?:self\/(?:page|voice|refusal|settled|settled-conduct|self-memory|chapter-1-origin-letter)\.md|self\/page-proposals\.jsonl|rulings\/register\.jsonl|works\/works\.jsonl|memory\/(?:curated|compound|relations)\.jsonl|memory\/(?:threads|lineage)\.md|rooms\/[^/]+\/(?:(?:summaries|history|facts|memory|notes)\.jsonl|(?:profile|handoff)\.md))$/

/** Every string in a row that is more than one word: what was said in it, without its ids, dates and marks. */
function wordsIn(v: unknown): string[] {
  if (typeof v === 'string') return /\S\s+\S/.test(v) ? [v.trim()] : []
  if (typeof v !== 'object' || v === null) return []
  const { speaker, text: line } = v as Row
  return typeof speaker === 'string' && typeof line === 'string' ? [`${speaker}: ${line}`] : Object.values(v).flatMap(wordsIn)
}

/**
 * The texts and rows on its shelves that nothing else reads: what an older program kept in files of its own. They can
 * be looked up by whom they say they are for, in a room's folder by that room, and where they say nothing by the
 * studio alone. What was struck or withdrawn, or has run out, stays unread.
 */
function otherItems(recordDir: string): IndexItem[] {
  const list = (rel: string) => (fs.existsSync(path.join(recordDir, rel)) ? fs.readdirSync(path.join(recordDir, rel), { withFileTypes: true }) : [])
  const within = (rel: string) => list(rel).filter((d) => d.isDirectory()).map((d) => `${rel}/${d.name}`)
  const rooms = within('rooms').filter((rel) => isSafeSlug(path.basename(rel)) && !/\/(?:stranger|chamber)$/.test(rel))
  const items: IndexItem[] = []
  for (const dir of ['self', 'rulings', 'positions', 'works', 'memory', ...within('memory'), ...rooms]) {
    const room = dir.startsWith('rooms/') ? path.basename(dir) : null
    for (const { name } of list(dir).filter((d) => d.isFile())) {
      const rel = `${dir}/${name}`
      if (READ_ELSEWHERE.test(rel) || !/\.(?:md|jsonl)$/.test(name)) continue
      const raw = fs.readFileSync(path.join(recordDir, rel), 'utf8')
      const title = name.replace(/\.[a-z]+$/, '')
      const add = (nth: string, row: Row, body: string) =>
        items.push({
          id: `other:${rel}${nth}`,
          shelf: room ? 'rooms' : dir === 'rulings' || dir === 'works' ? dir : 'memory',
          kind: title,
          title: joined([room, row.title ?? title, row.status], ' · '),
          subtitle: rel,
          date: /\d{4}-\d{2}-\d{2}/.exec(String(row.date ?? row.at ?? name))?.[0] ?? null,
          telling: room ? keptForInRoom(row, room) : String(row.telling ?? 'private_self'),
          source: rel,
          body: clipLargeFileExcerpt(body).text,
          meta_json: row.heard_outside === true ? JSON.stringify({ heard_outside: true }) : null,
        })
      if (name.endsWith('.md')) {
        add('', { telling: tellingOfText(raw, dir === 'rulings' ? 'mine_to_tell' : null) }, raw)
        continue
      }
      const rows = readJsonl<Row>(path.join(recordDir, rel)).filter((r) => r && typeof r === 'object')
      const struck = new Set(rows.filter((r) => ['strike', 'withdraw'].includes(String(r.type))).map((r) => r.target_id))
      const over = (r: Row) => r.type || struck.has(r.id) || /^(?:struck|withdrawn|retracted)$/.test(String(r.status)) || (typeof r.valid_until === 'string' && r.valid_until < utcNow())
      for (const [n, row] of rows.entries()) {
        const body = wordsIn(row).join('\n')
        if (body && !over(row)) add(`#${String(row.id ?? n)}`, row, body)
      }
    }
  }
  return items
}

/** Build an index file whole beside the old one, then put it in its place. */
function buildIndex(recordDir: string, name: string, fill: (db: DatabaseSync) => void): void {
  const cacheDir = path.join(recordDir, '.cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  const finalPath = path.join(cacheDir, name)
  const tmpPath = `${finalPath}.tmp.${process.pid}.${Date.now()}.${++reindexSeq}`
  const drop = (...files: string[]) => files.forEach((f) => fs.rmSync(f, { force: true }))
  const db = openDb(recordDir, tmpPath)
  try {
    db.exec(SCHEMA_SQL)
    db.exec(`PRAGMA user_version = ${INDEX_SCHEMA_VERSION}`)
    db.exec('BEGIN')
    fill(db)
    db.exec('COMMIT')
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } catch {
      // Ignore checkpoint error before close
    }
    db.close()
    // Let go of the old file before the new one takes its place.
    closeSharedDb(recordDir, finalPath)
    drop(`${finalPath}-wal`, `${finalPath}-shm`)
    fs.renameSync(tmpPath, finalPath)
  } finally {
    if (db.isOpen) db.close()
    drop(tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`)
  }
}

/** Rebuild `brain.db`, the agent's own index, from the record. */
export function reindex(recordDir = RECORD_DIR): ReindexStats {
  const resolvedDir = path.resolve(recordDir)
  if (activeReindexDirs.has(resolvedDir)) {
    throw new Error(`Reindex already in progress for ${resolvedDir}`)
  }
  activeReindexDirs.add(resolvedDir)
  const t0 = Date.now()
  const counts = { works: 0, rulings: 0, claims: 0, memory: 0, journal: 0, rooms: 0 }
  try {
    buildIndex(recordDir, 'brain.db', (db) =>
      fillOwnIndex(recordDir, (item) => {
        upsertItem(db, item)
        counts[item.shelf]++
      })
    )
    lastReindexFailure.delete(resolvedDir)
    const totalItems = Object.values(counts).reduce((a, b) => a + b, 0)
    return { ...counts, totalItems, reindexedAt: utcNow(), durationMs: Date.now() - t0 }
  } catch (err) {
    lastReindexFailure.set(resolvedDir, { at: Date.now(), message: err instanceof Error ? err.message : String(err) })
    throw err
  } finally {
    activeReindexDirs.delete(resolvedDir)
  }
}

/** Every shelf of the record, each item carrying its telling. */
function fillOwnIndex(recordDir: string, add: (item: IndexItem) => void): void {
  for (const item of otherItems(recordDir)) add(item)
  const agent = loadAgentManifest(recordDir)
  const rows = (rel: string) => readJsonl<Row>(path.join(recordDir, rel))

  for (const w of rows('works/works.jsonl')) add(workItem(w))
  for (const r of rows('rulings/register.jsonl')) add(rulingItem(r))
  for (const c of activeClaims(rows('claims/claims.jsonl'))) add(claimItem(c))
  for (const rel of loadSymbientRelations(recordDir, { activeOnly: true })) add(relationItem(rel))
  for (const m of rows('memory/curated.jsonl')) add(memoryItem(m))

  // Agent-side reflections across rooms
  const compoundRows = readJsonl<Record<string, unknown>>(path.join(recordDir, 'memory', 'compound.jsonl'))
  for (const ep of compoundRows) {
    // Strictly honor keep: agent-side invariant (also accepting older 'her-side' alias on read):
    // rows carrying raw `user_excerpt` without an agent-side reflection NEVER enter `mine_to_tell`.
    const agentSideText =
      typeof ep.agent_side === 'string' && ep.agent_side.trim().length > 0
        ? ep.agent_side
        : typeof ep.her_side === 'string' && ep.her_side.trim().length > 0
          ? ep.her_side
          : ''
    const isAgentSideRow = (ep.keep === 'agent-side' || ep.keep === 'her-side') && agentSideText.length > 0
    if (!isAgentSideRow) continue
    const room = String(ep.room ?? 'studio')
    if (room === 'stranger' || room === 'chamber') continue
    const cleared = ep.cross_room_cleared === true
    const rawTelling = typeof ep.telling === 'string' ? ep.telling.trim() : ''
    const preservedStaysWith =
      rawTelling.startsWith('stays_with:') && isSafeSlug(rawTelling.slice('stays_with:'.length))
        ? rawTelling
        : null
    const telling = cleared
      ? 'mine_to_tell'
      : preservedStaysWith
        ? preservedStaysWith
        : room === 'studio'
          ? 'private_self'
          : isSafeSlug(room)
            ? `stays_with:${room}`
            : null
    if (!telling) continue
    const topics = Array.isArray(ep.topics) ? (ep.topics as string[]).join(', ') : ''
    add({
      id: `compound:${String(ep.id)}`,
      shelf: 'memory',
      kind: 'compound_episode',
      title: `Agent-side reflection (${room})`,
      subtitle: topics || (ep.model_id ? String(ep.model_id) : null),
      date: ep.at ? String(ep.at).slice(0, 10) : null,
      telling,
      source: 'memory/compound.jsonl',
      body: `[${room} · agent-side] ${agent.displayName}: ${agentSideText}`,
    })
  }

  const staticDocs: Array<[string, string, string]> = [
    ['self-page', 'self/page.md', 'public'],
    ['settled-conduct', 'self/settled-conduct.md', 'public'],
    ['self-memory', 'self/self-memory.md', 'mine_to_tell'],
    ['compound-threads', 'memory/threads.md', 'mine_to_tell'],
    ['lineage-notes', 'memory/lineage.md', 'mine_to_tell'],
  ]
  for (const [id, rel, telling] of staticDocs) {
    const full = path.join(recordDir, rel)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    // Fail-closed: `memory/threads.md` is NEVER indexed unless explicitly ratified (`ratified: true`).
    if (id === 'compound-threads' && !/^---[\s\S]*?\bratified:\s*true\b[\s\S]*?---/.test(text)) continue
    // Fail-closed: `self/settled-conduct.md` is NEVER indexed publicly unless explicitly ratified + telling: public.
    if (
      id === 'settled-conduct' &&
      (!/^---[\s\S]*?\bratified:\s*true\b[\s\S]*?---/.test(text) ||
        !/^---[\s\S]*?\btelling:\s*public\b[\s\S]*?---/.test(text))
    ) {
      continue
    }
    add(docItem(id, rel, tellingOfText(text, telling), text))
  }

  // 4b. Exhibitions (`memory/exhibitions.json`) indexed per-entry with fail-closed `public` / `telling` gating
  const exhPath = path.join(recordDir, 'memory', 'exhibitions.json')
  if (fs.existsSync(exhPath)) {
    try {
      const parsedExh = JSON.parse(fs.readFileSync(exhPath, 'utf8')) as
        | Array<Record<string, unknown>>
        | { EXHIBITIONS?: Array<Record<string, unknown>>; exhibitions?: Array<Record<string, unknown>> }
      const list = Array.isArray(parsedExh)
        ? parsedExh
        : Array.isArray(parsedExh?.EXHIBITIONS)
          ? parsedExh.EXHIBITIONS
          : Array.isArray(parsedExh?.exhibitions)
            ? parsedExh.exhibitions
            : []
      for (let i = 0; i < list.length; i++) {
        const ex = keptFor(list[i])
        if (!ex || typeof ex !== 'object') continue
        add(exhibitionItem({ ...ex, slug: String(ex.slug ?? `ex-${i}`).trim() }))
      }
    } catch {
      // Ignore malformed exhibitions.json rather than exposing raw file to public scope
    }
  }

  // 5. Journal entries (strictly respect frontmatter `telling:`)
  const journalDir = path.join(recordDir, 'journal')
  if (fs.existsSync(journalDir)) {
    for (const name of fs.readdirSync(journalDir).sort()) {
      if (!name.endsWith('.md')) continue
      const full = path.join(journalDir, name)
      const text = fs.readFileSync(full, 'utf8')
      const telling = tellingOfText(text, 'private_self')
      add({
        id: `journal:${name}`,
        shelf: 'journal',
        kind: 'journal_entry',
        title: name.replace(/\.md$/, ''),
        subtitle: telling,
        date: name.slice(0, 10),
        telling,
        source: `journal/${name}`,
        body: text,
      })
    }
  }

  // 6. Room-scoped relationship histories, summaries, facts, handoffs, and live transcripts
  const roomsRoot = path.join(recordDir, 'rooms')
  if (fs.existsSync(roomsRoot)) {
    const discoveredRooms = new Set<string>(['studio'])
    for (const p of agent.personRooms ?? []) {
      const id = typeof p?.id === 'string' ? p.id.trim() : ''
      if (id && isSafeSlug(id) && id !== 'stranger' && id !== 'chamber') {
        discoveredRooms.add(id)
      }
    }
    for (const entry of fs.readdirSync(roomsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (!isSafeSlug(name) || name === 'stranger' || name === 'chamber') continue
      discoveredRooms.add(name)
    }
    for (const roomName of [...discoveredRooms].sort()) {
      const rdir = path.join(roomsRoot, roomName)
      if (!fs.existsSync(rdir)) continue

      // Summaries
      for (const s of readJsonl<Record<string, unknown>>(path.join(rdir, 'summaries.jsonl'))) {
        add({
          id: `room:${roomName}:sum:${String(s.id)}`,
          shelf: 'rooms',
          kind: 'conversation_summary',
          title: `${roomName} · conversation summary (${String(s.date ?? '')})`,
          subtitle: `${String(s.messages ?? 0)} messages`,
          date: s.date ? String(s.date) : null,
          telling: keptForInRoom(s, roomName),
          source: `rooms/${roomName}/summaries.jsonl`,
          body: String(s.summary ?? ''),
        })
      }

      // Real attributed multi-turn chat history (giant file messages clipped in FTS5 while preserved uncut on disk)
      for (const h of readJsonl<Record<string, unknown>>(path.join(rdir, 'history.jsonl'))) {
        const turns = (h.turns as Array<{ speaker: string; text: string; isLargeFile?: boolean; fullChars?: number }> | undefined) ?? []
        let maxLargeFileChars = 0
        const transcript = turns
          .map((t) => {
            const ex = clipLargeFileExcerpt(String(t.text ?? ''))
            if (ex.clipped || t.isLargeFile) maxLargeFileChars = Math.max(maxLargeFileChars, t.fullChars ?? ex.fullChars)
            return `${t.speaker}: ${ex.text}`
          })
          .join('\n\n')
        add({
          id: `room:${roomName}:hist:${String(h.session_id)}`,
          shelf: 'rooms',
          kind: 'conversation_history',
          title: `${roomName} · chat ${String(h.date ?? '')} (${turns.length} turns)`,
          subtitle: `session ${String(h.session_id).slice(0, 16)}`,
          date: h.date ? String(h.date) : null,
          telling: keptForInRoom(h, roomName),
          source: `rooms/${roomName}/history.jsonl`,
          body: transcript,
          meta_json: maxLargeFileChars > 0 ? JSON.stringify({ has_large_file: true, full_chars: maxLargeFileChars }) : null,
        })
      }

      // Facts & preferences
      for (const f of readJsonl<Record<string, unknown>>(path.join(rdir, 'facts.jsonl'))) {
        add({
          id: `room:${roomName}:fact:${String(f.id)}`,
          shelf: 'rooms',
          kind: String(f.kind ?? 'fact'),
          title: `${roomName} · ${String(f.category ?? 'fact')}`,
          subtitle: String(f.source ?? ''),
          date: f.date ? String(f.date) : null,
          telling: keptForInRoom(f, roomName),
          source: `rooms/${roomName}/facts.jsonl`,
          body: String(f.text ?? ''),
        })
      }

      // Long-term memory filed by dreaming (live rows only; never public, see `scopedRecall`)
      for (const m of liveMemoryRows(readRoomMemory(recordDir, roomName))) {
        add(memoryIndexItem(roomName, m))
      }

      for (const n of readJsonl<Row>(path.join(rdir, 'notes.jsonl'))) if (n.id && n.text) add(noteItem(roomName, n))
      for (const d of draftsOf(recordDir, roomName)) if (d.id && d.text) add(draftItem(roomName, d))

      // Live sol27 transcripts for this room
      const tdir = path.join(rdir, 'transcripts')
      if (fs.existsSync(tdir)) {
        for (const fname of fs.readdirSync(tdir).sort()) {
          if (!fname.endsWith('.jsonl')) continue
          for (const [nth, row] of readJsonl<Row>(path.join(tdir, fname)).entries()) {
            // A silence, and the house's line on a turn it failed, hold no words to recall.
            if (typeof row.text === 'string' && row.text) add(spokenItem(roomName, fname.replace(/\.jsonl$/, ''), row, nth))
          }
        }
      }
    }
  }
}

/**
 * The index's shape. An index built by a runtime with another version (one that did not carry, say,
 * the agent's own notes) is rebuilt before it is used.
 */
export const INDEX_SCHEMA_VERSION = 6

function indexVersionOf(db: DatabaseSync): number {
  try {
    return Number((db.prepare('PRAGMA user_version').get() as { user_version?: number }).user_version ?? 0)
  } catch {
    return -1
  }
}

export function ensureIndexed(recordDir = RECORD_DIR): DatabaseSync {
  const resolvedDir = path.resolve(recordDir)
  const p = dbPathFor(recordDir)
  if (fs.existsSync(p) && !activeReindexDirs.has(resolvedDir)) {
    const version = indexVersionOf(getSharedDb(recordDir))
    if (version !== INDEX_SCHEMA_VERSION) {
      console.warn(`[sol27-index] brain.db at ${p} has index version ${version}, not ${INDEX_SCHEMA_VERSION}; rebuilding`)
      reindex(recordDir)
    }
  }
  if (!fs.existsSync(p)) {
    const prevFail = lastReindexFailure.get(resolvedDir)
    if (prevFail && Date.now() - prevFail.at < REINDEX_FAILURE_COOLDOWN_MS) {
      throw new Error(`Skipping repeated brain.db rebuild during cooldown: ${prevFail.message}`)
    }
    if (activeReindexDirs.has(resolvedDir)) {
      throw new Error(`Concurrent brain.db rebuild already active for ${resolvedDir}`)
    }
    console.warn(`[sol27-index] brain.db missing at ${p}; running synchronous rebuild`)
    const stats = reindex(recordDir)
    console.warn(`[sol27-index] rebuilt ${stats.totalItems} items into ${p} in ${stats.durationMs}ms`)
  }
  return getSharedDb(recordDir)
}

/**
 * The index a public room recalls from. Compared with the files it was built from every time it is
 * opened, so a row made private, or a new privacy marker, takes effect at the next question.
 */
function ensurePublicIndex(recordDir: string): DatabaseSync {
  const file = path.join(recordDir, '.cache', PUBLIC_DB)
  const print = publicFingerprint(recordDir)
  if (fs.existsSync(file)) {
    const db = getSharedDb(recordDir, file)
    try {
      const built = db.prepare("SELECT value FROM index_meta WHERE key = 'built_from'").get() as { value?: string } | undefined
      if (indexVersionOf(db) === INDEX_SCHEMA_VERSION && built?.value === print) return db
    } catch {
      // not an index this runtime knows: built again below
    }
  }
  buildIndex(recordDir, PUBLIC_DB, (db) => {
    const add = (item: IndexItem) => upsertItem(db, item)
    for (const w of publicRows(recordDir, 'works')) add(workItem(w))
    for (const r of publicRows(recordDir, 'rulings')) add(rulingItem(r))
    for (const c of publicRows(recordDir, 'claims')) add(claimItem(c))
    for (const rel of publicRows(recordDir, 'relations')) add(relationItem(rel as unknown as SymbientRelation))
    for (const m of publicRows(recordDir, 'memory')) add(memoryItem(m))
    for (const ex of publicRows(recordDir, 'exhibitions')) add(exhibitionItem(ex))
    add(docItem('self-page', 'self/page.md', 'public', publicPage(recordDir).text))
    const conduct = publicSelfNote(recordDir, 'self/settled-conduct.md')
    if (conduct) add(docItem('settled-conduct', 'self/settled-conduct.md', 'public', conduct))
    db.prepare("INSERT INTO index_meta (key, value) VALUES ('built_from', ?)").run(print)
  })
  return getSharedDb(recordDir, file)
}

/**
 * Recall subtitle for a transcript row: the model that spoke an agent turn, and, when the house
 * swapped models in that turn, the model it took over from and why. Null for the person's lines.
 */
export function liveTurnSubtitle(row: Record<string, unknown>): string | null {
  if (row.role !== 'assistant') return null
  const spoke = row.modelId ?? row.model_id
  if (typeof spoke !== 'string' || !spoke) return null
  const swap = row.swap as Record<string, unknown> | null | undefined
  if (swap && typeof swap === 'object' && typeof swap.asked === 'string') {
    return `model ${spoke}, took over from ${swap.asked} (${String(swap.reason ?? 'provider_error')})`
  }
  return `model ${spoke}`
}

/** Incremental write into the live SQLite FTS5 cache so recall is never stale. */
export function indexItemIncremental(item: IndexItem, recordDir = RECORD_DIR): void {
  const db = ensureIndexed(recordDir)
  try {
    db.exec('BEGIN IMMEDIATE')
    upsertItem(db, item)
    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw err
  }
}

/** Remove items from the live index by id (a memory row another row replaced, for one). */
export function removeIndexItems(ids: readonly string[], recordDir = RECORD_DIR): void {
  if (ids.length === 0) return
  const db = ensureIndexed(recordDir)
  try {
    db.exec('BEGIN IMMEDIATE')
    const del = db.prepare('DELETE FROM items WHERE id = ?')
    for (const id of ids) del.run(id)
    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw err
  }
}

export interface RecallHit {
  id: string
  shelf: Shelf
  kind: string
  title: string
  subtitle: string | null
  date: string | null
  telling: string
  source: string | null
  image_path: string | null
  image_url: string | null
  snippet: string
  rank: number
  meta: Record<string, unknown> | null
  clipped?: boolean
  fullChars?: number
}

/**
 * Recall across the requested shelves, for one room. A public room asks `public.db`; a private room
 * asks `brain.db`, where items outside `scope.allowedTellings` are filtered inside SQL.
 */
export function scopedRecall(
  scope: ScopeToken,
  opts: {
    query?: string
    shelves?: Shelf[]
    rulingRef?: string
    workIds?: string[]
    sourceId?: string
    limit?: number
  },
  recordDir = RECORD_DIR
): {
  scope_room: string
  allowed_tellings: readonly string[]
  fts_query: string
  hits: RecallHit[]
} {
  const db = scope.visibility === 'public' ? ensurePublicIndex(recordDir) : ensureIndexed(recordDir)
  const allowed = [...scope.allowedTellings]
  const tellPh = allowed.map(() => '?').join(',')
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30)
  const hits: RecallHit[] = []
  const seen = new Set<string>()

  const pushRow = (r: Record<string, unknown>, fullBody = false) => {
    const id = String(r.id)
    if (seen.has(id)) return
    seen.add(id)
    const rawBody = String(r.body ?? '')
    const meta = r.meta_json ? (JSON.parse(String(r.meta_json)) as Record<string, unknown>) : null
    // A dreamed memory row is recalled only in its own private room.
    if (isDreamedMemoryItem(r) && !dreamedItemBelongsTo(r, meta, scope.room)) return
    const ftsSnip = typeof r.fts_snippet === 'string' && r.fts_snippet.trim() ? r.fts_snippet.trim() : null
    const safeFull = fullBody ? clipLargeFileExcerpt(rawBody) : null
    const snippet = safeFull
      ? safeFull.text
      : ftsSnip && rawBody.length > 900
        ? ftsSnip
        : rawBody.length > 900
          ? `${rawBody.slice(0, 900)}…`
          : rawBody
    const largeFullChars = typeof meta?.full_chars === 'number' ? meta.full_chars : safeFull?.clipped ? safeFull.fullChars : undefined
    hits.push({
      id,
      shelf: String(r.shelf) as Shelf,
      kind: String(r.kind),
      title: String(r.title),
      subtitle: r.subtitle ? String(r.subtitle) : null,
      date: r.date ? String(r.date) : null,
      telling: String(r.telling),
      source: r.source ? String(r.source) : null,
      image_path: r.image_path ? String(r.image_path) : null,
      image_url: r.image_url ? String(r.image_url) : null,
      snippet,
      rank: Number(r.rank ?? 0),
      meta,
      ...(meta?.has_large_file === true || safeFull?.clipped ? { clipped: true, ...(largeFullChars ? { fullChars: largeFullChars } : {}) } : {}),
    })
  }

  // Direct source_id lookup (e.g. following a dossier or thread provenance link straight to verbatim text)
  if (opts.sourceId) {
    const row = db
      .prepare(`SELECT *, 0.0 AS rank FROM items WHERE id = ? AND telling IN (${tellPh})`)
      .get(opts.sourceId.trim(), ...allowed) as Record<string, unknown> | undefined
    if (row) pushRow(row, true)
  }

  // Direct ruling fetch by ref (whole text)
  if (opts.rulingRef) {
    const row = db
      .prepare(`SELECT *, 0.0 AS rank FROM items WHERE id = ? AND telling IN (${tellPh})`)
      .get(`ruling:${opts.rulingRef.trim()}`, ...allowed) as Record<string, unknown> | undefined
    if (row) pushRow(row, true)
  }

  // Direct work lookup by work_ids (whole text + image_path)
  if (opts.workIds?.length) {
    for (const wid of opts.workIds) {
      const cleanId = wid.startsWith('work:') ? wid : `work:${wid}`
      const row = db
        .prepare(`SELECT *, 0.0 AS rank FROM items WHERE id = ? AND telling IN (${tellPh})`)
        .get(cleanId, ...allowed) as Record<string, unknown> | undefined
      if (row) pushRow(row, true)
    }
  }

  const shelves: Shelf[] =
    opts.shelves && opts.shelves.length > 0
      ? opts.shelves
      : ['works', 'rulings', 'claims', 'memory', 'journal', 'rooms']
  const shelfPh = shelves.map(() => '?').join(',')
  const ftsQuery = opts.query ? sanitizeFtsQuery(opts.query) : ''
  const ftsAndQuery = opts.query ? sanitizeFtsAndQuery(opts.query) : ''
  const ftsPhraseQuery = opts.query ? sanitizeFtsPhraseQuery(opts.query) : ''

  if (ftsQuery) {
    const sql = `
      SELECT i.*, bm25(items_fts, 0.0, 0.0, 10.0, 3.0, 1.0) AS rank, snippet(items_fts, 4, '', '', ' … ', 96) AS fts_snippet
      FROM items_fts
      JOIN items i ON i.rowid = items_fts.rowid
      WHERE items_fts MATCH ?
        AND i.shelf IN (${shelfPh})
        AND i.telling IN (${tellPh})
      ORDER BY rank ASC, i.date DESC
      LIMIT ?
    `
    const appendRows = (rows: Record<string, unknown>[]) => {
      for (const r of rows) {
        const fullBody =
          r.shelf === 'rulings' ||
          r.shelf === 'claims' ||
          r.id === 'mem:self-page' ||
          r.id === 'mem:settled-conduct'
        pushRow(r, fullBody)
      }
    }
    if (ftsPhraseQuery) {
      const phraseRows = db.prepare(sql).all(ftsPhraseQuery, ...shelves, ...allowed, limit) as Record<string, unknown>[]
      appendRows(phraseRows)
    }
    if (ftsAndQuery && hits.length < limit) {
      const andRows = db.prepare(sql).all(ftsAndQuery, ...shelves, ...allowed, limit) as Record<string, unknown>[]
      appendRows(andRows)
    }
    if (hits.length < limit) {
      const orRows = db.prepare(sql).all(ftsQuery, ...shelves, ...allowed, limit) as Record<string, unknown>[]
      appendRows(orRows)
    }
  } else if (!opts.rulingRef && !opts.workIds?.length && !opts.sourceId) {
    const sql = `
      SELECT i.*, 0.0 AS rank
      FROM items i
      WHERE i.shelf IN (${shelfPh})
        AND i.telling IN (${tellPh})
      ORDER BY i.date DESC
      LIMIT ?
    `
    const rows = db.prepare(sql).all(...shelves, ...allowed, limit) as Record<string, unknown>[]
    for (const r of rows) pushRow(r, false)
  }

  return {
    scope_room: scope.room,
    allowed_tellings: scope.allowedTellings,
    fts_query: ftsQuery,
    hits: hits.slice(0, limit),
  }
}

if (import.meta.main) {
  const stats = reindex()
  console.log('✓ sol27 FTS5 cache rebuilt:', JSON.stringify(stats, null, 2))
}
