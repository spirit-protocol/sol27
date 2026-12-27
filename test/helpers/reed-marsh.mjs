/**
 * Reed Marsh, the invented second agent: born, given one ratified text and an open door by the program's own code,
 * so no second record is shipped as a fixture.
 */
import fs from 'node:fs'
import path from 'node:path'
import { runWorkCli } from '../../runtime/scripts/work.ts'
import { openDoor } from '../../runtime/src/kernel/door.ts'
import { drainGitQueues } from '../../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../../runtime/src/kernel/index.ts'
import { loadAgentManifest, scopeForAgentRoom } from '../../runtime/src/kernel/protocol.ts'
import { commitRoomMemory, noteRoomWrite, runTool } from '../../runtime/src/kernel/tools.ts'
import { born } from './being.mjs'

async function makeWork(recordDir, title, body) {
  const scope = scopeForAgentRoom('studio', loadAgentManifest(recordDir))
  const made = await runTool(
    'make_work',
    { title, kind: 'writing', body, telling: 'public' },
    { room: 'studio', scope, modelId: 'stand-in', trial: false, recordDir },
  )
  if (!made.ok) throw new Error(made.summary)
  return made.data.workId
}

/**
 * Reed with an open door and one ratified text, "Low Water". `secret` is written into Reed's private places: a room's
 * notes, the private memory, a sealed file, and a second text nobody has ratified.
 */
export async function makeReed(outDir, { secret }) {
  const { recordDir, sealedDir } = born(outDir, 'reed-marsh', 'Reed Marsh')
  const lowWater = await makeWork(recordDir, 'Low Water', 'Cormorants dry their wings on the breakwater.')
  await makeWork(recordDir, 'Unread draft', `Nobody has ratified this. ${secret}`)
  const said = []
  const quiet = { out: (s) => said.push(s), err: (s) => said.push(s) }
  if (await runWorkCli(['ratify', lowWater, `--record=${recordDir}`, '--by=Jordan Rivera'], quiet)) throw new Error(said.join('\n'))

  for (const file of ['rooms/studio/notes.md', 'self/self-memory.md'].map((f) => path.join(recordDir, f))) {
    noteRoomWrite(recordDir, 'studio', file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `\n${secret}\n`)
  }
  await commitRoomMemory(recordDir, 'studio')
  await openDoor({ recordDir, by: 'Jordan Rivera', why: 'It is ready to meet people.' })
  fs.mkdirSync(sealedDir, { recursive: true })
  fs.writeFileSync(path.join(sealedDir, 'letter.md'), `${secret}\n`)
  await drainGitQueues(recordDir)
  closeSharedDb(recordDir)
  return { recordDir, sealedDir }
}
