#!/usr/bin/env node
// Zero-dependency Read-Only MCP Server (JSON-RPC 2.0 over stdio) for sol27 Layer 3 Spatial Pack.
// Gives any cultural agent, curator, or studio tool a clean, commit-pinned interface
// to walk rooms programmatically (zero browser, zero PNGs), search, cite, trace cross-modal
// lineage, diff commits, and validate layout proposals.
//
// Strictly read-only & public-fenced (zero sealed counts, zero private dirs, zero writes).
//
// Usage:
//   Local plain-Git record:
//     node mcp-server.mjs [--record-dir ./example-record] [--cas-dir ...] [--pack-dir ...] [--spatial-layout ...] [--no-legacy]
//   Zero-clone remote museum (HTTPS or loopback HTTP):
//     node mcp-server.mjs --url https://your-museum.example
//   A local record in sheltered gestation is refused unless --allow-gestation-preview (or
//   SOL27_ALLOW_GESTATION_PREVIEW=1) is given; the check runs at start and on every request.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  createSpatialRecordSource,
  matchNaturalQuery,
  SPATIAL_PACK_VERSION,
  tokenizeNaturalQuery,
} from './tools/record-adapter.mjs'
import { createViewingRoomRegistry } from './tools/viewing-room.mjs'
import { slugify } from './tools/record/normalizers.mjs'
import {
  createShelterProbe,
  envAllowsGestationPreview,
  GESTATION_PREVIEW_FLAG,
  gestationRefusalMessage,
} from './tools/record/gestation.mjs'
import {
  approachTarget,
  buildLlmsTxt,
  buildRoomView,
  displayRoomKind,
  projectRoomView,
  ROOM_VIEW_SCHEMA_VERSION,
} from './tools/room-view.mjs'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'sol27-spatial-pack', version: SPATIAL_PACK_VERSION }

export const MCP_READ_FILM_TOOL = {
  name: 'read_film',
  description: 'Read a Viewing Room film shot by shot without playing video (manifest chapters, shot list, spoken sentences with timecodes, optional full transcript and Schema.org VideoObject JSON-LD).',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Film ID (e.g. "studio-film-01")' },
      chapter: { type: 'number', description: 'Optional chapter number (e.g. 1..5) to filter shots' },
      includeTranscript: { type: 'boolean', description: 'Include full Markdown transcript (default false)' },
      includeJsonLd: { type: 'boolean', description: 'Include Schema.org VideoObject JSON-LD (default false)' },
    },
    required: ['id'],
  },
}

const CORE_SEARCH_KINDS = ['work', 'text', 'exhibition', 'ruling', 'claim', 'person']
const CORE_CITE_KINDS = ['work', 'text', 'exhibition', 'ruling', 'claim', 'person', 'relation', 'place', 'body', 'correction']
const LEGACY_GENERATION_KINDS = ['generation', 'motion', 'x-post', 'ig-post']

export function parseMcpTarget(rawTarget) {
  let s = String(rawTarget ?? '').trim()
  if (!s) return { kind: null, id: '' }
  // Handle full URLs with hash fragments (e.g. https://site/#/work/foo@abc1234)
  const hashIdx = s.indexOf('#/')
  if (hashIdx >= 0) {
    s = s.slice(hashIdx + 2)
  } else {
    s = s.replace(/^#\/?/, '').replace(/^\/+/, '')
  }
  // Strip optional @commit pin
  const atIdx = s.indexOf('@')
  if (atIdx > 0) s = s.slice(0, atIdx)
  s = s.trim()
  const slashIdx = s.indexOf('/')
  if (slashIdx > 0) {
    const kind = s.slice(0, slashIdx).trim().toLowerCase()
    const id = s.slice(slashIdx + 1).trim()
    return { kind: kind || null, id }
  }
  return { kind: null, id: s }
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

function isBlockedSsrfHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === '0.0.0.0' || h === '::') return true
  if (h.startsWith('169.254.')) return true
  if (h.startsWith('fe80:')) return true
  if (h === 'metadata.google.internal' || h === 'metadata') return true
  return false
}

export function validateRemoteMuseumUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl ?? '').trim())
  } catch {
    throw new Error(`Invalid remote museum URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed URL scheme "${parsed.protocol}" (only https: or loopback http: allowed)`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Remote museum URL must not contain embedded credentials')
  }
  if (isBlockedSsrfHost(parsed.hostname)) {
    throw new Error(`Disallowed remote host: ${parsed.hostname}`)
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`Insecure http:// is only allowed for loopback hosts; use https:// for ${parsed.hostname}`)
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${cleanPath}`
}

/**
 * Zero-Clone Remote HTTP Source for any live deployed sol27 / SolWorld museum.
 * Fetches public JSON endpoints over HTTPS (or loopback HTTP) with timeout, SSRF/scheme validation,
 * and a lightweight TTL cache so walking rooms is sub-millisecond after the first room fetch.
 */
export function createRemoteSpatialSource(remoteUrl, { timeoutMs = 10000, cacheTtlMs = 60000, fetchImpl = fetch } = {}) {
  const baseUrl = validateRemoteMuseumUrl(remoteUrl)
  const cache = new Map()

  async function safeFetch(relPath, { acceptText = false } = {}) {
    const cleanRel = String(relPath ?? '').replace(/^\/+/, '')
    const fullUrl = `${baseUrl}/${cleanRel}`
    const cacheKey = `${acceptText ? 'txt' : 'json'}:${fullUrl}`
    const cached = cache.get(cacheKey)
    if (cached && Date.now() - cached.at < cacheTtlMs) {
      return cached.value
    }

    let currentUrl = fullUrl
    let res = null
    for (let hop = 0; hop < 4; hop++) {
      validateRemoteMuseumUrl(currentUrl)
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), timeoutMs)
      try {
        res = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: ac.signal,
          headers: { accept: acceptText ? 'text/plain, */*' : 'application/json' },
        })
      } finally {
        clearTimeout(timer)
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location')
        if (!loc) break
        currentUrl = new URL(loc, currentUrl).href
        continue
      }
      break
    }

    if (!res || !res.ok) {
      return { ok: false, status: res?.status ?? 502, data: null }
    }
    const data = acceptText ? await res.text() : await res.json()
    const value = { ok: true, status: res.status, data }
    if (cache.size >= 128) cache.delete(cache.keys().next().value)
    cache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  async function getPackInfo() {
    const r = await safeFetch('api/pack-info.json')
    return r.ok ? r.data : null
  }

  async function getCompiledRecord() {
    const info = await getPackInfo()
    const agentId = info?.drivers?.gitRecord?.agentId
    if (agentId && /^[a-z0-9-]+$/i.test(agentId)) {
      const r = await safeFetch(`record/${encodeURIComponent(agentId)}.json`)
      if (r.ok && r.data) return { rec: r.data, commit: info?.drivers?.gitRecord?.gitHead ?? 'remote' }
    }
    const listRes = await safeFetch('records.json')
    const firstId = Array.isArray(listRes.data) ? listRes.data[0] : null
    if (firstId && /^[a-z0-9-]+$/i.test(firstId)) {
      const r = await safeFetch(`record/${encodeURIComponent(firstId)}.json`)
      if (r.ok && r.data) return { rec: r.data, commit: r.data?.syncMeta?.gitHead ?? 'remote' }
    }
    return null
  }

  async function getWalkManifest({ room = '', walk = '' } = {}) {
    const r = await safeFetch('api/walk-manifest.json')
    if (!r.ok || !r.data) return null
    const base = structuredClone(r.data)
    const needle = String(room ?? '').trim().toLowerCase()
    if (needle && Array.isArray(base.rooms)) {
      const sl = slugify(needle, '')
      base.rooms = base.rooms.filter(
        (rm) =>
          String(rm.id ?? '').toLowerCase() === needle ||
          rm.slug === sl ||
          rm.id === `body-${sl}` ||
          rm.id === `exh-${sl}`,
      )
    }
    const walkNeedle = slugify(walk, '')
    if (walkNeedle && Array.isArray(base.walks)) {
      base.walks = base.walks.filter((w) => w.slug === walkNeedle)
    }
    return base
  }

  async function getRoomView(placeOrSlug) {
    const manifest = await getWalkManifest({})
    const raw = String(placeOrSlug ?? '').trim()
    let targetSlug = ''
    if (!raw) {
      targetSlug = manifest?.rooms?.[0]?.slug ?? ''
    } else if (manifest?.rooms?.length) {
      const low = raw.toLowerCase()
      const sl = slugify(raw, '')
      const found = manifest.rooms.find(
        (rm) =>
          String(rm.id ?? '').toLowerCase() === low ||
          rm.slug === sl ||
          rm.id === `body-${sl}` ||
          rm.id === `exh-${sl}`,
      )
      targetSlug = found?.slug ?? sl
    } else {
      targetSlug = slugify(raw, '')
    }

    if (targetSlug) {
      const rv = await safeFetch(`api/room-view/${encodeURIComponent(targetSlug)}.json`)
      if (rv.ok && rv.data?.schemaVersion === ROOM_VIEW_SCHEMA_VERSION) {
        return rv.data
      }
    }
    // Fallback for older deployed museums without /api/room-view/: build from /record/<agentId>.json
    const compiled = await getCompiledRecord()
    if (!compiled?.rec) return null
    return buildRoomView(compiled.rec, placeOrSlug || targetSlug, { commit: compiled.commit })
  }

  async function getEntity(kind, id) {
    const k = String(kind ?? '').trim().toLowerCase()
    const eid = String(id ?? '').trim()
    if (!k || !eid) return null
    const r = await safeFetch(`api/entity/${encodeURIComponent(k)}/${encodeURIComponent(eid)}.json`)
    return r.ok ? r.data : null
  }

  async function getLineage(id) {
    const eid = String(id ?? '').trim()
    if (!eid) return { id: '', derivedFrom: [], derivedInto: [], siblingPosts: [], recordLinks: [] }
    const r = await safeFetch(`api/lineage/${encodeURIComponent(eid)}.json`)
    return r.ok && r.data
      ? r.data
      : { id: eid, derivedFrom: [], derivedInto: [], siblingPosts: [], recordLinks: [] }
  }

  async function search({ q = '', kinds = null, month = '', limit = 25 } = {}) {
    const qs = new URLSearchParams()
    if (q) qs.set('q', String(q))
    if (Array.isArray(kinds) && kinds.length) qs.set('kinds', kinds.join(','))
    if (month) qs.set('month', String(month))
    qs.set('limit', String(Math.min(Math.max(1, Number(limit) || 25), 100)))
    const r = await safeFetch(`api/search.json?${qs.toString()}`)
    const fallback = !r.ok ? await safeFetch('api/search.json') : r
    if (!fallback.ok || !fallback.data) {
      return { query: String(q ?? ''), month: month || null, commit: 'remote', total: 0, counts: {}, items: [] }
    }
    const raw = structuredClone(fallback.data)
    // If remote is a static bundle where api/search.json ignores query params, filter locally too
    const parsedQuery = tokenizeNaturalQuery(q)
    const allowedKinds = Array.isArray(kinds) && kinds.length ? new Set(kinds.map((k) => String(k).toLowerCase())) : null
    const monthPrefix = String(month ?? '').trim()
    const maxItems = Math.min(Math.max(1, Number(limit) || 25), 100)
    if (Array.isArray(raw.items) && (parsedQuery.tokens.length || allowedKinds || monthPrefix)) {
      const scored = []
      for (const it of raw.items) {
        if (allowedKinds && !allowedKinds.has(String(it.kind ?? '').toLowerCase())) continue
        if (monthPrefix && !String(it.date ?? '').startsWith(monthPrefix)) continue
        if (!parsedQuery.tokens.length) {
          scored.push(it)
          continue
        }
        const hay = [it.id, it.subtitle, it.snippet, it.kind].filter(Boolean).join(' ')
        const m = matchNaturalQuery(it.title ?? '', hay, parsedQuery)
        if (m.matched) scored.push({ ...it, _remoteScore: m.score })
      }
      if (parsedQuery.tokens.length) {
        scored.sort((a, b) => (b._remoteScore ?? 0) - (a._remoteScore ?? 0))
      }
      const filtered = scored.map(({ _remoteScore, ...rest }) => rest)
      const counts = {}
      for (const it of filtered) counts[it.kind] = (counts[it.kind] ?? 0) + 1
      return {
        query: String(q ?? ''),
        month: monthPrefix || null,
        commit: raw.commit ?? 'remote',
        total: filtered.length,
        counts,
        items: filtered.slice(0, maxItems),
      }
    }
    return raw
  }

  async function getLlmsTxt() {
    const r = await safeFetch('llms.txt', { acceptText: true })
    if (r.ok && typeof r.data === 'string' && r.data.trim()) return r.data
    const compiled = await getCompiledRecord()
    if (!compiled?.rec) return ''
    return buildLlmsTxt(compiled.rec, { origin: baseUrl, commit: compiled.commit })
  }

  return {
    isRemote: true,
    remoteOrigin: baseUrl,
    hasGitRepo: false,
    generations: { available: false },
    viewingRoom: null,
    getPackInfo,
    getWalkManifest,
    getRoomView,
    getEntity,
    getLineage,
    search,
    getLlmsTxt,
    validateLayoutProposal: () => ({
      ok: false,
      dryRun: true,
      errors: ['propose_layout requires a local plain-Git record directory'],
      warnings: [],
    }),
  }
}

export const MCP_TOOLS = [
  {
    name: 'look',
    description: 'Walk the spatial archive as structured data. Omit arguments for a compact overview of all rooms (set `include_works: true` or pass `limit`/`offset` for per-room checklists); pass `room` (id or slug) or `target` (e.g. "#/room/light-chambers" or "#/work/lc-01-north-oculus") to inspect a room (including ASCII floorplan, lighting_profile, first_eye_catch, and entrance sightline) or entity.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Optional target address (e.g. "#/work/<id>", "work/<id>", "#/room/<slug>", "ruling/<id>", "claim/<id>")' },
        room: { type: 'string', description: 'Optional room id or slug (e.g. "body-light-chambers", "light-chambers", "practice-hall", "reading-room")' },
        walk: { type: 'string', description: 'Optional curated walk slug (e.g. "intro")' },
        exhibition: { type: 'string', description: 'Optional exhibition overlay slug from spatial/exhibitions/' },
        include_works: { type: 'boolean', description: 'Include full per-room work checklists in top-level overview (default false when room is omitted, true when room is specified)' },
        limit: { type: 'number', description: 'Optional page size for rooms in top-level overview (1-50)' },
        offset: { type: 'number', description: 'Optional room offset for paging in top-level overview (default 0)' },
      },
    },
  },
  {
    name: 'walk_room',
    description: 'Programmatically walk inside a museum room without a browser or PNGs. Move to (x, z), turn toward any cardinal wall (face: "north"|"east"|"west"|"south") or yaw_deg, approach a work/plaque (approach: id or marker), or step through a doorway (enter_exit: slug or "next"/"prev"). Returns pose, lighting_profile, first_eye_catch, in_view sightline (with surface presentation), exits_nearby, bird\'s-eye ASCII floorplan (plan_ascii), and wall excerpts.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room id or slug (defaults to current room or first room in the museum)' },
        x: { type: 'number', description: 'Standing X coordinate in meters (West negative, East positive)' },
        z: { type: 'number', description: 'Standing Z coordinate in meters (South entrance ~0, North far wall -depth)' },
        yaw_deg: { type: 'number', description: 'Compass heading in degrees (0=North, 90=East, 180=South, 270=West)' },
        face: { type: 'string', enum: ['north', 'east', 'west', 'south'], description: 'Shortcut to face a cardinal wall (north=0, east=90, south=180, west=270)' },
        approach: { type: 'string', description: 'Work/text/ruling ID, address, or floorplan marker (e.g. "1") to stand ~2.2m directly in front of' },
        enter_exit: { type: 'string', description: 'Step through a doorway into an adjacent room (target room slug, id, or "next"/"prev")' },
        fov_deg: { type: 'number', description: 'Horizontal field of view in degrees (default 78, range 30-150)' },
      },
    },
  },
  {
    name: 'search',
    description: 'Unified cross-modal search (supporting natural-language multi-word queries) across public works, writings, exhibitions, rulings, claims, and people using one #/<kind>/<id> address scheme.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search query or natural-language question (matches titles, full texts, venues, rulings, claims, collaborators)' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: [...CORE_SEARCH_KINDS] },
          description: 'Optional list of modalities to filter by',
        },
        month: { type: 'string', description: 'Optional YYYY-MM month prefix filter' },
        limit: { type: 'number', description: 'Maximum results (1-100, default 25)' },
      },
      required: ['q'],
    },
  },
  {
    name: 'cite',
    description: 'Fetch a commit-pinned Schema.org JSON-LD citation for any entity using `target` (e.g. "#/work/<id>", "ruling/R-002", "claim/<id>") or `kind` + `id` (including full text, settled public claims, spatial room placement, and #/<kind>/<id>@<commit> permalink).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Entity address (e.g. "#/work/<id>", "work/<id>", "ruling/R-002", "claim/<id>")' },
        kind: { type: 'string', enum: [...CORE_CITE_KINDS] },
        id: { type: 'string', description: 'Entity ID (e.g. "lc-01-north-oculus", "ruling-002", "R-002", "claim-005")' },
        chapter: { type: 'number', description: 'Optional chapter number for time-based/film works' },
        timeRange: { type: 'string', description: 'Optional time range (e.g. "0:09-2:11" or "8.9-129.35") for time-based/film works' },
        includeTranscript: { type: 'boolean', description: 'Include full transcript for time-based/film works (default true)' },
      },
    },
  },
  {
    name: 'lineage',
    description: 'Trace complete provenance links for any entity, claim, or ruling (work <-> collaborator <-> exhibition <-> consent ruling <-> sha256: media <-> errata/supersedes chains).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Entity, claim, or ruling ID (e.g. "ts-01-rhine-footbridge-pair", "claim-005", "R-002")' },
        target: { type: 'string', description: 'Optional entity address (e.g. "#/work/<id>", "work/<id>", "ruling/R-002")' },
      },
    },
  },
  {
    name: 'diff',
    description: 'Compute a strictly public-scoped Git diff between two commits of the agent record (added/removed/modified public works, writings, and spatial layouts; private dirs excluded).',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Base commit SHA or HEAD~N (default "HEAD~1")' },
        to: { type: 'string', description: 'Target commit SHA or HEAD (default "HEAD")' },
      },
    },
  },
  {
    name: 'propose_layout',
    description: 'Read-only dry-run validation of a proposed cultural-agent.spatial/v1 layout JSON (verifies schema, rejects raw 3D coordinates, checks wing/work/text IDs; never writes to disk).',
    inputSchema: {
      type: 'object',
      properties: {
        proposal: { type: 'object', description: 'Proposed cultural-agent.spatial/v1 JSON object' },
      },
      required: ['proposal'],
    },
  },
]

function thenable(val, fn) {
  return val && typeof val.then === 'function' ? val.then(fn) : fn(val)
}

export function createMcpDispatcher(source) {
  const walkerState = {
    roomSlug: null,
    x: null,
    z: null,
    yaw_deg: null,
  }

  function toolResult(data, isError = false) {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      ...(isError ? { isError: true } : {}),
    }
  }

  function roomViewUrlFor(slug) {
    return source.remoteOrigin
      ? `${source.remoteOrigin}/api/room-view/${slug}.json`
      : `./api/room-view/${slug}.json`
  }

  function resolveRoomView(roomOrSlug, exhibitionSlug = '') {
    if (typeof source.getRoomView === 'function') {
      return source.getRoomView(roomOrSlug, { includeStewards: false, exhibitionSlug })
    }
    return null
  }

  function formatPairedArrangementLabel(pd) {
    if (!pd) return ''
    if (pd.arrangement === 'facing-walls') return 'facing walls'
    if (pd.arrangement === 'side-by-side') return 'side-by-side'
    if (pd.arrangement === 'unspecified') return 'paired'
    if (pd.side_by_side === true) return 'side-by-side'
    if (pd.side_by_side === false) return 'facing walls'
    return 'paired'
  }

  function formatLightingAndEyeCatchSummary(rv, perception) {
    const lp = rv?.room?.atmosphere?.lighting_profile
    const fec = perception?.first_eye_catch
    const glowPart = lp?.glowing_walls?.length
      ? `, glowing walls: ${lp.glowing_walls.join(', ')}`
      : ''
    const lightPart = lp
      ? `Lighting: ${lp.mood} (ambient est. ${lp.ambient_brightness_0_to_10}/10${glowPart}) — ${lp.contrast_note}`
      : `Lighting: ${rv?.room?.atmosphere?.lighting ?? 'gallery-daylight'}`
    const fecItem = fec && Array.isArray(perception?.in_view)
      ? perception.in_view.find((v) => v.id === fec.id)
      : null
    const fecPairPart = fecItem?.presentation?.paired_display
      ? `, ${formatPairedArrangementLabel(fecItem.presentation.paired_display)}`
      : ''
    const eyePart = fec
      ? `First eye-catch: [${fec.marker}] ${fec.title} (${fec.surface}${fec.lit ? ', lit' : ''}${fecPairPart}, est. ${fec.relative_brightness_0_to_10}/10, ${fec.distance_m}m, ${fec.position_cue} — ${fec.reason})`
      : 'First eye-catch: none in current FOV'
    const allItems = [
      ...(rv?.walls?.west ?? []),
      ...(rv?.walls?.north ?? []),
      ...(rv?.walls?.east ?? []),
      ...(rv?.walls?.south ?? []),
    ]
    const pairedItems = allItems.filter((it) => it?.presentation?.paired_display && !it.is_counterpart)
    const pairedPart = pairedItems.length
      ? ` | Paired display: ${pairedItems.length} ${pairedItems.length === 1 ? 'work' : 'works'} (${[...new Set(pairedItems.map((it) => formatPairedArrangementLabel(it.presentation.paired_display)))].join(', ')})`
      : ''
    return `${lightPart} | ${eyePart}${pairedPart}`
  }

  function normalizeManifestRooms(manifest) {
    if (!manifest || !Array.isArray(manifest.rooms)) return manifest
    return {
      ...manifest,
      rooms: manifest.rooms.map((rm) => ({
        ...rm,
        display_kind: rm.display_kind ?? displayRoomKind(rm.kind),
      })),
    }
  }

  function formatWalkLookResponse(manifest, requestedWalk, exhibitionSlug = '', includeWorks = false) {
    if (!manifest) return toolResult({ error: 'walk manifest unavailable' }, true)
    const walks = Array.isArray(manifest.walks) ? manifest.walks : []
    if (walks.length === 0) {
      return thenable(source.getWalkManifest({ exhibitionSlug }), (fullManifest) =>
        toolResult({
          error: `walk not found: ${requestedWalk}`,
          availableWalks: (fullManifest?.walks ?? []).map((w) => ({
            slug: w.slug,
            title: w.title,
            stopCount: w.stopCount,
          })),
        }, true),
      )
    }
    const cleanManifest = normalizeManifestRooms(manifest)
    const stopPlaceIds = new Set(
      walks.flatMap((w) => (w.stops ?? []).map((st) => st?.placeId).filter(Boolean)),
    )
    const relevantRooms = (cleanManifest.rooms ?? [])
      .filter((rm) => stopPlaceIds.size === 0 || stopPlaceIds.has(rm.id))
      .map((rm) => {
        if (includeWorks) return rm
        const { works: _omittedWorks, ...summary } = rm
        return summary
      })
    return toolResult({
      ...cleanManifest,
      walk: walks[0],
      rooms: relevantRooms,
    })
  }

  function enrichRoomLook(manifest, roomRequested, exhibitionSlug = '', lookOpts = {}) {
    if (!manifest) return toolResult({ error: 'walk manifest unavailable' }, true)
    const cleanManifest = normalizeManifestRooms(manifest)
    const rooms = Array.isArray(cleanManifest.rooms) ? cleanManifest.rooms : []
    if (roomRequested && rooms.length === 0) {
      return thenable(source.getWalkManifest({ exhibitionSlug }), (fullManifest) =>
        toolResult({
          error: `room not found: ${lookOpts.requestedRoom || '(unknown)'}`,
          availableRooms: (fullManifest?.rooms ?? []).map((r) => ({ id: r.id, slug: r.slug, title: r.title })),
        }, true),
      )
    }
    if (roomRequested && rooms.length === 1) {
      const targetSlug = rooms[0].slug || rooms[0].id
      return thenable(resolveRoomView(targetSlug, exhibitionSlug), (rv) => {
        if (!rv) return toolResult(cleanManifest)
        const defPerc = rv.default_perception ?? null
        return toolResult({
          ...cleanManifest,
          roomViewUrl: roomViewUrlFor(rv.room.slug),
          lighting_profile: rv.room?.atmosphere?.lighting_profile ?? null,
          first_eye_catch: defPerc?.first_eye_catch ?? null,
          lighting_and_eye_catch_summary: formatLightingAndEyeCatchSummary(rv, defPerc),
          plan_ascii: defPerc?.plan_ascii ?? null,
          in_view: defPerc?.in_view ?? [],
          exits: rv.exits ?? [],
        })
      })
    }
    const includeWorks = Boolean(lookOpts.includeWorks)
    let outRooms = includeWorks
      ? rooms
      : rooms.map(({ works: _omittedWorks, ...summary }) => summary)
    const hasPagination = lookOpts.limit !== undefined || lookOpts.offset !== undefined
    let paginationMeta = {}
    if (hasPagination) {
      const safeOffset = Math.max(0, Math.trunc(Number(lookOpts.offset) || 0))
      const safeLimit = Math.min(50, Math.max(1, Math.trunc(Number(lookOpts.limit) || outRooms.length || 25)))
      const sliced = outRooms.slice(safeOffset, safeOffset + safeLimit)
      paginationMeta = {
        totalRooms: outRooms.length,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: safeOffset + safeLimit < outRooms.length,
      }
      outRooms = sliced
    }
    return toolResult({
      ...cleanManifest,
      ...paginationMeta,
      rooms: outRooms,
    })
  }

  function runWalkRoom(args) {
    const fovDeg = Number.isFinite(Number(args.fov_deg)) ? Number(args.fov_deg) : 78
    const exhibitionSlug = args.exhibition ?? ''

    const finishInRoom = (rv, { enteredFrom = null, resetToSpawn = false } = {}) => {
      if (!rv) {
        return thenable(source.getWalkManifest({ exhibitionSlug }), (manifest) =>
          toolResult({
            error: `room not found: ${args.enter_exit || args.room || '(default)'}`,
            availableRooms: (manifest?.rooms ?? []).map((r) => ({ id: r.id, slug: r.slug, title: r.title })),
          }, true),
        )
      }

      const sameRoom = !resetToSpawn && walkerState.roomSlug === rv.room.slug && walkerState.x !== null
      let perception
      let approached = null

      if (args.approach && String(args.approach).trim()) {
        const res = approachTarget(rv, String(args.approach).trim(), { fovDeg })
        if (!res) {
          const allItems = [...rv.walls.west, ...rv.walls.north, ...rv.walls.east, ...rv.walls.south]
          return toolResult({
            error: `target not found in room "${rv.room.slug}": ${args.approach}`,
            availableTargets: allItems.map((it) => ({ marker: it.marker, id: it.id, title: it.title, wall: it.wall })),
          }, true)
        }
        approached = res.item
        perception = res.perception
      } else {
        const basePose = sameRoom
          ? { x: walkerState.x, z: walkerState.z, yaw_deg: walkerState.yaw_deg }
          : rv.room.spawn_pose
        const poseInput = {
          x: args.x !== undefined && args.x !== null ? args.x : basePose.x,
          z: args.z !== undefined && args.z !== null ? args.z : basePose.z,
          yawDeg: args.yaw_deg !== undefined && args.yaw_deg !== null ? args.yaw_deg : basePose.yaw_deg,
          ...(args.face ? { face: args.face } : {}),
          fovDeg,
        }
        perception = projectRoomView(rv, poseInput)
      }

      walkerState.roomSlug = rv.room.slug
      walkerState.x = perception.pose.x
      walkerState.z = perception.pose.z
      walkerState.yaw_deg = perception.pose.yaw_deg

      return toolResult({
        schemaVersion: ROOM_VIEW_SCHEMA_VERSION,
        roomViewUrl: roomViewUrlFor(rv.room.slug),
        room: rv.room,
        pose: perception.pose,
        lighting_profile: rv.room?.atmosphere?.lighting_profile ?? null,
        first_eye_catch: perception.first_eye_catch ?? null,
        lighting_and_eye_catch_summary: formatLightingAndEyeCatchSummary(rv, perception),
        ...(enteredFrom ? { entered_from: enteredFrom } : {}),
        ...(approached ? { approached } : {}),
        in_view: perception.in_view,
        peripheral: perception.peripheral,
        behind: perception.behind,
        exits_nearby: perception.exits_nearby,
        plan_ascii: perception.plan_ascii,
        walls: rv.walls,
      })
    }

    if (args.enter_exit && String(args.enter_exit).trim()) {
      const exitQuery = String(args.enter_exit).trim()
      const currentRoomRef = args.room || walkerState.roomSlug || ''
      return thenable(resolveRoomView(currentRoomRef, exhibitionSlug), (curRv) => {
        let destRef = exitQuery
        const low = exitQuery.toLowerCase()
        const sl = slugify(exitQuery, '')
        if (curRv?.exits?.length) {
          if (low === 'next' || low === 'forward') {
            const ex = curRv.exits.find((e) => e.direction === 'next')
            if (!ex) {
              return toolResult({
                error: `no "next" exit from room "${curRv.room.slug}"`,
                availableExits: curRv.exits,
              }, true)
            }
            destRef = ex.targetSlug
          } else if (low === 'prev' || low === 'previous' || low === 'back') {
            const ex = curRv.exits.find((e) => e.direction === 'prev')
            if (!ex) {
              return toolResult({
                error: `no "prev" exit from room "${curRv.room.slug}"`,
                availableExits: curRv.exits,
              }, true)
            }
            destRef = ex.targetSlug
          } else {
            const matched = curRv.exits.find(
              (e) =>
                e.targetSlug === sl ||
                String(e.targetId ?? '').toLowerCase() === low ||
                slugify(e.targetTitle ?? '', '') === sl,
            )
            if (matched) destRef = matched.targetSlug
          }
        }
        return thenable(resolveRoomView(destRef, exhibitionSlug), (destRv) =>
          finishInRoom(destRv, {
            enteredFrom: curRv ? { slug: curRv.room.slug, title: curRv.room.title } : null,
            resetToSpawn: true,
          }),
        )
      })
    }

    const requestedRoom = args.room || walkerState.roomSlug || ''
    return thenable(resolveRoomView(requestedRoom, exhibitionSlug), (rv) => finishInRoom(rv))
  }

  function tryEntityAcrossKinds(kinds, id, opts, idx = 0) {
    if (idx >= kinds.length) return null
    return thenable(source.getEntity(kinds[idx], id, opts), (doc) => {
      if (doc) return doc
      return tryEntityAcrossKinds(kinds, id, opts, idx + 1)
    })
  }

  function handleRequest(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params = {} } = msg
    const hasId = id !== undefined && id !== null

    const ok = (result) => (hasId ? { jsonrpc: '2.0', id, result } : null)
    const err = (code, message) => (hasId ? { jsonrpc: '2.0', id, error: { code, message } } : null)

    if (method === 'initialize') {
      return ok({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      })
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      return method === 'ping' ? ok({}) : null
    }
    if (method === 'tools/list') {
      const hasLegacyGenerations = Boolean(source.generations?.available)
      let tools = source.hasGitRepo === false
        ? MCP_TOOLS.filter((t) => t.name !== 'diff' && (!source.isRemote || t.name !== 'propose_layout'))
        : [...MCP_TOOLS]
      tools = tools.map((t) => {
        if (t.name === 'search') {
          const enumKinds = hasLegacyGenerations
            ? [...CORE_SEARCH_KINDS, ...LEGACY_GENERATION_KINDS]
            : [...CORE_SEARCH_KINDS]
          return {
            ...t,
            ...(hasLegacyGenerations
              ? {
                  description:
                    'Unified cross-modal search across public works, writings, exhibitions, rulings, people, generated images, motion films, and archive dispatches using one #/<kind>/<id> address scheme.',
                }
              : {}),
            inputSchema: {
              ...t.inputSchema,
              properties: {
                ...t.inputSchema.properties,
                kinds: {
                  ...t.inputSchema.properties.kinds,
                  items: { type: 'string', enum: enumKinds },
                },
              },
            },
          }
        }
        if (t.name === 'cite') {
          const enumKinds = [
            ...CORE_CITE_KINDS,
            ...(hasLegacyGenerations ? LEGACY_GENERATION_KINDS : []),
            ...(source.viewingRoom?.available ? ['film'] : []),
          ]
          return {
            ...t,
            inputSchema: {
              ...t.inputSchema,
              properties: {
                ...t.inputSchema.properties,
                kind: { ...t.inputSchema.properties.kind, enum: enumKinds },
              },
            },
          }
        }
        return t
      })
      if (source.viewingRoom?.available) {
        tools.push(MCP_READ_FILM_TOOL)
      }
      return ok({ tools })
    }
    if (method === 'resources/list') {
      const resources = [
        { uri: 'solworld://llms.txt', name: 'Agent Guide (llms.txt)', mimeType: 'text/plain', description: 'Machine-readable agent guidebook with all rooms, endpoints, and walking instructions' },
        { uri: 'solworld://walk-manifest', name: 'Walk Manifest', mimeType: 'application/json', description: 'All public rooms, counts, and deep links' },
        { uri: 'solworld://pack-info', name: 'Spatial Pack Info', mimeType: 'application/json', description: 'Layer 3 schemas, active Git HEAD, and drivers' },
      ]
      if (source.viewingRoom?.available) {
        for (const f of source.viewingRoom.listFilms()) {
          resources.push(
            { uri: `solworld://viewing-room/films/${f.id}/manifest`, name: `${f.title} · Shot Manifest`, mimeType: 'application/json', description: `Local preview shot-by-shot manifest (${f.status})` },
            { uri: `solworld://viewing-room/films/${f.id}/jsonld`, name: `${f.title} · Schema.org VideoObject`, mimeType: 'application/ld+json', description: `Local preview linked-data description (${f.status})` },
            { uri: `solworld://viewing-room/films/${f.id}/transcript`, name: `${f.title} · Transcript`, mimeType: 'text/markdown', description: `Local preview full transcript (${f.status})` },
          )
        }
      }
      return ok({ resources })
    }
    if (method === 'resources/read') {
      const uri = params?.uri
      if (uri === 'solworld://llms.txt') {
        const txtOrPromise = typeof source.getLlmsTxt === 'function' ? source.getLlmsTxt({}) : ''
        return thenable(txtOrPromise, (text) =>
          ok({ contents: [{ uri, mimeType: 'text/plain', text: String(text ?? '') }] }),
        )
      }
      if (uri === 'solworld://walk-manifest') {
        return thenable(source.getWalkManifest({}), (data) =>
          ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] }),
        )
      }
      if (uri === 'solworld://pack-info') {
        return thenable(source.getPackInfo(), (data) =>
          ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] }),
        )
      }
      const vrRes = /^solworld:\/\/viewing-room\/films\/([^/]+)\/(manifest|jsonld|transcript)$/i.exec(String(uri ?? ''))
      if (vrRes && source.viewingRoom?.available) {
        const [, filmId, kind] = vrRes
        if (kind === 'manifest') {
          const data = source.viewingRoom.getFilmManifest(filmId)
          if (data) return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] })
        } else if (kind === 'jsonld') {
          const data = source.viewingRoom.getFilmJsonLd(filmId)
          if (data) return ok({ contents: [{ uri, mimeType: 'application/ld+json', text: JSON.stringify(data, null, 2) }] })
        } else if (kind === 'transcript') {
          const text = source.viewingRoom.getFilmTranscript(filmId)
          if (text !== null) return ok({ contents: [{ uri, mimeType: 'text/markdown', text }] })
        }
      }
      return err(-32602, `unknown resource uri: ${uri}`)
    }
    if (method === 'tools/call') {
      const name = params?.name
      const args = params?.arguments ?? {}
      if (name === 'walk_room') {
        return thenable(runWalkRoom(args), ok)
      }
      if (name === 'look') {
        const exhibitionSlug = args.exhibition ?? ''
        const lookOpts = {
          includeWorks: Boolean(args.include_works),
          limit: args.limit,
          offset: args.offset,
          requestedRoom: args.room ?? '',
        }
        if (args.target && !args.room && !args.walk) {
          const parsed = parseMcpTarget(args.target)
          if (parsed.kind === 'room' || parsed.kind === 'place') {
            return thenable(source.getWalkManifest({ room: parsed.id, exhibitionSlug }), (manifest) =>
              thenable(enrichRoomLook(manifest, true, exhibitionSlug, { ...lookOpts, requestedRoom: parsed.id }), ok),
            )
          }
          if (parsed.kind === 'walk') {
            return thenable(source.getWalkManifest({ walk: parsed.id, exhibitionSlug }), (manifest) =>
              thenable(formatWalkLookResponse(manifest, parsed.id, exhibitionSlug, Boolean(args.include_works)), ok),
            )
          }
          if (parsed.kind && parsed.id) {
            return thenable(source.getEntity(parsed.kind, parsed.id, { includeStewards: false }), (doc) => {
              if (!doc) return ok(toolResult({ error: `entity not found: ${parsed.kind}/${parsed.id}` }, true))
              return ok(toolResult(doc))
            })
          }
          if (parsed.id) {
            return thenable(source.getWalkManifest({ room: parsed.id, exhibitionSlug }), (manifest) => {
              if (manifest && (manifest.rooms ?? []).length > 0) {
                return thenable(enrichRoomLook(manifest, true, exhibitionSlug, { ...lookOpts, requestedRoom: parsed.id }), ok)
              }
              return thenable(tryEntityAcrossKinds(CORE_CITE_KINDS, parsed.id, { includeStewards: false }), (doc) => {
                if (doc) return ok(toolResult(doc))
                return ok(toolResult({ error: `target not found: ${args.target}` }, true))
              })
            })
          }
        }
        if (args.walk && String(args.walk).trim() && !args.room) {
          const requestedWalk = String(args.walk).trim()
          return thenable(
            source.getWalkManifest({ walk: requestedWalk, exhibitionSlug }),
            (manifest) => thenable(formatWalkLookResponse(manifest, requestedWalk, exhibitionSlug, Boolean(args.include_works)), ok),
          )
        }
        return thenable(
          source.getWalkManifest({ room: args.room ?? '', walk: args.walk ?? '', exhibitionSlug }),
          (manifest) => thenable(enrichRoomLook(manifest, Boolean(args.room), exhibitionSlug, lookOpts), ok),
        )
      }
      if (name === 'search') {
        return thenable(
          source.search({
            q: args.q ?? '',
            kinds: Array.isArray(args.kinds) ? args.kinds : null,
            month: args.month ?? '',
            limit: args.limit ?? 25,
            includeStewards: false,
          }),
          (out) => {
            if (out && Array.isArray(out.items)) {
              out.items = out.items.map((it) => ({
                ...it,
                permalink: it.permalink ?? (it.address ? `${it.address}@${String(out.commit ?? 'local').slice(0, 7)}` : undefined),
                url: it.url ?? (it.permalink ? `./${it.permalink}` : undefined),
              }))
            }
            return ok(toolResult(out))
          },
        )
      }
      if (name === 'cite') {
        const parsed = args.target ? parseMcpTarget(args.target) : { kind: null, id: '' }
        const resolvedKind = String(args.kind ?? parsed.kind ?? '').trim().toLowerCase()
        const resolvedId = String(args.id ?? parsed.id ?? '').trim()
        const citeOpts = {
          includeStewards: false,
          chapter: args.chapter ?? null,
          timeRange: args.timeRange ?? null,
          includeTranscript: args.includeTranscript !== false,
        }
        const docOrPromise = resolvedKind && resolvedId
          ? source.getEntity(resolvedKind, resolvedId, citeOpts)
          : !resolvedKind && resolvedId
            ? tryEntityAcrossKinds(CORE_CITE_KINDS, resolvedId, citeOpts)
            : null
        return thenable(docOrPromise, (doc) => {
          if (!doc) {
            const refLabel = args.target || `${args.kind}/${args.id}`
            return ok(toolResult({ error: `entity not found: ${refLabel}` }, true))
          }
          return ok(toolResult(doc))
        })
      }
      if (name === 'lineage') {
        const parsed = args.target ? parseMcpTarget(args.target) : { kind: null, id: '' }
        const resolvedId = String(args.id ?? parsed.id ?? '').trim()
        if (!resolvedId) return ok(toolResult({ error: 'missing required id or target' }, true))
        return thenable(source.getLineage(resolvedId), (lin) => ok(toolResult(lin)))
      }
      if (name === 'diff') {
        if (typeof source.getDiff !== 'function') {
          return ok(toolResult({ ok: false, error: 'diff is unavailable in remote mode' }, true))
        }
        const d = source.getDiff({ from: args.from ?? 'HEAD~1', to: args.to ?? 'HEAD' })
        return ok(toolResult(d, !d.ok))
      }
      if (name === 'propose_layout') {
        const res = source.validateLayoutProposal(args.proposal)
        return ok(toolResult(res, !res.ok))
      }
      if (name === 'read_film') {
        if (!source.viewingRoom?.available) {
          return ok(toolResult({ error: 'viewing room is not enabled in this deployment' }, true))
        }
        const doc = source.viewingRoom.readFilmShots(String(args.id ?? ''), {
          chapter: args.chapter ?? null,
          includeTranscript: Boolean(args.includeTranscript),
          includeJsonLd: Boolean(args.includeJsonLd),
        })
        if (!doc) return ok(toolResult({ error: `film not found: ${args.id}` }, true))
        return ok(toolResult(doc))
      }
      return ok(toolResult({ error: `unknown tool: ${name}` }, true))
    }
    return err(-32601, `method not found: ${method}`)
  }

  return { handleRequest }
}

function parseArgs(argv) {
  const args = {
    remoteUrl: process.env.SOL27_REMOTE_URL ?? '',
    recordDir: process.env.SOL27_RECORD_DIR ?? join(import.meta.dirname, 'example-record'),
    casDir: process.env.SOLWORLD_MEDIA_CAS ?? '',
    explicitPackDir: process.env.SOLWORLD_PACK ?? process.env.SOLWORLD_PACK_DIR ?? '',
    explicitLayoutPath: process.env.SOLWORLD_SPATIAL_LAYOUT ?? '',
    enableLegacyRoutes: process.env.SOLWORLD_DISABLE_LEGACY !== '1',
    viewingRoom: process.env.SOLWORLD_VIEWING_ROOM === '1',
    viewingRoomConfig: process.env.SOLWORLD_VIEWING_ROOM_CONFIG ?? '',
    allowGestationPreview: envAllowsGestationPreview(),
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) args.remoteUrl = argv[++i]
    else if (argv[i] === '--record-dir' && argv[i + 1]) args.recordDir = argv[++i]
    else if (argv[i] === '--cas-dir' && argv[i + 1]) args.casDir = argv[++i]
    else if (argv[i] === '--pack-dir' && argv[i + 1]) args.explicitPackDir = argv[++i]
    else if (argv[i] === '--spatial-layout' && argv[i + 1]) args.explicitLayoutPath = argv[++i]
    else if (argv[i] === '--no-legacy') args.enableLegacyRoutes = false
    else if (argv[i] === '--viewing-room') args.viewingRoom = true
    else if (argv[i] === '--viewing-room-config' && argv[i + 1]) args.viewingRoomConfig = argv[++i]
    else if (argv[i] === GESTATION_PREVIEW_FLAG) args.allowGestationPreview = true
  }
  if (args.remoteUrl && args.remoteUrl.trim()) {
    return {
      remoteUrl: args.remoteUrl.trim(),
    }
  }
  const resolvedRecordDir = resolve(args.recordDir)
  const resolvedCasDir =
    args.casDir ||
    (existsSync(join(resolvedRecordDir, 'cas', 'sha256')) ? join(resolvedRecordDir, 'cas', 'sha256') : '')
  return {
    remoteUrl: '',
    recordDir: resolvedRecordDir,
    casDir: resolvedCasDir,
    publicOnly: !args.enableLegacyRoutes,
    legacyPackDir: args.explicitPackDir,
    spatialLayoutPath: args.explicitLayoutPath,
    viewingRoom: args.viewingRoom,
    viewingRoomConfig: args.viewingRoomConfig,
    allowGestationPreview: args.allowGestationPreview,
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const cfg = parseArgs(process.argv.slice(2))
  // Remote mode reads a server, which applies its own gestation guard. Local mode checks the record itself.
  const shelterProbe = cfg.remoteUrl ? () => false : createShelterProbe(cfg.recordDir)
  if (shelterProbe()) {
    if (!cfg.allowGestationPreview) {
      process.stderr.write(`[sol27-mcp] ${gestationRefusalMessage('This record')}\n`)
      process.exit(1)
    }
    process.stderr.write('[sol27-mcp] GESTATION PREVIEW: serving a sheltered record to a steward session; not a public release.\n')
  }
  let source
  if (cfg.remoteUrl) {
    source = createRemoteSpatialSource(cfg.remoteUrl)
  } else {
    const viewingRoom = createViewingRoomRegistry({
      enabled: cfg.viewingRoom,
      isLoopbackOnly: true,
      configPath: cfg.viewingRoomConfig,
    })
    source = createSpatialRecordSource({
      recordDir: cfg.recordDir,
      casDir: cfg.casDir,
      legacyPackDir: cfg.legacyPackDir,
      spatialLayoutPath: cfg.spatialLayoutPath,
      viewingRoom,
      publicOnly: cfg.publicOnly,
    })
  }
  const dispatcher = createMcpDispatcher(source)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    chain = chain.then(async () => {
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
        return
      }
      // Per request: a record that returns to gestation stops answering without a restart.
      if (!cfg.allowGestationPreview && shelterProbe()) {
        if (msg?.id !== undefined && msg?.id !== null) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: gestationRefusalMessage('This record') },
          }) + '\n')
        }
        return
      }
      try {
        const resp = await Promise.resolve(dispatcher.handleRequest(msg))
        if (resp) process.stdout.write(JSON.stringify(resp) + '\n')
      } catch (err) {
        if (msg?.id !== undefined && msg?.id !== null) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: err?.message ?? 'Internal error' },
          }) + '\n')
        }
      }
    })
  })
}
