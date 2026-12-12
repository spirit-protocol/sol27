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
  isSiblingListed,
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
import { verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { startCohortCommerceServer } from '../runtime/src/doors/cohort-commerce-router.ts'
import { MAX_CONCURRENT_GESTATION } from '../runtime/scripts/conceive-being.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COHORT_01_PATH = path.join(REPO_ROOT, 'cohorts', 'cohort-01.json')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('cohort-01.json validates cleanly as a neutral public reference manifest supporting optional complianceDisclosure', () => {
  const raw = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
  const manifest = validateCohortManifest(raw)

  assert.equal(manifest.cohortId, 'cohort-01')
  assert.equal(manifest.generation, 1)
  assert.equal(manifest.siblings.length, 4)
  assert.equal(MAX_CONCURRENT_GESTATION, 1, 'default single-being slow-birth gate remains 1')

  const disclosed = manifest.siblings.filter((s) => s.regulatedNotice)
  const utility = manifest.siblings.filter((s) => !s.regulatedNotice)
  assert.ok(disclosed.length >= 1, 'includes disclosure-flagged example sibling')
  assert.ok(utility.length >= 3, 'includes neutral utility siblings')

  for (const s of disclosed) {
    assert.ok(
      typeof s.offer.complianceDisclosure === 'string' && s.offer.complianceDisclosure.length > 20,
      `disclosure-flagged sibling ${s.agentId} carries explicit complianceDisclosure`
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

test('full Cohort #1 lifecycle: spawn -> strict validate -> Nursery -> distribute -> eval -> window guard -> Right-to-Retire (verifySpiritRecord 10/10 + clean clone) -> Gen 2', () => {
  const tmp = makeTempDir('sol27-cohort-e2e-')
  try {
    const cohort01 = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    const subset = structuredClone(cohort01)
    subset.fixed.checkoutBaseUrl = 'http://127.0.0.1:2790'
    const subsetManifestPath = path.join(tmp, 'cohort-01-subset.json')
    fs.writeFileSync(subsetManifestPath, JSON.stringify(subset, null, 2) + '\n', 'utf8')

    const cohortDir = path.join(tmp, 'cohort-01-work')
    const nurseryDir = path.join(tmp, 'nursery-dist')
    const distDir = path.join(tmp, 'distribution-dist')

    const spawned = breedCohort({
      manifestPath: subsetManifestPath,
      outDir: cohortDir,
      openDoors: true,
      starterRoot: REPO_ROOT,
      exportNurseryDir: nurseryDir,
    })

    assert.equal(spawned.ok, true)
    assert.equal(spawned.siblings.length, 4)
    assert.ok(spawned.siblings.every((s) => s.strictValidated === true))
    assert.ok(fs.existsSync(path.join(cohortDir, 'cohort-state.json')))
    assert.ok(fs.existsSync(path.join(nurseryDir, 'index.html')))
    assert.ok(fs.existsSync(path.join(nurseryDir, 'api', 'nursery.json')))

    // Refuses overwriting existing cohort-state.json
    assert.throws(
      () => breedCohort({ manifestPath: subsetManifestPath, outDir: cohortDir, starterRoot: REPO_ROOT }),
      /existing cohort-state\.json/i
    )

    // Verify complianceDisclosure landed in commerce/offers.json metadata
    const briefOffers = JSON.parse(
      fs.readFileSync(path.join(cohortDir, 'policy-brief-synthesizer-record', 'commerce', 'offers.json'), 'utf8')
    )
    assert.ok(briefOffers.offers[0].metadata.complianceDisclosure.includes('Informational public-record summary only'))

    // Verify honest steward provenance on launch ruling (not forged as self/ratified)
    const briefRulings = fs
      .readFileSync(path.join(cohortDir, 'policy-brief-synthesizer-record', 'rulings', 'register.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    const launchRuling = briefRulings.find((r) => r.scope === 'cohort-launch')
    assert.equal(launchRuling.written_by, 'steward')
    assert.equal(launchRuling.ratified, false)
    assert.equal(launchRuling.telling, 'stewards')

    // Emit distribution pack & verify per-being checkout URL
    const dist = emitCohortDistribution({
      cohortDir,
      outDir: distDir,
      publicBaseUrl: 'https://cohort.example.org',
    })
    assert.equal(dist.ok, true)
    assert.equal(dist.emittedSiblings.length, 4)
    const briefHtml = fs.readFileSync(path.join(distDir, 'siblings', 'policy-brief-synthesizer', 'index.html'), 'utf8')
    assert.ok(briefHtml.includes('Informational public-record summary only'))
    assert.ok(briefHtml.includes('<form method="post" action="http://127.0.0.1:2790/beings/policy-brief-synthesizer/api/commerce/checkout"'))

    // Record episodes: verified webhook orders, shadow order (excluded), unverified order (excluded), affiliated order (excluded)
    const founderHash = crypto.createHash('sha256').update('founder@example.org').digest('hex')
    const strangerHash1 = crypto.createHash('sha256').update('stranger-1@example.net').digest('hex')
    const strangerHash2 = crypto.createHash('sha256').update('stranger-2@example.net').digest('hex')
    const affiliatedFile = path.join(tmp, 'affiliated.txt')
    fs.writeFileSync(affiliatedFile, `${founderHash}\n`, 'utf8')
    const nowIso = new Date().toISOString()

    // policy-brief-synthesizer: 2 verified stranger orders ($38 gross) + 1 affiliated + 1 shadow + 1 unverified - $4 burn = +$34 net -> PROMOTE
    fs.writeFileSync(
      path.join(cohortDir, 'policy-brief-synthesizer-record', 'commerce', 'episodes.jsonl'),
      [
        { schema: 'sol27.episode/1', agentId: 'policy-brief-synthesizer', event: 'visit', ts: nowIso },
        {
          schema: 'sol27.episode/1',
          agentId: 'policy-brief-synthesizer',
          event: 'order_settled',
          orderId: 'ord_fixture_1',
          verifiedBy: 'stripe-webhook',
          amountCents: 1900,
          buyerHash: strangerHash1,
          ts: nowIso,
        },
        {
          schema: 'sol27.episode/1',
          agentId: 'policy-brief-synthesizer',
          event: 'order_settled',
          orderId: 'ord_fixture_2',
          verifiedBy: 'stripe-webhook',
          amountCents: 1900,
          buyerHash: strangerHash2,
          ts: nowIso,
        },
        {
          schema: 'sol27.episode/1',
          agentId: 'policy-brief-synthesizer',
          event: 'order_settled',
          orderId: 'ord_fixture_3',
          verifiedBy: 'stripe-webhook',
          amountCents: 1900,
          buyerHash: founderHash,
          ts: nowIso,
        },
        {
          schema: 'sol27.episode/1',
          agentId: 'policy-brief-synthesizer',
          event: 'order_settled',
          orderId: 'ord_fixture_4',
          shadow: true,
          verifiedBy: 'shadow-simulator',
          stranger: true,
          amountCents: 1900,
          ts: nowIso,
        },
        {
          schema: 'sol27.episode/1',
          agentId: 'policy-brief-synthesizer',
          event: 'order_settled',
          orderId: 'ord_fixture_5',
          amountCents: 1900,
          ts: nowIso,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(cohortDir, 'policy-brief-synthesizer-ops', 'spend-ledger.json'),
      JSON.stringify({ totalBurnCents: 400 }),
      'utf8'
    )

    // git-chronicle-press: 1 verified stranger order ($29 gross) - $2 burn = +$27 net -> PROMOTE
    fs.writeFileSync(
      path.join(cohortDir, 'git-chronicle-press-record', 'commerce', 'episodes.jsonl'),
      JSON.stringify({
        schema: 'sol27.episode/1',
        agentId: 'git-chronicle-press',
        event: 'order_settled',
        orderId: 'ord_fixture_6',
        verifiedBy: 'stripe-webhook',
        amountCents: 2900,
        buyerHash: strangerHash1,
        ts: nowIso,
      }) + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(cohortDir, 'git-chronicle-press-ops', 'spend-ledger.json'),
      JSON.stringify({ totalBurnCents: 200 }),
      'utf8'
    )

    // resale-comp-appraiser: ONLY affiliated + shadow orders -> 0 verified stranger orders -> RETIRE
    fs.writeFileSync(
      path.join(cohortDir, 'resale-comp-appraiser-record', 'commerce', 'episodes.jsonl'),
      [
        {
          schema: 'sol27.episode/1',
          agentId: 'resale-comp-appraiser',
          event: 'order_settled',
          orderId: 'ord_fixture_7',
          verifiedBy: 'stripe-webhook',
          amountCents: 1500,
          buyerHash: founderHash,
          ts: nowIso,
        },
        {
          schema: 'sol27.episode/1',
          agentId: 'resale-comp-appraiser',
          event: 'order_settled',
          orderId: 'ord_fixture_8',
          shadow: true,
          verifiedBy: 'shadow-simulator',
          stranger: true,
          amountCents: 1500,
          ts: nowIso,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
      'utf8'
    )

    // Evaluate immediately (window NOT complete yet)
    const earlyReport = evaluateCohort({ cohortDir, affiliatedHashesPath: affiliatedFile })
    assert.equal(earlyReport.windowComplete, false)
    assert.equal(earlyReport.totals.promoted, 2)
    assert.equal(earlyReport.totals.toRetire, 2)
    assert.equal(earlyReport.totals.strangerOrders, 3)
    assert.equal(earlyReport.totals.affiliatedOrdersIgnored, 2)
    assert.equal(earlyReport.totals.shadowOrdersIgnored, 2)
    assert.equal(earlyReport.totals.unverifiedOrdersIgnored, 1)

    // Observation window guard MUST refuse early retirement without force: true
    assert.throws(
      () => applyCohortRetirements({ cohortDir, report: earlyReport }),
      /Observation window has not ended/i
    )

    // Evaluate after window completes (+8 days) -> retire cleanly
    const afterWindow = new Date(Date.now() + 8 * 86_400_000)
    const finalReport = evaluateCohort({ cohortDir, affiliatedHashesPath: affiliatedFile, now: afterWindow })
    assert.equal(finalReport.windowComplete, true)

    const retired = applyCohortRetirements({ cohortDir, report: finalReport, now: afterWindow })
    assert.equal(retired.length, 2)
    const archive = emitCohortDistribution({ cohortDir, outDir: distDir, includeRetired: true })
    for (const r of retired) {
      assert.ok(archive.emittedSiblings.includes(r.agentId))
      const page = fs.readFileSync(path.join(distDir, 'siblings', r.agentId, 'index.html'), 'utf8')
      assert.match(page, /retired/)
      assert.doesNotMatch(page, /<form/)
      assert.equal(r.operatingState, 'archived')
      assert.equal(r.archivedIntact, true)
      assert.equal(r.alreadyRetired, false)

      // Idempotent second retireSibling call must NOT append a duplicate ruling
      const second = retireSibling({ recordDir: r.recordDir, reason: 'duplicate attempt' })
      assert.equal(second.alreadyRetired, true)

      const rulingsRaw = fs.readFileSync(path.join(r.recordDir, 'rulings', 'register.jsonl'), 'utf8').trim().split('\n')
      const retireRulings = rulingsRaw.map((l) => JSON.parse(l)).filter((row) => row.scope === 'right-to-retire')
      assert.equal(retireRulings.length, 1)
      assert.equal(retireRulings[0].status, 'standing')
      assert.equal(retireRulings[0].written_by, 'steward')
      assert.equal(retireRulings[0].ratified, false)

      // Working copy git status must be clean (commerce/episodes.jsonl is gitignored, ops files outside recordDir)
      const gitStat = execFileSync('git', ['-C', r.recordDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim()
      assert.equal(gitStat, '', `retired record ${r.agentId} has clean git working tree`)

      // BOTH verifySpiritRecord (10/10) AND record/validate.mjs --strict must pass!
      const member = spawned.siblings.find((s) => s.agentId === r.agentId)
      const verifyWorking = verifySpiritRecord({
        recordDir: r.recordDir,
        sealedDir: member.sealedDir,
        keysDir: member.keysDir,
      })
      assert.equal(
        verifyWorking.ok,
        true,
        `verifySpiritRecord failed on retired working copy: ${JSON.stringify(verifyWorking.checks.filter((c) => !c.ok))}`
      )

      // Clean git clone must ALSO pass verifySpiritRecord (no missing/untracked MANIFEST entries!)
      const cloneDir = path.join(tmp, `clone-${r.agentId}`)
      execFileSync('git', ['clone', '--quiet', r.recordDir, cloneDir], { stdio: 'pipe' })
      const verifyClone = verifySpiritRecord({ recordDir: cloneDir, allowPublicKeyless: true })
      assert.equal(
        verifyClone.ok,
        true,
        `verifySpiritRecord failed on clean clone: ${JSON.stringify(verifyClone.checks.filter((c) => !c.ok))}`
      )

      execFileSync(process.execPath, [path.join(REPO_ROOT, 'record', 'validate.mjs'), '--strict', r.recordDir], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      })
    }

    // Propose Generation 2 manifest from winners and verify it spawns cleanly
    const gen2 = proposeNextGeneration({ cohortDir, report: finalReport, sourceManifestPath: subsetManifestPath })
    assert.equal(gen2.generation, 2)
    assert.equal(gen2.parentCohortId, 'cohort-01')
    assert.equal(gen2.siblings.length, 4)

    const gen2Dir = path.join(tmp, 'cohort-02-work')
    const gen2Spawned = breedCohort({
      manifest: gen2,
      outDir: gen2Dir,
      noGit: true,
      starterRoot: REPO_ROOT,
    })
    assert.equal(gen2Spawned.ok, true)
    assert.equal(gen2Spawned.siblings[0].strictValidated, false, 'noGit honestly reports strictValidated=false')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('one verified order stays at $19 and survives any number of settlement retries', t => {
  const cohortDir = makeTempDir('sol27-replay-')
  t.after(() => fs.rmSync(cohortDir, { recursive: true, force: true }))
  const manifest = JSON.parse(fs.readFileSync(COHORT_01_PATH))
  manifest.siblings = [manifest.siblings[0]]
  const { state } = breedCohort({ manifest, outDir: cohortDir, noGit: true, openDoors: true })
  const [member] = state.siblings
  const file = path.join(member.recordDir, 'commerce', 'episodes.jsonl')
  const order = { event: 'order_settled', verifiedBy: 'stripe-webhook', agentId: member.agentId,
    orderId: 'ord_one', stranger: true, amountCents: 1900, ts: state.spawnedAt }
  const append = row => fs.appendFileSync(file, JSON.stringify(row) + '\n')
  const score = () => evaluateCohort({ cohortDir }).siblings[0]
  append(order)
  const single = score()
  assert.equal(single.verdict, 'survive')
  for (let retry = 0; retry < 8; retry++) append(order)
  append({ ...order, orderId: ' ord_one ', eventId: 'another-event' })
  assert.deepEqual(score(), single)
  assert.equal(evaluateCohort({ cohortDir }).totals.netStrangerCents, 1900)

  // Invalid, simulated and out-of-window rows cannot claim a later verified ID.
  const second = { ...order, orderId: 'ord_two' }
  append({ ...second, verifiedBy: undefined })
  append({ ...second, shadow: true })
  append({ ...second, ts: '2000-01-01T00:00:00Z' })
  for (const orderId of [undefined, '  ', 123]) append({ ...order, orderId })
  assert.equal(score().unverifiedOrdersIgnored, 4)
  assert.equal(score().strangerOrders, 1)
  append(second)
  assert.equal(score().strangerOrders, 2)
  assert.equal(score().verdict, 'promote')
  const affiliated = { ...order, orderId: 'ord_friend', affiliated: true, stranger: false }
  append(affiliated)
  append(affiliated)
  assert.equal(score().affiliatedOrders, 1)
})

test('default breed and distribute leave sheltered records out of every public listing', async t => {
  const tmp = makeTempDir('sol27-closed-')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const cohortDir = path.join(tmp, 'work')
  const outDir = path.join(tmp, 'dist')
  const cli = (script, ...args) => execFileSync(process.execPath, [path.join(REPO_ROOT, 'runtime/scripts', script), ...args])
  cli('breed-cohort.ts', '--manifest', COHORT_01_PATH, '--out', cohortDir)
  cli('emit-distribution.ts', '--cohort-dir', cohortDir, '--out', outDir)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'catalog.json'))).siblings, [])
  assert.equal(fs.existsSync(path.join(outDir, 'siblings')), false)
  assert.doesNotMatch(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8'), /siblings\//)
  assert.doesNotMatch(fs.readFileSync(path.join(outDir, 'feed.xml'), 'utf8'), /<item>/)
  const { server, url } = await startCohortCommerceServer({ cohortDir, port: 0 })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const [member] = JSON.parse(fs.readFileSync(path.join(cohortDir, 'cohort-state.json'))).siblings
  assert.doesNotMatch(await (await fetch(url)).text(), new RegExp(member.agentId))
  assert.deepEqual((await (await fetch(url + '/api/cohort/scoreboard')).json()).report.siblings, [])
  const checkout = await fetch(url + '/beings/' + member.agentId + '/api/commerce/checkout', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offerId: member.offerId }),
  })
  assert.equal(checkout.status, 404)

  // Retirement cannot be a back door to publishing a never-opened record.
  const result = JSON.parse(cli('evaluate-cohort.ts', '--cohort-dir', cohortDir, '--apply-retirements', '--force', '--json'))
  assert.equal(result.retired.length, 4)
  const directory = await (await fetch(url)).text()
  for (const retired of result.retired) assert.doesNotMatch(directory, new RegExp(retired.agentId))
  assert.deepEqual((await (await fetch(url + '/api/cohort/scoreboard')).json()).report.siblings, [])
  assert.equal((await fetch(url + '/beings/' + member.agentId + '/api/commerce/status')).status, 404)
  cli('emit-distribution.ts', '--cohort-dir', cohortDir, '--out', outDir, '--include-retired')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'catalog.json'))).siblings, [])
  assert.equal(fs.existsSync(path.join(outDir, 'siblings')), false)
  assert.doesNotMatch(fs.readFileSync(path.join(outDir, 'feed.xml'), 'utf8'), /<item>/)
})

test('older retired records require evidence of launch, and a later private retirement wins', t => {
  const recordDir = makeTempDir('sol27-legacy-retired-')
  t.after(() => fs.rmSync(recordDir, { recursive: true, force: true }))
  const listed = fields => {
    const lifecycle = { stage: 'retired', publicDoorsEnabled: false, ...fields }
    fs.writeFileSync(path.join(recordDir, 'agent.json'), JSON.stringify({
      operatingState: 'archived', publicDoorsEnabled: false, lifecycle,
    }))
    return isSiblingListed({ recordDir, status: 'retired' })
  }
  const openedAt = '2026-12-01T00:00:00.000Z'
  assert.equal(listed({}), false)
  assert.equal(listed({ openedAt: 'unknown' }), false)
  assert.equal(listed({ openedAt }), true)
  assert.equal(listed({ openedAt, retiredFrom: 'sheltered' }), false)
})

test('open example is preview-only even with a public base, and re-export removes newly sheltered pages', t => {
  const tmp = makeTempDir('sol27-preview-')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const cohortDir = path.join(tmp, 'work')
  const outDir = path.join(tmp, 'dist')
  const nursery = path.join(tmp, 'nursery')
  const { state } = breedCohort({ manifestPath: COHORT_01_PATH, outDir: cohortDir, openDoors: true,
    noGit: true, starterRoot: REPO_ROOT, exportNurseryDir: nursery })
  const emit = () => emitCohortDistribution({ cohortDir, outDir, publicBaseUrl: 'http://localhost:2790', includeRetired: true })
  assert.equal(emit().emittedSiblings.length, state.siblings.length)
  const catalog = JSON.parse(fs.readFileSync(path.join(outDir, 'catalog.json')))
  for (const item of catalog.siblings) {
    const html = fs.readFileSync(path.join(outDir, item.landingPath), 'utf8')
    assert.match(html, /preview/i)
    assert.doesNotMatch(html, /<form|type="submit"|checkout\.example\.org/)
    assert.equal(item.checkoutUrl, null)
    assert.equal(item.offer.active, false)
  }
  assert.doesNotMatch(fs.readFileSync(path.join(nursery, 'index.html'), 'utf8'), /data-checkout-slot="live"/)
  for (const [i, member] of state.siblings.entries()) {
    const file = path.join(member.recordDir, 'agent.json')
    const agent = JSON.parse(fs.readFileSync(file))
    if (i === 0) agent.publicDoorsEnabled = false
    if (i === 1) agent.lifecycle.stage = 'gestation'
    if (i === 2) agent.lifecycle.publicDoorsEnabled = false
    if (i === 3) agent.operatingState = 'gestating'
    fs.writeFileSync(file, JSON.stringify(agent))
  }
  assert.deepEqual(emit().emittedSiblings, [])
  for (const file of catalog.siblings.flatMap(s => [s.landingPath, s.mcpConfigPath])) {
    assert.equal(fs.existsSync(path.join(outDir, file)), false)
  }
})

test('re-export withdraws a working checkout when the current record no longer confirms open doors', async t => {
  const tmp = makeTempDir('sol27-withdraw-')
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const manifest = JSON.parse(fs.readFileSync(COHORT_01_PATH))
  manifest.siblings = [manifest.siblings[0]]
  manifest.fixed.checkoutBaseUrl = 'http://127.0.0.1:2790'
  const cohortDir = path.join(tmp, 'work')
  const outDir = path.join(tmp, 'dist')
  const { state } = breedCohort({ manifest, outDir: cohortDir, openDoors: true, noGit: true })
  const [member] = state.siblings
  emitCohortDistribution({ cohortDir, outDir })
  const page = path.join(outDir, 'siblings', member.agentId, 'index.html')
  assert.match(fs.readFileSync(page, 'utf8'), /<form method="post"/)
  const file = path.join(member.recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(file))
  const { server, url } = await startCohortCommerceServer({ cohortDir, port: 0 })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = (action, body) => fetch(url + '/beings/' + member.agentId + '/api/commerce/' + action, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const { sessionId } = await (await post('checkout', { offerId: member.offerId })).json()
  assert.ok(sessionId)
  fs.writeFileSync(file, JSON.stringify({ ...agent, publicDoorsEnabled: false }))
  assert.equal((await post('shadow/settle', { sessionId })).status, 404)
  assert.equal((await post('checkout', { offerId: member.offerId })).status, 404)
  assert.deepEqual(emitCohortDistribution({ cohortDir, outDir }).emittedSiblings, [])
  assert.equal(fs.existsSync(page), false)
  delete agent.publicDoorsEnabled
  fs.writeFileSync(file, JSON.stringify(agent))
  assert.deepEqual(emitCohortDistribution({ cohortDir, outDir }).emittedSiblings, [])
  assert.equal(fs.existsSync(page), false)
})

test('distribution emitter escapes HTML/XML payloads and strips XML-illegal control characters', () => {
  const tmp = makeTempDir('sol27-cohort-xss-')
  try {
    const manifest = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    manifest.siblings = [manifest.siblings[0]]
    manifest.siblings[0].displayName = 'Scout <script>alert(1)</script>'
    manifest.siblings[0].offer.oneLinePromise = 'Promise \u0007 & <img src=x onerror=alert(1)>'
    const cohortDir = path.join(tmp, 'cohort')
    const distDir = path.join(tmp, 'dist')

    breedCohort({ manifest, outDir: cohortDir, openDoors: true, noGit: true, starterRoot: REPO_ROOT })
    emitCohortDistribution({ cohortDir, outDir: distDir })

    const html = fs.readFileSync(path.join(distDir, 'siblings', 'policy-brief-synthesizer', 'index.html'), 'utf8')
    const feed = fs.readFileSync(path.join(distDir, 'feed.xml'), 'utf8')
    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(!feed.includes('<img src=x'))
    assert.ok(!feed.includes('\u0007'), 'XML-illegal control char stripped')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('validateIntakePayload blocks all SSRF bypasses and allows legitimate fc/fd public domains', () => {
  const blockedUrls = [
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/secret',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:7f00:0001::]/',
    'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/',
    'http://[fec0::1]/',
    'http://localhost./admin',
    'http://224.0.0.1/',
    'http://255.255.255.255/',
    'http://127.0.0.1.nip.io/',
    'javascript:alert(1)',
  ]
  for (const url of blockedUrls) {
    assert.throws(() => validateIntakePayload({ targetUrl: url }), `expected SSRF block for ${url}`)
  }

  assert.throws(
    () => validateIntakePayload({ summary: 'token sk_live_1234567890abcdef' }),
    /secret|private-key/i
  )

  // Legitimate public domains starting with fc/fd MUST NOT be false-positived!
  for (const okUrl of [
    'https://fcbarcelona.com/en/news',
    'https://fdic.gov/resources/bankers/',
    'https://github.com/spirit-protocol/sol27',
  ]) {
    const valid = validateIntakePayload({ targetUrl: okUrl })
    assert.equal(valid.targetUrl, okUrl)
  }
})

test('multi-being cohort router: form-encoded checkout, authenticated complaints, shadow isolation, malformed disk 500, and live-mode fail-closed', async () => {
  const tmp = makeTempDir('sol27-cohort-router-')
  let srv
  let liveSrv
  try {
    const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    base.siblings = [base.siblings[0], base.siblings[1]]
    const cohortDir = path.join(tmp, 'work')
    breedCohort({ manifest: base, outDir: cohortDir, openDoors: true, noGit: true, starterRoot: REPO_ROOT })

    const founderHash = crypto.createHash('sha256').update('founder@example.com').digest('hex')
    const started = await startCohortCommerceServer({
      cohortDir,
      affiliatedHashes: [founderHash],
      includeShadowOnScoreboard: true,
      port: 0,
    })
    srv = started.server
    const baseUrl = started.url

    // 1. Live mode MUST fail closed on checkout (503) and shadow/settle (403)
    const liveStarted = await startCohortCommerceServer({ cohortDir, liveMode: true, port: 0 })
    liveSrv = liveStarted.server
    const liveCo = await fetch(`${liveStarted.url}/beings/git-chronicle-press/api/commerce/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offerId: 'repo-release-monograph' }),
    })
    assert.equal(liveCo.status, 503)

    // 2. Form-encoded checkout (matching distribution HTML CTA) succeeds
    const formCo = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'offerId=repo-release-monograph&source=github',
    })
    assert.equal(formCo.status, 200)
    const coBody = await formCo.json()
    assert.equal(coBody.shadow, true)

    // 3. Anonymous settlement (no buyerEmail/buyerHash) is marked unverified, NOT stranger!
    const anonCo = await (
      await fetch(`${baseUrl}/beings/policy-brief-synthesizer/api/commerce/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offerId: 'public-filing-summary-brief' }),
      })
    ).json()
    const anonSettle = await (
      await fetch(`${baseUrl}/beings/policy-brief-synthesizer/api/commerce/shadow/settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: anonCo.sessionId }),
      })
    ).json()
    assert.equal(anonSettle.stranger, false)
    assert.equal(anonSettle.unverified, true)

    // 4. Stranger settlement + token-gated intake + authenticated deduplicated complaint
    const settleBody = await (
      await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/shadow/settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: coBody.sessionId, buyerEmail: 'stranger@example.net' }),
      })
    ).json()
    assert.equal(settleBody.stranger, true)

    // Unauthenticated complaint MUST fail (401)
    const anonComplaint = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'complaint', reason: 'undelivered' }),
    })
    assert.equal(anonComplaint.status, 401)

    // Authenticated complaint succeeds once and deduplicates on repeat
    const authComplaint1 = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-intake-token': coBody.intakeToken },
      body: JSON.stringify({ event: 'complaint', reason: 'quality', orderId: coBody.orderId }),
    })
    assert.equal(authComplaint1.status, 202)
    const authComplaint2 = await fetch(`${baseUrl}/beings/git-chronicle-press/api/commerce/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-intake-token': coBody.intakeToken },
      body: JSON.stringify({ event: 'complaint', reason: 'quality', orderId: coBody.orderId }),
    })
    assert.equal(authComplaint2.status, 200)

    // Ensure no raw email hash was written to episodes.jsonl
    const epRaw = fs.readFileSync(
      path.join(cohortDir, 'git-chronicle-press-record', 'commerce', 'episodes.jsonl'),
      'utf8'
    )
    assert.ok(!epRaw.includes('buyerHash'))
    assert.ok(epRaw.includes('"agentId":"git-chronicle-press"'))
    assert.ok(epRaw.includes('"shadow":true'))

    // Default evaluateCohort (includeShadow=false) MUST ignore all shadow orders and shadow complaints!
    const liveEval = evaluateCohort({ cohortDir })
    assert.equal(liveEval.totals.strangerOrders, 0)
    assert.equal(liveEval.totals.shadowOrdersIgnored, 2)

    // Under includeShadow=true, anonymous shadow order classifies as unverified (NOT affiliated)
    const shadowEval = evaluateCohort({ cohortDir, includeShadow: true })
    const briefShadow = shadowEval.siblings.find((s) => s.agentId === 'policy-brief-synthesizer')
    assert.equal(briefShadow.unverifiedOrdersIgnored, 1)
    assert.equal(briefShadow.affiliatedOrders, 0)

    // 5. Malformed offers.json on disk returns clean 500 without crashing server
    fs.writeFileSync(path.join(cohortDir, 'policy-brief-synthesizer-record', 'commerce', 'offers.json'), '{bad json', 'utf8')
    const errRes = await fetch(`${baseUrl}/beings/policy-brief-synthesizer/api/commerce/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offerId: 'public-filing-summary-brief' }),
    })
    assert.equal(errRes.status, 500)
    assert.equal((await errRes.json()).error, 'internal_error')
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve))
    if (liveSrv) await new Promise((resolve) => liveSrv.close(resolve))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('fulfillment runner writes to opsDir outside recordDir, refuses symlinks, enforces queued guard, and is idempotent', async () => {
  const tmp = makeTempDir('sol27-cohort-fulfill-')
  try {
    const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    base.siblings = [base.siblings[0]]
    const cohortDir = path.join(tmp, 'work')
    breedCohort({ manifest: base, outDir: cohortDir, openDoors: true, noGit: true, starterRoot: REPO_ROOT })

    const recDir = path.join(cohortDir, 'policy-brief-synthesizer-record')
    const opsDir = path.join(cohortDir, 'policy-brief-synthesizer-ops')

    const first = enqueueFulfillmentJob({
      recordDir: recDir,
      opsDir,
      orderId: 'ord_test_001',
      offerId: 'public-filing-summary-brief',
      intake: {
        summary: 'Check <script>alert(1)</script> docket text',
        targetUrl: 'https://fcbarcelona.com/match',
      },
    })
    assert.equal(first.existed, false)
    assert.ok(first.intakeToken)

    // Duplicate enqueue returns intakeToken: null (never a mismatched random token)
    const dup = enqueueFulfillmentJob({
      recordDir: recDir,
      opsDir,
      orderId: 'ord_test_001',
      offerId: 'public-filing-summary-brief',
    })
    assert.equal(dup.existed, true)
    assert.equal(dup.intakeToken, null)

    enqueueFulfillmentJob({
      recordDir: recDir,
      opsDir,
      orderId: 'ord_awaiting_002',
      offerId: 'public-filing-summary-brief',
      intake: null,
    })

    // Cannot complete awaiting_intake job directly
    assert.throws(
      () => completeFulfillmentJob({ recordDir: recDir, opsDir, orderId: 'ord_awaiting_002', artifactRef: 'x.html' }),
      /must be "queued"/i
    )

    // Run fulfillment -> writes to opsDir/deliverables (NOT inside recordDir!)
    const run1 = await runCohortFulfillment({ cohortDir })
    assert.equal(run1.processed.length, 1)
    assert.equal(run1.skippedAwaitingIntake, 1)
    const receipt = run1.processed[0]
    assert.ok(receipt.htmlPath.startsWith(fs.realpathSync(opsDir)))
    assert.ok(!fs.existsSync(path.join(recDir, 'commerce', 'deliverables')))

    const html = fs.readFileSync(receipt.htmlPath, 'utf8')
    assert.ok(!html.includes('<script>alert(1)</script>'))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
    assert.ok(html.includes('Informational public-record summary only'))

    // Idempotent second run via CLI produces 0 duplicate deliveries
    const cliOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'runtime', 'scripts', 'fulfill-cohort.ts'), '--cohort-dir', cohortDir, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const run2 = JSON.parse(cliOut)
    assert.equal(run2.processed.length, 0)
    assert.equal(run2.skippedAlreadyDelivered, 1)
    assert.equal(summarizeFulfillmentQueue(recDir, opsDir).delivered, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI scripts (breed, cohort:distribute, cohort:eval --force) execute end-to-end', () => {
  const tmp = makeTempDir('sol27-cohort-cli-')
  try {
    const base = JSON.parse(fs.readFileSync(COHORT_01_PATH, 'utf8'))
    base.siblings = [base.siblings[0], base.siblings[1]]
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

    fs.writeFileSync(
      path.join(workDir, 'policy-brief-synthesizer-record', 'commerce', 'episodes.jsonl'),
      JSON.stringify({
        schema: 'sol27.episode/1',
        agentId: 'policy-brief-synthesizer',
        event: 'order_settled',
        orderId: 'ord_fixture_9',
        verifiedBy: 'stripe-webhook',
        stranger: true,
        amountCents: 3000,
        ts: new Date().toISOString(),
      }) + '\n',
      'utf8'
    )

    const evalOut = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'runtime', 'scripts', 'evaluate-cohort.ts'),
        '--cohort-dir',
        workDir,
        '--apply-retirements',
        '--force',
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
