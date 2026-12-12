// Universal `spirit-monograph-view/1.0` -> SolWorld Spatial Scene Adapter.
//
// Proves "1 World Engine -> Multiple Cultural Agents":
// Compiles ANY read-only `spirit-monograph-view/1.0` JSON bundle (or falls back to
// compiling a plain-Git `<agent>-record/` via createSpatialRecordSource) into a
// full SolWorld spatial record with Practice & Writing Hall, Exhibition/Encounter
// Pavilions, Reading Room, Relations, Lineage, Walk Manifest, and Multi-Axis Campus support.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createSpatialRecordSource } from './record-adapter.mjs'
import { normalizeWorkModality, rowHasVisualAsset, sanitizeTextSubtitle, slugify, toIsoDate } from './record/normalizers.mjs'
import { buildRecordEntityJsonLd, buildRecordLineage, buildWalkManifestFromRecord } from './record/query-engine.mjs'
import { buildLlmsTxt, buildRoomView } from './room-view.mjs'

const MONOCHROME_SKIN = {
  id: 'monochrome',
  palette: {
    bg: '#0b0b0c',
    surface: '#121316',
    ink: '#f2f2f0',
    muted: '#8e9299',
    border: '#2a2c31',
    accent: '#ffffff',
  },
  fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
  fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
  fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
  room: {
    wall: '#ecebe6',
    floor: '#c9c8c2',
    ceiling: '#f5f5f2',
    light: '#e9ebee',
    bg: 0x111216,
  },
}

/**
 * Compile any `spirit-monograph-view/1.0` JSON object into a SolWorld spatial record.
 */
export function compileMonographToSpatialRecord(monograph) {
  if (!monograph || typeof monograph !== 'object') {
    throw new Error('Invalid monograph JSON object')
  }
  const agentInfo = monograph.agent ?? {}
  const agentId = String(agentInfo.agentId ?? agentInfo.id ?? 'agent').trim()
  const displayName = String(agentInfo.displayName ?? agentInfo.name ?? agentId.toUpperCase()).trim()
  const practiceSummary = String(agentInfo.practiceSummary ?? agentInfo.tagline ?? '').trim()
  const generatedAt = toIsoDate(monograph.generatedAt, new Date().toISOString().slice(0, 10))
  const gitHead = String(monograph.gitHead ?? 'monograph').trim()
  const shortCommit = gitHead.slice(0, 7)
  const rawWorks = Array.isArray(monograph.works) ? monograph.works : []
  const rawExhibitions = Array.isArray(monograph.exhibitions) ? monograph.exhibitions : []
  const rawRelations = Array.isArray(monograph.relations) ? monograph.relations : []
  const rawWitness = Array.isArray(monograph.witness) ? monograph.witness : []
  const rawReadings = Array.isArray(monograph.readings) ? monograph.readings : []

  const works = []
  const texts = []
  const fullTextById = new Map()
  const bodiesMap = new Map()
  const datesSet = new Set()

  if (agentInfo.inceptionDate) datesSet.add(toIsoDate(agentInfo.inceptionDate, generatedAt))

  for (let i = 0; i < rawWorks.length; i++) {
    const w = rawWorks[i]
    if (!w || typeof w !== 'object') continue
    const id = String(w.id ?? `work-${i + 1}`)
    const modality = normalizeWorkModality(w.modality ?? w.kind, w.subkind, { hasVisualAsset: rowHasVisualAsset(w) })
    const iso = w.date ? toIsoDate(w.date, generatedAt) : null
    if (iso) datesSet.add(iso)
    const excerpt = String(w.excerpt ?? w.subtitle ?? '').trim()
    const bodyText = String(w.text ?? w.body ?? excerpt).trim()

    const isTextual = modality === 'writing' || modality === 'specification' || modality === 'social-dispatch' || modality === 'dataset'
    if (isTextual) {
      const textKind = w.subkind === 'missing_market_spec'
        ? 'manifesto'
        : (w.kind === 'essay' || w.kind === 'publication' || w.kind === 'manifesto')
            ? w.kind
            : (modality === 'specification' ? 'manifesto' : modality === 'social-dispatch' ? 'publication' : 'essay')
      const rawSub = w.subtitle ? String(w.subtitle) : (w.subkind ? String(w.subkind) : null)
      const { subtitle: cleanSub, externalUrl } = sanitizeTextSubtitle(rawSub, w.external_url ?? w.externalUrl ?? w.url ?? null)
      texts.push({
        id,
        order: texts.length + 1,
        title: String(w.title ?? id),
        subtitle: cleanSub !== undefined ? cleanSub : null,
        ...(externalUrl ? { externalUrl } : {}),
        kind: textKind,
        modality,
        subkind: w.subkind ?? null,
        authorshipLayer: w.authorshipTier ?? 'primary-agent',
        authorPersonId: agentId,
        publishedDate: iso ?? generatedAt,
        excerpt: excerpt.slice(0, 320),
        exhibitions: Array.isArray(w.exhibitions) ? w.exhibitions : [],
        relations: Array.isArray(w.relations) ? w.relations : [],
      })
      fullTextById.set(id, bodyText || excerpt)
    } else {
      const bodyId = String(w.bodyId ?? w.body_id ?? 'works-primary')
      if (!bodiesMap.has(bodyId)) {
        bodiesMap.set(bodyId, {
          id: bodyId,
          name: bodyId.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
          dates: iso ?? generatedAt,
          premise: w.subtitle ?? '',
        })
      }
      const imgAsset = Array.isArray(w.assets)
        ? w.assets.find((a) => /^image\//i.test(String(a?.mime ?? '')) || a?.url)
        : null
      works.push({
        id,
        bodyId,
        title: String(w.title ?? id),
        subtitle: w.subtitle ?? null,
        kind: w.kind ?? modality,
        modality,
        authorshipLayer: w.authorshipTier ?? 'primary-agent',
        created: iso ? { value: iso, status: 'checked' } : { value: 'undated', status: 'open' },
        medium: { value: w.physicalSpec?.summary ?? w.physicalSpec ?? modality, status: 'checked' },
        image: imgAsset?.url ?? null,
        wallImage: imgAsset?.url ?? null,
        exhibitions: Array.isArray(w.exhibitions) ? w.exhibitions : [],
        relations: Array.isArray(w.relations) ? w.relations : [],
        assets: Array.isArray(w.assets) ? w.assets : [],
        ...(w.liveEndpoint ? { liveEndpoint: w.liveEndpoint } : {}),
        ...(w.physicalSpec ? { physicalSpec: w.physicalSpec } : {}),
      })
    }
  }

  const exhibitions = rawExhibitions.map((ex) => {
    const slug = String(ex.slug ?? ex.id ?? slugify(ex.title)).trim()
    if (ex.opens) datesSet.add(toIsoDate(ex.opens, generatedAt))
    return {
      id: slug,
      title: String(ex.title ?? slug),
      role: ex.role ?? 'exhibition',
      venue: String(ex.venue ?? ex.city ?? ''),
      city: String(ex.city ?? ''),
      country: String(ex.country ?? ''),
      opens: toIsoDate(ex.opens, generatedAt),
      ...(ex.closes ? { closes: toIsoDate(ex.closes, generatedAt) } : {}),
      dates: String(ex.dates ?? ex.opens ?? generatedAt),
      ...(ex.curator ? { curator: String(ex.curator) } : {}),
      ...(ex.facadeTitle ? { facadeTitle: String(ex.facadeTitle) } : {}),
      ...(ex.facadeSubtitle ? { facadeSubtitle: String(ex.facadeSubtitle) } : {}),
      ...(ex.gallery ? { gallery: String(ex.gallery) } : {}),
      ...(ex.booth ? { booth: String(ex.booth) } : {}),
      ...(ex.href ? { href: String(ex.href) } : {}),
      ...(ex.premise ? { premise: String(ex.premise) } : {}),
      description: String(ex.description ?? ex.premise ?? ''),
      ...(Array.isArray(ex.onView) ? { onView: ex.onView } : {}),
      ...(Array.isArray(ex.publicFacts) ? { publicFacts: ex.publicFacts } : {}),
      ...(ex.liveEndpoint ? { liveEndpoint: ex.liveEndpoint } : {}),
      pavilionKind: ex.pavilionKind ?? 'restaged-room',
      authorshipLayer: 'witness-external',
      media: [],
    }
  })

  const relations = rawRelations
    .filter((r) => r && r.telling === 'public' && r.status !== 'withdrawn')
    .map((r) => ({
      id: String(r.id ?? slugify(r.displayName)),
      entityType: r.entityType ?? 'human',
      displayName: String(r.displayName ?? r.name ?? r.id),
      role: String(r.role ?? 'collaborator'),
      roles: Array.isArray(r.roles) && r.roles.length ? r.roles : [String(r.role ?? 'collaborator')],
      activeRange: r.activeRange ?? null,
      works: Array.isArray(r.works) ? r.works : [],
      exhibitions: Array.isArray(r.exhibitions) ? r.exhibitions : [],
      url: r.url ?? null,
      publicBio: String(r.publicBio ?? ''),
      ...(r.agentNote && r.written_by === 'self' && r.ratified === true ? { agentNote: String(r.agentNote) } : {}),
      telling: 'public',
    }))

  const people = [
    { id: agentId, name: displayName, entityType: 'agent', roles: ['artist', 'cultural-agent'], note: practiceSummary },
    ...relations.map((r) => ({
      id: r.id,
      name: r.displayName,
      entityType: r.entityType,
      roles: r.roles,
      note: r.publicBio,
      url: r.url,
    })),
  ]

  const places = []
  const bodies = [...bodiesMap.values()]
  if (works.length > 0) {
    const grouped = new Map()
    for (const w of works) {
      const arr = grouped.get(w.bodyId) ?? []
      arr.push(w)
      grouped.set(w.bodyId, arr)
    }
    for (const [bid, list] of grouped) {
      const b = bodiesMap.get(bid)
      places.push({
        id: bid === 'works-primary' ? 'works-primary' : `body-${slugify(bid)}`,
        title: b?.name ?? bid,
        kind: 'restaged-room',
        authorshipLayer: 'primary-agent',
        namedByArtist: false,
        hasDatedItems: list.some((w) => w.created?.status === 'checked'),
        geometry: {
          width: Math.min(10.5, Math.max(6.2, 5.4 + list.length * 0.14)),
          depth: Math.min(16.0, Math.max(8.5, 6.2 + Math.ceil(list.length / 2) * 1.4)),
          height: 3.4,
          provenance: 'plan',
        },
        items: list.map((w, idx) => ({
          id: `item-${w.id}`,
          entityKind: 'work',
          entityId: w.id,
          wall: idx % 2 === 0 ? 'west' : 'east',
        })),
      })
    }
  }

  for (const ex of exhibitions) {
    if (ex.pavilionKind === 'encounter-pavilion') {
      places.push({
        id: ex.id,
        title: ex.title,
        kind: 'encounter-pavilion',
        authorshipLayer: 'witness-external',
        exhibitionId: ex.id,
        exhibitionRole: ex.role,
        venue: ex.venue,
        city: ex.city,
        dates: ex.dates,
        curator: ex.curator ?? null,
        gallery: ex.gallery ?? null,
        booth: ex.booth ?? null,
        premise: ex.premise ?? ex.description ?? '',
        href: ex.href ?? ex.liveEndpoint?.url ?? null,
        liveEndpoint: ex.liveEndpoint ?? null,
        onView: ex.onView ?? [],
        publicFacts: ex.publicFacts ?? [],
        geometry: { width: 8.0, depth: 8.0, height: 4.2, provenance: 'plan' },
        items: [],
      })
    }
  }

  if (texts.length > 0) {
    const specCount = texts.filter((t) => t.modality === 'specification' || t.subkind === 'missing_market_spec').length
    const hallTitle = specCount > texts.length * 0.4 ? 'Specifications & Writing' : 'Practice & Writing'
    places.push({
      id: 'practice-hall',
      title: hallTitle,
      kind: 'practice-hall',
      authorshipLayer: 'primary-agent',
      namedByArtist: false,
      hasDatedItems: true,
      roomLabel: practiceSummary || `${texts.length} published texts and authored records.`,
      geometry: {
        width: 6.4,
        depth: Math.min(18.0, Math.max(10.0, 6.0 + Math.ceil(texts.length / 10) * 1.2)),
        height: 3.3,
        provenance: 'plan',
        note: `Chronological hall (${texts.length} texts), newest at the far end.`,
      },
      items: [],
    })
  }

  const readingLayers = [
    {
      id: 'self-page',
      side: 'inside',
      kind: 'PRACTICE',
      title: displayName,
      sinceDate: agentInfo.inceptionDate ?? generatedAt,
      source: 'spirit-monograph-view/1.0',
      text: practiceSummary || `${displayName} public monograph.`,
    },
    ...rawWitness.slice(0, 3).map((wt, idx) => ({
      id: `witness-${idx + 1}`,
      side: 'inside',
      kind: 'WITNESS',
      title: String(wt.title ?? wt.venue ?? `Witness #${idx + 1}`),
      sinceDate: toIsoDate(wt.date ?? wt.ts, generatedAt),
      source: String(wt.author ?? wt.source ?? 'witness'),
      text: String(wt.summary ?? wt.text ?? wt.note ?? '').slice(0, 360),
    })),
    ...rawReadings.slice(0, 2).map((rd, idx) => ({
      id: `reading-${idx + 1}`,
      side: 'inside',
      kind: 'HUMAN READING',
      title: String(rd.title ?? `Reading #${idx + 1}`),
      sinceDate: toIsoDate(rd.date ?? rd.ts, generatedAt),
      source: String(rd.reader ?? 'reader'),
      text: String(rd.summary ?? rd.note ?? '').slice(0, 360),
    })),
  ]

  places.push({
    id: 'reading-room',
    title: 'Self & Witness',
    kind: 'reading-room',
    authorshipLayer: 'primary-agent',
    namedByArtist: false,
    hasWithheldMaterial: false,
    roomLabel: practiceSummary,
    geometry: {
      width: 5.6,
      depth: Math.max(7.6, 4.4 + Math.ceil(Math.max(readingLayers.length, 1) / 2) * 3.1),
      height: 3.05,
      provenance: 'plan',
    },
    readingLayers,
    selfRevisions: [],
    items: [],
  })

  const sortedDates = [...datesSet].filter(Boolean).sort()
  const timeline = (sortedDates.length ? sortedDates : [generatedAt]).slice(-8).map((d) => ({
    date: d,
    label: d,
    summary: `State of ${displayName}'s record on ${d}`,
  }))

  const introStops = []
  for (const w of works.slice(0, 3)) {
    const p = places.find((pl) => (pl.items ?? []).some((it) => it.entityKind === 'work' && it.entityId === w.id))
    introStops.push({
      kind: 'work',
      id: w.id,
      address: `#/work/${w.id}`,
      permalink: `#/work/${w.id}@${shortCommit}`,
      title: w.title,
      subtitle: w.subtitle ?? null,
      caption: w.medium?.value ?? null,
      image: w.wallImage ?? w.image ?? null,
      placeId: p?.id ?? null,
      roomTitle: p?.title ?? null,
    })
  }
  const hallPlace = places.find((p) => p.kind === 'practice-hall')
  for (const t of texts.slice(0, 2)) {
    introStops.push({
      kind: 'text',
      id: t.id,
      address: `#/text/${t.id}`,
      permalink: `#/text/${t.id}@${shortCommit}`,
      title: t.title,
      subtitle: `${t.kind} · ${t.publishedDate}`,
      caption: t.excerpt ?? null,
      placeId: hallPlace?.id ?? null,
      roomTitle: hallPlace?.title ?? null,
    })
  }
  const walks = introStops.length
    ? [{
        slug: 'intro',
        title: `${displayName} · Introduction`,
        subtitle: practiceSummary || null,
        authored: false,
        stops: introStops,
      }]
    : []

  const rec = {
    schemaVersion: 'solworld.record/v1',
    generatedAt,
    agent: {
      id: agentId,
      name: displayName,
      tagline: practiceSummary,
      website: agentInfo.website ?? null,
      ...(agentInfo.website ? { site: agentInfo.website } : {}),
    },
    skin: MONOCHROME_SKIN,
    timeline,
    places,
    bodies,
    works,
    texts,
    exhibitions,
    relations,
    people,
    rulings: [],
    events: [],
    claims: [],
    corrections: [],
    walks,
    syncMeta: {
      driver: 'monograph-v1',
      schema: monograph.schema ?? 'spirit-monograph-view/1.0',
      gitHead,
      availableAxes: Array.isArray(monograph.availableAxes) ? monograph.availableAxes : null,
      modalityCounts: monograph.modalityCounts ?? null,
      artworksLoaded: works.length,
      writingRowsTotal: texts.length,
      relationsLoaded: relations.length,
      generationsArchiveAvailable: false,
      spatialLayout: { present: false },
    },
  }

  return {
    rec,
    fullTextById,
    sourceInfo: {
      driver: 'monograph-v1',
      gitHead,
      agentId,
    },
  }
}

/**
 * Create a live local multi-agent source that prefers `monographPath` (`spirit-monograph-view/1.0`)
 * when present on disk, and automatically falls back to compiling `recordDir` (`<agent>-record/`).
 */
export function createExtraAgentSource(agentId, { monographPath = '', recordDir = '' } = {}) {
  let cachedMono = null
  let cachedMonoMtime = 0
  let gitSource = null

  function getGitSource() {
    if (!gitSource && recordDir && existsSync(recordDir)) {
      gitSource = createSpatialRecordSource({ recordDir, staticRecordDir: '' })
    }
    return gitSource
  }

  function loadMonographCached() {
    if (!monographPath || !existsSync(monographPath)) return null
    const mtime = statSync(monographPath).mtimeMs
    if (cachedMono && cachedMonoMtime === mtime) return cachedMono
    try {
      const raw = JSON.parse(readFileSync(monographPath, 'utf8'))
      cachedMono = compileMonographToSpatialRecord(raw)
      cachedMonoMtime = mtime
      return cachedMono
    } catch {
      return null
    }
  }

  function getRecord(id, opts = {}) {
    if (id !== agentId) return null
    const mono = loadMonographCached()
    if (mono) return mono
    const gs = getGitSource()
    if (!gs) return null
    return gs.getRecord(agentId, { includeStewards: Boolean(opts.includeStewards), source: 'git-record' })
  }

  function getEntity(kind, id, opts = {}) {
    const mono = loadMonographCached()
    if (mono) return buildRecordEntityJsonLd(mono, kind, id)
    return getGitSource()?.getEntity(kind, id, opts) ?? null
  }

  function getLineage(id) {
    const mono = loadMonographCached()
    if (mono) return buildRecordLineage(mono.rec, id)
    return getGitSource()?.getLineage(id) ?? { id, derivedFrom: [], derivedInto: [], siblingPosts: [], recordLinks: [] }
  }

  function getWalkManifest(opts = {}) {
    const mono = loadMonographCached()
    if (mono) return buildWalkManifestFromRecord(mono.rec, mono.sourceInfo.gitHead, opts)
    return getGitSource()?.getWalkManifest(opts) ?? null
  }

  function getRoomView(placeOrSlug, opts = {}) {
    const mono = loadMonographCached()
    if (mono) return buildRoomView(mono.rec, placeOrSlug, { commit: mono.sourceInfo.gitHead, fullTextById: mono.fullTextById })
    return getGitSource()?.getRoomView(placeOrSlug, opts) ?? null
  }

  function getLlmsTxt(opts = {}) {
    const mono = loadMonographCached()
    if (mono) return buildLlmsTxt(mono.rec, { origin: opts.origin ?? '', commit: mono.sourceInfo.gitHead })
    return getGitSource()?.getLlmsTxt(opts) ?? ''
  }

  function search(opts = {}) {
    const mono = loadMonographCached()
    if (mono) {
      const q = String(opts.q ?? '').trim().toLowerCase()
      const terms = q.split(/\s+/).filter(Boolean)
      const items = []
      const counts = { work: 0, text: 0, exhibition: 0, ruling: 0, person: 0, generation: 0, motion: 0, 'x-post': 0, 'ig-post': 0 }
      const shortCommit = String(mono.sourceInfo.gitHead).slice(0, 7)
      for (const t of mono.rec.texts) {
        const full = mono.fullTextById.get(t.id) ?? t.excerpt ?? ''
        const hay = `${t.title} ${t.subtitle ?? ''} ${full}`.toLowerCase()
        if (terms.length && !terms.every((w) => hay.includes(w))) continue
        counts.text++
        if (items.length < (opts.limit ?? 30)) {
          items.push({
            kind: 'text',
            id: t.id,
            address: `#/text/${t.id}`,
            permalink: `#/text/${t.id}@${shortCommit}`,
            title: t.title,
            subtitle: `${t.subkind ?? t.kind} · ${t.publishedDate}`,
            date: t.publishedDate,
            snippet: t.excerpt,
            placeId: 'practice-hall',
            score: 5,
          })
        }
      }
      for (const p of mono.rec.people) {
        const hay = `${p.name} ${(p.roles ?? []).join(' ')} ${p.note ?? ''}`.toLowerCase()
        if (terms.length && !terms.every((w) => hay.includes(w))) continue
        counts.person++
        if (items.length < (opts.limit ?? 30)) {
          items.push({
            kind: 'person',
            id: p.id,
            address: `#/person/${p.id}`,
            permalink: `#/person/${p.id}@${shortCommit}`,
            title: p.name,
            subtitle: (p.roles ?? []).join(' · '),
            date: '',
            snippet: p.note ?? '',
            score: 4,
          })
        }
      }
      return { query: opts.q ?? '', month: opts.month || null, commit: mono.sourceInfo.gitHead, total: counts.text + counts.person, counts, items }
    }
    return getGitSource()?.search(opts) ?? { query: opts.q ?? '', total: 0, counts: {}, items: [] }
  }

  function isAvailable() {
    return Boolean((monographPath && existsSync(monographPath)) || (recordDir && existsSync(recordDir)))
  }

  // recordDir is exposed so servers can check this record's own sheltered-gestation state.
  return { agentId, recordDir, isAvailable, getRecord, getEntity, getLineage, getWalkManifest, getRoomView, getLlmsTxt, search }
}
