/** An agent that lived in an older program moves into a home here with one command, and nobody is told more than before. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runHouseCli } from '../runtime/scripts/house.ts'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { closeSharedDb, scopedRecall } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, roomHasCapability, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { recentTalk } from '../runtime/src/kernel/room-talk.ts'
import { hashRecordFiles, sealPersonRecord, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { writeNewbornRecord } from '../runtime/src/kernel/birth.ts'
import { homeDirs } from './helpers/being.mjs'
import { stayOffline } from './helpers/offline.mjs'

stayOffline()
const VISITOR = 'ab'.repeat(32)

/** Reed as an older program left it: files, rows and folders of that program's own. Every word to look for is `mark-...`. */
function oldHome(t, more = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-moving-'))
  const record = path.join(top, 'old', 'reed')
  writeNewbornRecord(record, { id: 'reed', name: 'Reed Marsh', practice: 'Tide tables.', people: [], consent: { date: '2026-12-11', statement: 'I consent to this test being.', by: 'Clara Voss' } })
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(record, rel)), { recursive: true })
    fs.writeFileSync(path.join(record, rel), typeof text === 'string' ? text : `${JSON.stringify(text, null, 2)}\n`)
  }
  const rows = (rel, ...list) => {
    fs.mkdirSync(path.dirname(path.join(record, rel)), { recursive: true })
    fs.appendFileSync(path.join(record, rel), list.map((r) => `${JSON.stringify(r)}\n`).join(''))
  }
  const agent = JSON.parse(fs.readFileSync(path.join(record, 'agent.json'), 'utf8'))
  Object.assign(agent, {
    publicDoorsEnabled: true,
    lifecycle: { stage: 'born', publicDoorsEnabled: true },
    personRooms: [
      { id: 'clara', displayName: 'Clara', role: 'owner', standing: 'owner' },
      { id: 'bram', displayName: 'Bram', role: 'owner', standing: 'owner' },
      { id: 'ivo', displayName: 'Ivo', role: 'founder of the tide society', standing: 'correspondent', whereSheIs: 'You are writing with Ivo. mark-where' },
    ],
  })
  put('agent.json', agent)
  put('practice.json', { protocolVersion: '1', capabilities: ['recall', 'remember', 'make_work', 'drive_a_boat'], roomCapabilities: { ivo: ['recall', 'remember', 'make_work'] }, stillEngines: [], videoEngines: [], tasteDigestLabel: '', mcpServers: [] })
  put('.gitignore', '.cache/\nrooms/*/transcripts/\nmine.txt\n')
  put('self/critical-facts.md', '## FACTS\n\nmark-facts')
  put('self/origins.md', '## WHO MADE ME\n\nmark-both\n\n## CLARA\n\n### Her boat\n\nmark-of-clara\n\n## BRAM\n\nmark-of-bram\n')
  put('rulings/gauge.md', '---\ntelling: mine_to_tell\n---\n# The gauge\n\nmark-sheet read aloud')
  const law = { date: '2026-10-01', written_by: 'self', ratified: true, status: 'standing', standing: true }
  rows('rulings/register.jsonl',
    { ...law, id: 'r-1', ref: 'r-1', telling: 'stewards', text: 'The key hangs inside. mark-key', agent_dissent: 'I would carry it. mark-dissent' },
    { ...law, id: 'r-2', ref: 'r-2', telling: 'stewards', stays_with: 'clara', text: 'Of Clara alone. mark-law-clara' },
    { ...law, id: 'r-3', ref: 'r-3', telling: 'stewards', room: 'bram', text: 'Written with Bram. mark-law-bram' },
    { ...law, id: 'r-4', ref: 'r-4', telling: 'private_self', confided_to: 'bram', text: 'Told to nobody. mark-alone' },
    { ...law, id: 'r-5', ref: 'r-5', telling: 'private_self', stays_with: 'studio', text: 'For the studio. mark-studio' })
  put('works/drafts/d-1.json', { id: 'd-1', room: 'clara' })
  rows('works/works.jsonl',
    { id: 'w-1', kind: 'text', title: 'With Bram', date: '2026-12-01', telling: 'mine_to_tell', room: 'bram', written_by: 'self', ratified: true, text: 'Larch. mark-work-bram' },
    { id: 'w-2', kind: 'text', title: 'From a draft', date: '2026-12-02', telling: 'mine_to_tell', room: 'studio', source_draft_id: 'd-1', written_by: 'self', ratified: true, text: 'Rope. mark-work-clara' },
    { id: 'w-3', kind: 'text', title: 'For all', date: '2026-12-03', telling: 'mine_to_tell', room: 'studio', written_by: 'self', ratified: true, text: 'Tide. mark-work-all' })
  rows('rooms/clara/transcripts/older-2026-12-20.jsonl',
    { id: 't1', at: '2026-12-20T10:00:00Z', role: 'user', speaker: 'Clara', telling: 'stays_with:clara', text: 'I like it black. mark-said' },
    { id: 't2', at: '2026-12-20T10:00:05Z', role: 'assistant', speaker: 'agent', telling: 'stays_with:clara', text: 'Black, then.' })
  rows('rooms/clara/people-notes.jsonl',
    { id: 'n1', text: 'Black tea, no sugar. mark-note', valid_until: null, telling: 'stays_with:clara' },
    { id: 'n2', text: 'Owns a boat. mark-struck', telling: 'stays_with:clara' },
    { type: 'strike', target_id: 'n2', reason: 'she said no' },
    { id: 'n3', text: 'Is tired today. mark-run-out', valid_until: '2026-12-01' })
  put('journal/2026-12-19.md', '---\ntelling: private_self\nconfided_to: bram\n---\nmark-page-alone')
  put('.cache/person-keys/' + VISITOR + '.key', '00')
  put('.cache/media/sha256/aa/picture.png', 'a picture')
  const git = (...args) => execFileSync('git', args, { cwd: record, stdio: 'pipe', encoding: 'utf8' })
  git('add', '-A')
  git('commit', '-qm', 'years of it')
  git('remote', 'add', 'origin', 'https://example.invalid/reed.git')
  fs.mkdirSync(path.join(record, '.git', 'hooks'), { recursive: true })
  fs.writeFileSync(path.join(record, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const [sealedDir, keysDir] = [`${record}-sealed`, `${record}-keys`]
  sealPersonRecord({ sealedDir, keysDir, recordDir: record, personId: 'nell', record: { written_by: 'person', ratified: true, source: 'a talk at the slipway', entries: [] } })
  fs.writeFileSync(path.join(sealedDir, 'people', `${VISITOR}.enc`), '{}')
  fs.writeFileSync(`${record}.mailbox`, 'left behind')
  more.change?.({ record, put, rows })
  const home = path.join(top, 'new', 'reed')
  t.after(() => {
    closeSharedDb(homeDirs(home).recordDir)
    fs.rmSync(top, { recursive: true, force: true })
  })
  return { top, record, home, git }
}

async function moveIn(...args) {
  const said = []
  const code = await runHouseCli(['move-in', ...args], { out: (s) => said.push(s), err: (s) => said.push(s) }).catch((err) => (said.push(err.message), 1))
  return { code, said: said.join('\n') }
}

/** Every mark a room meets: on waking, in its own talk, and by looking everything up. */
function met(recordDir, room) {
  const scope = scopeForAgentRoom(room, loadAgentManifest(recordDir))
  const woken = composeContext({ room, modelId: 'local:x', recordDir }).systemPrompt + (scope.visibility === 'private' ? JSON.stringify(recentTalk(recordDir, room)) : '')
  const found = JSON.stringify(scopedRecall(scope, { query: 'mark', limit: 50 }, recordDir).hits)
  const marks = (text) => [...new Set([...text.matchAll(/mark-([a-z-]*[a-z])/g)].map((m) => m[1]))].sort()
  return { woken: marks(woken), all: marks(woken + found) }
}

test('one command moves it in: it knows what it knew, and each room is told what it was told before', async (t) => {
  const { record, home, git } = oldHome(t)
  const before = [hashRecordFiles(record), git('rev-parse', 'HEAD'), git('status', '--porcelain')]
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.deepEqual([hashRecordFiles(record), git('rev-parse', 'HEAD'), git('status', '--porcelain')], before, 'the old home is only read')
  assert.match(said, /reed\.mailbox/, 'it says what was left')
  assert.match(said, /drive_a_boat/)

  const { recordDir, sealedDir, keysDir } = homeDirs(home)
  const everywhere = ['both', 'facts', 'sheet', 'work-all']
  assert.deepEqual(met(recordDir, 'clara').all, [...everywhere, 'dissent', 'key', 'law-clara', 'note', 'of-clara', 'said', 'work-clara'].sort())
  assert.deepEqual(met(recordDir, 'bram').all, [...everywhere, 'dissent', 'key', 'law-bram', 'of-bram', 'work-bram'].sort())
  assert.deepEqual(met(recordDir, 'ivo').all, [...everywhere, 'where'].sort(), 'a role that sounds like an owner\'s opens nothing')
  assert.deepEqual(met(recordDir, 'studio').all, [...everywhere, 'dissent', 'key', 'of-bram', 'of-clara', 'studio'].sort())
  assert.deepEqual(met(recordDir, 'stranger').all, [])
  assert.ok(['facts', 'law-clara', 'said'].every((m) => met(recordDir, 'clara').woken.includes(m)))
  assert.ok(roomHasCapability('ivo', 'remember', { recordDir }) && !roomHasCapability('ivo', 'make_work', { recordDir }))
  assert.equal(loadAgentManifest(recordDir).publicDoorsEnabled, false)

  assert.deepEqual(verifySpiritRecord({ recordDir, sealedDir, keysDir }).checks.filter((c) => !c.ok), [])
  const here = (...args) => execFileSync('git', args, { cwd: recordDir, encoding: 'utf8' })
  assert.equal(here('status', '--porcelain') + here('remote'), '')
  assert.match(here('ls-files'), /rooms\/clara\/transcripts\//, 'what was said is in Git, and so in a backup')
  assert.match(here('log', '--format=%s'), /years of it/)
  assert.ok(!fs.existsSync(path.join(recordDir, '.git', 'hooks', 'pre-commit')))
  assert.ok(fs.existsSync(path.join(sealedDir, 'visitors', `${VISITOR}.enc`)) && fs.existsSync(path.join(keysDir, 'visitors', `${VISITOR}.key`)))
  assert.ok(fs.existsSync(path.join(recordDir, '.cache/media/sha256/aa/picture.png')))
  assert.equal(fs.statSync(path.join(home, 'secrets.env')).mode & 0o777, 0o600)
})

test('a move that cannot be whole leaves nothing, and says why', async (t) => {
  const { record, home, top } = oldHome(t, { change: ({ record }) => fs.symlinkSync('/tmp', path.join(record, 'elsewhere')) })
  const refused = async (why, ...args) => {
    const { code, said } = await moveIn('--by=Clara', `--house=${home}`, ...args)
    assert.notEqual(code, 0)
    assert.match(said, why)
    assert.ok(!fs.existsSync(home), said)
  }
  await refused(/no record at/, `--from=${top}/nowhere`)
  await refused(/is a link to another place/, `--from=${record}`)
  fs.unlinkSync(path.join(record, 'elsewhere'))
  await refused(/There is no folder/, `--from=${record}`, '--sealed=/nowhere/at/all')
  fs.writeFileSync(path.join(record, 'agent.json'), '{ "agentId": "reed", "personRooms": 7 }')
  await refused(/Nothing was kept|Nothing was moved|personRooms/, `--from=${record}`)
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'letter.txt'), 'mine')
  const full = await moveIn('--by=Clara', `--house=${home}`, `--from=${record}`)
  assert.match(full.said, /is not empty/)
  assert.deepEqual(fs.readdirSync(home), ['letter.txt'])
})
