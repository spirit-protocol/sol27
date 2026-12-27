/**
 * Git primitives of a record (`runtime/src/kernel/record-io.ts`): its author, its head, a commit, a diff.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { RECORD_DIR } from './config.ts'
import { loadAgentManifest } from './protocol.ts'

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
