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
} from '../runtime/src/kernel/cohort-fitness.ts'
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
