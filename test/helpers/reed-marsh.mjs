/**
 * Reed Marsh, the invented second agent, made through the real birth and ratification code so no second record is
 * shipped as a fixture. The one place in the tests that knows how a being is born and its doors opened for World.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { birthBeing } from '../../runtime/scripts/birth-being.ts'
import { runWorkCli } from '../../runtime/scripts/work.ts'
import { drainGitQueues } from '../../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../../runtime/src/kernel/protocol.ts'
import { runTool } from '../../runtime/src/kernel/tools.ts'

const git = (dir, args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
const editJson = (file, edit) => fs.writeFileSync(file, `${JSON.stringify(edit(JSON.parse(fs.readFileSync(file, 'utf8'))), null, 2)}\n`)

/** Open or close Reed's public doors. */
export function setDoors(recordDir, open) {
  editJson(path.join(recordDir, 'agent.json'), (a) => ({
    ...a,
    publicDoorsEnabled: open,
    operatingState: open ? 'live' : 'gestating',
    lifecycle: { ...a.lifecycle, stage: open ? 'born' : 'gestation', publicDoorsEnabled: open },
  }))
}

async function makeWork(recordDir, title, text) {
  const scope = scopeForAgentRoom('studio', loadAgentManifest(recordDir))
  const made = await runTool(
    'make_work',
    { title, kind: 'writing', text, telling: 'public' },
    { room: 'studio', scope, modelId: 'stand-in', trial: false, recordDir },
  )
  if (!made.ok) throw new Error(made.summary)
  return made.data.workId
}

/**
 * Reed with open doors and one ratified text, "Low Water". `secret` is written into Reed's private places: a room's
 * notes, the private memory, a sealed file, and a second text nobody has ratified.
 */
export async function makeReed(outDir, { secret }) {
  const { conception } = birthBeing({
    agentId: 'reed-marsh',
    displayName: 'Reed Marsh',
    outDir,
    practiceSummary: 'Tide tables and short prose about estuaries.',
    coCreatorName: 'Jordan Rivera',
    coCreatorConsent: '2026-12-19: Consenting to an invented being for tests.',
  })
  const { recordDir, sealedDir } = conception
  editJson(path.join(recordDir, 'practice.json'), (p) => ({
    ...p,
    capabilities: [...p.capabilities, 'make_work'],
    roomCapabilities: { ...p.roomCapabilities, studio: [...p.roomCapabilities.studio, 'make_work'] },
  }))
  setDoors(recordDir, true)

  const lowWater = await makeWork(recordDir, 'Low Water', 'Cormorants dry their wings on the breakwater.')
  await makeWork(recordDir, 'Unread draft', `Nobody has ratified this. ${secret}`)
  const said = []
  const quiet = { out: (s) => said.push(s), err: (s) => said.push(s) }
  if (await runWorkCli(['ratify', lowWater, `--record=${recordDir}`, '--by=Jordan Rivera'], quiet)) throw new Error(said.join('\n'))

  fs.mkdirSync(path.join(recordDir, 'rooms', 'studio'), { recursive: true })
  for (const file of [path.join(recordDir, 'rooms', 'studio', 'notes.md'), path.join(recordDir, 'self', 'self-memory.md'), path.join(sealedDir, 'letter.md')]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `\n${secret}\n`)
  }
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  git(recordDir, ['add', '-A'])
  git(recordDir, ['commit', '--quiet', '--allow-empty', '-m', 'test: doors open, one text ratified'])
  return { recordDir, sealedDir }
}
