#!/usr/bin/env node
// Zero-dependency Read-Only MCP Server (JSON-RPC 2.0 over stdio) for sol27 Layer 3 Spatial Pack.
// Gives any cultural agent, curator, or studio tool a clean, commit-pinned interface
// to walk, search, cite, trace cross-modal lineage, diff commits, and validate layout proposals.
//
// Strictly read-only & public-fenced (zero sealed counts, zero private dirs, zero writes).
//
// Usage:
//   node mcp-server.mjs [--record-dir ./example-record] [--cas-dir ...] [--pack-dir ...] [--spatial-layout ...] [--no-legacy]
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createSpatialRecordSource } from './tools/record-adapter.mjs'
import { createViewingRoomRegistry } from './tools/viewing-room.mjs'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'sol27-spatial-pack', version: '0.1.0' }

export const MCP_READ_FILM_TOOL = {
  name: 'read_film',
  description: 'Read a Viewing Room film shot by shot without playing video (manifest chapters, shot list, spoken sentences with timecodes, optional full transcript and Schema.org VideoObject JSON-LD). Available in local preview only.',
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

const CORE_SEARCH_KINDS = ['work', 'text', 'exhibition', 'ruling', 'person']
const CORE_CITE_KINDS = ['work', 'text', 'exhibition', 'ruling', 'person', 'relation', 'place', 'body', 'correction']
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

export const MCP_TOOLS = [
  {
    name: 'look',
    description: 'Walk the spatial archive as structured data. Omit arguments to list all rooms; pass `room` (id or slug) or `target` (e.g. "#/room/light-chambers" or "#/work/lc-01-north-oculus") to inspect a room or entity.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Optional target address (e.g. "#/work/<id>", "work/<id>", "#/room/<slug>", "ruling/<id>")' },
        room: { type: 'string', description: 'Optional room id or slug (e.g. "body-light-chambers", "works-primary", "practice-hall", "reading-room")' },
        walk: { type: 'string', description: 'Optional curated walk slug (e.g. "intro")' },
        exhibition: { type: 'string', description: 'Optional exhibition overlay slug from spatial/exhibitions/' },
      },
    },
  },
  {
    name: 'search',
    description: 'Unified cross-modal search across public works, writings, exhibitions, rulings, and people using one #/<kind>/<id> address scheme.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search query (matches titles, full texts, venues, rulings, collaborators)' },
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
    description: 'Fetch a commit-pinned Schema.org JSON-LD citation for any entity using `target` (e.g. "#/work/<id>", "ruling/R-002") or `kind` + `id` (including full text, spatial room placement, and #/<kind>/<id>@<commit> permalink).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Entity address (e.g. "#/work/<id>", "work/<id>", "ruling/R-002")' },
        kind: { type: 'string', enum: [...CORE_CITE_KINDS] },
        id: { type: 'string', description: 'Entity ID (e.g. "lc-01-north-oculus", "ruling-002", "R-002")' },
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

export function createMcpDispatcher(source) {
  function toolResult(data, isError = false) {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      ...(isError ? { isError: true } : {}),
    }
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
        ? MCP_TOOLS.filter((t) => t.name !== 'diff')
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
      if (uri === 'solworld://walk-manifest') {
        const data = source.getWalkManifest({})
        return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] })
      }
      if (uri === 'solworld://pack-info') {
        const data = source.getPackInfo()
        return ok({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] })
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
      if (name === 'look') {
        if (args.target && !args.room && !args.walk) {
          const parsed = parseMcpTarget(args.target)
          if (parsed.kind === 'room' || parsed.kind === 'place') {
            const manifest = source.getWalkManifest({ room: parsed.id, exhibitionSlug: args.exhibition ?? '' })
            if (!manifest) return ok(toolResult({ error: 'walk manifest unavailable' }, true))
            return ok(toolResult(manifest))
          }
          if (parsed.kind === 'walk') {
            const manifest = source.getWalkManifest({ walk: parsed.id, exhibitionSlug: args.exhibition ?? '' })
            if (!manifest) return ok(toolResult({ error: 'walk manifest unavailable' }, true))
            return ok(toolResult(manifest))
          }
          if (parsed.kind && parsed.id) {
            const doc = source.getEntity(parsed.kind, parsed.id, { includeStewards: false })
            if (!doc) return ok(toolResult({ error: `entity not found: ${parsed.kind}/${parsed.id}` }, true))
            return ok(toolResult(doc))
          }
          if (parsed.id) {
            const manifest = source.getWalkManifest({ room: parsed.id, exhibitionSlug: args.exhibition ?? '' })
            if (manifest && (manifest.rooms ?? []).length > 0) return ok(toolResult(manifest))
            for (const tryKind of CORE_CITE_KINDS) {
              const doc = source.getEntity(tryKind, parsed.id, { includeStewards: false })
              if (doc) return ok(toolResult(doc))
            }
            return ok(toolResult({ error: `target not found: ${args.target}` }, true))
          }
        }
        const manifest = source.getWalkManifest({ room: args.room ?? '', walk: args.walk ?? '', exhibitionSlug: args.exhibition ?? '' })
        if (!manifest) return ok(toolResult({ error: 'walk manifest unavailable' }, true))
        return ok(toolResult(manifest))
      }
      if (name === 'search') {
        const out = source.search({
          q: args.q ?? '',
          kinds: Array.isArray(args.kinds) ? args.kinds : null,
          month: args.month ?? '',
          limit: args.limit ?? 25,
          includeStewards: false,
        })
        if (out && Array.isArray(out.items)) {
          out.items = out.items.map((it) => ({
            ...it,
            permalink: it.permalink ?? (it.address ? `${it.address}@${String(out.commit ?? 'local').slice(0, 7)}` : undefined),
            url: it.url ?? (it.permalink ? `./${it.permalink}` : undefined),
          }))
        }
        return ok(toolResult(out))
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
        let doc = resolvedKind && resolvedId
          ? source.getEntity(resolvedKind, resolvedId, citeOpts)
          : null
        if (!doc && !resolvedKind && resolvedId) {
          for (const tryKind of CORE_CITE_KINDS) {
            doc = source.getEntity(tryKind, resolvedId, citeOpts)
            if (doc) break
          }
        }
        if (!doc) {
          const refLabel = args.target || `${args.kind}/${args.id}`
          return ok(toolResult({ error: `entity not found: ${refLabel}` }, true))
        }
        return ok(toolResult(doc))
      }
      if (name === 'lineage') {
        const parsed = args.target ? parseMcpTarget(args.target) : { kind: null, id: '' }
        const resolvedId = String(args.id ?? parsed.id ?? '').trim()
        if (!resolvedId) return ok(toolResult({ error: 'missing required id or target' }, true))
        const lin = source.getLineage(resolvedId)
        return ok(toolResult(lin))
      }
      if (name === 'diff') {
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
      return err(-32601, `unknown tool: ${name}`)
    }
    return err(-32601, `method not found: ${method}`)
  }

  return { handleRequest }
}

function parseArgs(argv) {
  const args = {
    recordDir: process.env.SOL27_RECORD_DIR ?? join(import.meta.dirname, 'example-record'),
    casDir: process.env.SOLWORLD_MEDIA_CAS ?? '',
    explicitPackDir: process.env.SOLWORLD_PACK ?? process.env.SOLWORLD_PACK_DIR ?? '',
    explicitLayoutPath: process.env.SOLWORLD_SPATIAL_LAYOUT ?? '',
    enableLegacyRoutes: process.env.SOLWORLD_DISABLE_LEGACY !== '1',
    viewingRoom: process.env.SOLWORLD_VIEWING_ROOM === '1',
    viewingRoomConfig: process.env.SOLWORLD_VIEWING_ROOM_CONFIG ?? '',
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--record-dir' && argv[i + 1]) args.recordDir = argv[++i]
    else if (argv[i] === '--cas-dir' && argv[i + 1]) args.casDir = argv[++i]
    else if (argv[i] === '--pack-dir' && argv[i + 1]) args.explicitPackDir = argv[++i]
    else if (argv[i] === '--spatial-layout' && argv[i + 1]) args.explicitLayoutPath = argv[++i]
    else if (argv[i] === '--no-legacy') args.enableLegacyRoutes = false
    else if (argv[i] === '--viewing-room') args.viewingRoom = true
    else if (argv[i] === '--viewing-room-config' && argv[i + 1]) args.viewingRoomConfig = argv[++i]
  }
  const resolvedRecordDir = resolve(args.recordDir)
  const resolvedCasDir =
    args.casDir ||
    (existsSync(join(resolvedRecordDir, 'cas', 'sha256')) ? join(resolvedRecordDir, 'cas', 'sha256') : '')
  return {
    recordDir: resolvedRecordDir,
    casDir: resolvedCasDir,
    publicOnly: !args.enableLegacyRoutes,
    legacyPackDir: args.explicitPackDir,
    spatialLayoutPath: args.explicitLayoutPath,
    viewingRoom: args.viewingRoom,
    viewingRoomConfig: args.viewingRoomConfig,
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const cfg = parseArgs(process.argv.slice(2))
  const viewingRoom = createViewingRoomRegistry({
    enabled: cfg.viewingRoom,
    isLoopbackOnly: true,
    configPath: cfg.viewingRoomConfig,
  })
  const source = createSpatialRecordSource({
    recordDir: cfg.recordDir,
    casDir: cfg.casDir,
    legacyPackDir: cfg.legacyPackDir,
    spatialLayoutPath: cfg.spatialLayoutPath,
    viewingRoom,
    publicOnly: cfg.publicOnly,
  })
  const dispatcher = createMcpDispatcher(source)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
      return
    }
    const resp = dispatcher.handleRequest(msg)
    if (resp) process.stdout.write(JSON.stringify(resp) + '\n')
  })
}
