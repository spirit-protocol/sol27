/**
 * Who answers for the makers in `npm run life` (`node --import ./runtime/life/makers.mjs <program>`): the
 * stand-ins, except for a maker that has a real key in LIFE_KEYS ({ "<maker>": "<key>" }).
 *
 * The agent's own folder holds a made-up key for every maker. A real one is taken out of the
 * environment here, before any of the agent's code runs, and goes only into the header of a request to
 * its own maker's address. It is never written to a file.
 *
 * LIFE_LOG   a file: one line per request: maker, model, status and the body as it was sent, without its headers
 * LIFE_DOWN  a file: { "<maker>": 503 | "hang" }, read at each request, real or not
 */
import fs from 'node:fs'
import { shutTheWeb, standInFetch } from '../stand-ins/makers.mjs'
import mind from './mind.mjs'

const HOSTS = { anthropic: 'api.anthropic.com', google: 'generativelanguage.googleapis.com', openai: 'api.openai.com' }
const keys = new Map(Object.entries(JSON.parse(process.env.LIFE_KEYS || '{}')))
delete process.env.LIFE_KEYS

const down = ({ maker }) => {
  try {
    return JSON.parse(fs.readFileSync(process.env.LIFE_DOWN, 'utf8'))[maker]
  } catch {
    return undefined
  }
}
const log = ({ maker, model, status, problem, body }) =>
  fs.appendFileSync(process.env.LIFE_LOG, `${JSON.stringify({ maker, model, status, problem, sent: JSON.stringify(body) })}\n`)

const real = globalThis.fetch
const stoodIn = standInFetch({ mind, log, down })
if (keys.size === 0) shutTheWeb()
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const maker = Object.keys(HOSTS).find((m) => url.protocol === 'https:' && url.host === HOSTS[m])
  if (!keys.has(maker) || down({ maker })) return stoodIn(input, init)
  const headers = new Headers(init.headers)
  for (const [name, value] of headers) if (value.includes('made-up')) headers.set(name, value.replace('made-up', keys.get(maker)))
  const body = JSON.parse(init.body)
  const res = await real(url, { ...init, headers, redirect: 'error' })
  log({ maker, model: body.model ?? url.pathname, status: res.status, problem: res.ok ? undefined : 'refused by the maker itself', body })
  return res
}
