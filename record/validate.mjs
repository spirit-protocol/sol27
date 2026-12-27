// Validator & integrity checker for sol27 Plain-Git Agent Records & Compiled Scenes.
// Zero external dependencies.
//
// Usage:
//   node record/validate.mjs                           # validates ./example-record by default
//   node record/validate.mjs [--strict] <record-dir>   # checks schemas, JSONLs, SHA-256 CAS digests, warnings, and compiled scene
//   node record/validate.mjs <compiled-scene.json>     # validates a compiled solworld.record/v1 JSON file
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadGitAgentRecord } from '../tools/record/universal-compiler.mjs'
import {
  buildEmbargoedVenuePatterns,
  isEmbargoedExhibition,
  PRIVATE_SCOPE_RE,
} from '../tools/record/privacy-fence.mjs'
import { slugify } from '../tools/record/normalizers.mjs'
import { typedPath } from './typed-path.mjs'
import { keptFor } from './telling.mjs'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const GIT_SHA_RE = /^[a-f0-9]{40}$/i
const STATUSES = new Set(['checked', 'stated', 'unverified'])
const EPISTEMIC = new Set(['photographed', 'born-digital', 'plan', 'rendering', 'inferred'])
const CURRENCY_RE = /(?:[$€£]\s?\d|\b(?:USD|EUR|GBP)\s?\d)/i
const SCHEMAS_DIR = resolve(import.meta.dirname, '../schemas')

const schemaCache = new Map()

function loadSchema(fileName) {
  if (schemaCache.has(fileName)) return schemaCache.get(fileName)
  const full = join(SCHEMAS_DIR, fileName)
  if (!existsSync(full)) return null
  const parsed = JSON.parse(readFileSync(full, 'utf8'))
  schemaCache.set(fileName, parsed)
  return parsed
}

function resolveRef(rootSchema, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null
  const parts = ref.slice(2).split('/')
  let cur = rootSchema
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !(part in cur)) return null
    cur = cur[part]
  }
  return cur
}

function matchesJsonType(val, expected) {
  if (expected === 'null') return val === null
  if (expected === 'array') return Array.isArray(val)
  if (expected === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val)
  if (expected === 'integer') return typeof val === 'number' && Number.isInteger(val)
  if (expected === 'number') return typeof val === 'number' && Number.isFinite(val)
  return typeof val === expected
}

/**
 * Zero-dependency JSON Schema Draft 2020-12 subset validator covering all keywords
 * used across `schemas/*.schema.json`.
 */
export function validateAgainstSchema(value, schema, { rootSchema = schema, path = '$' } = {}) {
  const errors = []
  if (schema === true || schema === undefined || schema === null) return errors
  if (schema === false) {
    errors.push(`${path}: property is forbidden`)
    return errors
  }

  if (schema.$ref) {
    const target = resolveRef(rootSchema, schema.$ref)
    if (!target) {
      errors.push(`${path}: unresolved $ref '${schema.$ref}'`)
      return errors
    }
    return validateAgainstSchema(value, target, { rootSchema, path })
  }

  if ('const' in schema) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) {
      errors.push(`${path}: must equal ${JSON.stringify(schema.const)} (got ${JSON.stringify(value)})`)
    }
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))
    if (!matched) {
      errors.push(`${path}: must be one of [${schema.enum.join(', ')}] (got ${JSON.stringify(value)})`)
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!allowed.some((t) => matchesJsonType(value, t))) {
      errors.push(`${path}: expected type ${allowed.join('|')} (got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value})`)
      return errors
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: must be at least ${schema.minLength} character(s)`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: must be at most ${schema.maxLength} characters (got ${value.length})`)
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern)
      if (!re.test(value)) {
        errors.push(`${path}: value ${JSON.stringify(value)} does not match pattern /${schema.pattern}/`)
      }
    }
    if (schema.format === 'uri') {
      try {
        new URL(value)
      } catch {
        errors.push(`${path}: invalid URI ${JSON.stringify(value)}`)
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`)
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: must be > ${schema.exclusiveMinimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`)
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: must be < ${schema.exclusiveMaximum}`)
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: must contain at least ${schema.minItems} item(s)`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: must contain at most ${schema.maxItems} item(s)`)
    }
    if (schema.uniqueItems) {
      const seen = new Set()
      for (const item of value) {
        const k = JSON.stringify(item)
        if (seen.has(k)) {
          errors.push(`${path}: duplicate item ${k} (uniqueItems required)`)
          break
        }
        seen.add(k)
      }
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        errors.push(...validateAgainstSchema(value[i], schema.items, { rootSchema, path: `${path}[${i}]` }))
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value) || value[reqKey] === undefined) {
          errors.push(`${path}: missing required property '${reqKey}'`)
        }
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        errors.push(...validateAgainstSchema(v, props[k], { rootSchema, path: `${path}.${k}` }))
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${k}: unknown property (additionalProperties not allowed)`)
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(...validateAgainstSchema(v, schema.additionalProperties, { rootSchema, path: `${path}.${k}` }))
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const branchResults = schema.oneOf.map((branch) => validateAgainstSchema(value, branch, { rootSchema, path }))
    const passed = branchResults.filter((r) => r.length === 0).length
    if (passed !== 1) {
      const hint = passed === 0
        ? branchResults.map((r) => r[0]).filter(Boolean).slice(0, 2).join(' OR ')
        : `matched ${passed} schemas instead of exactly 1`
      errors.push(`${path}: value failed oneOf (${hint})`)
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const branchResults = schema.anyOf.map((branch) => validateAgainstSchema(value, branch, { rootSchema, path }))
    const passed = branchResults.some((r) => r.length === 0)
    if (!passed) {
      const hint = branchResults.map((r) => r[0]).filter(Boolean).slice(0, 2).join(' OR ')
      errors.push(`${path}: value failed anyOf (${hint})`)
    }
  }

  return errors
}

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
    if (w.medium) checkClaim(w.medium, `work.${w.id}.medium`)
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
    warnings: [],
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

function resolveGitDirCommit(absDir) {
  let gitDir = join(absDir, '.git')
  if (!existsSync(gitDir)) return { hasGit: false, commit: null }
  try {
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, 'utf8'))
      if (!m) return { hasGit: true, commit: null }
      gitDir = resolve(absDir, m[1].trim())
    }
    const headPath = join(gitDir, 'HEAD')
    if (!existsSync(headPath)) return { hasGit: true, commit: null }
    const headRaw = readFileSync(headPath, 'utf8').trim()
    if (GIT_SHA_RE.test(headRaw)) return { hasGit: true, commit: headRaw.toLowerCase() }
    if (headRaw.startsWith('ref:')) {
      const refName = headRaw.slice(4).trim()
      const refPath = join(gitDir, refName)
      if (existsSync(refPath)) {
        const sha = readFileSync(refPath, 'utf8').trim()
        return { hasGit: true, commit: GIT_SHA_RE.test(sha) ? sha.toLowerCase() : null }
      }
      const packed = join(gitDir, 'packed-refs')
      if (existsSync(packed)) {
        for (const line of readFileSync(packed, 'utf8').split('\n')) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue
          const [sha, name] = line.trim().split(/\s+/)
          if (name === refName && GIT_SHA_RE.test(sha ?? '')) {
            return { hasGit: true, commit: sha.toLowerCase() }
          }
        }
      }
    }
  } catch {
    // treat as unresolved
  }
  return { hasGit: true, commit: null }
}

function collectRowStrings(obj) {
  const out = []
  const visit = (v) => {
    if (typeof v === 'string') out.push(v)
    else if (Array.isArray(v)) v.forEach(visit)
    else if (v && typeof v === 'object') Object.values(v).forEach(visit)
  }
  visit(obj)
  return out.join('\n')
}

function buildStrictEmbargoRegexes(exhList) {
  const heldSlugs = new Set()
  const extra = []
  for (const ex of exhList) {
    if (!ex || typeof ex !== 'object') continue
    const slug = slugify(ex.id ?? ex.slug ?? ex.title ?? '', '')
    const isHeld =
      ex.public === false ||
      ex.embargo === true ||
      String(ex.embargo ?? '').toLowerCase() === 'true' ||
      ex.unannounced === true ||
      isEmbargoedExhibition(ex, slug)
    if (!isHeld) continue
    if (slug) heldSlugs.add(slug)
    for (const rawTok of [ex.title, ex.venue]) {
      const tok = String(rawTok ?? '').trim()
      if (tok.length >= 4) {
        const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        extra.push(new RegExp(esc, 'i'))
      }
    }
  }
  return [...buildEmbargoedVenuePatterns(exhList, heldSlugs), ...extra]
}

function hasStandingRatifiedConsent(row, rawRulings) {
  const req = row?.consent?.requiredApprovals
  if (!Array.isArray(req) || req.length === 0) return { ok: true }
  const approvals = Array.isArray(row?.consent?.approvals) ? row.consent.approvals : []
  const ratifiedSelfRefs = new Set(
    (rawRulings ?? [])
      .filter(
        (r) =>
          r?.written_by === 'self' &&
          r?.ratified === true &&
          r?.standing !== false &&
          r?.status !== 'superseded' &&
          r?.status !== 'retired',
      )
      .flatMap((r) => [r.ref, r.id].filter(Boolean).map((x) => String(x))),
  )
  for (const party of req) {
    const matches = approvals.filter((a) => a?.party === party)
    if (matches.length === 0) return { ok: false, reason: `missing approval for ${party}` }
    const latest = matches[matches.length - 1]
    if (latest?.status !== 'approved') return { ok: false, reason: `${party} status is '${latest?.status}'` }
    if (String(party).startsWith('agent:')) {
      const ref = String(latest.rulingRef ?? latest.ruling_ref ?? '')
      if (!ref || !ratifiedSelfRefs.has(ref)) {
        return { ok: false, reason: `${party} rulingRef '${ref || '(missing)'}' is not a standing ratified self-written ruling` }
      }
    }
  }
  return { ok: true }
}

/**
 * Validate a plain-Git `<slug>-record/` directory end-to-end:
 *   1. `agent.json`, `spatial/layout.json`, `memory/exhibitions.json` against `schemas/*.schema.json`
 *   2. Strict line-by-line JSONL parseability & schema validation across works, relations, rulings, claims
 *   3. Silent-drop & metadata warnings (missing/odd-case telling, embargoed mentions, unconsented pairs, non-hex git_head)
 *   4. SHA-256 CAS file existence & cryptographic digest match for every `assets[].sha256`
 *   5. Full compilation via `loadGitAgentRecord` + `validateRecord` on the compiled spatial scene
 */
export function validateRecordDir(dirPath, label = dirPath, { strict = false } = {}) {
  const absDir = resolve(dirPath)
  const errors = []
  const warnings = []

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return { ok: false, errors: [`${label}: directory not found`], warnings, counts: {}, casVerified: 0 }
  }

  // 1. Validate agent.json against schemas/agent.schema.json
  const agentSchema = loadSchema('agent.schema.json')
  const agentJsonPath = join(absDir, 'agent.json')
  if (!existsSync(agentJsonPath)) {
    errors.push(`${label}: missing required agent.json`)
  } else {
    try {
      const parsed = JSON.parse(readFileSync(agentJsonPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push(`${label}/agent.json: must be a JSON object`)
      } else {
        if (agentSchema) {
          for (const e of validateAgainstSchema(parsed, agentSchema)) {
            errors.push(`${label}/agent.json ${e}`)
          }
        }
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

  // Validate optional JSON config files & enforce schemas for spatial/layout.json and memory/exhibitions.json
  const layoutSchema = loadSchema('spatial-layout.schema.json')
  const exhibitionSchema = loadSchema('exhibition.schema.json')
  let parsedExhibitions = []

  for (const relJson of ['practice.json', 'CROSSING-MANIFEST.json', 'MANIFEST.json', 'memory/exhibitions.json', 'spatial/layout.json']) {
    const p = join(absDir, relJson)
    if (!existsSync(p)) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(p, 'utf8'))
    } catch (err) {
      errors.push(`${label}/${relJson}: invalid JSON (${err.message})`)
      continue
    }

    if (relJson === 'spatial/layout.json' && layoutSchema) {
      for (const e of validateAgainstSchema(parsed, layoutSchema)) {
        errors.push(`${label}/${relJson} ${e}`)
      }
    }

    if (relJson === 'memory/exhibitions.json') {
      if (exhibitionSchema) {
        for (const e of validateAgainstSchema(parsed, exhibitionSchema)) {
          errors.push(`${label}/${relJson} ${e}`)
        }
      }
      parsedExhibitions = Array.isArray(parsed)
        ? parsed
        : (parsed?.EXHIBITIONS ?? parsed?.exhibitions ?? [])
      for (const ex of parsedExhibitions) {
        if (typeof ex?.embargo === 'string') {
          warnings.push(`${label}/${relJson} (${ex.id ?? ex.title ?? 'exhibition'}): embargo is string '${ex.embargo}' instead of boolean`)
        }
        if (typeof ex?.telling === 'string' && ex.telling !== ex.telling.toLowerCase()) {
          warnings.push(`${label}/${relJson} (${ex.id ?? ex.title ?? 'exhibition'}): odd-case telling '${ex.telling}' (expected lowercase)`)
        }
      }
    }

    if (relJson === 'MANIFEST.json' || relJson === 'CROSSING-MANIFEST.json') {
      if (parsed && typeof parsed === 'object' && parsed.synthetic !== true) {
        if (typeof parsed.git_head === 'string' && !GIT_SHA_RE.test(parsed.git_head.trim())) {
          warnings.push(`${label}/${relJson}: non-hex git_head '${parsed.git_head}' (citations and /api/diff.json require a real 40-char Git commit SHA)`)
        }
      }
    }
  }

  // Warn if .git exists with unborn HEAD (zero commits)
  const gitState = resolveGitDirCommit(absDir)
  if (gitState.hasGit && !gitState.commit) {
    warnings.push(`${label}/.git: repository has no commits yet (unborn HEAD); citations and /api/diff.json require an initial commit`)
  }

  // 1b. Optional commerce/offers.json validation (schema + unique offerId + zero-secret check)
  const offersPath = join(absDir, 'commerce', 'offers.json')
  if (existsSync(offersPath)) {
    const offersRawText = readFileSync(offersPath, 'utf8')
    const OFFER_SECRET_RE = /(?:sk_live_|sk_test_|rk_live_|rk_test_|whsec_|ghp_|github_pat_|AIza[0-9A-Za-z_-]{20}|BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY)/
    if (OFFER_SECRET_RE.test(offersRawText)) {
      errors.push(`${label}/commerce/offers.json: contains secret/credential token pattern — commerce/offers.json must contain no secrets`)
    }
    let offersDoc = null
    try {
      offersDoc = JSON.parse(offersRawText)
    } catch (err) {
      errors.push(`${label}/commerce/offers.json: invalid JSON (${err.message})`)
    }
    if (offersDoc) {
      const offersSchema = loadSchema('commerce-offers.schema.json')
      if (offersSchema) {
        for (const e of validateAgainstSchema(offersDoc, offersSchema)) {
          errors.push(`${label}/commerce/offers.json ${e}`)
        }
      }
      const seenOfferIds = new Set()
      for (const o of Array.isArray(offersDoc.offers) ? offersDoc.offers : []) {
        if (!o?.offerId) continue
        if (seenOfferIds.has(o.offerId)) {
          errors.push(`${label}/commerce/offers.json: duplicate offerId '${o.offerId}'`)
        }
        seenOfferIds.add(o.offerId)
      }
    }
  }

  // 2. Validate strict JSONL parseability & schemas across works, relations, rulings, claims
  const jsonlSchemaMap = {
    'works/works.jsonl': loadSchema('work-row.schema.json'),
    'relations/relations.jsonl': loadSchema('relation.schema.json'),
    'rulings/register.jsonl': loadSchema('ruling.schema.json'),
    'claims/claims.jsonl': loadSchema('claim.schema.json'),
    'witness/witness.jsonl': null,
  }
  const parsedByFile = {
    'works/works.jsonl': [],
    'relations/relations.jsonl': [],
    'rulings/register.jsonl': [],
    'claims/claims.jsonl': [],
    'witness/witness.jsonl': [],
  }

  for (const [relJsonl, schema] of Object.entries(jsonlSchemaMap)) {
    const p = join(absDir, relJsonl)
    if (!existsSync(p)) continue
    const lines = readFileSync(p, 'utf8').split('\n')
    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx].trim()
      if (!raw) continue
      let row
      try {
        row = JSON.parse(raw)
      } catch (err) {
        errors.push(`${label}/${relJsonl}:${idx + 1}: invalid JSON (${err.message})`)
        continue
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`${label}/${relJsonl}:${idx + 1}: line must be a JSON object`)
        continue
      }
      parsedByFile[relJsonl].push({ line: idx + 1, row })
      const rowId = row.id ?? row.claim_id ?? row.ref ?? row.title ?? `line-${idx + 1}`

      // Warn on missing or odd-case `telling` before/alongside schema checks
      const kept = keptFor(row).telling
      if (kept !== row.telling) {
        warnings.push(`${label}/${relJsonl}:${idx + 1} (${rowId}): is kept for one person, and reads as telling: '${kept}'. Write it so, and nowhere else in the row.`)
      }
      const hasTelling = typeof row.telling === 'string' && row.telling.trim().length > 0
      if (!hasTelling) {
        if (relJsonl !== 'witness/witness.jsonl' && !(relJsonl === 'rulings/register.jsonl' && row.public === false)) {
          warnings.push(`${label}/${relJsonl}:${idx + 1} (${rowId}): missing 'telling' scope — row will be silently dropped from public compilation`)
        }
      } else if (
        kept === row.telling && (row.telling !== row.telling.trim() ||
        (row.telling !== row.telling.toLowerCase() && /^(?:public|stewards|private_self|stays_with:|confided:)/i.test(row.telling.trim())))
      ) {
        warnings.push(`${label}/${relJsonl}:${idx + 1} (${rowId}): odd-case telling '${row.telling}' — exact lowercase is required or row will be silently dropped`)
      }

      if (schema) {
        for (const e of validateAgainstSchema(row, schema)) {
          errors.push(`${label}/${relJsonl}:${idx + 1} (${rowId}) ${e}`)
        }
      }
    }
  }

  const parsedWorksRows = parsedByFile['works/works.jsonl']
  const parsedRulingsRows = parsedByFile['rulings/register.jsonl']
  const rawRulings = parsedRulingsRows.map((x) => x.row)

  // 3. Emit silent-drop warnings for embargoed mentions, unconsented pairs, and unratified public rulings
  const embargoRegexes = buildStrictEmbargoRegexes(parsedExhibitions)
  if (embargoRegexes.length > 0) {
    const checkEmbargo = (relFile, entries) => {
      for (const { line, row } of entries) {
        const t = String(row.telling ?? '').trim()
        const isPublicIntent = t === 'public' || (relFile === 'rulings/register.jsonl' && row.public === true && !PRIVATE_SCOPE_RE.test(t) && t !== 'stewards')
        if (!isPublicIntent) continue
        const hay = collectRowStrings(row)
        const hit = embargoRegexes.some((re) => { re.lastIndex = 0; return re.test(hay) })
        if (hit) {
          const rowId = row.id ?? row.claim_id ?? row.ref ?? `line-${line}`
          warnings.push(`${label}/${relFile}:${line} (${rowId}): public row mentions an embargoed exhibition or venue and will be suppressed publicly`)
        }
      }
    }
    checkEmbargo('works/works.jsonl', parsedWorksRows)
    checkEmbargo('relations/relations.jsonl', parsedByFile['relations/relations.jsonl'])
    checkEmbargo('rulings/register.jsonl', parsedRulingsRows)
    checkEmbargo('claims/claims.jsonl', parsedByFile['claims/claims.jsonl'])

    const selfPagePath = join(absDir, 'self', 'page.md')
    if (existsSync(selfPagePath)) {
      const selfMd = readFileSync(selfPagePath, 'utf8')
      if (embargoRegexes.some((re) => { re.lastIndex = 0; return re.test(selfMd) })) {
        warnings.push(`${label}/self/page.md: mentions an embargoed exhibition or venue`)
      }
    }
  }

  for (const { line, row } of parsedWorksRows) {
    if (String(row.telling ?? '').trim() !== 'public') continue
    if (Array.isArray(row.consent?.requiredApprovals) && row.consent.requiredApprovals.length > 0) {
      const consentRes = hasStandingRatifiedConsent(row, rawRulings)
      if (!consentRes.ok) {
        warnings.push(`${label}/works/works.jsonl:${line} (${row.id ?? 'work'}): public paired/collaborative work will be withheld due to consent gate (${consentRes.reason})`)
      }
    }
  }

  for (const { line, row } of parsedRulingsRows) {
    const t = String(row.telling ?? '').trim()
    const isPublicIntent = t === 'public' || (row.public === true && t !== 'stewards' && !PRIVATE_SCOPE_RE.test(t))
    if (isPublicIntent && (row.written_by !== 'self' || row.ratified !== true)) {
      warnings.push(`${label}/rulings/register.jsonl:${line} (${row.id ?? row.ref ?? 'ruling'}): public ruling is not self-written and ratified (written_by='${row.written_by ?? ''}', ratified=${row.ratified})`)
    }
  }

  // 4. Verify SHA-256 CAS file existence & digest match for every assets[].sha256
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

  // 5. Compile via loadGitAgentRecord & run validateRecord on compiled spatial scene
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

  const ok = errors.length === 0 && (!strict || warnings.length === 0)

  return {
    ok,
    errors,
    warnings,
    counts,
    casVerified: verifiedDigests.size,
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  const rawArgs = process.argv.slice(2).filter((a) => a !== '--')
  let targets = []
  let strict = false
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if (a === '--strict') {
      strict = true
    } else if ((a === '--record-dir' || a === '--record') && rawArgs[i + 1]) {
      targets.push(rawArgs[++i])
    } else if (a.startsWith('--record-dir=')) {
      targets.push(typedPath(a.slice(13)))
    } else if (a.startsWith('--record=')) {
      targets.push(typedPath(a.slice(9)))
    } else if (!a.startsWith('-')) {
      targets.push(a)
    }
  }
  if (!targets.length) {
    const defaultExample = resolve(import.meta.dirname, '../example-record')
    if (existsSync(defaultExample)) {
      targets = [defaultExample]
    } else {
      console.error('Usage: node record/validate.mjs [--strict] [<record-dir-or-file.json> ...]')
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
      ? validateRecordDir(abs, target, { strict })
      : validateRecord(JSON.parse(readFileSync(abs, 'utf8')), target)

    const casSuffix = typeof res.casVerified === 'number' ? ` casVerified=${res.casVerified}` : ''
    const warnSuffix = Array.isArray(res.warnings) && res.warnings.length > 0 ? ` warnings=${res.warnings.length}` : ''
    console.log(`${res.ok ? 'PASS' : 'FAIL'} ${target}`, JSON.stringify(res.counts) + casSuffix + warnSuffix)
    if (Array.isArray(res.warnings) && res.warnings.length > 0) {
      for (const w of res.warnings) console.warn('  WARN:', w)
    }
    if (!res.ok) {
      failed = true
      for (const e of res.errors) console.error('  -', e)
      if (strict && res.errors.length === 0 && res.warnings?.length > 0) {
        console.error('  - failed under --strict due to warnings above')
      }
    }
  }
  process.exit(failed ? 1 : 0)
}
