#!/usr/bin/env node
/**
 * The owner's side of an agent's skills: see them, read one, add one, take one out of use (`docs/skills.md`).
 * Reads no secret and loads no add-on, so it works when they are broken.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { typedPath } from '../../record/typed-path.mjs'
import { drainGitQueues } from '../src/kernel/git-queue.ts'
import { houseDirFromArgs, readHouse, recordProblem, withoutHouseArgs } from '../src/kernel/house.ts'
import { getStudioRoomIds, loadAgentManifest, scopeForAgentRoom } from '../src/kernel/protocol.ts'
import { allSkills, filesIn, frontField, isSkillFile, isSkillName, LISTED, loadSkill, mayUse, OWN_MARK, SKILLS_DIR, type Skill } from '../src/kernel/skills.ts'
import { commitRoomMemory, noteRoomWrite } from '../src/kernel/tools.ts'

const USAGE = 'Usage: npm run skills -- [list | show <name> | add <folder> | remove <name>] --house=<home>   (or --record=<dir>)'
const [MAX_FILES, MAX_BYTES] = [200, 5_000_000]

type Out = { out: (s: string) => void; err: (s: string) => void }
const defaultIo: Out = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) }
/** Control characters are shown, not acted on: the text may be somebody else's. */
const visible = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]/gu, (c) => ('\n\t\u200d'.includes(c) ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`))

const hasScripts = (dir: string): boolean => filesIn(dir).files.some((f) => f.startsWith('scripts/'))
const NO_SCRIPTS = 'It has a scripts folder. Nothing in it is ever run here: the agent is told so, and can only read it.'

export async function runSkillsCli(argv: string[], io: Out = defaultIo): Promise<number> {
  const refuse = (why: string): number => (io.err(why), 1)
  const home = houseDirFromArgs(argv)
  const record = argv.find((a) => a.startsWith('--record='))?.slice('--record='.length)
  if (home && record) return refuse('Give either a house or a --record, not both (SOL27_HOUSE counts as a house).')
  const [cmd = 'list', what, ...more] = withoutHouseArgs(argv).filter((a) => !a.startsWith('--record='))
  if (!(home || record) || more.length > 0 || !(cmd === 'list' ? !what : ['show', 'add', 'remove'].includes(cmd) && what)) return refuse(USAGE)
  // Named, never guessed.
  const recordDir = home ? readHouse(home).paths.record : typedPath(record as string)
  const problem = recordProblem(recordDir)
  if (problem) return refuse(`Nothing was done: ${problem}.`)
  const agent = loadAgentManifest(recordDir)
  const rooms = getStudioRoomIds(agent)
  const isGit = fs.existsSync(path.join(recordDir, '.git'))

  const keptFor = (s: Skill): string => {
    const may = rooms.filter((room) => mayUse({ ...s, problem: null }, scopeForAgentRoom(room, agent)))
    return may.length === rooms.length ? 'every private room' : may.length > 0 ? `only: ${may.join(', ')}` : `no room there is (${visible(s.telling ?? '')})`
  }
  /** Commit the files under `skills/` named here, whether they were written or taken away. */
  const commit = async (label: string): Promise<number> => {
    const sha = await commitRoomMemory(recordDir, SKILLS_DIR, label)
    await drainGitQueues(recordDir)
    if (sha) io.out(`Committed to the record's history: ${sha}`)
    else if (isGit) return refuse('The files are changed, but not yet committed to the record\'s history (see the line above, if any). The next start of the brain commits them.')
    return 0
  }

  if (cmd === 'list') {
    const skills = allSkills(recordDir)
    if (skills.length === 0) io.out('It has no skills yet. Add one with: npm run skills -- add <folder> --house=<home>')
    const changed = isGit ? execFileSync('git', ['status', '--porcelain', '-uall', '-z', '--', SKILLS_DIR], { cwd: recordDir, encoding: 'utf8' }) : ''
    for (const s of skills) {
      const state = s.problem ? `not in use: ${s.problem}` : changed.includes(` ${SKILLS_DIR}/${s.name}/`) ? 'in use, with changes that are not committed' : 'in use'
      io.out(`${visible(s.name)}\n  written by:  ${s.own ? 'the agent' : 'the owner'}\n  kept for:    ${keptFor(s)}\n  state:       ${state}`)
      if (s.description) io.out(`  description: ${visible(s.description)}`)
    }
    if (skills.length > LISTED) io.out(`A room is told of its first ${LISTED} in every turn. It has to ask for the others.`)
    return 0
  }

  const dir = path.join(recordDir, SKILLS_DIR, cmd === 'add' ? '' : what)
  if (cmd !== 'add' && !allSkills(recordDir).some((s) => s.name === what)) return refuse(`There is no skill called "${visible(what)}". See them with: npm run skills -- --house=<home>`)

  if (cmd === 'show') {
    const file = path.join(dir, 'SKILL.md')
    const s = loadSkill(dir)
    io.out(`Written by ${s.own ? 'the agent' : 'the owner'}, kept for ${keptFor(s)}${s.problem ? `. Not in use: ${s.problem}` : '.'}`)
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) io.out(`\n${visible(fs.readFileSync(file, 'utf8'))}`)
    const beside = filesIn(dir).files.filter((f) => f !== 'SKILL.md')
    if (beside.length > 0) io.out(`Beside it, in ${dir}:\n${beside.map((f) => `  ${visible(f)}`).join('\n')}`)
    if (hasScripts(dir)) io.out(NO_SCRIPTS)
    return 0
  }

  if (cmd === 'remove') {
    for (const f of Object.values(filesIn(dir)).flat()) noteRoomWrite(recordDir, SKILLS_DIR, path.join(dir, f))
    fs.rmSync(dir, { recursive: true })
    io.out(`Removed "${what}". No room has it from the next turn.${isGit ? ' What was committed of it stays in the record\'s history.' : ''}`)
    return commit('one taken out of use')
  }

  const from = typedPath(what)
  if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) return refuse(`There is no folder at ${from}. A skill is a folder with a SKILL.md in it.`)
  const checked = loadSkill(from, 'checked')
  if (checked.problem) return refuse(`${checked.problem} Nothing was added.`)
  const source = fs.readFileSync(path.join(from, 'SKILL.md'), 'utf8')
  const name = [frontField(source.split(/^---/m)[1], 'name'), path.basename(from)].find(isSkillName)
  if (!name) return refuse('The name in its SKILL.md may hold only lower-case letters, digits and single hyphens, 64 at most. Nothing was added.')
  const { files, links } = filesIn(from)
  const kept = files.filter(isSkillFile)
  if (links.length > 0) return refuse(`It holds a link (${visible(links[0])}), which can lead anywhere on this machine. Put the file itself there. Nothing was added.`)
  if (kept.length > MAX_FILES || kept.reduce((sum, f) => sum + fs.statSync(path.join(from, f)).size, 0) > MAX_BYTES) return refuse(`It is too large: a skill has at most ${MAX_FILES} files and 5 MB. Nothing was added.`)
  const to = path.join(dir, name)
  if (fs.lstatSync(to, { throwIfNoEntry: false })) return refuse(`There is already a skill called "${name}". To put this one in its place, first: npm run skills -- remove ${name} --house=<home>`)

  for (const f of kept) {
    const file = path.join(to, f)
    noteRoomWrite(recordDir, SKILLS_DIR, file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // Written, not copied, so that nothing arrives executable. What you add is your word, whoever wrote it first.
    fs.writeFileSync(file, f === 'SKILL.md' && checked.own ? source.replace(OWN_MARK, '') : fs.readFileSync(path.join(from, f)))
  }
  io.out(`Added "${name}" (${kept.length} file${kept.length === 1 ? '' : 's'}), kept for ${keptFor(loadSkill(to))}. Your agent will follow what it says, from its next turn.`)
  io.out(`If you have not read it yet, do it now: npm run skills -- show ${name} --house=<home>`)
  if (hasScripts(to)) io.out(NO_SCRIPTS)
  return commit('one added by the owner')
}

if (import.meta.main) {
  Promise.resolve()
    .then(() => runSkillsCli(process.argv.slice(2)))
    .then((code) => (process.exitCode = code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exitCode = 1
    })
}
