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

export const MCP_TOOLS = [
  {
    name: 'look',
    description: 'Walk the spatial archive as structured data. Omit `room` to list all rooms; pass `room` (id or slug, e.g. "works-primary") to inspect its works, label, and deep links.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Optional room id or slug (e.g. "works-primary", "practice-hall", "reading-room")' },
        walk: { type: 'string', description: 'Optional curated walk slug (e.g. "intro")' },
        exhibition: { type: 'string', description: 'Optional exhibition overlay slug from spatial/exhibitions/' },
      },
    },
  },
  {
    name: 'search',
    description: 'Unified cross-modal search across public works, manifestos, essays, exhibitions, rulings, generated images, motion films, X posts, and Instagram using one #/<kind>/<id> address scheme.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search query (matches titles, full texts, prompts, venues, posts)' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['work', 'text', 'exhibition', 'ruling', 'person', 'generation', 'motion', 'x-post', 'ig-post'] },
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
    description: 'Fetch a commit-pinned Schema.org JSON-LD citation for any entity (including full text for manifestos/essays, optional chapter/timeRange/transcript for film or time-based works, spatial room placement, and #/<kind>/<id>@<commit> permalink).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['work', 'text', 'exhibition', 'ruling', 'person', 'place', 'body', 'generation', 'motion', 'x-post', 'ig-post'] },
        id: { type: 'string', description: 'Entity ID (e.g. "work-01", "manifesto-01")' },
        chapter: { type: 'number', description: 'Optional chapter number for time-based/film works' },
        timeRange: { type: 'string', description: 'Optional time range (e.g. "0:09-2:11" or "8.9-129.35") for time-based/film works' },
        includeTranscript: { type: 'boolean', description: 'Include full transcript for time-based/film works (default true)' },
      },
      required: ['kind', 'id'],
    },
  },
  {
    name: 'lineage',
    description: 'Trace cross-modal provenance links for any entity or generation ID (manifesto text <-> generated image <-> verbatim prompt <-> X post <-> motion video <-> source still <-> exhibition).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Entity or generation ID (e.g. "work-01")' },
      },
      required: ['id'],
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
      let tools = source.hasGitRepo === false
        ? MCP_TOOLS.filter((t) => t.name !== 'diff')
        : [...MCP_TOOLS]
      if (source.viewingRoom?.available) {
        tools = tools.map((t) => {
          if (t.name === 'cite') {
            return {
              ...t,
              inputSchema: {
                ...t.inputSchema,
                properties: {
                  ...t.inputSchema.properties,
                  kind: { ...t.inputSchema.properties.kind, enum: [...t.inputSchema.properties.kind.enum, 'film'] },
                },
              },
            }
          }
          return t
        })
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
        return ok(toolResult(out))
      }
      if (name === 'cite') {
        const doc = source.getEntity(String(args.kind ?? ''), String(args.id ?? ''), {
          includeStewards: false,
          chapter: args.chapter ?? null,
          timeRange: args.timeRange ?? null,
          includeTranscript: args.includeTranscript !== false,
        })
        if (!doc) return ok(toolResult({ error: `entity not found: ${args.kind}/${args.id}` }, true))
        return ok(toolResult(doc))
      }
      if (name === 'lineage') {
        const lin = source.getLineage(String(args.id ?? ''))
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
