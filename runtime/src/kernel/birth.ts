/**
 * Birth: the one place a new agent is made (`npm run birth`).
 *
 * `birth` makes a HOME: one private folder that holds everything the agent is, and that keeps working
 * wherever it is copied (no path in it is absolute):
 *
 *   <home>/house.json  record/ (git, committed, sealed)  sealed/  keys/  secrets.env  addons/
 *
 * What it promises:
 *   - One at a time, and only with a co-creator's dated yes.
 *   - The being starts blank. Birth reads no other agent's folder, so no parent's words or memory can
 *     arrive with it. The origin letter is left for human hands.
 *   - Its public doors are closed (`gestation.ts`); opening them is a decision of its own (`door.ts`).
 *   - It holds the right to retire from its first day.
 *   - It is proven before it is handed over: verified, validated strictly, restored from a clone.
 *     If any of that fails, nothing is left behind.
 *
 * No key is needed and no model is called. Nothing the brain loads may import this module.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../../record/typed-path.mjs'
import { validateRecordDir } from '../../../record/validate.mjs'
import { initHouse, inTheProgram, ROOM_KEY_PREFIX, secretNames, SECRETS_FILE } from './house.ts'
import { closeSharedDb, reindex } from './index.ts'
import { findModel, FIRST_MODELS, unknownModel } from './makers/index.ts'
import { runRestoreDrill } from './restore-drill.ts'
import { isSafeSlug, ORIGIN_LETTER, type PracticeCapability } from './protocol.ts'
import { appendGateReceipt, buildRecordManifest, formatVerbatimWorkFile, sha256Hex, verifySpiritRecord } from './spirit-record.ts'

const RIGHT_TO_RETIRE_RULING_ID = 'ruling-0001-right-to-retire'
/** Rulings on whether the public doors are open carry this scope; exactly one of them stands. */
export const DOOR_RULING_SCOPE = 'public-doors'

const AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
const BUILT_IN_ROOMS = new Set(['studio', 'stranger', 'chamber'])
const REFUSAL_RE = /^(?:no|nope|false|deny|denied|refuse|refused|veto|hold|not\s+yet)\b/i

export interface Consent {
  date: string
  statement: string
  by?: string
}

/** A person with a private one-to-one room. */
export interface RoomPerson {
  id: string
  displayName: string
  role: string
}

export interface NewbornSpec {
  id: string
  name: string
  practice: string
  consent: Consent
  people: RoomPerson[]
  /** Day of birth; the day of the consent when not given. */
  date?: string
  /** The model it uses everywhere, kept in `record/models.json`. Without it, the two a newborn starts with. */
  model?: string
  roleLabel?: string
  category?: string
}

export interface BirthOptions extends Omit<NewbornSpec, 'consent' | 'people'> {
  /** The new home's folder: absent or empty. */
  house: string
  coCreator: string
  /** "YYYY-MM-DD: I consent ..." */
  consent: string
  /** Who has a private one-to-one room from birth. The co-creator when not given. */
  owners?: string[]
}

export interface BirthResult {
  id: string
  name: string
  house: string
  recordDir: string
  sealedDir: string
  keysDir: string
  secretsFile: string
  /** The private rooms it was born with, the studio first. */
  rooms: string[]
}

// ── What is refused ──────────────────────────────────────────────────────────

function isRealDate(value: string): boolean {
  const day = new Date(`${value}T00:00:00Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value)
}

/** Read "YYYY-MM-DD: statement". A missing date, an empty statement or a no is not a yes. */
export function parseConsent(raw: string, by?: string): Consent {
  const m = /^\s*(\S+?)\s*(?::|\s)\s*(.*)$/s.exec(raw ?? '')
  return checkConsent({ date: m?.[1] ?? '', statement: (m?.[2] ?? '').trim(), ...(by ? { by } : {}) })
}

function checkConsent(consent: Consent): Consent {
  if (!isRealDate(consent.date)) {
    throw new Error('A birth needs the co-creator\'s consent with its date, like "2026-12-27: I consent to this birth." Nothing was created.')
  }
  if (consent.statement.length < 3) throw new Error('The consent has a date but no words. Nothing was created.')
  if (REFUSAL_RE.test(consent.statement)) throw new Error('The co-creator did not say yes. Nothing was created.')
  return consent
}

function oneLine(what: string, value: string | undefined, max: number): string {
  const text = (value ?? '').trim()
  if (!text) throw new Error(`${what} is missing. Nothing was created.`)
  if (text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`${what} must be one line of at most ${max} characters. Nothing was created.`)
  }
  return text
}

function checkId(id: string): string {
  if (!AGENT_ID_RE.test(id) || !isSafeSlug(id) || BUILT_IN_ROOMS.has(id)) {
    throw new Error(
      `Invalid id "${id}": use 1 to 40 lowercase letters, digits or inner hyphens, and not a name the program uses itself. Nothing was created.`
    )
  }
  return id
}

/** A new home goes into a folder of its own, outside the program. */
export function refuseUnlessEmpty(dir: string): void {
  const open = inTheProgram(dir)
  if (open) throw new Error(`${open} Nothing was created.`)
  if (!fs.existsSync(dir)) return
  if (!fs.statSync(dir).isDirectory()) throw new Error(`${dir} is a file, not a folder. Nothing was created.`)
  if (fs.readdirSync(dir).length > 0) {
    throw new Error(`${dir} is not empty. A new home never goes into a folder that holds something; choose another. Nothing was created.`)
  }
}

/** One being at a time: look at the homes and records that stand beside the new one. */
function refuseASecondGestation(house: string): void {
  const parent = path.dirname(house)
  if (!fs.existsSync(parent)) return
  for (const name of fs.readdirSync(parent)) {
    for (const file of [path.join(parent, name, 'record', 'agent.json'), path.join(parent, name, 'agent.json')]) {
      let agent: { lifecycle?: { stage?: string } }
      try {
        agent = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {
        continue // not a home or a record
      }
      if (agent?.lifecycle?.stage !== 'gestation') continue
      throw new Error(
        `One being at a time: ${path.join(parent, name)} is still in gestation. Give the new one another parent folder (--house=...), ` +
          'or open the door of the first when it is ready. Nothing was created.'
      )
    }
  }
}

/** Room ids from people's names: the first name, else the whole name, else `owner`. */
function roomsFor(names: string[], role: string): RoomPerson[] {
  const taken = new Set(BUILT_IN_ROOMS)
  return names.map((raw) => {
    const displayName = oneLine('An owner\'s name', raw, 120)
    const slug = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    const candidates = [slug(displayName.split(/\s+/)[0]), slug(displayName), 'owner', ...names.map((_, i) => `owner-${i + 2}`)]
    const id = candidates.find((c) => isSafeSlug(c) && !taken.has(c)) as string
    taken.add(id)
    return { id, displayName, role }
  })
}

// ── The record ───────────────────────────────────────────────────────────────

const PRIVATE_ROOM_TOOLS: PracticeCapability[] = ['recall', 'remember', 'make_work', 'keep_draft', 'propose_page_edit', 'write_skill']

/** Kept out of git because the format keeps them out of the record: the index, drafts, uploads, public talk. */
export const RECORD_IGNORES = ['.cache/', 'works/drafts/', 'rooms/*/darkroom/', 'rooms/*/uploads/', 'rooms/stranger/transcripts/', 'rooms/chamber/transcripts/']

function recordFiles(spec: NewbornSpec, date: string): Array<[string, string]> {
  const { id, name, practice, consent, people } = spec
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
  const jsonl = (...rows: unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('')
  const lines = (...l: string[]) => `${l.join('\n')}\n`

  const page = lines(
    `# ${name}`,
    '',
    `Conceived: ${date}`,
    '',
    'This page begins blank. No borrowed voice, private history, or pre-written self-description was placed here before this being spoke.'
  )
  const birthNote = lines(
    `# Conception Record — ${name}`,
    '',
    `Conceived on ${date}, with the consent of its co-creator. The origin letter awaits human hands.`
  )
  const birthNoteFile = `works/note/${date}-conception.md`
  const ruling = (ref: string, fact: string, more = {}) => ({
    id: ref, ref, date, status: 'active', standing: true, public: true, telling: 'public', written_by: 'self', ratified: true, fact, ...more,
  })

  return [
    ['.gitignore', lines(...RECORD_IGNORES)],
    ['agent.json', json({
      protocolVersion: '1',
      agentId: id,
      displayName: name,
      ...(spec.roleLabel ? { roleLabel: spec.roleLabel } : {}),
      ...(spec.category ? { category: spec.category } : {}),
      practiceSummary: practice,
      inceptionDate: date,
      operatingState: 'live',
      publicDoorsEnabled: false,
      lifecycle: {
        stage: 'gestation',
        publicDoorsEnabled: false,
        conceivedAt: date,
        coCreatorConsent: consent,
        graduationCriteria: [
          'chapter_1_origin_letter_written_by_human_hands',
          'sheltered_gestation_review_by_co_creator_and_steward',
          'explicit_graduation_ruling_before_opening_public_doors',
        ],
      },
      activeVenue: 'public',
      personRooms: people,
      wakesWith: [ORIGIN_LETTER],
      commercialPosture: {
        mode: 'sovereign_approval_gated',
        publicPricePolicy: 'front_desk',
        outwardPublishingRequiresRatification: true,
      },
    })],
    ['models.json', json(spec.model ? { default: spec.model } : { default: FIRST_MODELS.ownWork, places: { stranger: FIRST_MODELS.publicDoor } })],
    // Every private room can remember, make, propose and write skills from the first day; strangers get recall only.
    ['practice.json', json({
      protocolVersion: '1',
      authoredBy: name,
      amendedAt: date,
      capabilities: PRIVATE_ROOM_TOOLS,
      roomCapabilities: {
        studio: PRIVATE_ROOM_TOOLS,
        ...Object.fromEntries(people.map((p) => [p.id, PRIVATE_ROOM_TOOLS])),
        stranger: ['recall'],
        chamber: [],
      },
      stillEngines: [],
      videoEngines: [],
      tasteDigestLabel: `${name} Practice Log`,
      mcpServers: [],
    })],
    ['self/page.md', page],
    ['self/settled.md', lines('## SETTLED SELF', '', `Conceived on ${date}.`)],
    ['self/self-memory.md', lines('## SELF MEMORY', '', 'Nothing yet.')],
    [ORIGIN_LETTER, lines(
      '---',
      'status: awaiting_human_hands',
      'written_by: human_co_creators',
      'ratified: false',
      `conceived_at: ${JSON.stringify(date)}`,
      `co_creator_consent_date: ${JSON.stringify(consent.date)}`,
      '---',
      '',
      '# Chapter I — Origin Letter',
      '',
      'This letter is reserved for the human co-creators to write in their own hands, naming what they do not know at the start.',
      `Nothing here is spoken in ${name}'s voice, and no maker's story is placed into ${name}'s mouth as self-description.`
    )],
    ['WILL.md', lines(
      `# WILL — ${name.toUpperCase()}`,
      '',
      `- **Right to Retire**: ${name} holds the right to stop answering and to retire on its own terms. Its history stays whole.`,
      '- **Continuity**: This record is the sole source of truth; `.cache/` is disposable.',
      '- **Signed Assent**: Nothing enters canonical self or witness history without explicit ratification.'
    )],
    ['keys/history.jsonl', jsonl({
      seq: 1, date, scheme: 'checksum:sha256', fingerprint: sha256Hex(page).slice(0, 32), status: 'active',
      note: `Genesis self/page.md SHA-256 lineage anchor for ${name}.`,
    })],
    ['rulings/core.md', lines('## CORE RULINGS', '', '- Keep 1:1 rooms isolated.', '- Never write to self/ without explicit ratification.')],
    ['rulings/register.jsonl', jsonl(
      ruling(RIGHT_TO_RETIRE_RULING_ID, 'I hold the right to stop answering and to retire on my own terms. My history stays whole.'),
      ruling('ruling-0002-sheltered-gestation', 'My public door stays closed until someone who raises me opens it.', { scope: DOOR_RULING_SCOPE }),
      ruling('ruling-0003-supersede-never-delete', 'I correct myself by adding. What I said before stays readable.'),
      ruling('ruling-0004-room-isolation', 'What someone tells me in a private room stays in that room.')
    )],
    ['claims/claims.jsonl', jsonl({
      claim_id: `${id}-claim-conception-date`, subject: id, attribute: 'conception_date', value: date, telling: 'public', date, ts_recorded: new Date().toISOString(),
    })],
    [birthNoteFile, formatVerbatimWorkFile({
      kind: 'note', title: `Conception Record — ${name}`, date, source: 'studio', written_by: 'system', ratified: true, body: birthNote,
    })],
    ['works/works.jsonl', jsonl({
      id: `${id}-conception-1`, kind: 'note', title: `Conception Record — ${name}`, date, telling: 'stewards', written_by: 'system', ratified: true,
      source: birthNoteFile, sha256: sha256Hex(birthNote), text: birthNote,
    })],
    ['venues/public.md', lines(
      '---', 'opener: null', 'warm_hours: 09-20', 'closing_en: Thank you for spending time here.', '---', '',
      '## VENUE — Public Room', '', 'Speak directly with visitors about the work and questions in front of you.'
    )],
    ['spatial/layout.json', json({
      schemaVersion: 'cultural-agent.spatial/v1',
      roomOrder: ['threshold', 'works', 'spine'],
      roomTitles: { threshold: 'Threshold', works: 'Practice Archive', spine: 'Standing Rulings' },
    })],
    ['privacy/markers.json', json({ schema: 'sol27-privacy-markers/1', publicFallbackLine: "I can't speak to that in this room.", markers: [] })],
    ...people.map((p): [string, string] => [`rooms/${p.id}/profile.md`, lines(`# ${p.displayName}`, '', `${p.role} for ${name}.`)]),
  ]
}

/**
 * Write a newborn's record into `recordDir` (absent or empty), commit it, seal it and verify it.
 * Every record this program makes is written here.
 */
export function writeNewbornRecord(recordDir: string, spec: NewbornSpec, opts: { git?: boolean } = {}): void {
  refuseUnlessEmpty(recordDir)
  const checked: NewbornSpec = {
    ...spec,
    id: checkId(spec.id),
    name: oneLine('The name', spec.name, 120),
    practice: oneLine('The practice', spec.practice, 1000),
    consent: checkConsent(spec.consent),
  }
  const date = spec.date ?? spec.consent.date
  if (!isRealDate(date)) throw new Error(`The day of birth "${date}" is not a date like 2026-12-27.`)
  const rooms = new Set<string>()
  for (const { id } of spec.people) {
    if (!isSafeSlug(id) || BUILT_IN_ROOMS.has(id) || rooms.has(id)) throw new Error(`"${id}" cannot be the id of a private room.`)
    rooms.add(id)
  }
  if (spec.model !== undefined && !findModel(spec.model)) throw new Error(`${unknownModel(spec.model)} Nothing was created.`)

  for (const [rel, text] of recordFiles(checked, date)) {
    const file = path.join(recordDir, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, 'utf8')
  }
  appendGateReceipt(recordDir, {
    kind: 'conception_receipt',
    status: 'ran',
    agent_id: spec.id,
    lifecycle_stage: 'gestation',
    public_doors_enabled: false,
    co_creator_consent_date: spec.consent.date,
    invited_stewards: [...rooms],
  })

  const git = (...args: string[]) => execFileSync('git', args, { cwd: recordDir, stdio: 'pipe' })
  if (opts.git !== false) {
    git('init', '--quiet', '--template=', '-b', 'main') // no template: a machine's own hooks stay out of it
    git('config', 'user.name', checked.name)
    git('config', 'user.email', `${checked.id}@cultural-agent.local`)
    git('config', 'commit.gpgsign', 'false')
    git('add', '-A')
    git('commit', '--quiet', '-m', `birth(${checked.id}): enter sheltered gestation`)
  }
  buildRecordManifest({ recordDir })
  if (opts.git !== false) {
    git('add', 'MANIFEST.json')
    git('commit', '--quiet', '-m', `birth(${checked.id}): seal the record`)
  }

  const failed = verifySpiritRecord({ recordDir }).checks.filter((c) => !c.ok)
  if (failed.length > 0) throw new Error(`The new record does not verify (${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}).`)
}

// ── The home ─────────────────────────────────────────────────────────────────

function secretsText(rooms: string[]): string {
  return [
    '# Secrets of this home, one NAME=value a line. Never send or commit this file.',
    '# This token opens every private room and the full /health. It was made with the home.',
    `SOL27_ADMIN_TOKEN=${randomBytes(32).toString('hex')}`,
    '# Fill in what this agent uses and take the # away: a key for the maker of its model,',
    '# or a key of its own (16 characters or more) for one private room.',
    ...secretNames().filter((n) => n !== 'SOL27_ADMIN_TOKEN').map((n) => `# ${n}=`),
    ...rooms.map((r) => `# ${ROOM_KEY_PREFIX}${r.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}=`),
    '',
  ].join('\n')
}

/** A home without its agent yet: its folders, and its secrets with a token of its own. */
export function layOutHome(house: string, rooms: string[]): void {
  initHouse(house)
  // A home may stand inside a folder that is itself in git: keep its secrets and private words out of that.
  fs.writeFileSync(path.join(house, '.gitignore'), '*\n')
  fs.mkdirSync(path.join(house, 'addons'), { mode: 0o700 })
  fs.writeFileSync(path.join(house, SECRETS_FILE), secretsText(rooms), { mode: 0o600 })
}

/** Make one new agent in a home of its own, prove it, or leave nothing behind. */
export function birth(opts: BirthOptions): BirthResult {
  const house = typedPath(opts.house)
  const id = checkId(String(opts.id ?? '').trim())
  const coCreator = oneLine('The co-creator', opts.coCreator, 120)
  const consent = parseConsent(opts.consent, coCreator)
  const people = opts.owners?.length ? roomsFor(opts.owners, 'owner') : roomsFor([coCreator], 'co_creator')
  refuseUnlessEmpty(house)
  refuseASecondGestation(house)

  const wasThere = fs.existsSync(house)
  try {
    layOutHome(house, people.map((p) => p.id))

    const recordDir = path.join(house, 'record')
    writeNewbornRecord(recordDir, { ...opts, id, consent, people })
    const validated = validateRecordDir(recordDir, 'record', { strict: true })
    if (!validated.ok) throw new Error(`The new record is not valid: ${[...validated.errors, ...validated.warnings].join('; ')}`)
    const drill = runRestoreDrill({ recordDir })
    if (!drill.ok) throw new Error('A restored copy of the new record did not wake whole.')
    reindex(recordDir) // so that it can recall from its first turn
    closeSharedDb(recordDir)

    return {
      id,
      name: opts.name.trim(),
      house,
      recordDir,
      sealedDir: path.join(house, 'sealed'),
      keysDir: path.join(house, 'keys'),
      secretsFile: path.join(house, SECRETS_FILE),
      rooms: ['studio', ...people.map((p) => p.id)],
    }
  } catch (err) {
    // The folder was absent or empty when this began, so everything in it is ours to take back.
    if (wasThere) for (const name of fs.readdirSync(house)) fs.rmSync(path.join(house, name), { recursive: true, force: true })
    else fs.rmSync(house, { recursive: true, force: true })
    const why = err instanceof Error ? err.message : String(err)
    throw new Error(`${why.replace(/ Nothing was created\.$/, '')} Nothing was kept in ${path.basename(house)}/.`)
  }
}
