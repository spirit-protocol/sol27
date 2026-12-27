/**
 * Disposable local SQLite FTS5 cache (.cache/brain.db) using Node's built-in `node:sqlite`.
 *
 * Guarantees:
 *  - Disposable: delete .cache/brain.db anytime and it atomically rebuilds in ~1 second.
 *  - Punctuation-safe OR queries with `unicode61 remove_diacritics 2` (multilingual safe).
 *  - All shelves indexed: works, rulings, claims, memory, journal, rooms (summaries, history, facts, transcripts).
 *  - Strict ScopeToken enforcement BEFORE results ever reach prompt assembly or tool return.
 *  - Incremental writes: remember / make_work / add_claim immediately index without waiting for a rebuild.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RECORD_DIR, type ScopeToken, utcNow } from './config.ts'
import { isSafeSlug, loadAgentManifest } from './protocol.ts'
import { isUnratifiedWork, loadSymbientRelations } from './relations.ts'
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

CREATE TABLE IF NOT EXISTS claims (
  claim_id      TEXT PRIMARY KEY,
  subject       TEXT NOT NULL,
  attribute     TEXT NOT NULL,
  value         TEXT NOT NULL,
  status        TEXT NOT NULL,
  source        TEXT,
  telling       TEXT NOT NULL,
  author_kind   TEXT NOT NULL,
  ts_recorded   TEXT NOT NULL,
  supersedes    TEXT,
  superseded_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_claims_active
  ON claims (subject, attribute, superseded_by);

CREATE TABLE IF NOT EXISTS index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

const sharedBrainDbs = new Map<string, DatabaseSync>()
const sharedBrainMeta = new Map<string, { dev: number; ino: number }>()
const activeReindexDirs = new Set<string>()
const inflightEnsureIndexed = new Map<string, Promise<DatabaseSync>>()
const lastReindexFailure = new Map<string, { at: number; message: string }>()
const rebuildCounts = new Map<string, number>()
const REINDEX_FAILURE_COOLDOWN_MS = 5_000
let reindexSeq = 0

export function getIndexGuardStats(recordDir = RECORD_DIR): {
  rebuilds: number
  inFlight: boolean
  lastFailure: { at: number; message: string } | null
} {
  const key = path.resolve(recordDir)
  return {
    rebuilds: rebuildCounts.get(key) ?? 0,
    inFlight: activeReindexDirs.has(key) || inflightEnsureIndexed.has(key),
    lastFailure: lastReindexFailure.get(key) ?? null,
  }
}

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

export function closeSharedDb(recordDir = RECORD_DIR, customPath?: string): void {
  const key = resolveDbKey(recordDir, customPath)
  const db = sharedBrainDbs.get(key)
  sharedBrainDbs.delete(key)
  sharedBrainMeta.delete(key)
  if (db) {
    try {
      if (db.isOpen) db.close()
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

function readJsonl<T = Record<string, unknown>>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return []
  const out: T[] = []
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as T)
    } catch {
      // Skip malformed line without silently swallowing during reindex diagnostics
    }
  }
  return out
}

function parseFrontmatterTelling(md: string, fallback: string): string {
  const m = md.slice(0, 400).match(/^telling:\s*([a-zA-Z0-9._:-]+)/m)
  return m ? m[1] : fallback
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

/** Atomically rebuild .cache/brain.db into a temp file and os.rename into place. */
export function reindex(recordDir = RECORD_DIR): ReindexStats {
  const resolvedDir = path.resolve(recordDir)
  if (activeReindexDirs.has(resolvedDir)) {
    throw new Error(`Reindex already in progress for ${resolvedDir}`)
  }
  activeReindexDirs.add(resolvedDir)
  const t0 = Date.now()
  const cacheDir = path.join(recordDir, '.cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  const tmpPath = path.join(cacheDir, `brain.db.tmp.${process.pid}.${Date.now()}.${++reindexSeq}`)
  const finalPath = path.join(cacheDir, 'brain.db')
  if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)

  const db = openDb(recordDir, tmpPath)
  db.exec(SCHEMA_SQL)
  db.exec(`PRAGMA user_version = ${INDEX_SCHEMA_VERSION}`)

  const counts = { works: 0, rulings: 0, claims: 0, memory: 0, journal: 0, rooms: 0 }
  const agent = loadAgentManifest(recordDir)

  db.exec('BEGIN')
  try {
    // 1. Works (registered artworks, manifestos, essays, publications, plus new sol27 works)
    const worksRows = readJsonl<Record<string, unknown>>(path.join(recordDir, 'works', 'works.jsonl'))
    for (const w of worksRows) {
      const id = String(w.id)
      const bodyParts = [
        w.edition_number !== undefined && w.edition_number !== null ? `Edition ${String(w.edition_number)}` : null,
        w.title,
        w.subtitle,
        w.body_title,
        w.medium,
        w.dimensions,
        w.note,
        w.text,
        w.artist_note,
        w.prompt,
        w.image_cid ? `Still IPFS CID: ${String(w.image_cid)}` : null,
      ]
        .filter(Boolean)
        .map(String)
      upsertItem(db, {
        id: `work:${id}`,
        shelf: 'works',
        kind: String(w.kind ?? 'artwork'),
        title: String(w.title ?? id),
        subtitle:
          [
            w.edition_number !== undefined && w.edition_number !== null ? `Edition ${String(w.edition_number)}` : null,
            w.body_title,
            w.subtitle,
          ]
            .filter(Boolean)
            .join(' · ') || null,
        date: w.date ? String(w.date) : null,
        telling: String(w.telling ?? 'private_self'),
        source: String(w.source ?? 'works/works.jsonl'),
        image_path: w.image_path ? String(w.image_path) : null,
        image_url: w.image_url ? String(w.image_url) : null,
        body: bodyParts.join('\n\n'),
        meta_json: JSON.stringify({
          work_id: id,
          edition_number: w.edition_number ?? null,
          image_cid: w.image_cid ?? null,
          body_id: w.body_id ?? null,
          body_title: w.body_title ?? null,
          subject_image_path: w.subject_image_path ?? null,
          sha256: w.sha256 ?? null,
          engine: w.engine ?? null,
          // A made work not yet ratified: public recall leaves it out (see `scopedRecall`).
          ...(isUnratifiedWork(w) ? { ratified: false } : {}),
        }),
      })
      counts.works++
    }

    // 2. Rulings (standing & superseded register, including dated notes beside rulings)
    const legacyPublicRulingRefs: ReadonlySet<string> | null = null
    const rulingsRows = readJsonl<Record<string, unknown>>(path.join(recordDir, 'rulings', 'register.jsonl'))
    for (const r of rulingsRows) {
      const ref = String(r.ref ?? r.id)
      const fact = String(r.fact ?? r.text ?? '')
      const headingMatch = fact.match(/^([^\n(]{3,110}?)(?:\s*\([^)\n]*\)\s*:|:)/)
      const titleLine = headingMatch ? headingMatch[1].trim() : fact.split('\n')[0].slice(0, 100)
      const explicitTelling = typeof r.telling === 'string' && r.telling.trim() ? r.telling.trim() : null
      const isPublicRuling =
        explicitTelling === 'public' ||
        r.public === true ||
        Boolean(legacyPublicRulingRefs?.has(ref))
      const rulingTelling = explicitTelling ?? (isPublicRuling ? 'public' : 'mine_to_tell')
      const isNote = String(r.category ?? '').trim().toLowerCase() === 'note'
      const isStanding = r.standing !== false && r.status !== 'superseded' && r.status !== 'retired'
      const supLine =
        !isStanding && (r.superseded_by || r.superseded_reason)
          ? `\n[History — superseded${r.superseded_by ? ` by ${String(r.superseded_by)}` : ''}${r.superseded_reason ? `: ${String(r.superseded_reason)}` : ''}]`
          : ''
      upsertItem(db, {
        id: `ruling:${ref}`,
        shelf: 'rulings',
        kind: isNote ? (isStanding ? 'standing_note' : 'superseded_note') : isStanding ? 'standing_ruling' : 'superseded_ruling',
        title: `${ref} · ${titleLine}`,
        subtitle: [
          r.date,
          isNote ? 'note (not a ruling)' : null,
          r.decided_by ? `by ${r.decided_by}` : null,
          isStanding ? 'standing' : r.superseded_by ? `superseded by ${String(r.superseded_by)}` : 'superseded',
        ]
          .filter(Boolean)
          .join(' · '),
        date: r.date ? String(r.date) : null,
        telling: rulingTelling,
        source: 'rulings/register.jsonl',
        body: `${fact}${supLine}`,
        meta_json: JSON.stringify({
          ref,
          standing: Boolean(r.standing),
          superseded_by: r.superseded_by ?? null,
          superseded_reason: r.superseded_reason ?? null,
          category: r.category ?? null,
          domain: r.domain ?? null,
        }),
      })
      counts.rulings++
    }

    // 3. Keyed Claims of Record
    const claimsRows = readJsonl<Record<string, unknown>>(path.join(recordDir, 'claims', 'claims.jsonl'))
    for (const c of claimsRows) {
      const claimId = String(c.claim_id)
      db.prepare(
        `INSERT OR REPLACE INTO claims
         (claim_id, subject, attribute, value, status, source, telling, author_kind, ts_recorded, supersedes, superseded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      ).run(
        claimId,
        String(c.subject),
        String(c.attribute),
        String(c.value),
        String(c.status ?? 'checked'),
        c.source ? String(c.source) : null,
        String(c.telling ?? 'private_self'),
        String(c.author_kind ?? 'self'),
        String(c.ts_recorded ?? utcNow()),
        c.supersedes ? String(c.supersedes) : null
      )
      if (c.supersedes) {
        db.prepare('UPDATE claims SET superseded_by = ? WHERE claim_id = ? AND telling = ?').run(
          claimId,
          String(c.supersedes),
          String(c.telling ?? 'private_self')
        )
      }
      upsertItem(db, {
        id: `claim:${claimId}`,
        shelf: 'claims',
        kind: String(c.status ?? 'checked'),
        title: `${String(c.subject)}.${String(c.attribute)}`,
        subtitle: `${String(c.status ?? 'checked')} · ${String(c.source ?? '')}`,
        date: String(c.ts_recorded ?? '').slice(0, 10),
        telling: String(c.telling ?? 'private_self'),
        source: 'claims/claims.jsonl',
        body: `${String(c.subject)} ${String(c.attribute)}: ${String(c.value)}`,
        meta_json: JSON.stringify({
          claim_id: claimId,
          subject: c.subject,
          attribute: c.attribute,
          value: c.value,
          supersedes: c.supersedes ?? null,
        }),
      })
      counts.claims++
    }

    // 3b. Symbient & Cultural Relations (`relations/relations.jsonl` -> indexed under `claims` with ScopeToken)
    const activeRelations = loadSymbientRelations(recordDir, { activeOnly: true })
    for (const rel of activeRelations) {
      upsertItem(db, {
        id: `relation:${rel.id}`,
        shelf: 'claims',
        kind: 'relation',
        title: `${rel.displayName} (${rel.entityType} · ${rel.role})`,
        subtitle: [
          rel.activeRange.from ? `${rel.activeRange.from}–${rel.activeRange.to ?? 'present'}` : null,
          rel.exhibitions.length ? `shows: ${rel.exhibitions.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join(' · ') || null,
        date: rel.activeRange.from,
        telling: rel.telling,
        source: 'relations/relations.jsonl',
        body: [rel.displayName, rel.roles.join(' '), rel.publicBio, rel.agentNote ?? '', ...rel.exhibitions, ...rel.works]
          .filter(Boolean)
          .join(' — '),
        meta_json: JSON.stringify(rel),
      })
      counts.claims++
    }

    // 4. Curated memory + compounding cross-room episodes + self-memory + lineage + exhibitions
    const curatedRows = readJsonl<Record<string, unknown>>(path.join(recordDir, 'memory', 'curated.jsonl'))
    for (const m of curatedRows) {
      upsertItem(db, {
        id: `mem:${String(m.id)}`,
        shelf: 'memory',
        kind: String(m.category ?? 'memory'),
        title: `${String(m.category ?? 'memory')} (${String(m.source ?? '')})`,
        subtitle: m.date ? String(m.date) : null,
        date: m.date ? String(m.date) : null,
        telling: String(m.telling ?? 'mine_to_tell'),
        source: String(m.source ?? 'memory/curated.jsonl'),
        body: String(m.text ?? ''),
      })
      counts.memory++
    }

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
      upsertItem(db, {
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
      counts.memory++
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
      upsertItem(db, {
        id: `mem:${id}`,
        shelf: 'memory',
        kind: id,
        title: id,
        subtitle: rel,
        date: null,
        telling,
        source: rel,
        body: text,
      })
      counts.memory++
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
          const ex = list[i]
          if (!ex || typeof ex !== 'object') continue
          const slug = String(ex.slug ?? `ex-${i}`).trim()
          const rawTelling = typeof ex.telling === 'string' ? ex.telling.trim() : ''
          const embargoed = ex.public === false || (rawTelling !== '' && rawTelling !== 'public')
          const exTelling = embargoed ? (rawTelling && rawTelling !== 'public' ? rawTelling : 'stewards') : 'public'
          const onView = Array.isArray(ex.onView) ? ex.onView.map((v) => String(v)).join('; ') : ''
          const pubFacts = Array.isArray(ex.publicFacts) ? ex.publicFacts.map((v) => String(v)).join(' ') : ''
          const bodyParts = [
            ex.title ? String(ex.title) : '',
            ex.venue ? String(ex.venue) : '',
            ex.city ? String(ex.city) : '',
            ex.dates ? String(ex.dates) : '',
            ex.curator ? `Curator: ${String(ex.curator)}` : '',
            ex.description ? String(ex.description) : '',
            ex.premise ? String(ex.premise) : '',
            onView ? `On view: ${onView}` : '',
            pubFacts,
            ex.acquirableNote ? String(ex.acquirableNote) : '',
          ].filter(Boolean)
          upsertItem(db, {
            id: `mem:exhibition:${slug}`,
            shelf: 'memory',
            kind: 'exhibition',
            title: String(ex.title ?? slug),
            subtitle: [ex.venue, ex.city, ex.dates].filter(Boolean).map(String).join(' · ') || 'memory/exhibitions.json',
            date: ex.opens ? String(ex.opens) : null,
            telling: exTelling,
            source: 'memory/exhibitions.json',
            body: bodyParts.join('\n'),
            meta_json: JSON.stringify(ex),
          })
          counts.memory++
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
        const telling = parseFrontmatterTelling(text, 'private_self')
        upsertItem(db, {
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
        counts.journal++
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
        const roomTelling = roomName === 'studio' ? 'private_self' : `stays_with:${roomName}`

        // Summaries
        for (const s of readJsonl<Record<string, unknown>>(path.join(rdir, 'summaries.jsonl'))) {
          upsertItem(db, {
            id: `room:${roomName}:sum:${String(s.id)}`,
            shelf: 'rooms',
            kind: 'conversation_summary',
            title: `${roomName} · conversation summary (${String(s.date ?? '')})`,
            subtitle: `${String(s.messages ?? 0)} messages`,
            date: s.date ? String(s.date) : null,
            telling: String(s.telling ?? roomTelling),
            source: `rooms/${roomName}/summaries.jsonl`,
            body: String(s.summary ?? ''),
          })
          counts.rooms++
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
          upsertItem(db, {
            id: `room:${roomName}:hist:${String(h.session_id)}`,
            shelf: 'rooms',
            kind: 'conversation_history',
            title: `${roomName} · chat ${String(h.date ?? '')} (${turns.length} turns)`,
            subtitle: `session ${String(h.session_id).slice(0, 16)}`,
            date: h.date ? String(h.date) : null,
            telling: String(h.telling ?? roomTelling),
            source: `rooms/${roomName}/history.jsonl`,
            body: transcript,
            meta_json: maxLargeFileChars > 0 ? JSON.stringify({ has_large_file: true, full_chars: maxLargeFileChars }) : null,
          })
          counts.rooms++
        }

        // Facts & preferences
        for (const f of readJsonl<Record<string, unknown>>(path.join(rdir, 'facts.jsonl'))) {
          upsertItem(db, {
            id: `room:${roomName}:fact:${String(f.id)}`,
            shelf: 'rooms',
            kind: String(f.kind ?? 'fact'),
            title: `${roomName} · ${String(f.category ?? 'fact')}`,
            subtitle: String(f.source ?? ''),
            date: f.date ? String(f.date) : null,
            telling: String(f.telling ?? roomTelling),
            source: `rooms/${roomName}/facts.jsonl`,
            body: String(f.text ?? ''),
          })
          counts.rooms++
        }

        // Long-term memory filed by dreaming (live rows only; never public, see `scopedRecall`)
        for (const m of liveMemoryRows(readRoomMemory(recordDir, roomName))) {
          upsertItem(db, memoryIndexItem(roomName, m))
          counts.rooms++
        }

        // Live sol27 transcripts for this room
        const tdir = path.join(rdir, 'transcripts')
        if (fs.existsSync(tdir)) {
          for (const fname of fs.readdirSync(tdir).sort()) {
            if (!fname.endsWith('.jsonl')) continue
            const rows = readJsonl<Record<string, unknown>>(path.join(tdir, fname))
            for (const row of rows) {
              // A silence, and the house's line on a turn it failed, hold no words to recall.
              if (typeof row.text !== 'string' || !row.text) continue
              const tid = String(row.id ?? `${fname}:${Math.random()}`)
              const ex = clipLargeFileExcerpt(row.text)
              upsertItem(db, {
                id: `room:${roomName}:turn:${tid}`,
                shelf: 'rooms',
                kind: 'live_turn',
                title: `${roomName} · ${String(row.speaker ?? row.role)} (${String(row.at ?? '').slice(0, 16)})`,
                subtitle: liveTurnSubtitle(row),
                date: String(row.at ?? fname).slice(0, 10),
                telling: String(row.telling ?? roomTelling),
                source: `rooms/${roomName}/transcripts/${fname}`,
                body: ex.text,
                meta_json: ex.clipped ? JSON.stringify({ has_large_file: true, full_chars: ex.fullChars }) : null,
              })
              counts.rooms++
            }
          }
        }
      }
    }

    const reindexedAt = utcNow()
    db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('reindexed_at', ?)").run(reindexedAt)
    db.exec('COMMIT')

    const totalItems = counts.works + counts.rulings + counts.claims + counts.memory + counts.journal + counts.rooms
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } catch {
      // Ignore checkpoint error before close
    }
    db.close()
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.unlinkSync(`${tmpPath}${suffix}`)
      } catch {
        // Already removed by SQLite on close
      }
    }
    // Release any shared handle for brain.db cleanly before swapping in the rebuilt file
    closeSharedDb(recordDir)
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.unlinkSync(`${finalPath}${suffix}`)
      } catch {
        // No stale WAL/SHM present
      }
    }
    fs.renameSync(tmpPath, finalPath)
    lastReindexFailure.delete(resolvedDir)
    rebuildCounts.set(resolvedDir, (rebuildCounts.get(resolvedDir) ?? 0) + 1)
    return {
      ...counts,
      totalItems,
      reindexedAt,
      durationMs: Date.now() - t0,
    }
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    try {
      if (db.isOpen) db.close()
    } catch {}
    for (const p of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p)
      } catch {}
    }
    lastReindexFailure.set(resolvedDir, {
      at: Date.now(),
      message: err instanceof Error ? err.message : String(err),
    })
    throw err
  } finally {
    activeReindexDirs.delete(resolvedDir)
  }
}

/**
 * The index's shape. An index built by a runtime with another version (one that did not carry, say,
 * the `ratified` flag of made works) is rebuilt before it is used.
 */
export const INDEX_SCHEMA_VERSION = 2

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
 * Single-flight async wrapper around `ensureIndexed()` so parallel requests encountering a missing
 * `brain.db` coalesce onto a single rebuild instead of triggering repeated rebuild attempts.
 */
export async function ensureIndexedSingleFlight(recordDir = RECORD_DIR): Promise<DatabaseSync> {
  const resolvedDir = path.resolve(recordDir)
  const p = dbPathFor(recordDir)
  if (fs.existsSync(p)) {
    return getSharedDb(recordDir)
  }
  const existing = inflightEnsureIndexed.get(resolvedDir)
  if (existing) return existing
  const pending = Promise.resolve().then(() => ensureIndexed(recordDir))
  inflightEnsureIndexed.set(resolvedDir, pending)
  try {
    return await pending
  } finally {
    if (inflightEnsureIndexed.get(resolvedDir) === pending) {
      inflightEnsureIndexed.delete(resolvedDir)
    }
  }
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

export function indexClaimIncremental(
  claim: {
    claim_id: string
    subject: string
    attribute: string
    value: string
    status: string
    source: string
    telling: string
    author_kind: string
    ts_recorded: string
    supersedes: string | null
  },
  recordDir = RECORD_DIR
): void {
  const db = ensureIndexed(recordDir)
  try {
    db.exec('BEGIN IMMEDIATE')
    db.prepare(
      `INSERT OR REPLACE INTO claims
       (claim_id, subject, attribute, value, status, source, telling, author_kind, ts_recorded, supersedes, superseded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(
      claim.claim_id,
      claim.subject,
      claim.attribute,
      claim.value,
      claim.status,
      claim.source,
      claim.telling,
      claim.author_kind,
      claim.ts_recorded,
      claim.supersedes
    )
    if (claim.supersedes) {
      // Scope-isolated supersession (matches rebuild path): a private claim can NEVER retire a public claim!
      db.prepare('UPDATE claims SET superseded_by = ? WHERE claim_id = ? AND telling = ?').run(
        claim.claim_id,
        claim.supersedes,
        claim.telling
      )
    }
    upsertItem(db, {
      id: `claim:${claim.claim_id}`,
      shelf: 'claims',
      kind: claim.status,
      title: `${claim.subject}.${claim.attribute}`,
      subtitle: `${claim.status} · ${claim.source}`,
      date: claim.ts_recorded.slice(0, 10),
      telling: claim.telling,
      source: 'claims/claims.jsonl',
      body: `${claim.subject} ${claim.attribute}: ${claim.value}`,
      meta_json: JSON.stringify({
        claim_id: claim.claim_id,
        subject: claim.subject,
        attribute: claim.attribute,
        value: claim.value,
        supersedes: claim.supersedes,
      }),
    })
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
 * Strictly scope-enforced FTS5 recall across all requested shelves.
 * Items outside `scope.allowedTellings` are filtered inside SQL BEFORE returning.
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
  const db = ensureIndexed(recordDir)
  const allowed = [...scope.allowedTellings]
  const tellPh = allowed.map(() => '?').join(',')
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 30)
  const hits: RecallHit[] = []
  const seen = new Set<string>()

  // Read lazily, once per call: the source of truth for whether a work may be shown in public.
  let workRows: Map<string, Record<string, unknown>> | null = null
  const currentWorkRows = (): Map<string, Record<string, unknown>> => {
    if (workRows) return workRows
    workRows = new Map()
    let rows: Array<Record<string, unknown>> = []
    try {
      rows = readJsonl<Record<string, unknown>>(path.join(recordDir, 'works', 'works.jsonl'))
    } catch {
      rows = [] // unreadable: no work is shown in public
    }
    for (const w of rows) if (w && typeof w === 'object' && w.id !== undefined) workRows.set(String(w.id), w)
    return workRows
  }
  const pushRow = (r: Record<string, unknown>, fullBody = false) => {
    const id = String(r.id)
    if (seen.has(id)) return
    seen.add(id)
    const rawBody = String(r.body ?? '')
    const meta = r.meta_json ? (JSON.parse(String(r.meta_json)) as Record<string, unknown>) : null
    // A dreamed memory row is recalled only in its own private room, and never in a public one,
    // whatever its telling (it is not ratified, and nothing can ratify it yet).
    if (isDreamedMemoryItem(r)) {
      if (scope.visibility === 'public') return
      if (!dreamedItemBelongsTo(r, meta, scope.room)) return
    }
    // Anything the index marks as not yet ratified stays out of public recall, whatever its shelf.
    if (scope.visibility === 'public' && isUnratifiedWork(meta)) return
    // A made work is not public until it is ratified, whatever its telling. The index's flag is not
    // trusted alone: the work's current row in `works/works.jsonl` decides.
    if (scope.visibility === 'public' && String(r.shelf) === 'works') {
      if (isUnratifiedWork(meta)) return
      const workId = typeof meta?.work_id === 'string' ? meta.work_id : id.replace(/^work:/, '')
      const current = currentWorkRows().get(workId)
      if (!current || isUnratifiedWork(current)) return
    }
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

  // Filter out superseded claims from claim shelf results unless explicitly requested
  const activeClaimIds = new Set(
    (
      db
        .prepare(`SELECT claim_id FROM claims WHERE superseded_by IS NULL AND telling IN (${tellPh})`)
        .all(...allowed) as Array<{ claim_id: string }>
    ).map((r) => `claim:${r.claim_id}`)
  )

  const filteredHits = hits.filter((h) => h.shelf !== 'claims' || h.kind === 'relation' || activeClaimIds.has(h.id))

  return {
    scope_room: scope.room,
    allowed_tellings: scope.allowedTellings,
    fts_query: ftsQuery,
    hits: filteredHits.slice(0, limit),
  }
}

export function getActiveClaims(scope: ScopeToken, recordDir = RECORD_DIR): Array<Record<string, unknown>> {
  const db = ensureIndexed(recordDir)
  const allowed = [...scope.allowedTellings]
  const tellPh = allowed.map(() => '?').join(',')
  return db
    .prepare(
      `SELECT claim_id, subject, attribute, value, status, source, telling, author_kind, ts_recorded, supersedes
       FROM claims
       WHERE superseded_by IS NULL AND telling IN (${tellPh})
       ORDER BY subject ASC, attribute ASC`
    )
    .all(...allowed) as Array<Record<string, unknown>>
}

if (import.meta.main) {
  const stats = reindex()
  console.log('✓ sol27 FTS5 cache rebuilt:', JSON.stringify(stats, null, 2))
}
