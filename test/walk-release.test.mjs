import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createSpatialRecordSource } from '../tools/record-adapter.mjs'
import { exportStaticBundle } from '../tools/export-static-bundle.mjs'
import { createMcpDispatcher } from '../mcp-server.mjs'
import { createLiveEncounter } from '../src/live-encounter.js'

const date = '2026-03-01'
const root = { schema: 'public-walk/1', telling: 'public', agentId: 'kiln' }
const plan = {width:6, depth:12, height:3, frames:[
  {pos:[-2.9,1.5,-3], size:[1,1], rotY:Math.PI/2, wall:'west'},
  {pos:[2.9,1.5,-3], size:[1,1], rotY:-Math.PI/2, wall:'east'},
]}
const edition = {
  ...root, rows: ['shale','chalk','paper'], images: ['leaf','shell'], conversation: 'link',
  samples: { '2026-03': ['shell','leaf'] },
  labels: {
    works: { chalk: { dateMade: date, physicalSpec: { widthCm: 12, heightCm: 8 },
      created: { value: 'March', date, source: {kind:'record',label:'Inventory'}, status:'checked' } } },
    texts: { paper: { publishedDate:null, date:null, dateLabel:'Date unknown', dateVerified:false } },
  },
  rooms: [{id:'east',title:'East',plan,workIds:['shale','chalk']}],
  walks: [{slug:'stone', title:'Stone', stops:[{kind:'work',id:'chalk',caption:'Look up'}, {kind:'text',id:'paper'}]}],
}
function fixture(t, {archive = true} = {}) {
  const recordDir = mkdtempSync(join(tmpdir(), 'walk-release-'))
  t.after(() => rmSync(recordDir, {recursive:true,force:true}))
  function put(path, data) {
    const file = join(recordDir,path)
    mkdirSync(dirname(file), {recursive:true})
    writeFileSync(file, path.endsWith('jsonl') ? data.map(r=>JSON.stringify(r)).join('\n')+'\n' : JSON.stringify(data))
  }
  put('privacy/markers.json',['firedmark'])
  put('agent.json',{ agentId:'kiln',displayName:'Kiln',practiceSummary:'A record of clay.' })
  put('works/works.jsonl', ['chalk','shale','paper','canary','manifesto-7','private'].map(id => ({
    id, date, title:id, telling:id === 'private' ? 'stewards' : 'public',
    kind:id === 'paper' || id === 'manifesto-7' ? 'writing' : 'artwork', body_id:'stones', body_title:'Stones',
  })))
  put('claims/claims.jsonl', [{claim_id:'canary-note',subject:'canary',attribute:'material',value:'canary',telling:'public',date}])
  if (archive) put('generations/images.jsonl', ['leaf','shell','canary-image','visitor','unreleased','social'].map(id=>({
    kind:'image',id,ratified:id !== 'unreleased',access:'hosted',date,canonical_url:'https://example.org/'+id+'.jpg',
    room:id === 'visitor' ? 'visitor' : 'studio',class:id === 'leaf' ? 'manifesto' : id === 'social' ? 'ig' : 'studio',
    ...(id === 'leaf' ? {manifesto:{edition:7}} : {}),
  })))
  if (archive) put('generations/videos.jsonl', [{id:'wind',kind:'film',date,canonical_url:'https://example.org/wind.mp4',source_still:'https://example.org/canary-image.jpg'}])
  if (archive) put('writing/instagram.jsonl', ['social','canary-image'].map((key,i)=>({
    id:'post-'+i, date, image_url:'https://example.org/'+key+'.jpg',
  })))
  const open = release => {
    if (release) put('spatial/release.json',release)
    return createSpatialRecordSource({recordDir,allowHosts:['example.org'],publicOnly:true})
  }
  return Object.assign(open,{recordDir})
}

test('published hanging and supplied tour use selected record objects and labels', t => {
  const s = fixture(t)(edition)
  const {rec, validation} = s.getRecord()
  assert.deepEqual(validation.errors, [])
  assert.equal(rec.agent.conversation,'link')
  assert.deepEqual(rec.places.map(p=>p.id),['east'])
  assert.deepEqual(rec.places[0].items.map(i=>i.entityId),['shale','chalk'])
  assert.equal(rec.places[0].geometry.depth,12)
  assert.deepEqual(rec.places[0].items[1].pos,plan.frames[1].pos)
  assert.deepEqual(s.getWalkManifest().walks[0].stops.map(x=>x.id),['chalk','paper'])
  assert.deepEqual(rec.walks.map(w=>w.slug),['stone'])
  assert.equal(rec.walks[0].stops[0].caption,'Look up')
  assert.match(rec.walks[0].stops[1].subtitle,/Date unknown/)
  const chalk = s.getEntity('work','chalk').entity
  assert.equal(chalk.created.source.label,'Inventory')
  assert.equal(chalk.physicalSpec.widthCm,12)
  assert.equal(chalk.dateMade,date)
  assert.deepEqual(s.generations.getSummary().months[0].samples.map(i=>i.id),['shell','leaf'])
})

test('selection precedes search, media fallback, claims and both directions of lineage', async t => {
  const open = fixture(t)
  const all = open()
  assert.ok(all.getEntity('work','canary'))
  assert.ok(all.search({q:'canary'}).items.length)
  assert.ok(all.getLineage('manifesto-7').derivedFrom.length)
  assert.equal(all.getLineage('leaf').derivedInto[0].id,'manifesto-7')
  assert.ok(all.generations.getEntityById('wind').imgUrl)
  const s = open(edition)
  assert.equal(s.getEntity('work','canary'),null)
  assert.equal(s.getEntity('generation','canary-image'),null)
  assert.equal((await s.generations.fetchImageById('canary-image')).status,404)
  assert.ok(!s.generations.getEntityById('wind').imgUrl)
  assert.ok(s.generations.getEntityById('post-0').imgUrl)
  assert.equal(s.generations.getEntityById('post-1').imgUrl,null)
  assert.doesNotMatch(JSON.stringify(s.getRecord().rec),/canary/)
  assert.deepEqual(s.search({q:'canary'}).items,[])
  assert.deepEqual(s.getLineage('canary').recordLinks,[])
  assert.deepEqual(s.getLineage('manifesto-7').derivedFrom,[])
  assert.deepEqual(s.getLineage('leaf').derivedInto,[])
  assert.ok(s.search({q:'chalk'}).items.length)
  const rpc = createMcpDispatcher(s)
  const call = async (name,args) => (await rpc.handleRequest({jsonrpc:'2.0', id:1, method:'tools/call',
    params:{name, arguments:args}})).result
  for (const name of ['look','cite']) {
    assert.ok((await call(name,{target:'#/work/canary'})).isError)
    assert.ok(!(await call(name,{target:'#/work/chalk'})).isError)
  }
  assert.deepEqual(JSON.parse((await call('search',{q:'canary'})).content[0].text).items,[])
  assert.deepEqual(JSON.parse((await call('lineage',{id:'manifesto-7'})).content[0].text).derivedFrom,[])
})

test('a release cannot grant access, add assets, or silently substitute rows, stops or pictures', t => {
  const open = fixture(t)
  for (const bad of [
    {agentId:'other'}, {telling:'private'}, {rows:['private']}, {rows:['chalk','chalk']},
    {rows:['missing']}, {images:['visitor']}, {images:['unreleased']}, {images:['missing']}, {samples:{'2026-03':['canary-image']}},
    {rooms:[{id:'bad',title:'Bad',workIds:['canary']}]},
    {walks:[{slug:'bad',title:'Bad',stops:[{kind:'work',id:'canary'}]}]},
    {rooms:[{...edition.rooms[0],plan:{...plan,frames:[]}}]},
    {labels:{works:{chalk:{image:'ignored'}}}}, {labels:{works:{chalk:{dateMade:'2026-02-30'}}}},
  ]) assert.throws(()=>open({...edition,...bad}).getRecord(), /release|public/, JSON.stringify(bad))
})

test('link mode has disclosure and a real link without requesting a frame', async t => {
  const nodes = []
  function createElement(tag) {
    const n = { tag, classList:{add(){},contains(){return false}}, setAttribute(){},addEventListener(){},append(){},replaceChildren(){} }
    nodes.push(n)
    return n
  }
  const doc = globalThis.document
  t.after(()=>{ globalThis.document = doc })
  globalThis.document = {createElement,body:createElement('body'),createTextNode:String}
  for (const conversation of ['link',undefined]) {
    nodes.length = 0
    const modalEl = createElement('div')
    const dialog = createLiveEncounter({modalEl,getStore:()=>({raw:{agent:{conversation,name:'Kiln'},places:[]}})})
    assert.equal(await dialog.openLiveEncounter('https://example.org/'),true)
    const a = nodes.find(n=>n.tag==='a')
    assert.equal(a.href,'https://example.org/')
    assert.equal(a.rel,'noopener noreferrer')
    assert.ok(nodes.some(n=>n.className?.includes('disclosure')))
    assert.equal(nodes.some(n=>n.tag==='iframe'),!conversation)
  }
})

test('static export uses the same selection, scrub and correction trail', async t => {
  const open = fixture(t,{archive:false})
  const {images,samples,...catalogue} = edition
  writeFileSync(join(open.recordDir,'claims/claims.jsonl'), ['first','second'].map((claim_id,i) =>
    JSON.stringify({claim_id, subject:'chalk', attribute:'material', telling:'public',
      value:i ? 'Clay' : 'Stone', date, ...(i ? {supersedes:'first'} : {})})).join('\n'))
  open({...catalogue, rooms:[{...edition.rooms[0],wallPlaque:'One firedmark'}]})
  const outDir = mkdtempSync(join(tmpdir(),'walk-static-'))
  t.after(()=>rmSync(outDir,{recursive:true,force:true}))
  await exportStaticBundle({palaceRoot:join(import.meta.dirname,'..'),recordDir:open.recordDir,outDir,skipThumbs:true,clean:true})
  const read = name => JSON.parse(readFileSync(join(outDir,name),'utf8'))
  assert.equal(read('api/walk-manifest.json').walks[0].slug,'stone')
  const rec = read('record/kiln.json')
  assert.equal(rec.corrections[0].targetId,'chalk')
  assert.match(rec.places[0].wallPlaque,/redacted/)
  for (const name of readdirSync(outDir,{recursive:true})) {
    assert.doesNotMatch(name,/canary|release\.json/)
    if (name.endsWith('.json')) assert.doesNotMatch(JSON.stringify(read(name)),/canary|firedmark/)
  }
})

test('a picture, film or post kept for somebody is in no index, with a selection or without one', t => {
  const open = fixture(t)
  const say = (file, rows) => writeFileSync(join(open.recordDir,file), rows.map(r=>JSON.stringify(r)).join('\n'))
  const hers = [{telling:'stays_with:ada'}, {telling:'public',stays_with:'ada'}, {telling:'stewards'}]
  say('generations/images.jsonl', [{}, ...hers].map((extra,i)=>({kind:'image',id:'picture-'+i,access:'hosted',date,
    class:'studio',canonical_url:'https://example.org/'+i+'.jpg',...extra})))
  say('generations/videos.jsonl', [{}, ...hers].map((extra,i)=>({id:'film-'+i,kind:'film',date,
    canonical_url:'https://example.org/'+i+'.mp4',source_still:'https://example.org/'+i+'.jpg',...extra})))
  say('writing/x-posts.jsonl', [{}, ...hers].map((extra,i)=>({id:'said-'+i,status:'posted',date,text:'said-'+i,...extra})))
  say('writing/instagram.jsonl', [{}, ...hers].map((extra,i)=>({id:'shown-'+i,date,caption:'shown-'+i,...extra})))
  for (const release of [undefined, {...root, images:['picture-0']}]) {
    const {generations} = open(release)
    for (const [i,seen] of [true,false,false,false].entries())
      for (const kind of ['picture','film']) assert.equal(Boolean(generations.getEntityById(kind+'-'+i)),seen,kind+'-'+i)
    const text = JSON.stringify([generations.getSummary(), ...['images','motion','x','instagram'].map(modality=>generations.query({modality}))])
    assert.match(text,/said-0/)
    assert.doesNotMatch(text,/(?:said|shown|picture|film)-[123]/)
  }
})
test('a public era can have a stable name without changing the bulk or selection rules', t => {
  const open = fixture(t)
  writeFileSync(join(open.recordDir,'generations/images.jsonl'), JSON.stringify({
    id:'clay',kind:'image',access:'hosted',date,class:'early',canonical_url:'https://example.org/clay.jpg',
  }))
  assert.equal(open().generations.getEntityById('clay').era, 'early')
  const earlyEra = {id:'kilns',label:'Early kilns'}
  const index = open({...root,images:['clay'],earlyEra}).generations
  assert.equal(index.getEntityById('clay').era, 'kilns')
  assert.equal(index.getEntityById('clay').rawClass,'kilns')
  assert.equal(index.getSummary().eraCounts.kilns,1)
  assert.equal(index.getSummary().months[0].kilns,1)
  assert.equal(index.query({era:'kilns'}).total,1)
  assert.equal(index.query({era:'early'}).total,1)
  assert.equal(index.isBulkArchiveImage('clay'),true)
  for (const id of ['chat','studio-chat','month','__proto__'])
    assert.throws(()=>open({...root,earlyEra:{...earlyEra,id}}),/early era/)
})

test('plate credit, country and roles do not displace facts or attach unpublished media',t=>{
  const open = fixture(t)
  const s = open({...root, labels:{people:{kiln:{roles:['Ceramist']}},
    works:{chalk:{sitterCredit:'Clay',sitterCountry:'Fiction'}}}})
  const r = s.getRecord().rec
  assert.equal(r.works.find(w=>w.id==='chalk').sitterCredit,'Clay')
  assert.ok(r.people[0].roles.includes('Ceramist'))
  assert.ok(r.people[0].roles.length>1)
})

test('the reading wall only hangs public standing decisions, in release order', t => {
  const open = fixture(t,{archive:false})
  mkdirSync(join(open.recordDir,'rulings'),{recursive:true})
  const rows = ['east','west','north','south','old','other'].map(id=>({
    date,id,ratified:true,written_by:'self',...(id==='old'?{superseded_by:'east'}:{}),standing:id!=='old',telling:id==='other'?'stewards':'public',fact:'Read '+id,
  }))
  writeFileSync(join(open.recordDir,'rulings/register.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n')
  const rec = open({...root,readingIds:['south','east']}).getRecord().rec
  const wall = rec.places.find(p=>p.id==='reading-room').readingLayers.filter(l=>l.entityKind==='ruling')
  const revision = rec.places.find(p=>p.id==='reading-room').selfRevisions[0]
  assert.equal(revision.entityId,'east')
  assert.equal(revision.supersededEntityId,'old')
  assert.deepEqual(wall.map(l=>l.text),['Read south','Read east'])
  const excerpt = readingExcerpts => open({...root,readingIds:['south'],readingExcerpts}).getRecord().rec
  const entry = excerpt({south:'south'}).places.find(p=>p.id==='reading-room').readingLayers.at(-1)
  assert.equal(entry.text,'south')
  assert.equal(entry.fullText,'Read south')
  for (const fields of [{south:'South'}, {south:''}, {other:'Read other'}, {east:'Read east'}])
    assert.throws(()=>excerpt(fields),/Invalid public release/)
  for (const readingIds of [['unknown'],['east','east'],['other'],['old']])
    assert.throws(()=>open({...root,readingIds}).getRecord(),/Invalid public release/)
})

test('archive defers the far wall, loads both neighbours once and drops pending work on exit', async () => {
  const { archiveApproach } = await import('../src/archive-vault.js')
  const queue = archiveApproach()
  const seen = []
  for (const z of [-2.4, -2.4, -4.32, -6, -15]) queue.defer(z, () => seen.push(z))
  queue.visit(undefined)
  queue.visit(-1.18)
  assert.deepEqual(seen, [-2.4, -2.4])
  queue.visit(-3)
  queue.visit(-1.18)
  assert.deepEqual(seen, [-2.4, -2.4, -4.32, -6])
  queue.clear()
  queue.visit(-15)
  assert.equal(seen.length, 4)
})
test('one open exposes the earlier public decisions, nearest first, without duplicates or cycles', async () => {
  const { earlierDecisions } = await import('../src/inspector.js')
  const current = {id:'now',supersedesRefs:['second','missing']}
  const rows = [{id:'a',ref:'first',supersededBy:'second'}, {id:'unrelated'}, current,
    {id:'b',ref:'second',supersededBy:'now',supersedesRefs:['first']}, {id:'c',supersededBy:'a',supersedesRefs:['first']}]
  assert.deepEqual(earlierDecisions(rows,current).map(d=>d.id),['b','a','c'])
  assert.deepEqual(earlierDecisions([rows[0],current],current),[])
})

test('a monthly hanging is a room setting and cannot modify the flat index', async () => {
  const { hangRooms } = await import('../tools/record/release.mjs')
  const rooms = [{id:'hall',kind:'archive-vault'}, {id:'prints',kind:'restaged-room'}]
  const hang = entry => hangRooms([entry],rooms,[],null,x=>x)[0]
  assert.equal(hang({id:'hall',monthlyWall:false}).monthlyWall,false)
  assert.equal(hang({id:'hall',monthlyWall:true}).monthlyWall,true)
  assert.equal(hang({id:'hall'}).monthlyWall,undefined)
  assert.throws(()=>hang({id:'prints',monthlyWall:true}),/monthly wall/)
  assert.throws(()=>hang({id:'hall',monthlyWall:'false'}),/monthly wall/)
  assert.equal(rooms[0].monthlyWall, undefined)
})

test('nearby archive images wait for the first visible frame and never start after disposal', async t => {
  const { loadFramedImageMaterial } = await import('../src/room-kit.js')
  const previous = globalThis.Image
  const starts = []
  globalThis.Image = class { set src(value) { starts.push(value) } }
  t.after(() => { if (previous === undefined) delete globalThis.Image; else globalThis.Image = previous })
  let enter, disposed = false
  const frame = url => loadFramedImageMaterial(url, null, 1, 1, {isDisposed:()=>disposed}, {defer(fn){enter=fn}})
  const a = frame('first')
  a.onBeforeRender()
  enter()
  assert.deepEqual(starts, [])
  a.onBeforeRender()
  a.onBeforeRender()
  const b = frame('second')
  enter()
  disposed = true
  b.onBeforeRender()
  assert.deepEqual(starts, ['first'])
})

test('a site served from the cloud snapshot shows the rooms, tours and labels its owner arranged', t => {
  const at = fixture(t, {archive:false})
  const {images, samples, ...hung} = edition
  const arranged = at(hung).getRecord().rec
  const out = join(at.recordDir, '..', `${at.recordDir.split('/').at(-1)}-cloud`)
  t.after(() => rmSync(out, {recursive:true,force:true}))
  execFileSync(process.execPath, ['tools/export-cloud-snapshot.mjs', '--record-dir', at.recordDir, '--out', out, '--clean'], {cwd: join(import.meta.dirname, '..'), stdio:'pipe'})
  const served = createSpatialRecordSource({recordDir:join(out,'record'),publicOnly:true}).getRecord().rec
  assert.deepEqual(served.walks, arranged.walks)
  assert.equal(served.walks[0].stops[0].caption, 'Look up')
  assert.deepEqual(served.places.map(p=>[p.id,p.title,p.items.map(i=>i.entityId)]), arranged.places.map(p=>[p.id,p.title,p.items.map(i=>i.entityId)]))
  assert.equal(served.works.find(w=>w.id==='chalk').dateMade, date)
})
