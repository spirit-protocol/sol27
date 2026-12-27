/** A newborn for a test, in a home at `<parent>/<id>`, born the way `npm run birth` does it. */
import fs from 'node:fs'
import path from 'node:path'
import { birth, writeNewbornRecord } from '../../runtime/src/kernel/birth.ts'

export function born(parent, id, name, owner = 'Jordan Rivera') {
  return birth({
    id,
    name,
    practice: 'An invented practice for a test.',
    house: path.join(parent, id),
    coCreator: 'Jordan Rivera',
    consent: '2026-12-11: I consent to this test being.',
    owners: [owner].flat(),
  })
}

/** The folders of a home. */
export const homeDirs = (home) => ({
  recordDir: path.join(home, 'record'),
  sealedDir: path.join(home, 'sealed'),
  keysDir: path.join(home, 'keys'),
})

/**
 * A committed record for a museum test: a newborn's, with its public doors open, `agent` merged into
 * agent.json, and the folders a museum test writes into.
 */
export function openRecord(recordDir, id, name, agent = {}) {
  writeNewbornRecord(recordDir, {
    id, name, practice: 'An invented practice for a test.', people: [],
    consent: { date: '2026-12-11', statement: 'I consent to this test record.', by: 'Jordan Rivera' },
  })
  const file = path.join(recordDir, 'agent.json')
  const { lifecycle, ...open } = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, `${JSON.stringify({ ...open, publicDoorsEnabled: true, ...agent }, null, 2)}\n`)
  for (const dir of ['memory', 'relations', 'cas/sha256']) fs.mkdirSync(path.join(recordDir, dir), { recursive: true })
}
