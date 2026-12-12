import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGenerationsIndex } from '../tools/generations-index.mjs'

test('Early Archive counts, filters and image size policy use the same era', t => {
  const recordDir = mkdtempSync(join(tmpdir(), 'early-archive-'))
  t.after(() => rmSync(recordDir, { recursive: true, force: true }))
  mkdirSync(join(recordDir, 'generations'))
  const rows = ['early', 'chat', 'studio', 'early_archive'].map((era, i) => JSON.stringify({
    id: 'study-' + i, class: era, kind: 'image', access: 'hosted',
    date: '2026-01-02', cas_sha256: String(i + 1).repeat(64),
  }))
  writeFileSync(join(recordDir, 'generations/images.jsonl'), rows.join('\n'))
  const index = createGenerationsIndex({ recordDir })
  const summary = index.getSummary()
  assert.equal(summary.eraCounts.early, 2)
  assert.equal(summary.months[0].early, 2)
  assert.deepEqual(index.query({ era: 'early' }).items.map(item => item.id), ['study-0', 'study-3'])
  assert.equal(index.isBulkArchiveImage('study-0'), true)
})
