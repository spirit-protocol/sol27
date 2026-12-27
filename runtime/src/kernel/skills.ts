/**
 * Skills (`runtime/src/kernel/skills.ts`): ways of doing something, written down in the agent's own
 * record as `skills/<name>/SKILL.md`, in the open Agent Skills shape. For the owner: `docs/skills.md`.
 * A private room is told the name and description of each; the text is read with a tool when it is
 * wanted. Loaded only when the record has a `skills` folder or the agent writes its first one.
 */
import fs from 'node:fs'
import path from 'node:path'
import { keptForInFrontMatter } from '../../../record/telling.mjs'
import type { ScopeToken } from './config.ts'
import { writeFileAtomic } from './house.ts'
import { isManifestTrackedPath } from './spirit-record.ts'
import { appendReceipt, noteRoomWrite, type ToolContext, type ToolOutcome } from './tools.ts'

export const SKILLS_DIR = 'skills'
/** What a prompt holds of them at most: so many, and so much of each description. */
export const LISTED = 30
const LISTED_CHARS = 400
/** The most one reading gives, and the most the agent may write into one. */
const READ_CHARS = 100_000
const WRITE_CHARS = 20_000
const MAX_FILE_BYTES = 5_000_000
/** In `metadata`, so that the file stays in the open shape. Without it a skill is the owner's word. */
export const OWN_MARK = /^[ \t]+written_by:[ \t]*self[ \t]*$/m

export interface Skill {
  name: string
  dir: string
  description: string
  /** The agent wrote it itself. */
  own: boolean
  /** Who it is kept for, as in any row. Null: every private room. */
  telling: string | null
  text: string
  /** Why it cannot be used, in one sentence for the owner. */
  problem: string | null
}

export const isSkillName = (name: string): boolean => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
const oneLine = (s: string): string => s.replace(/[\s\p{Cc}]+/gu, ' ').trim()
const atMost = (s: string, max: number, says: string): string => (s.length > max ? `${s.slice(0, max).toWellFormed()}${says}` : s)

/** The regular files under `dir`, by their path in it. Links are named apart and never followed. */
export function filesIn(dir: string): { files: string[]; links: string[] } {
  const all = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  const rel = (kind: 'isFile' | 'isSymbolicLink') =>
    all.filter((e) => e[kind]()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort()
  return { files: rel('isFile'), links: rel('isSymbolicLink') }
}

/** A file that is part of a skill: hidden files, and those the record does not keep, are not. */
export const isSkillFile = (rel: string): boolean => !/(?:^|\/)\./.test(rel) && isManifestTrackedPath(`${SKILLS_DIR}/any/${rel}`)

/** The text of a file, or null when it is not one (a picture, say). */
function readText(file: string): string | null {
  if (fs.statSync(file).size > MAX_FILE_BYTES) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
    return text.includes('\0') ? null : text
  } catch {
    return null
  }
}

function splitFront(text: string): { front: string; body: string } | null {
  const [, front, body] = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text) ?? []
  return front === undefined ? null : { front, body: (body ?? '').trim() }
}

/** One field as one line: plain, quoted, folded (`>`) or over several lines, as skills found in the wild have it. */
export function frontField(front: string, key: string): string {
  const lines = front.split(/\r?\n/)
  const at = lines.findIndex((l) => l.startsWith(`${key}:`))
  if (at < 0) return ''
  const more = lines.slice(at + 1)
  const end = more.findIndex((l) => /^\S/.test(l))
  const first = lines[at].slice(key.length + 1).trim()
  const value = oneLine([/^[|>][-+\d]*$/.test(first) ? '' : first, ...(end < 0 ? more : more.slice(0, end))].join(' '))
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replace(/''/g, "'")
  if (!/^".*"$/.test(value)) return value
  try {
    return oneLine(JSON.parse(value))
  } catch {
    return value.slice(1, -1)
  }
}

/** Who it is kept for, by the record's own rule. The open shape has its place for this under `metadata`. */
function tellingIn(front: string): string | null {
  const flat = front.replace(/^[ \t]+/gm, '')
  const said = [...flat.matchAll(/^telling:[ \t]*(.*?)[ \t]*\r?$/gm)].map((m) => m[1].replace(/["']/g, ''))
  // Two that differ name no room there is, so it is nobody's.
  return keptForInFrontMatter(`---\n${flat}\n---\n`) ?? ([...new Set(said)].join(' and ') || null)
}

export function loadSkill(dir: string, name = path.basename(dir)): Skill {
  const skill: Skill = { name, dir, description: '', own: false, telling: null, text: '', problem: null }
  const not = (problem: string): Skill => ({ ...skill, problem })
  try {
    if (!fs.readdirSync(dir, { withFileTypes: true }).some((e) => e.name === 'SKILL.md' && e.isFile())) return not('It has no file called SKILL.md.')
    const text = readText(path.join(dir, 'SKILL.md'))
    if (text === null) return not('Its SKILL.md is not a text, or is too large.')
    const parts = splitFront(text)
    if (!parts) return not('Its SKILL.md does not begin with a block between two lines of ---.')
    Object.assign(skill, { text: parts.body, own: OWN_MARK.test(parts.front), telling: tellingIn(parts.front), description: frontField(parts.front, 'description') })
    if (!skill.description) return not('Its SKILL.md has no description, so the agent could not know when to use it.')
    if (!isSkillName(name)) return not('Its name may hold only lower-case letters, digits and single hyphens, 64 at most.')
    return skill
  } catch {
    return not('It could not be read.')
  }
}

/** Every folder in `skills/`, whoever it is for and whether or not it can be used. */
export function allSkills(recordDir: string): Skill[] {
  const root = path.join(recordDir, SKILLS_DIR)
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return []
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => loadSkill(path.join(root, e.name)))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
}

export const mayUse = (skill: Skill, scope: ScopeToken): boolean =>
  !skill.problem && scope.visibility === 'private' && (skill.telling === null || scope.allowedTellings.includes(skill.telling))

const line = (s: Skill): string => `- ${s.name}${s.own ? ' (yours)' : ''}: ${atMost(s.description, LISTED_CHARS, '... (cut)')}`

/** What a private room's prompt says of its skills, or nothing when it has none. */
export function skillsBlock(recordDir: string, scope: ScopeToken): string {
  const skills = allSkills(recordDir).filter((s) => mayUse(s, scope))
  if (skills.length === 0) return ''
  const rest = skills.length - LISTED
  return [
    '## SKILLS',
    'Ways of doing something, written down for you by your owner, or by you where it says "yours". When one fits what you are about to do, read it whole with read_skill first, and follow it. A skill gives you no new tools.',
    ...skills.slice(0, LISTED).map(line),
    ...(rest > 0 ? [`There are ${rest} more: read_skill without a name lists them all.`] : []),
  ].join('\n')
}

/** `read_skill`: the list, a skill whole, or one text beside it. */
export function readSkill(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const skills = allSkills(ctx.recordDir).filter((s) => mayUse(s, ctx.scope))
  const name = String(input.name ?? '').trim()
  if (!name) return { ok: true, summary: `This room has ${skills.length} skills.`, data: { skills: atMost(skills.map(line).join('\n'), READ_CHARS, '\n(cut)') } }
  const skill = skills.find((s) => s.name === name)
  if (!skill) return { ok: false, summary: `This room has no skill called "${name}".` }
  const cut = `\n(Cut here: only the first ${READ_CHARS} characters are given.)`
  const beside = filesIn(skill.dir).files.filter((f) => f !== 'SKILL.md' && isSkillFile(f))
  const file = String(input.file ?? '').trim().replace(/^\.\//, '')
  if (file && file !== 'SKILL.md') {
    // Only a name from the list is opened, so no path leads out of the skill.
    const text = beside.includes(file) ? readText(path.join(skill.dir, file)) : undefined
    if (text === undefined) return { ok: false, summary: `The skill "${name}" has no file called "${file}".` }
    if (text === null) return { ok: false, summary: `"${file}" is not a text, so you cannot read it.` }
    return { ok: true, summary: `${file}, from the skill "${name}".`, data: { text: atMost(text, READ_CHARS, cut) } }
  }
  const scripts = beside.some((f) => f.startsWith('scripts/')) ? ' Nothing in its scripts folder can be run here: do that part with the tools you have, or say that you cannot.' : ''
  return {
    ok: true,
    summary: `The skill "${name}", ${skill.own ? 'which you wrote' : 'from your owner'}.${scripts}`,
    data: { text: atMost(skill.text, READ_CHARS, cut), ...(beside.length > 0 ? { files: beside.slice(0, 100), ...(beside.length > 100 ? { more_files: beside.length - 100 } : {}) } : {}) },
  }
}

/** `write_skill`: a new one, or the whole of one it wrote before. Kept for the room it is written in. */
export function writeSkill(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const [name, description, given] = ['name', 'description', 'text'].map((k) => String(input[k] ?? '').trim())
  const text = splitFront(given)?.body ?? given
  const no = (why: string): ToolOutcome => ({ ok: false, summary: `Nothing was written: ${why}` })
  if (!isSkillName(name)) return no('a skill needs a name of lower-case letters, digits and single hyphens, 64 at most.')
  if (!description || description.length > 1024) return no('a skill needs a description of 1 to 1024 characters: what it does, and when to use it.')
  if (!text || text.length > WRITE_CHARS) return no(`a skill needs a text of 1 to ${WRITE_CHARS} characters.`)
  const telling = ctx.scope.defaultWriteTelling
  const dir = path.join(ctx.recordDir, SKILLS_DIR, name)
  const [root, there] = [path.dirname(dir), dir].map((d) => fs.lstatSync(d, { throwIfNoEntry: false }))
  if (root && !root.isDirectory()) return no(`"${SKILLS_DIR}" in the record is not a folder. Your owner has to look at it.`)
  if (there) {
    const old = there.isDirectory() ? loadSkill(dir) : null
    if (!old || !mayUse(old, ctx.scope)) return no(`the name "${name}" is taken. Choose another.`)
    if (!old.own) return no(`"${name}" is your owner's, and only your owner changes it. Write your own under another name.`)
  }
  if (ctx.trial) return { ok: true, summary: '[trial] write_skill dry-run accepted', data: { trial: true, name, telling } }
  const file = path.join(dir, 'SKILL.md')
  const front = [`name: ${name}`, `description: ${JSON.stringify(description)}`, 'metadata:', '  written_by: self', `  telling: ${telling}`]
  noteRoomWrite(ctx.recordDir, ctx.room, file)
  fs.mkdirSync(dir, { recursive: true })
  writeFileAtomic(file, `---\n${front.join('\n')}\n---\n\n${text}\n`, 0o644)
  appendReceipt(ctx.recordDir, { tool: 'write_skill', room: ctx.room, skill: name, telling }, ctx.room)
  return { ok: true, summary: `Kept the skill "${name}" (telling: ${telling}). It is listed from your next turn.`, data: { name, telling } }
}
