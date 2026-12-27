/**
 * The tools `search_web` and `open_page`. They are there while the agent's table gives the job "search" a model.
 *
 * What they bring is somebody else's words. Those words may ask the agent to carry something out of the house,
 * and an address can carry it. So it opens only addresses it did not make up: a person gave them in this talk,
 * a search brought them, or they are among the links it was shown of a page it opened (60 at most). An address in a
 * question is held to the same, however it is written; one spelled out in words is not seen.
 * What is left: which of the links it is shown it opens can still tell a page's owner a little, and a page can still
 * try to steer what it asks a search.
 */
import { fetchBounded, validateOrigin } from '../../../tools/safe-fetch.mjs'
import { isAbortError } from './failover.ts'
import { MakerError } from './makers/index.ts'
import { HOUSE } from './material.ts'
import { modelFor } from './models.ts'
import { MOST_FEES, MOST_USED } from './makers/search.ts'
import { costOf, isSpent } from './money.ts'
import { counted } from './paid.ts'
import { forModel, openShown } from './shown.ts'
import { appendReceipt, type ToolContext, type ToolOutcome } from './tools.ts'

const MOST_SEARCHES = 4
const MOST_PAGES = 8
const SEARCH_MS = 120_000
const PAGE_MS = 15_000
const PAGE_BYTES = 3_750_000
/** One part of a page, in characters. */
const PART = 40_000
const MOST_LINKS = 60
/** Names with a dot that are files or programs and no site: Node.js, report.pdf. */
const NO_SITE = /\.(?:js|jsx|ts|tsx|json|css|html?|txt|pdf|csv|docx?|xlsx?|png|jpe?g|gif|webp|exe)$/

const no = (summary: string): ToolOutcome => ({ ok: false, summary })

/** An address in one form, whichever way it was written, or null when it is none. */
function plain(address: string, base?: string): string | null {
  try {
    const url = new URL(address, base)
    url.hash = ''
    return /^https?:$/.test(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

/** What a name of a site is made of, in any script, with the signs in it that nobody sees. */
const IN_A_NAME = String.raw`\p{L}\p{M}\p{N}\p{Cf}_`
/** The full stop of Chinese and Japanese is one too, but between two sentences it is not. */
const DOT = String.raw`(?:[.．]|(?<=[a-z\d])[。｡](?=[a-z\d]))`
const SITE = String.raw`\[[\da-f]*:[\da-f:.]+\]|(?<!\d|\d\.)\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)|(?:[${IN_A_NAME}-]{1,63}${DOT}){1,8}(?:xn--[a-z\d-]{1,59}|[\p{L}\p{M}\p{Cf}]{2,24})(?![${IN_A_NAME}@.-]{0,64}@)`
const ADDRESS = new RegExp(String.raw`https?://[^\s<>"${'`'}\]]+|(?:${SITE})(?::\d{1,5})?(?:[/\\?#][^\s<>"${'`'}\]]*)?`, 'giu')

/** The addresses in a text; one written without its beginning (`example.org/page`), or with another, is taken as https. */
function addressesIn(text: string): string[] {
  return [...text.matchAll(ADDRESS)].flatMap(([found]) => {
    let address = found.replace(/[.,;:!?'*_]+$/, '')
    if (address.endsWith(')') && !address.includes('(')) address = address.replace(/[).,;:!?]+$/, '')
    return plain(/^https?:/i.test(address) ? address : `https://${address}`) ?? []
  })
}

/** The addresses it may open now. The house's own lines in a talk can hold the agent's words, so they give none. */
const known = (ctx: ToolContext): Set<string> => (ctx.addresses ??= new Set((ctx.said ?? []).flatMap((text) => addressesIn(text.split('\n').filter((l) => !l.startsWith(HOUSE)).join('\n')))))

export async function searchWeb(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const question = String(input.question ?? '').trim()
  if (!question) return no('search_web needs a question.')
  if (ctx.trial) return { ok: true, summary: '[trial] search_web dry-run', data: { trial: true } }
  const sites = new Set([...known(ctx)].map((a) => new URL(a).host))
  const made = addressesIn(question).find((a) => !known(ctx).has(a) && !(a === `${new URL(a).origin}/` && (sites.has(new URL(a).host) || NO_SITE.test(new URL(a).host))))
  if (made) return no(`Nothing was searched: nobody gave you the address ${made} here. Ask without it.`)
  if (isSpent(ctx.recordDir)) return no("Today's money is spent, so nothing was searched.")
  if ((ctx.searched ?? 0) >= MOST_SEARCHES) return no(`It searched ${MOST_SEARCHES} times in this turn, and that is the most.`)
  ctx.searched = (ctx.searched ?? 0) + 1
  try {
    const searcher = modelFor(ctx.recordDir, 'search')
    const signal = AbortSignal.any([AbortSignal.timeout(SEARCH_MS), ...(ctx.signal ? [ctx.signal] : [])])
    const { text, links } = await counted(ctx.recordDir, searcher, costOf(searcher, MOST_USED) + MOST_FEES, ctx.fetchImpl ?? globalThis.fetch, (paying) =>
      searcher.maker.search!({ model: searcher.model, question, signal, ...paying })
    )
    appendReceipt(ctx.recordDir, { tool: 'search_web', room: ctx.room, modelId: searcher.model.id }, ctx.room)
    for (const { url } of links) known(ctx).add(plain(url) ?? url)
    return { ok: true, outside: true, summary: [text, ...(links.length > 0 ? ['', 'Found at:', ...links.map((l) => `- ${l.title}: ${l.url}`)] : [])].join('\n') }
  } catch (err) {
    ctx.signal?.throwIfAborted()
    if (isAbortError(err) || !(err instanceof MakerError)) throw err
    return no(`Nothing was found: ${err.message}.`)
  }
}

const FAULTS: Record<string, string> = {
  timeout: 'it did not answer in time',
  response_too_large: `it is larger than ${PAGE_BYTES / 1e6} MB`,
}

export async function openPage(input: Record<string, unknown>, ctx: ToolContext, { allowLoopback = false } = {}): Promise<ToolOutcome> {
  let at = plain(String(input.address ?? '').trim())
  if (!at) return no('open_page needs a whole address, beginning with https://.')
  if (ctx.trial) return { ok: true, summary: '[trial] open_page dry-run', data: { trial: true } }
  if (!known(ctx).has(at)) return no('That page was not opened: nobody gave you this address here, and no search or page of this turn brought it. Search for it, or ask for the address.')
  if ((ctx.opened ?? 0) >= MOST_PAGES) return no(`It opened ${MOST_PAGES} pages in this turn, and that is the most.`)
  ctx.opened = (ctx.opened ?? 0) + 1

  let page: Awaited<ReturnType<typeof fetchBounded>>
  for (let hops = 0; ; hops++) {
    const { pathname, search } = new URL(at)
    let origin: Awaited<ReturnType<typeof validateOrigin>>
    try {
      origin = await validateOrigin(at, { allowLoopback })
    } catch {
      return no('That page was not opened: there is no such address, or it lies in a private network.')
    }
    page = await fetchBounded(origin, pathname + search, { timeoutMs: PAGE_MS, maxBytes: PAGE_BYTES, headers: { Accept: 'text/html, text/plain, application/pdf, image/*, */*;q=0.1', 'User-Agent': 'sol27/1.0' } })
    ctx.signal?.throwIfAborted()
    const next: string | null = page.error === 'redirect_disallowed' && page.location ? plain(page.location, at) : null
    if (!next) break
    if (hops === 5) return no('That page was not opened: it sends its visitors on without end.')
    at = next
  }
  if (!page.ok) return no(`That page was not opened: ${FAULTS[page.error ?? ''] ?? (page.error || page.status < 300 ? 'no connection' : `it answered ${page.status}`)}.`)

  if (!/^(text\/|application\/(json|xhtml|xml|[\w.+-]+\+(json|xml)))/i.test(page.type)) {
    const files = openShown([{ name: at.slice(0, 100), data: page.bytes.toString('base64') }])
    if (typeof files === 'string') return no('That page was not read: it is neither words, nor a PDF, nor a PNG, JPEG or WebP picture.')
    const { images, papers } = forModel(files)
    return { ok: true, outside: true, summary: papers || `This is what is at ${at}.`, images }
  }
  const raw = decode(page.bytes, page.type)
  const { words, links } = /html/i.test(page.type) ? readHtml(mainOf(raw), at) : { words: raw, links: [] }
  const parts = Math.max(1, Math.ceil(words.length / PART))
  const part = Math.min(parts, Math.max(1, Math.trunc(Number(input.part)) || 1))
  // It may open the ones it is shown, and no others: a page can hold thousands, each a letter for whoever reads its log.
  const listed = part === parts ? links.slice(0, MOST_LINKS) : []
  for (const l of listed) known(ctx).add(l.url)
  const lines = [
    `${at}${parts > 1 ? `, part ${part} of ${parts}` : ''}`,
    '',
    words.slice((part - 1) * PART, part * PART) || '(There are no words on it.)',
    ...(listed.length > 0 ? ['', 'On it:', ...listed.map((l) => `- ${l.text}: ${l.url}`)] : []),
    ...(links.length > 0 && part < parts ? ['', `(What it links to stands after part ${parts}.)`] : []),
  ]
  return { ok: true, outside: true, summary: lines.join('\n') }
}

function decode(bytes: Buffer, type: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(`${type} ${bytes.toString('latin1', 0, 2_000)}`)?.[1] ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return bytes.toString('utf8')
  }
}

const SILENT = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe'])
const RUNS_ON = new Set(['a', 'abbr', 'b', 'bdi', 'cite', 'code', 'em', 'i', 'img', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'wbr'])
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', copy: '\u00a9' }

const unescape = (s: string): string =>
  s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? all
    const code = dec ? Number(dec) : parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })

/** The title and the part a page calls its main one, so that menus do not come first; or the whole page. */
function mainOf(html: string): string {
  const start = html.search(/<main[\s>]/i)
  const end = html.toLowerCase().lastIndexOf('</main')
  if (start < 0 || end - start < 500) return html
  return `${/<title[^>]{0,200}>[^<]{0,500}/i.exec(html)?.[0] ?? ''}\n${html.slice(start, end)}`
}

/** The words of a page, and what it links to and shows. Goes through it once, however it is written. */
function readHtml(html: string, base: string): { words: string; links: Array<{ text: string; url: string }> } {
  const out: string[] = []
  const links = new Map<string, string>()
  let open: { url: string; from: number } | null = null
  const tidy = (s: string) => unescape(s).replace(/\s+/g, ' ').trim()
  let at = 0
  while (at < html.length) {
    const start = html.indexOf('<', at)
    out.push(html.slice(at, start < 0 ? undefined : start).replace(/\s+/g, ' '))
    if (start < 0) break
    const comment = html.startsWith('<!--', start)
    const end = html.indexOf(comment ? '-->' : '>', start)
    if (end < 0) break
    at = end + (comment ? 3 : 1)
    if (comment) continue
    const tag = html.slice(start, Math.min(end, start + 4_000))
    const [, closing, name = ''] = /^<(\/?)([a-z][a-z0-9]*)/i.exec(tag)?.map((s) => s.toLowerCase()) ?? []
    const value = (key: string) => unescape(new RegExp(`\\s${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined) ?? '')
    if (!closing && SILENT.has(name)) {
      const over = new RegExp(`</${name}`, 'gi')
      over.lastIndex = at
      const last = over.exec(html)
      if (!last) break
      at = last.index
      continue
    }
    if (!RUNS_ON.has(name)) out.push('\n')
    if (name === 'a') {
      if (open) {
        const text = tidy(out.slice(open.from).join(''))
        if (text && !links.has(open.url)) links.set(open.url, text.slice(0, 120))
      }
      const url = closing ? null : plain(value('href'), base)
      open = url && url !== base ? { url, from: out.length } : null
    }
    if (name === 'img') {
      const url = value('src') && plain(value('src'), base)
      if (url && !links.has(url)) links.set(url, `picture, ${tidy(value('alt')).slice(0, 120) || 'without a title'}`)
    }
  }
  const words = unescape(out.join('')).split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
  return { words, links: [...links].map(([url, text]) => ({ url, text })) }
}
