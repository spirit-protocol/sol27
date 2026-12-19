/**
 * The one network door of the house tools (`runtime/src/kernel/house-loopback.ts`).
 *
 * An install, a rollback and a check ask the house's own brain whether it came up. That is the only
 * network call the house tools make, and it goes to `127.0.0.1` and nowhere else: this module
 * refuses any URL whose host is not `127.0.0.1`, whose scheme is not plain `http`, or that carries
 * a user, password, query string or fragment. It never follows a redirect.
 *
 * A bearer token, when given, is sent as a header only. It is never put in the URL, never returned
 * and never put in an error.
 */
import http from 'node:http'

/** The only host the house tools ever connect to. */
export const LOOPBACK_HOST = '127.0.0.1'

export interface LoopbackAnswer {
  status: number
  /** The answer parsed as JSON, or null when it was not JSON. */
  body: unknown
}

export interface LoopbackGetOptions {
  /** Sent as `Authorization: Bearer <token>`; never logged or returned. */
  bearer?: string
  timeoutMs: number
}

/** A GET to the house's own brain. Resolves null when nothing answered in time. */
export type LoopbackGet = (url: string, opts: LoopbackGetOptions) => Promise<LoopbackAnswer | null>

/** Largest answer read (a health answer is a few hundred bytes). */
const MAX_BODY_BYTES = 256 * 1024

/** Why `url` may not be fetched by the house tools, or null when it may. */
export function loopbackUrlProblem(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'not a URL'
  }
  if (u.protocol !== 'http:') return 'only plain http to the house brain is allowed'
  if (u.hostname !== LOOPBACK_HOST) return `only ${LOOPBACK_HOST} is allowed`
  if (u.username || u.password || u.search || u.hash || url.includes('@')) return 'no user, password, query string or fragment'
  return null
}

/** The real loopback client: `node:http` to `127.0.0.1` only. */
export const loopbackGet: LoopbackGet = (url, opts) => {
  const problem = loopbackUrlProblem(url)
  if (problem) return Promise.reject(new Error(`house loopback refused a URL: ${problem}`))
  const u = new URL(url)
  return new Promise((resolve) => {
    let settled = false
    const done = (v: LoopbackAnswer | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    const headers: Record<string, string> = { accept: 'application/json', connection: 'close' }
    if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`
    const req = http.request(
      { host: LOOPBACK_HOST, port: Number(u.port) || 80, path: u.pathname, method: 'GET', headers, agent: false },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size > MAX_BODY_BYTES) {
            req.destroy()
            done(null)
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          let body: unknown = null
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            body = null
          }
          done({ status: res.statusCode ?? 0, body })
        })
        res.on('error', () => done(null))
      }
    )
    const timer = setTimeout(() => {
      req.destroy()
      done(null)
    }, Math.max(1, opts.timeoutMs))
    req.on('error', () => done(null))
    req.end()
  })
}
