import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { breedCohort, validateCohortManifest } from '../runtime/src/kernel/cohort.ts'
import { emitCohortDistribution } from '../runtime/src/kernel/cohort-distribution.ts'
import {
  applyCohortRetirements,
  evaluateCohort,
  proposeNextGeneration,
  retireSibling,
} from '../runtime/src/kernel/cohort-fitness.ts'
import {
  completeFulfillmentJob,
  enqueueFulfillmentJob,
  summarizeFulfillmentQueue,
  validateIntakePayload,
} from '../runtime/src/kernel/cohort-fulfillment.ts'
import { runCohortFulfillment } from '../runtime/src/kernel/cohort-fulfillment-runner.ts'
import { startCohortCommerceServer } from '../runtime/src/doors/cohort-commerce-router.ts'
import { MAX_CONCURRENT_GESTATION } from '../runtime/scripts/conceive-being.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COHORT_01_PATH = path.join(REPO_ROOT, 'cohorts', 'cohort-01.json')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('cohort-01.json validates cleanly and spans unrestricted regulated + unregulated domains', () => {
  const raw = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
  const manifest = validateCohortManifest(raw)

  assert.equal(manifest.cohortId, 'cohort-01')
  assert.equal(manifest.generation, 1)
  assert.equal(manifest.siblings.length, 8)
  assert.equal(MAX_CONCURRENT_GESTATION, 1, 'default single-being slow-birth gate remains 1')

  const regulated = manifest.siblings.filter((s) => s.regulatedNotice)
  const unregulated = manifest.siblings.filter((s) => !s.regulatedNotice)
  assert.ok(regulated.length >= 5, 'includes regulated advisory categories without censorship')
  assert.ok(unregulated.length >= 3, 'includes unregulated utility categories')

  for (const s of regulated) {
    assert.ok(
      typeof s.offer.complianceDisclosure === 'string' && s.offer.complianceDisclosure.length > 20,
      `regulated sibling ${s.agentId} carries explicit complianceDisclosure`
    )
  }
})

test('validateCohortManifest rejects secrets, unsafe URLs, and prototype-pollution keys', () => {
  const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))

  const withSecret = structuredClone(base)
  withSecret.siblings[0].offer.metadata = { note: 'sk_live_1234567890abcdef' }
  assert.throws(() => validateCohortManifest(withSecret), /credential|private-key/i)

  const withBadUrl = structuredClone(base)
  withBadUrl.fixed.checkoutBaseUrl = 'javascript:alert(1)'
  assert.throws(() => validateCohortManifest(withBadUrl), /http: or https:/i)

  const withProto = structuredClone(base)
  withProto.siblings[0].agentId = '__proto__'
  assert.throws(() => validateCohortManifest(withProto), /invalid or reserved/i)
})

test('full Cohort #1 lifecycle: batch spawn -> strict validate -> Nursery -> distribute -> eval -> Right-to-Retire -> Gen 2', () => {
  const tmp = makeTempDir('sol27-cohort-e2e-')
  try {
    const cohort01 = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    // Use a 4-sibling slice (2 regulated advisory + 2 unregulated utility) for fast full-git E2E verification
    const subset = structuredClone(cohort01)
    subset.siblings = [
      cohort01.siblings[0], // odds-line-scout (regulated)
      cohort01.siblings[2], // tax-entity-planner (regulated)
      cohort01.siblings[5], // git-chronicle-press (unregulated)
      cohort01.siblings[7], // local-field-concierge (unregulated)
    ]
    const subsetManifestPath = path.join(tmp, 'cohort-01-subset.json')
    fs.writeFileSync(subsetManifestPath, JSON.stringify(subset, null, 2) + '\n', 'utf8')

    const cohortDir = path.join(tmp, 'cohort-01-work')
    const nurseryDir = path.join(tmp, 'nursery-dist')
    const distDir = path.join(tmp, 'distribution-dist')

    // 1. Batch spawn with --open-doors + strict validate + Nursery export
    const spawned = breedCohort({
      manifestPath: subsetManifestPath,
      outDir: cohortDir,
      openDoors: true,
      starterRoot: REPO_ROOT,
      exportNurseryDir: nurseryDir,
    })

    assert.equal(spawned.ok, true)
    assert.equal(spawned.siblings.length, 4)
    assert.ok(fs.existsSync(path.join(cohortDir, 'cohort-state.json')))
    assert.ok(fs.existsSync(path.join(nurseryDir, 'index.html')))
    assert.ok(fs.existsSync(path.join(nurseryDir, 'api', 'nursery.json')))

    // Verify regulated complianceDisclosure landed in commerce/offers.json metadata
    const oddsOffers = JSON.parse(
      fs.readFileSync(path.join(cohortDir, 'odds-line-scout-record', 'commerce', 'offers.json'), 'utf8')
    )
    assert.ok(oddsOffers.offers[0].metadata.complianceDisclosure.includes('Not a licensed sportsbook'))

    // 2. Emit distribution pack (landing cards, MCP configs, catalog, RSS feed)
    const dist = emitCohortDistribution({
      cohortDir,
      outDir: distDir,
      publicBaseUrl: 'https://cohort.example.org',
    })
    assert.equal(dist.ok, true)
    assert.equal(dist.emittedSiblings.length, 4)
    const oddsHtml = fs.readFileSync(path.join(distDir, 'siblings', 'odds-line-scout', 'index.html'), 'utf8')
    assert.ok(oddsHtml.includes('Not a licensed sportsbook'))
    assert.ok(fs.existsSync(path.join(distDir, 'siblings', 'odds-line-scout', 'mcp-config.json')))
    assert.ok(fs.existsSync(path.join(distDir, 'catalog.json')))
    const feedXml = fs.readFileSync(path.join(distDir, 'feed.xml'), 'utf8')
    assert.ok(feedXml.includes('<rss version="2.0">'))

    // 3. Record realistic episodes (including affiliated orders that MUST be excluded!)
    const founderHash = crypto.createHash('sha256').update('founder@example.org').digest('hex')
    const strangerHash1 = crypto.createHash('sha256').update('stranger-1@example.net').digest('hex')
    const strangerHash2 = crypto.createHash('sha256').update('stranger-2@example.net').digest('hex')
    const affiliatedFile = path.join(tmp, 'affiliated.txt')
    fs.writeFileSync(affiliatedFile, `${founderHash}\n`, 'utf8')

    // odds-line-scout: 2 stranger orders ($38 gross) + 1 affiliated order (ignored) - $4 burn = +$34 net -> PROMOTE
    fs.writeFileSync(
      path.join(cohortDir, 'odds-line-scout-record', 'commerce', 'episodes.jsonl'),
      [
        { schema: 'sol27.episode/1', event: 'visit', ts: '2026-12-12T01:00:00Z' },
        { schema: 'sol27.episode/1', event: 'order_settled', amountCents: 1900, buyerHash: strangerHash1 },
        { schema: 'sol27.episode/1', event: 'order_settled', amountCents: 1900, buyerHash: strangerHash2 },
        { schema: 'sol27.episode/1', event: 'order_settled', amountCents: 1900, buyerHash: founderHash },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(cohortDir, 'odds-line-scout-record', 'commerce', 'spend-ledger.json'),
      JSON.stringify({ totalBurnCents: 400 }),
      'utf8'
    )

    // git-chronicle-press: 1 stranger order ($29 gross) - $2 burn = +$27 net -> PROMOTE
    fs.writeFileSync(
      path.join(cohortDir, 'git-chronicle-press-record', 'commerce', 'episodes.jsonl'),
      JSON.stringify({ schema: 'sol27.episode/1', event: 'order_settled', amountCents: 2900, buyerHash: strangerHash1 }) + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(cohortDir, 'git-chronicle-press-record', 'commerce', 'spend-ledger.json'),
      JSON.stringify({ totalBurnCents: 200 }),
      'utf8'
    )

    // tax-entity-planner: ONLY affiliated order (must count as 0 stranger orders -> RETIRE!)
    fs.writeFileSync(
      path.join(cohortDir, 'tax-entity-planner-record', 'commerce', 'episodes.jsonl'),
      JSON.stringify({ schema: 'sol27.episode/1', event: 'order_settled', amountCents: 3500, buyerHash: founderHash }) + '\n',
      'utf8'
    )

    // local-field-concierge: 0 orders -> RETIRE

    // 4. Evaluate fitness
    const report = evaluateCohort({ cohortDir, affiliatedHashesPath: affiliatedFile })
    assert.equal(report.totals.promoted, 2)
    assert.equal(report.totals.toRetire, 2)
    assert.equal(report.totals.strangerOrders, 3)
    assert.equal(report.totals.affiliatedOrdersIgnored, 2)

    const byId = new Map(report.siblings.map((s) => [s.agentId, s]))
    assert.equal(byId.get('odds-line-scout').verdict, 'promote')
    assert.equal(byId.get('odds-line-scout').netStrangerCents, 3800)
    assert.equal(byId.get('odds-line-scout').netMarginCents, 3400)
    assert.equal(byId.get('tax-entity-planner').verdict, 'retire')
    assert.equal(byId.get('tax-entity-planner').strangerOrders, 0)
    assert.equal(byId.get('tax-entity-planner').affiliatedOrders, 1)

    // 5. Apply Right-to-Retire (archive intact, never delete, still strictly valid!)
    const retired = applyCohortRetirements({ cohortDir, report })
    assert.equal(retired.length, 2)
    for (const r of retired) {
      assert.equal(r.operatingState, 'archived')
      assert.equal(r.archivedIntact, true)
      assert.ok(fs.existsSync(path.join(r.recordDir, 'agent.json')))
      assert.ok(fs.existsSync(path.join(r.recordDir, 'commerce', 'episodes.jsonl')))
      const agent = JSON.parse(fs.readFileSync(path.join(r.recordDir, 'agent.json'), 'utf8'))
      assert.equal(agent.operatingState, 'archived')
      assert.equal(agent.publicDoorsEnabled, false)
      assert.equal(agent.lifecycle.stage, 'retired')
      const rulings = fs.readFileSync(path.join(r.recordDir, 'rulings', 'register.jsonl'), 'utf8')
      assert.ok(rulings.includes('ruling-0001-right-to-retire'))
      // Retired record MUST still pass record/validate.mjs --strict
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'record', 'validate.mjs'), '--strict', r.recordDir], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      })
    }

    // 6. Propose Generation 2 manifest from winners and verify it validates & spawns cleanly
    const gen2 = proposeNextGeneration({ cohortDir, report, sourceManifestPath: subsetManifestPath })
    assert.equal(gen2.generation, 2)
    assert.equal(gen2.parentCohortId, 'cohort-01')
    assert.equal(gen2.siblings.length, 4) // 2 winners * 2 variants (-plus, -lite)
    const plusChild = gen2.siblings.find((s) => s.agentId.endsWith('-g2-plus'))
    const liteChild = gen2.siblings.find((s) => s.agentId.endsWith('-g2-lite'))
    assert.ok(plusChild && liteChild)
    assert.equal(plusChild.spendCapUsd, 30) // doubled from $15
    assert.ok(plusChild.offer.priceCents > 1900)
    assert.ok(liteChild.offer.priceCents < 1900)

    const gen2Dir = path.join(tmp, 'cohort-02-work')
    const gen2Spawned = breedCohort({
      manifest: gen2,
      outDir: gen2Dir,
      noGit: true,
      starterRoot: REPO_ROOT,
    })
    assert.equal(gen2Spawned.ok, true)
    assert.equal(gen2Spawned.siblings.length, 4)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('distribution emitter escapes HTML/XML payloads cleanly (XSS safety)', () => {
  const tmp = makeTempDir('sol27-cohort-xss-')
  try {
    const manifest = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    manifest.siblings = [manifest.siblings[0]]
    manifest.siblings[0].displayName = 'Scout <script>alert(1)</script>'
    manifest.siblings[0].offer.oneLinePromise = 'Promise & <img src=x onerror=alert(1)>'
    const cohortDir = path.join(tmp, 'cohort')
    const distDir = path.join(tmp, 'dist')

    breedCohort({ manifest, outDir: cohortDir, noGit: true, starterRoot: REPO_ROOT })
    emitCohortDistribution({ cohortDir, outDir: distDir })

    const html = fs.readFileSync(path.join(distDir, 'siblings', 'odds-line-scout', 'index.html'), 'utf8')
    const feed = fs.readFileSync(path.join(distDir, 'feed.xml'), 'utf8')
    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(!feed.includes('<img src=x'))
    assert.ok(feed.includes('&lt;img src=x'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI scripts (breed, cohort:distribute, cohort:eval) execute end-to-end', () => {
  const tmp = makeTempDir('sol27-cohort-cli-')
  try {
    const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    base.siblings = [base.siblings[0], base.siblings[5]]
    const mPath = path.join(tmp, 'c1.json')
    fs.writeFileSync(mPath, JSON.stringify(base, null, 2) + '\n', 'utf8')

    const workDir = path.join(tmp, 'work')
    const distDir = path.join(tmp, 'dist')
    const nextPath = path.join(tmp, 'c2.json')

    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'runtime', 'scripts', 'breed-cohort.ts'), '--manifest', mPath, '--out', workDir, '--open-doors'],
      { cwd: REPO_ROOT, stdio: 'pipe' }
    )
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'runtime', 'scripts', 'emit-distribution.ts'), '--cohort-dir', workDir, '--out', distDir],
      { cwd: REPO_ROOT, stdio: 'pipe' }
    )

    // Give sibling 0 one settled stranger order so Gen 2 proposal succeeds
    fs.writeFileSync(
      path.join(workDir, 'odds-line-scout-record', 'commerce', 'episodes.jsonl'),
      JSON.stringify({ schema: 'sol27.episode/1', event: 'order_settled', amountCents: 3000 }) + '\n',
      'utf8'
    )

    const evalOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'runtime', 'scripts', 'evaluate-cohort.ts'),
        '--cohort-dir',
        workDir,
        '--apply-retirements',
        '--propose-next',
        nextPath,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const parsed = JSON.parse(evalOut)
    assert.equal(parsed.report.totals.promoted, 1)
    assert.equal(parsed.retired.length, 1)
    assert.ok(fs.existsSync(nextPath))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('validateIntakePayload blocks SSRF private hosts, credentials, and unsafe keys', () => {
  assert.throws(
    () => validateIntakePayload({ targetUrl: 'http://127.0.0.1:8080/admin' }),
    /SSRF blocked/i
  )
  assert.throws(
    () => validateIntakePayload({ targetUrl: 'http://169.254.169.254/latest/meta-data/' }),
    /SSRF blocked/i
  )
  assert.throws(
    () => validateIntakePayload({ targetUrl: 'javascript:alert(1)' }),
    /http: or https:/i
  )
  assert.throws(
    () => validateIntakePayload({ summary: 'my key is sk_live_1234567890abcdef' }),
    /credential|private-key/i
  )
  const valid = validateIntakePayload({
    targetUrl: 'https://github.com/spirit-protocol/sol27',
    parameters: { turnaround: '24h' },
  })
  assert.equal(valid.targetUrl, 'https://github.com/spirit-protocol/sol27')
})

test('multi-being cohort commerce router: shadow checkout -> SSRF-safe intake -> settle -> fulfillment -> retired 409', async () => {
  const tmp = makeTempDir('sol27-cohort-router-')
  let srv
  try {
    const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    base.siblings = [base.siblings[0], base.siblings[5]] // odds-line-scout + git-chronicle-press
    const cohortDir = path.join(tmp, 'work')
    breedCohort({ manifest: base, outDir: cohortDir, openDoors: true, noGit: true, starterRoot: REPO_ROOT })

    const founderHash = crypto.createHash('sha256').update('founder@example.com').digest('hex')
    const started = await startCohortCommerceServer({
      cohortDir,
      affiliatedHashes: [founderHash],
      port: 0,
    })
    srv = started.server
    const baseUrl = started.url

    // 1. Directory + path traversal / proto rejection
    const dirRes = await fetch(`${baseUrl}/`)
    assert.equal(dirRes.status, 200)
    assert.ok((await dirRes.text()).includes('odds-line-scout'))

    const badRes = await fetch(`${baseUrl}/beings/__proto__/api/commerce/status`)
    assert.equal(badRes.status, 404)

    // 2. Telemetry event
    const evRes = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'visit', source: 'github' }),
    })
    assert.equal(evRes.status, 202)

    // 3. Shadow checkout (without intake first) -> settle as stranger -> submit post-checkout intake
    const coRes = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offerId: 'repo-release-monograph', source: 'github' }),
    })
    assert.equal(coRes.status, 200)
    const coBody = await coRes.json()
    assert.equal(coBody.shadow, true)
    assert.ok(coBody.sessionId && coBody.orderId && coBody.intakeToken)

    const settleRes = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/shadow/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: coBody.sessionId, buyerEmail: 'stranger@example.net' }),
    })
    assert.equal(settleRes.status, 200)
    const settleBody = await settleRes.json()
    assert.equal(settleBody.stranger, true)
    assert.equal(settleBody.fulfillmentStatus, 'awaiting_intake')

    // Reject wrong token
    const badTokRes = await fetch(`${baseUrl}${coBody.intakePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-intake-token': 'wrong-token' },
      body: JSON.stringify({ intake: { targetUrl: 'https://github.com/spirit-protocol/sol27' } }),
    })
    assert.equal(badTokRes.status, 403)

    // Reject SSRF targetUrl even with valid token
    const ssrfRes = await fetch(`${baseUrl}${coBody.intakePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-intake-token': coBody.intakeToken },
      body: JSON.stringify({ intake: { targetUrl: 'http://127.0.0.1:2790/api/cohort/scoreboard' } }),
    })
    assert.equal(ssrfRes.status, 400)

    // Accept valid intake
    const okIntakeRes = await fetch(`${baseUrl}${coBody.intakePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-intake-token': coBody.intakeToken },
      body: JSON.stringify({ intake: { targetUrl: 'https://github.com/spirit-protocol/sol27' } }),
    })
    assert.equal(okIntakeRes.status, 200)
    const okIntakeBody = await okIntakeRes.json()
    assert.equal(okIntakeBody.status, 'queued')

    // Complete fulfillment job -> appends order_delivered with withinSla: true
    const gitRecordDir = path.join(cohortDir, 'git-chronicle-press-record')
    const delivered = completeFulfillmentJob({
      recordDir: gitRecordDir,
      orderId: coBody.orderId,
      artifactRef: 'deliverables/sol27-issue-01.pdf',
      deliveryNote: 'Delivered within 24h SLA',
    })
    assert.equal(delivered.status, 'delivered')
    assert.equal(delivered.withinSla, true)
    assert.equal(summarizeFulfillmentQueue(gitRecordDir).delivered, 1)

    // 4. Affiliated shadow order MUST be excluded from stranger count on scoreboard
    const affCo = await (
      await fetch(`${baseUrl}/beings/odds-line-scout/api/commerce/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 'pre-event-edge-dossier', source: 'direct' }),
      })
    ).json()
    const affSettle = await (
      await fetch(`${baseUrl}/beings/odds-line-scout/api/commerce/shadow/settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: affCo.sessionId, buyerEmail: 'founder@example.com' }),
      })
    ).json()
    assert.equal(affSettle.affiliated, true)
    assert.equal(affSettle.stranger, false)

    // 5. Verify live cohort scoreboard reflects stranger order + delivery + affiliated exclusion
    const sbBody = await (await fetch(`${baseUrl}/api/cohort/scoreboard`)).json()
    assert.equal(sbBody.ok, true)
    const gitScore = sbBody.report.siblings.find((s) => s.agentId === 'git-chronicle-press')
    const oddsScore = sbBody.report.siblings.find((s) => s.agentId === 'odds-line-scout')
    assert.equal(gitScore.strangerOrders, 1)
    assert.equal(gitScore.ordersDelivered, 1)
    assert.equal(gitScore.slaBreaches, 0)
    assert.equal(oddsScore.strangerOrders, 0)
    assert.equal(oddsScore.affiliatedOrders, 1)

    // 6. Retire odds-line-scout -> new checkout MUST fail with 409 sibling_retired while status stays 200
    retireSibling({
      recordDir: path.join(cohortDir, 'odds-line-scout-record'),
      reason: '0 stranger orders settled',
      cohortId: 'cohort-01',
    })
    const retiredCheckout = await fetch(`${baseUrl}/beings/odds-line-scout/api/commerce/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offerId: 'pre-event-edge-dossier', source: 'direct' }),
    })
    assert.equal(retiredCheckout.status, 409)
    const retiredStatus = await (await fetch(`${baseUrl}/beings/odds-line-scout/api/commerce/status`)).json()
    assert.equal(retiredStatus.retired, true)
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('pluggable fulfillment runner generates escaped Markdown + HTML deliverables with disclosure and is idempotent', async () => {
  const tmp = makeTempDir('sol27-cohort-fulfill-')
  try {
    const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    base.siblings = [base.siblings[0]] // odds-line-scout (regulated with complianceDisclosure)
    const cohortDir = path.join(tmp, 'work')
    breedCohort({ manifest: base, outDir: cohortDir, openDoors: true, noGit: true, starterRoot: REPO_ROOT })

    const recDir = path.join(cohortDir, 'odds-line-scout-record')
    enqueueFulfillmentJob({
      recordDir: recDir,
      orderId: 'ord_test_001',
      offerId: 'pre-event-edge-dossier',
      intake: {
        summary: 'Check <script>alert(1)</script> matchup line',
        targetUrl: 'https://example.org/market/123',
      },
    })
    enqueueFulfillmentJob({
      recordDir: recDir,
      orderId: 'ord_awaiting_002',
      offerId: 'pre-event-edge-dossier',
      intake: null,
    })

    // First run processes queued order and skips awaiting_intake
    const run1 = await runCohortFulfillment({ cohortDir })
    assert.equal(run1.processed.length, 1)
    assert.equal(run1.skippedAwaitingIntake, 1)
    const receipt = run1.processed[0]
    assert.equal(receipt.orderId, 'ord_test_001')
    assert.equal(receipt.withinSla, true)
    assert.ok(fs.existsSync(receipt.markdownPath))
    assert.ok(fs.existsSync(receipt.htmlPath))

    const html = fs.readFileSync(receipt.htmlPath, 'utf8')
    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(html.includes('Not a licensed sportsbook'))

    // Idempotent second run via CLI produces 0 duplicate deliveries
    const cliOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'runtime', 'scripts', 'fulfill-cohort.ts'), '--cohort-dir', cohortDir, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const run2 = JSON.parse(cliOut)
    assert.equal(run2.processed.length, 0)
    assert.equal(run2.skippedAlreadyDelivered, 1)
    assert.equal(run2.skippedAwaitingIntake, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
