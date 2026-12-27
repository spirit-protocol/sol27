#!/usr/bin/env node
// Static Nursery Exporter for sol27 — a multi-being world built from several plain-Git record folders.
//
// Produces:
//   - index.html                      (Nursery index: all beings + state + offer + checkout slot + Scoreboard)
//   - rooms/<agentId>/index.html      (One room per being: identity, self/page.md, all offers, checkout slots, counts)
//   - api/nursery.json                (Machine-readable index of beings, states, and declared offers)
//   - api/scoreboard.json             (Counts-only aggregate from the episode log; zero conversation text or buyer PII)
//   - robots.txt, _headers, GESTATION-PREVIEW.json (when any being is in sheltered gestation under --allow-gestation-preview)
//
// Security invariant:
//   - Uses the exact shared sheltered-gestation predicate (`tools/record/gestation.mjs`).
//   - If ANY input record is in sheltered gestation and `--allow-gestation-preview` / `SOL27_ALLOW_GESTATION_PREVIEW=1`
//     is not set, export refuses BEFORE writing any files.
//
// Usage:
//   node tools/export-nursery.mjs --records-dir ./nursery-records --out ./dist/nursery [--episodes ./episodes.jsonl] [--checkout-base https://...] [--allow-gestation-preview]
//   node tools/export-nursery.mjs --records ./a-record,./b-record --out ./dist/nursery [--allow-gestation-preview]
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  envAllowsGestationPreview,
  GESTATION_PREVIEW_FLAG,
  GESTATION_PREVIEW_ROBOTS,
  gestationRefusalMessage,
  isShelteredGestation,
  readShelteredGestation,
} from './record/gestation.mjs'
import { keptFor } from '../record/telling.mjs'
import { validateAgainstSchema } from '../record/validate.mjs'

const AGENT_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_AGENT_ID_LEN = 64
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const OFFERS_SCHEMA = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../schemas/commerce-offers.schema.json'), 'utf8'),
)
const OFFER_ITEM_SCHEMA = OFFERS_SCHEMA.properties.offers.items

const ZERO_COUNTS = () => ({
  visits: 0,
  offerViewed: 0,
  checkoutStarted: 0,
  orderSettled: 0,
  strangerOrderSettled: 0,
  affiliatedOrderSettled: 0,
  refunds: 0,
  complaints: 0,
})

function esc(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Strictly reads a file confined inside `recordDir`. Refuses any symlink at any path
 * component (folder or file) and verifies the resolved realpath stays inside `recordDir`.
 * Returns `null` if the file (or an intermediate directory) does not exist.
 */
function readRecordFileStrict(recordDir, relSegments) {
  const recordReal = realpathSync(recordDir)
  let cur = recordReal
  for (const seg of relSegments) {
    cur = join(cur, seg)
    if (!existsSync(cur)) {
      // Check for dangling symlink before treating as absent
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw new Error(`Refusing symlinked path inside record: ${cur}`)
        }
      } catch (err) {
        if (err?.message?.startsWith('Refusing symlinked')) throw err
      }
      return null
    }
    if (lstatSync(cur).isSymbolicLink()) {
      throw new Error(`Refusing symlinked path inside record: ${cur}`)
    }
  }
  const targetReal = realpathSync(cur)
  if (!targetReal.startsWith(recordReal + sep)) {
    throw new Error(`Refusing file outside record boundary: ${targetReal}`)
  }
  return readFileSync(targetReal, 'utf8')
}

function readRecordJsonStrict(recordDir, relSegments, fallback = null) {
  const text = readRecordFileStrict(recordDir, relSegments)
  if (text === null) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export function parseSafeHttpBaseUrl(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return trimmed.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export function deriveBeingState(agent) {
  if (!agent || typeof agent !== 'object') return 'conceived'
  const op = String(agent.operatingState ?? '').trim().toLowerCase()
  const stage = String(agent.lifecycle?.stage ?? '').trim().toLowerCase()
  if (op === 'retired' || op === 'archived' || stage === 'retired' || stage === 'archived') return 'retired'
  if (isShelteredGestation(agent)) return 'conceived'
  return 'born'
}

export function formatOfferPrice(priceCents, currency = 'usd') {
  const cents = Number.isFinite(Number(priceCents)) ? Number(priceCents) : 0
  const cur = String(currency || 'usd').trim().toUpperCase()
  const amount = (cents / 100).toFixed(2)
  if (cur === 'USD') return `$${amount} USD`
  if (cur === 'EUR') return `€${amount} EUR`
  if (cur === 'GBP') return `£${amount} GBP`
  return `${amount} ${cur}`
}

/**
 * Parse an episode log (JSONL string, JSON array string, or array of event objects) into
 * counts-only metrics per agentId. Never retains conversation text or buyer identifiers.
 */
export function aggregateEpisodeLog(rawInput, knownAgentIds = []) {
  const hasKnownFilter = Array.isArray(knownAgentIds) && knownAgentIds.length > 0
  const knownSet = new Set(hasKnownFilter ? knownAgentIds.filter((id) => id && !UNSAFE_KEYS.has(id)) : [])
  const byAgent = Object.create(null)
  for (const id of knownSet) {
    byAgent[id] = ZERO_COUNTS()
  }

  let rows = []
  if (Array.isArray(rawInput)) {
    rows = rawInput
  } else if (typeof rawInput === 'string' && rawInput.trim()) {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) rows = parsed
      } catch {
        rows = []
      }
    } else {
      for (const line of trimmed.split(/\r?\n/)) {
        const l = line.trim()
        if (!l) continue
        try {
          const parsed = JSON.parse(l)
          if (parsed && typeof parsed === 'object') rows.push(parsed)
        } catch {
          // Skip malformed lines cleanly
        }
      }
    }
  }

  const totals = ZERO_COUNTS()
  for (const ev of rows) {
    if (!ev || typeof ev !== 'object') continue
    const agentId = String(ev.agentId ?? ev.agent_id ?? ev.agent ?? '').trim()
    if (!agentId || UNSAFE_KEYS.has(agentId)) continue
    if (hasKnownFilter && !knownSet.has(agentId)) continue
    if (!Object.prototype.hasOwnProperty.call(byAgent, agentId)) byAgent[agentId] = ZERO_COUNTS()

    const kind = String(ev.event ?? ev.type ?? ev.kind ?? '').trim().toLowerCase()
    const isStranger =
      ev.stranger === true ||
      ev.isStranger === true ||
      ev.is_stranger === true ||
      (ev.affiliated === false && Boolean(ev.buyerHash || ev.visitorHash)) ||
      String(ev.buyerKind ?? ev.buyer_kind ?? '').trim().toLowerCase() === 'stranger'

    const bump = (field) => {
      byAgent[agentId][field] += 1
      totals[field] += 1
    }

    if (kind === 'visit' || kind === 'room_visit' || kind === 'page_visit') {
      bump('visits')
    } else if (kind === 'offer_viewed' || kind === 'offer_view') {
      bump('offerViewed')
    } else if (kind === 'checkout_started' || kind === 'checkout_start') {
      bump('checkoutStarted')
    } else if (kind === 'order_settled' || kind === 'order_paid' || kind === 'settled') {
      bump('orderSettled')
      if (isStranger) bump('strangerOrderSettled')
      else bump('affiliatedOrderSettled')
    } else if (kind === 'refund' || kind === 'order_refunded') {
      bump('refunds')
    } else if (kind === 'complaint') {
      bump('complaints')
    }
  }

  return {
    schema: 'sol27.scoreboard/1',
    schemaVersion: 'sol27.nursery-scoreboard/v1',
    countsOnly: true,
    totals,
    byAgent,
  }
}

function readSelfStatement(recordDir) {
  const text = readRecordFileStrict(recordDir, ['self', 'page.md'])
  return text ? text.trim() : ''
}

function countPublicWorks(recordDir) {
  const text = readRecordFileStrict(recordDir, ['works', 'works.jsonl'])
  if (!text) return 0
  let count = 0
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const row = keptFor(JSON.parse(t))
      if (row?.telling === 'public') count += 1
    } catch { /* ignore */ }
  }
  return count
}

function resolveCheckoutHref(beingId, offer, globalCheckoutBase, offersDocCheckoutBase) {
  const base = parseSafeHttpBaseUrl(globalCheckoutBase) ?? parseSafeHttpBaseUrl(offersDocCheckoutBase)
  if (!base) return null
  const rawPath = offer.checkoutPath === undefined ? '/api/commerce/checkout' : String(offer.checkoutPath)
  if (!/^\/(?!\/)/.test(rawPath)) return null
  const sep = base.endsWith(rawPath) ? '' : rawPath
  const qs = `agentId=${encodeURIComponent(beingId)}&offerId=${encodeURIComponent(offer.offerId)}`
  return `${base}${sep}?${qs}`
}

function discoverRecordDirs({ recordDirs = [], recordsDir = '' } = {}) {
  const out = []
  const seen = new Set()
  const addIfRecord = (d, explicit = false) => {
    const abs = resolve(d)
    if (seen.has(abs)) return
    let st
    try {
      st = lstatSync(abs)
    } catch {
      return
    }
    if (st.isSymbolicLink()) {
      if (explicit) throw new Error(`Refusing symlinked record directory: ${abs}`)
      return
    }
    if (!st.isDirectory()) return
    const agentFile = join(abs, 'agent.json')
    if (!existsSync(agentFile)) return
    try {
      if (lstatSync(agentFile).isSymbolicLink()) {
        if (explicit) throw new Error(`Refusing symlinked agent.json: ${agentFile}`)
        return
      }
    } catch {
      return
    }
    seen.add(abs)
    out.push(abs)
  }
  for (const d of recordDirs) addIfRecord(d, true)
  if (recordsDir && existsSync(recordsDir)) {
    const parent = resolve(recordsDir)
    if (lstatSync(parent).isSymbolicLink()) {
      throw new Error(`Refusing symlinked records directory: ${parent}`)
    }
    for (const name of readdirSync(parent).sort()) {
      const child = join(parent, name)
      addIfRecord(child, false)
    }
  }
  return out
}

const SHARED_CSS = `
:root {
  --bg: #0c0d10;
  --surface: #14161c;
  --surface-2: #1b1e26;
  --ink: #eef0f4;
  --muted: #98a1b0;
  --border: rgba(255, 255, 255, 0.11);
  --border-strong: rgba(255, 255, 255, 0.22);
  --conceived: #fbbf24;
  --born: #4ade80;
  --retired: #94a3b8;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: var(--sans); line-height: 1.5; }
a { color: inherit; text-decoration: none; }
.wrap { max-width: 1180px; margin: 0 auto; padding: 28px 22px 64px; }
.banner { background: rgba(251, 191, 36, 0.1); border: 1px solid rgba(251, 191, 36, 0.35); color: #fde68a; padding: 10px 14px; border-radius: 9px; font-family: var(--mono); font-size: 12px; margin-bottom: 20px; }
.head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 18px; margin-bottom: 24px; }
.eyebrow { font-family: var(--mono); font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
h1 { margin: 4px 0 6px; font-size: 28px; letter-spacing: -0.02em; }
.sub { margin: 0; color: var(--muted); max-width: 660px; font-size: 14px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
.card-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
.card h2 { margin: 0 0 2px; font-size: 18px; }
.badge { font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--border); }
.badge.st-conceived { color: var(--conceived); border-color: rgba(251, 191, 36, 0.4); }
.badge.st-born { color: var(--born); border-color: rgba(74, 222, 128, 0.4); }
.badge.st-retired { color: var(--retired); border-color: rgba(148, 163, 184, 0.35); }
.offer-box { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 12px; display: flex; flex-direction: column; gap: 6px; }
.offer-head { display: flex; justify-content: space-between; gap: 8px; font-weight: 600; font-size: 14px; }
.price { font-family: var(--mono); font-size: 13px; color: var(--ink); white-space: nowrap; }
.promise { margin: 0; font-size: 13.5px; color: #d5dbe6; }
.meta { font-size: 12px; color: var(--muted); font-family: var(--mono); }
.actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: auto; padding-top: 4px; }
.btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 500; border: 1px solid var(--border); background: var(--surface-2); color: var(--ink); }
.btn:hover { border-color: var(--border-strong); }
.btn.primary { background: var(--ink); color: var(--bg); border-color: var(--ink); font-weight: 600; }
.btn.disabled { opacity: 0.55; cursor: not-allowed; }
.section { margin-top: 34px; }
.section h2 { margin: 0 0 10px; font-size: 17px; }
table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; font-size: 13px; }
th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--border); }
th { font-family: var(--mono); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); background: var(--surface-2); }
td.num, th.num { text-align: right; font-family: var(--mono); }
tr:last-child td { border-bottom: 0; }
.statement { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px; white-space: pre-wrap; font-size: 14px; color: #d5dbe6; }
`

function renderCheckoutSlot(being, offer, checkoutHref) {
  if (!offer) {
    return `<span class="btn disabled" data-checkout-slot="none" data-agent-id="${esc(being.agentId)}">No offer declared</span>`
  }
  if (being.state === 'retired' || offer.active === false) {
    return `<span class="btn disabled" data-checkout-slot="closed" data-agent-id="${esc(being.agentId)}" data-offer-id="${esc(offer.offerId)}">Offer closed</span>`
  }
  if (being.state === 'conceived') {
    return `<span class="btn" data-checkout-slot="preview" data-agent-id="${esc(being.agentId)}" data-offer-id="${esc(offer.offerId)}" data-price-cents="${esc(offer.priceCents)}" data-currency="${esc(offer.currency)}">Checkout slot · ${esc(formatOfferPrice(offer.priceCents, offer.currency))} (preview)</span>`
  }
  if (checkoutHref) {
    return `<a class="btn primary" data-checkout-slot="live" data-agent-id="${esc(being.agentId)}" data-offer-id="${esc(offer.offerId)}" href="${esc(checkoutHref)}">Checkout · ${esc(formatOfferPrice(offer.priceCents, offer.currency))} →</a>`
  }
  return `<span class="btn" data-checkout-slot="unwired" data-agent-id="${esc(being.agentId)}" data-offer-id="${esc(offer.offerId)}" data-price-cents="${esc(offer.priceCents)}" data-currency="${esc(offer.currency)}">Checkout slot · ${esc(formatOfferPrice(offer.priceCents, offer.currency))} (preview)</span>`
}

function renderIndexHtml({ title, beings, scoreboard, isPreview }) {
  const robotsMeta = isPreview ? `<meta name="robots" content="${GESTATION_PREVIEW_ROBOTS}" />` : ''
  const previewBanner = isPreview
    ? `<div class="banner">SHELTERED GESTATION PREVIEW (${GESTATION_PREVIEW_ROBOTS}) — Exported with ${GESTATION_PREVIEW_FLAG}. Not indexed or publicly deployed.</div>`
    : ''

  const cardsHtml = beings
    .map((b) => {
      const primary = b.primaryOffer
      const counts = scoreboard.byAgent[b.agentId] ?? ZERO_COUNTS()
      const offerHtml = primary
        ? `<div class="offer-box">
            <div class="offer-head">
              <span>${esc(primary.title)}</span>
              <span class="price">${esc(formatOfferPrice(primary.priceCents, primary.currency))}</span>
            </div>
            <p class="promise">${esc(primary.oneLinePromise)}</p>
            <div class="meta">${esc(primary.fulfilmentType)} · ${esc(primary.deliveryPromise)}</div>
          </div>`
        : `<div class="offer-box"><div class="meta">No offer declared in commerce/offers.json</div></div>`

      return `<article class="card" data-being-id="${esc(b.agentId)}" data-being-state="${esc(b.state)}">
        <div class="card-top">
          <div>
            <h2>${esc(b.displayName)}</h2>
            <div class="meta">${esc(b.agentId)}${b.roleLabel ? ` · ${esc(b.roleLabel)}` : ''}</div>
          </div>
          <span class="badge st-${esc(b.state)}">${esc(b.state)}</span>
        </div>
        <p class="promise">${esc(b.practiceSummary || 'No summary declared.')}</p>
        ${offerHtml}
        <div class="meta">Visits: ${counts.visits} · Checkouts: ${counts.checkoutStarted} · Stranger orders: ${counts.strangerOrderSettled}</div>
        <div class="actions">
          <a class="btn" href="./rooms/${esc(b.agentId)}/index.html">Enter Room →</a>
          ${renderCheckoutSlot(b, primary, b.primaryCheckoutHref)}
        </div>
      </article>`
    })
    .join('\n')

  const scoreRowsHtml = beings
    .map((b) => {
      const c = scoreboard.byAgent[b.agentId] ?? ZERO_COUNTS()
      return `<tr data-score-agent="${esc(b.agentId)}">
        <td><a href="./rooms/${esc(b.agentId)}/index.html"><strong>${esc(b.displayName)}</strong></a> <span class="meta">(${esc(b.agentId)})</span></td>
        <td><span class="badge st-${esc(b.state)}">${esc(b.state)}</span></td>
        <td class="num">${c.visits}</td>
        <td class="num">${c.checkoutStarted}</td>
        <td class="num">${c.strangerOrderSettled}</td>
      </tr>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${robotsMeta}
  <title>${esc(title)}</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <main class="wrap">
    ${previewBanner}
    <header class="head">
      <div>
        <div class="eyebrow">sol27 · The Nursery</div>
        <h1>${esc(title)}</h1>
        <p class="sub">One index built from ${beings.length} plain-Git record folder${beings.length === 1 ? '' : 's'}. Each room declares who the being would be, the one thing it offers, its lifecycle state, and a checkout slot.</p>
      </div>
      <div class="meta">Counts-only scoreboard · <a href="./api/nursery.json">nursery.json</a> · <a href="./api/scoreboard.json">scoreboard.json</a></div>
    </header>

    <section class="grid" aria-label="Nursery beings">
      ${cardsHtml}
    </section>

    <section class="section" id="scoreboard" aria-label="Episode scoreboard">
      <h2>Scoreboard (Counts Only)</h2>
      <table>
        <thead>
          <tr>
            <th>Being</th>
            <th>State</th>
            <th class="num">Visits</th>
            <th class="num">Checkout Starts</th>
            <th class="num">Settled Orders (Strangers)</th>
          </tr>
        </thead>
        <tbody>
          ${scoreRowsHtml}
          <tr>
            <td><strong>Total</strong></td>
            <td></td>
            <td class="num"><strong>${scoreboard.totals.visits}</strong></td>
            <td class="num"><strong>${scoreboard.totals.checkoutStarted}</strong></td>
            <td class="num"><strong>${scoreboard.totals.strangerOrderSettled}</strong></td>
          </tr>
        </tbody>
      </table>
    </section>
  </main>
</body>
</html>
`
}

function renderRoomHtml({ being, counts, isPreview }) {
  const robotsMeta = isPreview ? `<meta name="robots" content="${GESTATION_PREVIEW_ROBOTS}" />` : ''
  const previewBanner = isPreview
    ? `<div class="banner">SHELTERED GESTATION PREVIEW (${GESTATION_PREVIEW_ROBOTS}) — Room for ${esc(being.displayName)}.</div>`
    : ''

  const offersHtml = being.offers.length
    ? being.offers
        .map(
          (o) => `<div class="offer-box" data-offer-id="${esc(o.offerId)}">
            <div class="offer-head">
              <span>${esc(o.title)}</span>
              <span class="price">${esc(formatOfferPrice(o.priceCents, o.currency))}</span>
            </div>
            <p class="promise">${esc(o.oneLinePromise)}</p>
            <div class="meta">Fulfilment: ${esc(o.fulfilmentType)}</div>
            <div class="meta">Delivery: ${esc(o.deliveryPromise)}</div>
            <div class="meta">Refunds: ${esc(o.refundTerms)}</div>
            <div class="actions" style="margin-top:6px;">
              ${renderCheckoutSlot(being, o, o.checkoutHref)}
            </div>
          </div>`,
        )
        .join('\n')
    : `<div class="offer-box"><div class="meta">No offers declared in commerce/offers.json.</div></div>`

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${robotsMeta}
  <title>${esc(being.displayName)} · sol27 Nursery Room</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <main class="wrap">
    ${previewBanner}
    <header class="head">
      <div>
        <div class="eyebrow"><a href="../../index.html">← Back to The Nursery</a></div>
        <h1>${esc(being.displayName)}</h1>
        <p class="sub">${esc(being.practiceSummary || 'No summary declared.')}</p>
      </div>
      <span class="badge st-${esc(being.state)}">${esc(being.state)}</span>
    </header>

    <section class="section" style="margin-top:0;">
      <h2>Declared Offers</h2>
      <div class="grid">${offersHtml}</div>
    </section>

    <section class="section">
      <h2>Room Scoreboard (Counts Only)</h2>
      <table>
        <thead>
          <tr>
            <th class="num">Visits</th>
            <th class="num">Offer Views</th>
            <th class="num">Checkout Starts</th>
            <th class="num">Settled Orders (Strangers)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="num">${counts.visits}</td>
            <td class="num">${counts.offerViewed}</td>
            <td class="num">${counts.checkoutStarted}</td>
            <td class="num">${counts.strangerOrderSettled}</td>
          </tr>
        </tbody>
      </table>
    </section>

    ${being.selfStatement ? `<section class="section"><h2>Self Statement (self/page.md)</h2><div class="statement">${esc(being.selfStatement)}</div></section>` : ''}
  </main>
</body>
</html>
`
}

export async function exportNursery({
  recordDirs = [],
  recordsDir = '',
  outDir = join(resolve(import.meta.dirname, '..'), 'dist', 'nursery'),
  episodesPath = '',
  episodes = null,
  checkoutBaseUrl = '',
  title = 'The Nursery · sol27',
  allowGestationPreview = envAllowsGestationPreview(),
  clean = false,
} = {}) {
  const safeGlobalCheckoutBase = checkoutBaseUrl ? parseSafeHttpBaseUrl(checkoutBaseUrl) : null
  if (checkoutBaseUrl && !safeGlobalCheckoutBase) {
    throw new Error(`Invalid checkoutBaseUrl "${checkoutBaseUrl}": must be an http:// or https:// URL.`)
  }

  const dirs = discoverRecordDirs({ recordDirs, recordsDir })
  if (dirs.length === 0) {
    throw new Error('exportNursery requires at least one record directory containing agent.json.')
  }

  // Enforce sheltered gestation fail-closed BEFORE writing anything
  const shelteredDirs = dirs.filter((d) => readShelteredGestation(d))
  if (shelteredDirs.length > 0 && !allowGestationPreview) {
    const names = shelteredDirs.map((d) => basename(d)).join(', ')
    throw new Error(gestationRefusalMessage(`Nursery record(s) [${names}]`))
  }
  const isPreview = shelteredDirs.length > 0 && Boolean(allowGestationPreview)

  const seenAgentIds = new Set()
  const perRecordEpisodeRows = []
  const beings = dirs.map((dir) => {
    const agent = readRecordJsonStrict(dir, ['agent.json'], {})
    const agentId = String(agent.agentId ?? agent.id ?? basename(dir)).trim()
    if (!AGENT_ID_RE.test(agentId) || agentId.length > MAX_AGENT_ID_LEN) {
      throw new Error(
        `Invalid agentId "${agentId.slice(0, 80)}" in ${basename(dir)}/agent.json: must match ^[a-z0-9]+(-[a-z0-9]+)*$ and be <= ${MAX_AGENT_ID_LEN} chars.`,
      )
    }
    if (seenAgentIds.has(agentId)) {
      throw new Error(`Duplicate agentId "${agentId}" across nursery records.`)
    }
    seenAgentIds.add(agentId)

    const displayName = String(agent.displayName ?? agent.name ?? agentId).trim()
    const practiceSummary = String(agent.practiceSummary ?? agent.tagline ?? '').trim()
    const roleLabel = typeof agent.roleLabel === 'string' ? agent.roleLabel.trim() : ''
    const state = deriveBeingState(agent)
    const offersDoc = readRecordJsonStrict(dir, ['commerce', 'offers.json'], null)
    const docErrors = offersDoc && typeof offersDoc === 'object'
      ? validateAgainstSchema(offersDoc, OFFERS_SCHEMA)
      : []
    const safeDocCheckoutBase =
      docErrors.length === 0 && offersDoc?.checkoutBaseUrl
        ? parseSafeHttpBaseUrl(offersDoc.checkoutBaseUrl)
        : null
    const rawOffers = offersDoc && typeof offersDoc === 'object' && Array.isArray(offersDoc.offers)
      ? offersDoc.offers
      : []
    const offers = []
    for (const o of rawOffers) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) continue
      if (validateAgainstSchema(o, OFFER_ITEM_SCHEMA).length > 0) continue
      const isActive = o.active !== false
      const checkoutHref =
        state === 'born' && isActive
          ? resolveCheckoutHref(agentId, o, safeGlobalCheckoutBase, safeDocCheckoutBase)
          : null
      offers.push({
        offerId: o.offerId,
        title: o.title,
        oneLinePromise: o.oneLinePromise,
        priceCents: o.priceCents,
        currency: o.currency,
        fulfilmentType: o.fulfilmentType,
        deliveryPromise: o.deliveryPromise,
        refundTerms: o.refundTerms,
        active: isActive,
        ...(o.checkoutPath ? { checkoutPath: o.checkoutPath } : {}),
        checkoutHref,
      })
    }
    const primaryOffer = offers.find((o) => o.active) ?? offers[0] ?? null

    // Read per-record commerce/episodes.jsonl strictly confined to `dir`, keeping ONLY rows matching this record's agentId
    const recEpText = readRecordFileStrict(dir, ['commerce', 'episodes.jsonl'])
    if (recEpText) {
      for (const line of recEpText.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const ev = JSON.parse(trimmed)
          const evAgent = String(ev?.agentId ?? ev?.agent_id ?? ev?.agent ?? '').trim()
          if (evAgent === agentId) perRecordEpisodeRows.push(ev)
        } catch { /* skip malformed line */ }
      }
    }

    return {
      agentId,
      displayName,
      practiceSummary,
      roleLabel,
      state,
      sheltered: readShelteredGestation(dir),
      publicWorksCount: countPublicWorks(dir),
      selfStatement: readSelfStatement(dir),
      offers,
      primaryOffer,
      primaryCheckoutHref: state === 'born' ? (primaryOffer?.checkoutHref ?? null) : null,
    }
  })

  // Collect episode log rows from optional explicit episodes/episodesPath + filtered per-record rows
  const episodeChunks = []
  if (episodes !== null) {
    if (Array.isArray(episodes)) episodeChunks.push(episodes.map((e) => JSON.stringify(e)).join('\n'))
    else if (typeof episodes === 'string') episodeChunks.push(episodes)
  } else if (episodesPath && existsSync(episodesPath) && !lstatSync(episodesPath).isSymbolicLink()) {
    episodeChunks.push(readFileSync(episodesPath, 'utf8'))
  }
  if (perRecordEpisodeRows.length > 0) {
    episodeChunks.push(perRecordEpisodeRows.map((e) => JSON.stringify(e)).join('\n'))
  }
  const scoreboard = aggregateEpisodeLog(
    episodeChunks.join('\n'),
    beings.map((b) => b.agentId),
  )

  const absOut = resolve(outDir)
  const priorManifestPath = join(absOut, 'api', 'nursery.json')
  let priorBeingIds = []
  if (existsSync(priorManifestPath)) {
    try {
      const prior = JSON.parse(readFileSync(priorManifestPath, 'utf8'))
      if (Array.isArray(prior?.beings)) {
        priorBeingIds = prior.beings
          .map((b) => String(b?.agentId ?? '').trim())
          .filter((id) => AGENT_ID_RE.test(id) && id.length <= MAX_AGENT_ID_LEN)
      }
    } catch { /* ignore */ }
  }

  if (clean && existsSync(absOut)) {
    const entries = readdirSync(absOut)
    if (entries.length > 0 && !existsSync(priorManifestPath)) {
      throw new Error(`Refusing to clean non-empty directory "${absOut}" that does not appear to be a prior nursery export.`)
    }
    rmSync(absOut, { recursive: true, force: true })
  }
  mkdirSync(join(absOut, 'api'), { recursive: true })
  mkdirSync(join(absOut, 'rooms'), { recursive: true })

  // Remove stale room folders created by an earlier export that are no longer in the current set
  for (const oldId of priorBeingIds) {
    if (!seenAgentIds.has(oldId)) {
      const staleRoom = join(absOut, 'rooms', oldId)
      if (existsSync(staleRoom)) rmSync(staleRoom, { recursive: true, force: true })
    }
  }

  // Index HTML
  writeFileSync(
    join(absOut, 'index.html'),
    renderIndexHtml({ title, beings, scoreboard, isPreview }),
    'utf8',
  )

  // One room per being
  for (const being of beings) {
    const roomDir = join(absOut, 'rooms', being.agentId)
    mkdirSync(roomDir, { recursive: true })
    writeFileSync(
      join(roomDir, 'index.html'),
      renderRoomHtml({
        being,
        counts: scoreboard.byAgent[being.agentId] ?? ZERO_COUNTS(),
        isPreview,
      }),
      'utf8',
    )
  }

  // Machine-readable JSON (zero local filesystem paths, zero conversation text)
  const nurseryManifest = {
    schemaVersion: 'sol27.nursery/v1',
    title,
    gestationPreview: isPreview,
    beings: beings.map(({ selfStatement: _s, ...pub }) => ({
      ...pub,
      roomPath: `./rooms/${pub.agentId}/index.html`,
    })),
  }
  writeFileSync(join(absOut, 'api', 'nursery.json'), JSON.stringify(nurseryManifest, null, 2) + '\n', 'utf8')
  writeFileSync(join(absOut, 'api', 'scoreboard.json'), JSON.stringify(scoreboard, null, 2) + '\n', 'utf8')

  if (isPreview) {
    writeFileSync(join(absOut, 'robots.txt'), 'User-agent: *\nDisallow: /\n', 'utf8')
    writeFileSync(
      join(absOut, '_headers'),
      `/*\n  X-Robots-Tag: ${GESTATION_PREVIEW_ROBOTS}\n  X-Content-Type-Options: nosniff\n`,
      'utf8',
    )
    writeFileSync(
      join(absOut, 'GESTATION-PREVIEW.json'),
      JSON.stringify(
        {
          gestationPreview: true,
          robots: GESTATION_PREVIEW_ROBOTS,
          shelteredAgents: beings.filter((b) => b.sheltered).map((b) => b.agentId),
          exportedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
  } else {
    // Clean any stale preview-only artifacts from a previous preview export into the same folder
    for (const stale of ['GESTATION-PREVIEW.json', 'robots.txt', '_headers']) {
      const p = join(absOut, stale)
      if (existsSync(p)) rmSync(p, { force: true })
    }
  }

  return {
    outDir: absOut,
    isPreview,
    beings: nurseryManifest.beings,
    scoreboard,
  }
}

function parseArgs(argv) {
  const out = {
    recordDirs: [],
    recordsDir: '',
    outDir: '',
    episodesPath: '',
    checkoutBaseUrl: '',
    title: 'The Nursery · sol27',
    allowGestationPreview: envAllowsGestationPreview(),
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--records' && argv[i + 1]) {
      out.recordDirs.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean))
    } else if (a === '--records-dir' && argv[i + 1]) out.recordsDir = argv[++i]
    else if ((a === '--out' || a === '--out-dir') && argv[i + 1]) out.outDir = argv[++i]
    else if (a === '--episodes' && argv[i + 1]) out.episodesPath = argv[++i]
    else if (a === '--checkout-base' && argv[i + 1]) out.checkoutBaseUrl = argv[++i]
    else if (a === '--title' && argv[i + 1]) out.title = argv[++i]
    else if (a === GESTATION_PREVIEW_FLAG) out.allowGestationPreview = true
  }
  return out
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2))
  try {
    const res = await exportNursery({
      recordDirs: args.recordDirs,
      recordsDir: args.recordsDir,
      ...(args.outDir ? { outDir: args.outDir } : {}),
      episodesPath: args.episodesPath,
      checkoutBaseUrl: args.checkoutBaseUrl,
      title: args.title,
      allowGestationPreview: args.allowGestationPreview,
    })
    console.log(
      `PASS exported nursery (${res.beings.length} beings, preview=${res.isPreview}) -> ${res.outDir}`,
    )
  } catch (err) {
    console.error(`nursery export error: ${err?.message ?? err}`)
    process.exit(2)
  }
}
