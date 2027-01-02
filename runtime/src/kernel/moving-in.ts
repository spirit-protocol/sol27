/**
 * Moving in (`npm run house -- move-in`): an agent that already lives, from the folder it lived in, into a home of
 * its own here. Its old home is only read. The copy is taken whole, then put right where this program reads a record
 * differently: who may see what never grows by moving. Until the last step is done, nothing runs from the new home.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../../record/typed-path.mjs'
import { frontOf, heardInRoom, idOf, keptFor, keptForInRoom, NOBODY } from '../../../record/telling.mjs'
import { layOutHome, RECORD_IGNORES, refuseUnlessEmpty } from './birth.ts'
import { appendHouseLog, HOUSE_FILE, isInside, realThroughAncestors, recordProblem, shellWord, UNFINISHED_MOVE, unfinishedMove } from './house.ts'
import { closeSharedDb, readJsonl, reindex } from './index.ts'
import { oneLine } from './material.ts'
import { getStudioRoomIds, loadAgentManifest, ORIGIN_LETTER, roomHasCapability, scopeForAgentRoom, waitsForItsWriters, type AgentManifest } from './protocol.ts'
import { gitCommitRecord } from './record-io.ts'
import { runRestoreDrill } from './restore-drill.ts'
import { folder, openShown, pictureFile } from './shown.ts'
import { buildRecordManifest, countSealedPeople, hashRecordFiles, sealedElsewhere, STAYS_RECEIPT } from './spirit-record.ts'
import { appendReceipt, draftIdOf } from './tools.ts'

type Row = Record<string, unknown>

/** What an older program woke it with that has no place of its own here. */
const OLDER_WAKING = [ORIGIN_LETTER, 'self/critical-facts.md', 'self/house.md', 'self/origins.md', 'self/self-memory.md', 'rulings/core.md']
/** The same, once they were ratified: what it learned of how it behaves, and what it was following. */
const WAKING_ONCE_RATIFIED = ['self/settled-conduct.md', 'memory/threads.md']
/** The room shows this many. */
const DRAFTS_A_ROOM = 20

const WRITTEN_MEANWHILE = 'Something wrote into its old home while it was being copied. Stop the old program first, then move it again.'

export interface MovedIn {
  name: string
  house: string
  sealedFrom: string | null
  /** What was put right in the copy, a sentence each. */
  changed: string[]
  /** What stood beside its old record and was not brought. */
  left: string[]
  /** What of the record does not verify, as it did or did not before. */
  failed: string[]
}

const readJson = (file: string): Row | null => {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])

/** The first link under a folder. Node's own recursive listing would follow it. */
function linkIn(dir: string, skip: ReadonlySet<string>): string | null {
  for (const f of list(dir)) {
    const at = path.join(dir, f.name)
    if (f.isSymbolicLink()) return at
    const inside = f.isDirectory() && !skip.has(at) ? linkIn(at, skip) : null
    if (inside) return inside
  }
  return null
}

/** Change some rows of a file of rows; every other line stays as it was, to the letter. */
function mendRows(file: string, mend: (row: Row) => Row | null): void {
  let mended = false
  const lines = fs.readFileSync(file, 'utf8').split('\n').map((line) => {
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      return line
    }
    const better = typeof row === 'object' && row !== null && !Array.isArray(row) ? mend(row as Row) : null
    mended ||= better !== null
    return better ? JSON.stringify(better) : line
  })
  if (mended) fs.writeFileSync(file, lines.join('\n'))
}

/** Rooms of an older program that were no one person's. */
const SHARED_ROOMS = ['studio', 'stranger', 'chamber']
/** How a row without a `telling` was read. On the other shelves it was the agent's to tell. */
const READ_AS: Record<string, string> = { works: 'private_self', claims: 'private_self', journal: 'private_self' }

/**
 * Here `telling` alone says who may know a thing, and a person named beside it wins over it. An older program asked
 * more: the person had to be one whom the `telling` allowed too, the `room` on a row for the owners or on one without
 * a `telling` held it to that room, and a work was told only in the room of what it was made from. (The `room` on a
 * row that is the agent's to tell was only where it was written, and holds nothing.) So the copy is made to say in
 * `telling` what that came to, and where it came to nobody, that.
 */
function sayWhoItIsFor(recordDir: string, agent: AgentManifest): string[] {
  const people = new Set(agent.personRooms.map((p) => p.id))
  const unknown = new Set<string>()
  /** The person whose room a row names: null when it names none, `?` when that is nobody's id. */
  const roomOf = (row: Row): string | null => {
    const id = idOf(row.room)
    if (id === null || SHARED_ROOMS.includes(id)) return null
    if (!people.has(id)) unknown.add(String(row.room).trim())
    return id
  }
  const mayHear = (id: string, telling: string) =>
    (people.has(id) || id === 'studio' ? scopeForAgentRoom(id, agent, { compound: false }).allowedTellings : ['public', 'mine_to_tell', `stays_with:${id}`, `confided:${id}`, `room:${id}`]).includes(telling)
  const heldFor = (id: string, telling: string) => (id !== '?' && mayHear(id, telling) ? `stays_with:${id}` : NOBODY)

  const madeFrom = new Map<string, Row>()
  const note = (row: Row | null, room?: string) => {
    for (const key of row ? [row.id, row.sha256] : []) if (typeof key === 'string' && key) madeFrom.set(key, room ? { ...row, room } : (row as Row))
  }
  for (const f of list(path.join(recordDir, 'works', 'drafts'))) if (f.name.endsWith('.json')) note(readJson(path.join(f.parentPath, f.name)))
  for (const p of people) {
    for (const sub of ['darkroom', 'uploads']) {
      for (const f of list(path.join(recordDir, 'rooms', p, sub))) if (f.name.endsWith('.json')) note(readJson(path.join(f.parentPath, f.name)), p)
    }
  }
  const works = path.join(recordDir, 'works', 'works.jsonl')
  let holdsByRoom = false
  if (fs.existsSync(works)) {
    mendRows(works, (row) => {
      holdsByRoom ||= typeof row.room === 'string'
      if (!madeFrom.has(String(row.id))) madeFrom.set(String(row.id), row)
      return null
    })
  }
  /** The person a work was held for; `?` when that cannot be told; null when it is everyone's it says. `bare`: for a picture of which nothing says where it is from. */
  const ownerOf = (row: Row, bare: '?' | null = '?', seen: ReadonlySet<Row> = new Set()): string | null => {
    const room = roomOf(row)
    if (room) return room
    const sources = ['source_draft_id', 'source_media_id', 'source_work_id'].map((k) => row[k]).filter(Boolean).map((id) => madeFrom.get(String(id)))
    const same = madeFrom.get(String(row.sha256))
    if (same && same !== row) sources.push(same)
    const owners = new Set(sources.map((s) => (!s || seen.has(s) || seen.size > 16 ? '?' : ownerOf(s, bare, new Set([...seen, row])))).filter((o) => o !== null))
    if (owners.size > 0) return owners.size === 1 ? [...owners][0] : '?'
    return ['', 'image', 'video', 'artwork'].includes(String(row.kind ?? '').toLowerCase()) && idOf(row.room) === null ? bare : null
  }
  /**
   * A work nobody said yes to, or of which nothing says so, with a picture out of a person's room, waits there as one made here does
   * (`make_work`): for that person's yes. Where its trace is lost it waits for any keeper's, and nobody is told it.
   */
  const waiting = (row: Row): Row | null => {
    const meant = keptFor({ telling: row.telling }).telling ?? READ_AS.works
    if (row.ratified === true || row.meant_for !== undefined || !Array.isArray(row.assets) || row.assets.length === 0 || !['public', 'mine_to_tell', 'stewards'].includes(meant) || keptFor({ ...row, telling: undefined }).telling) return null
    const owners = new Set(row.assets.map((a) => ownerOf({ ...row, sha256: a?.sha256 ?? row.sha256 }, null)).filter((o) => o !== null))
    const owner = owners.size > 1 ? '?' : [...owners][0]
    if (!owner) return null
    return { telling: owner === '?' ? NOBODY : `stays_with:${owner}`, ratified: false, meant_for: meant, shown_in: owner === '?' ? 'studio' : owner }
  }

  /** The `telling` a row or a text must have here, or null when what it says does. */
  const better = (row: Row, shelf: string, file: string): string | null => {
    const written = typeof row.telling === 'string' && !row.telling.trim() ? undefined : row.telling
    const said = keptFor({ telling: written ?? READ_AS[shelf] }).telling as string | undefined
    const named = keptFor({ ...row, telling: undefined }).telling
    if (named && named !== NOBODY && said && !mayHear(named.slice(named.indexOf(':') + 1), said)) return NOBODY
    if (shelf === 'works') {
      const owner = path.join(recordDir, 'works', 'works.jsonl') !== file ? roomOf(row) : holdsByRoom ? ownerOf(row) : null
      const now = named ?? (said as string)
      if (owner === null || now === 'public' || now === NOBODY) return null
      const held = heldFor(owner, now)
      return held !== NOBODY && now.includes(':') ? null : held
    }
    // The working notes between turns have a reader of their own, which asks their `room` itself.
    if (named || path.basename(file) === 'compound.jsonl') return null
    if (said === undefined ? row.public === true : said.trim() !== 'stewards') return null
    const room = roomOf(row)
    return room && heldFor(room, said?.trim() ?? 'mine_to_tell')
  }

  /** Only `true` is a yes. Anything else that stands there (null, "false", "pending") says that there was none yet. */
  const notYet = (row: Row): Row | null => (row.ratified === undefined || typeof row.ratified === 'boolean' ? null : { ratified: false })
  let [held, closed, wait, undecided] = [0, 0, 0, 0]
  const count = (telling: string | null) => {
    if (telling) telling === NOBODY ? closed++ : held++
    return telling
  }
  for (const shelf of ['works', 'rulings', 'claims', 'memory', 'positions', 'relations', 'journal', 'self']) {
    const dir = path.join(recordDir, shelf)
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true, recursive: true }) : []) {
      const file = path.join(f.parentPath, f.name)
      if (!f.isFile()) continue
      if (f.name.endsWith('.jsonl')) {
        mendRows(file, (was) => {
          const no = notYet(was)
          if (no) undecided++
          const row = { ...was, ...no }
          const waits = file === works ? waiting(row) : null
          if (waits) wait++
          const telling = waits ? null : count(better(row, shelf, file))
          // The yes compares the row with the work's own file, so the two say the same.
          const own = file === works && /^[\w.-]+$/.test(String(row.id)) ? path.join(dir, 'new', `${row.id}.json`) : ''
          const made = own ? readJson(own) : null
          const now = { ...no, ...waits, ...(telling ? { telling } : {}) }
          const there = { ...(made && notYet(made)), ...now }
          if (made && Object.keys(there).length > 0) fs.writeFileSync(own, `${JSON.stringify({ ...made, ...there }, null, 2)}\n`)
          return Object.keys(now).length > 0 ? { ...row, ...now } : null
        })
      }
      if (!f.name.endsWith('.md')) continue
      const text = fs.readFileSync(file, 'utf8')
      const telling = count(better(frontOf(text), shelf, file))
      if (!telling) continue
      fs.writeFileSync(file, text.replace(/^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---)/, (_, open, front, close) =>
        `${open}telling: ${telling}\n${front.split('\n').filter((l: string) => !/^\s*telling\s*:/i.test(l)).join('\n')}${close}`))
    }
  }
  // Exhibitions stand in one file each. Their `room` may be a hall: in one that is not for the owners it counts only when it is a person's.
  for (const rel of ['exhibitions/exhibitions.json', 'memory/exhibitions.json']) {
    const file = path.join(recordDir, rel)
    let all
    try {
      all = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const before = closed + held
    for (const show of [all, all?.EXHIBITIONS, all?.exhibitions].filter(Array.isArray).flat()) {
      if (!show || typeof show !== 'object') continue
      const room = String(show.telling).trim() === 'stewards' || people.has(idOf(show.room) ?? '') ? show.room : undefined
      const telling = count(better({ ...show, room }, 'exhibitions', file))
      if (telling) show.telling = telling
    }
    if (closed + held > before) fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`)
  }
  const changed: string[] = []
  if (held > 0) changed.push(`${held} ${held === 1 ? 'thing was' : 'things were'} held for one room by where they were written or what they were made from. They say so themselves now, in "telling".`)
  if (closed > 0) changed.push(`${closed} ${closed === 1 ? 'thing names' : 'things name'} a person or a room, and did not say that it may be told there. Nobody is told ${closed === 1 ? 'it' : 'them'} here until you say who may be ("telling: ${NOBODY}").`)
  if (undecided > 0) changed.push(`${undecided} ${undecided === 1 ? 'row says' : 'rows say'} neither true nor false under "ratified". That is read as not yet: ${undecided === 1 ? 'it waits' : 'they wait'} for a yes, and strangers are not told ${undecided === 1 ? 'it' : 'them'}.`)
  if (wait > 0) changed.push(`${wait} ${wait === 1 ? 'work' : 'works'} that nobody said yes to ${wait === 1 ? 'has' : 'have'} a picture out of a person's room, or one whose trace is lost. It waits there for that person's yes, and where the trace is lost nobody is told until a keeper says yes: npm run work -- list --unratified.`)
  if (unknown.size > 0) changed.push(`Some name a room that is not here (${[...unknown].slice(0, 9).join(', ')}${unknown.size > 9 ? ', ...' : ''}). What was held for it, nobody is told.`)
  return changed
}

/**
 * What it was still working on. There a draft was a file in `works/drafts/`, here it is a line in its room, and its
 * picture lies with that room's pictures. Two of one title are two versions of one draft.
 */
function bringDrafts(recordDir: string, agent: AgentManifest): string[] {
  const at = (rel: string) => path.join(recordDir, rel)
  const rooms = new Map<string, Row[]>(['studio', ...agent.personRooms.map((p) => p.id)].map((id) => [id, []]))
  const kept = new Set(readJsonl<Row>(at('works/works.jsonl')).map((w) => String(w?.source_draft_id)))
  let left = 0
  for (const f of list(at('works/drafts'))) {
    const d = f.name.endsWith('.json') ? readJson(path.join(f.parentPath, f.name)) : null
    if (!d || !['draft', 'undefined'].includes(String(d.status)) || kept.has(String(d.draft_id ?? d.id ?? f.name.slice(0, -5)))) continue
    const room = idOf(d.room) ?? '?'
    const text = String(d.body ?? d.text ?? d.prompt ?? '').trim()
    const title = oneLine(d.title) || oneLine(text).slice(0, 60)
    const written = Date.parse(String(d.created_at ?? d.at))
    if (!text || !rooms.has(room) || !heardInRoom(d, room)) left++
    else rooms.get(room)?.push({ id: draftIdOf(room, title), title, at: new Date(written || Date.now()).toISOString(), room, telling: keptForInRoom(d, room), written_by: 'self', text, from: `works/drafts/${f.name}`, sha256: d.sha256 })
  }
  let brought = 0
  for (const [room, all] of rooms) {
    all.sort((a, b) => String(a.at).localeCompare(String(b.at)))
    const newest = new Set([...new Set(all.map((d) => d.id).reverse())].slice(0, DRAFTS_A_ROOM))
    left += new Set(all.map((d) => d.id)).size - newest.size
    brought += newest.size
    const lines = all.filter((d) => newest.has(d.id)).map(({ sha256, ...d }) => {
      let text = d.text
      if (sha256) {
        const file = pictureFile(recordDir, String(sha256))
        const opened = file ? openShown([{ name: String(d.title), data: fs.readFileSync(file).toString('base64') }], true) : ''
        text += typeof opened === 'string' ? '\n\n(Its picture could not be brought.)' : `\n\n(Its picture: "${opened[0].file}". look_at brings it back.)`
        if (typeof opened !== 'string') {
          fs.mkdirSync(folder(recordDir, room), { recursive: true })
          fs.writeFileSync(path.join(folder(recordDir, room), opened[0].file), opened[0].bytes)
        }
      }
      return `${JSON.stringify({ ...d, date: String(d.at).slice(0, 10), text })}\n`
    })
    if (lines.length === 0) continue
    fs.mkdirSync(at(`rooms/${room}`), { recursive: true })
    fs.appendFileSync(at(`rooms/${room}/drafts.jsonl`), lines.join(''))
  }
  return [
    ...(brought > 0 ? [`${brought} open ${brought === 1 ? 'draft is' : 'drafts are'} in the room where ${brought === 1 ? 'it was' : 'they were'} begun. To go on with one it needs the tool "keep_draft" (practice.json), and "pictures" on to see its picture.`] : []),
    ...(left > 0 ? [`${left} more stayed in record/works/drafts/, and it is not shown them: they are older than the newest ${DRAFTS_A_ROOM} of their room, or have no words, or no room here that may see them.`] : []),
  ]
}

/** Pages locked in a way nothing here knows. The people in `sealed/` are not among them. */
function lockedPages(recordDir: string): string[] {
  const files = fs.readdirSync(recordDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.relative(recordDir, path.join(f.parentPath, f.name)))
  return files.filter((rel) => !/^\.(?:git|cache)\//.test(rel) && (/\.sealed\.|\.(?:enc|age|gpg|pgp)$/i.test(rel)
    || (rel.endsWith('.json') && /"alg(?:orithm)?"\s*:\s*"[^"]*(?:aes|chacha)/i.test(fs.readFileSync(path.join(recordDir, rel), 'utf8'))))).sort()
}

/** Visitors who withdrew: every digest in the list of withdrawals is one, also on a line that cannot be read. */
function visitorsWhoWithdrew(house: string): Set<string> {
  const file = path.join(house, 'sealed', 'visitors', 'withdrawn.jsonl')
  return new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').toLowerCase().match(/[a-f0-9]{64}/g) : [])
}

/** The people here whose key is missing, though nobody withdrew them. */
function withoutAKey(house: string): string[] {
  const ledger = path.join(house, 'sealed', 'people', 'ledger.jsonl')
  const gone = new Set(fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter((l) => /"withdrawn"/.test(l)).map((l) => /"person_id"\s*:\s*"([^"]+)"/.exec(l)?.[1]) : [])
  const ids = (dir: string) => list(path.join(house, 'sealed', dir)).filter((f) => f.name.endsWith('.enc')).map((f) => f.name.slice(0, -4))
  const withdrew = visitorsWhoWithdrew(house)
  const visitors = ids('visitors').filter((id) => !withdrew.has(id) && !fs.existsSync(path.join(house, 'keys', 'visitors', `${id}.key`))).length
  return [
    ...ids('people').filter((id) => !gone.has(id) && !fs.existsSync(path.join(house, 'keys', `${id}.key`))),
    ...(visitors > 0 ? [`${visitors} of its visitors`] : []),
  ]
}

/**
 * Visitors who came back were sealed by the digest of their address, in a form of the older program's own. They come
 * along, unopened, in a place of their own: among the people sealed here they would count as damage. The key of one
 * who withdrew does not come.
 */
function setVisitorsApart(source: string, house: string, withKeys: boolean): string[] {
  const [sealed, keys] = [path.join(house, 'sealed'), path.join(house, 'keys')]
  const isVisitors = (name: string) => /^(?:[a-f0-9]{64}\.(?:enc|key)|withdrawn\.jsonl|\w+-sub-map\.json)$/.test(name)
  let any = false
  const put = (file: string, dir: string) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const to = path.join(dir, path.basename(file))
    if (!fs.existsSync(to)) return fs.renameSync(file, to)
    if (to.endsWith('.jsonl')) fs.appendFileSync(to, `\n${fs.readFileSync(file, 'utf8')}`)
    else if (!fs.readFileSync(file).equals(fs.readFileSync(to))) throw new Error(`${path.basename(file)} is in its record and beside it, and the two differ. Keep the right one.`)
    fs.rmSync(file)
  }
  for (const [dir, to] of [[path.join(sealed, 'people'), sealed], [path.join(house, 'record', 'people'), sealed], [keys, keys]]) {
    for (const f of list(dir)) {
      if (!f.isFile()) continue
      const theirs = isVisitors(f.name)
      any ||= theirs && !f.name.endsWith('.json')
      if (theirs) put(path.join(dir, f.name), path.join(to, 'visitors'))
      else if (dir.includes(`${path.sep}record${path.sep}`)) put(path.join(dir, f.name), path.join(sealed, 'people'))
    }
  }
  const cached = path.join(source, '.cache', 'person-keys')
  const theirKeys = path.join(keys, 'visitors')
  if (withKeys && fs.existsSync(cached)) fs.cpSync(cached, theirKeys, { recursive: true })
  const withdrew = visitorsWhoWithdrew(house)
  const dropped = list(theirKeys).filter((f) => withdrew.has(f.name.slice(0, 64).toLowerCase()))
  for (const f of dropped) fs.rmSync(path.join(theirKeys, f.name))
  return [
    ...(any ? ['What it kept of visitors who came back is in sealed/visitors/, their keys in keys/visitors/. Nothing here opens it, so here it will not know them again.'] : []),
    ...(dropped.length > 0 ? [`${dropped.length} ${dropped.length === 1 ? 'visitor' : 'visitors'} had withdrawn, and a key was still there. It was not brought. It is still in the old home.`] : []),
  ]
}

/** A fresh Git folder keeps its history and who writes in it, and nothing that points or runs elsewhere. */
function cutLooseFromTheOldHome(recordDir: string, agent: AgentManifest): string | null {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: recordDir, encoding: 'utf8', stdio: 'pipe' })
  if (!fs.existsSync(path.join(recordDir, '.git'))) {
    git('init', '--quiet', '--template=', '-b', 'main')
    git('config', 'user.name', agent.displayName)
    git('config', 'user.email', `${agent.agentId}@cultural-agent.local`)
    return 'It had no Git history. It has one from today, because it keeps its memory there.'
  }
  const keep = /^(?:user\.(?:name|email)|core\.(?:repositoryformatversion|filemode|bare|ignorecase|precomposeunicode)|extensions\..+)$/i
  const had = git('config', '--local', '--no-includes', '--name-only', '--list').split('\n').filter((k) => k && !keep.test(k))
  for (const key of new Set(had)) git('config', '--local', '--unset-all', key)
  git('config', 'commit.gpgsign', 'false')
  return had.some((k) => /^remote\./.test(k)) ? 'Its copy no longer knows the address its old record was sent to, so nothing from here can reach it.' : null
}

export function moveIn(opts: { from: string; sealed?: string; keys?: string; sealedStays?: string; house: string; by: string }): MovedIn {
  const house = typedPath(opts.house)
  const source = typedPath(opts.from)
  const by = opts.by.trim()
  if (!by || by.length > 120 || /[\u0000-\u001f\u007f]/.test(by)) throw new Error('Say who is moving it, on one line, with --by="<name>". Nothing was moved.')
  const stays = opts.sealedStays?.trim()
  const named = opts.sealed !== undefined || opts.keys !== undefined
  if (stays !== undefined && named) throw new Error('The sealed people stay (--sealed-stays) or they come (--sealed, --keys), not both. Nothing was moved.')
  if (stays === '' || (stays && (stays.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(opts.sealedStays ?? '')))) {
    throw new Error('Say where the sealed people stay, on one line, with --sealed-stays="<where>". Nothing was moved.')
  }
  if (fs.existsSync(path.join(source, HOUSE_FILE))) throw new Error(`${source} is a home of this program already. Stop its brain, copy the whole folder, and start it there. Nothing was moved.`)
  const problem = recordProblem(source)
  if (problem) throw new Error(`There is ${problem}. Nothing was moved.`)
  if (fs.lstatSync(path.join(source, '.git'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${source} is a second working folder of another Git repository. Move that one. Nothing was moved.`)
  }
  const unfinished = unfinishedMove(house)
  if (unfinished) throw new Error(unfinished)
  refuseUnlessEmpty(house)
  if (isInside(realThroughAncestors(house), realThroughAncestors(source)) || isInside(realThroughAncestors(source), realThroughAncestors(house))) {
    throw new Error('Its new home cannot stand inside its old record, nor around it. Nothing was moved.')
  }
  const beside = (what: 'sealed' | 'keys') =>
    opts[what] ? typedPath(opts[what]) : ([`${source}-${what}`, path.join(path.dirname(source), what)].find((d) => fs.existsSync(d)) ?? null)
  const folders = { sealed: beside('sealed'), keys: beside('keys') }
  for (const dir of Object.values(folders)) if (dir && !fs.existsSync(dir)) throw new Error(`There is no folder ${dir}. Nothing was moved.`)
  const people = Number((readJson(path.join(source, 'MANIFEST.json'))?.counts as Row | undefined)?.sealed_people) || 0
  const away = sealedElsewhere(source)
  if (away.bad && away.people === 0) throw new Error(`In its record, ${away.bad} first. Nothing was moved.`)
  if (away.people > 0) {
    if (stays || named) throw new Error(`${away.words} They cannot be brought in yet, nor be said to be in another place. Move it without --sealed, --keys and --sealed-stays: they stay where they are. Nothing was moved.`)
    if (!folders.sealed) throw new Error(`The sealed/ folder of its home is not beside it, and somebody sealed there would be left behind. Copy that folder to ${source}-sealed and its keys/ to ${source}-keys first, or back its home up and restore it into a new one. Nothing was moved.`)
    const here = countSealedPeople(source, folders.sealed)
    if (here + away.people < people) throw new Error(`Its record counts ${people} sealed, and only ${here} would come. ${away.words} Nothing was moved.`)
  }
  if (stays) {
    const near = folders.sealed ?? folders.keys ?? (countSealedPeople(source) > 0 ? path.join(source, 'people') : null)
    if (near) throw new Error(`${near} is there. --sealed-stays is only for sealed files and keys that do not lie with the record: put them where they stay first. Nothing was moved.`)
    if (!Number.isInteger(people) || people < 1) throw new Error('Its record counts nobody who is sealed, so nobody can stay. Move it without --sealed-stays. Nothing was moved.')
  }
  const link = [source, folders.sealed, folders.keys].map((dir) => dir && linkIn(dir, new Set([path.join(source, '.cache')]))).find(Boolean)
  if (link) throw new Error(`${link} is a link to another place. Put the file itself there first. Nothing was moved.`)
  if (!stays && away.people === 0 && people > 0 && countSealedPeople(source, folders.sealed ?? undefined) === 0) {
    throw new Error(`Its record says that ${people} ${people === 1 ? 'person is' : 'people are'} sealed outside it. Say where they are, with --sealed=<folder> and --keys=<folder>. Nothing was moved.`)
  }

  const wasThere = fs.existsSync(house)
  const changed: string[] = []
  const agentFile = path.join(source, 'agent.json')
  const agentText = fs.readFileSync(agentFile, 'utf8')
  fs.mkdirSync(house, { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(path.join(house, UNFINISHED_MOVE), 'This home is not finished: the agent is still being moved in, or the move was cut off. Its old home is as it was.\n')
    const agent = loadAgentManifest(source)
    layOutHome(house, agent.personRooms.map((p) => p.id))
    const recordDir = path.join(house, 'record')
    // Its agent.json comes last, when all is put right: until then nobody has a room in the copy.
    const skip = new Set(['agent.json', '.cache', 'node_modules', path.join('.git', 'hooks')].map((rel) => path.join(source, rel)))
    fs.cpSync(source, recordDir, { recursive: true, filter: (src) => !skip.has(src) })
    for (const [what, dir] of Object.entries(folders)) if (dir) fs.cpSync(dir, path.join(house, what), { recursive: true })
    const { 'agent.json': _, ...theirs } = hashRecordFiles(source)
    const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b)
    if (!same(theirs, hashRecordFiles(recordDir)) || fs.readFileSync(agentFile, 'utf8') !== agentText || Object.entries(folders).some(([what, dir]) => dir && !same(hashRecordFiles(dir), hashRecordFiles(path.join(house, what))))) {
      throw new Error(WRITTEN_MEANWHILE)
    }
    if (stays) appendReceipt(recordDir, { kind: STAYS_RECEIPT, status: 'ran', sealed_people: people, kept_at: stays, said_by: by, files_moved: false, keys_moved: false })
    if (stays || away.people > 0) {
      changed.push(`${sealedElsewhere(recordDir).words} Neither their files nor their keys were moved, and they cannot be brought in later yet.${stays ? '' : ' What its record says about them came along as it was.'}`)
      if (folders.sealed && countSealedPeople(folders.sealed) > 0) changed.push(`Those sealed in the old home itself came along, from ${folders.sealed}.`)
    }
    changed.push(...setVisitorsApart(source, house, !stays))
    for (const f of ['sealed', 'keys'].flatMap((d) => fs.readdirSync(path.join(house, d), { recursive: true, withFileTypes: true }))) {
      fs.chmodSync(path.join(f.parentPath, f.name), f.isDirectory() ? 0o700 : 0o600)
    }
    const keyless = withoutAKey(house)
    if (keyless.length > 0) changed.push(`There is no key here for ${keyless.join(', ')}: what is sealed of them came along, and cannot be opened. If their keys are elsewhere, put them in keys/.`)
    const pictures = path.join('.cache', 'media')
    if (fs.existsSync(path.join(source, pictures))) {
      fs.cpSync(path.join(source, pictures), path.join(recordDir, pictures), { recursive: true })
      changed.push('Its pictures came along in record/.cache/media/. They are not in Git, so a backup does not hold them.')
    }
    const locked = lockedPages(recordDir)
    if (locked.length > 0) changed.push(`${locked.join(', ')}: sealed, and nothing here can open ${locked.length === 1 ? 'it' : 'them'}. ${locked.length === 1 ? 'It' : 'They'} came along unopened, and the agent does not wake with what is inside.`)
    changed.push(...sayWhoItIsFor(recordDir, agent), ...bringDrafts(recordDir, agent))

    const raw = JSON.parse(agentText) as Row & Partial<AgentManifest>
    if (raw.publicDoorsEnabled === true) changed.push('Its public door is closed until you open it here (npm run door).')
    raw.publicDoorsEnabled = false
    const ratified = (rel: string) => /^\uFEFF?---[ \t]*\r?\n(?:(?!---).*\r?\n)*?\s*ratified:\s*true\s*\r?\n/.test(fs.readFileSync(path.join(recordDir, rel), 'utf8'))
    const wakesWith = [...OLDER_WAKING, ...WAKING_ONCE_RATIFIED].filter((rel) => fs.existsSync(path.join(recordDir, rel)) && !waitsForItsWriters(fs.readFileSync(path.join(recordDir, rel), 'utf8')) && (OLDER_WAKING.includes(rel) || ratified(rel)))
    if (!raw.wakesWith && wakesWith.length > 0) {
      raw.wakesWith = wakesWith
      changed.push(`In its private rooms it wakes with ${wakesWith.join(', ')} too ("wakesWith" in agent.json). A part under a heading (#) with one person's name in it is not told in another's room; a name in the text itself closes nothing.`)
    }
    const rooms = getStudioRoomIds(agent)
    if (!rooms.some((room) => roomHasCapability(room, 'make_work', { recordDir: source }))) {
      changed.push(`It cannot file a work of its own yet: nothing in its practice.json gives it "make_work". This one command does, in its studio, and gives it a turn of its own each day: npm run rhythm -- on --at=09:00 --timezone=${Intl.DateTimeFormat().resolvedOptions().timeZone} --by=${shellWord(by)} --allow-make-work --house=${shellWord(house)}. To end the days and leave it the tool: npm run rhythm -- off --by=${shellWord(by)} --house=${shellWord(house)}`)
    }
    for (const p of (raw.personRooms ?? []) as Array<Row>) {
      if (typeof p.whereSheIs !== 'string' || p.where) continue
      p.where = p.whereSheIs
      delete p.whereSheIs
    }
    fs.writeFileSync(path.join(recordDir, 'agent.json'), `${JSON.stringify(raw, null, 2)}\n`)

    const ignores = path.join(recordDir, '.gitignore')
    const own = fs.existsSync(ignores) ? fs.readFileSync(ignores, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !/^\/?(?:rooms|receipts)\//.test(l) && !RECORD_IGNORES.includes(l)) : []
    fs.writeFileSync(ignores, [...RECORD_IGNORES, ...own, ''].join('\n'))
    const loose = cutLooseFromTheOldHome(recordDir, agent)
    if (loose) changed.push(loose)

    gitCommitRecord(recordDir, ['.'], `move: ${agent.agentId} came to live here`, { 'Moved-By': by })
    const dirs = { recordDir, sealedDir: path.join(house, 'sealed') }
    buildRecordManifest(dirs)
    gitCommitRecord(recordDir, ['MANIFEST.json'], `move: seal the record`, { 'Moved-By': by })
    appendHouseLog(house, { event: 'moved_in', agent: agent.agentId, by })
    reindex(recordDir) // so that it can recall from its first turn
    closeSharedDb(recordDir)
    // A clone holds only what Git holds: this is also the proof that a backup would bring all of it back.
    const drill = runRestoreDrill({ ...dirs, keysDir: path.join(house, 'keys') })
    const name = path.basename(source)
    const taken = new Set([name, ...Object.values(folders).filter((d) => d !== null).map((d) => path.basename(d))])
    const moved = {
      name: agent.displayName,
      house,
      sealedFrom: away.people > 0 ? null : folders.sealed,
      changed,
      left: fs.readdirSync(path.dirname(source)).filter((n) => /^[.-]/.test(n.slice(name.length)) && n.startsWith(name) && !taken.has(n)),
      failed: drill.verifyResult.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`),
    }
    fs.rmSync(path.join(house, UNFINISHED_MOVE)) // the very last step
    return moved
  } catch (err) {
    // The mark that it is not finished goes last here as well.
    for (const name of fs.readdirSync(house)) if (name !== UNFINISHED_MOVE) fs.rmSync(path.join(house, name), { recursive: true, force: true })
    fs.rmSync(path.join(house, UNFINISHED_MOVE), { force: true })
    if (!wasThere) fs.rmdirSync(house)
    const { code, message = String(err) } = (err ?? {}) as NodeJS.ErrnoException
    throw new Error(`${code === 'ENOENT' && message.includes(source) ? WRITTEN_MEANWHILE : message.replace(/ Nothing was (?:created|moved)\.$/, '')} Nothing was kept in ${path.basename(house)}/, and its old home is as it was.`)
  }
}
