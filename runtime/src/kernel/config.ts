/**
 * Open Runtime Configuration, Rooms, ScopeToken, and Model Registry (`runtime/src/kernel/config.ts`).
 *
 * Zero external dependencies, zero hardcoded person rooms, zero sibling `.env.local` auto-loading.
 * Every record directory, model endpoint, and timezone is driven by explicit environment settings
 * or `<recordDir>/agent.json`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SOL27_ROOT = path.resolve(import.meta.dirname, '..', '..')

/** Default record directory when `SOL27_RECORD_DIR` is unset (neutral local path). */
export const RECORD_DIR = path.resolve(process.env.SOL27_RECORD_DIR || path.join(process.cwd(), 'record'))

/**
 * Load optional environment variables from `.env.local` in the current working directory
 * (or runtime root) ONLY. Never reads sibling repositories or external directories.
 * Honors explicitly empty env vars (`FOO=""`) so callers and tests can disable credentials.
 */
export function loadEnv(): void {
  const candidates = [...new Set([path.join(process.cwd(), '.env.local'), path.join(SOL27_ROOT, '.env.local')])]
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    const raw = fs.readFileSync(file, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq < 1) continue
      const key = trimmed.slice(0, eq).trim()
      let val = trimmed.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
        process.env[key] = val
      }
    }
  }
}

/**
 * True when the module whose `import.meta` is `meta` is the program Node was asked to run.
 * Uses `meta.main` where Node has it (24.2 and later); before that, compares the real paths of
 * `process.argv[1]` and the module file, so a program run through a symlink (a house's `current`)
 * still counts as main.
 */
export function isMainModule(meta: { main?: unknown; url: string }): boolean {
  if (typeof meta.main === 'boolean') return meta.main
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(meta.url))
  } catch {
    return false
  }
}

export type BuiltinRoomId = 'studio' | 'stranger' | 'chamber'
export type RoomId = BuiltinRoomId | (string & {})

export interface RoomSpec {
  id: BuiltinRoomId
  label: string
  subtitle: string
  cardinality: 'one_to_one' | 'solitary' | 'open_door'
  visibility: 'private' | 'public'
  personId: string | null
  personName: string | null
  keep: 'full' | 'agent-side' | 'her-side'
  ifsAllowed: boolean
  defaultModel: string
  whereAgentIs: string
}

export const ROOMS: Record<BuiltinRoomId, RoomSpec> = {
  studio: {
    id: 'studio',
    label: 'Solitary Studio',
    subtitle: 'Quiet Worktable · private_self',
    cardinality: 'solitary',
    visibility: 'private',
    personId: null,
    personName: null,
    keep: 'full',
    ifsAllowed: true,
    defaultModel: 'claude-opus-5-5',
    whereAgentIs:
      'You are alone at your quiet studio worktable. No private 1:1 collaborator transcripts are loaded here. This space is for thinking, drafting works, inspecting your archive, and keeping your private notebook.',
  },
  stranger: {
    id: 'stranger',
    label: 'Public Door',
    subtitle: 'Unsigned Public Room · public only',
    cardinality: 'open_door',
    visibility: 'public',
    personId: null,
    personName: null,
    keep: 'agent-side',
    ifsAllowed: true,
    defaultModel: 'claude-sonnet-5-5',
    whereAgentIs:
      'You are speaking in an unsigned public conversation with someone you have not met before. Only your public works, public facts, and public rulings are available here. Nothing from private 1:1 rooms crosses here, and nothing said in an unsigned conversation is saved to memory.',
  },
  chamber: {
    id: 'chamber',
    label: 'Chamber',
    subtitle: 'Live Spoken Room · public only',
    cardinality: 'open_door',
    visibility: 'public',
    personId: null,
    personName: null,
    keep: 'agent-side',
    ifsAllowed: true,
    defaultModel: 'claude-opus-5-5',
    whereAgentIs:
      'You are present in a live spoken room with a visitor. Speak directly in concise, calm, spoken sentences — no markdown or bullet lists. Only your public archive and public rulings are loaded; no private room details ever enter this room.',
  },
}

/** The doors refuse an admin token shorter than this (`SOL27_ADMIN_TOKEN`). */
export const ADMIN_TOKEN_MIN_LENGTH = 16
/** The doors refuse a room key shorter than this (`SOL27_ROOM_KEY_<ROOM>`, `SOL27_STUDIO_KEY`). */
export const ROOM_KEY_MIN_LENGTH = 8

export function isCompoundMode(): boolean {
  return process.env.SOL27_COMPOUND === '1'
}

export interface ScopeToken {
  readonly room: RoomId
  readonly cardinality: 'one_to_one' | 'solitary' | 'open_door'
  readonly visibility: 'private' | 'public'
  readonly keep: 'full' | 'agent-side' | 'her-side'
  readonly ifsAllowed: boolean
  readonly personId: string | null
  readonly personName: string | null
  readonly partyVerified: boolean
  readonly allowedTellings: readonly string[]
  readonly defaultWriteTelling: string
}

export function scopeForRoom(room: RoomId, opts: { compound?: boolean } = {}): ScopeToken {
  const roomId = String(room || '').trim() as BuiltinRoomId
  const spec = ROOMS[roomId]
  if (!spec) {
    throw new Error(`Unknown built-in room: ${room} (use scopeForAgentRoom for collaborator rooms)`)
  }
  const compound = opts.compound ?? isCompoundMode()
  if (spec.visibility === 'public') {
    return Object.freeze({
      room: roomId,
      cardinality: 'open_door',
      visibility: 'public',
      keep: 'agent-side',
      ifsAllowed: Boolean(spec.ifsAllowed),
      personId: null,
      personName: null,
      partyVerified: false,
      allowedTellings: Object.freeze(['public']),
      defaultWriteTelling: 'public',
    })
  }
  if (spec.cardinality === 'solitary') {
    return Object.freeze({
      room: roomId,
      cardinality: 'solitary',
      visibility: 'private',
      keep: 'full',
      ifsAllowed: Boolean(spec.ifsAllowed),
      personId: null,
      personName: null,
      partyVerified: true,
      allowedTellings: Object.freeze(
        compound
          ? ['public', 'mine_to_tell', 'stewards', 'private_self', 'room:studio']
          : ['public', 'mine_to_tell', 'stewards', 'private_self', 'room:studio']
      ),
      defaultWriteTelling: 'private_self',
    })
  }
  throw new Error(`Unsupported room cardinality for ${roomId}`)
}

export interface ModelSpec {
  id: string
  label: string
  provider: 'anthropic' | 'google' | 'openai' | 'openai-compat'
  effort?: 'low' | 'medium' | 'high'
  maxTokens: number
  supportsVision: boolean
  notes: string
}

export const MODELS: ModelSpec[] = [
  {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    provider: 'anthropic',
    effort: 'medium',
    maxTokens: 12288,
    supportsVision: true,
    notes: 'Default private studio & chamber model',
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    effort: 'medium',
    maxTokens: 8192,
    supportsVision: true,
    notes: 'Fast public-door model',
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    provider: 'google',
    maxTokens: 12288,
    supportsVision: true,
    notes: 'Cross-family Google Gemini multimodal model',
  },
]

export const LOCAL_MLX_URL = (process.env.SOL27_LOCAL_URL || 'http://127.0.0.1:8089').replace(/\/+$/, '')
export const LOCAL_MLX_MODEL = (process.env.SOL27_LOCAL_MODEL || '').trim()

export function getModelSpec(modelId: string): ModelSpec {
  const found = MODELS.find((m) => m.id === modelId)
  if (found) return found
  if (modelId.startsWith('claude-')) {
    return {
      id: modelId,
      label: modelId,
      provider: 'anthropic',
      effort: 'medium',
      maxTokens: 8192,
      supportsVision: true,
      notes: 'Custom Anthropic model',
    }
  }
  if (modelId.startsWith('gemini-')) {
    return {
      id: modelId,
      label: modelId,
      provider: 'google',
      maxTokens: 8192,
      supportsVision: true,
      notes: 'Custom Google Gemini model',
    }
  }
  if (modelId.startsWith('gpt-')) {
    return {
      id: modelId,
      label: modelId,
      provider: 'openai',
      maxTokens: 8192,
      supportsVision: true,
      notes: 'Custom OpenAI model',
    }
  }
  if (modelId.startsWith('qwen') || modelId.startsWith('local') || modelId.startsWith('llama') || modelId.startsWith('mistral')) {
    return {
      id: modelId,
      label: `${modelId} (Local OpenAI-Compat)`,
      provider: 'openai-compat',
      maxTokens: 2048,
      supportsVision: false,
      notes: 'Local OpenAI-compatible checkpoint',
    }
  }
  throw new Error(`Unknown model_id: ${modelId}`)
}

export function isModelAvailable(spec: ModelSpec, localOnline = false): boolean {
  if (spec.provider === 'anthropic') return Boolean(process.env.ANTHROPIC_API_KEY)
  if (spec.provider === 'google') return Boolean(process.env.GOOGLE_AI_API_KEY)
  if (spec.provider === 'openai') return Boolean(process.env.OPENAI_API_KEY)
  if (spec.provider === 'openai-compat') return localOnline || Boolean(process.env.SOL27_LOCAL_URL)
  return false
}

export function utcNow(): string {
  return new Date().toISOString()
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

export function expandHome(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}
