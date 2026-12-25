/**
 * Universal Privacy Fence (`runtime/src/kernel/privacy-parity.ts`).
 *
 * Scans public egress and strips private lines strictly from the active record's own
 * `privacy/markers.json` (plus generic secret-token patterns). Zero hardcoded agent literals.
 */
import { RECORD_DIR } from './config.ts'
import { matchRecordPrivacyMarkers } from './protocol.ts'

export type OriginAccess = string

const SECRET_TOKEN_RE = /\b(?:sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{12,}|sk_live_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g

export function privateMarkersIn(text: string, recordDir = RECORD_DIR): string[] {
  const hits = new Set<string>(matchRecordPrivacyMarkers(text, recordDir))
  const secretMatches = text.match(SECRET_TOKEN_RE) ?? []
  for (const m of secretMatches) hits.add(`secret:${m.slice(0, 8)}...`)
  return [...hits]
}

export function dropPrivateLinesForPublic(text: string, recordDir = RECORD_DIR): string {
  if (!text) return ''
  return text
    .split(/\r?\n/)
    .filter((line) => privateMarkersIn(line, recordDir).length === 0)
    .join('\n')
}
