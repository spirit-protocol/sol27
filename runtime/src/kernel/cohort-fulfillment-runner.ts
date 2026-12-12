/**
 * Pluggable Cohort Fulfillment Runner (`runtime/src/kernel/cohort-fulfillment-runner.ts`).
 *
 * Processes `queued` jobs from `<recordDir>/commerce/fulfillment-jobs.jsonl`, renders
 * Markdown + standalone XSS-escaped HTML deliverables under
 * `<recordDir>/commerce/deliverables/<orderId>.{md,html}`, computes SHA-256 provenance,
 * and marks each job `delivered` (appending a counts-only `order_delivered` episode to
 * `commerce/episodes.jsonl` with SLA compliance tracking).
 *
 * By default runs a deterministic offline/structured generator (zero network, zero API keys);
 * callers can supply a custom async `generate` function (e.g. wired to `speakWithFailover`).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { loadCohortState, type CohortMemberState } from './cohort-fitness.ts'
import {
  completeFulfillmentJob,
  readLatestFulfillmentJobs,
  type BuyerIntakePayload,
  type FulfillmentJobRow,
} from './cohort-fulfillment.ts'

const SAFE_ORDER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/

export interface FulfillmentGenerationContext {
  member: CohortMemberState
  job: FulfillmentJobRow
  offer: {
    offerId: string
    title: string
    oneLinePromise: string
    fulfilmentType: string
    deliveryPromise: string
    refundTerms: string
    complianceDisclosure: string | null
  }
  intake: BuyerIntakePayload
}

export interface GeneratedDeliverable {
  title: string
  markdown: string
}

export type FulfillmentGenerator = (ctx: FulfillmentGenerationContext) => Promise<GeneratedDeliverable>

export interface FulfillCohortOptions {
  cohortDir: string
  agentId?: string
  includeRetired?: boolean
  generate?: FulfillmentGenerator
  now?: Date
}

export interface FulfilledOrderReceipt {
  agentId: string
  orderId: string
  offerId: string
  markdownPath: string
  htmlPath: string
  artifactRef: string
  sha256: string
  withinSla: boolean
}

export interface FulfillCohortResult {
  ok: boolean
  cohortId: string
  processed: FulfilledOrderReceipt[]
  skippedAwaitingIntake: number
  skippedAlreadyDelivered: number
  skippedRetiredSiblings: number
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function readOfferMeta(member: CohortMemberState, offerId: string): FulfillmentGenerationContext['offer'] {
  const offersPath = path.join(member.recordDir, 'commerce', 'offers.json')
  if (!fs.existsSync(offersPath)) {
    return {
      offerId,
      title: member.displayName,
      oneLinePromise: member.hypothesis,
      fulfilmentType: 'digital',
      deliveryPromise: 'Delivered within 24 hours.',
      refundTerms: 'Full refund within 7 days if missed.',
      complianceDisclosure: member.complianceDisclosure,
    }
  }
  const doc = JSON.parse(fs.readFileSync(offersPath, 'utf8')) as {
    offers?: Array<Record<string, unknown>>
  }
  const found = (doc.offers ?? []).find((o) => o && o.offerId === offerId) ?? (doc.offers ?? [])[0] ?? {}
  const meta =
    found.metadata && typeof found.metadata === 'object' ? (found.metadata as Record<string, unknown>) : {}
  const disclosure =
    typeof meta.complianceDisclosure === 'string' && meta.complianceDisclosure.trim()
      ? meta.complianceDisclosure.trim()
      : member.complianceDisclosure
  return {
    offerId: String(found.offerId ?? offerId),
    title: String(found.title ?? member.displayName),
    oneLinePromise: String(found.oneLinePromise ?? ''),
    fulfilmentType: String(found.fulfilmentType ?? 'digital'),
    deliveryPromise: String(found.deliveryPromise ?? ''),
    refundTerms: String(found.refundTerms ?? ''),
    complianceDisclosure: disclosure ?? null,
  }
}

export async function defaultDeterministicGenerator(
  ctx: FulfillmentGenerationContext
): Promise<GeneratedDeliverable> {
  const { member, job, offer, intake } = ctx
  const lines: string[] = [
    `# ${offer.title}`,
    '',
    `- **Prepared by:** ${member.displayName} (\`${member.agentId}\`)`,
    `- **Domain:** ${member.domain}`,
    `- **Order ID:** \`${job.orderId}\``,
    `- **Offer:** \`${offer.offerId}\` (${offer.fulfilmentType})`,
    `- **Generated at:** ${new Date().toISOString()}`,
    '',
    '## Promise',
    '',
    offer.oneLinePromise,
    '',
    '## Submitted Intake',
    '',
  ]

  if (intake.summary) lines.push(`- **Summary:** ${intake.summary}`)
  if (intake.targetUrl) lines.push(`- **Target URL:** ${intake.targetUrl}`)
  if (intake.referenceUrls && intake.referenceUrls.length > 0) {
    lines.push('- **Reference URLs:**')
    for (const u of intake.referenceUrls) lines.push(`  - ${u}`)
  }
  if (intake.parameters && Object.keys(intake.parameters).length > 0) {
    lines.push('- **Parameters:**')
    for (const [k, v] of Object.entries(intake.parameters)) {
      lines.push(`  - \`${k}\`: ${v}`)
    }
  }

  lines.push(
    '',
    '## Structured Deliverable',
    '',
    `This artifact fulfills order \`${job.orderId}\` under ${member.displayName}'s declared scope (${offer.fulfilmentType}).`,
    `Attach a custom model-backed \`generate\` provider to synthesize domain-specific analysis directly into this slot.`,
    ''
  )

  if (offer.complianceDisclosure) {
    lines.push('## Disclosure', '', `> ${offer.complianceDisclosure}`, '')
  }

  return {
    title: `${member.displayName} — ${offer.title}`,
    markdown: lines.join('\n'),
  }
}

function renderDeliverableHtml(opts: {
  title: string
  member: CohortMemberState
  orderId: string
  markdown: string
  complianceDisclosure: string | null
  sha256: string
}): string {
  const disclosureHtml = opts.complianceDisclosure
    ? `<aside class="disclosure" role="note"><strong>Notice:</strong> ${escapeHtml(opts.complianceDisclosure)}</aside>`
    : ''
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 740px; margin: 2.25rem auto; padding: 0 1.25rem; line-height: 1.6; color: #161616; background: #fafaf8; }
    .disclosure { background: #fff8e6; border: 1px solid #e6c66a; border-radius: 8px; padding: 0.85rem 1rem; margin: 1rem 0; font-size: 0.92rem; }
    pre { white-space: pre-wrap; word-break: break-word; background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 1.15rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9rem; }
    .meta { color: #555; font-size: 0.85rem; }
  </style>
</head>
<body>
  <h1>${escapeHtml(opts.title)}</h1>
  <p class="meta">Being: <code>${escapeHtml(opts.member.agentId)}</code> &middot; Order: <code>${escapeHtml(opts.orderId)}</code> &middot; SHA-256: <code>${escapeHtml(opts.sha256.slice(0, 16))}</code></p>
  ${disclosureHtml}
  <pre>${escapeHtml(opts.markdown)}</pre>
</body>
</html>
`
}

function assertSafeDeliverablePath(deliverablesDir: string, fileName: string): string {
  const rootReal = path.resolve(deliverablesDir)
  const target = path.resolve(rootReal, fileName)
  if (!target.startsWith(rootReal + path.sep)) {
    throw new Error(`Refusing deliverable write outside ${rootReal}`)
  }
  return target
}

export async function runCohortFulfillment(opts: FulfillCohortOptions): Promise<FulfillCohortResult> {
  const state = loadCohortState(opts.cohortDir)
  const generator = opts.generate ?? defaultDeterministicGenerator
  const processed: FulfilledOrderReceipt[] = []
  let skippedAwaitingIntake = 0
  let skippedAlreadyDelivered = 0
  let skippedRetiredSiblings = 0

  for (const member of state.siblings) {
    if (opts.agentId && member.agentId !== opts.agentId) continue
    if (member.status === 'retired' && !opts.includeRetired) {
      skippedRetiredSiblings++
      continue
    }

    const jobs = [...readLatestFulfillmentJobs(member.recordDir).values()]
    for (const job of jobs) {
      if (job.status === 'delivered') {
        skippedAlreadyDelivered++
        continue
      }
      if (job.status === 'awaiting_intake' || !job.intake) {
        skippedAwaitingIntake++
        continue
      }
      if (job.status !== 'queued') continue
      if (!SAFE_ORDER_ID_RE.test(job.orderId)) {
        throw new Error(`Unsafe orderId in fulfillment queue: "${job.orderId}"`)
      }

      const offer = readOfferMeta(member, job.offerId)
      const generated = await generator({
        member,
        job,
        offer,
        intake: job.intake,
      })

      const deliverablesDir = path.join(member.recordDir, 'commerce', 'deliverables')
      fs.mkdirSync(deliverablesDir, { recursive: true })

      const mdPath = assertSafeDeliverablePath(deliverablesDir, `${job.orderId}.md`)
      const htmlPath = assertSafeDeliverablePath(deliverablesDir, `${job.orderId}.html`)
      const sha256 = crypto.createHash('sha256').update(generated.markdown, 'utf8').digest('hex')

      const html = renderDeliverableHtml({
        title: generated.title,
        member,
        orderId: job.orderId,
        markdown: generated.markdown,
        complianceDisclosure: offer.complianceDisclosure,
        sha256,
      })

      fs.writeFileSync(mdPath, generated.markdown, 'utf8')
      fs.writeFileSync(htmlPath, html, 'utf8')

      const artifactRef = `commerce/deliverables/${job.orderId}.html`
      const completed = completeFulfillmentJob({
        recordDir: member.recordDir,
        orderId: job.orderId,
        artifactRef,
        deliveryNote: `sha256:${sha256}`,
        now: opts.now,
      })

      processed.push({
        agentId: member.agentId,
        orderId: job.orderId,
        offerId: job.offerId,
        markdownPath: mdPath,
        htmlPath,
        artifactRef,
        sha256,
        withinSla: Boolean(completed.withinSla),
      })
    }
  }

  return {
    ok: true,
    cohortId: state.cohortId,
    processed,
    skippedAwaitingIntake,
    skippedAlreadyDelivered,
    skippedRetiredSiblings,
  }
}
