// Standalone CLI & Container Server for sol27 Spatial Museum & Canonical Record Engine.
//
// Security invariant:
//   - Defaults to local loopback (127.0.0.1) for developer preview.
//   - Defaults to `./example-record` when `--record-dir` and `SOL27_RECORD_DIR` are unset.
//   - Automatically mounts `<recordDir>/cas/sha256` when `--cas-dir` and `SOLWORLD_MEDIA_CAS` are unset.
//   - When bound to a non-loopback HOST (e.g. HOST=0.0.0.0 in container/cloud deployments)
//     or started with --no-legacy / SOLWORLD_DISABLE_LEGACY=1:
//       * Optional local dev routes are FORCE-DISABLED.
//       * Stewards auth is FORCE-LOCKED to () => false (fail-closed 403 on ?stewards=1).
//
// Usage:
//   node server.mjs [--host 127.0.0.1] [--port 4838] [--record-dir ./example-record] [--cas-dir /path] [--mount-prefix /spatial] [--no-legacy] [--studio-preview]
//     [--allow-gestation-preview]   (or SOL27_ALLOW_GESTATION_PREVIEW=1) serve a record in sheltered gestation as a
//                                   noindex steward preview; without it such a record is refused at start and per request
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createSpatialPackServer } from './src/pack-handler.mjs'
import { createViewingRoomRegistry, VIEWING_ROOM_PUBLIC_RELEASE_APPROVED } from './tools/viewing-room.mjs'
import { createExtraAgentSource } from './tools/monograph-adapter.mjs'
import {
  envAllowsGestationPreview,
  GESTATION_PREVIEW_FLAG,
  gestationRefusalMessage,
  readShelteredGestation,
} from './tools/record/gestation.mjs'

function parseArgs(argv) {
  const out = {
    legacy: process.env.SOLWORLD_DISABLE_LEGACY !== '1',
    studioPreview: process.env.SOL27_STUDIO_PREVIEW === '1' || process.env.SOLWORLD_STUDIO_PREVIEW === '1',
    viewingRoom: process.env.SOLWORLD_VIEWING_ROOM === '1',
    viewingRoomConfig: process.env.SOLWORLD_VIEWING_ROOM_CONFIG ?? '',
    extraAgentSpecs: [],
    allowGestationPreview: envAllowsGestationPreview(),
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--record-dir' && argv[i + 1]) out.recordDir = argv[++i]
    else if (a === '--cas-dir' && argv[i + 1]) out.casDir = argv[++i]
    else if (a === '--spatial-layout' && argv[i + 1]) out.spatialLayoutPath = argv[++i]
    else if (a === '--pack-dir' && argv[i + 1]) out.legacyPackDir = argv[++i]
    else if (a === '--mount-prefix' && argv[i + 1]) out.mountPrefix = argv[++i]
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i]
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i])
    else if (a === '--no-legacy') out.legacy = false
    else if (a === '--studio-preview') out.studioPreview = true
    else if (a === '--viewing-room') out.viewingRoom = true
    else if (a === '--viewing-room-config' && argv[i + 1]) out.viewingRoomConfig = argv[++i]
    else if (a === '--max-image-width' && argv[i + 1]) out.maxImageWidth = argv[++i]
    else if (a === '--extra-agent' && argv[i + 1]) out.extraAgentSpecs.push(argv[++i])
    else if (a === GESTATION_PREVIEW_FLAG) out.allowGestationPreview = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const HOST = args.host ?? process.env.HOST ?? '127.0.0.1'
const PORT = Number(args.port ?? process.env.PORT ?? 4838)
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  console.error(`[sol27] Invalid port "${args.port ?? process.env.PORT}". Use an integer between 1 and 65535 (e.g. PORT=4839 npm run dev).`)
  process.exit(1)
}
const isLoopbackOnly = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1'
const enableLegacyRoutes = isLoopbackOnly && Boolean(args.legacy)

const resolvedRecordDir = resolve(
  args.recordDir ?? process.env.SOL27_RECORD_DIR ?? join(import.meta.dirname, 'example-record'),
)
if (readShelteredGestation(resolvedRecordDir)) {
  if (!args.allowGestationPreview) {
    console.error(`[sol27] ${gestationRefusalMessage(`Record "${basename(resolvedRecordDir)}"`)}`)
    process.exit(1)
  }
  console.warn('[sol27] GESTATION PREVIEW: serving a sheltered record as a steward preview (X-Robots-Tag noindex, nofollow); not a public release.')
}
const resolvedCasDir =
  args.casDir ??
  process.env.SOLWORLD_MEDIA_CAS ??
  (existsSync(join(resolvedRecordDir, 'cas', 'sha256')) ? join(resolvedRecordDir, 'cas', 'sha256') : '')

const defaultCloudVrConfig = '/data/viewing-room/config.json'
const hasCloudVrConfig = existsSync(defaultCloudVrConfig)
const allowCloudWipViewingRoom =
  process.env.SOLWORLD_VIEWING_ROOM !== '0' &&
  (process.env.SOLWORLD_VIEWING_ROOM_WIP_CLOUD === '1' || hasCloudVrConfig)

if (args.viewingRoom && !isLoopbackOnly && !VIEWING_ROOM_PUBLIC_RELEASE_APPROVED && !allowCloudWipViewingRoom) {
  console.warn('[sol27] Viewing Room ignored on non-loopback HOST (local preview only unless multi-party consent is ratified).')
}
const viewingRoom = createViewingRoomRegistry({
  enabled: Boolean(args.viewingRoom || allowCloudWipViewingRoom),
  isLoopbackOnly,
  allowCloudWip: allowCloudWipViewingRoom,
  configPath: args.viewingRoomConfig || (allowCloudWipViewingRoom && hasCloudVrConfig ? defaultCloudVrConfig : ''),
})

const explicitPackDir = args.legacyPackDir ?? process.env.SOLWORLD_PACK ?? process.env.SOLWORLD_PACK_DIR ?? ''
const explicitLayoutPath = args.spatialLayoutPath ?? process.env.SOLWORLD_SPATIAL_LAYOUT ?? ''

// Optional local loopback multi-agent switching via `--extra-agent <id>:<recordOrMonographPath>`
const extraAgents = {}
if (isLoopbackOnly) {
  for (const spec of args.extraAgentSpecs) {
    const sepIdx = spec.indexOf(':')
    if (sepIdx <= 0) continue
    const id = spec.slice(0, sepIdx).trim().toLowerCase()
    const targetPath = resolve(spec.slice(sepIdx + 1).trim())
    if (!id || !targetPath) continue
    const src = targetPath.endsWith('.json')
      ? createExtraAgentSource(id, { monographPath: targetPath })
      : createExtraAgentSource(id, { recordDir: targetPath })
    if (!src.isAvailable()) continue
    // The pack handler re-checks every request; this only reports the state at start.
    if (readShelteredGestation(src.recordDir) && !args.allowGestationPreview) {
      console.warn(`[sol27] extra agent "${id}" is in sheltered gestation and will not be served (${GESTATION_PREVIEW_FLAG} to preview).`)
    }
    extraAgents[id] = src
  }
}

const studioPreviewMode = isLoopbackOnly && (Boolean(args.studioPreview) || Object.keys(extraAgents).length > 0)

const parseMaxImageWidth = (raw) => {
  if (raw === undefined || raw === null || raw === '') return undefined
  const s = String(raw).trim().toLowerCase()
  if (s === 'original' || s === 'none' || s === '0') return null
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}
let agentJsonMaxWidth
try {
  const agentJsonPath = join(resolvedRecordDir, 'agent.json')
  if (existsSync(agentJsonPath)) {
    const parsedAgent = JSON.parse(readFileSync(agentJsonPath, 'utf8'))
    agentJsonMaxWidth = parseMaxImageWidth(parsedAgent?.maxImageWidth)
  }
} catch {}
const explicitMaxWidth =
  parseMaxImageWidth(args.maxImageWidth) ??
  parseMaxImageWidth(process.env.SOL27_MAX_IMAGE_WIDTH) ??
  parseMaxImageWidth(process.env.SOLWORLD_MAX_IMAGE_WIDTH) ??
  agentJsonMaxWidth

const { server, source } = createSpatialPackServer({
  recordDir: resolvedRecordDir,
  ...(resolvedCasDir ? { casDir: resolvedCasDir } : {}),
  spatialLayoutPath: explicitLayoutPath,
  legacyPackDir: explicitPackDir,
  mountPrefix: args.mountPrefix ?? process.env.MOUNT_PREFIX ?? '',
  enableLegacyRoutes,
  publicOnly: !enableLegacyRoutes,
  studioPreviewMode,
  viewingRoom,
  extraAgents,
  allowGestationPreview: Boolean(args.allowGestationPreview),
  maxPublicWidth: explicitMaxWidth !== undefined
    ? explicitMaxWidth
    : (isLoopbackOnly ? null : 2400),
  rateLimit: { burst: 60, refillPerMin: 30, bypassLoopback: isLoopbackOnly },
  authorizeStewards: isLoopbackOnly
    ? (req) => {
        const ip = req.socket?.remoteAddress ?? ''
        return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
      }
    : () => false,
})

const info = source.getPackInfo()

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    const altPort = PORT > 0 && PORT < 65535 ? PORT + 1 : 4839
    console.error(`Port ${PORT} is already in use. Retry with PORT=${altPort} npm run dev or node server.mjs --port ${altPort}`)
    process.exit(1)
  }
  console.error(`[sol27] Failed to start server on ${HOST}:${PORT}: ${err?.message ?? err}`)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  const gitTag = info.drivers.gitRecord.available
    ? `git-record=${info.drivers.gitRecord.agentId}@${String(info.drivers.gitRecord.gitHead ?? '').slice(0, 7)} (${info.media.indexedHashes} sha256 media)`
    : 'git-record=unavailable'
  const modeTag = enableLegacyRoutes ? 'local-dev' : 'public-cloud'
  console.log(`sol27 museum: http://${HOST}:${PORT}/  [${gitTag} · ${modeTag}]`)
})

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 4000).unref()
  })
}
