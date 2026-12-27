// Pure data & time-state engine for Cultural Agent Museum Records (solworld.record/v1).
// Builds a rich bidirectional Obsidian-style Mycelium graph across places, bodies, works,
// exhibitions, texts, rulings, events, people, corrections — and hydrates extra sourced
// edges from var/solworld-pack/people/graph.json when available locally.
import { VOCABULARY_PRESETS, labelsFor } from './vocabulary.js'
import { textsForPlace } from './text-rooms.js'

export async function loadRecord(id = 'artist', packGraph = null, { stewards = false } = {}) {
  const params = new URLSearchParams()
  if (stewards) params.set('stewards', '1')
  const qs = params.toString() ? `?${params.toString()}` : ''
  const res = await fetch(`./record/${encodeURIComponent(id)}.json${qs}`, { cache: 'no-cache' })
  if (!res.ok) throw new Error(`Record '${id}' not found (${res.status})`)
  const rec = await res.json()
  return indexRecord(rec, packGraph)
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]))

export function unloadMediaIn(el) {
  el?.querySelectorAll?.('video, audio').forEach((m) => {
    try { m.pause() } catch {}
    m.removeAttribute('src')
    try { m.load() } catch {}
  })
}

export function copyTextWithFeedback(text, btnEl, doneLabel = 'Copied ✓') {
  if (!text) return
  try {
    navigator?.clipboard?.writeText?.(String(text))?.catch?.(() => {})
  } catch {}
  if (!btnEl) return
  if (!btnEl.dataset.origLabel) btnEl.dataset.origLabel = btnEl.textContent
  if (btnEl._copyTimer) clearTimeout(btnEl._copyTimer)
  btnEl.textContent = doneLabel
  btnEl._copyTimer = setTimeout(() => {
    btnEl.textContent = btnEl.dataset.origLabel || ''
    delete btnEl.dataset.origLabel
    btnEl._copyTimer = null
  }, 1800)
}

export function buildCanonicalEntityUrl(kind, id, store = null) {
  const rec = store?.raw ?? store ?? null
  const rawHead = String(rec?.syncMeta?.gitHead ?? rec?.gitHead ?? '').trim()
  const shortCommit = /^[a-f0-9]{7,40}$/i.test(rawHead) ? rawHead.slice(0, 7).toLowerCase() : ''
  const origin = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : ''
  const pathname = typeof location !== 'undefined' && location.pathname ? location.pathname : '/'
  const rawId = String(id ?? '').replace(/@[a-f0-9]{7,40}$/i, '')
  const safeId = /^[\w.-]+$/.test(rawId) ? rawId : encodeURIComponent(rawId)
  return `${origin}${pathname}#/${kind}/${safeId}${shortCommit ? `@${shortCommit}` : ''}`
}

export function formatScholarlyCitation(entity, kind, store = null, url = '') {
  const rec = store?.raw ?? store ?? null
  const agentName = String(rec?.agent?.name ?? labelsFor(rec).nameFallback).trim() || labelsFor(rec).nameFallback
  const rawTitle = kind === 'text'
    ? (humanTextTitle(entity, labelsFor(rec)) || entity?.title || entity?.id || 'Untitled')
    : (entity?.title ?? entity?.name ?? entity?.summary ?? entity?.id ?? 'Untitled')
  const cleanTitle = String(rawTitle).trim()
  const parentBody = kind === 'work' && entity?.bodyId ? store?.get?.('body', entity.bodyId) : null
  const dateSource = [
    entity?.created?.date,
    entity?.created?.value,
    entity?.publishedDate,
    entity?.date,
    entity?.opens,
    entity?.dates,
    parentBody?.dates?.value,
  ].find((v) => typeof v === 'string' && /\b(?:19|20)\d{2}\b/.test(v)) ?? ''
  const yearMatch = /\b((?:19|20)\d{2})\b/.exec(String(dateSource))
  const year = yearMatch ? yearMatch[1] : 'n.d.'
  const resolvedUrl = url || buildCanonicalEntityUrl(kind, entity?.id ?? '', store)
  const accessed = new Date().toISOString().slice(0, 10)
  return `${agentName}, "${cleanTitle}," ${year}. sol27 Archive, ${resolvedUrl}, accessed ${accessed}.`
}

export function resolveAgentPortalUrl(rawUrl, record = null) {
  const rec = record?.raw ?? record ?? null
  const agent = rec?.agent ?? null
  let s = String(rawUrl ?? '').trim()
  if (!s) return ''
  if (s.startsWith('/')) {
    const rawSite = String(agent?.site ?? '').trim()
    let base = ''
    if (rawSite) {
      base = /^https?:\/\//i.test(rawSite) ? rawSite.replace(/\/+$/, '') : `https://${rawSite.replace(/\/+$/, '')}`
    } else if (typeof location !== 'undefined' && /^https?:$/i.test(location.protocol)) {
      base = location.origin
    }
    s = base ? `${base}${s}` : s
  }
  if (!/^https?:\/\//i.test(s)) return ''
  return s
}

export function indexRecord(rec, packGraph = null) {
  const witnessList = Array.isArray(rec.witness) ? rec.witness : []
  const forecastList = Array.isArray(rec.forecastIssues) ? rec.forecastIssues : []
  const maps = {
    body: new Map((rec.bodies ?? []).map((x) => [x.id, x])),
    work: new Map((rec.works ?? []).map((x) => [x.id, x])),
    exhibition: new Map((rec.exhibitions ?? []).map((x) => [x.id, x])),
    text: new Map((rec.texts ?? []).map((x) => [x.id, x])),
    person: new Map((rec.people ?? []).map((x) => [x.id, x])),
    event: new Map((rec.events ?? []).map((x) => [x.id, x])),
    ruling: new Map((rec.rulings ?? []).map((x) => [x.id, x])),
    correction: new Map((rec.corrections ?? []).map((x) => [x.id, x])),
    place: new Map((rec.places ?? []).map((x) => [x.id, x])),
    witness: new Map(witnessList.map((x, i) => [x.id ?? `witness-${i}`, x])),
    forecastIssue: new Map(forecastList.map((x, i) => [x.id ?? `forecast-${i}`, x])),
  }

  const correctionsByTarget = new Map()
  for (const c of rec.corrections) {
    const arr = correctionsByTarget.get(c.targetId) ?? []
    arr.push(c)
    correctionsByTarget.set(c.targetId, arr)
  }

  const placementByEntity = new Map()
  for (const p of rec.places ?? []) {
    for (const it of p.items ?? []) {
      if (!placementByEntity.has(it.entityId)) placementByEntity.set(it.entityId, { placeId: p.id, item: it })
    }
  }

  // One pass per hall: the Writing hall, plus any hall for datasets / specifications / audio logs (textModality).
  // Listed halls win over unlisted ones, as before.
  const practiceHalls = [
    ...(rec.places ?? []).filter((p) => p && !p.unlisted && p.kind === 'practice-hall'),
    ...(rec.places ?? []).filter((p) => p && p.unlisted && p.kind === 'practice-hall'),
  ]
  const placedHallKinds = new Set()
  for (const practiceHallPlace of practiceHalls) {
    const hallKey = practiceHallPlace.textModality ?? ''
    if (placedHallKinds.has(hallKey)) continue
    placedHallKinds.add(hallKey)
    const phW = Number(practiceHallPlace.geometry?.width) || 6.4
    const primaryTexts = textsForPlace(rec, practiceHallPlace)
    const manifestos = primaryTexts
      .filter((t) => t.kind === 'manifesto')
      .slice()
      .sort((a, b) => String(a.publishedDate ?? '').localeCompare(String(b.publishedDate ?? '')))
    const monthOrder = [...new Set(manifestos.map((m) => String(m.publishedDate ?? 'undated').slice(0, 7)))]
    const monthIdxMap = new Map(monthOrder.map((mk, idx) => [mk, idx]))
    for (const m of manifestos) {
      if (placementByEntity.has(m.id)) continue
      const mk = String(m.publishedDate ?? 'undated').slice(0, 7)
      const mIdx = monthIdxMap.get(mk) ?? 0
      placementByEntity.set(m.id, {
        placeId: practiceHallPlace.id,
        item: {
          entityKind: 'text',
          entityId: m.id,
          pos: [-phW / 2 + 0.04, 1.58, -2.4 - mIdx * 2.75],
          rotY: Math.PI / 2,
        },
      })
    }
    const otherTexts = primaryTexts
      .filter((t) => t.kind !== 'manifesto')
      .slice()
      .sort((a, b) => String(a.publishedDate ?? '').localeCompare(String(b.publishedDate ?? '')))
    otherTexts.forEach((t, idx) => {
      if (placementByEntity.has(t.id)) return
      placementByEntity.set(t.id, {
        placeId: practiceHallPlace.id,
        item: {
          entityKind: 'text',
          entityId: t.id,
          pos: [phW / 2 - 0.04, 1.58, -2.4 - Math.min(idx, 16) * 1.85],
          rotY: -Math.PI / 2,
        },
      })
    })
  }

  const readingRoomPlace = (rec.places ?? []).find((p) => p && !p.unlisted && p.kind === 'reading-room')
    ?? (rec.places ?? []).find((p) => p && p.kind === 'reading-room')
  if (readingRoomPlace) {
    ;(readingRoomPlace.readingLayers ?? []).forEach((layer, idx) => {
      if (!layer?.entityId || placementByEntity.has(layer.entityId)) return
      placementByEntity.set(layer.entityId, {
        placeId: readingRoomPlace.id,
        item: {
          entityKind: layer.entityKind ?? 'text',
          entityId: layer.entityId,
          pos: [0, 1.58, -3.2 - Math.floor(idx / 2) * 2.8],
          rotY: 0,
        },
      })
    })
    for (const t of rec.texts ?? []) {
      if (!t || t.kind !== 'self-canon' || placementByEntity.has(t.id)) continue
      placementByEntity.set(t.id, {
        placeId: readingRoomPlace.id,
        item: {
          entityKind: 'text',
          entityId: t.id,
          pos: [0, 1.58, -3.6],
          rotY: 0,
        },
      })
    }
    ;(rec.rulings ?? []).forEach((r, idx) => {
      if (!r?.id || placementByEntity.has(r.id)) return
      placementByEntity.set(r.id, {
        placeId: readingRoomPlace.id,
        item: {
          entityKind: 'ruling',
          entityId: r.id,
          pos: [0, 1.58, -3.6 - idx * 1.4],
          rotY: 0,
        },
      })
    })
  }

  const claimsByEntity = new Map()
  for (const cl of rec.claimsGraph?.claims ?? []) {
    const keys = new Set([cl.entity, cl.body])
    for (const k of keys) {
      if (!k) continue
      const arr = claimsByEntity.get(k) ?? []
      if (!arr.some((x) => x.id === cl.id)) arr.push(cl)
      claimsByEntity.set(k, arr)
    }
  }

  return {
    raw: rec,
    maps,
    correctionsByTarget,
    placementByEntity,
    claimsByEntity,
    get(kind, id) { return maps[kind]?.get(id) ?? null },
    personName(id) { return maps.person.get(id)?.name ?? id },
    claimsFor(entityId) { return claimsByEntity.get(entityId) ?? [] },
    correctionsFor(targetId, asOfDate = null) {
      const list = correctionsByTarget.get(targetId) ?? []
      return asOfDate ? list.filter((c) => c.date <= asOfDate) : list
    },
    pendingCorrectionsFor(targetId, asOfDate) {
      const list = correctionsByTarget.get(targetId) ?? []
      return asOfDate ? list.filter((c) => c.date > asOfDate) : []
    },
    mycelium: buildMycelium(rec, maps, packGraph),
  }
}

export function applySkin(skin) {
  const r = document.documentElement.style
  r.setProperty('--bg', skin.bg)
  r.setProperty('--surface', skin.surface)
  r.setProperty('--ink', skin.ink)
  r.setProperty('--muted', skin.muted)
  r.setProperty('--border', skin.border)
  r.setProperty('--accent', skin.accent)
  r.setProperty('--font-display', skin.fontDisplay)
  r.setProperty('--font-body', skin.fontBody)
  r.setProperty('--font-mono', skin.fontMono)
  r.setProperty('--c-photo', skin.room.photographed)
  r.setProperty('--c-plan', skin.room.plan)
  r.setProperty('--c-inferred', skin.room.inferred)
  r.setProperty('--c-thread', skin.room.thread)
  r.setProperty('--c-corr', skin.room.correction)
}

export function buildMycelium(rec, maps, packGraph = null) {
  const nodes = []
  const edges = []
  const seen = new Set()
  const edgeSeen = new Set()

  const addNode = (kind, id, label, sub = '', date = '') => {
    const key = `${kind}:${id}`
    if (seen.has(key)) return key
    seen.add(key)
    nodes.push({ key, kind, id, label, sub, date })
    return key
  }
  const addEdge = (from, to, rel, evidence = '') => {
    if (!from || !to || from === to || !seen.has(from) || !seen.has(to)) return
    const ek = `${from}|${rel}|${to}`
    if (edgeSeen.has(ek)) return
    edgeSeen.add(ek)
    edges.push({ from, to, rel, evidence })
  }

  const agentKey = `person:${rec.agent.id}`

  // 1. Places
  for (const p of rec.places) {
    addNode('place', p.id, p.title, p.kind === 'splat' ? 'palace room' : p.kind)
  }

  // 2. People, Bodies, Exhibitions, Works, Texts, Rulings, Corrections
  for (const p of rec.people) addNode('person', p.id, p.name, p.roles[0] ?? p.kind)
  for (const b of rec.bodies) {
    const bk = addNode('body', b.id, b.name, `${b.dates.value} · ${b.inventory}`)
    addEdge(agentKey, bk, 'body of work')
  }
  for (const e of rec.exhibitions) {
    const ek = addNode('exhibition', e.id, e.title, `${e.city} · ${e.dates}`, e.opens)
    addEdge(agentKey, ek, e.role === 'talk' ? 'spoke at' : 'exhibited at')
    if (e.curatorPersonId) addEdge(`person:${e.curatorPersonId}`, ek, 'curated')
  }
  for (const r of rec.rulings) {
    const rk = addNode('ruling', r.id, r.title, `ruling · ${r.date}`, r.date)
    addEdge(`person:${r.byPersonId}`, rk, 'ruled')
  }
  for (const w of rec.works) {
    const wk = addNode('work', w.id, w.title, w.subtitle ?? w.bodyId)
    addEdge(wk, `body:${w.bodyId}`, 'part of')
    for (const s of w.showings ?? []) {
      const exId = typeof s === 'string' ? s : s?.exhibitionId
      if (!exId) continue
      addEdge(wk, `exhibition:${exId}`, 'shown at')
      addEdge(`body:${w.bodyId}`, `exhibition:${exId}`, 'shown at')
    }
    for (const c of w.provenance?.contributors ?? []) addEdge(wk, `person:${c.personId}`, c.role)
  }

  for (const t of rec.texts) {
    const tk = addNode('text', t.id, t.title, `${t.kind} · ${t.dateLabel || t.publishedDate}`, t.publishedDate)
    addEdge(tk, `person:${t.authorPersonId}`, 'authored by')
    for (const ex of t.relatedExhibitionIds ?? []) addEdge(tk, `exhibition:${ex}`, 'about')
    for (const w of t.relatedWorkIds ?? []) addEdge(tk, `work:${w}`, 'about')
  }
  for (const ev of rec.events ?? []) {
    if (ev.exhibitionId) {
      for (const pid of ev.personIds ?? []) addEdge(`person:${pid}`, `exhibition:${ev.exhibitionId}`, ev.title)
    }
  }
  for (const c of rec.corrections) {
    const ck = addNode('correction', c.id, c.summary ?? c.id, `${c.status.toUpperCase()} · ${c.date}`, c.date)
    addEdge(ck, `${c.targetKind}:${c.targetId}`, c.status === 'open' ? 'open erratum on' : 'corrects')
    addEdge(ck, `person:${c.byPersonId}`, 'filed by')
  }

  // Connect rooms/places to exhibitions and hung items
  for (const p of rec.places) {
    if (p.exhibitionId && maps.exhibition.has(p.exhibitionId)) addEdge(`place:${p.id}`, `exhibition:${p.exhibitionId}`, 'stages')
    if (p.kind === 'splat') addEdge(`place:${p.id}`, agentKey, 'memory palace room')
    if (p.kind === 'splat' && p.id !== 'ground' && seen.has('place:ground')) addEdge('place:ground', `place:${p.id}`, 'settlement contains')
    if (p.kind === 'reading-room') {
      addEdge(`place:${p.id}`, agentKey, 'context window of')
      for (const r of rec.rulings) addEdge(`place:${p.id}`, `ruling:${r.id}`, 'loads ruling')
    }
    for (const it of p.items ?? []) {
      if (it.entityKind !== 'evidence-photo') addEdge(`place:${p.id}`, `${it.entityKind}:${it.entityId}`, `hangs (${it.epistemicSource})`)
    }
  }

  // 3. Hydrate extra sourced edges when provided
  if (packGraph?.nodes && packGraph?.edges) {
    const mapId = (rawId) => {
      if (rawId === rec.agent.id) return `person:${rec.agent.id}`
      if (rawId.startsWith('show:')) return 'exhibition:' + rawId.slice(5)
      if (rawId.startsWith('body:')) return 'body:' + rawId.slice(5)
      if (rawId.startsWith('work:')) return 'work:' + rawId.slice(5)
      if (rawId.startsWith('person:') || rawId.startsWith('press:') || rawId.startsWith('org:') || rawId.startsWith('venue:')) {
        const slug = rawId.split(':')[1]
        if (seen.has(`person:${slug}`)) return `person:${slug}`
        return `person:${rawId.replace(':', '-')}`
      }
      return null
    }
    const packNodeById = new Map(packGraph.nodes.map((n) => [n.id, n]))
    for (const e of packGraph.edges) {
      const a = mapId(e.source_node), b = mapId(e.target_node)
      if (!a || !b) continue
      // Only pull in new people/press/venue nodes when they directly connect to an existing record node (keeps map crisp!)
      const aHas = seen.has(a), bHas = seen.has(b)
      if (!aHas && !bHas) continue
      if (!aHas && a.startsWith('person:')) {
        const n = packNodeById.get(e.source_node)
        if (n) addNode('person', a.slice(7), n.label, n.kind ?? 'pack graph')
      }
      if (!bHas && b.startsWith('person:')) {
        const n = packNodeById.get(e.target_node)
        if (n) addNode('person', b.slice(7), n.label, n.kind ?? 'pack graph')
      }
      addEdge(a, b, e.relation ?? 'linked', e.evidence ?? '')
    }
  }

  return { nodes, edges }
}

export function formatStatusBadge(status, statedBy = '') {
  if (status === 'checked') return { cls: 'st-checked', text: 'Verified' }
  if (status === 'stated' || status === 'stated_by') {
    return { cls: 'st-stated', text: 'Attributed', detail: statedBy || '' }
  }
  return { cls: 'st-unverified', text: 'Unconfirmed' }
}

export function epistemicLabel(src) {
  if (src === 'photographed') return { cls: 'ep-photo', text: 'Installation View' }
  if (src === 'plan') return { cls: 'ep-plan', text: 'Measured Plan' }
  if (src === 'rendering') return { cls: 'ep-plan', text: 'Rendering' }
  return { cls: 'ep-inferred', text: 'Reconstructed' }
}

const MONTHS_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

export function formatDateHuman(raw) {
  const s = String(raw ?? '').trim()
  if (!s || s === '0000-00-00') return ''
  const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (full) {
    const m = Number(full[2]) - 1
    const d = Number(full[3])
    if (m >= 0 && m < 12 && d >= 1 && d <= 31) return `${MONTHS_LONG[m]} ${d}, ${full[1]}`
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(s)
  if (ym) {
    const m = Number(ym[2]) - 1
    if (m >= 0 && m < 12) return `${MONTHS_LONG[m]} ${ym[1]}`
  }
  return s
}

export function formatDuration(sec) {
  const n = Number(sec)
  if (!Number.isFinite(n) || n <= 0) return ''
  const total = Math.round(n)
  const mins = Math.floor(total / 60)
  const rem = total % 60
  return `${mins}:${String(rem).padStart(2, '0')}`
}

export function unwrapDescription(desc) {
  if (!desc) return ''
  if (typeof desc === 'string') return desc.trim()
  if (typeof desc === 'object') {
    if (typeof desc.value === 'string') return desc.value.trim()
    if (typeof desc.text === 'string') return desc.text.trim()
    if (typeof desc.summary === 'string') return desc.summary.trim()
  }
  return ''
}

export function formatPhysicalSpec(spec) {
  if (!spec) return ''
  if (typeof spec === 'string') return spec.trim()
  if (typeof spec !== 'object') return ''
  const parts = []
  const pushUnique = (val) => {
    const clean = String(val ?? '').trim()
    if (!clean) return
    const lower = clean.toLowerCase()
    if (parts.some((p) => p.toLowerCase().includes(lower) || lower.includes(p.toLowerCase()))) return
    parts.push(clean)
  }
  if (typeof spec.summary === 'string' && spec.summary.trim()) pushUnique(spec.summary)
  if (typeof spec.apparatus === 'string' && spec.apparatus.trim()) pushUnique(spec.apparatus)
  if (typeof spec.material === 'string' && spec.material.trim()) pushUnique(spec.material)
  if (typeof spec.dimensions === 'string' && spec.dimensions.trim()) {
    pushUnique(spec.dimensions)
  } else if (Number.isFinite(spec.widthCm) && Number.isFinite(spec.heightCm)) {
    pushUnique(`${spec.widthCm} × ${spec.heightCm} cm`)
  }
  if (typeof spec.paper === 'string' && spec.paper.trim()) pushUnique(spec.paper)
  if (typeof spec.framing === 'string' && spec.framing.trim()) pushUnique(spec.framing)
  if (typeof spec.edition === 'string' && spec.edition.trim()) pushUnique(spec.edition)
  else if (Number.isFinite(spec.editionSize)) pushUnique(`Edition of ${spec.editionSize}`)
  if (typeof spec.status === 'string' && spec.status.trim()) pushUnique(spec.status)
  if (typeof spec.notes === 'string' && spec.notes.trim()) pushUnique(spec.notes)
  return parts.join(' · ')
}

const ROLE_DICTIONARY = {
  'emotional-trainer': 'Emotional Trainer',
  'technical-trainer': 'Technical Trainer',
  'gallery-director': 'Gallery Director',
  'sitter-cohort': 'Counterpart Sitters',
  'print-lab': 'Print Lab',
  'origin-platform': 'Origin Platform',
  'peer-agent': 'Peer Agent',
  'exhibition-design-and-production': 'Exhibition Design & Production',
  'exhibition-design': 'Exhibition Design',
  'curatorial-advisor': 'Curatorial Advisor',
  'spatial-design': 'Spatial Design',
  'print-production': 'Print Production',
  'framing-and-mounting': 'Framing & Mounting',
  'art-direction': 'Art Direction',
  'gallery-representation': 'Gallery Representation',
  'co-founder': 'Co-Founder',
}

const SMALL_WORDS = new Set(['of', 'in', 'at', 'to', 'for', 'the', 'by', 'on', 'with'])

function humanizeRoleToken(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const lower = s.toLowerCase()
  if (ROLE_DICTIONARY[lower]) return ROLE_DICTIONARY[lower]
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(s)) {
    return s.split(/[-_]+/).map((w, idx) => {
      if (w === 'and') return '&'
      if (idx > 0 && SMALL_WORDS.has(w)) return w
      return w.charAt(0).toUpperCase() + w.slice(1)
    }).join(' ')
  }
  if (/^[a-z]+$/.test(s)) return s.charAt(0).toUpperCase() + s.slice(1)
  return s
}

export function fmtRole(role) {
  const s = String(role ?? '').trim()
  if (!s) return ''
  if (s.includes(';')) {
    return s.split(';').map((seg) => humanizeRoleToken(seg)).filter(Boolean).join(' · ')
  }
  return humanizeRoleToken(s)
}

export function dedupeContributors(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const c of list) {
    if (!c) continue
    const pid = String(c.personId ?? c.id ?? '').trim()
    const roleLabel = fmtRole(c.role ?? '')
    const key = `${pid.toLowerCase()}|${roleLabel.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...c, roleLabel })
  }
  return out
}

// Pass the record's labels (labelsFor(rec)) so the self page is titled in the being's own vocabulary.
export function humanTextTitle(txt, vocabulary = labelsFor(null)) {
  if (!txt) return ''
  const rawTitle = String(txt.title ?? '').trim()
  if (txt.id === 'self-page' || /^self\/page\.md$/i.test(rawTitle)) {
    return vocabulary.statementLabel
  }
  if (/^[\w/-]+\.(?:md|jsonl|txt|json)$/i.test(rawTitle)) {
    const base = rawTitle.replace(/^.*\//, '').replace(/\.(?:md|jsonl|txt|json)$/i, '')
    return base.split(/[-_]+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  }
  return rawTitle
}

export function stripLeadingTitle(text, title = '') {
  let body = String(text ?? '').replace(/^\uFEFF/, '').trimStart()
  if (!body) return ''

  const candidates = []
  const cleanTitle = String(title ?? '').trim()
  if (cleanTitle) candidates.push(cleanTitle)
  if (/^self\/page\.md$/i.test(cleanTitle)) {
    // Content match, not a label: strips a heading already written at the top of the self page. Matching is
    // case-insensitive, so this one entry covers the upper-case form too. Kept as-is so existing pages strip alike.
    candidates.push(VOCABULARY_PRESETS.artist.statementLabel)
  }

  for (const cand of candidates) {
    if (!cand) continue
    // 1. Optional Markdown heading prefix: "# Title\n..." or "## Title\n..."
    const headingRe = new RegExp(`^#{1,3}\\s*${cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:\\r?\\n|$)`, 'i')
    if (headingRe.test(body)) {
      body = body.replace(headingRe, '').trimStart()
      return body
    }
    // 2. Direct prefix match (normal newline OR glued missing-newline case like "What Silence OpenedThis week...")
    if (body.length >= cand.length && body.slice(0, cand.length).toLowerCase() === cand.toLowerCase()) {
      const rest = body.slice(cand.length)
      if (!rest) return ''
      const nextCh = rest[0]
      if (/^[\r\n]/.test(rest) || /^[\s]*[\r\n]/.test(rest) || /^[A-Z0-9"“‘(]/.test(nextCh) || /^\s*[—–:]\s+/.test(rest)) {
        body = rest.replace(/^[\s—–:]+/, '').trimStart()
        return body
      }
    }
  }
  return body
}

export function stripMarkdown(text, title = '') {
  let s = stripLeadingTitle(text, title)
  if (!s) return ''
  s = s
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,;:!?)]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[-*_]{3,}\s*$/gm, '')
    .replace(/\n{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s
}

function formatInlineMd(escapedLine) {
  let out = escapedLine
  // Safe external links only (http/https)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>')
  out = out.replace(/(^|[\s(>])\*([^*\n]+)\*(?=[\s.,;:!?)<]|$)/g, '$1<em>$2</em>')
  return out
}

export function renderMarkdownSafe(text, title = '') {
  const cleaned = stripLeadingTitle(text, title)
  if (!cleaned) return ''
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let para = []
  let quote = []
  let list = []

  const flushPara = () => {
    if (!para.length) return
    const inner = para.map((l) => formatInlineMd(esc(l))).join('<br>')
    blocks.push(`<p style="margin:0 0 12px;line-height:1.68;">${inner}</p>`)
    para = []
  }
  const flushQuote = () => {
    if (!quote.length) return
    const inner = quote.map((l) => formatInlineMd(esc(l))).join('<br>')
    blocks.push(`<blockquote style="margin:12px 0 14px;padding:8px 14px;border-left:2px solid var(--c-thread);color:var(--muted);font-style:italic;line-height:1.6;">${inner}</blockquote>`)
    quote = []
  }
  const flushList = () => {
    if (!list.length) return
    const items = list.map((l) => `<li style="margin:0 0 5px;line-height:1.55;">${formatInlineMd(esc(l))}</li>`).join('')
    blocks.push(`<ul style="margin:8px 0 14px;padding-left:18px;">${items}</ul>`)
    list = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (!trimmed) {
      flushPara(); flushQuote(); flushList()
      continue
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushPara(); flushQuote(); flushList()
      blocks.push('<hr style="border:0;border-top:1px solid var(--border);margin:16px 0;" />')
      continue
    }
    const h3 = /^###\s+(.+)$/.exec(trimmed)
    if (h3) {
      flushPara(); flushQuote(); flushList()
      blocks.push(`<h4 style="margin:18px 0 8px;font:600 13px/1.3 var(--font-display);letter-spacing:.04em;color:var(--ink);">${formatInlineMd(esc(h3[1]))}</h4>`)
      continue
    }
    const h2 = /^#{1,2}\s+(.+)$/.exec(trimmed)
    if (h2) {
      flushPara(); flushQuote(); flushList()
      blocks.push(`<h3 style="margin:20px 0 8px;font:700 14.5px/1.3 var(--font-display);letter-spacing:.03em;color:var(--ink);">${formatInlineMd(esc(h2[1]))}</h3>`)
      continue
    }
    const bq = /^>\s?(.*)$/.exec(trimmed)
    if (bq) {
      flushPara(); flushList()
      quote.push(bq[1])
      continue
    }
    const li = /^[-*•]\s+(.+)$/.exec(trimmed)
    if (li) {
      flushPara(); flushQuote()
      list.push(li[1])
      continue
    }
    flushQuote(); flushList()
    para.push(trimmed)
  }
  flushPara(); flushQuote(); flushList()
  return blocks.join('')
}

export function formatPromptSource(src) {
  const s = String(src ?? '').trim()
  if (!s) return 'Studio Prompt'
  const lower = s.toLowerCase()
  if (lower === 'manifesto_drafts.image_prompt' || lower.includes('image_prompt')) return 'Image Prompt'
  if (lower.includes('tool_call_logs') || lower.includes('motion')) return 'Motion Direction'
  if (lower.includes('opening line') || lower.includes('spoken')) return 'Spoken Line'
  if (lower.includes('manifesto')) return 'Manifesto Prompt'
  if (lower === 'record' || lower === 'studio' || lower === 'chat') return 'Studio Prompt'
  return s.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

export function wireImageFallbacks(rootEl, label = 'Documentation pending') {
  if (!rootEl) return
  const handleErr = (img) => {
    if (!img || img.dataset.fallbackApplied === '1') return
    img.dataset.fallbackApplied = '1'
    img.style.display = 'none'
    const parent = img.parentElement
    if (!parent) return
    if (parent.querySelector('.sw-img-fallback')) return
    const ph = document.createElement('div')
    ph.className = 'sw-img-fallback'
    ph.style.cssText = 'display:flex;align-items:center;justify-content:center;width:100%;min-height:110px;padding:14px;text-align:center;font:400 11px/1.4 var(--font-body);font-style:italic;color:var(--muted);background:var(--bg);'
    ph.textContent = label
    parent.insertBefore(ph, img)
  }
  rootEl.querySelectorAll('img').forEach((img) => {
    img.addEventListener('error', () => handleErr(img), { once: true })
    if (img.complete && img.naturalWidth === 0) handleErr(img)
  })
}
