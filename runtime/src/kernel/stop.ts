/**
 * The stop that survives (`runtime/src/kernel/stop.ts`).
 *
 * `npm run stop` writes `stop.json` into the record. It is a file there, not a setting of a process,
 * so it holds after a restart, in a copy of the folder and after a restore. While it stands no model
 * is called, no tool acts and nothing is sent. It is read fresh at every one of those points: before
 * each model call, before a tool acts, and before a reply is handed out.
 */
import fs from 'node:fs'
import path from 'node:path'

export const STOP_FILE = 'stop.json'

export interface StopFile {
  stopped: boolean
  at: string
  /** Null when the name could not be kept in the record (see `scripts/stop.ts`). */
  by: string | null
  why?: string
}

/** The stop file, or null when there is none. Throws when it is there and cannot be read as one. */
export function readStop(recordDir: string): StopFile | null {
  const file = path.join(recordDir, STOP_FILE)
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null
  const v = JSON.parse(fs.readFileSync(file, 'utf8')) as StopFile
  if (typeof v?.stopped !== 'boolean') throw new Error(`${STOP_FILE} does not say whether the house is stopped`)
  return v
}

/** Whether the house is stopped. A stop file that cannot be read means stopped. */
export function isStopped(recordDir: string): boolean {
  try {
    return readStop(recordDir)?.stopped ?? false
  } catch {
    return true
  }
}

const STOPPED = { why: 'This house is stopped, so nobody answered.', until: 'Its keeper can start it again with npm run resume.' }

/** The house is stopped, so the turn ended without an answer. The message is meant for the person. */
export class HouseStopped extends Error {
  readonly turnId: string | null
  /** The person's words are in the record. */
  readonly saved: boolean
  readonly said: { why: string; until: string }
  constructor(turnId: string | null = null, saved = false, said = STOPPED) {
    super(`${said.why} ${saved ? 'Your message is saved. ' : ''}${said.until}`)
    this.said = said
    // Treated like any other turn cut short: no fallback model is tried, and no provider is blamed.
    this.name = 'AbortError'
    this.turnId = turnId
    this.saved = saved
  }
}

export function refuseIfStopped(recordDir: string): void {
  if (isStopped(recordDir)) throw new HouseStopped()
}
