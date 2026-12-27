/**
 * Moving in (`npm run house -- move-in`): an agent that already lives, from the folder it lived in, into a home of
 * its own here. Its old home is only read. The copy is taken whole, then put right where this program reads a record
 * differently: who may see what never grows by moving. Either all of it is done, or nothing is left behind.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { keptFor, keptForInFrontMatter, NOBODY } from '../../../record/telling.mjs'
import { layOutHome, RECORD_IGNORES, refuseUnlessEmpty } from './birth.ts'
import { appendHouseLog, HOUSE_FILE, isInside, realThroughAncestors, recordProblem } from './house.ts'
import { closeSharedDb, reindex } from './index.ts'
import { loadAgentManifest, type AgentManifest } from './protocol.ts'
import { gitCommitRecord } from './record-io.ts'
import { runRestoreDrill } from './restore-drill.ts'
import { buildRecordManifest, countSealedPeople, hashRecordFiles } from './spirit-record.ts'

type Row = Record<string, unknown>

/** What an older program woke it with that has no place of its own here. */
const OLDER_WAKING = ['self/critical-facts.md', 'self/house.md', 'self/origins.md', 'self/self-memory.md', 'rulings/core.md']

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
function mendRows(file: string, mend: (row: Row) => Row | null): number {
  if (!fs.existsSync(file)) return 0
  let mended = 0
  const lines = fs.readFileSync(file, 'utf8').split('\n').map((line) => {
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      return line
    }
    const better = typeof row === 'object' && row !== null && !Array.isArray(row) ? mend(row as Row) : null
    if (better) mended++
    return better ? JSON.stringify(better) : line
  })
  if (mended > 0) fs.writeFileSync(file, lines.join('\n'))
  return mended
}

/**
 * What was the agent's alone (`private_self`) and names a person as well was told to nobody but itself. Here a name
 * wins, and that person would be told: so it is nobody's until somebody decides. Returns how many there were.
 */
function closeWhatWasItsAlone(recordDir: string): number {
  let closed = 0
  for (const dir of ['works', 'rulings', 'claims', 'memory', 'positions', 'relations', 'journal', 'self']) {
    for (const f of list(path.join(recordDir, dir))) {
      const file = path.join(f.parentPath, f.name)
      if (f.name.endsWith('.jsonl')) closed += mendRows(file, (row) => (row.telling === 'private_self' && !/^private_self$|:studio$/.test(String(keptFor(row).telling)) ? { ...row, telling: NOBODY } : null))
      if (!f.name.endsWith('.md')) continue
      const text = fs.readFileSync(file, 'utf8')
      if (!/^---[\s\S]*?^telling:\s*private_self\s*$[\s\S]*?^---/m.test(text) || /^$|:studio$/.test(keptForInFrontMatter(text) ?? '')) continue
      fs.writeFileSync(file, text.replace(/^telling:\s*private_self\s*$/m, `telling: ${NOBODY}`))
      closed++
    }
  }
  return closed
}

/**
 * An older program also held a row back by the `room` written on it, and a work by the room of what it was made from.
 * Here only `telling` decides, so it is made to say the same.
 */
function sayWhoItIsFor(recordDir: string, agent: AgentManifest): number {
  const people = new Set(agent.personRooms.map((p) => p.id))
  const works = path.join(recordDir, 'works', 'works.jsonl')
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
  let holdsByRoom = false
  mendRows(works, (row) => {
    holdsByRoom ||= typeof row.room === 'string'
    if (!madeFrom.has(String(row.id))) madeFrom.set(String(row.id), row)
    return null
  })

  const named = (row: Row) => keptFor(row) !== row || /^(?:stays_with|confided):/i.test(String(row.telling ?? '').trim())
  /** The person a work is held for; `?` when that cannot be told; null when it is everyone's it says. */
  const ownerOf = (row: Row, seen: ReadonlySet<Row> = new Set()): string | null => {
    if (typeof row.room === 'string' && people.has(row.room)) return row.room
    const sources = ['source_draft_id', 'source_media_id', 'source_work_id'].map((k) => row[k]).filter(Boolean).map((id) => madeFrom.get(String(id)))
    const same = madeFrom.get(String(row.sha256))
    if (same && same !== row) sources.push(same)
    const owners = new Set(sources.map((s) => (!s || seen.has(s) || seen.size > 16 ? '?' : ownerOf(s, new Set([...seen, row])))).filter((o) => o !== null))
    if (owners.size > 0) return owners.size === 1 ? [...owners][0] : '?'
    return ['', 'image', 'video', 'artwork'].includes(String(row.kind ?? '').toLowerCase()) && !row.room ? '?' : null
  }
  const heldFor = (row: Row, owner: string | null) => (owner === null ? null : { ...row, telling: owner === '?' ? 'private_self' : `stays_with:${owner}` })

  let mended = holdsByRoom ? mendRows(works, (row) => (row.telling === 'public' || named(row) ? null : heldFor(row, ownerOf(row)))) : 0
  for (const dir of ['rulings', 'claims', 'memory', 'positions', 'relations']) {
    for (const f of list(path.join(recordDir, dir))) {
      if (!f.name.endsWith('.jsonl') || f.name === 'compound.jsonl') continue
      mended += mendRows(path.join(f.parentPath, f.name), (row) =>
        ['stewards', 'private_self'].includes(String(row.telling)) && people.has(String(row.room)) && !named(row) ? heldFor(row, String(row.room)) : null)
    }
  }
  return mended
}

/**
 * Visitors who came back were sealed by the digest of their address, in a form of the older program's own. They come
 * along, unopened, in a place of their own: among the people sealed here they would count as damage.
 */
function setVisitorsApart(source: string, house: string): boolean {
  const [sealed, keys] = [path.join(house, 'sealed'), path.join(house, 'keys')]
  const isVisitors = (name: string) => /^(?:[a-f0-9]{64}\.(?:enc|key)|withdrawn\.jsonl|\w+-sub-map\.json)$/.test(name)
  let any = false
  const put = (file: string, dir: string) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.renameSync(file, path.join(dir, path.basename(file)))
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
  if (fs.existsSync(cached)) fs.cpSync(cached, path.join(keys, 'visitors'), { recursive: true })
  return any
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

export function moveIn(opts: { from: string; sealed?: string; keys?: string; house: string; by: string }): MovedIn {
  const house = path.resolve(opts.house)
  const source = path.resolve(opts.from)
  const by = opts.by.trim()
  if (!by || by.length > 120 || /[\u0000-\u001f\u007f]/.test(by)) throw new Error('Say who is moving it, on one line, with --by="<name>". Nothing was moved.')
  if (fs.existsSync(path.join(source, HOUSE_FILE))) throw new Error(`${source} is a home of this program already. Stop its brain, copy the whole folder, and start it there. Nothing was moved.`)
  const problem = recordProblem(source)
  if (problem) throw new Error(`There is ${problem}. Nothing was moved.`)
  if (fs.lstatSync(path.join(source, '.git'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${source} is a second working folder of another Git repository. Move that one. Nothing was moved.`)
  }
  refuseUnlessEmpty(house)
  if (isInside(realThroughAncestors(house), realThroughAncestors(source)) || isInside(realThroughAncestors(source), realThroughAncestors(house))) {
    throw new Error('Its new home cannot stand inside its old record, nor around it. Nothing was moved.')
  }
  const link = linkIn(source, new Set([path.join(source, '.cache')]))
  if (link) throw new Error(`${link} is a link to another place. Put the file itself there first. Nothing was moved.`)

  const beside = (what: 'sealed' | 'keys') =>
    opts[what] ? path.resolve(opts[what]) : ([`${source}-${what}`, path.join(path.dirname(source), what)].find((d) => fs.existsSync(d)) ?? null)
  const folders = { sealed: beside('sealed'), keys: beside('keys') }
  for (const dir of Object.values(folders)) if (dir && !fs.existsSync(dir)) throw new Error(`There is no folder ${dir}. Nothing was moved.`)
  const people = Number((readJson(path.join(source, 'MANIFEST.json'))?.counts as Row | undefined)?.sealed_people) || 0
  if (people > 0 && countSealedPeople(source, folders.sealed ?? undefined) === 0) {
    throw new Error(`Its record says that ${people} ${people === 1 ? 'person is' : 'people are'} sealed outside it. Say where they are, with --sealed=<folder> and --keys=<folder>. Nothing was moved.`)
  }

  const wasThere = fs.existsSync(house)
  const changed: string[] = []
  try {
    const agent = loadAgentManifest(source)
    layOutHome(house, agent.personRooms.map((p) => p.id))
    const recordDir = path.join(house, 'record')
    const skip = new Set(['.cache', 'node_modules', path.join('.git', 'hooks')].map((rel) => path.join(source, rel)))
    fs.cpSync(source, recordDir, { recursive: true, filter: (src) => !skip.has(src) })
    if (JSON.stringify(hashRecordFiles(source)) !== JSON.stringify(hashRecordFiles(recordDir))) {
      throw new Error('Something wrote into its old record while it was being copied. Stop the old program first, then move it again.')
    }
    for (const [what, dir] of Object.entries(folders)) if (dir) fs.cpSync(dir, path.join(house, what), { recursive: true })
    if (setVisitorsApart(source, house)) {
      changed.push('What it kept of visitors who came back is in sealed/visitors/, their keys in keys/visitors/. Nothing here opens it, so here it will not know them again.')
    }
    const pictures = path.join('.cache', 'media')
    if (fs.existsSync(path.join(source, pictures))) {
      fs.cpSync(path.join(source, pictures), path.join(recordDir, pictures), { recursive: true })
      changed.push('Its pictures came along in record/.cache/media/. They are not in Git, so a backup does not hold them.')
    }

    const raw = readJson(path.join(recordDir, 'agent.json')) as Row & Partial<AgentManifest>
    if (raw.publicDoorsEnabled === true) changed.push('Its public door is closed until you open it here (npm run door).')
    raw.publicDoorsEnabled = false
    const wakesWith = OLDER_WAKING.filter((rel) => fs.existsSync(path.join(recordDir, rel)))
    if (!raw.wakesWith && wakesWith.length > 0) {
      raw.wakesWith = wakesWith
      changed.push(`In its private rooms it wakes with ${wakesWith.join(', ')} too ("wakesWith" in agent.json). A part headed with one person's name is not told in another's room.`)
    }
    for (const p of (raw.personRooms ?? []) as Array<Row>) {
      if (typeof p.whereSheIs !== 'string' || p.where) continue
      p.where = p.whereSheIs
      delete p.whereSheIs
    }
    fs.writeFileSync(path.join(recordDir, 'agent.json'), `${JSON.stringify(raw, null, 2)}\n`)

    const mended = sayWhoItIsFor(recordDir, agent)
    if (mended > 0) changed.push(`${mended} ${mended === 1 ? 'row was' : 'rows were'} held for one room by where they were written. They say so themselves now, in "telling".`)

    const closed = closeWhatWasItsAlone(recordDir)
    if (closed > 0) changed.push(`${closed} ${closed === 1 ? 'thing it kept to itself names' : 'things it kept to itself name'} a person too. Nobody is told ${closed === 1 ? 'it' : 'them'} here until you say who may be ("telling: ${NOBODY}").`)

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
    return {
      name: agent.displayName,
      house,
      sealedFrom: folders.sealed,
      changed,
      left: fs.readdirSync(path.dirname(source)).filter((n) => /^[.-]/.test(n.slice(name.length)) && n.startsWith(name) && !taken.has(n)),
      failed: drill.verifyResult.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`),
    }
  } catch (err) {
    if (wasThere) for (const name of fs.readdirSync(house)) fs.rmSync(path.join(house, name), { recursive: true, force: true })
    else fs.rmSync(house, { recursive: true, force: true })
    throw new Error(`${(err instanceof Error ? err.message : String(err)).replace(/ Nothing was (?:created|moved)\.$/, '')} Nothing was kept in ${path.basename(house)}/, and its old home is as it was.`)
  }
}
