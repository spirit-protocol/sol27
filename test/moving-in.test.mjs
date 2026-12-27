/** An agent that lived in an older program moves into a home here with one command, and nobody is told more than before. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NOBODY } from '../record/telling.mjs'
import { validateRecordDir } from '../record/validate.mjs'
import { runHouseCli } from '../runtime/scripts/house.ts'
import { composeContext } from '../runtime/src/kernel/compose.ts'
import { readHouse, startSettings } from '../runtime/src/kernel/house.ts'
import { closeSharedDb, draftsOf, scopedRecall } from '../runtime/src/kernel/index.ts'
import { loadAgentManifest, roomHasCapability, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { loadAgentExhibitions } from '../runtime/src/kernel/relations.ts'
import { recentTalk } from '../runtime/src/kernel/room-talk.ts'
import { fromRoom, picturesOf } from '../runtime/src/kernel/shown.ts'
import { hashRecordFiles, sealPersonRecord, verifySpiritRecord } from '../runtime/src/kernel/spirit-record.ts'
import { ratifyWork, readMadeWork, workDigest } from '../runtime/src/kernel/work-ratification.ts'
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
  delete agent.wakesWith // an older program has no such word
  put('agent.json', agent)
  put('self/chapter-1-origin-letter.md', '---\nstatus: written\n---\n# Origin letter\n\nmark-letter')
  put('practice.json', { protocolVersion: '1', capabilities: ['recall', 'remember', 'make_work', 'drive_a_boat'], roomCapabilities: { ivo: ['recall', 'remember', 'make_work'] }, stillEngines: [], videoEngines: [], tasteDigestLabel: '', mcpServers: [] })
  put('.gitignore', '.cache/\nrooms/*/transcripts/\nmine.txt\n')
  put('self/critical-facts.md', '## FACTS\n\nmark-facts')
  put('self/origins.md', '## WHO MADE ME\n\nmark-both\n\n## CLARA\n\n### Her boat\n\nmark-of-clara\n\n   ## BRAM\n\nmark-of-bram\n\nClara\n-----\n\nmark-of-clara\n')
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
  assert.match(said, /cannot file a work/, 'only somebody who has no say here could')

  const { recordDir, sealedDir, keysDir } = homeDirs(home)
  const everywhere = ['both', 'facts', 'letter', 'sheet', 'work-all']
  assert.deepEqual(met(recordDir, 'clara').all, [...everywhere, 'dissent', 'key', 'law-clara', 'note', 'of-clara', 'said', 'work-clara'].sort())
  assert.deepEqual(met(recordDir, 'bram').all, [...everywhere, 'dissent', 'key', 'law-bram', 'of-bram', 'work-bram'].sort())
  assert.deepEqual(met(recordDir, 'ivo').all, [...everywhere, 'where'].sort(), 'a role that sounds like an owner\'s opens nothing')
  assert.deepEqual(met(recordDir, 'studio').all, [...everywhere, 'dissent', 'key', 'of-bram', 'of-clara', 'studio'].sort())
  assert.deepEqual(met(recordDir, 'stranger').all, [])
  assert.ok(['facts', 'law-clara', 'letter', 'said'].every((m) => met(recordDir, 'clara').woken.includes(m)))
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

test('the smallest folder of the guide moves in and verifies; it is told how the agent comes to file a work, and that works', async (t) => {
  const { top, home } = oldHome(t)
  const from = path.join(top, 'small')
  const guide = fs.readFileSync(new URL('../runtime/README.md', import.meta.url), 'utf8')
  const files = guide.split('**The smallest folder that can move in**')[1].split('```')[1].split('\n').slice(1, -1).map((l) => /^(\S+) +(.+)$/.exec(l).slice(1))
  assert.equal(files.length, 4)
  const long = `Tides. ${'Ebb and flood, ebb and flood. '.repeat(60)}The number was forty-one.`
  for (const [rel, text] of [...files, ['memory/gauge.md', `---\ntelling: mine_to_tell\n---\n${long}`], ['memory/shut.md', long]]) {
    fs.mkdirSync(path.dirname(path.join(from, rel)), { recursive: true })
    fs.writeFileSync(path.join(from, rel), `${text}\n`)
  }
  const { code, said } = await moveIn(`--from=${from}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.doesNotMatch(said, /does not verify/)
  const { recordDir } = homeDirs(home)

  // A page too long for a search to show is marked so, and its id brings all of it, to the rooms that may read it.
  const find = (room, asked) => scopedRecall(scopeForAgentRoom(room, loadAgentManifest(recordDir)), asked, recordDir).hits
  const [hit, ...more] = find('clara', { query: 'tides', shelves: ['memory'] })
  assert.deepEqual([more.length, hit.clipped, hit.snippet.includes('forty-one')], [0, true, false])
  const [whole] = find('clara', { ids: [hit.id] })
  assert.deepEqual([whole.clipped, whole.snippet.includes('forty-one')], [undefined, true])
  const shut = find('studio', { query: 'tides', shelves: ['memory'] }).find((h) => h.source === 'memory/shut.md')
  assert.deepEqual([find('clara', { ids: [shut.id] }), find('stranger', { ids: [hit.id, shut.id] })], [[], []])

  const may = () => roomHasCapability('studio', 'make_work', { recordDir })
  assert.equal(may(), false)
  const typed = [...said.matchAll(/npm run rhythm -- (.+?--house=\S+?)(?=\. |$)/gm)].map((m) => `node runtime/scripts/practice-rhythm.ts ${m[1]}`)
  assert.equal(typed.length, 2)
  execFileSync('sh', ['-c', typed[0]], { stdio: 'pipe' })
  assert.equal(may(), true)
  execFileSync('sh', ['-c', typed[1]], { stdio: 'pipe' })
  assert.equal(may(), true, 'the days end, the tool stays')
})

test('a check that fails says what is wrong, not what a passed one says', async (t) => {
  const { record } = oldHome(t)
  const register = path.join(record, 'rulings/register.jsonl')
  const told = () => Object.fromEntries(verifySpiritRecord({ recordDir: record }).checks.map((c) => [c.name, c]))
  fs.appendFileSync(register, 'not a row\n')
  for (const name of ['spine-present', 'retired-with-correction']) {
    assert.equal(told()[name].ok, false)
    assert.match(told()[name].detail, /register\.jsonl.*not a row/, name)
  }
  fs.rmSync(register)
  assert.match(told()['retired-with-correction'].detail, /no rulings\/register\.jsonl/)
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

test('moving opens nothing: a person, a room and a mark are read the same however they are written', async (t) => {
  const law = { date: '2026-10-01', written_by: 'self', ratified: true, status: 'standing', standing: true }
  const work = { kind: 'text', title: 'A work', date: '2026-12-01', written_by: 'self', ratified: true }
  const everyone = ['clara', 'bram', 'ivo', 'studio']
  const table = [
    // The room of a work is whose it is, and its `telling` must allow that person too.
    ['works/works.jsonl', { ...work, room: 'Clara ', telling: 'mine_to_tell' }, ['clara']],
    ['works/works.jsonl', { ...work, room: 'clara', telling: 'Stays_With: Clara' }, ['clara']],
    ['works/works.jsonl', { ...work, room: 'dora', telling: 'mine_to_tell' }, []],
    ['works/works.jsonl', { ...work, room: 'The Shed', telling: 'mine_to_tell' }, []],
    ['works/works.jsonl', { ...work, room: 'clara', telling: 'private_self' }, []],
    ['works/works.jsonl', { ...work, room: 'clara' }, []],
    ['works/works.jsonl', { ...work, room: 'clara', telling: 'stays_with:bram' }, []],
    // The room of a ruling the agent may tell is only where it was written; without a mark it is held there.
    ['rulings/register.jsonl', { ...law, room: 'Clara', telling: 'mine_to_tell' }, everyone],
    ['rulings/register.jsonl', { ...law, room: 'Clara' }, ['clara']],
    ['rulings/register.jsonl', { ...law, room: ' clara', telling: 'stewards' }, ['clara']],
    ['rulings/register.jsonl', { ...law, room: 'dora', telling: 'stewards' }, []],
    ['rulings/register.jsonl', { ...law, room: 'dora' }, []],
    ['rulings/register.jsonl', { ...law, room: 'ivo', telling: 'stewards' }, []],
    ['rulings/register.jsonl', { ...law, room: 'clara', telling: 'private_self' }, ['studio']],
    ['rulings/register.jsonl', { ...law, stays_with: 'Clara ', telling: 'mine_to_tell' }, ['clara']],
    ['rulings/register.jsonl', { ...law, 'Stays-With': 'clara', telling: 'private_self' }, []],
    ['rulings/register.jsonl', { ...law, telling: 'stays with: CLARA' }, ['clara']],
    ['rulings/register.jsonl', { ...law, telling: 'stays_with:Clara Voss' }, []],
    ['rulings/register.jsonl', { ...law, confided_to: 'ivo', telling: 'stewards' }, []],
    ['claims/claims.jsonl', { claim_id: 'c-1', subject: 'reed', attribute: 'boat', date: '2026-12-01', room: 'clara' }, ['studio']],
    ['memory/curated.jsonl', { id: 'm-1', kind: 'note', title: 'A note', date: '2026-12-01', room: 'BRAM' }, ['bram']],
    ['rulings/one.md', '---\nTelling: private_self\nStays-With: Clara\n---\n', []],
    ['rulings/two.md', '\uFEFF---\r\nRoom: Clara\r\n---\r\n', ['clara']],
    ['rulings/three.md', '--- \nstays_with: Clara\n---\n', ['clara']],
    ['journal/2026-12-18.md', '---\nroom: bram\ntelling: stewards\n---\n', ['bram']],
  ]
  const { record, home } = oldHome(t, {
    change: ({ put, rows }) => table.forEach(([rel, row], n) => {
      const words = `Larch and rope. mark-row-${String.fromCharCode(97 + n)}`
      if (typeof row === 'string') put(rel, `${row}\n${words}`)
      else rows(rel, { id: `x-${n}`, ...(rel.startsWith('rulings') ? { ref: `x-${n}` } : {}), ...row, [rel.startsWith('claims') ? 'value' : 'text']: words })
    }),
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  const { recordDir } = homeDirs(home)
  const hears = Object.fromEntries([...everyone, 'stranger'].map((room) => {
    const found = JSON.stringify(table.map((_, n) => scopedRecall(scopeForAgentRoom(room, loadAgentManifest(recordDir)), { query: `mark row ${String.fromCharCode(97 + n)}`, limit: 50 }, recordDir).hits))
    return [room, found + composeContext({ room, modelId: 'local:x', recordDir }).systemPrompt]
  }))
  for (const [n, [rel, row, who]] of table.entries()) {
    const mark = new RegExp(`mark-row-${String.fromCharCode(97 + n)}(?![a-z])`)
    assert.deepEqual(Object.keys(hears).filter((room) => mark.test(hears[room])), who, `${rel} ${JSON.stringify(row)}`)
  }
  assert.match(said, /a room that is not here \(.*dora.*The Shed|The Shed.*dora/)
})

test('an exhibition is held as a row is: its own for nobody whom it names, the owners\' for the person whose room it is; a hall holds nothing', async (t) => {
  const show = (mark, rest) => ({ slug: mark, title: `A show, mark-show-${mark}`, venue: 'The Shed', role: 'solo', ...rest })
  const shows = [
    show('own', { telling: 'private_self', stays_with: 'clara' }),
    show('deep', { telling: 'private_self', source: { confided_to: 'Bram' } }),
    show('hers', { telling: 'mine_to_tell', stays_with: 'Clara' }),
    show('hall', { telling: 'mine_to_tell', room: 'Hall Two' }),
    show('open', { room: 'Hall Two' }),
    show('owners', { telling: 'stewards' }),
    show('roomed', { telling: 'stewards', room: 'Clara ' }),
    show('unsaid', { room: 'clara' }),
    show('gone', { telling: 'stewards', room: 'dora' }),
    show('all', {}),
  ]
  const { record, home } = oldHome(t, {
    change: ({ put }) => {
      put('memory/exhibitions.json', { EXHIBITIONS: shows })
      put('exhibitions/exhibitions.json', shows)
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  const { recordDir } = homeDirs(home)
  const agent = loadAgentManifest(recordDir)
  const wanted = { clara: ['all', 'hall', 'hers', 'open', 'owners', 'roomed', 'unsaid'], bram: ['all', 'hall', 'open', 'owners'], ivo: ['all', 'hall', 'open'], studio: ['all', 'hall', 'open', 'owners'], stranger: ['all', 'open'] }
  for (const [room, marks] of Object.entries(wanted)) {
    const scope = scopeForAgentRoom(room, agent)
    const found = JSON.stringify(scopedRecall(scope, { query: 'show mark', limit: 50 }, recordDir).hits)
    assert.deepEqual([...new Set([...found.matchAll(/mark-show-([a-z]+)/g)].map((m) => m[1]))].sort(), marks, room)
  }
  assert.deepEqual(loadAgentExhibitions(recordDir).filter((e) => e.telling === NOBODY).map((e) => e.slug), ['own', 'deep', 'gone'], 'in the other place for them too')
})

test('it says which keys are missing, and leaves behind the key of a visitor who withdrew', async (t) => {
  const gone = 'cd'.repeat(32)
  const { record, home } = oldHome(t, {
    change: ({ record, put }) => {
      fs.rmSync(path.join(`${record}-keys`, 'nell.key'))
      fs.writeFileSync(path.join(`${record}-sealed`, 'people', `${gone}.enc`), '{}')
      fs.writeFileSync(path.join(`${record}-sealed`, 'people', 'withdrawn.jsonl'), `{"op":"withdraw","email_sha256":"${gone.toUpperCase()}", cut off`)
      put(`.cache/person-keys/${gone}.key`, '00')
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.match(said, /no key here for nell:/)
  assert.match(said, /1 visitor had withdrawn/)
  assert.deepEqual(fs.readdirSync(path.join(homeDirs(home).keysDir, 'visitors')), [`${VISITOR}.key`])
  assert.equal(fs.statSync(path.join(homeDirs(home).keysDir, 'visitors', `${VISITOR}.key`)).mode & 0o777, 0o600)
})

test('what it woke with there is in front of it here, in the rooms that may read it', async (t) => {
  const page = (telling, words) => `---\n${telling}\nratified: true\n---\n\n${words}\n`
  const { record, home } = oldHome(t, {
    change: ({ put }) => {
      for (let day = 10; day < 19; day++) put(`journal/2026-12-${day}.md`, page('telling: mine_to_tell', `mark-day-${'abcdefghi'[day - 10]}\n\n## Bram\n\nmark-day-of-bram`))
      put('journal/2026-12-20-clara.md', page('telling: stays_with:clara', 'mark-day-clara'))
      put('journal/2026-12-21.md', page('telling: private_self', 'mark-day-alone'))
      put('journal/2026-12-22.md', page('telling: owner_of_the_boat', 'mark-day-unread'))
      put('self/settled-conduct.md', page('telling: public', 'I let a visitor finish. mark-conduct'))
      put('memory/threads.md', '---\nratified: false\n---\n\nmark-threads, ratified: true\n')
      put('memory/kept.md', 'mark-kept')
      put('memory/locked.sealed.json', { v: 1, text: 'mark-locked' })
      put('memory/other.json', { alg: 'aes-256-gcm', body: 'mark-locked' })
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.match(said, /- memory\/locked\.sealed\.json, memory\/other\.json: sealed, and nothing here can open them\./)
  const { recordDir } = homeDirs(home)
  const file = path.join(recordDir, 'agent.json')
  const agent = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...agent, wakesWith: [...agent.wakesWith, 'memory/kept.md'] }))
  assert.ok(met(recordDir, 'clara').woken.includes('kept'))
  assert.deepEqual(validateRecordDir(recordDir).errors.filter((e) => /wakesWith/.test(e)), [])
  const days = (room) => met(recordDir, room).woken.filter((m) => m.startsWith('day-')).map((m) => m.slice(4))
  assert.deepEqual(days('clara'), ['clara', 'd', 'e', 'f', 'g', 'h', 'i'], 'the newest seven that room may read')
  assert.deepEqual(days('bram'), ['c', 'd', 'e', 'f', 'g', 'h', 'i', 'of-bram'])
  assert.deepEqual(days('studio'), ['alone', 'd', 'e', 'f', 'g', 'h', 'i', 'of-bram'])
  assert.deepEqual(days('stranger'), [])
  for (const [room, wanted] of Object.entries({ clara: ['conduct', 'dissent'], bram: ['conduct', 'dissent'], ivo: ['conduct'], studio: ['conduct', 'dissent'], stranger: [] })) {
    assert.deepEqual(met(recordDir, room).woken.filter((m) => ['conduct', 'dissent', 'threads', 'locked'].includes(m)), wanted, room)
  }

  fs.writeFileSync(path.join(recordDir, 'journal/2026-12-23.md'), page('telling: mine_to_tell', `${'a'.repeat(30_000)} mark-day-end`))
  const long = composeContext({ room: 'ivo', modelId: 'local:x', recordDir }).systemPrompt
  assert.match(long, /a\n\[Cut here\. The rest can be looked up\.\]/)
  assert.doesNotMatch(long, /mark-day/)
})

test('what it was working on is in the room where it was begun, and its pictures are found', async (t) => {
  const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const sha256 = createHash('sha256').update(PIXEL).digest('hex')
  const { record, home } = oldHome(t, {
    change: ({ record, put, rows }) => {
      const draft = (id, more) => put(`works/drafts/${id}.json`, { draft_id: id, status: 'draft', room: 'clara', telling: 'stays_with:clara', created_at: '2026-12-05T10:00:00Z', ...more })
      draft('gate-1', { title: 'Gate', body: 'First. mark-gate' })
      draft('gate-2', { title: 'Gate', body: 'Second. mark-gate-again', created_at: '2026-12-06T10:00:00Z' })
      draft('plate', { title: 'Plate', prompt: 'A wet yard. mark-plate', sha256 })
      draft('lost', { title: 'Lost', prompt: 'A dry yard.', sha256: 'f'.repeat(64) })
      draft('done', { title: 'Done', body: 'mark-done', status: 'committed' })
      draft('dropped', { title: 'Dropped', body: 'mark-dropped', status: 'discarded' })
      draft('other', { title: 'Of Bram', body: 'mark-not-hers', telling: 'stays_with:bram' })
      draft('nowhere', { title: 'Nowhere', body: 'mark-nowhere', room: 'dora' })
      for (let n = 0; n < 22; n++) draft(`studio-${n}`, { room: 'studio', telling: 'private_self', title: `Tide ${n}`, body: `Line ${n}.`, created_at: new Date(Date.UTC(2026, 11, 1, n)).toISOString() })
      fs.mkdirSync(path.join(record, '.cache/media/sha256', sha256.slice(0, 2)), { recursive: true })
      fs.writeFileSync(path.join(record, '.cache/media/sha256', sha256.slice(0, 2), `${sha256}.png`), PIXEL)
      rows('works/works.jsonl', { id: 'w-4', kind: 'image', title: 'Yard', date: '2026-12-04', telling: 'stays_with:clara', room: 'clara', written_by: 'self', ratified: true, text: 'A yard.', assets: [{ sha256, mime: 'image/png' }] })
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.match(said, /- 23 open drafts are in the room where they were begun\./)
  assert.match(said, /- 4 more stayed in record\/works\/drafts\//)
  const { recordDir } = homeDirs(home)
  const drafts = Object.fromEntries(draftsOf(recordDir, 'clara').map((d) => [d.title, d.text]))
  assert.deepEqual(Object.keys(drafts).sort(), ['Gate', 'Lost', 'Plate'])
  assert.equal(drafts.Gate, 'Second. mark-gate-again')
  assert.match(drafts.Lost, /Its picture could not be brought/)
  const file = /Its picture: "(\w+\.png)"/.exec(drafts.Plate)[1]
  assert.deepEqual(fromRoom(recordDir, 'clara', file).bytes, PIXEL)
  assert.deepEqual(draftsOf(recordDir, 'studio').map((d) => d.title), Array.from({ length: 20 }, (_, i) => `Tide ${i + 2}`))
  assert.match(composeContext({ room: 'clara', modelId: 'local:x', recordDir }).systemPrompt, /- Gate \(2026-12-06/)
  assert.ok(['gate-again', 'plate'].every((m) => met(recordDir, 'clara').all.includes(m)))
  for (const room of ['bram', 'ivo', 'studio', 'stranger']) assert.deepEqual(met(recordDir, room).all.filter((m) => /gate|plate|done|dropped|hers|nowhere/.test(m)), [], room)
  assert.deepEqual(picturesOf(recordDir, ['w-4']).map((p) => p.data), [PIXEL.toString('base64')])
})

test('a picture out of a person\'s room waits there for that person\'s yes, whatever the work was meant for', async (t) => {
  const pixel = (n) => Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), Buffer.from([n])])
  const shaOf = (n) => createHash('sha256').update(pixel(n)).digest('hex')
  const work = (id, n, more) => ({ id, kind: 'image', title: `Of ${id}`, date: '2026-12-04', telling: 'public', written_by: 'self', ratified: false, text: `mark-${id}`, assets: [{ sha256: shaOf(n), mime: 'image/png' }], ...more })
  const works = [
    work('shown', 1, { source_media_id: 'up-1' }), work('seen', 1, { kind: 'text' }), work('there', 2, { room: 'clara' }), work('second', 3, { source_work_id: 'shown', telling: 'mine_to_tell' }),
    work('ivos', 4, { room: 'ivo' }), work('lost', 5, { source_media_id: 'up-9' }), work('own', 6), work('old', 1, { source_media_id: 'up-1', ratified: true }),
  ]
  const { record, home } = oldHome(t, {
    change: ({ record, put, rows }) => {
      put('rooms/clara/uploads/up-1.json', { id: 'up-1', sha256: shaOf(1) })
      for (const w of works) if (w.ratified === false) put(`works/new/${w.id}.json`, w)
      rows('works/works.jsonl', ...works)
      for (let n = 1; n <= 6; n++) {
        fs.mkdirSync(path.join(record, '.cache/media/sha256', shaOf(n).slice(0, 2)), { recursive: true })
        fs.writeFileSync(path.join(record, '.cache/media/sha256', shaOf(n).slice(0, 2), `${shaOf(n)}.png`), pixel(n))
      }
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.match(said, /- 6 works that nobody said yes to have a picture out of a person's room/)
  const { recordDir } = homeDirs(home)
  const inRoom = (room) => met(recordDir, room).all.filter((m) => works.some((w) => w.id === m))
  assert.deepEqual(inRoom('clara'), ['old', 'own', 'second', 'seen', 'shown', 'there'])
  assert.deepEqual(inRoom('ivo'), ['ivos', 'old', 'own'])
  for (const room of ['bram', 'studio']) assert.deepEqual(inRoom(room), ['old', 'own'], room)
  assert.deepEqual(inRoom('stranger'), ['old'])

  const yes = (id, by) => ratifyWork(recordDir, id, 'keeper', { event: 'work_ratified', by: 'keeper', keeper: by }, workDigest(readMadeWork(recordDir, id)))
  for (const id of ['shown', 'seen', 'there', 'second']) assert.equal(yes(id, 'Bram').reason, 'not_who_showed_it', id)
  for (const [id, by] of [['shown', 'Clara'], ['ivos', 'Ivo'], ['lost', 'Bram']]) {
    const done = yes(id, by)
    assert.equal(done.ok, true, `${id}: ${done.reason}`)
    await done.commit
  }
  assert.deepEqual(inRoom('bram'), ['ivos', 'lost', 'old', 'own', 'shown'])
  assert.deepEqual(verifySpiritRecord({ recordDir }).checks.filter((c) => !c.ok && !['hashes', 'counts'].includes(c.name)), [])
})

test('a work without the field waits only when its picture is out of a person\'s room, or its trace is lost', async (t) => {
  const pixel = (n) => Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), Buffer.from([n])])
  const shaOf = (n) => createHash('sha256').update(pixel(n)).digest('hex')
  const work = (id, n, more) => ({ id, kind: 'image', title: `Of ${id}`, date: '2026-12-04', telling: 'public', written_by: 'self', text: `mark-${id}`, ...(n ? { assets: [{ sha256: shaOf(n), mime: 'image/png' }] } : {}), ...more })
  const works = [work('hers', 1, { source_media_id: 'up-1' }), work('lost', 2, { source_media_id: 'up-9' }), work('own', 3), work('words', 0, { kind: 'text', room: 'clara' }), work('approved', 1, { source_media_id: 'up-1', ratified: true })]
  const { record, home } = oldHome(t, {
    change: ({ put, rows }) => {
      put('rooms/clara/uploads/up-1.json', { id: 'up-1', sha256: shaOf(1) })
      for (const w of works) put(`works/new/${w.id}.json`, w)
      rows('works/works.jsonl', ...works)
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.match(said, /- 2 works that nobody said yes to have a picture out of a person's room/)
  const { recordDir } = homeDirs(home)
  const inRoom = (room) => met(recordDir, room).all.filter((m) => works.some((w) => w.id === m))
  assert.deepEqual(inRoom('clara'), ['approved', 'hers', 'own', 'words'])
  for (const room of ['bram', 'ivo', 'studio', 'stranger']) assert.deepEqual(inRoom(room), ['approved', 'own', 'words'], room)
  const row = (id) => fs.readFileSync(path.join(recordDir, 'works/works.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((w) => w.id === id)
  for (const id of ['own', 'words', 'approved']) assert.deepEqual([row(id), readMadeWork(recordDir, id)], Array(2).fill(works.find((w) => w.id === id)), `${id} stays as it was`)

  const yes = (id, by) => ratifyWork(recordDir, id, 'keeper', { event: 'work_ratified', by: 'keeper', keeper: by }, workDigest(readMadeWork(recordDir, id)))
  assert.equal(yes('hers', 'Bram').reason, 'not_who_showed_it')
  const done = yes('hers', 'Clara')
  assert.equal(done.ok, true, done.reason)
  await done.commit
  assert.ok(inRoom('bram').includes('hers'))
})

test('only true is a yes: a row that says null, or a word, waits like one that says false', async (t) => {
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const sha256 = createHash('sha256').update(pixel).digest('hex')
  const work = (id, more) => ({ id, kind: 'text', title: `Of ${id}`, date: '2026-12-04', telling: 'public', written_by: 'self', text: `mark-${id}`, ...more })
  const works = [
    work('none', { ratified: null }), work('word', { ratified: 'false' }), work('later', { ratified: 'pending' }), work('no', { ratified: false }), work('yes', { ratified: true }),
    work('absent'), work('photo', { ratified: null, room: 'clara', assets: [{ sha256, mime: 'image/png' }] }),
  ]
  const { record, home } = oldHome(t, {
    change: ({ put, rows }) => {
      for (const w of works) put(`works/new/${w.id}.json`, w)
      rows('works/works.jsonl', ...works)
      rows('memory/curated.jsonl', { id: 'm-1', category: 'tide', source: 'self', date: '2026-12-04', telling: 'public', ratified: null, text: 'mark-curated' })
    },
  })
  const { code, said } = await moveIn(`--from=${record}`, '--by=Clara Voss', `--house=${home}`)
  assert.equal(code, 0, said)
  assert.match(said, /- 5 rows say neither true nor false under "ratified"/)
  const { recordDir } = homeDirs(home)
  const inRoom = (room) => met(recordDir, room).all.filter((m) => m === 'curated' || works.some((w) => w.id === m))
  assert.deepEqual(inRoom('stranger'), ['absent', 'yes'])
  assert.deepEqual(inRoom('bram'), ['absent', 'curated', 'later', 'no', 'none', 'word', 'yes'], 'its people know of it, and not of a photo of Clara')
  assert.ok(inRoom('clara').includes('photo'))
  assert.equal(readMadeWork(recordDir, 'absent').ratified, undefined)
  const done = ratifyWork(recordDir, 'none', 'keeper', { event: 'work_ratified', by: 'keeper', keeper: 'Bram' }, workDigest(readMadeWork(recordDir, 'none')))
  assert.equal(done.ok, true, done.reason)
  await done.commit
  assert.deepEqual(inRoom('stranger'), ['absent', 'none', 'yes'])
})

const HOUSE = path.resolve(import.meta.dirname, '../runtime/scripts/house.ts')

test('a move that was killed is no home: nothing starts from it, and the next one says so', async (t) => {
  const { record, home } = oldHome(t, { change: ({ put }) => { for (let n = 0; n < 400; n++) put(`journal/old-${n}.md`, `---\ntelling: stays_with:clara\n---\nDay ${n}.`) } })
  const args = [HOUSE, 'move-in', `--from=${record}`, '--by=Clara Voss', `--house=${home}`]
  const mark = path.join(home, 'MOVE-NOT-FINISHED.txt')
  const before = hashRecordFiles(record)
  /** Kill it the moment `reached` is true, and look at what it left. */
  const cut = async (reached) => {
    const child = spawn(process.execPath, args, { stdio: 'ignore' })
    const over = new Promise((done) => child.on('exit', (code, signal) => done(signal)))
    while (child.exitCode === null && !reached()) await new Promise((next) => setImmediate(next))
    child.kill('SIGKILL')
    assert.equal(await over, 'SIGKILL', 'it was killed before it was done')
    assert.ok(fs.existsSync(mark))
    assert.throws(() => readHouse(home), /was cut off/)
    await assert.rejects(startSettings([`--record=${path.join(home, 'record')}`], { dotenv: false }), /was cut off/)
    const link = path.join(path.dirname(record), 'link')
    fs.symlinkSync(path.join(home, 'record'), link)
    await assert.rejects(startSettings([`--record=${link}`], { dotenv: false }), /was cut off/, 'also through a link')
    fs.unlinkSync(link)
    assert.match((await moveIn(`--from=${record}`, '--by=Clara', `--house=${home}`)).said, /was cut off.*delete that folder and move it in again/)
    assert.deepEqual(hashRecordFiles(record), before)
    fs.rmSync(home, { recursive: true, force: true })
  }
  const there = (...rel) => () => fs.existsSync(path.join(home, ...rel))
  await cut(there('MOVE-NOT-FINISHED.txt'))
  await cut(there('record', 'journal', 'old-7.md'))
  await cut(there('sealed', 'visitors'))
  await cut(there('record', 'agent.json'))
  await cut(there('record', '.cache', 'brain.db'))
  assert.equal((await moveIn(...args.slice(2))).code, 0)
  assert.ok(!fs.existsSync(mark))
})

test('what its old program writes meanwhile stops the move, also beside its record', async (t) => {
  for (const [folder, late] of [['-sealed', 'people/late.enc'], ['-keys', 'late.key'], ['', 'journal/late.md']]) {
    const { record, home } = oldHome(t)
    const real = fs.cpSync
    t.mock.method(fs, 'cpSync', (...args) => {
      real(...args)
      if (args[0] === record + folder) fs.writeFileSync(path.join(record + folder, late), 'new')
    })
    const { code, said } = await moveIn(`--from=${record}`, '--by=Clara', `--house=${home}`)
    t.mock.restoreAll()
    assert.notEqual(code, 0)
    assert.match(said, /Something wrote into its old home/)
    assert.ok(!fs.existsSync(home))
  }
})
