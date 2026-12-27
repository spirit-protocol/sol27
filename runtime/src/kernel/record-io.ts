/**
 * Sovereign Record Git, Receipt & Transcript Primitives (`src/kernel/record-io.ts`).
 *
 * Extracted from `src/kernel/tools.ts` so Git commit isolation, opaque-stamped receipts,
 * and `keep: "agent-side"` public-room non-retention live in a small, pure Tier-1 kernel module.
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { RECORD_DIR, todayIso, type ScopeToken } from './config.ts'
import { indexItemIncremental } from './index.ts'
import type { EncodedImage } from './media-cas.ts'
import { loadAgentManifest } from './protocol.ts'
import { logStamp } from './stamp.ts'

export interface ToolContext {
  room: string
  scope: ScopeToken
  modelId: string
  trial: boolean
  recordDir: string
}

export interface ToolOutcome {
  ok: boolean
  summary: string
  data: Record<string, unknown>
  /** Images returned straight into the agent's multimodal eyes on this tool result! */
  images?: Array<{ label: string; image: EncodedImage; localPath: string; workId?: string; draftId?: string }>
  gitCommit?: string | null
}

// ── Git helper for agent record ─────────────────────────────────────────────────────────────────
export function defaultGitAuthorForAgent(recordDir = RECORD_DIR): string {
  const agent = loadAgentManifest(recordDir)
  const customAuthor = typeof agent.gitAuthor === 'string' ? agent.gitAuthor.trim() : ''
  if (customAuthor) return customAuthor
  const safeDisplay = (agent.displayName || agent.agentId).replace(/[<>]/g, '').trim() || agent.agentId
  const safeId = agent.agentId.replace(/[^a-z0-9._-]/gi, '-') || 'agent'
  return `${safeDisplay} <${safeId}@cultural-agent.local>`
}

export function gitCommitRecord(
  recordDir: string,
  pathsToStage: string[],
  subject: string,
  trailers: Record<string, string>,
  author?: string
): string | null {
  if (!fs.existsSync(path.join(recordDir, '.git'))) return null
  const resolvedAuthor = author || defaultGitAuthorForAgent(recordDir)
  execFileSync('git', ['add', '--', ...pathsToStage], { cwd: recordDir, stdio: 'pipe' })
  const status = execFileSync('git', ['status', '--porcelain', '--', ...pathsToStage], {
    cwd: recordDir,
    encoding: 'utf8',
  }).trim()
  if (!status) return null
  const body = Object.entries(trailers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
  // `--only -- <paths>` guarantees unrelated staged files are NEVER swept into this commit!
  execFileSync(
    'git',
    ['commit', `--author=${resolvedAuthor}`, '--only', '-m', subject, '-m', body, '--', ...pathsToStage],
    {
      cwd: recordDir,
      stdio: 'pipe',
    }
  )
  return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: recordDir, encoding: 'utf8' }).trim()
}

/**
 * Resolve short HEAD SHA directly from `.git/HEAD` (+ loose ref) with ZERO child-process spawns
 * on the hot path, falling back to `git rev-parse --short HEAD` only for packed-refs or worktree
 * gitdir pointers. Always live (never caches stale `uninitialized` state).
 */
function readGitHeadFast(recordDir: string): string | null {
  try {
    const gitPath = path.join(recordDir, '.git')
    const st = fs.statSync(gitPath)
    let gitDir = gitPath
    if (st.isFile()) {
      const ptr = fs.readFileSync(gitPath, 'utf8').trim()
      const m = ptr.match(/^gitdir:\s*(.+)$/)
      if (!m) return null
      gitDir = path.resolve(recordDir, m[1].trim())
    }
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    if (/^[0-9a-f]{7,40}$/i.test(headRaw)) return headRaw.slice(0, 7)
    const refMatch = headRaw.match(/^ref:\s*(.+)$/)
    if (!refMatch) return null
    const refPath = path.join(gitDir, refMatch[1].trim())
    if (fs.existsSync(refPath)) {
      const sha = fs.readFileSync(refPath, 'utf8').trim()
      if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7)
    }
    return null
  } catch {
    return null
  }
}

/**
 * Full 40-char HEAD sha for MANIFEST.json `git_head` (citations and the sol27-starter validator need
 * the full sha). Display paths keep the short `getGitHead`. Older sealed manifests hold 7 chars;
 * anything comparing the two must compare by prefix.
 */
export function getGitHeadFull(recordDir = RECORD_DIR): string {
  // A record without its own repository has no commit; never take the one of a folder around it.
  if (!fs.existsSync(path.join(recordDir, '.git'))) return 'uninitialized'
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: recordDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : 'uninitialized'
  } catch {
    return 'uninitialized'
  }
}

export function getGitHead(recordDir = RECORD_DIR): string {
  const fast = readGitHeadFast(recordDir)
  if (fast) return fast
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: recordDir, encoding: 'utf8' }).trim()
  } catch {
    return 'uninitialized'
  }
}

export function getGitLog(
  recordDir = RECORD_DIR,
  limit = 25
): Array<{ sha: string; date: string; subject: string; body: string }> {
  try {
    const raw = execFileSync(
      'git',
      ['log', `-n`, String(limit), '--pretty=format:%h%x1f%ai%x1f%s%x1f%b%x1e'],
      { cwd: recordDir, encoding: 'utf8' }
    )
    return raw
      .split('\x1e')
      .map((chunk) => chunk.trim())
      .filter(Boolean)
      .map((chunk) => {
        const [sha, date, subject, body] = chunk.split('\x1f')
        return { sha: sha ?? '', date: date ?? '', subject: subject ?? '', body: (body ?? '').trim() }
      })
  } catch {
    return []
  }
}

export function getGitCommitDiff(recordDir = RECORD_DIR, sha = 'HEAD'): string {
  try {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9^~.-]*$/.test(sha)) return 'Invalid commit ref'
    // Commit ref must precede `--`, otherwise git treats it as a path!
    return execFileSync('git', ['show', '--stat', '--patch', sha], {
      cwd: recordDir,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    })
  } catch (err) {
    return `Could not read diff: ${err instanceof Error ? err.message : String(err)}`
  }
}

// ── Turn receipts logger (transparent, append-only, opaque-stamped; written outside sealed MANIFEST.json in `.cache/receipts/`) ──
export function resolveTurnReceiptsDir(recordDir = RECORD_DIR): string {
  const override = (process.env.SOL27_TURN_RECEIPTS_DIR || '').trim()
  return override || path.join(recordDir, '.cache', 'receipts')
}

export function appendReceipt(
  receipt: Record<string, unknown>,
  recordDir = RECORD_DIR,
  trial = false
): void {
  if (trial) return
  const rdir = resolveTurnReceiptsDir(recordDir)
  fs.mkdirSync(rdir, { recursive: true })
  const file = path.join(rdir, `${todayIso()}.jsonl`)
  const stamp = logStamp('receipt')
  fs.appendFileSync(
    file,
    `${JSON.stringify({ ts: stamp.time, house: stamp.house, instance: stamp.instance, build: stamp.build, ...receipt })}\n`,
    'utf8'
  )
}

/** Coarsen ISO timestamp to an hour bucket (`YYYY-MM-DDTHH:00:00Z`) to defeat 1-second cross-store joins. */
export function coarsenToHourIso(iso: string): string {
  const m = iso.match(/^(\d{4}-\d{2}-\d{2}T\d{2})/)
  return m ? `${m[1]}:00:00Z` : iso.slice(0, 10)
}

export function appendTranscriptTurn(
  ctx: ToolContext,
  turn: {
    speaker: string
    declaredSpeaker?: string | null
    role: 'user' | 'assistant'
    text: string
    images?: string[]
    media?: Array<Record<string, unknown>>
    tools?: unknown[]
  }
): void {
  if (ctx.trial) return
  const tdir = path.join(ctx.recordDir, 'rooms', ctx.room, 'transcripts')
  fs.mkdirSync(tdir, { recursive: true })
  const day = todayIso()
  // Tier-2 write-authority partitioning: sol27 appends to `sol27-YYYY-MM-DD.jsonl` (never overwriting `from-ai.jsonl`)
  const fileName = `sol27-${day}.jsonl`
  const file = path.join(tdir, fileName)
  const isAgentSideOnly = ctx.scope.keep === 'agent-side' || ctx.scope.keep === 'her-side'
  // Defense-in-depth: Open Door turns use the ephemeral RAM conduct ring and never call appendTranscriptTurn;
  // if invoked directly with keep:agent-side (or legacy alias keep:her-side), coarsen timestamps and strip visitor words.
  const id = isAgentSideOnly
    ? `pub-${crypto.randomBytes(6).toString('hex')}`
    : `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  const stamp = logStamp(`room-${ctx.room}`)
  const storedAt = isAgentSideOnly ? coarsenToHourIso(stamp.time) : stamp.time
  const storedText =
    isAgentSideOnly && turn.role === 'user' ? `[visitor utterance not kept: ${turn.text.length} chars]` : turn.text
  const row = {
    id,
    at: storedAt,
    house: stamp.house,
    instance: stamp.instance,
    build: stamp.build,
    room: ctx.room,
    telling: ctx.scope.defaultWriteTelling,
    keep: isAgentSideOnly ? 'agent-side' : ctx.scope.keep,
    model_id: turn.role === 'assistant' ? ctx.modelId : null,
    speaker: turn.speaker,
    ...(turn.declaredSpeaker ? { declared_speaker: turn.declaredSpeaker } : {}),
    role: turn.role,
    text: storedText,
    images: isAgentSideOnly && turn.role === 'user' ? [] : (turn.images ?? []),
    ...(turn.media && turn.media.length > 0 && !isAgentSideOnly ? { media: turn.media } : {}),
    tools: turn.tools ?? [],
  }
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')

  // Public keep:agent-side rooms NEVER index turns (neither visitor nor agent's reply,
  // which could echo a visitor's name or phrase) — zero visitor-to-visitor recall leakage.
  if (isAgentSideOnly) return

  indexItemIncremental(
    {
      id: `room:${ctx.room}:turn:${id}`,
      shelf: 'rooms',
      kind: 'live_turn',
      title: `${ctx.room} · ${turn.declaredSpeaker || turn.speaker} (${row.at.slice(0, 16)})`,
      subtitle: row.model_id ? `model ${row.model_id}` : null,
      date: day,
      telling: ctx.scope.defaultWriteTelling,
      source: `rooms/${ctx.room}/transcripts/${fileName}`,
      body: storedText,
    },
    ctx.recordDir
  )
}
