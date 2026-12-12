/**
 * Cohort Distribution Pack & Feed Emitter (`runtime/src/kernel/cohort-distribution.ts`).
 *
 * Emits zero-dependency static distribution artifacts for public siblings in a cohort:
 *   - `<out>/index.html`                         (cohort directory index)
 *   - `<out>/siblings/<agentId>/index.html`      (standalone landing card with promise, price,
 *                                                 complianceDisclosure banner, and checkout CTA)
 *   - `<out>/siblings/<agentId>/mcp-config.json` (ready-to-paste MCP server client snippet)
 *   - `<out>/catalog.json`                       (machine-readable cohort catalog)
 *   - `<out>/feed.xml`                           (RSS 2.0 discovery feed)
 *
 * Security invariants:
 *   - Strict HTML & XML entity escaping on all record-sourced text.
 *   - Rejects non-http(s) URLs (no `javascript:`, `data:`, `vbscript:` injection).
 *   - Never emits secrets or private room text.
 */
import fs from 'node:fs'
import path from 'node:path'
import { isExampleCheckout } from './cohort.ts'
import { siblingDoorState, loadCohortState, type CohortMemberState } from './cohort-fitness.ts'

export interface EmitDistributionOptions {
  cohortDir: string
  outDir: string
  publicBaseUrl?: string
  includeRetired?: boolean
}

export interface EmitDistributionResult {
  ok: boolean
  cohortId: string
  generation: number
  outDir: string
  emittedSiblings: string[]
  files: string[]
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeXml(raw: unknown): string {
  // Strip XML 1.0 illegal control characters before entity-escaping
  const cleaned = String(raw ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  return escapeHtml(cleaned)
}

function safeHttpOrigin(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsafe URL protocol "${parsed.protocol}" — only http: and https: are allowed`)
  }
  return trimmed.replace(/\/+$/, '')
}

function formatPrice(priceCents: number, currency: string): string {
  const major = (priceCents / 100).toFixed(2)
  const code = currency.toUpperCase()
  return code === 'USD' ? `$${major} USD` : `${major} ${code}`
}

interface DeclaredOfferView {
  offerId: string
  title: string
  oneLinePromise: string
  priceCents: number
  currency: string
  fulfilmentType: string
  deliveryPromise: string
  refundTerms: string
  active: boolean
  checkoutPath: string
  complianceDisclosure: string | null
}

function readOfferFromRecord(member: CohortMemberState, defaultCheckoutPath: string): DeclaredOfferView {
  const offersPath = path.join(member.recordDir, 'commerce', 'offers.json')
  if (!fs.existsSync(offersPath)) {
    throw new Error(`Missing commerce/offers.json for ${member.agentId} at ${offersPath}`)
  }
  const doc = JSON.parse(fs.readFileSync(offersPath, 'utf8')) as {
    offers?: Array<Record<string, unknown>>
  }
  const first = Array.isArray(doc.offers) ? doc.offers[0] : null
  if (!first) {
    throw new Error(`No offers declared in ${offersPath}`)
  }
  const meta =
    first.metadata && typeof first.metadata === 'object' ? (first.metadata as Record<string, unknown>) : {}
  const disclosure =
    typeof meta.complianceDisclosure === 'string' && meta.complianceDisclosure.trim()
      ? meta.complianceDisclosure.trim()
      : member.complianceDisclosure

  const rawPath = typeof first.checkoutPath === 'string' ? first.checkoutPath : defaultCheckoutPath
  if (!/^\/(?!\/)/.test(rawPath)) {
    throw new Error(`Unsafe checkoutPath "${rawPath}" for ${member.agentId}`)
  }

  return {
    offerId: String(first.offerId ?? member.offerId),
    title: String(first.title ?? member.displayName),
    oneLinePromise: String(first.oneLinePromise ?? ''),
    priceCents: Number(first.priceCents ?? member.priceCents),
    currency: String(first.currency ?? member.currency),
    fulfilmentType: String(first.fulfilmentType ?? 'digital'),
    deliveryPromise: String(first.deliveryPromise ?? ''),
    refundTerms: String(first.refundTerms ?? ''),
    active: first.active !== false,
    checkoutPath: rawPath,
    complianceDisclosure: disclosure ?? null,
  }
}

function renderSiblingHtml(opts: {
  cohortId: string
  generation: number
  member: CohortMemberState
  offer: DeclaredOfferView
  checkoutUrl: string | null
}): string {
  const { member, offer, checkoutUrl } = opts
  const priceLabel = formatPrice(offer.priceCents, offer.currency)
  const disclosureBlock = offer.complianceDisclosure
    ? `<aside class="disclosure" role="note"><strong>Notice:</strong> ${escapeHtml(offer.complianceDisclosure)}</aside>`
    : ''
  const ctaBlock =
    member.status === 'retired' || !offer.active
      ? `<p class="retired">This being is currently retired or not accepting new orders. Its archive remains readable.</p>`
      : !checkoutUrl
        ? '<p class="retired">Preview only. Checkout is disabled for this example.</p>'
        : `<form method="post" action="${escapeHtml(checkoutUrl)}">
          <input type="hidden" name="offerId" value="${escapeHtml(offer.offerId)}" />
          <input type="hidden" name="source" value="${escapeHtml(member.distributionChannel)}" />
          <button type="submit">Order &mdash; ${escapeHtml(priceLabel)}</button>
        </form>`

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(member.displayName)} &middot; ${escapeHtml(offer.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 2.5rem auto; padding: 0 1.25rem; line-height: 1.55; color: #161616; background: #fafaf8; }
    .eyebrow { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.08em; color: #555; }
    h1 { margin: 0.35rem 0 0.5rem; font-size: 1.85rem; }
    .price { font-size: 1.2rem; font-weight: 700; margin: 0.5rem 0 1rem; }
    .card { background: #fff; border: 1px solid #ddd; border-radius: 10px; padding: 1.25rem; margin: 1rem 0; }
    .disclosure { background: #fff8e6; border: 1px solid #e6c66a; border-radius: 8px; padding: 0.85rem 1rem; margin: 1rem 0; font-size: 0.9rem; }
    button { background: #161616; color: #fff; border: 0; padding: 0.75rem 1.25rem; border-radius: 8px; font-size: 1rem; cursor: pointer; }
    .meta { font-size: 0.88rem; color: #444; }
    .retired { color: #8a2c2c; font-weight: 600; }
  </style>
</head>
<body>
  <p class="eyebrow">${escapeHtml(opts.cohortId)} &middot; Gen ${opts.generation} &middot; ${escapeHtml(member.domain)}</p>
  <h1>${escapeHtml(member.displayName)}</h1>
  <div class="card">
    <h2>${escapeHtml(offer.title)}</h2>
    <p>${escapeHtml(offer.oneLinePromise)}</p>
    <p class="price">${escapeHtml(priceLabel)}</p>
    <p class="meta"><strong>Delivery:</strong> ${escapeHtml(offer.deliveryPromise)}</p>
    <p class="meta"><strong>Refunds:</strong> ${escapeHtml(offer.refundTerms)}</p>
    ${disclosureBlock}
    ${ctaBlock}
  </div>
  <p class="meta"><a href="../../index.html">&larr; All siblings in ${escapeHtml(opts.cohortId)}</a> &middot; <a href="./mcp-config.json">MCP config</a></p>
</body>
</html>
`
}

export function emitCohortDistribution(opts: EmitDistributionOptions): EmitDistributionResult {
  const state = loadCohortState(opts.cohortDir)
  const outDir = path.resolve(opts.outDir)
  const checkoutOrigin = safeHttpOrigin(state.fixed.checkoutBaseUrl)
  const preview = isExampleCheckout(checkoutOrigin)
  const publicBase = safeHttpOrigin(opts.publicBaseUrl ?? state.fixed.checkoutBaseUrl)
  const defaultCheckoutPath = state.fixed.checkoutPath ?? '/api/commerce/checkout'

  fs.mkdirSync(outDir, { recursive: true })
  const emittedFiles: string[] = []
  const emittedSiblings: string[] = []
  const catalogItems: Array<Record<string, unknown>> = []
  const rssItems: string[] = []
  const indexCards: string[] = []

  for (const member of state.siblings) {
    const doors = siblingDoorState(member)
    const retired = doors === 'retired'
    const siblingOut = path.join(outDir, 'siblings', member.agentId)
    if (doors !== 'open' && !(retired && opts.includeRetired)) {
      // Remove only the emitter's two known outputs when reusing a distribution directory.
      if (fs.existsSync(siblingOut)) {
        if (fs.realpathSync(siblingOut) !== path.join(fs.realpathSync(outDir), 'siblings', member.agentId)) {
          throw new Error('Refusing linked distribution directory')
        }
        for (const file of ['index.html', 'mcp-config.json']) {
          fs.rmSync(path.join(siblingOut, file), { force: true })
        }
      }
      continue
    }
    const offer = readOfferFromRecord(member, defaultCheckoutPath)
    fs.mkdirSync(siblingOut, { recursive: true })

    const checkoutPath = offer.checkoutPath.startsWith('/beings/')
      ? offer.checkoutPath
      : `/beings/${member.agentId}${offer.checkoutPath}`
    const checkoutUrl = preview || retired || !offer.active ? null : checkoutOrigin + checkoutPath
    const landingUrl = `${publicBase}/siblings/${member.agentId}/index.html`

    const html = renderSiblingHtml({
      cohortId: state.cohortId,
      generation: state.generation,
      member: { ...member, status: retired ? 'retired' : member.status },
      offer,
      checkoutUrl,
    })
    const htmlPath = path.join(siblingOut, 'index.html')
    fs.writeFileSync(htmlPath, html, 'utf8')
    emittedFiles.push(htmlPath)

    const mcpConfig = {
      mcpServers: {
        [member.agentId]: {
          command: 'node',
          args: ['runtime/src/doors/mcp-server.ts'],
          env: {
            SOL27_RECORD_DIR: `./${member.agentId}-record`,
            SOL27_ROOM: 'stranger',
          },
        },
      },
    }
    const mcpPath = path.join(siblingOut, 'mcp-config.json')
    fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8')
    emittedFiles.push(mcpPath)

    catalogItems.push({
      agentId: member.agentId,
      displayName: member.displayName,
      domain: member.domain,
      regulatedNotice: member.regulatedNotice,
      status: retired ? 'retired' : member.status,
      distributionChannel: member.distributionChannel,
      landingPath: `siblings/${member.agentId}/index.html`,
      mcpConfigPath: `siblings/${member.agentId}/mcp-config.json`,
      checkoutUrl,
      offer: { ...offer, active: checkoutUrl !== null },
    })

    rssItems.push(
      `    <item>
      <title>${escapeXml(`${member.displayName} — ${offer.title} (${formatPrice(offer.priceCents, offer.currency)})`)}</title>
      <link>${escapeXml(landingUrl)}</link>
      <guid isPermaLink="false">${escapeXml(`${state.cohortId}:${member.agentId}:${offer.offerId}`)}</guid>
      <description>${escapeXml(offer.oneLinePromise)}${offer.complianceDisclosure ? ` [${escapeXml(offer.complianceDisclosure)}]` : ''}</description>
    </item>`
    )

    indexCards.push(
      `    <li>
      <a href="./siblings/${escapeHtml(member.agentId)}/index.html"><strong>${escapeHtml(member.displayName)}</strong></a>
      &mdash; ${escapeHtml(offer.title)} (${escapeHtml(formatPrice(offer.priceCents, offer.currency))})
      <br /><small>${escapeHtml(member.domain)} &middot; status: ${escapeHtml(retired ? 'retired' : member.status)} &middot; ${escapeHtml(offer.oneLinePromise)}</small>
    </li>`
    )

    emittedSiblings.push(member.agentId)
  }

  const catalog = {
    schemaVersion: 'sol27.cohort-catalog/v1',
    cohortId: state.cohortId,
    generation: state.generation,
    title: state.title,
    generatedAt: new Date().toISOString(),
    checkoutBaseUrl: preview ? null : checkoutOrigin,
    siblings: catalogItems,
  }
  const catalogPath = path.join(outDir, 'catalog.json')
  fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8')
  emittedFiles.push(catalogPath)

  const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(state.title)}</title>
    <link>${escapeXml(publicBase)}</link>
    <description>${escapeXml(`Spirit Protocol cohort ${state.cohortId} (generation ${state.generation}) offers and landing cards.`)}</description>
${rssItems.join('\n')}
  </channel>
</rss>
`
  const feedPath = path.join(outDir, 'feed.xml')
  fs.writeFileSync(feedPath, feedXml, 'utf8')
  emittedFiles.push(feedPath)

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(state.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 2.5rem auto; padding: 0 1.25rem; line-height: 1.6; color: #161616; background: #fafaf8; }
    li { margin: 0.9rem 0; padding: 0.75rem 1rem; background: #fff; border: 1px solid #ddd; border-radius: 8px; list-style: none; }
    ul { padding: 0; }
  </style>
</head>
<body>
  <h1>${escapeHtml(state.title)}</h1>
  <p>Cohort <code>${escapeHtml(state.cohortId)}</code> &middot; Generation ${state.generation} &middot; <a href="./catalog.json">catalog.json</a> &middot; <a href="./feed.xml">feed.xml</a></p>
  ${preview ? '<p>Preview only. Checkout is disabled for this example.</p>' : ''}
  <ul>
${indexCards.join('\n')}
  </ul>
</body>
</html>
`
  const indexPath = path.join(outDir, 'index.html')
  fs.writeFileSync(indexPath, indexHtml, 'utf8')
  emittedFiles.push(indexPath)

  return {
    ok: true,
    cohortId: state.cohortId,
    generation: state.generation,
    outDir,
    emittedSiblings,
    files: emittedFiles,
  }
}
