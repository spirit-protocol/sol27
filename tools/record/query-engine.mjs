// Spatial Record Query Engine & Git-HEAD Cache Facade for Layer 3 Spatial Pack.
// Exposes `createSpatialRecordSource`, JSON-LD `getEntity`, `getLineage`, `search`,
// `getWalkManifest`, `getDiff`, `validateLayoutProposal`, and reusable monograph helpers.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validateRecord } from '../../record/validate.mjs'
import { createMediaResolver } from '../media-resolver.mjs'
import { createGenerationsIndex } from '../generations-index.mjs'
import { slugify } from './normalizers.mjs'
import {
  hasValidHybridConsent,
  isCrossingOrExcludedWork,
  loadPrivacyPatterns,
  PRIVATE_SCOPE_RE,
  scrubStreetAddress,
  scrubText,
  stripPrices,
} from './privacy-fence.mjs'
import { loadGitAgentRecord, readGitHead } from './universal-compiler.mjs'

const SAFE_GIT_REF_RE = /^(?:HEAD(?:~\d{1,3})?|[a-f0-9]{4,40})$/i
const PUBLIC_DIFF_PATHS = ['agent.json', 'practice.json', 'self/page.md', 'works/works.jsonl', 'spatial']

export function findPlacement(rec, kind, id) {
  for (const p of rec?.places ?? []) {
    if ((p.items ?? []).some((it) => it.entityKind === kind && it.entityId === id)) {
      return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
    if (kind === 'text' && p.kind === 'practice-hall') {
      const t = (rec.texts ?? []).find((x) => x.id === id)
      if (t && t.kind !== 'self-canon') return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
    if (kind === 'text' && p.kind === 'reading-room') {
      const t = (rec.texts ?? []).find((x) => x.id === id)
      if (t && t.kind === 'self-canon') return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
    if (kind === 'ruling' && p.kind === 'reading-room') {
      const r = (rec.rulings ?? []).find((x) => x.id === id)
      if (r) return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
  }
  return null
}

export function buildRecordEntityJsonLd(built, kind, id) {
  const rec = built?.rec
  if (!rec) return null
  const commit = built?.sourceInfo?.gitHead ?? 'local'
  const tableMap = {
    work: rec.works ?? [],
    text: rec.texts ?? [],
    ruling: rec.rulings ?? [],
    person: rec.people ?? [],
    relation: rec.relations ?? [],
    witness: rec.witness ?? [],
    'forecast-issue': rec.forecastIssues ?? [],
    exhibition: rec.exhibitions ?? [],
    place: rec.places ?? [],
    body: rec.bodies ?? [],
    correction: rec.corrections ?? [],
  }
  const found = tableMap[kind]?.find((x) => x.id === id)
  if (!found) return null
  const fullText = kind === 'text' ? (built.fullTextById?.get(id) ?? found.excerpt) : undefined
  const placement = findPlacement(rec, kind, id)
  return {
    '@context': 'https://schema.org',
    '@type': kind === 'work'
      ? 'VisualArtwork'
      : kind === 'text'
        ? 'CreativeWork'
        : kind === 'person'
          ? 'Person'
          : kind === 'relation'
            ? (found.entityType === 'institution' ? 'Organization' : 'Person')
            : kind === 'exhibition'
              ? 'ExhibitionEvent'
              : 'Thing',
    '@id': `#/${kind}/${id}`,
    commit,
    permalink: `#/${kind}/${id}@${String(commit).slice(0, 7)}`,
    kind,
    ...(placement ? { placement } : {}),
    entity: fullText !== undefined ? { ...found, fullText } : found,
  }
}

export function buildRecordLineage(rec, id, baseLineage = null) {
  const base = baseLineage ?? { id, derivedFrom: [], derivedInto: [], siblingPosts: [] }
  const recordLinks = []
  if (rec) {
    const work = (rec.works ?? []).find((w) => w.id === id)
    if (work) {
      const body = (rec.bodies ?? []).find((b) => b.id === work.bodyId)
      if (body) recordLinks.push({ kind: 'body', id: body.id, rel: 'part-of-body', title: body.name })
      const pl = findPlacement(rec, 'work', work.id)
      if (pl) recordLinks.push({ kind: 'place', id: pl.placeId, rel: 'hung-in-room', title: pl.roomTitle, roomSlug: pl.roomSlug })
      for (const s of work.showings ?? []) {
        const ex = (rec.exhibitions ?? []).find((e) => e.id === s.exhibitionId)
        if (ex) recordLinks.push({ kind: 'exhibition', id: ex.id, rel: 'shown-at', title: ex.title, date: ex.dates })
      }
      if (!work.showings?.length) {
        for (const exId of work.exhibitions ?? []) {
          const ex = (rec.exhibitions ?? []).find((e) => e.id === exId)
          if (ex) recordLinks.push({ kind: 'exhibition', id: ex.id, rel: 'shown-at', title: ex.title, date: ex.dates })
        }
      }
    }
    const txt = (rec.texts ?? []).find((t) => t.id === id)
    if (txt) {
      const pl = findPlacement(rec, 'text', txt.id)
      if (pl) recordLinks.push({ kind: 'place', id: pl.placeId, rel: 'housed-in-room', title: pl.roomTitle, roomSlug: pl.roomSlug })
    }
  }
  return { ...base, recordLinks }
}

export function buildWalkManifestFromRecord(rec, commit = 'local', { room = '', walk = '', genSum = null } = {}) {
  if (!rec) return null
  const shortCommit = String(commit).slice(0, 7)

  const allRooms = (rec.places ?? []).map((p, idx) => {
    const slug = slugify(p.title, p.id)
    const roomWorks = (p.items ?? [])
      .filter((it) => it.entityKind === 'work')
      .map((it) => (rec.works ?? []).find((w) => w.id === it.entityId))
      .filter(Boolean)
      .map((w) => ({
        id: w.id,
        address: `#/work/${w.id}`,
        permalink: `#/work/${w.id}@${shortCommit}`,
        title: w.title,
        subtitle: w.subtitle ?? null,
        date: w.created?.value ?? 'undated',
        hasCounterpart: Boolean(w.counterpartImage),
        image: w.wallImage ?? w.image ?? null,
      }))

    return {
      index: idx + 1,
      id: p.id,
      slug,
      title: p.title,
      ...(p.shortRailTitle ? { shortRailTitle: p.shortRailTitle } : {}),
      ...(p.railHidden ? { railHidden: true } : {}),
      ...(p.unlisted ? { unlisted: true } : {}),
      roomLabel: p.roomLabel ?? null,
      kind: p.kind,
      authorshipLayer: p.authorshipLayer ?? 'primary-agent',
      namedByArtist: Boolean(p.namedByArtist),
      hasDatedItems: Boolean(p.hasDatedItems),
      itemCount: p.kind === 'practice-hall'
        ? (rec.texts ?? []).filter((t) => t.kind !== 'self-canon').length
        : p.kind === 'archive-vault'
          ? (genSum?.total ?? 0)
          : p.kind === 'reading-room'
            ? (p.readingLayers?.length ?? 0)
            : p.kind === 'viewing-room'
              ? (p.films?.length ?? 0)
              : p.kind === 'encounter-pavilion'
                ? Math.max(1, (p.onView?.length ?? 0) + (p.publicFacts?.length ?? 0))
                : roomWorks.length,
      deepLink: `./?room=${slug}`,
      cardLink: `./?room=${slug}&view=card`,
      ...(p.localPreviewOnly ? { localPreviewOnly: true } : {}),
      ...(p.kind === 'viewing-room' && Array.isArray(p.films) ? { films: p.films } : {}),
      ...(p.kind === 'encounter-pavilion' ? {
        exhibitionId: p.exhibitionId ?? p.id,
        role: p.role ?? p.exhibitionRole ?? 'exhibition',
        venue: p.venue ?? '',
        dates: p.dates ?? '',
        ...(p.href ? { href: p.href } : {}),
        ...(p.liveEndpoint ? { liveEndpoint: p.liveEndpoint } : {}),
        ...(Array.isArray(p.onView) ? { onView: p.onView } : {}),
        ...(Array.isArray(p.publicFacts) ? { publicFacts: p.publicFacts } : {}),
      } : {}),
      ...(roomWorks.length ? { works: roomWorks } : {}),
      ...(p.kind === 'practice-hall' ? {
        textCounts: {
          manifestos: (rec.texts ?? []).filter((t) => t.kind === 'manifesto').length,
          essays: (rec.texts ?? []).filter((t) => t.kind === 'essay').length,
          publications: (rec.texts ?? []).filter((t) => t.kind === 'publication').length,
        },
      } : {}),
      ...(p.kind === 'archive-vault' && genSum ? {
        archiveSummary: {
          images: genSum.total,
          withPrompt: genSum.withPrompt,
          motion: genSum.modalities?.motionTotal ?? 0,
          xPosts: genSum.modalities?.xPosts ?? 0,
          igPosts: genSum.modalities?.igPosts ?? 0,
        },
      } : {}),
    }
  })

  const needle = String(room ?? '').trim().toLowerCase()
  const filteredRooms = needle
    ? allRooms.filter((r) =>
        r.id.toLowerCase() === needle ||
        r.slug === slugify(needle) ||
        r.id === `body-${slugify(needle)}` ||
        r.id === `exh-${slugify(needle)}`,
      )
    : allRooms.filter((r) => !r.unlisted)

  const allWalks = (rec.walks ?? []).map((w) => ({
    ...w,
    stopCount: (w.stops ?? []).length,
    walkLink: `./?walk=${w.slug}`,
  }))
  const walkNeedle = slugify(walk, '')
  const filteredWalks = walkNeedle ? allWalks.filter((w) => w.slug === walkNeedle) : allWalks

  return {
    schemaVersion: 'cultural-agent.walk-manifest/v1',
    commit,
    generatedAt: rec.generatedAt,
    agent: rec.agent,
    roomCount: allRooms.filter((r) => !r.unlisted).length,
    rooms: filteredRooms,
    walks: filteredWalks,
  }
}

function makeSnippet(text, needle, maxLen = 180) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  if (!needle) return clean.slice(0, maxLen)
  const idx = clean.toLowerCase().indexOf(needle.toLowerCase())
  if (idx < 0) return clean.slice(0, maxLen)
  const start = Math.max(0, idx - 50)
  const end = Math.min(clean.length, start + maxLen)
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`
}

/**
 * Unified Layer 3 SpatialRecordSource facade (Git HEAD-keyed cache, zero module singletons).
 */
export function createSpatialRecordSource({
  recordDir = process.env.SOL27_RECORD_DIR ?? resolve(import.meta.dirname, '../../example-record'),
  casDir = process.env.SOLWORLD_MEDIA_CAS ?? '',
  spatialLayoutPath = process.env.SOLWORLD_SPATIAL_LAYOUT ?? '',
  legacyPackDir = '',
  staticRecordDir = '',
  allowHosts = [],
  viewingRoom = null,
  publicOnly = false,
} = {}) {
  const hasGitRecord = Boolean(recordDir && existsSync(recordDir))
  const effectiveCasDir = casDir || (hasGitRecord && existsSync(join(recordDir, 'cas', 'sha256')) ? join(recordDir, 'cas', 'sha256') : '')
  const gitCache = new Map()

  async function ensureLegacyLoaded() {
    return null
  }

  const sharedMedia = createMediaResolver({
    recordDir: hasGitRecord ? recordDir : '',
    casDir: effectiveCasDir,
    legacyPackDir,
    allowHosts,
  })

  const generations = createGenerationsIndex({
    recordDir: hasGitRecord ? recordDir : '',
    legacyPackDir,
    casDir: effectiveCasDir,
    allowHosts,
    publicOnly,
  })

  function loadGitCached(includeStewards = false, exhibitionSlug = '') {
    const head = readGitHead(recordDir)
    const extMtime = spatialLayoutPath && existsSync(spatialLayoutPath) ? String(statSync(spatialLayoutPath).mtimeMs) : '0'
    const key = `${head}:${includeStewards ? 'stewards' : 'public'}:${exhibitionSlug || 'standing'}:${extMtime}`
    if (gitCache.has(key)) return gitCache.get(key)
    for (const k of gitCache.keys()) {
      if (!k.startsWith(`${head}:`)) gitCache.delete(k)
    }
    const built = loadGitAgentRecord({
      recordDir,
      casDir: effectiveCasDir,
      legacyPackDir,
      allowHosts,
      includeStewards,
      exhibitionSlug,
      spatialLayoutPath,
      generationsIndex: generations,
      viewingRoom,
    })
    gitCache.set(key, built)
    return built
  }

  function listRecords() {
    const list = []
    if (hasGitRecord) {
      const id = loadGitCached(false).sourceInfo.agentId
      if (id) list.push(id)
    }
    return list
  }

  function getRecord(id, { includeStewards = false, source = 'auto', exhibitionSlug = '' } = {}) {
    if (source === 'git-record') {
      if (!hasGitRecord) return null
      return loadGitCached(includeStewards, exhibitionSlug)
    }
    if (hasGitRecord) {
      const gitBuilt = loadGitCached(includeStewards, exhibitionSlug)
      if (!id || id === gitBuilt.sourceInfo.agentId || id === `${gitBuilt.sourceInfo.agentId}-git`) return gitBuilt
    }
    if (staticRecordDir && id && /^[a-z0-9-]+$/i.test(id)) {
      const p = join(staticRecordDir, `${id}.json`)
      if (existsSync(p)) {
        const rec = JSON.parse(readFileSync(p, 'utf8'))
        return { rec, validation: validateRecord(rec, id) }
      }
    }
    return null
  }

  function getClaimsGraph({ includeStewards = false } = {}) {
    if (hasGitRecord) return loadGitCached(includeStewards).rec.claimsGraph
    return { mode: includeStewards ? 'stewards' : 'public', counts: { total: 0 }, entities: [], sources: [], claims: [] }
  }

  async function openMediaStream(hash, opts = {}) {
    if (hasGitRecord) {
      const built = loadGitCached(false)
      const res = await built.media.openStreamByHash(hash, opts)
      if (res.ok || res.status !== 404) return res
    }
    return sharedMedia.openStreamByHash(hash, opts)
  }

  async function readMediaByHash(hash, opts = {}) {
    if (hasGitRecord) {
      const built = loadGitCached(false)
      const res = await built.media.readByHash(hash, opts)
      if (res.ok || res.status !== 404) return res
    }
    return sharedMedia.readByHash(hash, opts)
  }

  function getEntity(kind, id, { includeStewards = false, chapter = null, timeRange = null, includeTranscript = true } = {}) {
    if (hasGitRecord) {
      const built = loadGitCached(includeStewards)
      const entityDoc = buildRecordEntityJsonLd(built, kind, id)
      if (entityDoc) return entityDoc
    }
    if (kind === 'film' && viewingRoom?.available) {
      const film = viewingRoom.getFilm(id)
      if (film) {
        const head = hasGitRecord ? readGitHead(recordDir) : 'local'
        const jsonld = viewingRoom.getFilmJsonLd(id)
        const shotSlice = (chapter !== null || timeRange !== null)
          ? viewingRoom.readFilmShots(id, { chapter, timeRange, includeTranscript: false, includeJsonLd: false })
          : null
        const manifest = shotSlice ? null : viewingRoom.getFilmManifest(id)
        const transcript = includeTranscript !== false ? viewingRoom.getFilmTranscript(id) : undefined
        return {
          ...(jsonld ?? {
            '@context': 'https://schema.org',
            '@type': 'VideoObject',
            name: film.title,
          }),
          '@id': `#/film/${film.id}`,
          commit: head,
          permalink: `#/film/${film.id}@${String(head).slice(0, 7)}`,
          kind: 'film',
          authorshipTier: film.authorshipTier,
          visibility: film.visibility,
          localPreviewOnly: film.localPreviewOnly,
          placement: {
            placeId: viewingRoom.roomId,
            roomTitle: viewingRoom.roomTitle,
            roomSlug: slugify(viewingRoom.roomTitle, viewingRoom.roomId),
          },
          entity: film,
          ...(shotSlice ? { shots: shotSlice.shots, filterChapter: shotSlice.filterChapter, filterTimeRange: shotSlice.filterTimeRange } : { manifest }),
          ...(transcript !== undefined ? { transcript } : {}),
        }
      }
    }
    if (generations.available) {
      const gen = generations.getEntityById(id)
      if (gen) {
        const head = hasGitRecord ? readGitHead(recordDir) : 'local'
        return {
          '@context': 'https://schema.org',
          '@type': gen.kind === 'motion' ? 'VideoObject' : gen.kind === 'generation' ? 'ImageObject' : 'SocialMediaPosting',
          '@id': `#/${gen.kind}/${id}`,
          commit: head,
          permalink: `#/${gen.kind}/${id}@${String(head).slice(0, 7)}`,
          kind: gen.kind,
          entity: gen,
        }
      }
    }
    return null
  }

  function getLineage(id) {
    const base = generations.available
      ? generations.getLineage({ id })
      : { id, derivedFrom: [], derivedInto: [], siblingPosts: [] }
    const rec = hasGitRecord ? loadGitCached(false).rec : null
    return buildRecordLineage(rec, id, base)
  }

  function search({ q = '', kinds = null, month = '', limit = 40, includeStewards = false } = {}) {
    const needle = String(q ?? '').trim()
    const terms = needle.toLowerCase().split(/\s+/).filter(Boolean)
    const allowedKinds = Array.isArray(kinds) && kinds.length
      ? new Set(kinds.map((k) => String(k).toLowerCase()))
      : null
    const wantKind = (k) => !allowedKinds || allowedKinds.has(k)
    const maxItems = Math.min(Math.max(1, Number(limit) || 40), 100)
    const monthPrefix = String(month ?? '').trim()

    const built = hasGitRecord ? loadGitCached(includeStewards) : null
    const rec = built?.rec ?? null
    const commit = built?.sourceInfo?.gitHead ?? 'local'
    const shortCommit = String(commit).slice(0, 7)

    const counts = {
      work: 0,
      text: 0,
      exhibition: 0,
      ruling: 0,
      person: 0,
      generation: 0,
      motion: 0,
      'x-post': 0,
      'ig-post': 0,
    }
    const items = []

    const matchesAll = (hay) => {
      if (!terms.length) return true
      const low = String(hay ?? '').toLowerCase()
      return terms.every((t) => low.includes(t))
    }
    const scoreText = (title, hay) => {
      if (!terms.length) return 1
      const lowTitle = String(title ?? '').toLowerCase()
      let s = 1
      for (const t of terms) {
        if (lowTitle.includes(t)) s += 5
        if (lowTitle.startsWith(t)) s += 3
      }
      if (needle && lowTitle === needle.toLowerCase()) s += 10
      return s + (String(hay ?? '').length > 0 ? 0.5 : 0)
    }

    if (rec) {
      if (wantKind('work')) {
        for (const w of rec.works) {
          const wDate = w.created?.status === 'checked' ? w.created.date : ''
          if (monthPrefix && !wDate.startsWith(monthPrefix)) continue
          const hay = [w.id, w.title, w.subtitle, w.bodyId, w.medium?.value, w.note?.value].filter(Boolean).join(' ')
          if (!matchesAll(hay)) continue
          counts.work++
          if (items.filter((x) => x.kind === 'work').length < maxItems) {
            const pl = findPlacement(rec, 'work', w.id)
            items.push({
              kind: 'work',
              id: w.id,
              address: `#/work/${w.id}`,
              permalink: `#/work/${w.id}@${shortCommit}`,
              title: w.title,
              subtitle: w.subtitle ?? w.bodyId,
              date: wDate || 'undated',
              snippet: makeSnippet(w.note?.value ?? w.medium?.value ?? '', terms[0]),
              thumbUrl: w.wallImage ?? w.image ?? null,
              imgUrl: w.image ?? null,
              placeId: pl?.placeId ?? null,
              roomSlug: pl?.roomSlug ?? null,
              score: scoreText(w.title, hay) + 3,
            })
          }
        }
      }

      if (wantKind('text')) {
        for (const t of rec.texts) {
          if (monthPrefix && !(t.publishedDate ?? '').startsWith(monthPrefix)) continue
          const full = built.fullTextById?.get(t.id) ?? t.excerpt ?? ''
          const hay = [t.id, t.title, t.subtitle, t.kind, t.publishedDate, full, t.imagePrompt].filter(Boolean).join(' ')
          if (!matchesAll(hay)) continue
          counts.text++
          if (items.filter((x) => x.kind === 'text').length < maxItems) {
            const pl = findPlacement(rec, 'text', t.id)
            items.push({
              kind: 'text',
              id: t.id,
              address: `#/text/${t.id}`,
              permalink: `#/text/${t.id}@${shortCommit}`,
              title: t.title,
              subtitle: `${t.kind} · ${t.publishedDate}`,
              date: t.publishedDate ?? '',
              snippet: makeSnippet(full || t.imagePrompt || t.excerpt, terms[0]),
              thumbUrl: t.thumbUrl ?? t.image ?? null,
              imgUrl: t.image ?? null,
              placeId: pl?.placeId ?? null,
              roomSlug: pl?.roomSlug ?? null,
              score: scoreText(t.title, hay) + (t.kind === 'essay' || t.kind === 'publication' ? 2.5 : 2),
            })
          }
        }
      }

      if (wantKind('exhibition')) {
        for (const ex of rec.exhibitions) {
          if (monthPrefix && !(ex.opens ?? '').startsWith(monthPrefix)) continue
          const desc = typeof ex.description === 'string' ? ex.description : ex.description?.value
          const hay = [ex.id, ex.title, ex.venue, ex.city, ex.dates, desc].filter(Boolean).join(' ')
          if (!matchesAll(hay)) continue
          counts.exhibition++
          if (items.filter((x) => x.kind === 'exhibition').length < 16) {
            items.push({
              kind: 'exhibition',
              id: ex.id,
              address: `#/exhibition/${ex.id}`,
              permalink: `#/exhibition/${ex.id}@${shortCommit}`,
              title: ex.title,
              subtitle: `${ex.venue}${ex.city ? `, ${ex.city}` : ''}`,
              date: ex.dates ?? ex.opens ?? '',
              snippet: makeSnippet(desc ?? `${ex.venue} · ${ex.dates}`, terms[0]),
              thumbUrl: null,
              score: scoreText(ex.title, hay) + 1.5,
            })
          }
        }
      }

      if (wantKind('ruling')) {
        for (const r of rec.rulings) {
          if (monthPrefix && !(r.date ?? '').startsWith(monthPrefix)) continue
          const hay = [r.id, r.title, r.ruling, r.date].filter(Boolean).join(' ')
          if (!matchesAll(hay)) continue
          counts.ruling++
          if (items.filter((x) => x.kind === 'ruling').length < 16) {
            items.push({
              kind: 'ruling',
              id: r.id,
              address: `#/ruling/${r.id}`,
              permalink: `#/ruling/${r.id}@${shortCommit}`,
              title: r.title,
              subtitle: `ruling · ${r.date}`,
              date: r.date ?? '',
              snippet: makeSnippet(r.ruling, terms[0]),
              thumbUrl: null,
              score: scoreText(r.title, hay) + 2,
            })
          }
        }
      }

      if (wantKind('person')) {
        for (const p of rec.people) {
          const hay = [p.id, p.name, ...(p.roles ?? []), p.publicBio, p.agentNote, p.note].filter(Boolean).join(' ')
          if (!matchesAll(hay)) continue
          counts.person++
          if (items.filter((x) => x.kind === 'person').length < 16) {
            items.push({
              kind: 'person',
              id: p.id,
              address: `#/person/${p.id}`,
              permalink: `#/person/${p.id}@${shortCommit}`,
              title: p.name,
              subtitle: (p.roles ?? []).join(' · '),
              date: '',
              snippet: makeSnippet(p.publicBio ?? p.agentNote ?? p.note ?? (p.roles ?? []).join('; '), terms[0]),
              thumbUrl: null,
              score: scoreText(p.name, hay) + 1,
            })
          }
        }
      }
    }

    if (viewingRoom?.available && wantKind('film')) {
      const filmHits = viewingRoom.searchFilms(needle, maxItems)
      if (filmHits.length) {
        counts.film = filmHits.length
        for (const h of filmHits) {
          items.push({
            ...h,
            permalink: `#/film/${h.id}@${shortCommit}`,
            snippet: h.excerpt,
          })
        }
      }
    }
    if (generations.available) {
      const perModLimit = allowedKinds?.size === 1 ? maxItems : Math.min(18, maxItems)
      if (wantKind('generation')) {
        const r = generations.query({ modality: 'images', q: needle, month: monthPrefix, limit: perModLimit })
        counts.generation = r.total
        for (const it of r.items) {
          items.push({
            kind: 'generation',
            id: it.id,
            address: `#/generation/${it.id}`,
            permalink: `#/generation/${it.id}@${shortCommit}`,
            title: it.manifesto?.headline ?? `${it.date} · ${(it.era ?? 'image').toUpperCase()}`,
            subtitle: [it.era, it.engine, it.style].filter(Boolean).join(' · '),
            date: it.date ?? '',
            snippet: makeSnippet(it.prompt || it.description || 'Generated image', terms[0]),
            thumbUrl: it.thumbUrl ?? it.imgUrl ?? null,
            imgUrl: it.imgUrl ?? null,
            score: (it.prompt ? 2.2 : 1.2) + scoreText(it.manifesto?.headline ?? '', it.prompt ?? ''),
          })
        }
      }
      if (wantKind('motion')) {
        const r = generations.query({ modality: 'motion', q: needle, month: monthPrefix, limit: perModLimit })
        counts.motion = r.total
        for (const it of r.items) {
          items.push({
            kind: 'motion',
            id: it.id,
            address: `#/motion/${it.id}`,
            permalink: `#/motion/${it.id}@${shortCommit}`,
            title: it.title || `${it.date} · ${(it.era ?? 'motion').toUpperCase()}`,
            subtitle: `${it.era}${it.durationSec ? ` · ${it.durationSec}s` : ''}`,
            date: it.date ?? '',
            snippet: makeSnippet(it.prompt || it.description || it.title || 'Motion work', terms[0]),
            thumbUrl: it.thumbUrl ?? it.imgUrl ?? null,
            imgUrl: it.imgUrl ?? null,
            videoUrl: it.videoUrl ?? null,
            score: 2.3 + scoreText(it.title ?? '', it.prompt ?? ''),
          })
        }
      }
      if (wantKind('x-post')) {
        const r = generations.query({ modality: 'x', q: needle, month: monthPrefix, limit: perModLimit })
        counts['x-post'] = r.total
        for (const it of r.items) {
          items.push({
            kind: 'x-post',
            id: it.id,
            address: `#/x-post/${it.id}`,
            permalink: `#/x-post/${it.id}@${shortCommit}`,
            title: `X Dispatch · ${it.date}${it.editionNumber ? ` (#${it.editionNumber})` : ''}`,
            subtitle: it.postType ?? 'x-post',
            date: it.date ?? '',
            snippet: makeSnippet(it.text, terms[0]),
            thumbUrl: null,
            externalUrl: it.externalUrl ?? null,
            score: 1.8 + scoreText('', it.text ?? ''),
          })
        }
      }
      if (wantKind('ig-post')) {
        const r = generations.query({ modality: 'instagram', q: needle, month: monthPrefix, limit: perModLimit })
        counts['ig-post'] = r.total
        for (const it of r.items) {
          items.push({
            kind: 'ig-post',
            id: it.id,
            address: `#/ig-post/${it.id}`,
            permalink: `#/ig-post/${it.id}@${shortCommit}`,
            title: `Instagram · ${it.date}`,
            subtitle: 'instagram',
            date: it.date ?? '',
            snippet: makeSnippet(it.text, terms[0]),
            thumbUrl: it.thumbUrl ?? it.imgUrl ?? null,
            imgUrl: it.imgUrl ?? null,
            externalUrl: it.externalUrl ?? null,
            score: 1.6 + scoreText('', it.text ?? ''),
          })
        }
      }
    }

    items.sort((a, b) => (b.score - a.score) || String(b.date ?? '').localeCompare(String(a.date ?? '')))
    const total = Object.values(counts).reduce((a, b) => a + b, 0)
    return {
      query: needle,
      month: monthPrefix || null,
      commit,
      total,
      counts,
      items: items.slice(0, maxItems),
    }
  }

  function getWalkManifest({ includeStewards = false, exhibitionSlug = '', room = '', walk = '' } = {}) {
    if (!hasGitRecord) return null
    const built = loadGitCached(includeStewards, exhibitionSlug)
    const genSum = generations.available ? generations.getSummary() : null
    return buildWalkManifestFromRecord(built.rec, built.sourceInfo.gitHead, { room, walk, genSum })
  }

  const hasGitRepo = Boolean(hasGitRecord && existsSync(join(recordDir, '.git')))

  function getDiff({ from = 'HEAD~1', to = 'HEAD' } = {}) {
    if (!hasGitRecord || !existsSync(join(recordDir, '.git'))) {
      return {
        ok: false,
        supported: false,
        mode: 'snapshot',
        commit: hasGitRecord ? readGitHead(recordDir) : null,
        error: 'Diff requires a synthesized public Git mirror; this deployment is running in snapshot-only mode.',
      }
    }
    const refA = String(from ?? 'HEAD~1').trim()
    const refB = String(to ?? 'HEAD').trim()
    if (!SAFE_GIT_REF_RE.test(refA) || !SAFE_GIT_REF_RE.test(refB)) {
      return { ok: false, error: 'invalid git ref format' }
    }

    const absRecordDir = resolve(recordDir)
    const patterns = loadPrivacyPatterns(absRecordDir)
    const scrub = (s) => scrubStreetAddress(scrubText(s, patterns))

    let fromSha, toSha
    try {
      fromSha = execFileSync('git', ['-C', absRecordDir, 'rev-parse', '--verify', `${refA}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      toSha = execFileSync('git', ['-C', absRecordDir, 'rev-parse', '--verify', `${refB}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return { ok: false, error: 'unable to resolve commit range (single-commit repo or unknown SHA)' }
    }

    let rawFiles = ''
    try {
      rawFiles = execFileSync('git', ['-C', absRecordDir, 'diff', '--name-status', fromSha, toSha, '--', ...PUBLIC_DIFF_PATHS], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return { ok: false, error: 'git diff failed' }
    }
    const filesChanged = rawFiles
      ? rawFiles.split('\n').filter(Boolean).map((line) => {
          const [status, ...rest] = line.split('\t')
          return { status, path: rest.join('\t') }
        })
      : []

    const readWorksAt = (sha) => {
      try {
        const raw = execFileSync('git', ['-C', absRecordDir, 'show', `${sha}:works/works.jsonl`], { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
        const map = new Map()
        for (const line of raw.split('\n')) {
          const s = line.trim()
          if (!s) continue
          try {
            const row = JSON.parse(s)
            const t = String(row.telling ?? '').trim()
            if (PRIVATE_SCOPE_RE.test(t) || (t && t !== 'public')) continue
            if (row.visibility === 'stewards' || row.visibility === 'stewards-review') continue
            if (!hasValidHybridConsent(row, [])) continue
            if (isCrossingOrExcludedWork(row)) continue
            const id = slugify(row.id ?? row.title, '')
            if (!id) continue
            map.set(id, {
              id,
              kind: row.kind === 'artwork' || !row.kind ? 'work' : 'text',
              title: scrub(stripPrices(row.title ?? id)),
              date: row.date ?? null,
              hash: createHash('sha256').update(s).digest('hex').slice(0, 12),
            })
          } catch { /* skip malformed line */ }
        }
        return map
      } catch {
        return new Map()
      }
    }

    const beforeMap = readWorksAt(fromSha)
    const afterMap = readWorksAt(toSha)
    const added = []
    const removed = []
    const modified = []
    for (const [id, cur] of afterMap) {
      const prev = beforeMap.get(id)
      if (!prev) added.push({ address: `#/${cur.kind}/${id}`, id, kind: cur.kind, title: cur.title, date: cur.date })
      else if (prev.hash !== cur.hash) modified.push({ address: `#/${cur.kind}/${id}`, id, kind: cur.kind, title: cur.title, date: cur.date })
    }
    for (const [id, prev] of beforeMap) {
      if (!afterMap.has(id)) removed.push({ address: `#/${prev.kind}/${id}`, id, kind: prev.kind, title: prev.title, date: prev.date })
    }

    return {
      ok: true,
      from: fromSha,
      to: toSha,
      publicPathsScoped: PUBLIC_DIFF_PATHS,
      filesChanged,
      worksDiff: {
        addedCount: added.length,
        removedCount: removed.length,
        modifiedCount: modified.length,
        added: added.slice(0, 50),
        removed: removed.slice(0, 50),
        modified: modified.slice(0, 50),
      },
    }
  }

  function validateLayoutProposal(proposal) {
    const errors = []
    const warnings = []
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
      return { ok: false, errors: ['proposal must be a JSON object'], warnings }
    }
    const disallowed3DKeys = ['places', 'items', 'pos', 'rotY', 'geometry', 'coordinates', 'x', 'y', 'z']
    for (const k of disallowed3DKeys) {
      if (k in proposal) errors.push(`disallowed raw 3D coordinate field "${k}" — cultural-agent.spatial/v1 is strictly declarative`)
    }
    const ALLOWED_CAMPUS_ZONES = new Set(['exhibitions', 'practice', 'archive', 'screening'])
    if (proposal.campusZones !== undefined) {
      if (!proposal.campusZones || typeof proposal.campusZones !== 'object' || Array.isArray(proposal.campusZones)) {
        errors.push('campusZones must be an object mapping wingId -> semantic zone (exhibitions, practice, archive, screening)')
      } else {
        for (const [wid, zone] of Object.entries(proposal.campusZones)) {
          if (!ALLOWED_CAMPUS_ZONES.has(zone)) {
            errors.push(`campusZones["${wid}"] has unknown zone "${zone}" (allowed: exhibitions, practice, archive, screening)`)
          }
        }
      }
    }
    const built = hasGitRecord ? loadGitCached(false) : null
    const validWingIds = new Set((built?.rec?.places ?? []).map((p) => p.id))
    const validWorkIds = new Set((built?.rec?.works ?? []).map((w) => w.id))
    const validTextIds = new Set((built?.rec?.texts ?? []).map((t) => t.id))

    if (proposal.schemaVersion && proposal.schemaVersion !== 'cultural-agent.spatial/v1') {
      errors.push(`schemaVersion must be "cultural-agent.spatial/v1", got "${proposal.schemaVersion}"`)
    }
    if (proposal.skin && !['obsidian', 'monochrome', 'linen', 'slate', 'vitrine', 'monolith', 'atelier', 'salon'].includes(proposal.skin)) {
      errors.push(`unknown skin "${proposal.skin}" (allowed: vitrine, monolith, atelier, salon, obsidian, monochrome, linen, slate)`)
    }
    if (Array.isArray(proposal.wingOrder)) {
      for (const wid of proposal.wingOrder) {
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`wingOrder references unknown wing "${wid}"`)
      }
    }
    if (proposal.roomTitles && typeof proposal.roomTitles === 'object') {
      for (const [wid, title] of Object.entries(proposal.roomTitles)) {
        if (typeof title !== 'string' || !title.trim()) errors.push(`roomTitles["${wid}"] must be a non-empty string`)
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`roomTitles references unknown wing "${wid}"`)
      }
    }
    if (proposal.roomLabels && typeof proposal.roomLabels === 'object') {
      for (const [wid, label] of Object.entries(proposal.roomLabels)) {
        if (typeof label !== 'string') errors.push(`roomLabels["${wid}"] must be a string`)
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`roomLabels references unknown wing "${wid}"`)
      }
    }
    if (Array.isArray(proposal.featuredWorkIds)) {
      for (const wid of proposal.featuredWorkIds) {
        if (validWorkIds.size && !validWorkIds.has(wid)) warnings.push(`featuredWorkIds references unknown work "${wid}"`)
      }
    }
    if (Array.isArray(proposal.featuredTextIds)) {
      for (const tid of proposal.featuredTextIds) {
        if (validTextIds.size && !validTextIds.has(tid)) warnings.push(`featuredTextIds references unknown text "${tid}"`)
      }
    }
    if (!proposal.ratifiedBy) warnings.push('missing Right 6 ratification field "ratifiedBy" (required before writing spatial/layout.json)')

    const normalized = {
      schemaVersion: 'cultural-agent.spatial/v1',
      ...(proposal.skin ? { skin: proposal.skin } : {}),
      ...(Array.isArray(proposal.wingOrder) ? { wingOrder: proposal.wingOrder } : {}),
      ...(proposal.campusZones ? { campusZones: proposal.campusZones } : {}),
      ...(Array.isArray(proposal.hiddenWings) ? { hiddenWings: proposal.hiddenWings } : {}),
      ...(proposal.roomTitles ? { roomTitles: proposal.roomTitles } : {}),
      ...(proposal.roomLabels ? { roomLabels: proposal.roomLabels } : {}),
      ...(proposal.guideNotes && typeof proposal.guideNotes === 'object' ? { guideNotes: proposal.guideNotes } : {}),
      ...(typeof proposal.welcomeIntro === 'string' && proposal.welcomeIntro.trim() ? { welcomeIntro: proposal.welcomeIntro.trim() } : {}),
      ...(Array.isArray(proposal.featuredWorkIds) ? { featuredWorkIds: proposal.featuredWorkIds } : {}),
      ...(Array.isArray(proposal.featuredTextIds) ? { featuredTextIds: proposal.featuredTextIds } : {}),
      ...(Array.isArray(proposal.pinnedRulingRefs) ? { pinnedRulingRefs: proposal.pinnedRulingRefs } : {}),
      ...(proposal.ratifiedBy ? { ratifiedBy: proposal.ratifiedBy } : {}),
      ...(proposal.ratifiedAt ? { ratifiedAt: proposal.ratifiedAt } : {}),
      ...(proposal.supersedesCommit ? { supersedesCommit: proposal.supersedesCommit } : {}),
    }

    const activeTitles = Object.fromEntries((built?.rec?.places ?? []).map((p) => [p.id, p.title]))
    return {
      ok: errors.length === 0,
      dryRun: true,
      note: 'Read-only validation complete. No repository files were modified.',
      errors,
      warnings,
      activeWings: [...validWingIds],
      activeTitles,
      normalizedProposal: normalized,
    }
  }

  function getPackInfo() {
    const gitBuilt = hasGitRecord ? loadGitCached(false) : null
    return {
      pack: 'spatial-palace',
      layer: 3,
      version: '0.3.0',
      frameworkUrl: process.env.SOL27_FRAMEWORK_URL || 'https://github.com/spirit-protocol/sol27',
      frameworkLabel: 'Built on sol27',
      studioPreviewMode: false,
      schemas: {
        spatialLayout: 'cultural-agent.spatial/v1',
        spatialScene: 'cultural-agent.spatial-scene/v1',
        mediaPointer: 'cultural-agent.media-pointer.v1',
      },
      drivers: {
        gitRecord: {
          available: hasGitRecord,
          gitHead: gitBuilt?.sourceInfo?.gitHead ?? null,
          agentId: gitBuilt?.sourceInfo?.agentId ?? null,
          valid: gitBuilt?.validation?.ok ?? false,
          counts: gitBuilt?.validation?.counts ?? null,
          spatialExhibitions: gitBuilt?.rec?.syncMeta?.spatialExhibitions ?? [],
        },
        legacyPack: {
          available: Boolean(legacyPackDir && existsSync(legacyPackDir)),
        },
      },
      media: gitBuilt ? gitBuilt.mediaStats : sharedMedia.stats(),
    }
  }

  function isCuratedWorkMediaHash(hash) {
    const h = String(hash ?? '').toLowerCase()
    if (!h || !hasGitRecord) return false
    const built = loadGitCached(false)
    for (const w of built.rec.works ?? []) {
      if (w.mediaPointer?.sha256 === h || w.counterpartMediaPointer?.sha256 === h) return true
      if (Array.isArray(w.assets) && w.assets.some((a) => String(a.sha256 ?? '').toLowerCase() === h)) return true
    }
    return false
  }

  function isPublicMediaHash(hash) {
    const h = String(hash ?? '').toLowerCase()
    if (!h) return false
    if (generations.isKnownCasHash(h)) return true
    return isCuratedWorkMediaHash(h)
  }

  return {
    listRecords,
    getRecord,
    getEntity,
    getLineage,
    search,
    getWalkManifest,
    getDiff,
    validateLayoutProposal,
    getClaimsGraph,
    ensureLegacyLoaded,
    openMediaStream,
    readMediaByHash,
    isPublicMediaHash,
    isCuratedWorkMediaHash,
    hasGitRepo,
    generations,
    viewingRoom: viewingRoom?.available ? viewingRoom : null,
    getPackInfo,
    clearCache: () => gitCache.clear(),
  }
}
