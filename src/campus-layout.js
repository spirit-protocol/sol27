// Shared Multi-Axis 2D Courtyard Architectural Solver (Carbon Ruling #5 & v2/v3).
//
// Single source of truth consumed by BOTH:
//   1. 2D Architectural Site Plan overlay (campus-map.js) — <5ms mobile/desktop floor
//   2. 3D Bird's-Eye Campus Grounds (campus-grounds-3d.js) — extrudes these EXACT footprints to geometry.height
//
// Invariants:
//   - Pure in-memory projections (<5ms, zero network calls, zero DOM dependency).
//   - Zero raw (x, y, z) coordinates live in spatial/layout.json.
//   - Hard public scope fence: NEVER enumerates stays_with:*, confided:*, private_self,
//     private person rooms, collectors, or embargoed/public===false exhibitions.
//   - Dynamic axis discovery (`availableAxes`) ensures every Spirit Protocol agent only
//     displays axes with >= 2 populated pavilions.

import { labelsFor } from './vocabulary.js'
import { TEXT_ROOMS, countLabelFor, textRoomModality } from './text-rooms.js'

const VALID_ZONES = new Set(['exhibitions', 'practice', 'archive', 'screening'])
const PRIVATE_SCOPE_RE = /^(?:stays_with:|confided:|private_self$|sealed)/i
const NON_PUBLIC_SCOPE_RE = /^(?:stewards|private|stays_with:|confided:|draft|internal)/i

export const CAMPUS_AXES = ['body', 'exhibition', 'chronology', 'relationship', 'modality']

export const AXIS_META = {
  body: {
    id: 'body',
    label: 'Rooms',
    subtitle: 'Galleries & bodies of work',
  },
  exhibition: {
    id: 'exhibition',
    label: 'Exhibitions',
    subtitle: 'Shows, fairs & encounters',
  },
  chronology: {
    id: 'chronology',
    label: 'Timeline',
    subtitle: 'Eras from inception to today',
  },
  relationship: {
    id: 'relationship',
    label: 'People',
    subtitle: 'Collaborators, curators, sitters & institutions',
  },
  modality: {
    id: 'modality',
    label: 'Mediums',
    subtitle: 'Artworks, writing, videos, live works & dispatches',
  },
}

function humanizeRole(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const map = {
    'emotional-trainer': 'Emotional Trainer',
    'technical-trainer': 'Technical Trainer',
    'gallery-director': 'Gallery Director',
    'sitter-cohort': 'Collaborators & Sitters',
    'print-lab': 'Print Lab',
    'origin-platform': 'Origin Platform',
    'peer-agent': 'Peer Agent',
    'social-dispatch': 'Social Dispatch',
    'live-work': 'Live Work',
  }
  const low = s.toLowerCase()
  if (map[low]) return map[low]
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(s)) {
    return s.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  }
  if (/^[a-z][a-z0-9\s]+$/.test(s)) {
    return s.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  }
  return s
}

function normalizeRoomTitle(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const overrides = {
    'ENCOUNTER': 'Encounter',
    'ARCHIVE': 'Studio Archive',
    'STUDIO ARCHIVE': 'Studio Archive',
  }
  if (overrides[s.toUpperCase()]) return overrides[s.toUpperCase()]
  return s
}

function formatCompactCount(n) {
  const num = Number(n ?? 0)
  if (!Number.isFinite(num) || num < 1000) return num.toLocaleString()
  const tenths = Math.round((num / 1000) * 10) / 10
  return Number.isInteger(tenths) ? `${tenths}k` : `${tenths.toFixed(1)}k`
}

function imageOnlyPromptCount(genSummary) {
  if (!genSummary || typeof genSummary !== 'object') return 0
  if (genSummary.promptCounts && typeof genSummary.promptCounts === 'object') {
    return Object.values(genSummary.promptCounts).reduce((s, v) => s + (Number(v) || 0), 0)
  }
  const totalWithPrompt = Number(genSummary.withPrompt ?? 0)
  const motionWithPrompt = Number(genSummary.modalities?.motionWithPrompt ?? 0)
  return Math.max(0, totalWithPrompt - motionWithPrompt)
}

function isTalkExhibition(ex) {
  return ex?.role === 'talk' || ex?.kind === 'talk' || ex?.exhibitionRole === 'talk'
}

const MODALITY_ALIASES = {
  artwork: 'artwork',
  still: 'artwork',
  print: 'artwork',
  photograph: 'artwork',
  writing: 'writing',
  manifesto: 'writing',
  essay: 'writing',
  poem: 'writing',
  note: 'writing',
  text: 'writing',
  film: 'film',
  video: 'film',
  motion: 'film',
  'live-work': 'live-work',
  live_work: 'live-work',
  installation: 'live-work',
  encounter: 'live-work',
  edition: 'edition',
  'social-dispatch': 'social-dispatch',
  social_dispatch: 'social-dispatch',
  publication: 'writing',
  dispatch: 'social-dispatch',
  audio: 'audio',
  sound: 'audio',
  music: 'audio',
  specification: 'specification',
  missing_market_spec: 'specification',
  dataset: 'dataset',
  index: 'dataset',
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

function slugify(str, fallback = 'room') {
  const s = String(str ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return s || fallback
}

function normalizeModality(raw) {
  const k = String(raw ?? '').trim().toLowerCase()
  return MODALITY_ALIASES[k] ?? null
}

function extractIsoDate(raw) {
  if (!raw || raw === '0000-00-00' || typeof raw !== 'string') return null
  const m = raw.match(/(\d{4})-(\d{2})(?:-(\d{2}))?/)
  if (!m) return null
  return `${m[1]}-${m[2]}-${m[3] ?? '01'}`
}

function isPublicExhibition(ex) {
  if (!ex || typeof ex !== 'object') return false
  if (ex.public === false || ex.embargo === true) return false
  const scope = String(ex.telling ?? ex.visibility ?? '').trim()
  if (scope && (PRIVATE_SCOPE_RE.test(scope) || NON_PUBLIC_SCOPE_RE.test(scope))) return false
  const slug = slugify(ex.id ?? ex.slug ?? ex.title, '')
  if (!slug) return false
  if (ex.dateApproximate === true && typeof ex.opens === 'string' && ex.opens >= '2027-01-01') return false
  return true
}

function isPublicRelation(rel) {
  if (!rel || typeof rel !== 'object') return false
  if (rel.public === false || rel.embargo === true) return false
  if (rel.status === 'withdrawn' || rel.status === 'superseded' || rel.supersededBy) return false
  const scope = String(rel.telling ?? rel.visibility ?? '').trim()
  if (scope && (PRIVATE_SCOPE_RE.test(scope) || NON_PUBLIC_SCOPE_RE.test(scope))) return false
  const rawId = String(rel.id ?? rel.displayName ?? rel.name ?? '').trim()
  if (!rawId || PRIVATE_SCOPE_RE.test(rawId)) return false
  return true
}

export function inferZone(place, campusZones = null) {
  const explicit = campusZones && typeof campusZones === 'object' ? campusZones[place.id] : null
  if (typeof explicit === 'string' && VALID_ZONES.has(explicit)) return explicit
  if (typeof place.zone === 'string' && VALID_ZONES.has(place.zone)) return place.zone
  if (place.kind === 'practice-hall' || place.kind === 'reading-room') return 'practice'
  if (place.kind === 'archive-vault') return 'archive'
  if (place.kind === 'viewing-room') return 'screening'
  if (place.kind === 'encounter-pavilion') return 'exhibitions'
  return 'exhibitions'
}

export function itemCountLabel(place, { texts = [], genSummary = null, vocabulary = labelsFor(null), separateTextModalities = null } = {}) {
  if (typeof place.countLabel === 'string' && place.countLabel.trim()) {
    return place.countLabel.trim()
  }
  if (place.kind === 'encounter-pavilion') {
    const works = (place.items ?? []).filter((it) => it.entityKind === 'work').length
    const isTalk = isTalkExhibition(place)
    if (works > 0) return `${works} ${works === 1 ? 'work' : 'works'} · Live Installation`
    if (isTalk) return vocabulary.talkEventLabel
    const facts = Array.isArray(place.publicFacts) ? place.publicFacts.length : 0
    return facts > 0 ? `Live Installation · ${facts} notes` : 'Live Installation'
  }
  if (place.kind === 'practice-hall' && place.textModality && TEXT_ROOMS[place.textModality]) {
    return countLabelFor(place.textModality, texts.filter((t) => textRoomModality(t) === place.textModality).length)
  }
  if (place.kind === 'practice-hall') {
    // The Writing hall leaves out entries that have their own hall in this record.
    const primaryTexts = texts.filter((t) => t.kind !== 'self-canon' && !separateTextModalities?.has(textRoomModality(t)))
    const manifestos = primaryTexts.filter((t) => t.kind === 'manifesto').length
    const others = primaryTexts.length - manifestos
    const n = (count, one, many) => `${count.toLocaleString()} ${count === 1 ? one : many}`
    if (manifestos > 0) {
      return others > 0
        ? `${n(manifestos, 'manifesto', 'manifestos')} · ${n(others, 'writing', 'writings')}`
        : n(manifestos, 'manifesto', 'manifestos')
    }
    return n(primaryTexts.length, 'text', 'texts')
  }
  if (place.kind === 'archive-vault') {
    const n = Number(genSummary?.total ?? 0)
    return n > 0 ? `Outside walk · ${n.toLocaleString()} studio outputs` : 'Outside walk · Studio Archive'
  }
  if (place.kind === 'reading-room') {
    const n = place.readingLayers?.length ?? 0
    return n > 1 ? 'Statement & Rulings' : vocabulary.statementLabel
  }
  if (place.kind === 'viewing-room') {
    const films = Array.isArray(place.films) ? place.films : []
    const n = films.length
    const firstTitle = String(films[0]?.title ?? '').trim()
    if (n === 1 && firstTitle) return `${firstTitle} · Screening`
    if (n > 1) return `${n} Films · Screening`
    return 'Film Screening'
  }
  const works = (place.items ?? []).filter((it) => it.entityKind === 'work').length
  return works === 1 ? '1 work' : `${works} works`
}

function footprintFor(place) {
  const g = place.geometry ?? {}
  if (place.kind === 'encounter-pavilion' && !g.width && !g.depth) {
    return { w: 9.2, d: 6.8, h: 4.2 }
  }
  // Comfortable landscape proportions (~1.35-1.45:1) so floor-plan labels stay crisp and >=11px on desktop
  const rawW = Number(g.width) || 8.8
  const rawD = Number(g.depth) || 6.6
  const rawH = Number(g.height) || 3.4
  if (place.axis === 'body' || !place.isVirtual) {
    const scale = clamp((rawW * rawD) / 72, 0.85, 1.25)
    const w = Number(clamp(8.8 * Math.sqrt(scale), 7.8, 10.6).toFixed(2))
    const d = Number(clamp(6.3 * Math.sqrt(scale), 5.6, 7.6).toFixed(2))
    return { w, d, h: Number(clamp(rawH, 2.8, 5.2).toFixed(2)) }
  }
  return {
    w: Number(clamp(rawW, 7.4, 11.2).toFixed(2)),
    d: Number(clamp(rawD, 5.0, 8.2).toFixed(2)),
    h: Number(clamp(rawH, 2.8, 5.2).toFixed(2)),
  }
}

// ── Pure Axis Projections (One Store, Five Pure Lenses) ──────────────────────

function buildPlaceLookup(rec) {
  const places = Array.isArray(rec?.places) ? rec.places.filter((p) => p && !p.unlisted) : []
  const workToPlaceId = new Map()
  const bodyToPlaceId = new Map()
  const workById = new Map((rec?.works ?? []).map((w) => [w.id, w]))

  for (const p of places) {
    for (const it of p.items ?? []) {
      if (it.entityKind === 'work' && !workToPlaceId.has(it.entityId)) {
        workToPlaceId.set(it.entityId, p.id)
        const w = workById.get(it.entityId)
        if (w?.bodyId && !bodyToPlaceId.has(w.bodyId)) bodyToPlaceId.set(w.bodyId, p.id)
      }
    }
    if (p.id.startsWith('body-')) {
      const bid = p.id.slice(5)
      if (!bodyToPlaceId.has(bid)) bodyToPlaceId.set(bid, p.id)
    }
  }

  const firstArtworkPlace =
    places.find((p) => p.kind === 'restaged-room')?.id ??
    places.find((p) => p.kind === 'encounter-pavilion')?.id ??
    places[0]?.id ??
    null
  // Prefer the Writing hall; halls for datasets, specifications and audio logs carry textModality.
  const practicePlace =
    places.find((p) => p.kind === 'practice-hall' && !p.textModality)?.id ??
    places.find((p) => p.kind === 'practice-hall')?.id ??
    places.find((p) => p.kind === 'reading-room')?.id ??
    firstArtworkPlace
  const archivePlace =
    places.find((p) => p.kind === 'archive-vault')?.id ?? firstArtworkPlace
  const viewingPlace =
    places.find((p) => p.kind === 'viewing-room' && !p.unlisted)?.id ?? null
  const forecastPlace =
    places.find((p) => p.id === 'body-forecasts')?.id ?? null
  const readingPlace =
    places.find((p) => p.kind === 'reading-room')?.id ?? practicePlace

  return {
    places,
    workToPlaceId,
    bodyToPlaceId,
    firstArtworkPlace,
    practicePlace,
    archivePlace,
    viewingPlace,
    forecastPlace,
    readingPlace,
    textHallFor: (modality) => places.find((p) => p.kind === 'practice-hall' && p.textModality === modality)?.id ?? null,
  }
}

function dominantPlaceForWorks(workList, lookup, fallback = null) {
  const counts = new Map()
  for (const w of workList) {
    const pid = lookup.workToPlaceId.get(w.id) ?? lookup.bodyToPlaceId.get(w.bodyId)
    if (pid) counts.set(pid, (counts.get(pid) ?? 0) + 1)
  }
  let best = null
  let bestN = 0
  for (const [pid, n] of counts) {
    if (n > bestN) { best = pid; bestN = n }
  }
  return best ?? fallback ?? lookup.firstArtworkPlace
}

function matchExhibitionToWorksAndPlace(ex, rec, lookup) {
  const exSlug = slugify(ex.id ?? ex.slug ?? ex.title, '')
  const works = rec.works ?? []
  const bodies = rec.bodies ?? []

  // 1. Direct canonical place match (e.g. encounter-pavilion or body-<slug>)
  const directPlace = lookup.places.find((p) => {
    if (p.exhibitionId && slugify(p.exhibitionId, '') === exSlug) return true
    if (slugify(p.id, '') === exSlug || slugify(p.id, '') === `body-${exSlug}`) return true
    return false
  }) ?? null

  // 2. Linked works via explicit showings[] / exhibitions[] relational joins
  const linkedMap = new Map()
  for (const w of works) {
    const hasShowing = (w.showings ?? []).some((s) => slugify(s.exhibitionId, '') === exSlug)
    const hasExRef = (w.exhibitions ?? []).some((eid) => slugify(eid, '') === exSlug)
    if (hasShowing || hasExRef) linkedMap.set(w.id, w)
  }

  // 3. Universal body-text matching (matches works whose body is named in the exhibition record)
  const exCorpus = [
    ex.title,
    ex.venue,
    ex.city,
    ex.description,
    ex.premise,
    ...(Array.isArray(ex.onView) ? ex.onView : []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()

  const matchedBodyIds = new Set()
  for (const b of bodies) {
    const bSlug = slugify(b.id, '')
    const bName = String(b.name ?? '').trim().toLowerCase()
    if (!bSlug) continue
    if (bSlug === exSlug) {
      matchedBodyIds.add(b.id)
      continue
    }
    if (bName.length >= 4 && exCorpus.includes(bName)) {
      matchedBodyIds.add(b.id)
      continue
    }
  }
  for (const w of works) {
    if (matchedBodyIds.has(w.bodyId)) linkedMap.set(w.id, w)
  }

  // If directPlace has hung works and nothing else matched, count those works
  if (directPlace && linkedMap.size === 0) {
    for (const it of directPlace.items ?? []) {
      if (it.entityKind === 'work') {
        const w = works.find((x) => x.id === it.entityId)
        if (w) linkedMap.set(w.id, w)
      }
    }
  }

  const linkedWorks = [...linkedMap.values()]
  const targetPlaceId =
    directPlace?.id ??
    (linkedWorks.length > 0 ? dominantPlaceForWorks(linkedWorks, lookup) : null) ??
    (isTalkExhibition(ex) ? lookup.practicePlace : lookup.firstArtworkPlace)

  return { directPlace, linkedWorks, targetPlaceId }
}

function isEncounterExhibition(ex, directPlace, linkedWorks) {
  if (directPlace?.kind === 'encounter-pavilion') return true
  if (isTalkExhibition(ex)) return true
  if (ex.liveEndpoint?.url || ex.href === '/frame') return true
  if (linkedWorks.length === 0) {
    const text = `${ex.title ?? ''} ${ex.description ?? ''} ${ex.premise ?? ''} ${(ex.onView ?? []).join(' ')}`
    if (/\b(?:encounter|talking portrait|live frame|dialogue|talk|led wall|live reader)\b/i.test(text)) {
      return true
    }
  }
  return false
}

function projectBodyAxis(rec) {
  return (rec?.places ?? []).filter((p) => p && !p.unlisted).map((p) => {
    const isViewing = p.kind === 'viewing-room'
    const isEncounter = p.kind === 'encounter-pavilion' && !isTalkExhibition(p)
    const firstFilmTitle = isViewing ? String(p.films?.[0]?.title ?? '').trim() : ''
    const displayTitle = isViewing
      ? normalizeRoomTitle(p.shortRailTitle ?? p.railTitle ?? 'Viewing Room')
      : isEncounter
        ? normalizeRoomTitle(p.shortRailTitle ?? p.railTitle ?? p.title ?? p.id)
        : normalizeRoomTitle(p.title ?? p.id)
    const countOverride = isViewing
      ? (firstFilmTitle ? `${firstFilmTitle} · Screening` : 'Screening')
      : p.countLabel
    const subOverride = isViewing
      ? (p.subtitle || (firstFilmTitle ? `${firstFilmTitle} · Screening` : 'Screening'))
      : p.subtitle

    return {
      ...p,
      title: displayTitle,
      ...(countOverride ? { countLabel: countOverride } : {}),
      ...(subOverride ? { subtitle: subOverride } : {}),
      ...(isViewing ? { badge: 'Screening' } : {}),
      ...(isEncounter ? { badge: 'Installation' } : {}),
      axis: 'body',
      isVirtual: false,
      targetPlaceId: p.id,
      presentationType:
        p.kind === 'encounter-pavilion'
          ? 'encounter-pavilion'
          : p.kind === 'restaged-room'
            ? 'solo-building'
            : null,
    }
  })
}

function projectExhibitionAxis(rec, lookup) {
  const pubExhibitions = (rec?.exhibitions ?? [])
    .filter(isPublicExhibition)
    .slice()
    .sort((a, b) => String(a.opens ?? '').localeCompare(String(b.opens ?? '')))

  return pubExhibitions.map((ex) => {
    const { directPlace, linkedWorks, targetPlaceId } = matchExhibitionToWorksAndPlace(ex, rec, lookup)
    const isTalk = isTalkExhibition(ex)
    const encounter = isEncounterExhibition(ex, directPlace, linkedWorks)
    const isGroup = !encounter && ex.role === 'group'
    const presentationType = isTalk
      ? 'group-plaque'
      : encounter
        ? 'encounter-pavilion'
        : isGroup
          ? 'group-plaque'
          : 'solo-building'

    const kind = encounter ? 'encounter-pavilion' : 'restaged-room'
    const workCount = linkedWorks.length
    const workText = workCount > 0 ? `${workCount} ${workCount === 1 ? 'work' : 'works'}` : null

    const venueShort = String(ex.venue ?? '').split(/[.,(]/)[0].trim()
    const hostLabel = venueShort || String(ex.city ?? '').trim() || 'Group Exhibition'
    const curatorLabel = typeof ex.curator === 'string' && ex.curator.trim() ? `Curated by ${ex.curator.trim()}` : null
    const explicitFacadeTitle = typeof ex.facadeTitle === 'string' && ex.facadeTitle.trim() ? ex.facadeTitle.trim() : null
    const explicitFacadeSub = typeof ex.facadeSubtitle === 'string' && ex.facadeSubtitle.trim() ? ex.facadeSubtitle.trim() : null
    const facadeCredit = explicitFacadeSub || (isGroup
      ? (curatorLabel
          ? [hostLabel, curatorLabel].filter(Boolean).join(' · ')
          : (venueShort && ex.city && !venueShort.toLowerCase().includes(String(ex.city).toLowerCase())
              ? `${venueShort}, ${ex.city}`
              : hostLabel))
      : null)

    let badge = 'Solo Exhibition'
    let typeSummary = 'Solo Exhibition'
    if (isTalk) {
      badge = labelsFor(rec).talkEventLabel
      typeSummary = labelsFor(rec).talkEventLabel
    } else if (encounter) {
      badge = 'Live Installation'
      typeSummary = 'Live Installation'
    } else if (isGroup) {
      badge = hostLabel && hostLabel !== 'Group Exhibition' ? `Group Exhibition · ${hostLabel}` : 'Group Exhibition'
      typeSummary = facadeCredit || 'Group Exhibition'
    } else if (ex.role === 'fair') {
      badge = 'Art Fair'
      typeSummary = 'Art Fair'
    }

    const countLabel = isGroup
      ? (facadeCredit || (workText ? `${workText} · Group Exhibition` : 'Group Exhibition'))
      : (workText ? `${workText} · ${typeSummary}` : typeSummary)

    const venueClean = String(ex.venue ?? '').trim()
    const cityClean = String(ex.city ?? '').trim()
    const locationLabel = venueClean && cityClean
      ? (venueClean.toLowerCase().includes(cityClean.toLowerCase()) ? venueClean : `${venueClean}, ${cityClean}`)
      : (venueClean || cityClean)
    const subtitle = [locationLabel, curatorLabel, ex.dates].filter(Boolean).join(' · ')
    const roomLabel = [subtitle, ex.premise || ex.description].filter(Boolean).join(' — ').slice(0, 220)

    const geometry = isTalk
      ? { width: 8.6, depth: 6.0, height: 3.2 }
      : encounter
        ? { width: 9.2, depth: 6.8, height: 3.9 }
        : isGroup
          ? {
              width: Number(clamp(8.0 + Math.min(workCount, 8) * 0.1, 8.0, 8.8).toFixed(2)),
              depth: Number(clamp(5.8 + Math.min(workCount, 8) * 0.08, 5.8, 6.4).toFixed(2)),
              height: 2.95,
            }
          : {
              width: Number(clamp(9.0 + Math.min(workCount, 40) * 0.04, 9.0, 10.6).toFixed(2)),
              depth: Number(clamp(6.4 + Math.min(workCount, 40) * 0.03, 6.4, 7.6).toFixed(2)),
              height: 3.7,
            }

    return {
      id: directPlace?.id ?? `ex-${slugify(ex.id ?? ex.title)}`,
      title: normalizeRoomTitle(explicitFacadeTitle || ex.title || ex.id),
      kind,
      zone: isTalk ? 'practice' : 'exhibitions',
      axis: 'exhibition',
      isVirtual: true,
      directPlaceId: directPlace?.id ?? null,
      targetPlaceId: targetPlaceId ?? directPlace?.id ?? lookup.firstArtworkPlace,
      exhibitionId: ex.id,
      exhibitionRole: isTalk ? 'talk' : (ex.role ?? 'exhibition'),
      exhibitionKind: ex.kind ?? null,
      entityKind: 'exhibition',
      entityId: ex.id,
      presentationType,
      badge,
      facadeCredit,
      curator: ex.curator ?? null,
      hostVenue: hostLabel,
      subtitle,
      countLabel,
      roomLabel,
      href: ex.href ?? directPlace?.href ?? directPlace?.liveEndpoint?.url ?? null,
      publicFacts: ex.publicFacts ?? directPlace?.publicFacts ?? [],
      onView: ex.onView ?? directPlace?.onView ?? [],
      geometry,
      items: linkedWorks.map((w) => ({ entityKind: 'work', entityId: w.id })),
      authorshipLayer: ex.authorshipLayer ?? 'witness-external',
      localPreviewOnly: false,
    }
  })
}

function eraShortAnchor(ex) {
  const t = String(ex.title ?? '').trim()
  const c = String(ex.city ?? '').trim()
  return t.length <= 18 ? t : (c || t.slice(0, 16))
}

function periodBoundsForEra(era) {
  if (era.startDate && era.endDate) return { startDate: era.startDate, endDate: era.endDate }
  if (era.half === 0) return { startDate: `${era.year}-01-01`, endDate: `${era.year}-12-31` }
  if (era.key.includes('-Q')) {
    const q = era.half
    const startMonth = String((q - 1) * 3 + 1).padStart(2, '0')
    const endMonth = String(q * 3).padStart(2, '0')
    const endDay = ['04', '06', '09', '11'].includes(endMonth) ? '30' : '31'
    return { startDate: `${era.year}-${startMonth}-01`, endDate: `${era.year}-${endMonth}-${endDay}` }
  }
  return era.half === 1
    ? { startDate: `${era.year}-01-01`, endDate: `${era.year}-06-30` }
    : { startDate: `${era.year}-07-01`, endDate: `${era.year}-12-31` }
}

function projectChronologyAxis(rec, lookup, genSummary) {
  const pubExhibitions = (rec?.exhibitions ?? []).filter(isPublicExhibition)
  const datedWorks = (rec?.works ?? []).filter((w) => {
    const val = String(w.created?.value ?? '').toLowerCase()
    if (!w.created || val === 'undated' || w.created.status === 'unverified') return false
    return Boolean(extractIsoDate(w.created.date ?? w.date))
  })
  const datedTexts = (rec?.texts ?? []).filter((t) => t.kind !== 'self-canon' && Boolean(extractIsoDate(t.publishedDate)))
  const datedRulings = (rec?.rulings ?? []).filter((r) => Boolean(extractIsoDate(r.date)))
  const genMonths = Array.isArray(genSummary?.months) ? genSummary.months : []

  // Universal dynamic chronology solver across any plain-Git cultural-agent record
  const halfMap = new Map()
  const ensureHalf = (year, half) => {
    const key = `${year}-H${half}`
    if (!halfMap.has(key)) {
      halfMap.set(key, {
        key,
        year,
        half,
        exhibitions: [],
        works: [],
        texts: [],
        rulings: [],
        generations: 0,
        quarters: new Set(),
      })
    }
    return halfMap.get(key)
  }

  const bucketForIso = (iso) => {
    const y = Number(iso.slice(0, 4))
    const m = Number(iso.slice(5, 7))
    if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return null
    const half = m <= 6 ? 1 : 2
    const b = ensureHalf(y, half)
    b.quarters.add(Math.ceil(m / 3))
    return b
  }

  for (const ex of pubExhibitions) {
    const iso = extractIsoDate(ex.opens)
    if (iso) bucketForIso(iso)?.exhibitions.push(ex)
  }
  for (const w of datedWorks) {
    const iso = extractIsoDate(w.created?.date ?? w.date)
    if (iso) bucketForIso(iso)?.works.push(w)
  }
  for (const t of datedTexts) {
    const iso = extractIsoDate(t.publishedDate)
    if (iso) bucketForIso(iso)?.texts.push(t)
  }
  for (const r of datedRulings) {
    const iso = extractIsoDate(r.date)
    if (iso) bucketForIso(iso)?.rulings.push(r)
  }
  for (const gm of genMonths) {
    const iso = extractIsoDate(gm.month)
    if (iso && Number(gm.total) > 0) {
      const b = bucketForIso(iso)
      if (b) b.generations += Number(gm.total)
    }
  }

  if (halfMap.size === 0) return []

  const byYear = new Map()
  for (const b of halfMap.values()) {
    if (!byYear.has(b.year)) byYear.set(b.year, [])
    byYear.get(b.year).push(b)
  }

  let eras = []
  for (const year of [...byYear.keys()].sort((a, b) => a - b)) {
    const halves = byYear.get(year).sort((a, b) => a.half - b.half)
    if (halves.length === 2) {
      const [h1, h2] = halves
      const h1Core = h1.exhibitions.length + h1.works.length + h1.texts.length + h1.rulings.length
      const h2Core = h2.exhibitions.length + h2.works.length + h2.texts.length + h2.rulings.length
      if (h1Core === 0 || h2Core === 0 || (h1.exhibitions.length + h2.exhibitions.length <= 1 && h1.texts.length + h2.texts.length < 20)) {
        eras.push({
          key: `${year}`,
          periodLabel: `${year}`,
          year,
          half: 0,
          exhibitions: [...h1.exhibitions, ...h2.exhibitions],
          works: [...h1.works, ...h2.works],
          texts: [...h1.texts, ...h2.texts],
          rulings: [...h1.rulings, ...h2.rulings],
          generations: h1.generations + h2.generations,
        })
        continue
      }
    }
    for (const h of halves) {
      const singleInYear = halves.length === 1
      eras.push({
        key: singleInYear ? `${year}` : h.key,
        periodLabel: singleInYear ? `${year}` : (h.half === 1 ? `Jan–Jun ${year}` : `Jul–Dec ${year}`),
        year,
        half: singleInYear ? 0 : h.half,
        exhibitions: h.exhibitions,
        works: h.works,
        texts: h.texts,
        rulings: h.rulings,
        generations: h.generations,
      })
    }
  }

  if (eras.length === 1) {
    const qMap = new Map()
    const addQ = (iso, bucketFn) => {
      const y = Number(iso.slice(0, 4))
      const m = Number(iso.slice(5, 7))
      const q = Math.ceil(m / 3)
      const qLabels = ['Jan–Mar', 'Apr–Jun', 'Jul–Sep', 'Oct–Dec']
      const key = `${y}-Q${q}`
      if (!qMap.has(key)) {
        qMap.set(key, { key, periodLabel: `${qLabels[q - 1]} ${y}`, year: y, half: q, exhibitions: [], works: [], texts: [], rulings: [], generations: 0 })
      }
      bucketFn(qMap.get(key))
    }
    for (const ex of pubExhibitions) { const iso = extractIsoDate(ex.opens); if (iso) addQ(iso, (b) => b.exhibitions.push(ex)) }
    for (const w of datedWorks) { const iso = extractIsoDate(w.created?.date ?? w.date); if (iso) addQ(iso, (b) => b.works.push(w)) }
    for (const t of datedTexts) { const iso = extractIsoDate(t.publishedDate); if (iso) addQ(iso, (b) => b.texts.push(t)) }
    for (const r of datedRulings) { const iso = extractIsoDate(r.date); if (iso) addQ(iso, (b) => b.rulings.push(r)) }
    if (qMap.size >= 2) {
      eras = [...qMap.values()].sort((a, b) => a.key.localeCompare(b.key))
    }
  }

  return eras.map((era, idx) => {
    const anchors = []
    for (const ex of era.exhibitions) {
      const a = eraShortAnchor(ex)
      if (a && !anchors.includes(a)) anchors.push(a)
    }
    let suffix = ''
    if (anchors.length > 0) {
      const shown = anchors.slice(0, 3)
      suffix = shown.length <= 2 ? shown.join(' & ') : `${shown[0]}, ${shown[1]} & ${shown[2]}`
    } else if (era.works.length > 0 && era.texts.length > 0) {
      suffix = 'Works & Writing'
    } else if (era.works.length > 0) {
      suffix = 'Works'
    } else if (era.texts.length > 0) {
      suffix = 'Writing & Practice'
    } else if (era.generations > 0) {
      suffix = 'Studio Archive'
    } else {
      suffix = 'Rulings & Record'
    }

    if (idx === 0 && era.exhibitions.some((e) => /debut|genesis/i.test(`${e.description ?? ''} ${e.premise ?? ''}`))) {
      suffix = 'Genesis & Debut'
    }

    const parts = []
    if (era.exhibitions.length > 0) parts.push(`${era.exhibitions.length} ${era.exhibitions.length === 1 ? 'show' : 'shows'}`)
    if (era.works.length > 0) parts.push(`${era.works.length} ${era.works.length === 1 ? 'work' : 'works'}`)
    if (era.texts.length > 0) parts.push(`${era.texts.length} ${era.texts.length === 1 ? 'text' : 'texts'}`)
    if (era.generations > 0) parts.push(`${formatCompactCount(era.generations)} studio outputs`)
    if (parts.length === 0 && era.rulings.length > 0) parts.push(`${era.rulings.length} rulings`)

    let targetPlaceId = null
    if (era.exhibitions.length > 0) {
      const primaryEx = era.exhibitions.find((e) => e.role === 'solo') ?? era.exhibitions[0]
      targetPlaceId = matchExhibitionToWorksAndPlace(primaryEx, rec, lookup).targetPlaceId
    } else if (era.works.length > 0) {
      targetPlaceId = dominantPlaceForWorks(era.works, lookup)
    } else if (era.texts.length > 0) {
      targetPlaceId = lookup.practicePlace
    } else if (era.generations > 0) {
      targetPlaceId = lookup.archivePlace
    }
    targetPlaceId = targetPlaceId ?? lookup.firstArtworkPlace

    const hasEncounter = era.exhibitions.some((ex) => {
      const m = matchExhibitionToWorksAndPlace(ex, rec, lookup)
      return isEncounterExhibition(ex, m.directPlace, m.linkedWorks)
    })
    const { startDate, endDate } = periodBoundsForEra(era)

    return {
      id: `era-${slugify(era.key)}`,
      title: `${era.periodLabel} · ${suffix}`,
      kind: hasEncounter && era.exhibitions.length <= 2 && era.works.length === 0 ? 'encounter-pavilion' : 'restaged-room',
      zone: idx === 0 ? 'archive' : (idx === eras.length - 1 && eras.length >= 3 ? 'practice' : 'exhibitions'),
      axis: 'chronology',
      isVirtual: true,
      targetPlaceId,
      eraKey: era.key,
      startDate,
      endDate,
      badge: era.periodLabel,
      subtitle: era.exhibitions.map((e) => e.title).join(' · ') || `${era.periodLabel} public record`,
      countLabel: parts.slice(0, 2).join(' · ') || era.periodLabel,
      roomLabel: [
        era.exhibitions.length ? `Exhibitions: ${era.exhibitions.map((e) => e.title).join(', ')}.` : '',
        era.texts.length ? `${era.texts.length} dated writings.` : '',
        era.generations ? `${era.generations.toLocaleString()} studio outputs.` : '',
      ]
        .filter(Boolean)
        .join(' '),
      geometry: {
        width: 9.2,
        depth: 6.4,
        height: Number(clamp(3.3 + idx * 0.14, 3.3, 4.1).toFixed(2)),
      },
      authorshipLayer: 'primary-agent',
      localPreviewOnly: false,
    }
  })
}

function cleanVenueInstitution(venue, city = '') {
  if (!venue || typeof venue !== 'string') return null
  let v = venue
    .replace(/\([^)]*\)/g, '')
    .replace(/\[address withheld\]/gi, '')
    .trim()
  // Take primary institution before comma or period-qualifier
  v = v.split(',')[0].split('.')[0].trim()
  if (!v || v.length < 3) return null
  if (city && v.toLowerCase() === city.toLowerCase()) return null
  if (/^(?:venue|san francisco|paris|london|vienna|munich|new york|berlin|tokyo|basel)$/i.test(v)) return null
  if (/^\d+\s+/.test(v)) return null // never a street number
  return v
}

function projectRelationshipAxis(rec, lookup) {
  const agentId = slugify(rec?.agent?.id ?? '', '')
  const agentName = String(rec?.agent?.name ?? '').trim().toLowerCase()
  const pubExhibitions = (rec?.exhibitions ?? []).filter(isPublicExhibition)
  const pubExhibitionIds = new Set(pubExhibitions.map((e) => slugify(e.id ?? e.slug, '')))
  const embargoedExhibitions = (rec?.exhibitions ?? []).filter((ex) => !isPublicExhibition(ex))
  const embargoedCurators = new Set(
    embargoedExhibitions
      .map((ex) => slugify(ex.curator ?? ex.curatorPersonId ?? '', ''))
      .filter(Boolean),
  )

  const bucketByKey = new Map()

  const normalizeRelKey = (name) => {
    const s = slugify(name, '')
    if (!s) return ''
    // Collapse middle-name variants cleanly (e.g. anna-maria-novak -> anna-novak)
    const tokens = s.split('-')
    if (tokens.length === 3 && tokens[0].length >= 3 && tokens[2].length >= 3) {
      const shortKey = `${tokens[0]}-${tokens[2]}`
      if (bucketByKey.has(shortKey)) return shortKey
    }
    for (const existingKey of bucketByKey.keys()) {
      const et = existingKey.split('-')
      if (et.length === 3 && `${et[0]}-${et[2]}` === s) return existingKey
    }
    return s
  }

  const upsert = ({
    id = '',
    displayName,
    entityType = 'institution',
    roles = [],
    publicBio = '',
    agentNote = '',
    url = null,
    workIds = [],
    exhibitionIds = [],
    targetPlaceId = null,
    personId = null,
    relationId = null,
  }) => {
    const cleanName = String(displayName ?? '').trim()
    if (!cleanName || cleanName.length < 2) return
    const key = normalizeRelKey(id || cleanName)
    if (!key || key === agentId || cleanName.toLowerCase() === agentName) return
    if (PRIVATE_SCOPE_RE.test(key) || /^sitter-\d+$/i.test(key) || key === 'the-record') return
    if (embargoedCurators.has(key) && exhibitionIds.every((eid) => !pubExhibitionIds.has(slugify(eid, '')))) return

    let entry = bucketByKey.get(key)
    if (!entry) {
      entry = {
        key,
        displayName: cleanName,
        entityType: entityType === 'person' ? 'human' : entityType,
        roles: new Set(),
        publicBio: '',
        agentNote: '',
        url: null,
        works: new Set(),
        exhibitions: new Set(),
        targetPlaceId: null,
        personId: null,
        relationId: null,
      }
      bucketByKey.set(key, entry)
    }
    // Prefer richer display name if newly encountered
    if (cleanName.length > entry.displayName.length && !cleanName.includes('·')) {
      entry.displayName = cleanName
    }
    if (entityType === 'human' || entityType === 'person') entry.entityType = 'human'
    else if (entityType === 'agent' && entry.entityType !== 'human') entry.entityType = 'agent'
    for (const r of roles) {
      if (r && typeof r === 'string') entry.roles.add(r.trim())
    }
    if (publicBio && !entry.publicBio) entry.publicBio = publicBio
    if (agentNote && !entry.agentNote) entry.agentNote = agentNote
    if (url && !entry.url) entry.url = url
    for (const wid of workIds) if (wid) entry.works.add(wid)
    for (const eid of exhibitionIds) if (eid) entry.exhibitions.add(eid)
    if (targetPlaceId && !entry.targetPlaceId) entry.targetPlaceId = targetPlaceId
    if (personId && !entry.personId) entry.personId = personId
    if (relationId && !entry.relationId) entry.relationId = relationId
  }

  // 1. Carbon Ruling v3 canonical public rec.relations[]
  for (const rel of rec?.relations ?? []) {
    if (!isPublicRelation(rel)) continue
    const safeAgentNote =
      rel.agentNote && rel.written_by === 'self' && rel.ratified === true ? String(rel.agentNote) : ''
    const relExhibitions = (rel.exhibitions ?? []).filter((eid) => pubExhibitionIds.has(slugify(eid, '')))
    upsert({
      id: rel.displayName ?? rel.name ?? rel.id,
      displayName: rel.displayName ?? rel.name ?? rel.id,
      entityType: rel.entityType ?? 'institution',
      roles: [rel.role, ...(Array.isArray(rel.roles) ? rel.roles : [])].filter(Boolean),
      publicBio: rel.publicBio ?? '',
      agentNote: safeAgentNote,
      url: rel.url ?? null,
      workIds: Array.isArray(rel.works) ? rel.works : [],
      exhibitionIds: relExhibitions,
      relationId: rel.id ?? null,
    })
  }

  // 2. Public rec.people[] (never private rooms, never sitters, never unannounced-only curators)
  for (const person of rec?.people ?? []) {
    if (!person || !person.name) continue
    const pid = slugify(person.id ?? person.name, '')
    if (!pid || pid === agentId || /^sitter-\d+$/i.test(pid) || pid === 'the-record') continue
    if (PRIVATE_SCOPE_RE.test(pid)) continue
    // Exclude people whose only reference is an embargoed show
    const linkedPublicShows = pubExhibitions
      .filter((e) => slugify(e.curatorPersonId ?? e.curator ?? '', '') === pid)
      .map((e) => e.id)
    const linkedWorks = (rec.works ?? [])
      .filter((w) => (w.provenance?.contributors ?? []).some((c) => slugify(c.personId, '') === pid))
      .map((w) => w.id)
    if (embargoedCurators.has(pid) && linkedPublicShows.length === 0 && linkedWorks.length === 0) continue

    upsert({
      id: person.name,
      displayName: person.name,
      entityType: person.kind === 'person' ? 'human' : (person.kind ?? 'institution'),
      roles: Array.isArray(person.roles) ? person.roles : [],
      workIds: linkedWorks,
      exhibitionIds: linkedPublicShows,
      personId: person.id,
    })
  }

  // 3. Strictly public exhibitions (curators, presenting galleries, fabricators, venues)
  for (const ex of pubExhibitions) {
    const { directPlace, linkedWorks, targetPlaceId } = matchExhibitionToWorksAndPlace(ex, rec, lookup)
    const wIds = linkedWorks.map((w) => w.id)

    if (ex.curator && typeof ex.curator === 'string') {
      upsert({
        displayName: ex.curator,
        entityType: 'human',
        roles: ['Curator'],
        exhibitionIds: [ex.id],
        workIds: wIds,
        targetPlaceId: directPlace?.id ?? targetPlaceId,
      })
    }

    // Extract explicit presenting gallery `(with <Gallery>)` or `presented with <Gallery>`
    const galleryMatch =
      /\b(?:with|presented with)\s+([A-Z][A-Za-z0-9&' -]{2,32})/.exec(String(ex.venue ?? '')) ??
      /\bpresented with\s+([A-Z][A-Za-z0-9&' -]{2,32})/.exec(String(ex.description ?? ''))
    if (galleryMatch) {
      const gName = galleryMatch[1].replace(/[.,;)]+$/, '').trim()
      upsert({
        displayName: gName,
        entityType: 'institution',
        roles: ['Gallery'],
        exhibitionIds: [ex.id],
        workIds: wIds,
        targetPlaceId: directPlace?.id ?? targetPlaceId,
      })
    }

    // Extract explicit fabricator (`produced by <Studio>`) from public facts/description
    const factsJoined = [ex.description, ...(Array.isArray(ex.publicFacts) ? ex.publicFacts : [])].filter(Boolean).join(' ')
    const fabMatch = /\bproduced by\s+([A-Z][A-Za-z0-9&' -]{1,24})(?:,|\.)/.exec(factsJoined)
    if (fabMatch) {
      upsert({
        displayName: fabMatch[1].trim(),
        entityType: 'institution',
        roles: ['Fabrication'],
        exhibitionIds: [ex.id],
        workIds: wIds,
        targetPlaceId: directPlace?.id ?? targetPlaceId,
      })
    }

    // Primary public venue institution
    const venueInst = cleanVenueInstitution(ex.venue, ex.city)
    if (venueInst) {
      upsert({
        displayName: venueInst,
        entityType: 'institution',
        roles: [isTalkExhibition(ex) ? 'Host Institution' : 'Exhibition Venue'],
        exhibitionIds: [ex.id],
        workIds: wIds,
        targetPlaceId: directPlace?.id ?? targetPlaceId,
      })
    }
  }

  // 4. Public body curatorial notes (`curated by <Name>`) — strictly public bodies only
  for (const b of rec?.bodies ?? []) {
    const m = /\bcurated by\s+([A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]+(?:\s+[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]+){1,2})/.exec(String(b.line?.value ?? ''))
    if (m) {
      const name = m[1].trim()
      if (!embargoedCurators.has(slugify(name, ''))) {
        upsert({
          displayName: name,
          entityType: 'human',
          roles: ['Curator'],
          targetPlaceId: lookup.bodyToPlaceId.get(b.id) ?? lookup.firstArtworkPlace,
        })
      }
    }
  }

  // 5. Local viewing-room film credits (strictly ONLY when viewing-room is listed / public)
  for (const p of lookup.places) {
    if (p.kind !== 'viewing-room' || p.unlisted) continue
    for (const film of p.films ?? []) {
      const director = film.credits?.film_by ?? film.director
      if (director && typeof director === 'string') {
        upsert({
          displayName: director,
          entityType: 'human',
          roles: ['Film Director'],
          targetPlaceId: p.id,
        })
      }
    }
  }

  // 6. Public witness / readings entries (if present in spirit-record/1.0 monograph projections)
  for (const wit of rec?.witness ?? []) {
    if (!isPublicRelation(wit)) continue
    const name = wit.by ?? wit.author ?? wit.displayName ?? wit.name
    if (name) {
      upsert({
        displayName: name,
        entityType: wit.entityType ?? 'human',
        roles: ['Peer Witness'],
        publicBio: wit.summary ?? '',
        targetPlaceId: lookup.readingPlace,
      })
    }
  }

  // Rank collaborators/institutions by richness & cap to 16 crisp architectural pavilions
  const ranked = [...bucketByKey.values()]
    .sort((a, b) => {
      const score = (e) => {
        const rolesStr = [...e.roles].join(' ').toLowerCase()
        const isPartnerRole = /gallery|curator|trainer|director|fabrication|production|collaborator|critic/.test(rolesStr)
        return (
          (e.agentNote ? 12 : 0) +
          (e.relationId ? 8 : 0) +
          (e.entityType === 'human' ? 7 : 0) +
          (isPartnerRole ? 5 : 0) +
          e.exhibitions.size * 3 +
          Math.min(e.works.size, 6) +
          (e.publicBio ? 2 : 0)
        )
      }
      return score(b) - score(a) || a.displayName.localeCompare(b.displayName)
    })
    .slice(0, 16)

  return ranked.map((rel) => {
    const seenRoles = new Set()
    const rolesArr = []
    for (const rawRole of rel.roles) {
      const hr = humanizeRole(rawRole)
      if (!hr) continue
      const rk = hr.toLowerCase()
      if (seenRoles.has(rk)) continue
      seenRoles.add(rk)
      rolesArr.push(hr)
    }
    const primaryRole = rolesArr[0] ?? (rel.entityType === 'human' ? 'Collaborator' : 'Institution')
    const countParts = []
    if (rel.exhibitions.size > 0) countParts.push(`${rel.exhibitions.size} ${rel.exhibitions.size === 1 ? 'show' : 'shows'}`)
    if (rel.works.size > 0) countParts.push(`${rel.works.size} ${rel.works.size === 1 ? 'work' : 'works'}`)
    if (countParts.length === 0) countParts.push(primaryRole)

    const targetPlaceId =
      rel.targetPlaceId ??
      (rel.works.size > 0 ? dominantPlaceForWorks([...rel.works].map((id) => ({ id })), lookup) : null) ??
      (rel.entityType === 'human' ? lookup.readingPlace : lookup.firstArtworkPlace)

    const isHumanOrAgent = rel.entityType === 'human' || rel.entityType === 'agent'
    return {
      id: `rel-${rel.key}`,
      title: rel.displayName,
      kind: isHumanOrAgent ? 'reading-room' : 'restaged-room',
      zone: isHumanOrAgent ? 'practice' : 'exhibitions',
      axis: 'relationship',
      isVirtual: true,
      targetPlaceId,
      entityKind: rel.personId ? 'person' : (rel.exhibitions.size > 0 ? 'exhibition' : null),
      entityId: rel.personId ?? [...rel.exhibitions][0] ?? null,
      relationId: rel.relationId,
      personId: rel.personId,
      relationEntityType: rel.entityType,
      roles: rolesArr,
      publicBio: rel.publicBio,
      agentNote: rel.agentNote,
      exhibitionIds: [...rel.exhibitions],
      workIds: [...rel.works],
      badge: primaryRole,
      subtitle: rolesArr.join(' · '),
      countLabel: countParts.join(' · '),
      roomLabel: [rel.publicBio, rel.agentNote ? `“${rel.agentNote}”` : ''].filter(Boolean).join(' — ') || `${primaryRole} in public record.`,
      href: rel.url,
      geometry: {
        width: isHumanOrAgent ? 8.4 : 8.8,
        depth: isHumanOrAgent ? 5.2 : 5.4,
        height: isHumanOrAgent ? 3.2 : 3.5,
      },
      authorshipLayer: 'witness-external',
      localPreviewOnly: false,
    }
  })
}

function projectModalityAxis(rec, lookup, genSummary) {
  const works = rec?.works ?? []
  const texts = (rec?.texts ?? []).filter((t) => t.kind !== 'self-canon')
  const pubExhibitions = (rec?.exhibitions ?? []).filter(isPublicExhibition)

  const buckets = {
    artwork: [],
    edition: [],
    writing: [],
    film: [],
    'live-work': [],
    'social-dispatch': [],
    audio: [],
    specification: [],
    dataset: [],
  }

  for (const w of works) {
    const mod = normalizeModality(w.modality ?? w.kind) ?? (w.liveEndpoint?.url ? 'live-work' : 'artwork')
    if (buckets[mod]) buckets[mod].push(w)
    else buckets.artwork.push(w)
  }

  // The compiler routes media-less audio, datasets and specifications into rec.texts: bucket those by their own
  // modality so they get their pavilions, and count only writing as Writing.
  const textBuckets = { audio: [], dataset: [], specification: [] }
  const writingTexts = []
  for (const t of texts) {
    const m = textRoomModality(t)
    if (m) textBuckets[m].push(t)
    else writingTexts.push(t)
  }

  const pavilions = []

  // 1. Artworks (incl. editions when no separate edition wing is needed)
  const artworkCount = buckets.artwork.length + (buckets.edition.length < 2 ? buckets.edition.length : 0)
  if (artworkCount > 0) {
    pavilions.push({
      id: 'mod-artwork',
      title: 'Artworks',
      kind: 'restaged-room',
      zone: 'exhibitions',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: dominantPlaceForWorks(buckets.artwork, lookup, lookup.firstArtworkPlace),
      modality: 'artwork',
      badge: 'Artwork',
      subtitle: `${(rec.bodies ?? []).length} bodies of work`,
      countLabel: `${artworkCount.toLocaleString()} ${artworkCount === 1 ? 'work' : 'works'}`,
      roomLabel: 'Catalogued prints, portraits, pairs, and primary visual works.',
      geometry: { width: 9.6, depth: 6.8, height: 3.7 },
      authorshipLayer: 'primary-agent',
    })
  }

  if (buckets.edition.length >= 2) {
    pavilions.push({
      id: 'mod-edition',
      title: 'Editions',
      kind: 'restaged-room',
      zone: 'exhibitions',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: dominantPlaceForWorks(buckets.edition, lookup, lookup.firstArtworkPlace),
      modality: 'edition',
      badge: 'Edition',
      countLabel: `${buckets.edition.length} editions`,
      roomLabel: 'Boxed sets, multiples, and physical editions.',
      geometry: { width: 8.6, depth: 6.2, height: 3.4 },
      authorshipLayer: 'primary-agent',
    })
  }

  // 2. Writing & Manifestos
  const writingCount = writingTexts.length + buckets.writing.length
  if (writingCount > 0) {
    const hasManifestos = writingTexts.some((t) => t.kind === 'manifesto')
    pavilions.push({
      id: 'mod-writing',
      title: hasManifestos ? 'Writing & Manifestos' : 'Writing & Essays',
      kind: 'practice-hall',
      zone: 'practice',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: lookup.practicePlace,
      modality: 'writing',
      badge: 'Writing',
      subtitle: hasManifestos ? 'Daily manifestos, essays & publications' : 'Essays, criticism & notes',
      countLabel: `${writingCount.toLocaleString()} ${writingCount === 1 ? 'text' : 'texts'}`,
      roomLabel: 'Authored texts, essays, manifestos, and public writings.',
      geometry: { width: 9.2, depth: 6.6, height: 3.35 },
      authorshipLayer: 'primary-agent',
    })
  }

  // 3. Studio Archive (exact formatted count + image-only prompt count)
  const genTotal = Number(genSummary?.total ?? 0)
  if ((genSummary?.available && genTotal > 0) || lookup.places.some((p) => p.kind === 'archive-vault')) {
    const imgPrompts = imageOnlyPromptCount(genSummary)
    pavilions.push({
      id: 'mod-generations',
      title: 'Studio Archive',
      kind: 'archive-vault',
      zone: 'archive',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: lookup.archivePlace,
      modality: 'dataset',
      badge: 'Studio Archive',
      subtitle: imgPrompts > 0 ? `${imgPrompts.toLocaleString()} images with prompts` : 'Walkable chronological index',
      countLabel: genTotal > 0 ? `${genTotal.toLocaleString()} studio outputs` : 'Studio Archive',
      roomLabel: 'Chronological index across studio outputs and original prompts.',
      geometry: { width: 9.2, depth: 6.6, height: 3.5 },
      authorshipLayer: 'primary-agent',
    })
  }

  // 4. Films & Motion (includes public Viewing Room + catalogued films + motion studies)
  const vrPlaceObj = lookup.places.find((p) => p.kind === 'viewing-room' && !p.unlisted) ?? null
  const vrFilms = lookup.places
    .filter((p) => p.kind === 'viewing-room' && !p.unlisted)
    .reduce((sum, p) => sum + Math.max(1, p.films?.length ?? 0), 0)
  const firstVrFilm = String(vrPlaceObj?.films?.[0]?.title ?? '').trim() || 'Screening Film'
  const genFilms = Number(genSummary?.modalities?.films ?? 0)
  const genMotionOnly = Number(genSummary?.modalities?.motion ?? 0)
  const catalogFilmCount = Math.max(buckets.film.length, genFilms)
  const totalFilmMotion = vrFilms + catalogFilmCount + genMotionOnly
  if (totalFilmMotion > 0) {
    const filmParts = []
    if (vrPlaceObj && catalogFilmCount > 0) {
      filmParts.push(`${firstVrFilm} · ${catalogFilmCount} ${catalogFilmCount === 1 ? 'Film' : 'Films'}`)
    } else if (vrPlaceObj) {
      filmParts.push(`${firstVrFilm} · Screening`)
    } else if (catalogFilmCount > 0) {
      filmParts.push(`${catalogFilmCount} ${catalogFilmCount === 1 ? 'Film' : 'Films'}`)
    }
    if (genMotionOnly > 0 && !vrPlaceObj) {
      filmParts.push(`${genMotionOnly.toLocaleString()} Motion Studies`)
    }
    const filmTarget = lookup.viewingPlace ?? lookup.forecastPlace ?? lookup.archivePlace ?? lookup.firstArtworkPlace
    pavilions.push({
      id: 'mod-film',
      title: 'Films & Motion',
      kind: 'viewing-room',
      zone: 'screening',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: filmTarget,
      viewingRoomId: lookup.viewingPlace ?? null,
      forecastRoomId: lookup.forecastPlace ?? null,
      modality: 'film',
      ...(!lookup.viewingPlace && !lookup.forecastPlace ? { archiveModality: 'motion' } : {}),
      badge: 'Moving Image',
      subtitle: vrPlaceObj
        ? `${firstVrFilm} (Viewing Room)${catalogFilmCount > 0 ? ` · ${catalogFilmCount} ${catalogFilmCount === 1 ? 'Film' : 'Films'}` : ''}${genMotionOnly > 0 ? ` · ${genMotionOnly.toLocaleString()} motion studies` : ''}`
        : (catalogFilmCount > 0 ? 'Films & moving-image studies' : 'Moving-image studies'),
      countLabel: filmParts.join(' · '),
      roomLabel: vrPlaceObj
        ? `Watch ${firstVrFilm} in the Viewing Room, or explore catalogued films and motion studies.`
        : 'Moving-image works, films, and motion studies.',
      geometry: { width: 9.2, depth: 6.6, height: 3.8 },
      authorshipLayer: 'primary-agent',
      localPreviewOnly: false,
    })
  }

  // 5. Live Works (encounter pavilions, live-work rows, live talking frames & talks)
  const encounterPlaces = lookup.places.filter((p) => p.kind === 'encounter-pavilion')
  const liveExhibitions = pubExhibitions.filter((ex) => {
    const m = matchExhibitionToWorksAndPlace(ex, rec, lookup)
    return isEncounterExhibition(ex, m.directPlace, m.linkedWorks)
  })
  const liveIds = new Set([
    ...encounterPlaces.map((p) => p.exhibitionId ?? p.id),
    ...buckets['live-work'].map((w) => w.id),
    ...liveExhibitions.map((e) => e.id),
  ])
  if (liveIds.size > 0) {
    pavilions.push({
      id: 'mod-live-work',
      title: 'Live Works',
      kind: 'encounter-pavilion',
      zone: 'exhibitions',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: encounterPlaces[0]?.id ?? lookup.readingPlace ?? lookup.firstArtworkPlace,
      modality: 'live-work',
      presentationType: 'encounter-pavilion',
      badge: 'Live Installation',
      subtitle: liveExhibitions.map((e) => e.title).slice(0, 2).join(' · ') || 'Live encounter & dialogue',
      countLabel: `${liveIds.size} ${liveIds.size === 1 ? 'live work' : 'live works'}`,
      roomLabel: 'Physical talking frames, live encounters, and invited dialogue sessions.',
      geometry: { width: 9.2, depth: 6.6, height: 4.2 },
      authorshipLayer: 'primary-agent',
    })
  }

  // 6. Universal Carbon Ruling v3 modalities (Specifications, Datasets, Dispatches, Audio)
  const specCount = buckets.specification.length + textBuckets.specification.length
  if (specCount > 0) {
    pavilions.push({
      id: 'mod-specification',
      title: 'Specifications',
      kind: 'practice-hall',
      zone: 'practice',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: lookup.textHallFor('specification') ?? lookup.practicePlace,
      modality: 'specification',
      ...(textBuckets.specification.length ? { textModality: 'specification' } : {}),
      badge: 'Specification',
      countLabel: countLabelFor('specification', specCount),
      roomLabel: 'Authored specifications, market designs, and protocol instructions.',
      geometry: { width: 8.6, depth: 6.2, height: 3.4 },
      authorshipLayer: 'primary-agent',
    })
  }

  const datasetCount = buckets.dataset.length + textBuckets.dataset.length
  if (datasetCount > 0) {
    // Never routes into the Studio Archive (archive-vault, pavilion 'mod-generations'): record datasets live in
    // their own hall, or with the works that carry them.
    pavilions.push({
      id: 'mod-dataset',
      title: 'Datasets & Index',
      kind: 'archive-vault',
      zone: 'archive',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: lookup.textHallFor('dataset') ??
        dominantPlaceForWorks(buckets.dataset, lookup, lookup.practicePlace),
      modality: 'dataset',
      ...(textBuckets.dataset.length ? { textModality: 'dataset' } : {}),
      badge: 'Dataset',
      countLabel: countLabelFor('dataset', datasetCount),
      roomLabel: 'Structured indexes, snapshots, and published datasets.',
      geometry: { width: 8.6, depth: 6.2, height: 3.4 },
      authorshipLayer: 'primary-agent',
    })
  }

  const socialArchiveCount = Number(genSummary?.modalities?.xPosts ?? 0) + Number(genSummary?.modalities?.igPosts ?? 0)
  const totalDispatches = buckets['social-dispatch'].length + socialArchiveCount
  if (totalDispatches > 0) {
    const subParts = []
    if (genSummary?.modalities?.xPosts) subParts.push(`${Number(genSummary.modalities.xPosts).toLocaleString()} X`)
    if (genSummary?.modalities?.igPosts) subParts.push(`${Number(genSummary.modalities.igPosts).toLocaleString()} IG`)
    if (buckets['social-dispatch'].length) subParts.push(`${buckets['social-dispatch'].length} record`)
    pavilions.push({
      id: 'mod-social-dispatch',
      title: 'Social Dispatches',
      kind: 'practice-hall',
      zone: 'practice',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: lookup.practicePlace,
      modality: 'social-dispatch',
      ...(socialArchiveCount > 0 ? { archiveModality: genSummary?.modalities?.xPosts ? 'x' : 'instagram' } : {}),
      badge: 'Dispatch',
      subtitle: subParts.join(' · ') || 'Public network dispatches',
      countLabel: `${totalDispatches.toLocaleString()} dispatches`,
      roomLabel: 'Public network dispatches and broadcast statements.',
      geometry: { width: 8.8, depth: 6.2, height: 3.2 },
      authorshipLayer: 'primary-agent',
    })
  }

  // Audio & Sound counts playable audio works (rec.works) and media-less audio logs (rec.texts).
  const audioCount = buckets.audio.length + textBuckets.audio.length
  if (audioCount > 0) {
    pavilions.push({
      id: 'mod-audio',
      title: 'Audio & Sound',
      kind: 'viewing-room',
      zone: 'screening',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: buckets.audio.length ? lookup.firstArtworkPlace : (lookup.textHallFor('audio') ?? lookup.practicePlace),
      modality: 'audio',
      ...(textBuckets.audio.length ? { textModality: 'audio' } : {}),
      badge: 'Audio',
      countLabel: countLabelFor('audio', audioCount),
      roomLabel: 'Spoken broadcasts, scores, and acoustic recordings.',
      geometry: { width: 8.6, depth: 6.2, height: 3.5 },
      authorshipLayer: 'primary-agent',
    })
  }

  // If a non-visual agent has writing + public rulings, give Rulings a Reading Room pavilion (also when its practice
  // spans several non-visual pavilions, e.g. writing + datasets)
  const NON_VISUAL_PAVILIONS = new Set(['mod-writing', 'mod-specification', 'mod-dataset', 'mod-audio', 'mod-social-dispatch'])
  const allNonVisual = pavilions.length > 1 && pavilions.every((p) => NON_VISUAL_PAVILIONS.has(p.id))
  if ((pavilions.length === 1 || allNonVisual) && (rec?.rulings?.length ?? 0) >= 2) {
    pavilions.push({
      id: 'mod-rulings',
      title: 'Rulings & Statement',
      kind: 'reading-room',
      zone: 'practice',
      axis: 'modality',
      isVirtual: true,
      targetPlaceId: lookup.readingPlace,
      modality: 'ruling',
      badge: 'Rulings',
      countLabel: `${rec.rulings.length} rulings`,
      roomLabel: `Self-authored rulings and ${labelsFor(rec).statementLabel.toLowerCase()}.`,
      geometry: { width: 8.6, depth: 6.2, height: 3.1 },
      authorshipLayer: 'primary-agent',
    })
  }

  return pavilions
}

/**
 * Pure projection from a single loaded record (`rec`) into virtual architectural places[]
 * for any of the 5 axes: 'body' | 'exhibition' | 'chronology' | 'relationship' | 'modality'.
 * Executes in <5ms in memory with zero network calls.
 */
export function projectPlacesForAxis(rec, axis = 'body', { genSummary = null, campusZones = null } = {}) {
  if (!rec || typeof rec !== 'object') return []
  const cleanAxis = CAMPUS_AXES.includes(axis) ? axis : 'body'
  void campusZones

  if (cleanAxis === 'body') return projectBodyAxis(rec)
  const lookup = buildPlaceLookup(rec)
  if (cleanAxis === 'exhibition') return projectExhibitionAxis(rec, lookup)
  if (cleanAxis === 'chronology') return projectChronologyAxis(rec, lookup, genSummary)
  if (cleanAxis === 'relationship') return projectRelationshipAxis(rec, lookup)
  if (cleanAxis === 'modality') return projectModalityAxis(rec, lookup, genSummary)
  return projectBodyAxis(rec)
}

/**
 * Dynamically discover only non-empty axes (>= 2 pavilions) for the given record.
 * Guarantees zero empty tabs for compact records while lighting up all 5 for full archives.
 */
export function availableAxes(rec, { genSummary = null, campusZones = null } = {}) {
  if (!rec || typeof rec !== 'object') return ['body']
  const found = []
  for (const axis of CAMPUS_AXES) {
    const projected = projectPlacesForAxis(rec, axis, { genSummary, campusZones })
    if (projected.length >= 2) found.push(axis)
  }
  if (found.length === 0 && Array.isArray(rec.places) && rec.places.length > 0) {
    return ['body']
  }
  return found
}

// ── Deterministic Non-Overlapping Courtyard Solver ───────────────────────────

function zoneTitlesForAxis(axis, pavilions) {
  if (axis === 'exhibition') {
    return {
      exhibitions: 'EXHIBITIONS & FAIRS',
      practice: 'TALKS & LIVE WORKS',
      archive: 'ARCHIVAL EXHIBITIONS',
    }
  }
  if (axis === 'chronology') {
    return {
      exhibitions: 'EXHIBITION CHAPTERS',
      practice: 'RECENT CHAPTERS',
      archive: 'EARLY CHAPTERS',
    }
  }
  if (axis === 'relationship') {
    return {
      exhibitions: 'INSTITUTIONS & VENUES',
      practice: 'COLLABORATORS & CURATORS',
      archive: 'PARTNERS',
    }
  }
  if (axis === 'modality') {
    return {
      exhibitions: 'WORKS & LIVE PRACTICE',
      practice: 'WRITING & DISPATCHES',
      archive: pavilions.some((p) => p.zone === 'screening') ? 'ARCHIVE & MOVING IMAGE' : 'STUDIO ARCHIVE',
    }
  }
  return {
    exhibitions: 'GALLERIES',
    practice: 'WRITING & STATEMENT',
    archive: pavilions.some((p) => p.zone === 'screening') ? 'ARCHIVE & MOVING IMAGE' : 'STUDIO ARCHIVE',
  }
}

/**
 * Compute deterministic, non-overlapping architectural pavilion footprints around a central courtyard.
 * Accepts EITHER:
 *   - `places[]` (canonical or projected places array)
 *   - `rec` (full record object; automatically projects `opts.axis ?? 'body'`)
 * Coordinate system (meters): +X = East, -X = West, -Z = North, +Z = South.
 */
export function computeCampusLayout(
  placesOrRec = [],
  { axis = 'body', campusZones = null, texts = null, genSummary = null, vocabulary = null } = {},
) {
  let list = []
  let resolvedTexts = Array.isArray(texts) ? texts : []
  let resolvedZones = campusZones
  let separateTextModalities = null
  // Callers passing projected places (not the record) pass the record's labels in `vocabulary`.
  const resolvedVocabulary = vocabulary ?? labelsFor(Array.isArray(placesOrRec) ? null : placesOrRec)

  if (Array.isArray(placesOrRec)) {
    list = placesOrRec.filter(Boolean)
  } else if (placesOrRec && typeof placesOrRec === 'object') {
    resolvedZones = resolvedZones ?? placesOrRec.syncMeta?.spatialLayout?.campusZones ?? null
    resolvedTexts = Array.isArray(texts) ? texts : (placesOrRec.texts ?? [])
    list = projectPlacesForAxis(placesOrRec, axis, { genSummary, campusZones: resolvedZones })
  }

  if (list.length === 0) {
    return {
      axis,
      pavilions: [],
      courtyard: { x: 0, z: 0, w: 10, d: 10 },
      paths: [],
      zones: [],
      bounds: { minX: -8, maxX: 8, minZ: -8, maxZ: 8, width: 16, depth: 16, centerX: 0, centerZ: 0 },
    }
  }

  // Text modalities that have their own hall here, so the Writing hall does not count them twice.
  separateTextModalities = new Set(list.filter((p) => p.kind === 'practice-hall' && p.textModality).map((p) => p.textModality))
  const enriched = list.map((p, idx) => {
    const fp = footprintFor(p)
    const zone = inferZone(p, resolvedZones)
    return {
      index: idx + 1,
      id: p.id,
      slug: slugify(p.title, p.id),
      title: normalizeRoomTitle(p.title ?? p.id),
      subtitle: p.subtitle ?? '',
      badge: p.badge ?? '',
      facadeCredit: p.facadeCredit ?? null,
      curator: p.curator ?? null,
      hostVenue: p.hostVenue ?? null,
      roomLabel: p.roomLabel ?? p.geometry?.note ?? '',
      kind: p.kind ?? 'restaged-room',
      presentationType: p.presentationType ?? (p.kind === 'encounter-pavilion' ? 'encounter-pavilion' : null),
      authorshipLayer: p.authorshipLayer ?? 'primary-agent',
      localPreviewOnly: Boolean(p.localPreviewOnly),
      isVirtual: Boolean(p.isVirtual),
      axis: p.axis ?? axis,
      targetPlaceId: p.targetPlaceId ?? p.id,
      exhibitionId: p.exhibitionId ?? null,
      exhibitionRole: p.exhibitionRole ?? null,
      exhibitionKind: p.exhibitionKind ?? null,
      startDate: p.startDate ?? null,
      endDate: p.endDate ?? null,
      entityKind: p.entityKind ?? null,
      entityId: p.entityId ?? null,
      relationId: p.relationId ?? null,
      modality: p.modality ?? null,
      archiveModality: p.archiveModality ?? null,
      viewingRoomId: p.viewingRoomId ?? null,
      forecastRoomId: p.forecastRoomId ?? null,
      href: p.href ?? p.liveEndpoint?.url ?? null,
      zone,
      w: fp.w,
      d: fp.d,
      h: fp.h,
      ...(p.textModality ? { textModality: p.textModality } : {}),
      countLabel: itemCountLabel(p, { texts: resolvedTexts, genSummary, vocabulary: resolvedVocabulary, separateTextModalities }),
    }
  })

  const GAP = enriched.length >= 12 ? 1.8 : 2.3
  const pavilions = []
  let courtyard = { x: 0, z: 1.5, w: 12, d: 6.5 }

  // Small-campus path (1–3 rooms): centered symmetrical north promenade above courtyard
  if (enriched.length <= 3) {
    const totalW = enriched.reduce((s, p) => s + p.w, 0) + GAP * (enriched.length - 1)
    let cursorX = -totalW / 2
    const northEdgeZ = -4.0
    for (const p of enriched) {
      const cx = cursorX + p.w / 2
      const cz = northEdgeZ - p.d / 2
      pavilions.push({
        ...p,
        x: Number(cx.toFixed(2)),
        z: Number(cz.toFixed(2)),
        entrySide: 'south',
        entryX: Number(cx.toFixed(2)),
        entryZ: Number((cz + p.d / 2).toFixed(2)),
      })
      cursorX += p.w + GAP
    }
    courtyard = {
      x: 0,
      z: 1.5,
      w: Number(Math.max(10, totalW * 0.55).toFixed(2)),
      d: 6.0,
    }
  } else {
    // Balanced landscape museum quadrangle (~1.4:1 aspect ratio) for crisp legible typography:
    //   North Wing = exhibitions / early chapters (facing South)
    //   West Wing  = archive + screening / left flank (facing East)
    //   East Wing  = practice / right flank (facing West)
    //   South Wing = overflow for larger axes (facing North)
    const count = enriched.length
    let north = enriched.filter((p) => p.zone === 'exhibitions')
    let east = enriched.filter((p) => p.zone === 'practice')
    let west = enriched.filter((p) => p.zone === 'archive' || p.zone === 'screening')
    let south = []

    const maxNorth = count >= 12 ? 5 : (count >= 7 ? 4 : 3)
    const maxSide = count >= 12 ? 3 : 2
    const needsRebalance =
      north.length === 0 ||
      north.length > maxNorth ||
      east.length > maxSide ||
      west.length > maxSide ||
      (east.length === 0 && west.length === 0) ||
      axis === 'chronology' ||
      axis === 'relationship'

    if (needsRebalance) {
      const pool = [...enriched]
      const nCount = count >= 12 ? Math.min(5, Math.ceil(count * 0.32)) : (count >= 7 ? Math.min(4, Math.ceil(count * 0.44)) : Math.min(3, Math.ceil(count * 0.5)))
      const prefNorth = axis === 'chronology' ? pool : [...pool.filter((p) => p.zone === 'exhibitions'), ...pool.filter((p) => p.zone !== 'exhibitions')]
      north = prefNorth.slice(0, nCount)
      const northIds = new Set(north.map((p) => p.id))
      const rem = pool.filter((p) => !northIds.has(p.id))

      west = []
      east = []
      south = []
      const sideCap = count >= 12 ? 3 : 2
      if (count >= 12) {
        // Reserve a balanced South promenade so 12–16 pavilions stay ~1.35:1 landscape instead of tall
        const sCount = Math.min(5, Math.max(3, rem.length - sideCap * 2))
        const sideItems = rem.slice(0, rem.length - sCount)
        south = rem.slice(rem.length - sCount)
        for (const p of sideItems) {
          if (west.length <= east.length) west.push(p)
          else east.push(p)
        }
      } else {
        for (const p of rem) {
          if ((p.zone === 'archive' || p.zone === 'screening') && west.length < sideCap) {
            west.push(p)
          } else if (p.zone === 'practice' && east.length < sideCap) {
            east.push(p)
          } else if (west.length <= east.length && west.length < sideCap) {
            west.push(p)
          } else if (east.length < sideCap) {
            east.push(p)
          } else {
            south.push(p)
          }
        }
      }
    }

    const northTotalW = north.length
      ? north.reduce((s, p) => s + p.w, 0) + GAP * (north.length - 1)
      : 18
    const southTotalW = south.length
      ? south.reduce((s, p) => s + p.w, 0) + GAP * (south.length - 1)
      : 0
    const maxHorizW = Math.max(northTotalW, southTotalW, 18)
    const maxWestW = west.length ? Math.max(...west.map((p) => p.w)) : 0
    const maxEastW = east.length ? Math.max(...east.map((p) => p.w)) : 0
    const courtHalfW = Math.max(7.2, Math.min(13.5, maxHorizW * 0.5 - Math.max(maxWestW, maxEastW, 6.0) * 0.55))
    const courtTopZ = -6.0
    const sideStartZ = courtTopZ + GAP

    // 1. North Promenade (z <= courtTopZ, facing South)
    let nx = -northTotalW / 2
    for (const p of north) {
      const cx = nx + p.w / 2
      const cz = courtTopZ - p.d / 2
      pavilions.push({
        ...p,
        x: Number(cx.toFixed(2)),
        z: Number(cz.toFixed(2)),
        entrySide: 'south',
        entryX: Number(cx.toFixed(2)),
        entryZ: Number((cz + p.d / 2).toFixed(2)),
      })
      nx += p.w + GAP
    }

    // 2. East Wing (x >= eastInnerX, z >= sideStartZ, facing West — keeps landscape proportion!)
    const eastInnerX = Math.max(courtHalfW, 7.2)
    let ez = sideStartZ
    for (const p of east) {
      const pw = p.w
      const pd = p.d
      const cx = eastInnerX + pw / 2
      const cz = ez + pd / 2
      pavilions.push({
        ...p,
        w: Number(pw.toFixed(2)),
        d: Number(pd.toFixed(2)),
        x: Number(cx.toFixed(2)),
        z: Number(cz.toFixed(2)),
        entrySide: 'west',
        entryX: Number((cx - pw / 2).toFixed(2)),
        entryZ: Number(cz.toFixed(2)),
      })
      ez += pd + GAP
    }

    // 3. West Wing (x <= westInnerX, z >= sideStartZ, facing East — keeps landscape proportion!)
    const westInnerX = -Math.max(courtHalfW, 7.2)
    let wz = sideStartZ
    for (const p of west) {
      const pw = p.w
      const pd = p.d
      const cx = westInnerX - pw / 2
      const cz = wz + pd / 2
      pavilions.push({
        ...p,
        w: Number(pw.toFixed(2)),
        d: Number(pd.toFixed(2)),
        x: Number(cx.toFixed(2)),
        z: Number(cz.toFixed(2)),
        entrySide: 'east',
        entryX: Number((cx + pw / 2).toFixed(2)),
        entryZ: Number(cz.toFixed(2)),
      })
      wz += pd + GAP
    }

    // 4. Optional South Promenade (strictly below West & East wings)
    const sideBottomZ = Math.max(ez, wz, sideStartZ + 8.5)
    if (south.length > 0) {
      let sx = -southTotalW / 2
      const southTopZ = sideBottomZ
      for (const p of south) {
        const cx = sx + p.w / 2
        const cz = southTopZ + p.d / 2
        pavilions.push({
          ...p,
          x: Number(cx.toFixed(2)),
          z: Number(cz.toFixed(2)),
          entrySide: 'north',
          entryX: Number(cx.toFixed(2)),
          entryZ: Number((cz - p.d / 2).toFixed(2)),
        })
        sx += p.w + GAP
      }
    }

    // Fit courtyard cleanly inside the quadrangle without overlapping any wing
    const courtSpanW = Math.min(13.0, Math.max(7.5, eastInnerX * 2 - 3.2))
    const availSideD = Math.max(6.2, sideBottomZ - GAP - sideStartZ)
    const courtSpanD = Math.min(12.0, Math.max(5.8, availSideD - 1.2))
    const courtCenterZ = sideStartZ + availSideD / 2
    courtyard = {
      x: 0,
      z: Number(courtCenterZ.toFixed(2)),
      w: Number(courtSpanW.toFixed(2)),
      d: Number(courtSpanD.toFixed(2)),
    }

    // Keep original index sorting on output array for predictable keyboard/tab order
    pavilions.sort((a, b) => a.index - b.index)
  }

  // Compute exact site bounds (always including courtyard so COURTYARD label is never clipped!)
  let minX = courtyard.x - courtyard.w / 2
  let maxX = courtyard.x + courtyard.w / 2
  let minZ = courtyard.z - courtyard.d / 2
  let maxZ = courtyard.z + courtyard.d / 2
  for (const p of pavilions) {
    minX = Math.min(minX, p.x - p.w / 2)
    maxX = Math.max(maxX, p.x + p.w / 2)
    minZ = Math.min(minZ, p.z - p.d / 2)
    maxZ = Math.max(maxZ, p.z + p.d / 2)
  }
  const padX = enriched.length >= 12 ? 2.6 : 3.4
  const padTop = enriched.length >= 12 ? 3.4 : 4.2
  const padBottom = enriched.length >= 12 ? 2.8 : 3.6
  minX = Number((minX - padX).toFixed(2))
  maxX = Number((maxX + padX).toFixed(2))
  minZ = Number((minZ - padTop).toFixed(2))
  maxZ = Number((maxZ + padBottom).toFixed(2))

  // Rectilinear architectural walkways from central courtyard spine to each pavilion threshold
  const sidePavilions = pavilions.filter((p) => p.entrySide === 'west' || p.entrySide === 'east')
  const sideTopEdge = sidePavilions.length ? Math.min(...sidePavilions.map((p) => p.z - p.d / 2)) : Infinity
  const sideBotEdge = sidePavilions.length ? Math.max(...sidePavilions.map((p) => p.z + p.d / 2)) : -Infinity

  const paths = pavilions.map((p) => {
    const pts = []
    if (p.entrySide === 'south') {
      const courtTopEdge = Number((courtyard.z - courtyard.d / 2).toFixed(2))
      const promZ = Number.isFinite(sideTopEdge)
        ? Math.min(courtTopEdge, Number(((p.entryZ + sideTopEdge) / 2).toFixed(2)))
        : courtTopEdge
      pts.push([p.entryX, p.entryZ], [p.entryX, promZ], [courtyard.x, promZ])
      if (promZ < courtTopEdge) pts.push([courtyard.x, courtTopEdge])
    } else if (p.entrySide === 'north') {
      const courtBotEdge = Number((courtyard.z + courtyard.d / 2).toFixed(2))
      const promZ = Number.isFinite(sideBotEdge)
        ? Math.max(courtBotEdge, Number(((p.entryZ + sideBotEdge) / 2).toFixed(2)))
        : courtBotEdge
      pts.push([p.entryX, p.entryZ], [p.entryX, promZ], [courtyard.x, promZ])
      if (promZ > courtBotEdge) pts.push([courtyard.x, courtBotEdge])
    } else if (p.entrySide === 'west') {
      const midX = Number((courtyard.x + courtyard.w / 2).toFixed(2))
      pts.push([p.entryX, p.entryZ], [midX, p.entryZ], [midX, courtyard.z])
    } else if (p.entrySide === 'east') {
      const midX = Number((courtyard.x - courtyard.w / 2).toFixed(2))
      pts.push([p.entryX, p.entryZ], [midX, p.entryZ], [midX, courtyard.z])
    } else {
      pts.push([p.entryX, p.entryZ], [courtyard.x, courtyard.z])
    }
    return { placeId: p.id, points: pts }
  })

  // Zone label anchors (for 2D floor plan — guaranteed zero collisions with pavilions, walkways, doors, or courtyard)
  const zoneGroups = new Map()
  for (const p of pavilions) {
    const key = p.zone === 'screening' ? 'archive' : p.zone
    if (!zoneGroups.has(key)) zoneGroups.set(key, [])
    zoneGroups.get(key).push(p)
  }
  const ZONE_TITLES = zoneTitlesForAxis(axis, pavilions)
  const zones = []

  const rectsOverlap = (ax0, az0, ax1, az1, bx0, bz0, bx1, bz1) =>
    ax0 < bx1 && ax1 > bx0 && az0 < bz1 && az1 > bz0

  const estimateZoneHalfW = (lbl) => Math.max(3.4, String(lbl ?? '').length * 0.29 + 0.95)

  const zoneCollides = (cx, cz, lbl) => {
    const hw = estimateZoneHalfW(lbl)
    const hh = 0.72
    const lx0 = cx - hw
    const lx1 = cx + hw
    const lz0 = cz - hh
    const lz1 = cz + hh

    // 1. Pavilions + door thresholds
    for (const p of pavilions) {
      if (rectsOverlap(lx0, lz0, lx1, lz1, p.x - p.w / 2 - 0.35, p.z - p.d / 2 - 0.35, p.x + p.w / 2 + 0.35, p.z + p.d / 2 + 0.35)) {
        return true
      }
      if (rectsOverlap(lx0, lz0, lx1, lz1, p.entryX - 0.65, p.entryZ - 0.65, p.entryX + 0.65, p.entryZ + 0.65)) {
        return true
      }
    }
    // 2. Courtyard perimeter
    if (rectsOverlap(lx0, lz0, lx1, lz1, courtyard.x - courtyard.w / 2 - 0.25, courtyard.z - courtyard.d / 2 - 0.25, courtyard.x + courtyard.w / 2 + 0.25, courtyard.z + courtyard.d / 2 + 0.25)) {
      return true
    }
    // 3. Walkway segments
    for (const path of paths) {
      const pts = path.points ?? []
      for (let i = 1; i < pts.length; i++) {
        const [x1, z1] = pts[i - 1]
        const [x2, z2] = pts[i]
        const sx0 = Math.min(x1, x2) - 0.42
        const sx1 = Math.max(x1, x2) + 0.42
        const sz0 = Math.min(z1, z2) - 0.42
        const sz1 = Math.max(z1, z2) + 0.42
        if (rectsOverlap(lx0, lz0, lx1, lz1, sx0, sz0, sx1, sz1)) return true
      }
    }
    // 4. Existing zone pills
    for (const ex of zones) {
      const ehw = estimateZoneHalfW(ex.label)
      if (rectsOverlap(lx0 - 0.8, lz0 - 0.6, lx1 + 0.8, lz1 + 0.6, ex.x - ehw, ex.z - hh, ex.x + ehw, ex.z + hh)) {
        return true
      }
    }
    return false
  }

  const wingPriority = { south: 0, east: 1, west: 2, north: 3 }
  for (const [key, group] of zoneGroups) {
    const label = ZONE_TITLES[key] ?? key.toUpperCase()
    const hw = estimateZoneHalfW(label)
    const byWing = new Map()
    for (const p of group) {
      const wKey = p.entrySide || 'south'
      if (!byWing.has(wKey)) byWing.set(wKey, [])
      byWing.get(wKey).push(p)
    }
    const wingEntries = [...byWing.entries()].sort(
      (a, b) => b[1].length - a[1].length || (wingPriority[a[0]] ?? 9) - (wingPriority[b[0]] ?? 9),
    )

    const candidates = []
    for (const [wing, sub] of wingEntries) {
      const wx0 = Math.min(...sub.map((p) => p.x - p.w / 2))
      const wx1 = Math.max(...sub.map((p) => p.x + p.w / 2))
      const wz0 = Math.min(...sub.map((p) => p.z - p.d / 2))
      const wz1 = Math.max(...sub.map((p) => p.z + p.d / 2))
      const wcx = (wx0 + wx1) / 2
      if (wing === 'south') {
        candidates.push([wcx, wz0 - 1.55], [wcx, wz0 - 2.35])
      } else if (wing === 'north') {
        candidates.push([wcx, wz1 + 1.65], [wcx, wz1 + 2.35])
      } else if (wing === 'west') {
        candidates.push(
          [wcx, wz1 + 1.65],
          [Math.max(wcx, wx1 - hw + 0.2), wz1 + 1.65],
          [wcx, wz0 - 1.55],
          [wx1 - hw + 1.4, wz0 - 1.55],
          [wcx, wz1 + 2.45],
        )
      } else if (wing === 'east') {
        candidates.push(
          [wcx, wz1 + 1.65],
          [Math.min(wcx, wx0 + hw - 0.2), wz1 + 1.65],
          [wcx, wz0 - 1.55],
          [wx0 + hw - 1.4, wz0 - 1.55],
          [wcx, wz1 + 2.45],
        )
      }
    }

    const picked = candidates.find(([cx, cz]) => !zoneCollides(cx, cz, label)) ?? null
    if (!picked) continue
    const zx = Number(picked[0].toFixed(2))
    const zz = Number(picked[1].toFixed(2))
    zones.push({ key, label, x: zx, z: zz })
    minX = Number(Math.min(minX, zx - hw - 0.8).toFixed(2))
    maxX = Number(Math.max(maxX, zx + hw + 0.8).toFixed(2))
    minZ = Number(Math.min(minZ, zz - 1.4).toFixed(2))
    maxZ = Number(Math.max(maxZ, zz + 1.4).toFixed(2))
  }

  return {
    axis,
    pavilions,
    courtyard,
    paths,
    zones,
    bounds: {
      minX,
      maxX,
      minZ,
      maxZ,
      width: Number((maxX - minX).toFixed(2)),
      depth: Number((maxZ - minZ).toFixed(2)),
      centerX: Number(((minX + maxX) / 2).toFixed(2)),
      centerZ: Number(((minZ + maxZ) / 2).toFixed(2)),
    },
  }
}
