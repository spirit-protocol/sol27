// An optional, explicit public edition. It can narrow the compiler's public set,
// never authorize another record, attach an asset or replace the privacy rules.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { slugify, ISO_DATE_RE } from './normalizers.mjs'

function requireField(ok, field) {
  if (!ok) throw new Error('Invalid public release: ' + field)
}
function fields(obj, allowed) {
  requireField(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every(k => allowed.includes(k)), 'unexpected field')
}
function ids(list) {
  requireField(Array.isArray(list) && list.every(id => typeof id === 'string' && id.trim()) &&
    new Set(list).size === list.length, 'IDs')
  return new Set(list)
}
export function readRelease(root) {
  if (!root) return null
  let raw
  try { raw = readFileSync(join(root, 'spatial/release.json'), 'utf8') }
  catch (err) { if (err.code === 'ENOENT') return null; throw err }
  const r = JSON.parse(raw)
  fields(r, ['schema','telling','agentId','rows','people','images','pressRoles','samples','labels','rooms','walks','conversation'])
  requireField(r.schema === 'public-walk/1' && r.telling === 'public' && typeof r.agentId === 'string' && r.agentId, 'declaration')
  const agent = JSON.parse(readFileSync(join(root, 'agent.json'), 'utf8'))
  requireField(r.agentId === slugify(agent.agentId ?? agent.id, ''), 'agent')
  for (const k of ['rows','people','images','pressRoles']) if (k in r) r[k] = ids(r[k])
  if ('samples' in r) {
    fields(r.samples, Object.keys(r.samples).filter(k => /^\d{4}-(0[1-9]|1[0-2])$/.test(k)))
    for (const list of Object.values(r.samples)) requireField(ids(list).size <= 6, 'samples')
  }
  if ('conversation' in r) requireField(r.conversation === 'link', 'conversation')
  if ('rooms' in r) {
    requireField(Array.isArray(r.rooms) && r.rooms.length, 'rooms')
    ids(r.rooms.map(room => room.id))
  }
  if ('walks' in r) {
    requireField(Array.isArray(r.walks), 'walks')
    ids(r.walks.map(walk => walk.slug))
    for (const walk of r.walks) {
      fields(walk, ['slug','title','subtitle','stops'])
      requireField(slugify(walk.slug) === walk.slug && Array.isArray(walk.stops), 'tour')
      requireField(typeof walk.title === 'string' && walk.title.trim() &&
        (walk.subtitle == null || typeof walk.subtitle === 'string'), 'tour label')
      for (const stop of walk.stops) {
        fields(stop, ['kind','id','caption'])
        requireField(typeof stop.id === 'string' && typeof stop.kind === 'string' &&
          (stop.caption == null || typeof stop.caption === 'string'), 'stop')
      }
    }
  }
  return r
}

// Only catalogue fields, on entities the normal compiler already published.
// In particular no raw markup, media URLs, approval flags or asset pointers.
const columns = {
  works: 'subtitle date dateMade dateLabel dateVerified firstShownDate dateDue forecastStatus physicalSpec physical_size_cm counterpart_physical_size_cm aspectRatio wallCaption seriesContext created curatorNote companionExhibition onViewNow',
  texts: 'title status publishedDate date dateLabel dateVerified order',
  bodies: 'line dates venue',
  exhibitions: 'dates description premise physical_size_cm publicFacts onView',
  rulings: 'title attributionPrefix byPersonId',
}
const validDay = v => typeof v === 'string' && ISO_DATE_RE.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v)
const dates = new Set(['date','dateMade','firstShownDate','dateDue','publishedDate'])
const claims = new Set(['created','curatorNote','line','dates','venue'])
export function applyLabels(labels, tables, clean) {
  if (labels === undefined) return
  fields(labels, Object.keys(columns))
  const text = s => {
    requireField(typeof s === 'string', 'text')
    return clean(s)
  }
  for (const [kind, entries] of Object.entries(labels)) {
    const byId = new Map(tables[kind].map(x => [x.id,x]))
    fields(entries, [...byId.keys()])
    for (const [id, values] of Object.entries(entries)) {
      fields(values, columns[kind].split(' '))
      const row = byId.get(id)
      for (const [key, v] of Object.entries(values)) {
        if (key === 'dateVerified') requireField(typeof v === 'boolean', key)
        else if (key === 'status') requireField(v === 'unverified', key)
        else if (key === 'order') requireField(Number.isSafeInteger(v) && v > 0, key)
        else if (key === 'byPersonId') requireField(tables.people.some(p => p.id === v), key)
        else if (dates.has(key)) requireField((v === null && (key === 'dateDue' || values.dateVerified === false)) ||
          validDay(v), key)
        else if (key === 'physicalSpec' && typeof v !== 'string') {
          fields(v, ['summary','widthCm','heightCm','depthCm'])
          requireField(Object.entries(v).every(([k,n]) => k === 'summary' ? typeof n === 'string' : Number.isFinite(n) && n > 0), key)
          row[key] = clean(v)
          continue
        } else if (key === 'onView' || key === 'publicFacts') {
          requireField(Array.isArray(v), key)
          row[key] = v.map(text)
          continue
        } else if (claims.has(key) && kind !== 'exhibitions') {
          fields(v, ['value','source','date','status'])
          fields(v.source, ['label','kind'])
          requireField(validDay(v.date) && ['checked','unverified','stated'].includes(v.status), key)
          row[key] = {value:text(v.value), source:{label:text(v.source.label),kind:text(v.source.kind)}, date:v.date, status:v.status}
          continue
        } else {
          row[key] = text(v)
          continue
        }
        row[key] = key === 'publishedDate' && v === null ? '0000-00-00' : v
      }
      if (row.publishedDate === '0000-00-00') requireField(row.dateVerified === false && row.dateLabel, 'unknown date')
      if (row.dateVerified === true) requireField(validDay(row.date), 'verified date')
    }
  }
}

export function hangRooms(spec, places, works, gallery, clean) {
  const rooms = new Map(places.map(p => [p.id,p]))
  const artwork = new Map(works.map(w => [w.id,w]))
  return spec.map(entry => {
    const captions = ['title','railTitle','shortRailTitle','roomLabel','wallPlaque']
    fields(entry, ['id','from','workIds','plan',...captions])
    requireField(slugify(entry.id) === entry.id, 'room ID')
    const base = rooms.get(entry.from ?? entry.id)
    requireField(base || (!entry.from && entry.title && entry.workIds), 'room')
    const room = {...base, id:entry.id}
    for (const k of captions) if (k in entry) {
      requireField(typeof entry[k] === 'string' && entry[k].trim(), k)
      room[k] = clean(entry[k])
    }
    if ('workIds' in entry) {
      const rows = [...ids(entry.workIds)].map(id => artwork.get(id))
      requireField((!base || base.kind === 'restaged-room') && rows.length && rows.every(Boolean), 'hanging')
      Object.assign(room, gallery(room.id, room.title, room.roomLabel, rows, room.title))
    }
    // A supplied plan positions the ordered selection. It cannot change a
    // work, its media, its authorship or the evidence attached to it.
    if ('plan' in entry) {
      const plan = entry.plan
      fields(plan, ['width','depth','height','frames'])
      const positive = n => Number.isFinite(n) && n > 0
      requireField(entry.workIds && [plan.width,plan.depth,plan.height].every(positive) &&
        Array.isArray(plan.frames) && plan.frames.length === room.items.length, 'room plan')
      room.geometry = {width:plan.width, depth:plan.depth, height:plan.height, provenance:'plan',
        note:'Hanging supplied with the release.'}
      plan.frames.forEach((frame, i) => {
        fields(frame, ['pos','size','rotY','wall','surface'])
        const {pos,size,rotY,wall,surface} = frame
        requireField(Array.isArray(pos) && pos.length === 3 && pos.every(Number.isFinite) &&
          Array.isArray(size) && size.length === 2 && size.every(positive) && Number.isFinite(rotY), 'frame')
        if ('wall' in frame) requireField(['west','east','corridor','pair-beside','center-plinth'].includes(wall), 'wall')
        if ('surface' in frame) requireField(['lightbox','plinth-box'].includes(surface), 'surface')
        Object.assign(room.items[i], frame)
      })
    }
    return room
  })
}
