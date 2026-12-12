// Sheltered gestation: a newly conceived being whose public doors are closed must not be published or served
// to anyone but its stewards. One predicate, shared by every exporter and server, so they cannot disagree.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const GESTATION_PREVIEW_FLAG = '--allow-gestation-preview'
export const GESTATION_PREVIEW_ENV = 'SOL27_ALLOW_GESTATION_PREVIEW'
export const GESTATION_PREVIEW_ROBOTS = 'noindex, nofollow'

/**
 * True when ANY signal says the being is sheltered. Signals that disagree fail closed (sheltered).
 * A record carrying none of these keys is not sheltered, so existing records are unaffected.
 */
export function isShelteredGestation(agent) {
  if (!agent || typeof agent !== 'object') return false
  return (
    agent.publicDoorsEnabled === false ||
    agent.lifecycle?.publicDoorsEnabled === false ||
    agent.lifecycle?.stage === 'gestation' ||
    agent.operatingState === 'gestating'
  )
}

/**
 * Read <recordDir>/agent.json and apply the predicate. No agent.json = not sheltered (nothing declares it).
 * An agent.json that exists but cannot be parsed fails closed: we cannot tell, so we do not publish.
 */
export function readShelteredGestation(recordDir) {
  if (!recordDir) return false
  const file = join(recordDir, 'agent.json')
  if (!existsSync(file)) return false
  try {
    return isShelteredGestation(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return true
  }
}

/** Per-request probe for servers: re-reads agent.json only when it changes, so a record that returns to
 *  gestation closes without a restart. */
export function createShelterProbe(recordDir) {
  let lastKey = null
  let lastValue = false
  return () => {
    if (!recordDir) return false
    const file = join(recordDir, 'agent.json')
    let key = 'absent'
    try {
      const st = statSync(file)
      key = `${st.mtimeMs}:${st.size}`
    } catch { /* absent */ }
    if (key !== lastKey) {
      lastValue = readShelteredGestation(recordDir)
      lastKey = key
    }
    return lastValue
  }
}

export function envAllowsGestationPreview(env = process.env) {
  return env[GESTATION_PREVIEW_ENV] === '1'
}

export function gestationRefusalMessage(what = 'This record') {
  return `${what} is in sheltered gestation (its public doors are closed), so it is not published or served publicly. ` +
    `Stewards can preview it with ${GESTATION_PREVIEW_FLAG} (servers also accept ${GESTATION_PREVIEW_ENV}=1).`
}
