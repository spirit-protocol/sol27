// Canonical URL Router & Deep-Link State Manager for SolWorld (Wave A).
//
// Responsibilities:
//   1. Snapshot location.search & location.hash ONCE at module evaluation before bootRecord()
//      runs, preventing initial room normalization from wiping #/work/..., #/text/..., or #/archive/...
//   2. Enforce a single canonical URL contract:
//        - Rooms: ?room=<slug> (plus &view=card on desktop 2D, &axis=<axis> ONLY when room=campus
//          and axis !== 'body', &quiet=1, &agent=<id>, &legacy=1 when active) with EMPTY hash ''.
//        - Delete stale walk, step, at, source, mode, and non-campus axis params.
//        - Accept legacy inbound #/room/<slug>, #/walk/<slug>, and ?at=<slug>, normalizing to
//          canonical query params via replaceState.
//   3. Handle boot deep links and browser Back/Forward (popstate) across ALL entity & archive kinds:
//        work, text, ruling, person, exhibition, correction, body, witness, forecastIssue,
//        generation, motion, x-post, ig-post, and #/archive/(images|motion|films|x|instagram)(/YYYY-MM)?.

const INITIAL_SEARCH = typeof location !== 'undefined' ? String(location.search || '') : ''
const INITIAL_HASH = typeof location !== 'undefined' ? String(location.hash || '') : ''
const initialQuery = new URLSearchParams(INITIAL_SEARCH)

const RECORD_ENTITY_KINDS = {
  work: 'work',
  text: 'text',
  ruling: 'ruling',
  person: 'person',
  exhibition: 'exhibition',
  correction: 'correction',
  body: 'body',
  witness: 'witness',
  forecastissue: 'forecastIssue',
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function slugifyRoom(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

export function parseUrlHash(rawHash = '') {
  const h = String(rawHash || '').trim()
  if (!h || h === '#') return { type: 'none' }

  const archiveMatch = /^#\/archive\/(images|motion|films|x|instagram)(?:\/(\d{4}-\d{2}))?\/?$/i.exec(h)
  if (archiveMatch) {
    const stream = archiveMatch[1].toLowerCase()
    return {
      type: 'archive',
      stream,
      modality: stream === 'films' ? 'motion' : stream,
      era: stream === 'films' ? 'film' : 'all',
      month: archiveMatch[2] ?? '',
    }
  }

  const genMatch = /^#\/(generation|motion|x-post|ig-post)\/([^@#?]+)(?:@[a-f0-9]+)?$/i.exec(h)
  if (genMatch) {
    const kind = genMatch[1].toLowerCase()
    const id = safeDecode(genMatch[2])
    const modality = kind === 'motion'
      ? 'motion'
      : kind === 'x-post'
        ? 'x'
        : kind === 'ig-post'
          ? 'instagram'
          : 'images'
    return { type: 'archive-entity', kind, id, modality }
  }

  const entMatch = /^#\/(work|text|ruling|person|exhibition|correction|body|witness|forecastIssue)\/([^/?#@]+)(?:@[a-f0-9]+)?$/i.exec(h)
  if (entMatch) {
    const canonicalKind = RECORD_ENTITY_KINDS[entMatch[1].toLowerCase()] ?? entMatch[1]
    const id = safeDecode(entMatch[2])
    return { type: 'entity', kind: canonicalKind, id }
  }

  const walkMatch = /^#\/walk\/([\w-]+)(?:\/(\d+))?\/?$/i.exec(h)
  if (walkMatch) {
    const stepNum = walkMatch[2] ? Math.max(0, (Number(walkMatch[2]) || 1) - 1) : 0
    return { type: 'walk', slug: walkMatch[1], step: stepNum }
  }

  const roomMatch = /^#\/room\/([\w-]+)\/?$/i.exec(h)
  if (roomMatch) {
    return { type: 'room', slug: roomMatch[1] }
  }

  return { type: 'none' }
}

export function isEntityOrArchiveHash(rawHash = '') {
  const parsed = parseUrlHash(rawHash)
  return parsed.type === 'entity' || parsed.type === 'archive-entity' || parsed.type === 'archive'
}

const INITIAL_PARSED_HASH = parseUrlHash(INITIAL_HASH)

const INITIAL_SNAPSHOT = Object.freeze({
  rawSearch: INITIAL_SEARCH,
  rawHash: INITIAL_HASH,
  query: initialQuery,
  parsedHash: INITIAL_PARSED_HASH,
  requestedPlace:
    initialQuery.get('room') ??
    initialQuery.get('at') ??
    (INITIAL_PARSED_HASH.type === 'room' ? INITIAL_PARSED_HASH.slug : null),
  requestedWalkSlug:
    initialQuery.get('walk') ??
    (INITIAL_PARSED_HASH.type === 'walk' ? INITIAL_PARSED_HASH.slug : null),
  requestedWalkStep: initialQuery.has('step')
    ? Math.max(0, Number(initialQuery.get('step')) || 0)
    : (INITIAL_PARSED_HASH.type === 'walk' ? INITIAL_PARSED_HASH.step : 0),
  axis: String(initialQuery.get('axis') ?? '').toLowerCase(),
  wantsCardParam: initialQuery.get('view') === 'card',
  wants3DParam: initialQuery.has('3d'),
  tour: initialQuery.has('tour'),
  still: initialQuery.has('still'),
  flat: initialQuery.has('flat'),
  quiet: initialQuery.get('mode') === 'curator' || initialQuery.has('quiet'),
  stewards: initialQuery.get('stewards') === '1',
  dpr: initialQuery.get('dpr'),
  agent: String(initialQuery.get('agent') ?? '').trim().toLowerCase(),
  record: String(initialQuery.get('record') ?? '').trim().toLowerCase(),
  legacyParam:
    initialQuery.get('legacy') === '1' ||
    initialQuery.get('source') === 'legacy',
})

export function getInitialUrlSnapshot() {
  return INITIAL_SNAPSHOT
}

export function createUrlRouter({
  getStore,
  getNames,
  getHere,
  getCampusAxis,
  isValidCampusAxis,
  setCampusAxisState,
  isCuratorMode,
  getSourceMode,
  isLegacyAllowed,
  hasGitRecord,
  getActiveRecordId,
  getPrimaryAgentId,
  getActiveGenSummary,
  fetchJsonSafe,
  isCardSurface,
  getPrefer2D,
  onSelectCardRoom,
  onOpenViewingRoom,
  onEnter3D,
  onGo3D,
  onRefreshCampusAxis,
  onOpenWalk,
  onCloseWalk,
  isWalkOpen,
  onOpenInspector,
  onCloseInspector,
  isInspectorOpen,
  onWalkToEntity,
  onOpenFlat,
  onOpenArchive,
  handleModalPopstate,
} = {}) {
  let handlingPopstate = false

  function resolveRoomSlug(rawSlug) {
    if (!rawSlug) return null
    const trimmed = String(rawSlug).trim()
    if (!trimmed) return null
    if (trimmed.toLowerCase() === 'campus' || trimmed === '__campus__') return '__campus__'
    const names = getNames?.() ?? []
    const store = getStore?.()
    const clean = slugifyRoom(trimmed)
    if (!clean) return null
    if (names.includes(trimmed)) return trimmed
    if (names.includes(clean)) return clean
    if (names.includes(`body-${clean}`)) return `body-${clean}`
    if (names.includes(`exh-${clean}`)) return `exh-${clean}`
    for (const id of names) {
      const pRec = store?.get('place', id)
      if (!pRec) continue
      if (
        slugifyRoom(pRec.shortRailTitle) === clean ||
        slugifyRoom(pRec.railTitle) === clean ||
        slugifyRoom(pRec.title) === clean
      ) {
        return id
      }
    }
    return null
  }

  function canonicalSlugForPlace(placeId) {
    if (placeId === '__campus__') return 'campus'
    const store = getStore?.()
    const pRec = store?.get('place', placeId)
    if (!pRec) return placeId
    return slugifyRoom(pRec.shortRailTitle || pRec.railTitle || pRec.title) || placeId
  }

  function syncRoomUrl(placeId, { push = false, keepEntityHash = false } = {}) {
    if (!placeId || typeof location === 'undefined' || typeof history === 'undefined') return
    const slug = canonicalSlugForPlace(placeId)
    const params = new URLSearchParams(location.search)

    // Strip stale or transient params so room URLs remain clean and canonical
    params.delete('source')
    params.delete('at')
    params.delete('walk')
    params.delete('step')
    params.delete('mode')

    if (getSourceMode?.() === 'legacy' && isLegacyAllowed?.() && hasGitRecord?.()) {
      params.set('legacy', '1')
    } else {
      params.delete('legacy')
    }

    const activeRecordId = getActiveRecordId?.()
    const primaryAgentId = getPrimaryAgentId?.()
    if (activeRecordId && activeRecordId !== primaryAgentId && !params.has('record')) {
      params.set('agent', activeRecordId)
    } else if (!params.has('record')) {
      params.delete('agent')
    }

    params.set('room', slug)

    const axis = getCampusAxis?.()
    if (placeId === '__campus__' && axis && axis !== 'body') {
      params.set('axis', axis)
    } else {
      params.delete('axis')
    }

    if (isCuratorMode?.()) params.set('quiet', '1')
    else params.delete('quiet')

    const cardActive = Boolean(isCardSurface?.())
    if (cardActive && typeof innerWidth !== 'undefined' && innerWidth > 760) {
      params.set('view', 'card')
    } else {
      params.delete('view')
    }

    const qs = params.toString()
    const hash = keepEntityHash && isEntityOrArchiveHash(location.hash) ? location.hash : ''
    const targetUrl = `${location.pathname}${qs ? '?' + qs : ''}${hash}`
    const st = {
      placeId,
      room: slug,
      ...(placeId === '__campus__' && axis ? { axis } : {}),
      card: cardActive,
    }
    if (push) history.pushState(st, '', targetUrl)
    else history.replaceState(st, '', targetUrl)
  }

  function clearEntityHash() {
    if (handlingPopstate) return
    if (typeof location === 'undefined') return
    if (!location.hash) return
    const curHere = getHere?.()
    if (curHere) {
      syncRoomUrl(curHere, { push: false, keepEntityHash: false })
    } else {
      history.replaceState(history.state ?? {}, '', `${location.pathname}${location.search}`)
    }
  }

  function copyDeepLink(buttonEl) {
    if (typeof location === 'undefined') return
    const href = location.href
    navigator.clipboard?.writeText(href).catch(() => {})
    if (buttonEl) {
      const prev = buttonEl.textContent
      buttonEl.textContent = 'Copied ✓'
      setTimeout(() => {
        buttonEl.textContent = prev
      }, 1600)
    }
  }

  async function openArchiveEntityByHash(parsed, { fromPopstate = false } = {}) {
    if (!getActiveGenSummary?.()?.available) return false
    const doc = await fetchJsonSafe?.(
      `./api/entity/${encodeURIComponent(parsed.kind)}/${encodeURIComponent(parsed.id)}.json`,
      null,
    )
    if (!doc?.entity) return false
    onOpenArchive?.({ modality: parsed.modality, sample: doc.entity }, { fromPopstate })
    return true
  }

  async function applyBootDeepLink() {
    const parsed = INITIAL_SNAPSHOT.parsedHash
    if (parsed.type === 'archive' && getActiveGenSummary?.()?.available) {
      // Restore hash that initial room sync cleared so the deep link stays shareable while open
      history.replaceState(history.state ?? {}, '', `${location.pathname}${location.search}${INITIAL_SNAPSHOT.rawHash}`)
      onOpenArchive?.(
        { modality: parsed.modality, era: parsed.era, month: parsed.month },
        { fromPopstate: true },
      )
      return true
    }

    if (parsed.type === 'archive-entity' && getActiveGenSummary?.()?.available) {
      history.replaceState(history.state ?? {}, '', `${location.pathname}${location.search}${INITIAL_SNAPSHOT.rawHash}`)
      return openArchiveEntityByHash(parsed, { fromPopstate: true })
    }

    if (parsed.type === 'entity') {
      if (INITIAL_SNAPSHOT.flat) {
        onOpenFlat?.(parsed.kind, parsed.id)
      } else if (isCardSurface?.() || getPrefer2D?.()) {
        const p = getStore?.()?.placementByEntity?.get(parsed.id)
        if (p?.placeId && p.placeId !== getHere?.()) {
          onSelectCardRoom?.(p.placeId, { push: false })
        }
        onOpenInspector?.(parsed.kind, parsed.id, p?.item ?? null)
      } else {
        await onWalkToEntity?.(parsed.kind, parsed.id, true)
      }
      return true
    }

    if (INITIAL_SNAPSHOT.flat) {
      onOpenFlat?.()
      return true
    }

    return false
  }

  async function onPopState(ev) {
    handlingPopstate = true
    try {
      const sp = new URLSearchParams(location.search)
      const parsed = parseUrlHash(location.hash)

      if (parsed.type === 'entity') {
        const p = getStore?.()?.placementByEntity?.get(parsed.id)
        onOpenInspector?.(parsed.kind, parsed.id, p?.item ?? null, { fromPopstate: true })
        return
      }

      if (parsed.type === 'archive-entity' && getActiveGenSummary?.()?.available) {
        await openArchiveEntityByHash(parsed, { fromPopstate: true })
        return
      }

      if (parsed.type === 'archive' && getActiveGenSummary?.()?.available) {
        onOpenArchive?.(
          { modality: parsed.modality, era: parsed.era, month: parsed.month },
          { fromPopstate: true },
        )
        return
      }

      if (isInspectorOpen?.()) {
        onCloseInspector?.({ fromPopstate: true })
        const rawCheck = sp.get('room') ?? sp.get('at') ?? (parsed.type === 'room' ? parsed.slug : null)
        const resolvedCheck = resolveRoomSlug(rawCheck) ?? getHere?.()
        if (!resolvedCheck || resolvedCheck === getHere?.()) return
      }

      if (handleModalPopstate?.(ev)) {
        const rawCheck = sp.get('room') ?? sp.get('at') ?? (parsed.type === 'room' ? parsed.slug : null)
        const resolvedCheck = resolveRoomSlug(rawCheck) ?? getHere?.()
        if (!resolvedCheck || resolvedCheck === getHere?.()) return
      }

      const walkSlug = ev.state?.walk ?? sp.get('walk') ?? (parsed.type === 'walk' ? parsed.slug : null)
      if (walkSlug) {
        const step = ev.state?.step ?? (sp.has('step') ? Math.max(0, Number(sp.get('step')) || 0) : (parsed.type === 'walk' ? parsed.step : 0))
        onOpenWalk?.(walkSlug, step, { push: false })
        return
      }
      if (isWalkOpen?.()) {
        onCloseWalk?.()
      }

      const popAxis = String(ev.state?.axis ?? sp.get('axis') ?? '').toLowerCase()
      if (isValidCampusAxis?.(popAxis) && popAxis !== getCampusAxis?.()) {
        setCampusAxisState?.(popAxis)
      }

      const rawSlug = sp.get('room') ?? sp.get('at') ?? (parsed.type === 'room' ? parsed.slug : null)
      const names = getNames?.() ?? []
      const resolved = resolveRoomSlug(rawSlug) ?? getHere?.() ?? names[0] ?? null
      if (!resolved) return

      const hadLegacyRoomUrl = Boolean(sp.has('at') || parsed.type === 'room')

      if (resolved === '__campus__' && getHere?.() === '__campus__') {
        await onRefreshCampusAxis?.(getCampusAxis?.(), { push: false })
        if (hadLegacyRoomUrl) syncRoomUrl('__campus__', { push: false })
        return
      }

      const wantsCard =
        ev.state?.card === true ||
        sp.get('view') === 'card' ||
        (Boolean(getPrefer2D?.()) && ev.state?.card !== false && !sp.has('3d') && resolved !== '__campus__')

      if (wantsCard) {
        const pRec = getStore?.()?.get('place', resolved)
        if (pRec?.kind === 'viewing-room') {
          await onOpenViewingRoom?.(resolved, { push: false })
        } else {
          onSelectCardRoom?.(resolved, { push: false })
        }
      } else if (isCardSurface?.()) {
        await onEnter3D?.(resolved, { push: false })
      } else {
        await onGo3D?.(resolved, false, { push: false })
      }

      if (hadLegacyRoomUrl) {
        syncRoomUrl(resolved, { push: false })
      }
    } finally {
      handlingPopstate = false
    }
  }

  function bindPopstate() {
    if (typeof window !== 'undefined') {
      window.addEventListener('popstate', onPopState)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('popstate', onPopState)
      }
    }
  }

  return {
    resolveRoomSlug,
    canonicalSlugForPlace,
    syncRoomUrl,
    clearEntityHash,
    copyDeepLink,
    applyBootDeepLink,
    bindPopstate,
  }
}
