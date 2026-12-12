import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { aggregateEpisodeLog, deriveBeingState, exportNursery } from '../tools/export-nursery.mjs'
import { validateRecordDir } from '../record/validate.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const NURSERY_FIXTURES = join(ROOT, 'test', 'fixtures', 'nursery')

test('nursery fixtures: all 4 synthetic records pass strict validate.mjs', () => {
  for (const slug of ['cedar-brief', 'loam-ledger', 'kestrel-index', 'slate-archive']) {
    const dir = join(NURSERY_FIXTURES, slug)
    const out = execFileSync(process.execPath, [join(ROOT, 'record', 'validate.mjs'), '--strict', dir], {
      encoding: 'utf8',
    })
    assert.match(out, /PASS/i, `${slug} must pass strict validation`)
  }
})

test('commerce/offers.json validation rejects secrets, duplicate offerIds, and missing required fields', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-offers-val-'))
  try {
    const recDir = join(tmp, 'cedar-brief')
    cpSync(join(NURSERY_FIXTURES, 'cedar-brief'), recDir, { recursive: true })

    // 1. Secret pattern must be rejected (built from parts so secret scanners do not flag test fixtures)
    const badSecret = JSON.parse(readFileSync(join(recDir, 'commerce', 'offers.json'), 'utf8'))
    const fakeToken = ['sk', 'live', '1234567890abcdef'].join('_')
    badSecret.offers[0].deliveryPromise = `Uses ${fakeToken} internally`
    writeFileSync(join(recDir, 'commerce', 'offers.json'), JSON.stringify(badSecret, null, 2))
    const r1 = validateRecordDir(recDir)
    assert.equal(r1.ok, false)
    assert.ok(r1.errors.some((e) => /secret|credential/i.test(e)))

    // 2. Duplicate offerId must be rejected
    const orig = JSON.parse(readFileSync(join(NURSERY_FIXTURES, 'cedar-brief', 'commerce', 'offers.json'), 'utf8'))
    orig.offers.push({ ...orig.offers[0] })
    writeFileSync(join(recDir, 'commerce', 'offers.json'), JSON.stringify(orig, null, 2))
    const r2 = validateRecordDir(recDir)
    assert.equal(r2.ok, false)
    assert.ok(r2.errors.some((e) => /duplicate offerId/i.test(e)))

    // 3. Missing required refundTerms must be rejected
    const missingField = JSON.parse(readFileSync(join(NURSERY_FIXTURES, 'cedar-brief', 'commerce', 'offers.json'), 'utf8'))
    delete missingField.offers[0].refundTerms
    writeFileSync(join(recDir, 'commerce', 'offers.json'), JSON.stringify(missingField, null, 2))
    const r3 = validateRecordDir(recDir)
    assert.equal(r3.ok, false)
    assert.ok(r3.errors.some((e) => /refundTerms/i.test(e)))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('nursery export refuses sheltered beings by default and writes nothing', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-nursery-refuse-'))
  try {
    const outDir = join(tmp, 'out')
    await assert.rejects(
      () => exportNursery({ recordsDir: NURSERY_FIXTURES, outDir, allowGestationPreview: false }),
      /sheltered gestation/i,
    )
    assert.equal(existsSync(outDir), false, 'refused nursery export must write no files')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('nursery export builds index, 4 rooms, checkout slots, gestation preview guards, and counts-only scoreboard without leaking content', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-nursery-ok-'))
  try {
    const outDir = join(tmp, 'nursery-dist')
    const res = await exportNursery({
      recordsDir: NURSERY_FIXTURES,
      outDir,
      checkoutBaseUrl: 'https://checkout.example.test',
      allowGestationPreview: true,
    })

    assert.equal(res.isPreview, true)
    assert.equal(res.beings.length, 4)

    const states = Object.fromEntries(res.beings.map((b) => [b.agentId, b.state]))
    assert.deepEqual(states, {
      'cedar-brief': 'conceived',
      'kestrel-index': 'born',
      'loam-ledger': 'conceived',
      'slate-archive': 'retired',
    })

    // Preview safety files must be emitted
    assert.equal(existsSync(join(outDir, 'GESTATION-PREVIEW.json')), true)
    assert.match(readFileSync(join(outDir, 'robots.txt'), 'utf8'), /Disallow: \//)
    assert.match(readFileSync(join(outDir, '_headers'), 'utf8'), /noindex, nofollow/)

    // Index and all 4 room pages exist
    const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8')
    assert.match(indexHtml, /noindex, nofollow/)
    assert.match(indexHtml, /Cedar Brief/)
    assert.match(indexHtml, /Daily Municipal Zoning Digest/)
    // Conceived being must stay preview-only even when checkoutBaseUrl is set
    assert.match(indexHtml, /data-checkout-slot="preview"[^>]*data-agent-id="cedar-brief"/)
    // Born being gets the live checkout link
    assert.match(indexHtml, /data-checkout-slot="live"[^>]*data-agent-id="kestrel-index"[^>]*href="https:\/\/checkout\.example\.test\/api\/commerce\/checkout\?agentId=kestrel-index&amp;offerId=gtfs-weekly-diff"/)
    assert.match(indexHtml, /data-checkout-slot="closed"[^>]*data-agent-id="slate-archive"/)

    for (const slug of ['cedar-brief', 'loam-ledger', 'kestrel-index', 'slate-archive']) {
      const roomPath = join(outDir, 'rooms', slug, 'index.html')
      assert.equal(existsSync(roomPath), true, `room page must exist for ${slug}`)
    }

    // Scoreboard counts match sol27.episode/1 fixtures (stranger vs affiliated separated)
    const sb = JSON.parse(readFileSync(join(outDir, 'api', 'scoreboard.json'), 'utf8'))
    assert.equal(sb.schema, 'sol27.scoreboard/1')
    assert.equal(sb.countsOnly, true)
    assert.equal(sb.byAgent['cedar-brief'].visits, 1)
    assert.equal(sb.byAgent['cedar-brief'].offerViewed, 1)
    assert.equal(sb.byAgent['cedar-brief'].checkoutStarted, 1)
    assert.equal(sb.byAgent['cedar-brief'].orderSettled, 2)
    assert.equal(sb.byAgent['cedar-brief'].strangerOrderSettled, 1)
    assert.equal(sb.byAgent['cedar-brief'].affiliatedOrderSettled, 1)
    assert.equal(sb.byAgent['kestrel-index'].strangerOrderSettled, 2)
    assert.equal(sb.totals.visits, 5)
    assert.equal(sb.totals.checkoutStarted, 3)
    assert.equal(sb.totals.strangerOrderSettled, 3)

    // Zero conversation content or buyer hashes leaked into any exported file
    const joinedExports = [
      indexHtml,
      readFileSync(join(outDir, 'rooms', 'cedar-brief', 'index.html'), 'utf8'),
      readFileSync(join(outDir, 'api', 'nursery.json'), 'utf8'),
      readFileSync(join(outDir, 'api', 'scoreboard.json'), 'utf8'),
    ].join('\n')
    assert.doesNotMatch(joinedExports, /SECRET_SHOULD_NOT_APPEAR_IN_SCOREBOARD/)
    assert.doesNotMatch(joinedExports, /aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('deriveBeingState and aggregateEpisodeLog handle retired, born, conceived, and counts-only aggregation', () => {
  assert.equal(deriveBeingState({ operatingState: 'retired' }), 'retired')
  assert.equal(deriveBeingState({ publicDoorsEnabled: false }), 'conceived')
  assert.equal(deriveBeingState({ operatingState: 'live', publicDoorsEnabled: true }), 'born')

  const sb = aggregateEpisodeLog([
    { agentId: 'a', event: 'visit', stranger: true },
    { agentId: 'a', event: 'order_settled', stranger: true, content: { prompt: 'ignored' } },
  ], ['a', 'b'])
  assert.equal(sb.byAgent.a.visits, 1)
  assert.equal(sb.byAgent.a.strangerOrderSettled, 1)
  assert.equal(sb.byAgent.b.visits, 0)
  assert.equal(JSON.stringify(sb).includes('ignored'), false)
})

test('nursery hardening: path traversal, duplicate agentId, script-injection URLs, scoreboard isolation, non-destructive --out, malformed offers, and symlinks', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sol27-nursery-hardening-'))
  try {
    // 1. Path traversal agentId refused
    const badIdDir = join(tmp, 'bad-id-rec')
    cpSync(join(NURSERY_FIXTURES, 'kestrel-index'), badIdDir, { recursive: true })
    const badAgent = JSON.parse(readFileSync(join(badIdDir, 'agent.json'), 'utf8'))
    badAgent.agentId = '../../escaped'
    writeFileSync(join(badIdDir, 'agent.json'), JSON.stringify(badAgent, null, 2))
    await assert.rejects(
      () => exportNursery({ recordDirs: [badIdDir], outDir: join(tmp, 'out-bad-id') }),
      /Invalid agentId/i,
    )

    // 1b. Duplicate agentId refused
    const dupA = join(tmp, 'dup-a')
    const dupB = join(tmp, 'dup-b')
    cpSync(join(NURSERY_FIXTURES, 'kestrel-index'), dupA, { recursive: true })
    cpSync(join(NURSERY_FIXTURES, 'kestrel-index'), dupB, { recursive: true })
    await assert.rejects(
      () => exportNursery({ recordDirs: [dupA, dupB], outDir: join(tmp, 'out-dup') }),
      /Duplicate agentId/i,
    )

    // 2. Script injection via --checkout-base refused; javascript: checkoutBaseUrl & // checkoutPath in offers.json blocked
    await assert.rejects(
      () => exportNursery({
        recordDirs: [join(NURSERY_FIXTURES, 'kestrel-index')],
        outDir: join(tmp, 'out-js-base'),
        checkoutBaseUrl: 'javascript:alert(1)//',
      }),
      /Invalid checkoutBaseUrl/i,
    )
    const xssRec = join(tmp, 'xss-rec')
    cpSync(join(NURSERY_FIXTURES, 'kestrel-index'), xssRec, { recursive: true })
    const xssOffers = JSON.parse(readFileSync(join(xssRec, 'commerce', 'offers.json'), 'utf8'))
    xssOffers.checkoutBaseUrl = 'javascript:alert(document.domain)//'
    xssOffers.offers[0].checkoutPath = '//evil.example/steal'
    writeFileSync(join(xssRec, 'commerce', 'offers.json'), JSON.stringify(xssOffers, null, 2))
    const xssOut = join(tmp, 'out-xss')
    await exportNursery({ recordDirs: [xssRec], outDir: xssOut })
    const xssHtml = readFileSync(join(xssOut, 'index.html'), 'utf8')
    assert.doesNotMatch(xssHtml, /javascript:|evil\.example/i)

    // 3. Scoreboard drops unexported/sheltered beings from byAgent and totals
    const isolatedSb = aggregateEpisodeLog([
      { agentId: 'kestrel-index', event: 'visit', stranger: true },
      { agentId: 'secret-sheltered-being', event: 'visit', stranger: true },
      { agentId: 'secret-sheltered-being', event: 'order_settled', stranger: true },
    ], ['kestrel-index'])
    assert.equal(isolatedSb.byAgent['secret-sheltered-being'], undefined)
    assert.equal(isolatedSb.totals.visits, 1)
    assert.equal(isolatedSb.totals.strangerOrderSettled, 0)

    // 4. --out does not delete pre-existing unrelated files by default; clean:true refuses non-nursery folder
    const existingOut = join(tmp, 'existing-dir')
    mkdirSync(existingOut, { recursive: true })
    writeFileSync(join(existingOut, 'keep-me.txt'), 'unrelated')
    await assert.rejects(
      () => exportNursery({
        recordDirs: [join(NURSERY_FIXTURES, 'kestrel-index')],
        outDir: existingOut,
        clean: true,
      }),
      /Refusing to clean/i,
    )
    await exportNursery({
      recordDirs: [join(NURSERY_FIXTURES, 'kestrel-index')],
      outDir: existingOut,
    })
    assert.equal(existsSync(join(existingOut, 'keep-me.txt')), true, 'default clean=false must preserve existing unrelated files')

    // 5. Malformed offers ([null] and non-integer priceCents) do not crash and are skipped
    const badOffersRec = join(tmp, 'bad-offers-rec')
    cpSync(join(NURSERY_FIXTURES, 'kestrel-index'), badOffersRec, { recursive: true })
    writeFileSync(
      join(badOffersRec, 'commerce', 'offers.json'),
      JSON.stringify({
        schemaVersion: 'sol27.commerce-offers/v1',
        offers: [null, { offerId: 'bad-price', title: 'Bad', oneLinePromise: 'x', priceCents: 'oops', currency: 'usd', fulfilmentType: 'x', deliveryPromise: 'x', refundTerms: 'x' }],
      }),
    )
    const badOffersRes = await exportNursery({
      recordDirs: [badOffersRec],
      outDir: join(tmp, 'out-bad-offers'),
    })
    assert.equal(badOffersRes.beings[0].offers.length, 0)

    // 6. Symlinked record directory refused
    const symDir = join(tmp, 'symlinked-rec')
    symlinkSync(join(NURSERY_FIXTURES, 'kestrel-index'), symDir)
    await assert.rejects(
      () => exportNursery({ recordDirs: [symDir], outDir: join(tmp, 'out-sym') }),
      /Refusing symlinked/i,
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
