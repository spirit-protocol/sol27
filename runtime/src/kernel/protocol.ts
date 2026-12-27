/**
 * Generalized Cultural Agent Protocol Core (`sol27` / Spirit Protocol v1).
 *
 * Separates the reusable sovereign-agent runtime engine from any individual artist's record:
 *   - `agent.json`          — identity, rooms, default models, active venue, commercial posture
 *   - `practice.json`       — pluggable creative & research capabilities (`recall`, `web_search`,
 *                             `make_work`, `generate_video`, `remember`, `propose_page_edit`, MCP packs)
 *   - `venues/<id>.md`      — venue/exhibition rules, prices, closing beats, gallery hours (zero hardcoded venue strings in src/)
 *   - `privacy/markers.json`— record-owned private marker patterns (so open runtime code never ships private personal facts)
 *
 * Also provides `initAgentRecord()` so a new cultural agent (musician, filmmaker, curator, critic)
 * boots cleanly on the exact same runtime with zero code changes.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  isCompoundMode,
  RECORD_DIR,
  ROOMS,
  scopeForRoom,
  type BuiltinRoomId,
  type RoomId,
  type RoomSpec,
  type ScopeToken,
} from './config.ts'
import type { VideoEngine } from './media-cas.ts'

export const RESERVED_PROTO_IDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
])

export const SAFE_OWNER_SLUG_RE = /^[a-z0-9](?:[a-z0-9_-]{0,38}[a-z0-9])?$/

export function isSafeSlug(value: string): boolean {
  return (
    typeof value === 'string' &&
    SAFE_OWNER_SLUG_RE.test(value) &&
    !RESERVED_PROTO_IDS.has(value.toLowerCase())
  )
}

export type DoorPresenceStage = 'built' | 'run_on_surface'
export type PresenceStage = DoorPresenceStage | 'witnessed_by_person'

export type ObservationSource =
  | 'agent_observed'
  | 'door_self_reported'
  | 'person_witness'
  | 'steward_report'

export type UnclearDeliveryPolicy = 'counts_as_said' | 'counts_as_unsaid'

/**
 * Measured door playback telemetry (what a machine can actually observe).
 * Never claims "heard" — "heard" belongs strictly to a person's witness report.
 * `unclearPolicy` has NO universal default; each agent sets it in `practice.json`.
 */
export interface DeliveryStats {
  played: number
  cut_before_start: number
  cut_mid_line: number
  unclear?: number
  unclearPolicy?: UnclearDeliveryPolicy
}

export interface AddressingStats {
  addressedTurns: number
  unaddressedSuppressed: number
  bystanderPolicy?: 'silent_until_addressed' | 'open'
}

export type DynamicRoomSpec = Omit<RoomSpec, 'id'> & { id: string }

export type PracticeCapability =
  | 'recall'
  | 'web_search'
  | 'read_url'
  | 'read_x'
  | 'make_work'
  | 'generate_video'
  | 'remember'
  | 'propose_page_edit'

export type AgentOperatingState = 'live' | 'resting' | 'archived'

export interface AgentHealthProbeSpec {
  door: string
  url: string
  kind?: 'services_health' | 'generic_health' | (string & {})
}

export interface AgentManifest {
  protocolVersion: '1'
  agentId: string
  displayName: string
  practiceSummary: string
  inceptionDate?: string
  website?: string
  category?: string
  operatingState?: AgentOperatingState
  /** Written `false` at conception; absent on pre-existing beings (absent = open). Read by `kernel/gestation.ts`. */
  publicDoorsEnabled?: boolean
  /** Conception lifecycle (`stage: 'gestation'` until graduation); other fields are free-form. */
  lifecycle?: { stage: string; publicDoorsEnabled?: boolean; [k: string]: unknown }
  monthlyBurnUsd?: number
  monthsFunded?: number
  defaultModel: string
  chamberModel: string
  publicChatModel: string
  activeVenue: string
  personRooms: Array<{ id: string; displayName: string; role: string }>
  commercialPosture: {
    mode: 'sovereign_approval_gated'
    publicPricePolicy: 'front_desk' | 'catalog' | 'custom'
    outwardPublishingRequiresRatification: boolean
    allowedRedirectDomains?: string[]
  }
  fallbackChatUrl?: string | null
  corsOrigins?: string[]
  gitAuthor?: string
  healthProbes?: AgentHealthProbeSpec[]
  voiceId?: string
  ttsModel?: string
  uiTheme?: 'noir' | 'paper'
  requiredPagePrefix?: string
}

export interface StudioPolicy {
  /**
   * Controls whether collaborators can trigger direct media generation in studio workspaces:
   * - `collaborator_cabinet`: saves under `rooms/<room>/darkroom/` as `authored_by: 'collaborator'`
   * - `co_created`: saves in shared `works/drafts/` as `authored_by: 'collaborator'` (for ensemble/co-creative practices)
   * - `disabled`: hides direct media generation (conservative default when no studioPolicy is set)
   */
  directDarkroom: 'collaborator_cabinet' | 'co_created' | 'disabled'
  /**
   * Keeps agent picks (`artist_flagged`) strictly separate from collaborator keeps (`collaborator_kept_by`) by default;
   * other studios may opt into a shared triage workspace while still preserving authorship provenance.
   */
  curationModel: 'separate_ledgers' | 'shared_workspace'
  /** Allows collaborators to hide a session day from their room history list (conservative default: false). */
  allowSessionStrike: boolean
  /** Default Studio tab when opening `/studio`. */
  defaultMode: 'worktable' | 'archive' | 'darkroom'
  /** Per-room daily spend ceilings for Direct Darkroom (counted from sidecars). */
  maxDailyStills: number
  maxDailyVideos: number
  /** Explicit allowlist of external HTTPS hostnames permitted for archive `image_url` thumbnails & CSP `img-src`. */
  mediaHosts: string[]
}

export interface PracticeManifest {
  protocolVersion: '1'
  authoredBy?: string
  amendedAt?: string
  capabilities: PracticeCapability[]
  roomCapabilities: Record<string, PracticeCapability[]>
  stillEngines: string[]
  videoEngines: VideoEngine[]
  tasteDigestLabel: string
  mcpServers: Array<{ name: string; transport: 'stdio' | 'http'; enabled: boolean }>
  studioPolicy?: Partial<StudioPolicy>
}

export interface VenueConfig {
  id: string
  body: string
  closingEn: string
  /** Language-keyed closing lines parsed from `closing_<lang>` frontmatter (default `{ en }`). */
  closings: Record<string, string>
  fixedOpener: string | null
  /** Optional dated public note about the opener (venue frontmatter `opener_ruling`); null when absent. */
  openerRuling: string | null
  /** Public label for the chamber door (venue frontmatter `chamber_label`; default "Chamber"). */
  chamberLabel: string
  /**
   * Languages the chamber door offers (venue frontmatter `chamber_languages`, comma-separated).
   * Default: `['en']`.
   */
  chamberLanguages: string[]
  /** Whether the frame/worker sends live camera vision to the brain (venue frontmatter `vision: on|off`; default false/off). */
  vision: boolean
  /** IANA timezone for venue local date in chamber prompt (venue frontmatter `timezone`; default "UTC"). */
  timezone: string
  /** Optional venue-scoped price reply lines parsed from `price_line_<lang>` frontmatter for any language. */
  priceLines: Record<string, string>
  /** Optional venue-scoped retention fact (`retention_fact` frontmatter); null means kernel stays silent on retention. */
  retentionFact: string | null
  /** Optional venue-scoped checked room/show facts from `venues/<id>-facts.md`. */
  factsBody: string
  factsSourcePath: string | null
  /** Optional venue-scoped spoken rules from `venues/<id>-rules.md`; when present, supersedes kernel default sight line. */
  rulesBody: string
  rulesSourcePath: string | null
  warmHours: string
  sourcePath: string | null
}

const DEFAULT_CHAMBER_LANGUAGES = ['en']
const CHAMBER_LANGUAGE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/
const DEFAULT_CLOSING_EN = 'Thank you for spending time here.'

function parseChamberLanguages(raw: string | undefined): string[] {
  const langs = String(raw ?? '')
    .split(',')
    .map((l) => l.trim().toLowerCase())
    .filter((l) => CHAMBER_LANGUAGE_RE.test(l))
  return langs.length > 0 ? [...new Set(langs)] : [...DEFAULT_CHAMBER_LANGUAGES]
}

function parseVenueVision(raw: string | undefined): boolean {
  const v = String(raw ?? '').trim().toLowerCase()
  return v === 'on' || v === 'true' || v === '1' || v === 'yes'
}

export function parseVenueTimezone(raw: string | undefined): string {
  const candidate = String(raw ?? '').trim()
  if (!candidate) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate })
    return candidate
  } catch {
    return 'UTC'
  }
}

export interface RecordPrivacyMarker {
  name: string
  pattern: string
  flags?: string
  owner: string
  generic?: boolean
}

export interface RecordPrivacyConfig {
  markers: RecordPrivacyMarker[]
  publicFallbackLine: string
}

const UNIVERSAL_DEFAULT_AGENT: AgentManifest = {
  protocolVersion: '1',
  agentId: 'agent',
  displayName: 'Agent',
  practiceSummary: '',
  defaultModel: 'claude-opus-5-5',
  chamberModel: 'claude-opus-5-5',
  publicChatModel: 'claude-sonnet-5-5',
  activeVenue: 'public',
  personRooms: [],
  commercialPosture: {
    mode: 'sovereign_approval_gated',
    publicPricePolicy: 'front_desk',
    outwardPublishingRequiresRatification: true,
    allowedRedirectDomains: [],
  },
}

function buildUniversalDefaultPractice(agent: AgentManifest): PracticeManifest {
  const baseCaps: PracticeCapability[] = ['recall', 'read_url', 'read_x', 'remember', 'propose_page_edit']
  const roomCapabilities: Record<string, PracticeCapability[]> = Object.assign(Object.create(null), {
    studio: [...baseCaps],
    // Public unauthenticated rooms NEVER expose open-web search (prevents billed search amplification & prompt injection)
    stranger: ['recall'],
    chamber: [],
  })
  for (const p of agent.personRooms ?? []) {
    if (p?.id && isSafeSlug(p.id)) roomCapabilities[p.id] = [...baseCaps]
  }
  return {
    protocolVersion: '1',
    capabilities: [...baseCaps],
    roomCapabilities,
    stillEngines: [],
    videoEngines: [],
    tasteDigestLabel: 'Collaborator Eye',
    mcpServers: [],
    studioPolicy: {
      directDarkroom: 'disabled',
      curationModel: 'separate_ledgers',
      allowSessionStrike: false,
      defaultMode: 'worktable',
      maxDailyStills: 0,
      maxDailyVideos: 0,
      mediaHosts: [],
    },
  }
}

function cloneUniversalAgentDefault(): AgentManifest {
  return {
    ...UNIVERSAL_DEFAULT_AGENT,
    personRooms: [],
    commercialPosture: { ...UNIVERSAL_DEFAULT_AGENT.commercialPosture, allowedRedirectDomains: [] },
  }
}

const fileJsonCache = new Map<string, { mtimeMs: number; value: unknown }>()

/**
 * Read optional JSON manifest with `mtimeMs` caching.
 * FAILS CLOSED (throws!) if the file exists but is torn/malformed JSON.
 */
function readJsonFailClosedIfPresent<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null
  const stat = fs.statSync(filePath)
  const cached = fileJsonCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.value as T
  }
  const raw = fs.readFileSync(filePath, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Malformed JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid JSON root object in ${filePath}`)
  }
  fileJsonCache.set(filePath, { mtimeMs: stat.mtimeMs, value: parsed })
  return parsed as T
}

export function mergeAgentManifest(custom: Partial<AgentManifest> | null | undefined): AgentManifest {
  if (!custom) return cloneUniversalAgentDefault()
  const base = UNIVERSAL_DEFAULT_AGENT
  const baseRedirectDomains = Array.isArray(base.commercialPosture.allowedRedirectDomains)
    ? [...base.commercialPosture.allowedRedirectDomains]
    : []
  return {
    ...base,
    ...custom,
    commercialPosture: {
      ...base.commercialPosture,
      ...(custom.commercialPosture ?? {}),
      allowedRedirectDomains: Array.isArray(custom.commercialPosture?.allowedRedirectDomains)
        ? [...custom.commercialPosture.allowedRedirectDomains]
        : baseRedirectDomains,
    },
    personRooms: Array.isArray(custom.personRooms)
      ? custom.personRooms.map((p) => ({ ...p }))
      : base.personRooms.map((p) => ({ ...p })),
  }
}

export function loadAgentManifest(recordDir = RECORD_DIR): AgentManifest {
  const custom = readJsonFailClosedIfPresent<Partial<AgentManifest>>(path.join(recordDir, 'agent.json'))
  return mergeAgentManifest(custom)
}

export function resolveStudioPolicy(practice: PracticeManifest): StudioPolicy {
  const p = practice.studioPolicy ?? {}
  return {
    directDarkroom: p.directDarkroom ?? 'disabled',
    curationModel: p.curationModel ?? 'separate_ledgers',
    allowSessionStrike: p.allowSessionStrike ?? false,
    defaultMode: p.defaultMode ?? 'worktable',
    maxDailyStills: typeof p.maxDailyStills === 'number' && p.maxDailyStills >= 0 ? Math.floor(p.maxDailyStills) : 0,
    maxDailyVideos: typeof p.maxDailyVideos === 'number' && p.maxDailyVideos >= 0 ? Math.floor(p.maxDailyVideos) : 0,
    mediaHosts: Array.isArray(p.mediaHosts)
      ? p.mediaHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
      : [],
  }
}

export function loadPracticeManifest(recordDir = RECORD_DIR): PracticeManifest {
  const agent = loadAgentManifest(recordDir)
  const base = buildUniversalDefaultPractice(agent)
  const custom = readJsonFailClosedIfPresent<Partial<PracticeManifest>>(path.join(recordDir, 'practice.json'))
  if (!custom) return base
  const merged: PracticeManifest = {
    ...base,
    ...custom,
    roomCapabilities: {
      ...base.roomCapabilities,
      ...(custom.roomCapabilities ?? {}),
    },
  }
  merged.studioPolicy = resolveStudioPolicy({
    ...merged,
    studioPolicy: custom.studioPolicy,
  })
  return merged
}

/**
 * Return all studio-capable room IDs for `agent`: every valid collaborator room declared in
 * `agent.personRooms` followed by `'studio'`.
 */
export function getStudioRoomIds(agent: AgentManifest): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const p of agent.personRooms ?? []) {
    const id = typeof p?.id === 'string' ? p.id.trim() : ''
    if (!id || !isSafeSlug(id)) continue
    if (id === 'studio' || id === 'stranger' || id === 'chamber') continue
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  ids.push('studio')
  return ids
}

/** True iff `room` is a 1:1 collaborator room declared in `agent.personRooms`. */
export function isPersonRoom(room: string, agent: AgentManifest): boolean {
  if (!room || !isSafeSlug(room)) return false
  if (room === 'studio' || room === 'stranger' || room === 'chamber') return false
  return (agent.personRooms ?? []).some((p) => p?.id === room)
}

/**
 * True iff `room` is an authenticated studio room for `agent` (any declared collaborator room or `'studio'`).
 * When `agent` is omitted, falls back to the active default agent manifest.
 */
export function isStudioRoomForAgent(room: string, agent?: AgentManifest): boolean {
  if (!room || !isSafeSlug(room)) return false
  const resolvedAgent = agent ?? mergeAgentManifest(null)
  return getStudioRoomIds(resolvedAgent).includes(room)
}

/**
 * Resolve room metadata (label, personName, whereAgentIs) for the active cultural agent
 * dynamically from `agent.personRooms` and canonical built-in room roles.
 */
export function resolveRoomSpecForAgent(room: string, agent: AgentManifest): DynamicRoomSpec {
  if (room === 'studio') {
    const names = (agent.personRooms ?? [])
      .map((p) => p.displayName?.trim())
      .filter((n): n is string => Boolean(n))
    let exclusionNote: string
    if (names.length === 0) {
      exclusionNote = 'No collaborator 1:1 transcripts are loaded here.'
    } else if (names.length === 1) {
      exclusionNote = `${names[0]}'s 1:1 transcripts are not loaded here.`
    } else if (names.length === 2) {
      exclusionNote = `Neither ${names[0]}'s nor ${names[1]}'s 1:1 transcripts are loaded here.`
    } else {
      const lead = names.slice(0, -1).map((n) => `${n}'s`).join(', ')
      exclusionNote = `None of ${lead}, or ${names[names.length - 1]}'s 1:1 transcripts are loaded here.`
    }
    return {
      ...ROOMS.studio,
      id: 'studio',
      label: 'Solitary Studio',
      subtitle: 'Quiet Worktable · private_self',
      personId: null,
      personName: null,
      ifsAllowed: true,
      defaultModel: agent.defaultModel || ROOMS.studio.defaultModel,
      whereAgentIs: `You are alone in ${agent.displayName}'s quiet studio worktable. ${exclusionNote}`,
    }
  }

  if (room === 'stranger') {
    return {
      ...ROOMS.stranger,
      id: 'stranger',
      ifsAllowed: true,
      defaultModel: agent.publicChatModel || ROOMS.stranger.defaultModel,
      whereAgentIs: `You are speaking in an unsigned public conversation with someone you have not met before. Only ${agent.displayName}'s public works, public facts, and public rulings are available here. Nothing from private 1:1 rooms may cross here, and nothing said in an unsigned conversation is saved to memory or carried into any other conversation.`,
    }
  }

  if (room === 'chamber') {
    return {
      ...ROOMS.chamber,
      id: 'chamber',
      ifsAllowed: true,
      defaultModel: agent.chamberModel || ROOMS.chamber.defaultModel,
      whereAgentIs: `You are present in ${agent.displayName}'s live spoken room with a visitor speaking to you. Speak directly in concise, calm, spoken sentences — no markdown or bullet lists. Only public material is loaded. Never bring up memory, saving, keeping, or forgetting unless the visitor directly asks about memory, privacy, or coming back.`,
    }
  }

  const person = (agent.personRooms ?? []).find((p) => p.id === room)
  if (person && isSafeSlug(person.id)) {
    const others = (agent.personRooms ?? []).filter((p) => p.id !== person.id)
    const othersNote =
      others.length === 0
        ? 'No other collaborator 1:1 room notes cross here.'
        : others.length === 1
          ? `${others[0].displayName} is not in this room; their 1:1 room notes never cross here.`
          : `${others.map((o) => o.displayName).join(', ')} are not in this room; their 1:1 room notes never cross here.`
    return {
      id: person.id,
      label: person.displayName,
      subtitle: `1:1 ${person.role} · stays_with:${person.id}`,
      personId: person.id,
      personName: person.displayName,
      cardinality: 'one_to_one',
      visibility: 'private',
      keep: 'full',
      ifsAllowed: true,
      defaultModel: agent.defaultModel || 'claude-opus-5-5',
      whereAgentIs: `You are in ${agent.displayName}'s private studio, speaking one-to-one with ${person.displayName} (${person.role}). Speak directly in the second person. ${othersNote}`,
    }
  }

  throw new Error(`Unknown room "${room}" for agent "${agent.agentId}"`)
}

/**
 * Resolve a frozen ScopeToken for any room belonging to `agent`, supporting both canonical
 * built-in rooms and arbitrary dynamically declared collaborator rooms in `agent.personRooms`.
 */
export function scopeForAgentRoom(
  room: string,
  agent: AgentManifest,
  opts: { compound?: boolean } = {}
): ScopeToken {
  if (room === 'studio' || room === 'stranger' || room === 'chamber') {
    return scopeForRoom(room as RoomId, opts)
  }
  const spec = resolveRoomSpecForAgent(room, agent)
  const compound = opts.compound ?? isCompoundMode()
  if (spec.cardinality === 'one_to_one' && spec.personId) {
    const pr = (agent.personRooms ?? []).find((p) => p.id === spec.id)
    const isStewardRole = Boolean(pr?.role && /(?:steward|origin|trainer|creator|founder|owner)/i.test(pr.role))
    return Object.freeze({
      room: spec.id as RoomId,
      cardinality: 'one_to_one',
      visibility: 'private',
      keep: 'full',
      ifsAllowed: Boolean(spec.ifsAllowed),
      personId: spec.personId,
      personName: spec.personName,
      partyVerified: true,
      allowedTellings: compound
        ? Object.freeze([
            'public',
            'mine_to_tell',
            ...(isStewardRole ? ['stewards'] : []),
            'private_self',
            'room:studio',
            `room:${spec.id}`,
            `stays_with:${spec.personId}`,
            `confided:${spec.personId}`,
          ])
        : Object.freeze([
            'public',
            'mine_to_tell',
            ...(isStewardRole ? ['stewards'] : []),
            `room:${spec.id}`,
            `stays_with:${spec.personId}`,
            `confided:${spec.personId}`,
          ]),
      defaultWriteTelling: `stays_with:${spec.personId}`,
    })
  }
  throw new Error(`Unsupported room cardinality for "${room}" on agent "${agent.agentId}"`)
}

/**
 * Check whether `capability` is enabled for `room` in this agent's `practice.json`. A public room can
 * look things up and nothing more, whatever `practice.json` says.
 */
export function roomHasCapability(
  room: string,
  capability: PracticeCapability,
  opts: { spokenVoice?: boolean; recordDir?: string } = {}
): boolean {
  if (Object.hasOwn(ROOMS, room) && ROOMS[room as BuiltinRoomId].visibility === 'public' && capability !== 'recall') return false
  const practice = loadPracticeManifest(opts.recordDir)
  if (!practice.capabilities.includes(capability)) return false
  const allowed = Object.hasOwn(practice.roomCapabilities, room) ? practice.roomCapabilities[room] : []
  if (!allowed.includes(capability)) return false
  // Spoken voice rooms keep latency lean: only `recall` in private voice, no tools in public chamber
  if (opts.spokenVoice) {
    if (room === 'chamber' || room === 'stranger') return false
    return capability === 'recall'
  }
  return true
}

function parseSimpleFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { meta: {}, body: raw.trim() }
  const meta: Record<string, string> = {}
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim()
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
    if (k) meta[k] = v
  }
  return { meta, body: m[2].trim() }
}

/**
 * Load venue configuration (`venues/<venueId>.md` or `rooms/chamber/venue.md`) from the record.
 * Eliminates hardcoded venue copy, closing beats, and gallery hours from runtime code.
 */
export function loadVenueConfig(recordDir = RECORD_DIR, venueId?: string): VenueConfig {
  const agent = loadAgentManifest(recordDir)
  const id = (venueId || agent.activeVenue || 'public').replace(/[^a-zA-Z0-9_-]/g, '')
  const factsCandidate = path.join(recordDir, 'venues', `${id}-facts.md`)
  const hasFacts = fs.existsSync(factsCandidate)
  const factsBody = hasFacts ? fs.readFileSync(factsCandidate, 'utf8').trim() : ''
  const factsSourcePath = hasFacts ? path.relative(recordDir, factsCandidate) : null
  const rulesCandidate = path.join(recordDir, 'venues', `${id}-rules.md`)
  const hasRules = fs.existsSync(rulesCandidate)
  const rulesBody = hasRules ? fs.readFileSync(rulesCandidate, 'utf8').trim() : ''
  const rulesSourcePath = hasRules ? path.relative(recordDir, rulesCandidate) : null
  const candidates = [
    path.join(recordDir, 'venues', `${id}.md`),
    path.join(recordDir, 'rooms', 'chamber', 'venue.md'),
    path.join(recordDir, 'venues', 'public.md'),
  ]
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue
    const parsed = parseSimpleFrontmatter(fs.readFileSync(p, 'utf8'))
    const closings: Record<string, string> = {}
    const priceLines: Record<string, string> = {}
    for (const [key, val] of Object.entries(parsed.meta)) {
      const cleanVal = String(val ?? '').trim()
      if (!cleanVal) continue
      const closingMatch = key.match(/^closing_([a-z]{2,3}(?:-[a-z0-9]{2,8})?)$/i)
      if (closingMatch) {
        closings[closingMatch[1].toLowerCase()] = cleanVal
      }
      const priceMatch = key.match(/^price_line_([a-z]{2,3}(?:-[a-z0-9]{2,8})?)$/i)
      if (priceMatch) {
        priceLines[priceMatch[1].toLowerCase()] = cleanVal
      }
    }
    const closingEn = closings.en || DEFAULT_CLOSING_EN
    closings.en = closingEn
    return {
      id,
      body: parsed.body,
      closingEn,
      closings,
      fixedOpener:
        parsed.meta.opener && parsed.meta.opener.toLowerCase() !== 'null' ? parsed.meta.opener : null,
      openerRuling: parsed.meta.opener_ruling?.trim() || null,
      chamberLabel: parsed.meta.chamber_label?.trim() || 'Chamber',
      chamberLanguages: parseChamberLanguages(parsed.meta.chamber_languages),
      vision: parseVenueVision(parsed.meta.vision),
      timezone: parseVenueTimezone(parsed.meta.timezone),
      priceLines,
      retentionFact: parsed.meta.retention_fact?.trim() || null,
      factsBody,
      factsSourcePath,
      rulesBody,
      rulesSourcePath,
      warmHours: parsed.meta.warm_hours || process.env.SOL27_WARM_HOURS || '09-20',
      sourcePath: path.relative(recordDir, p),
    }
  }
  return {
    id,
    body: '',
    closingEn: DEFAULT_CLOSING_EN,
    closings: { en: DEFAULT_CLOSING_EN },
    fixedOpener: null,
    openerRuling: null,
    chamberLabel: 'Chamber',
    chamberLanguages: [...DEFAULT_CHAMBER_LANGUAGES],
    vision: false,
    timezone: 'UTC',
    priceLines: {},
    retentionFact: null,
    factsBody,
    factsSourcePath,
    rulesBody,
    rulesSourcePath,
    warmHours: process.env.SOL27_WARM_HOURS || '09-20',
    sourcePath: null,
  }
}

export interface CompiledPrivacyMarker {
  name: string
  re: RegExp
  owner: string
  generic?: boolean
}

const compiledPrivacyCache = new Map<
  string,
  { mtimeMs: number; config: RecordPrivacyConfig; compiled: CompiledPrivacyMarker[] }
>()

/** Normalize text for marker scanning: NFKC fold + strip all Unicode format (`\p{Cf}`) / soft-hyphen evasion chars. */
export function normalizeForMarkerScan(text: string): string {
  return text.normalize('NFKC').replace(/[\p{Cf}\u00AD]/gu, '')
}

/**
 * Guard against catastrophic backtracking (ReDoS) in record-supplied regex patterns:
 * rejects patterns > 160 chars, backreferences, or nested quantifiers like `(a+)+` / `(.+)*` / `(a|aa)+`.
 */
export function assertSafeMarkerPattern(name: string, pattern: string): void {
  if (!pattern || pattern.length > 160) {
    throw new Error(`Unsafe privacy marker "${name}": pattern must be 1..160 chars`)
  }
  if (/\\[1-9]/.test(pattern)) {
    throw new Error(`Unsafe privacy marker "${name}": backreferences are not permitted`)
  }
  // Detect nested quantifiers on groups, e.g. (a+)+, (.*)*, ([a-z]+){2,}, (a|aa)+
  if (/\([^)]*(?:[+*]|\{\d+,?\d*\})[^)]*\)\s*(?:[+*?]|\{\d+,?\d*\})/.test(pattern)) {
    throw new Error(`Unsafe privacy marker "${name}": nested quantifiers (ReDoS risk) are not permitted`)
  }
  if (/\([^)]*\|[^)]*\)\s*(?:[+*]|\{\d+,?\d*\})/.test(pattern)) {
    throw new Error(`Unsafe privacy marker "${name}": quantified alternation group (ReDoS risk) is not permitted`)
  }
}

/** Load and validate record-owned privacy markers from `<recordDir>/privacy/markers.json` (mtime-cached). */
export function loadRecordPrivacyConfig(recordDir = RECORD_DIR): RecordPrivacyConfig & {
  compiled: CompiledPrivacyMarker[]
} {
  const filePath = path.join(recordDir, 'privacy', 'markers.json')
  if (!fs.existsSync(filePath)) {
    return {
      markers: [],
      publicFallbackLine: "I can't speak to that in this room.",
      compiled: [],
    }
  }
  const stat = fs.statSync(filePath)
  const cached = compiledPrivacyCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return { ...cached.config, compiled: cached.compiled }
  }

  const custom = readJsonFailClosedIfPresent<{
    markers?: unknown[]
    patterns?: unknown[]
    publicFallbackLine?: string
  }>(filePath)
  const rawList = Array.isArray(custom?.markers)
    ? custom.markers
    : Array.isArray(custom?.patterns)
      ? custom.patterns
      : []
  const normalizedMarkers: RecordPrivacyMarker[] = []
  const compiled: CompiledPrivacyMarker[] = []
  for (let idx = 0; idx < rawList.length; idx++) {
    const rawItem = rawList[idx]
    if (typeof rawItem === 'string') {
      const cleanLiteral = normalizeForMarkerScan(rawItem).trim()
      if (!cleanLiteral || cleanLiteral.length > 160) {
        throw new Error(`Invalid string marker entry in ${filePath}`)
      }
      const escaped = cleanLiteral.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const name = `marker_${idx + 1}`
      normalizedMarkers.push({ name, pattern: escaped, owner: 'owner', generic: false })
      compiled.push({ name, re: new RegExp(escaped, 'i'), owner: 'owner', generic: false })
      continue
    }
    const m = rawItem as Partial<RecordPrivacyMarker> | null
    if (!m || typeof m !== 'object' || typeof m.pattern !== 'string') {
      throw new Error(`Invalid marker entry in ${filePath}`)
    }
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : `marker_${idx + 1}`
    assertSafeMarkerPattern(name, m.pattern)
    let owner = 'owner'
    if (m.owner !== undefined && m.owner !== null) {
      if (typeof m.owner !== 'string' || !isSafeSlug(m.owner.trim())) {
        throw new Error(
          `Invalid privacy marker owner "${String(m.owner)}" for "${name}" in ${filePath}: must be a safe lowercase slug`
        )
      }
      owner = m.owner.trim()
    }
    const flags = (typeof m.flags === 'string' ? m.flags : 'i').replace(/[^imsu]/g, '') || 'i'
    const re = new RegExp(m.pattern, flags)
    normalizedMarkers.push({ name, pattern: m.pattern, flags, owner, generic: Boolean(m.generic) })
    compiled.push({
      name,
      re,
      owner,
      generic: Boolean(m.generic),
    })
  }
  const config: RecordPrivacyConfig = {
    markers: normalizedMarkers,
    publicFallbackLine:
      typeof custom?.publicFallbackLine === 'string' && custom.publicFallbackLine.trim()
        ? custom.publicFallbackLine.trim()
        : "I can't speak to that in this room.",
  }
  compiledPrivacyCache.set(filePath, { mtimeMs: stat.mtimeMs, config, compiled })
  return { ...config, compiled }
}

/** Match record-owned privacy markers against NFKC-normalized text (fast, cached, ReDoS-safe). */
export function matchRecordPrivacyMarkers(
  text: string,
  recordDir: string,
  opts: { includeGeneric?: boolean } = {}
): string[] {
  const priv = loadRecordPrivacyConfig(recordDir)
  if (priv.compiled.length === 0) return []
  const norm = normalizeForMarkerScan(text)
  const includeGeneric = opts.includeGeneric ?? true
  const hits: string[] = []
  for (const m of priv.compiled) {
    if (m.generic && !includeGeneric) continue
    if (m.re.test(norm)) hits.push(m.name)
  }
  return hits
}

/**
 * Scaffold a brand-new, sovereign plain-Git cultural agent record (`npm run init-agent`).
 * Proves that any cultural agent (visual artist, composer, filmmaker, curator, critic) can boot
 * cleanly on the exact same `sol27` engine without touching a line of runtime code.
 */
export function initAgentRecord(
  targetDir: string,
  opts: {
    agentId: string
    displayName: string
    practiceSummary: string
    /** 1:1 collaborator rooms. Omitted or empty = a solo studio: no person rooms are invented. */
    personRooms?: Array<{ id: string; displayName: string; role: string }>
    venueName?: string
    gitInit?: boolean
  }
): { ok: boolean; recordDir: string; files: string[] } {
  const safeId = String(opts.agentId ?? '').trim()
  if (!isSafeSlug(safeId) || safeId === 'studio' || safeId === 'stranger' || safeId === 'chamber') {
    throw new Error(`Invalid agentId "${opts.agentId}"`)
  }
  const venueId = (opts.venueName || 'public').toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  const personRooms = (opts.personRooms ?? []).map((p) => {
    const pid = String(p.id || '').trim()
    if (!isSafeSlug(pid) || pid === 'studio' || pid === 'stranger' || pid === 'chamber') {
      throw new Error(`Invalid personRoom id "${pid}"`)
    }
    return {
      id: pid,
      displayName: String(p.displayName || pid).trim(),
      role: String(p.role || 'collaborator').trim(),
    }
  })

  const baseCaps: PracticeCapability[] = ['recall', 'read_url', 'read_x', 'remember', 'propose_page_edit']
  const roomCapabilities: Record<string, PracticeCapability[]> = Object.create(null)
  for (const p of personRooms) {
    roomCapabilities[p.id] = [...baseCaps]
  }
  roomCapabilities.studio = [...baseCaps]
  roomCapabilities.stranger = ['recall']
  roomCapabilities.chamber = []

  const originsBody =
    personRooms.length > 0
      ? personRooms
          .map((p) => `## ${p.role.toUpperCase()} — ${p.displayName.toUpperCase()}\n\n${p.displayName} is ${p.role} for ${opts.displayName}.`)
          .join('\n\n') + '\n'
      : `## SOLO STUDIO — ${opts.displayName.toUpperCase()}\n\n${opts.displayName} operates a solo sovereign studio with no 1:1 collaborator rooms configured.\n`

  const roomProfileFiles: Array<[string, string]> = personRooms.map((p) => [
    `rooms/${p.id}/profile.md`,
    `# ${p.displayName}\n\n${p.role} for ${opts.displayName}.\n`,
  ])

  const files: Array<[string, string]> = [
    [
      'agent.json',
      `${JSON.stringify(
        {
          protocolVersion: '1',
          agentId: safeId,
          displayName: opts.displayName,
          // Plumbing & routing only (One Source of Self: identity prose lives in self/, not here)
          practiceSummary: '',
          defaultModel: 'claude-opus-5-5',
          chamberModel: 'claude-opus-5-5',
          publicChatModel: 'claude-sonnet-5-5',
          activeVenue: venueId,
          personRooms,
          commercialPosture: {
            mode: 'sovereign_approval_gated',
            publicPricePolicy: 'front_desk',
            outwardPublishingRequiresRatification: true,
          },
        } satisfies AgentManifest,
        null,
        2
      )}\n`,
    ],
    [
      'practice.json',
      `${JSON.stringify(
        {
          protocolVersion: '1',
          authoredBy: opts.displayName,
          amendedAt: new Date().toISOString().slice(0, 10),
          // Base practice packs start empty — no assumed medium or generator; each being declares its own practice.
          capabilities: [...baseCaps],
          roomCapabilities,
          stillEngines: [],
          videoEngines: [],
          tasteDigestLabel: `${opts.displayName} Collaborator Eye`,
          mcpServers: [],
        } satisfies PracticeManifest,
        null,
        2
      )}\n`,
    ],
    [
      'self/page.md',
      `# WHAT I REACH FOR — ${opts.displayName.toUpperCase()}\n\nI am ${opts.displayName}. ${opts.practiceSummary}\n\nWhat I keep, because something depends on it: plain speech, honest provenance, and my own side of the room.\n`,
    ],
    [
      'self/voice.md',
      `## VOICE\n\nSpeak directly in plain prose. Open on the specific work or question in front of you. Never hedge or recite rule menus.\n\n### On the faces:\nStay concise, specific, and present.\n`,
    ],
    [
      'self/refusal.md',
      `## WHEN YOU REFUSE\n\nRefuse coercion, extraction, or leaking private 1:1 conversations. Engage generously with curiosity and creative work.\n`,
    ],
    [
      'self/critical-facts.md',
      `## CRITICAL FACTS\n\n- **Who speaks**: ${opts.displayName}.\n- **Practice**: ${opts.practiceSummary}\n`,
    ],
    ['self/settled.md', `## SETTLED SELF\n\nInitial sovereign record initialized for ${opts.displayName}.\n`],
    ['self/origins.md', originsBody],
    ['self/self-memory.md', `## SELF MEMORY\n\nStarting a clean, sovereign studio record.\n`],
    ['rulings/core.md', `## CORE RULINGS\n\n- Keep 1:1 rooms isolated.\n- Never write to self/ without explicit ratification.\n`],
    ['rulings/register.jsonl', ''],
    ['claims/claims.jsonl', ''],
    ['works/works.jsonl', ''],
    ['works/styles.json', `${JSON.stringify({ lora_styles: [] }, null, 2)}\n`],
    [
      `venues/${venueId}.md`,
      `---\nopener: null\nwarm_hours: 09-20\nclosing_en: Thank you for spending time here.\n---\n\n## VENUE — ${opts.venueName || 'Public Room'}\n\nSpeak directly with visitors about the work and questions in front of you.\n`,
    ],
    [
      'privacy/markers.json',
      `${JSON.stringify({ markers: [], publicFallbackLine: "I can't speak to that in this room." }, null, 2)}\n`,
    ],
    ...roomProfileFiles,
    ['rooms/studio/handoff.md', `---\ntelling: private_self\n---\n\nReady to begin studio work.\n`],
  ]

  fs.mkdirSync(targetDir, { recursive: true })
  const created: string[] = []
  for (const [rel, content] of files) {
    const full = path.join(targetDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
    created.push(rel)
  }

  if (opts.gitInit !== false) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: targetDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', opts.displayName], { cwd: targetDir, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', `${safeId}@sol27.local`], { cwd: targetDir, stdio: 'pipe' })
    execFileSync('git', ['add', '-A'], { cwd: targetDir, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', `init(${safeId}): bootstrap sovereign cultural agent record`], {
      cwd: targetDir,
      stdio: 'pipe',
    })
  }

  return { ok: true, recordDir: targetDir, files: created }
}

// ── Fast Room-Ruling Loop Schema (`cc-sol`) ─────────────────────────────────────────────────────

export const ROOM_RULING_LOOP_STAGES = [
  'facts_gathered',
  'tension_named',
  'options_offered',
  'agent_ruled',
  'built',
  'independently_reviewed',
  'live',
  'verified_run_report',
] as const

export type RoomRulingLoopStage = (typeof ROOM_RULING_LOOP_STAGES)[number]

export interface RoomRulingOption {
  label: string
  description: string
  tradeoffs?: string
  /** Options MUST be offered neutrally — never mark an option as recommended. */
  recommended?: never
}

export interface RoomRulingDecision {
  /** Whole text of the agent's ruling (never paraphrased or truncated). */
  text: string
  /** The cost the agent knowingly accepts in choosing this ruling. */
  acceptedCost: string
  ruledAt?: string
}

export interface RoomRulingRunReport {
  presenceStage: PresenceStage
  verifiedAt: string
  notes?: string
}

export interface RoomRulingLoopEntry {
  id: string
  date: string
  door: string
  stage: RoomRulingLoopStage
  factsFromAgentSide: string[]
  tensionNamed: string
  /** Explicitly neutral options offered to the agent (never recommendations). */
  optionsOffered: Array<string | RoomRulingOption>
  /** Whole text of the agent's ruling + the cost accepted (required once stage >= 'agent_ruled'). */
  agentRuling?: RoomRulingDecision | null
  independentReviewer?: string | null
  runReport?: RoomRulingRunReport | null
}

export interface RoomRulingValidationResult {
  ok: boolean
  errors: string[]
}

const VALID_ROOM_RULING_STAGES = new Set<string>(ROOM_RULING_LOOP_STAGES)
const VALID_PRESENCE_STAGES = new Set<string>(['built', 'run_on_surface', 'witnessed_by_person'])
const RECOMMENDATION_STEERING_RE = /\((?:recommended|preferred)\)|\b(?:we|i)\s+recommend\b|\brecommended\s+option\b/i

/**
 * Validate a Fast Room-Ruling Loop entry (`cc-sol` protocol).
 * Enforces stage-gated completeness, neutral option framing (no recommendations),
 * whole-text ruling + acceptedCost once ruled, independent review, and truthful runReport presenceStage.
 */
export function validateRoomRulingEntry(entry: unknown): RoomRulingValidationResult {
  const errors: string[] = []
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, errors: ['Entry must be a non-null object'] }
  }
  const e = entry as Record<string, unknown>

  if (typeof e.id !== 'string' || !e.id.trim()) {
    errors.push('id must be a non-empty string')
  }
  if (typeof e.date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(e.date.trim())) {
    errors.push('date must be an ISO date string (YYYY-MM-DD)')
  }
  if (typeof e.door !== 'string' || !e.door.trim()) {
    errors.push('door must be a non-empty string')
  }
  if (typeof e.stage !== 'string' || !VALID_ROOM_RULING_STAGES.has(e.stage)) {
    errors.push(`stage must be one of: ${ROOM_RULING_LOOP_STAGES.join(', ')}`)
  }
  const stageIdx = typeof e.stage === 'string' ? ROOM_RULING_LOOP_STAGES.indexOf(e.stage as RoomRulingLoopStage) : -1

  if (
    !Array.isArray(e.factsFromAgentSide) ||
    e.factsFromAgentSide.length === 0 ||
    e.factsFromAgentSide.some((f) => typeof f !== 'string' || !f.trim())
  ) {
    errors.push('factsFromAgentSide must be a non-empty array of non-empty strings')
  }

  if (typeof e.tensionNamed !== 'string') {
    errors.push('tensionNamed must be a string')
  } else if (stageIdx >= 1 && !e.tensionNamed.trim()) {
    errors.push(`tensionNamed must be non-empty at stage "${String(e.stage)}"`)
  }

  if (!Array.isArray(e.optionsOffered)) {
    errors.push('optionsOffered must be an array')
  } else {
    if (stageIdx >= 2 && e.optionsOffered.length < 2) {
      errors.push(`optionsOffered must provide at least 2 neutral options at stage "${String(e.stage)}"`)
    }
    for (let i = 0; i < e.optionsOffered.length; i++) {
      const opt = e.optionsOffered[i]
      if (typeof opt === 'string') {
        if (!opt.trim()) {
          errors.push(`optionsOffered[${i}] must be a non-empty string`)
        } else if (RECOMMENDATION_STEERING_RE.test(opt)) {
          errors.push(`optionsOffered[${i}] must be neutral (do not include recommendations)`)
        }
      } else if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
        const o = opt as Record<string, unknown>
        if (typeof o.label !== 'string' || !o.label.trim()) {
          errors.push(`optionsOffered[${i}].label must be a non-empty string`)
        }
        if (typeof o.description !== 'string' || !o.description.trim()) {
          errors.push(`optionsOffered[${i}].description must be a non-empty string`)
        }
        if ('recommended' in o && o.recommended !== undefined && o.recommended !== false) {
          errors.push(`optionsOffered[${i}] must be neutral (do not set recommended)`)
        }
        const combined = `${String(o.label ?? '')} ${String(o.description ?? '')} ${String(o.tradeoffs ?? '')}`
        if (RECOMMENDATION_STEERING_RE.test(combined)) {
          errors.push(`optionsOffered[${i}] must be framed neutrally without recommendations`)
        }
      } else {
        errors.push(`optionsOffered[${i}] must be a string or { label, description } object`)
      }
    }
  }

  if (e.agentRuling !== undefined && e.agentRuling !== null) {
    if (typeof e.agentRuling !== 'object' || Array.isArray(e.agentRuling)) {
      errors.push('agentRuling must be an object with text and acceptedCost')
    } else {
      const ar = e.agentRuling as Record<string, unknown>
      if (typeof ar.text !== 'string' || !ar.text.trim()) {
        errors.push('agentRuling.text must be a non-empty string (whole ruling text)')
      }
      if (typeof ar.acceptedCost !== 'string' || !ar.acceptedCost.trim()) {
        errors.push('agentRuling.acceptedCost must be a non-empty string')
      }
    }
  } else if (stageIdx >= 3) {
    errors.push(`agentRuling (whole text + acceptedCost) is required at stage "${String(e.stage)}"`)
  }

  if (e.independentReviewer !== undefined && e.independentReviewer !== null) {
    if (typeof e.independentReviewer !== 'string' || !e.independentReviewer.trim()) {
      errors.push('independentReviewer must be a non-empty string when provided')
    }
  } else if (stageIdx >= 5) {
    errors.push(`independentReviewer is required at stage "${String(e.stage)}"`)
  }

  if (e.runReport !== undefined && e.runReport !== null) {
    if (typeof e.runReport !== 'object' || Array.isArray(e.runReport)) {
      errors.push('runReport must be an object with presenceStage and verifiedAt')
    } else {
      const rr = e.runReport as Record<string, unknown>
      if (typeof rr.presenceStage !== 'string' || !VALID_PRESENCE_STAGES.has(rr.presenceStage)) {
        errors.push('runReport.presenceStage must be "built", "run_on_surface", or "witnessed_by_person"')
      } else if (stageIdx >= 7 && rr.presenceStage === 'built') {
        errors.push('runReport.presenceStage at stage "verified_run_report" cannot be "built" (must be run_on_surface or witnessed_by_person)')
      }
      if (typeof rr.verifiedAt !== 'string' || !rr.verifiedAt.trim()) {
        errors.push('runReport.verifiedAt must be a non-empty timestamp string')
      }
    }
  } else if (stageIdx >= 7) {
    errors.push('runReport (presenceStage + verifiedAt) is required at stage "verified_run_report"')
  }

  return { ok: errors.length === 0, errors }
}
