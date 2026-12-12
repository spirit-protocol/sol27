// Body contract: schemas parse, every $ref resolves, every object is closed, privacy fields hold,
// and every schema linked from body/README.md exists.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const bodyDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'body')
const schemaDir = join(bodyDir, 'schemas')
const files = readdirSync(schemaDir).filter((f) => f.endsWith('.schema.json'))
const schemas = Object.fromEntries(files.map((f) => [f, JSON.parse(readFileSync(join(schemaDir, f), 'utf8'))]))

// Walk every subschema, calling visit(node, path).
function walk(node, visit, path = '#') {
  if (!node || typeof node !== 'object') return
  visit(node, path)
  for (const [k, v] of Object.entries(node)) {
    if (Array.isArray(v)) v.forEach((item, i) => walk(item, visit, `${path}/${k}/${i}`))
    else if (v && typeof v === 'object') walk(v, visit, `${path}/${k}`)
  }
}

function resolvePointer(doc, pointer) {
  return pointer
    .replace(/^#\/?/, '')
    .split('/')
    .filter(Boolean)
    .reduce((n, key) => (n == null ? undefined : n[key.replace(/~1/g, '/').replace(/~0/g, '~')]), doc)
}

test('each schema is draft 2020-12 with a unique id and a status line', () => {
  assert.equal(files.length, 6)
  const ids = new Set()
  for (const [f, s] of Object.entries(schemas)) {
    assert.equal(s.$schema, 'https://json-schema.org/draft/2020-12/schema', f)
    assert.ok(s.$id.endsWith(`/body/${f}`), f)
    assert.ok(!ids.has(s.$id), `duplicate id ${s.$id}`)
    ids.add(s.$id)
    assert.match(s.description, /^Status: |^Two parts\./, `${f} must open with its status`)
    assert.match(s.description, /private reference runtime, not published here|proposal/, `${f} must say where it stands`)
  }
})

test('every $ref resolves to a file and a pointer that exist', () => {
  for (const [f, s] of Object.entries(schemas)) {
    walk(s, (node, path) => {
      if (typeof node.$ref !== 'string') return
      const [file, pointer = ''] = node.$ref.split('#')
      const target = file ? schemas[file] : s
      assert.ok(target, `${f} ${path}: $ref file ${file} missing`)
      if (pointer) assert.ok(resolvePointer(target, pointer) !== undefined, `${f} ${path}: $ref ${node.$ref} does not resolve`)
    })
  }
})

test('every object schema with properties is closed', () => {
  for (const [f, s] of Object.entries(schemas)) {
    walk(s, (node, path) => {
      if (node.properties) assert.equal(node.additionalProperties, false, `${f} ${path} must set additionalProperties: false`)
    })
  }
})

test('property names are snake_case and none can carry audio, transcripts or identities', () => {
  const bannedWords = new Set(['audio', 'transcript', 'recording', 'name', 'email', 'address', 'phone', 'ip', 'face', 'person'])
  const banned = { test: (key) => key.split('_').some((w) => bannedWords.has(w)) }
  const doesNotLookPrivate = (key, msg) => assert.ok(!banned.test(key), msg)
  for (const [f, s] of Object.entries(schemas)) {
    walk(s, (node, path) => {
      if (!node.properties) return
      for (const key of Object.keys(node.properties)) {
        assert.match(key, /^[a-z][a-z0-9_]*$/, `${f} ${path}: ${key} is not snake_case`)
        doesNotLookPrivate(key, `${f} ${path}: ${key} looks like a privacy field`)
      }
    })
  }
})

test('the device pass is closed, required and short-lived; free text is bounded', () => {
  const pass = schemas['device-pass.schema.json']
  assert.deepEqual([...pass.required].sort(), ['device', 'expires_at', 'issued_at', 'session_id', 'venue'])
  assert.deepEqual(Object.keys(pass.properties).sort(), [...pass.required].sort())
  assert.match(pass.description, /one pass per sitting/i)
  assert.match(pass.properties.expires_at.description, /25 minutes/)

  const turn = schemas['turn-request.schema.json']
  assert.ok(turn.properties.room_notes.maxItems <= 3)
  assert.ok(turn.properties.room_notes.items.maxLength <= 200)
  assert.match(turn.properties.room_notes.description, /never descriptions of people/i)
  assert.match(turn.properties.history.description, /untrusted/i)

  const room = schemas['room-context.schema.json']
  assert.ok(Array.isArray(room.properties.place.enum), 'place must be a fixed list, not free text')

  const beat = schemas['heartbeat.schema.json']
  for (const [k, v] of Object.entries(beat.properties)) {
    if (v.type === 'string') assert.ok(v.maxLength || v.pattern || v.format, `heartbeat ${k} must be bounded`)
  }
})

test('every schema linked from body/README.md exists', () => {
  const readme = readFileSync(join(bodyDir, 'README.md'), 'utf8')
  const links = [...readme.matchAll(/\((schemas\/[a-z-]+\.schema\.json)\)/g)].map((m) => m[1])
  assert.ok(links.length >= 5)
  for (const l of links) assert.ok(existsSync(join(bodyDir, l)), `missing ${l}`)
})
