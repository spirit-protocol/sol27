// Validator & integrity checker for sol27 Plain-Git Agent Records & Compiled Scenes.
// Zero external dependencies.
//
// Usage:
//   node record/validate.mjs                           # validates ./example-record by default
//   node record/validate.mjs <agent-record-dir>        # checks agent.json, JSONLs, SHA-256 CAS digests, and compiled scene
//   node record/validate.mjs <compiled-scene.json>     # validates a compiled solworld.record/v1 JSON file
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadGitAgentRecord } from '../tools/record/universal-compiler.mjs'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const STATUSES = new Set(['checked', 'stated', 'unverified'])
const EPISTEMIC = new Set(['photographed', 'plan', 'rendering', 'inferred'])
const CURRENCY_RE = /(?:[$€£]\s?\d|\b(?:USD|EUR|GBP)\s?\d)/i

export function validateRecord(rec, label = 'record') {
  const errors = []
  const req = (cond, msg) => { if (!cond) errors.push(`${label}: ${msg}`) }
  const checkClaim = (c, path) => {
    req(c && typeof c === 'object', `${path}: claim must be an object`)
    if (!c || typeof c !== 'object') return
    req('value' in c, `${path}: missing value`)
    req(c.source && typeof c.source.label === 'string' && c.source.label.length > 0, `${path}: missing source.label`)
    req(ISO_DATE.test(c.date ?? ''), `${path}: invalid date '${c.date}'`)
    req(STATUSES.has(c.status), `${path}: invalid status '${c.status}'`)
    if (c.status === 'stated') req(Boolean(c.statedBy), `${path}: status 'stated' requires statedBy`)
  }

  req(rec.schemaVersion === 'solworld.record/v1', `schemaVersion must be 'solworld.record/v1'`)
  req(rec.agent?.id && rec.agent?.name && rec.agent?.tagline, 'agent requires id, name, tagline')
  req(rec.skin?.id && rec.skin?.room?.wall && rec.skin?.room?.inferred, 'skin requires id and room palette')
  req(Array.isArray(rec.timeline) && rec.timeline.length >= 1, 'timeline must be non-empty')

  const ids = {
    body: new Set(), work: new Set(), exhibition: new Set(), text: new Set(),
    person: new Set(), event: new Set(), ruling: new Set(), correction: new Set(), place: new Set(),
  }
  const collect = (arr, kind) => {
    req(Array.isArray(arr), `${kind} list must be an array`)
    for (const x of arr ?? []) {
      req(x?.id && typeof x.id === 'string', `${kind} missing id`)
      req(!ids[kind].has(x.id), `duplicate ${kind} id '${x.id}'`)
      ids[kind].add(x.id)
    }
  }

  collect(rec.bodies, 'body')
  collect(rec.works, 'work')
  collect(rec.exhibitions, 'exhibition')
  collect(rec.texts, 'text')
  collect(rec.people, 'person')
  collect(rec.events, 'event')
  collect(rec.rulings, 'ruling')
  collect(rec.corrections, 'correction')
  collect(rec.places, 'place')

  // Check bodies
  for (const b of rec.bodies ?? []) {
    checkClaim(b.line, `body.${b.id}.line`)
    checkClaim(b.dates, `body.${b.id}.dates`)
    checkClaim(b.venue, `body.${b.id}.venue`)
    if (b.inventory === 'partial') checkClaim(b.inventoryNote, `body.${b.id}.inventoryNote`)
  }

  // Check works (including no-price rule for catalogue integrity)
  for (const w of rec.works ?? []) {
    req(ids.body.has(w.bodyId), `work.${w.id}: unknown bodyId '${w.bodyId}'`)
    checkClaim(w.medium, `work.${w.id}.medium`)
    if (w.dimensions) checkClaim(w.dimensions, `work.${w.id}.dimensions`)
    if (w.created) checkClaim(w.created, `work.${w.id}.created`)
    if (w.note) checkClaim(w.note, `work.${w.id}.note`)
    for (const cl of w.claims ?? []) checkClaim(cl, `work.${w.id}.claims.${cl.field}`)
    for (const c of w.provenance?.contributors ?? []) {
      req(ids.person.has(c.personId), `work.${w.id}: unknown contributor personId '${c.personId}'`)
      req(STATUSES.has(c.status), `work.${w.id}.contributor.${c.personId}: invalid status`)
      req(ISO_DATE.test(c.date ?? ''), `work.${w.id}.contributor.${c.personId}: invalid date`)
    }
    for (const s of w.showings ?? []) {
      req(ids.exhibition.has(s.exhibitionId), `work.${w.id}: unknown exhibitionId '${s.exhibitionId}'`)
      req(STATUSES.has(s.status), `work.${w.id}.showing.${s.exhibitionId}: invalid status`)
    }
    // Catalogue discipline: no retail prices inside work records
    const workText = JSON.stringify({ title: w.title, subtitle: w.subtitle, medium: w.medium?.value, edition: w.provenance?.edition?.value })
    req(!CURRENCY_RE.test(workText), `work.${w.id}: catalogue work must not carry retail price`)
  }

  // Check texts
  for (const t of rec.texts ?? []) {
    req(ids.person.has(t.authorPersonId), `text.${t.id}: unknown authorPersonId '${t.authorPersonId}'`)
    req(ISO_DATE.test(t.publishedDate ?? ''), `text.${t.id}: invalid publishedDate`)
    req(STATUSES.has(t.status), `text.${t.id}: invalid status`)
  }

  // Check rulings
  for (const r of rec.rulings ?? []) {
    req(ids.person.has(r.byPersonId), `ruling.${r.id}: unknown byPersonId '${r.byPersonId}'`)
    req(ISO_DATE.test(r.date ?? ''), `ruling.${r.id}: invalid date`)
    req(STATUSES.has(r.status), `ruling.${r.id}: invalid status`)
  }

  // Check corrections: append-only (before + after both preserved, target exists)
  for (const c of rec.corrections ?? []) {
    req(ids[c.targetKind]?.has(c.targetId), `correction.${c.id}: unknown ${c.targetKind} targetId '${c.targetId}'`)
    req(ids.person.has(c.byPersonId), `correction.${c.id}: unknown byPersonId '${c.byPersonId}'`)
    req(ISO_DATE.test(c.date ?? ''), `correction.${c.id}: invalid date`)
    req(c.status === 'corrected' || c.status === 'open', `correction.${c.id}: invalid status`)
    req(typeof c.before?.text === 'string' && c.before.text.length > 0, `correction.${c.id}: must preserve before.text (never overwrite)`)
    req(typeof c.after?.text === 'string' && c.after.text.length > 0, `correction.${c.id}: must carry after.text`)
    req(ISO_DATE.test(c.before?.date ?? ''), `correction.${c.id}: invalid before.date`)
    req(ISO_DATE.test(c.after?.date ?? ''), `correction.${c.id}: invalid after.date`)
  }

  // Check places & spatial provenance
  for (const p of rec.places ?? []) {
    for (const it of p.items ?? []) {
      req(EPISTEMIC.has(it.epistemicSource), `place.${p.id}.item.${it.id}: invalid epistemicSource '${it.epistemicSource}'`)
      if (it.entityKind !== 'evidence-photo') {
        req(ids[it.entityKind]?.has(it.entityId), `place.${p.id}.item.${it.id}: unknown ${it.entityKind} '${it.entityId}'`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    counts: Object.fromEntries(Object.entries(ids).map(([k, s]) => [k, s.size])),
  }
}

function indexLocalCasFiles(absDir) {
  const byHash = new Map()
  const casRoots = [
    join(absDir, 'cas', 'sha256'),
    join(absDir, 'cas'),
    join(absDir, '.cache', 'media', 'sha256'),
  ]
  const scan = (dir, depth = 0) => {
    if (depth > 3 || !existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) {
        scan(full, depth + 1)
      } else if (st.isFile()) {
        const stem = name.replace(/\.[a-z0-9]+$/i, '').toLowerCase()
        if (SHA256_RE.test(stem) && !byHash.has(stem)) {
          byHash.set(stem, full)
        }
      }
    }
  }
  for (const root of casRoots) scan(root)

  // Also index any media files directly under <recordDir>/works/** by actual SHA-256
  const worksDir = join(absDir, 'works')
  const scanWorks = (dir, depth = 0) => {
    if (depth > 3 || !existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || name.endsWith('.jsonl') || name.endsWith('.json')) continue
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) {
        scanWorks(full, depth + 1)
      } else if (st.isFile()) {
        const h = createHash('sha256').update(readFileSync(full)).digest('hex')
        if (!byHash.has(h)) byHash.set(h, full)
      }
    }
  }
  scanWorks(worksDir)
  return byHash
}

/**
 * Validate a plain-Git `<slug>-record/` directory end-to-end:
 *   1. `agent.json` existence & required identity fields
 *   2. Strict line-by-line JSONL parseability across works, relations, rulings, claims, witness
 *   3. SHA-256 CAS file existence & cryptographic digest match for every `assets[].sha256`
 *   4. Full compilation via `loadGitAgentRecord` + `validateRecord` on the compiled spatial scene
 */
export function validateRecordDir(dirPath, label = dirPath) {
  const absDir = resolve(dirPath)
  const errors = []

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return { ok: false, errors: [`${label}: directory not found`], counts: {}, casVerified: 0 }
  }

  // 1. Validate agent.json
  const agentJsonPath = join(absDir, 'agent.json')
  if (!existsSync(agentJsonPath)) {
    errors.push(`${label}: missing required agent.json`)
  } else {
    try {
      const parsed = JSON.parse(readFileSync(agentJsonPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push(`${label}/agent.json: must be a JSON object`)
      } else {
        const id = parsed.agentId ?? parsed.id
        const name = parsed.displayName ?? parsed.name
        if (!id || typeof id !== 'string' || !id.trim()) {
          errors.push(`${label}/agent.json: missing agentId (or id)`)
        }
        if (!name || typeof name !== 'string' || !name.trim()) {
          errors.push(`${label}/agent.json: missing displayName (or name)`)
        }
      }
    } catch (err) {
      errors.push(`${label}/agent.json: invalid JSON (${err.message})`)
    }
  }

  // Validate optional JSON config files if present
  for (const relJson of ['practice.json', 'CROSSING-MANIFEST.json', 'memory/exhibitions.json', 'spatial/layout.json']) {
    const p = join(absDir, relJson)
    if (!existsSync(p)) continue
    try {
      JSON.parse(readFileSync(p, 'utf8'))
    } catch (err) {
      errors.push(`${label}/${relJson}: invalid JSON (${err.message})`)
    }
  }

  // 2. Validate strict JSONL parseability
  const jsonlFiles = [
    'works/works.jsonl',
    'relations/relations.jsonl',
    'rulings/register.jsonl',
    'claims/claims.jsonl',
    'witness/witness.jsonl',
  ]
  const parsedWorksRows = []
  for (const relJsonl of jsonlFiles) {
    const p = join(absDir, relJsonl)
    if (!existsSync(p)) continue
    const lines = readFileSync(p, 'utf8').split('\n')
    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx].trim()
      if (!raw) continue
      try {
        const row = JSON.parse(raw)
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          errors.push(`${label}/${relJsonl}:${idx + 1}: line must be a JSON object`)
        } else if (relJsonl === 'works/works.jsonl') {
          parsedWorksRows.push({ line: idx + 1, row })
        }
      } catch (err) {
        errors.push(`${label}/${relJsonl}:${idx + 1}: invalid JSON (${err.message})`)
      }
    }
  }

  // 3. Verify SHA-256 CAS file existence & digest match for every assets[].sha256
  const casFilesByHash = indexLocalCasFiles(absDir)
  const verifiedDigests = new Set()
  for (const { line, row } of parsedWorksRows) {
    const workLabel = `${label}/works/works.jsonl:${line} (${row.id ?? row.title ?? 'work'})`
    const assets = Array.isArray(row.assets) ? row.assets : []
    for (let i = 0; i < assets.length; i++) {
      const a = assets[i]
      if (!a || typeof a !== 'object') {
        errors.push(`${workLabel}: assets[${i}] must be an object`)
        continue
      }
      if (a.sha256 === undefined || a.sha256 === null) continue
      const cleanHash = String(a.sha256).trim().replace(/^sha256:/i, '').toLowerCase()
      if (!SHA256_RE.test(cleanHash)) {
        errors.push(`${workLabel}: assets[${i}].sha256 '${a.sha256}' is not a valid 64-char hex SHA-256`)
        continue
      }
      const hasRemoteUrl = typeof (a.remoteUrl ?? a.url) === 'string' && /^https:\/\//i.test(a.remoteUrl ?? a.url)
      const backingPath = casFilesByHash.get(cleanHash)
      if (!backingPath) {
        if (!hasRemoteUrl) {
          errors.push(`${workLabel}: CAS file missing for sha256:${cleanHash} (expected under cas/sha256/${cleanHash.slice(0, 2)}/${cleanHash}.<ext>)`)
        }
        continue
      }
      if (!verifiedDigests.has(cleanHash)) {
        const buf = readFileSync(backingPath)
        const actual = createHash('sha256').update(buf).digest('hex')
        if (actual !== cleanHash) {
          errors.push(`${workLabel}: SHA-256 digest mismatch for ${backingPath} (expected ${cleanHash}, got ${actual})`)
        } else {
          verifiedDigests.add(cleanHash)
        }
      }
    }
  }

  // 4. Compile via loadGitAgentRecord & run validateRecord on compiled spatial scene
  let counts = {}
  if (errors.length === 0) {
    try {
      const built = loadGitAgentRecord({ recordDir: absDir })
      const sceneValidation = validateRecord(built.rec, label)
      counts = sceneValidation.counts
      for (const e of sceneValidation.errors) errors.push(e)
    } catch (err) {
      errors.push(`${label}: compilation failed (${err?.message ?? err})`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    counts,
    casVerified: verifiedDigests.size,
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  const rawArgs = process.argv.slice(2).filter((a) => a !== '--')
  let targets = []
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if ((a === '--record-dir' || a === '--record') && rawArgs[i + 1]) {
      targets.push(rawArgs[++i])
    } else if (a.startsWith('--record-dir=')) {
      targets.push(a.slice(13))
    } else if (a.startsWith('--record=')) {
      targets.push(a.slice(9))
    } else if (!a.startsWith('-')) {
      targets.push(a)
    }
  }
  if (!targets.length) {
    const defaultExample = resolve(import.meta.dirname, '../example-record')
    if (existsSync(defaultExample)) {
      targets = [defaultExample]
    } else {
      console.error('Usage: node record/validate.mjs [<record-dir-or-file.json> ...]')
      process.exit(2)
    }
  }

  let failed = false
  for (const target of targets) {
    const abs = resolve(target)
    if (!existsSync(abs)) {
      console.error(`FAIL ${target}: path does not exist`)
      failed = true
      continue
    }
    const st = statSync(abs)
    const res = st.isDirectory()
      ? validateRecordDir(abs, target)
      : validateRecord(JSON.parse(readFileSync(abs, 'utf8')), target)

    const casSuffix = typeof res.casVerified === 'number' ? ` casVerified=${res.casVerified}` : ''
    console.log(`${res.ok ? 'PASS' : 'FAIL'} ${target}`, JSON.stringify(res.counts) + casSuffix)
    if (!res.ok) {
      failed = true
      for (const e of res.errors) console.error('  -', e)
    }
  }
  process.exit(failed ? 1 : 0)
}
