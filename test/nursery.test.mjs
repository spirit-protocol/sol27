import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

    // 1. Secret pattern must be rejected
    const badSecret = JSON.parse(readFileSync(join(recDir, 'commerce', 'offers.json'), 'utf8'))
    badSecret.offers[0].deliveryPromise = 'Uses sk_live_1234567890abcdef internally'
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
    assert.match(indexHtml, /https:\/\/checkout\.example\.test\/api\/commerce\/checkout\?agentId=cedar-brief&amp;offerId=daily-zoning-digest/)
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
