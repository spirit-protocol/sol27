/**
 * The public door (`npm run door`): whether strangers may talk to this agent and see it.
 *
 * Opening is a decision of its own. It writes a ruling saying who opened the door and why, turns the
 * doors on in agent.json, and puts both in one sealed commit; if that commit does not land, the door
 * is shut again. Closing never waits for anything: agent.json changes first, and the brain reads it
 * for every request (`gestation.ts`), so the next stranger finds the door closed even when the ruling
 * cannot be written. One ruling about the door stands at a time; each replaces the one before it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DOOR_RULING_SCOPE } from './birth.ts'
import { ORIGIN_LETTER, waitsForItsWriters } from './protocol.ts'
import { isShelteredGestation, type GestationSignals } from './gestation.ts'
import { writeFileAtomic } from './house.ts'
import { buildRecordManifest, readJsonlStrict, tripsParaphraseCheck, verifySpiritRecord } from './spirit-record.ts'
import { commitRoomMemory, noteRoomWrite } from './tools.ts'

type Row = Record<string, unknown>
type Agent = GestationSignals & Record<string, unknown>

const REGISTER = 'rulings/register.jsonl'
const agentFile = (recordDir: string) => path.join(recordDir, 'agent.json')
const readAgent = (recordDir: string) => JSON.parse(fs.readFileSync(agentFile(recordDir), 'utf8')) as Agent
const writeRecordFile = (recordDir: string, rel: string, text: string) => {
  noteRoomWrite(recordDir, 'door', path.join(recordDir, rel))
  writeFileAtomic(path.join(recordDir, rel), text, 0o644)
}

const isStandingDoorRuling = (r: Row) =>
  (r.scope === DOOR_RULING_SCOPE || r.id === 'ruling-0002-sheltered-gestation') && r.standing !== false && r.status !== 'superseded'

export interface DoorStatus {
  open: boolean
  retired: boolean
  /** The ruling about the door that stands now, in its own words. */
  ruling: string | null
  /** False while the origin letter still waits for its writers. */
  letterWritten: boolean
}

export function doorStatus(recordDir: string): DoorStatus {
  const agent = readAgent(recordDir)
  const ruling = readJsonlStrict<Row>(path.join(recordDir, REGISTER)).findLast(isStandingDoorRuling)
  const letter = path.join(recordDir, ORIGIN_LETTER)
  return {
    open: !isShelteredGestation(agent),
    retired: agent.operatingState === 'archived' || agent.lifecycle?.stage === 'retired',
    ruling: ruling ? String(ruling.fact ?? ruling.text ?? '') : null,
    letterWritten: !fs.existsSync(letter) || !waitsForItsWriters(fs.readFileSync(letter, 'utf8')),
  }
}

/** Write the ruling and mark the one it replaces. Returns the register as it was. */
function writeDoorRuling(recordDir: string, what: 'opened' | 'closed', by: string, why: string): string {
  const file = path.join(recordDir, REGISTER)
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const rows = readJsonlStrict<Row>(file)
  const date = new Date().toISOString().slice(0, 10)
  const nth = rows.filter((r) => String(r.id).startsWith(`ruling-door-${what}-${date}`)).length + 1
  const id = `ruling-door-${what}-${date}${nth > 1 ? `-${nth}` : ''}`
  const replaced = rows.filter(isStandingDoorRuling)
  for (const r of replaced) Object.assign(r, { status: 'superseded', standing: false, superseded_by: id })
  rows.push({
    id, ref: id, date, status: 'active', standing: true, public: false, telling: 'stewards', written_by: 'steward', ratified: true,
    scope: DOOR_RULING_SCOPE,
    ...(replaced.length ? { supersedes: replaced.at(-1)?.id } : {}),
    fact: `Public doors ${what} by ${by}.${why ? ` Why: ${why}` : ''}`,
  })
  writeRecordFile(recordDir, REGISTER, rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  return before
}

/** One commit holding the ruling and the switch, with its seal. A record that is not in git is sealed in place. */
async function commitDoor(recordDir: string, sealedDir: string | undefined, what: string): Promise<boolean> {
  if (fs.existsSync(path.join(recordDir, '.git'))) return (await commitRoomMemory(recordDir, 'door', what)) !== null
  buildRecordManifest({ recordDir, sealedDir })
  return true
}

export async function openDoor(opts: { recordDir: string; sealedDir?: string; by: string; why: string }): Promise<void> {
  const { recordDir, sealedDir } = opts
  const [by, why] = [opts.by.trim(), opts.why.trim()]
  if (!by || !why || /[\u0000-\u001f\u007f]/.test(by + why)) {
    throw new Error('Opening the door is a decision: say who makes it and why, each on one line (--by="..." --why="..."). The door stays closed.')
  }
  if (tripsParaphraseCheck(`${by}. ${why}`)) {
    throw new Error('The record keeps no words that speak about an author from outside, such as "the author". Say why in other words. The door stays closed.')
  }
  const status = doorStatus(recordDir)
  if (status.retired) throw new Error('This agent has retired. Its door stays closed.')
  if (status.open) throw new Error('The door is already open.')
  const failed = verifySpiritRecord({ recordDir, sealedDir, allowPublicKeyless: true }).checks.filter((c) => !c.ok)
  if (failed.length > 0) {
    throw new Error(
      `The door stays closed: the record does not verify (${failed.map((c) => `${c.name}: ${c.detail}`).join('; ')}). ` +
        'Commit and seal what was changed by hand, then open again.'
    )
  }

  const agentBefore = fs.readFileSync(agentFile(recordDir), 'utf8')
  const agent = readAgent(recordDir)
  const registerBefore = writeDoorRuling(recordDir, 'opened', by, why)
  agent.publicDoorsEnabled = true
  if (agent.operatingState === 'gestating' || agent.operatingState === 'resting') agent.operatingState = 'live'
  agent.lifecycle = { openedAt: new Date().toISOString(), ...agent.lifecycle, stage: 'born', publicDoorsEnabled: true }
  writeRecordFile(recordDir, 'agent.json', `${JSON.stringify(agent, null, 2)}\n`)
  if (!(await commitDoor(recordDir, sealedDir, 'the public door is open'))) {
    writeRecordFile(recordDir, 'agent.json', agentBefore)
    writeRecordFile(recordDir, REGISTER, registerBefore)
    throw new Error('The door stays closed: the ruling could not be committed to the record. Nothing was changed; try again.')
  }
}

/** Close the door. Returns null when all of it is done, or what is still missing from the record. */
export async function closeDoor(opts: { recordDir: string; sealedDir?: string; by?: string; why?: string }): Promise<string | null> {
  const { recordDir, sealedDir } = opts
  const clean = (s?: string) => (s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  const agent = readAgent(recordDir)
  agent.publicDoorsEnabled = false
  if (agent.lifecycle) agent.lifecycle.publicDoorsEnabled = false
  writeRecordFile(recordDir, 'agent.json', `${JSON.stringify(agent, null, 2)}\n`)
  try {
    const [by, why] = [clean(opts.by) || 'someone who gave no name', clean(opts.why)]
    writeDoorRuling(recordDir, 'closed', by, tripsParaphraseCheck(`${by}. ${why}`) ? '' : why)
  } catch {
    return 'the ruling could not be written: rulings/register.jsonl cannot be read'
  }
  return (await commitDoor(recordDir, sealedDir, 'the public door is closed')) ? null : 'the change is not committed yet; the next commit of the record carries it'
}
