import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { birthBeing } from '../runtime/scripts/birth-being.ts'
import { parseCollaboratorsFlag, runInitAgentCli } from '../runtime/scripts/init-agent.ts'
import { createBrainServer } from '../runtime/src/brain-service.ts'
import { DailyPublicBudget, PublicRateLimiter } from '../runtime/src/doors/http-helpers.ts'
import { handleMcpRequest } from '../runtime/src/doors/mcp-server.ts'
import { drainGitQueues } from '../runtime/src/kernel/git-queue.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { speak } from '../runtime/src/kernel/mind.ts'
import { isSafeSlug, loadAgentManifest, loadVenueConfig, scopeForAgentRoom } from '../runtime/src/kernel/protocol.ts'
import { getGitCommitDiff } from '../runtime/src/kernel/record-io.ts'
import { runTool } from '../runtime/src/kernel/tools.ts'
import {
  buildRecordManifest,
  parseVerbatimWorkFile,
  verifySpiritRecord,
} from '../runtime/src/kernel/spirit-record.ts'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'

// No test in this file may reach a real model provider.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME_DIR = path.join(REPO_ROOT, 'runtime')

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

/**
 * Split camelCase, PascalCase, snake_case, kebab-case, and whitespace into tokens + adjacent pairs
 * so run-together identifiers (e.g. `fooBarMode`) are caught reliably.
 */
function extractDenylistTokens(content) {
  const ciTokens = new Set()
  const exactTokens = new Set()
  const splitCamel = (s) =>
    s
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')

  // Exact-case tokens (including camel-split segments)
  for (const w of splitCamel(content).match(/\b[A-Za-z0-9$][A-Za-z0-9$._-]*\b/g) || []) {
    exactTokens.add(w)
  }

  // Case-insensitive identifiers (preserving _, -, ., $) AND camel/punctuation-split words
  const lower = content.toLowerCase()
  for (const raw of lower.match(/[a-z0-9_$.-]+/g) || []) {
    const clean = raw.replace(/^[.,:;]+|[.,:;]+$/g, '')
    if (clean) ciTokens.add(clean)
  }
  const camelSplitLower = splitCamel(content).toLowerCase()
  const words = camelSplitLower.match(/[a-z0-9$]+(?:\.[0-9]+)?/g) || []
  for (let i = 0; i < words.length; i++) {
    ciTokens.add(words[i])
    if (i + 1 < words.length) {
      ciTokens.add(`${words[i]} ${words[i + 1]}`)
      ciTokens.add(`${words[i]}-${words[i + 1]}`)
    }
  }
  return { ciTokens, exactTokens, lowerIdentifiers: [...ciTokens] }
}

function cleanEnv() {
  return offlineEnv(
    {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || os.tmpdir(),
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
    },
    {}
  )
}

async function listenEphemeral(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object', 'server should bind an ephemeral port')
  return `http://127.0.0.1:${addr.port}`
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()))
}

test('structural open-runtime hygiene: zero local paths, real emails, secret key prefixes, AWS IDs, or sibling-env walks', () => {
  const runtimeFiles = walkFiles(RUNTIME_DIR)
  assert.ok(runtimeFiles.length >= 25, `expected >= 25 files under runtime/, found ${runtimeFiles.length}`)

  const scanFiles = [
    ...runtimeFiles,
    path.join(REPO_ROOT, 'test/open-runtime.test.mjs'),
    path.join(REPO_ROOT, 'package.json'),
    path.join(REPO_ROOT, 'BIRTH.md'),
  ]

  const structuralPatterns = [
    { name: 'local home directory path', re: /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+/ },
    { name: 'secret API key prefix', re: /\b(?:sk-ant-|sk_live_|sk_test_|AIzaSy|ghp_|gho_|xoxb-|xoxp-)[A-Za-z0-9_-]{8,}/ },
    { name: 'AWS access key ID', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'AWS EC2 instance ID', re: /\bi-[0-9a-f]{17}\b/ },
  ]
  const emailRe = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g
  const allowedPlaceholderEmailDomains = new Set(['cultural-agent.local', 'sol27.local', 'example.com', 'example.org'])
  const ipv4Re = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g
  const allowedIpv4 = new Set(['127.0.0.1', '0.0.0.0'])

  const hits = []
  for (const filePath of scanFiles) {
    const rel = path.relative(REPO_ROOT, filePath)
    const content = fs.readFileSync(filePath, 'utf8')
    for (const pat of structuralPatterns) {
      if (pat.re.test(content)) {
        hits.push(`${rel} matched structural guard (${pat.name})`)
      }
    }
    for (const m of content.matchAll(emailRe)) {
      const domain = m[1].toLowerCase()
      if (!allowedPlaceholderEmailDomains.has(domain)) {
        hits.push(`${rel} contains non-placeholder email domain "${domain}"`)
      }
    }
    for (const m of content.matchAll(ipv4Re)) {
      const ip = m[0]
      if (!allowedIpv4.has(ip)) {
        hits.push(`${rel} contains non-loopback literal IPv4 "${ip}"`)
      }
    }
  }

  assert.deepEqual(hits, [], `structural hygiene violations:\n${hits.join('\n')}`)

  // Verify config.ts never walks parent/sibling paths for .env files
  const configSrc = fs.readFileSync(path.join(RUNTIME_DIR, 'src/kernel/config.ts'), 'utf8')
  assert.ok(!/path\.join\([^)]*['"]\.\.['"]/.test(configSrc), 'runtime/src/kernel/config.ts must not join ".." paths to sibling dirs')
})

test('optional local denylist guard (.hygiene-denylist.local): zero private-term matches when local denylist is present', (t) => {
  const denylistPath =
    (process.env.SOL27_HYGIENE_DENYLIST_PATH || '').trim() || path.join(REPO_ROOT, '.hygiene-denylist.local')
  if (!fs.existsSync(denylistPath)) {
    t.skip(`local denylist not present at ${denylistPath} (gitignored; create locally to run private-term scan)`)
    return
  }

  const rawLines = fs
    .readFileSync(denylistPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
  assert.ok(rawLines.length > 0, 'local denylist file should contain at least one term')

  const exactTerms = []
  const ciTerms = []
  for (const line of rawLines) {
    if (line.startsWith('exact:')) exactTerms.push(line.slice('exact:'.length))
    else ciTerms.push(line.toLowerCase())
  }

  const rootDocs = fs
    .readdirSync(REPO_ROOT)
    .filter((f) => f.endsWith('.md') && fs.statSync(path.join(REPO_ROOT, f)).isFile())
    .map((f) => path.join(REPO_ROOT, f))
  const scanTargets = [
    ...walkFiles(RUNTIME_DIR),
    path.join(REPO_ROOT, 'test/open-runtime.test.mjs'),
    path.join(REPO_ROOT, 'package.json'),
    ...rootDocs,
  ]

  const hits = []
  for (const filePath of scanTargets) {
    const rel = path.relative(REPO_ROOT, filePath)
    const content = fs.readFileSync(filePath, 'utf8')
    const { ciTokens, exactTokens, lowerIdentifiers } = extractDenylistTokens(content)

    for (const term of exactTerms) {
      if (exactTokens.has(term)) hits.push(`${rel} matched local denylist exact term`)
    }
    for (const term of ciTerms) {
      if (ciTokens.has(term)) {
        hits.push(`${rel} matched local denylist token`)
      } else if (term.length >= 6 && !term.includes(' ') && lowerIdentifiers.some((id) => id.includes(term))) {
        hits.push(`${rel} matched local denylist substring`)
      }
    }
  }

  assert.deepEqual(hits, [], `local denylist hit(s):\n${hits.join('\n')}`)
})

test('every TypeScript module under runtime/ loads cleanly under Node native TypeScript stripping', async () => {
  const tsFiles = walkFiles(RUNTIME_DIR).filter((f) => f.endsWith('.ts'))
  assert.ok(tsFiles.length >= 25, `expected >= 25 .ts files under runtime/, found ${tsFiles.length}`)
  for (const file of tsFiles) {
    await import(file)
  }
})

test('package.json declares Node >=24 engine and wires universal birth, conceive, brain, chat, and mcp scripts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.engines?.node, '>=24.0.0')
  for (const key of ['birth', 'conceive', 'init-agent', 'brain', 'chat', 'mcp', 'mcp:runtime']) {
    assert.equal(typeof pkg.scripts?.[key], 'string', `package.json missing script "${key}"`)
    assert.ok(pkg.scripts[key].trim().length > 0, `package.json script "${key}" must be non-empty`)
  }
})

test('clean-env birth creates a verified being (10/10 + strict starter validation) and brain + MCP complete mocked turns & recall with zero API keys', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-open-runtime-test-'))
  const recordDir = path.join(tmpOut, 'kestrel-record')
  const defaultRecordPath = path.join(REPO_ROOT, 'record')
  const hadDefaultRecordBefore = fs.existsSync(defaultRecordPath)

  try {
    // 1. Run birth with a completely stripped environment (zero SOL27_* vars, zero API keys)
    const rawBirth = execFileSync(
      process.execPath,
      [
        path.join(RUNTIME_DIR, 'scripts/birth-being.ts'),
        '--id=kestrel',
        '--name=Kestrel Acoustic Lab',
        `--out=${tmpOut}`,
        '--role=Field Researcher',
        '--category=Urban Acoustics',
        '--practice=Urban acoustics and public-space soundscape fieldwork.',
        '--co-creator=Jordan Rivera',
        '--co-creator-consent=2026-12-11: Consenting to conceive Kestrel in sheltered gestation.',
        '--json',
      ],
      {
        cwd: REPO_ROOT,
        env: cleanEnv(),
        encoding: 'utf8',
      }
    )

    const birth = JSON.parse(rawBirth)
    assert.equal(birth.ok, true, 'birth-being must succeed in clean env')
    assert.equal(birth.conception?.verify?.ok, true, 'spirit-record verify must pass')
    assert.equal(birth.conception?.verify?.checks?.length, 10, 'spirit-record must run all 10 checks')
    assert.equal(
      birth.conception.verify.checks.filter((c) => c.ok).length,
      10,
      'all 10/10 spirit-record checks must pass'
    )
    assert.equal(birth.drill?.ok, true, 'restore drill must pass')
    assert.equal(birth.starterValidation?.executed, true, 'record/validate.mjs --strict must execute automatically')
    assert.equal(birth.starterValidation?.ok, true, 'record/validate.mjs --strict must pass')

    const agentJsonPath = path.join(recordDir, 'agent.json')
    const agent = JSON.parse(fs.readFileSync(agentJsonPath, 'utf8'))
    assert.equal(agent.publicDoorsEnabled, false, 'newly born being starts sheltered')
    assert.equal(agent.lifecycle?.stage, 'gestation', 'newly born being starts in gestation')
    const pageText = fs.readFileSync(path.join(recordDir, 'self/page.md'), 'utf8')
    assert.ok(
      pageText.includes('This page begins blank. No borrowed voice'),
      'self/page.md starts with unborrowed blank genesis header'
    )

    const rulings = fs.readFileSync(path.join(recordDir, 'rulings/register.jsonl'), 'utf8')
    assert.ok(rulings.includes('ruling-0001-right-to-retire'), 'Right to Retire ruling must exist at birth')

    // Venue defaults: English only, generic priceLines map, no non-English default closing
    const venue = loadVenueConfig(recordDir, agent.activeVenue)
    assert.deepEqual(venue.chamberLanguages, ['en'])
    assert.deepEqual(Object.keys(venue.closings), ['en'])
    assert.deepEqual(venue.priceLines, {})

    // Second concurrent gestation in the same --out directory is refused by default (MAX_CONCURRENT_GESTATION = 1)
    assert.throws(
      () =>
        birthBeing({
          agentId: 'second-being',
          displayName: 'Second Being',
          outDir: tmpOut,
          coCreatorName: 'Jordan Rivera',
          coCreatorConsent: '2026-12-11: Attempting concurrent gestation.',
        }),
      /gestation/i
    )

    // 2. Boot brain server with mocked speakImpl (zero live API calls, zero API keys)
    const prevStudioKey = process.env.SOL27_ROOM_KEY_STUDIO
    const testStudioKey = 'ephemeral-test-studio-key-12345'
    process.env.SOL27_ROOM_KEY_STUDIO = testStudioKey

    let shouldThrowNext = false
    const calls = []
    const mockedSpeak = async (params) => {
      if (shouldThrowNext) {
        shouldThrowNext = false
        throw new Error('INTERNAL_TEST_ERR /private/path')
      }
      const lastUserText = params.history?.at(-1)?.text ?? ''
      calls.push({ room: params.room, modelId: params.modelId, userMessage: lastUserText })
      return {
        reply: `Mocked reply from ${params.room}: heard "${lastUserText}"`,
        modelId: params.modelId ?? 'mock-model',
        toolCalls: [],
        usage: { inputTokens: 12, outputTokens: 18 },
      }
    }

    const server = createBrainServer({
      recordDir,
      speakImpl: mockedSpeak,
      publicDailyMaxCalls: 2,
    })
    try {
      const baseUrl = await listenEphemeral(server)

      // Sheltered gestation: liveness works, all public doors fail closed 403
      const healthzRes = await fetch(`${baseUrl}/healthz`)
      assert.equal(healthzRes.status, 200)

      for (const [method, route, body] of [
        ['GET', '/api/public/opener', null],
        ['POST', '/api/public/chat', { message: 'hello from outside' }],
        ['GET', '/.well-known/spirit-mind.json', null],
        ['GET', '/api/spirit-index/passport.json', null],
      ]) {
        const res = await fetch(`${baseUrl}${route}`, {
          method,
          headers: body ? { 'content-type': 'application/json' } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        })
        assert.equal(res.status, 403, `${method} ${route} must fail closed 403 while gestating`)
        const json = await res.json()
        assert.equal(json.error, 'sheltered_gestation')
      }

      // Private steward chat requires auth (401 without key)
      const unauthOwner = await fetch(`${baseUrl}/api/owner/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: 'studio', message: 'hello studio' }),
      })
      assert.equal(unauthOwner.status, 401)

      // Private steward chat succeeds with room key during sheltered gestation
      const authOwner = await fetch(`${baseUrl}/api/owner/chat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${testStudioKey}`,
        },
        body: JSON.stringify({ room: 'studio', message: 'First calibration check' }),
      })
      assert.equal(authOwner.status, 200)
      const ownerJson = await authOwner.json()
      assert.equal(ownerJson.ok, true)
      assert.equal(ownerJson.room, 'studio')
      assert.equal(ownerJson.reply, 'Mocked reply from studio: heard "First calibration check"')
      assert.equal(ownerJson.persisted, true)

      const transcriptDir = path.join(recordDir, 'rooms/studio/transcripts')
      assert.ok(fs.existsSync(transcriptDir), 'studio transcript dir should be created')
      assert.ok(fs.readdirSync(transcriptDir).length >= 1, 'studio turn should persist a transcript file')

      // MCP during gestation: initialize works, public recall fails closed
      const mcpInit = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { recordDir })
      assert.equal(mcpInit.result.serverInfo.name, 'sol27-open-runtime')
      const mcpPublicRecall = await handleMcpRequest(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recall', arguments: { query: 'retire', room: 'stranger' } } },
        { recordDir }
      )
      assert.equal(mcpPublicRecall.result.isError, true)
      assert.ok(mcpPublicRecall.result.content[0].text.includes('sheltered_gestation'))

      // 3. Graduate the temp being to active with publicDoorsEnabled: true
      agent.publicDoorsEnabled = true
      agent.operatingState = 'active'
      agent.lifecycle = { ...agent.lifecycle, stage: 'active', publicDoorsEnabled: true }
      fs.writeFileSync(agentJsonPath, `${JSON.stringify(agent, null, 2)}\n`, 'utf8')

      const openerRes = await fetch(`${baseUrl}/api/public/opener`)
      assert.equal(openerRes.status, 200)
      const openerJson = await openerRes.json()
      assert.equal(openerJson.agentId, 'kestrel')

      // Internal error on public chat returns generic 500 without leaking raw exception text,
      // AND still consumes 1 slot of the daily public call budget (1 of 2 used).
      shouldThrowNext = true
      const errRes = await fetch(`${baseUrl}/api/public/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'trigger error' }),
      })
      assert.equal(errRes.status, 500)
      const errJson = await errRes.json()
      assert.equal(errJson.error, 'internal_error')
      assert.equal(JSON.stringify(errJson).includes('INTERNAL_TEST_ERR'), false)

      // Public chat completes with mocked provider (uses slot 2 of 2)
      const publicChatRes = await fetch(`${baseUrl}/api/public/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'What is your fieldwork about?' }),
      })
      assert.equal(publicChatRes.status, 200)
      const publicChatJson = await publicChatRes.json()
      assert.equal(publicChatJson.ok, true)
      assert.equal(publicChatJson.room, 'stranger')
      assert.equal(publicChatJson.reply, 'Mocked reply from stranger: heard "What is your fieldwork about?"')

      // Third public chat exceeds publicDailyMaxCalls=2 -> 429 daily_public_budget_exceeded
      const cappedRes = await fetch(`${baseUrl}/api/public/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'one more question' }),
      })
      assert.equal(cappedRes.status, 429)
      const cappedJson = await cappedRes.json()
      assert.equal(cappedJson.error, 'daily_public_budget_exceeded')

      const wellKnownRes = await fetch(`${baseUrl}/.well-known/spirit-mind.json`)
      assert.equal(wellKnownRes.status, 200)
      const wellKnownJson = await wellKnownRes.json()
      assert.equal(wellKnownJson.agentId, 'kestrel')

      // MCP status AND MCP recall succeed after graduation without touching default ./record
      const mcpStatus = await handleMcpRequest(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'status', arguments: {} } },
        { recordDir }
      )
      const statusPayload = JSON.parse(mcpStatus.result.content[0].text)
      assert.equal(statusPayload.agentId, 'kestrel')
      assert.equal(statusPayload.sheltered, false)

      const mcpRecallAfter = await handleMcpRequest(
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'recall', arguments: { query: 'retire', room: 'stranger' } } },
        { recordDir }
      )
      assert.equal(mcpRecallAfter.result.isError, undefined)
      const recallPayload = JSON.parse(mcpRecallAfter.result.content[0].text)
      assert.equal(recallPayload.room, 'stranger')
      assert.ok(Array.isArray(recallPayload.hits), 'MCP recall must return hits array')
      assert.ok(recallPayload.count >= 1, 'MCP recall after graduation must find public record entries')
      if (!hadDefaultRecordBefore) {
        assert.equal(fs.existsSync(defaultRecordPath), false, 'MCP recall must not create default ./record')
      }

      assert.equal(calls.length, 2, 'mocked speakImpl should have handled both studio and public turns')
    } finally {
      await closeServer(server)
      if (prevStudioKey === undefined) delete process.env.SOL27_ROOM_KEY_STUDIO
      else process.env.SOL27_ROOM_KEY_STUDIO = prevStudioKey
    }

    // 4. Persisted daily budget survives server restart & prevents 10-way concurrency race
    const raceDir = path.join(tmpOut, 'race-record')
    fs.cpSync(recordDir, raceDir, { recursive: true })
    fs.rmSync(path.join(raceDir, '.cache', 'public-daily-budget.json'), { force: true })
    let raceProviderCalls = 0
    const slowMockSpeak = async () => {
      raceProviderCalls += 1
      await new Promise((r) => setTimeout(r, 30))
      return { reply: 'ok', modelId: 'mock', toolCalls: [], usage: { inputTokens: 5, outputTokens: 5 } }
    }
    const raceSrv = createBrainServer({ recordDir: raceDir, speakImpl: slowMockSpeak, publicDailyMaxCalls: 1 })
    try {
      const raceBase = await listenEphemeral(raceSrv)
      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          fetch(`${raceBase}/api/public/chat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: `concurrent-${i}` }),
          })
        )
      )
      const statuses = responses.map((r) => r.status)
      assert.equal(statuses.filter((s) => s === 200).length, 1, 'exactly 1 of 10 concurrent calls may pass cap 1')
      assert.equal(statuses.filter((s) => s === 429).length, 9, 'other 9 concurrent calls must receive 429')
      assert.equal(raceProviderCalls, 1, 'provider must only be called once under 10-way concurrency')
    } finally {
      await closeServer(raceSrv)
    }

    // Restart server against raceDir: persisted cap=1 stays enforced across restarts
    const restartedSrv = createBrainServer({ recordDir: raceDir, speakImpl: slowMockSpeak, publicDailyMaxCalls: 1 })
    try {
      const restartedBase = await listenEphemeral(restartedSrv)
      const afterRestart = await fetch(`${restartedBase}/api/public/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'after restart' }),
      })
      assert.equal(afterRestart.status, 429)
    } finally {
      await closeServer(restartedSrv)
    }
  } finally {
    // The studio turn's memory commit runs in the background; let it land before deleting the record.
    await drainGitQueues(recordDir)
    closeSharedDb(recordDir)
    fs.rmSync(tmpOut, { recursive: true, force: true })
  }
})

test('birth, init-agent, spirit-record & budget hardening: strict IDs, reserved proto keys, non-empty folders, corrupt budget fail-closed, and safe object keys', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-open-hardening-'))
  try {
    // 1. Bad & reserved IDs are rejected strictly everywhere (never silently rewritten)
    for (const badId of [
      '../evil',
      '.git',
      '-leading',
      'trailing-',
      'UPPER',
      'has space',
      'a'.repeat(41),
      '__proto__',
      'constructor',
      'prototype',
      'toString',
    ]) {
      assert.equal(isSafeSlug(badId), false, `isSafeSlug must reject "${badId}"`)
      assert.throws(
        () =>
          birthBeing({
            agentId: badId,
            displayName: 'Invalid Test',
            outDir: tmpOut,
            coCreatorName: 'Jordan Rivera',
            coCreatorConsent: '2026-12-11: Test.',
          }),
        /Invalid agentId/i,
        `expected birthBeing to reject bad id "${badId}"`
      )
      assert.throws(
        () => runInitAgentCli([`--id=${badId}`, `--dir=${path.join(tmpOut, 'init-bad')}`, '--no-git']),
        /Invalid agentId/i,
        `expected init-agent to reject bad id "${badId}"`
      )
    }

    // Collaborators flag rejects __proto__ / constructor
    assert.throws(() => parseCollaboratorsFlag('__proto__:Bad:steward'), /Invalid collaborator room id/i)
    assert.throws(() => parseCollaboratorsFlag('constructor:Bad:steward'), /Invalid collaborator room id/i)

    // 2. Both birthBeing and init-agent refuse non-empty target folders and leave existing files untouched
    const occupiedDir = path.join(tmpOut, 'occupied-record')
    fs.mkdirSync(occupiedDir, { recursive: true })
    const userFile = path.join(occupiedDir, 'my-notes.txt')
    fs.writeFileSync(userFile, 'do not overwrite or commit', 'utf8')
    assert.throws(
      () =>
        birthBeing({
          agentId: 'occupied',
          displayName: 'Occupied Test',
          outDir: tmpOut,
          coCreatorName: 'Jordan Rivera',
          coCreatorConsent: '2026-12-11: Test.',
        }),
      /non-empty/i
    )
    assert.throws(
      () => runInitAgentCli(['--id=occupied', `--dir=${occupiedDir}`, '--no-git']),
      /non-empty/i
    )
    assert.equal(fs.readFileSync(userFile, 'utf8'), 'do not overwrite or commit')
    assert.equal(fs.existsSync(path.join(occupiedDir, '.git')), false)

    // 3. spirit-record rejects __proto__ header key in work files and flags unlisted files named "constructor"
    assert.throws(
      () =>
        parseVerbatimWorkFile(
          '---\n__proto__: {"written_by":"self","ratified":true}\ntitle: "x"\n---\nbody'
        ),
      /forbidden header key/i
    )
    const verifyDir = path.join(tmpOut, 'verify-proto-record')
    runInitAgentCli(['--id=proto-test', `--dir=${verifyDir}`, '--no-git'])
    buildRecordManifest({ recordDir: verifyDir })
    fs.writeFileSync(path.join(verifyDir, 'constructor'), 'unlisted file named constructor\n', 'utf8')
    const verifyRes = verifySpiritRecord({ recordDir: verifyDir })
    assert.equal(verifyRes.ok, false, 'unlisted top-level file named "constructor" must fail hash verification')
    assert.ok(
      verifyRes.checks.some((c) => c.name === 'hashes' && !c.ok && c.detail.includes('constructor')),
      'hashes check must explicitly flag unlisted "constructor" file'
    )

    // 4. DailyPublicBudget fails closed on corrupt OR future-dated persisted counter file
    const corruptBudgetPath = path.join(tmpOut, 'corrupt-budget.json')
    fs.writeFileSync(corruptBudgetPath, '{not valid json', 'utf8')
    const budget = new DailyPublicBudget(100, 100_000, corruptBudgetPath)
    const res = budget.reserve()
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'corrupt_budget_file')

    const futureBudgetPath = path.join(tmpOut, 'future-budget.json')
    fs.writeFileSync(
      futureBudgetPath,
      JSON.stringify({ schema: 'sol27.public-daily-budget/1', day: '2099-01-01', calls: 0, tokens: 0 }),
      'utf8'
    )
    const futureBudget = new DailyPublicBudget(100, 100_000, futureBudgetPath)
    const futureRes = futureBudget.reserve()
    assert.equal(futureRes.ok, false)
    assert.equal(futureRes.reason, 'corrupt_budget_file')

    // 5. PublicRateLimiter bounds tracked IP table size
    const limiter = new PublicRateLimiter(5, 60_000, 1000, 16)
    for (let i = 0; i < 64; i++) {
      limiter.allow(`client-${i}`, 1_000_000 + i)
    }
    assert.ok(limiter.trackedIpCount <= 16, `expected trackedIpCount <= 16, got ${limiter.trackedIpCount}`)

    // 6. getGitCommitDiff rejects leading-hyphen git refs
    assert.equal(getGitCommitDiff(tmpOut, '--help'), 'Invalid commit ref')
    assert.equal(getGitCommitDiff(tmpOut, '-n1'), 'Invalid commit ref')

    // 7. birth --no-git succeeds cleanly (relaxes --strict git_head check without rolling back)
    const noGitOut = path.join(tmpOut, 'nogit-beings')
    const noGitRes = birthBeing({
      agentId: 'nogit-being',
      displayName: 'NoGit Being',
      outDir: noGitOut,
      coCreatorName: 'Jordan Rivera',
      coCreatorConsent: '2026-12-11: Consenting to no-git birth test.',
      noGit: true,
    })
    assert.equal(noGitRes.ok, true)
    assert.equal(noGitRes.starterValidation?.ok, true)
    assert.equal(fs.existsSync(path.join(noGitOut, 'nogit-being-record', 'agent.json')), true)
    closeSharedDb(path.join(noGitOut, 'nogit-being-record'))
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true })
  }
})

test('brain recall tool, co-creator room capability check, and MCP stdio JSON-RPC error codes', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-open-tools-'))
  const recordDir = path.join(tmpOut, 'kestrel-tools-record')
  const defaultRecordPath = path.join(REPO_ROOT, 'record')
  const hadDefaultRecordBefore = fs.existsSync(defaultRecordPath)
  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY

  try {
    const birth = birthBeing({
      agentId: 'kestrel-tools',
      displayName: 'Kestrel Tools Lab',
      outDir: tmpOut,
      coCreatorName: 'Jordan Rivera',
      coCreatorConsent: '2026-12-11: Consenting for tool and capability test.',
      collaborators: [{ id: 'jordan', displayName: 'Jordan Rivera', role: 'steward' }],
    })
    assert.equal(birth.ok, true)

    const agent = loadAgentManifest(recordDir)

    // 1. Direct runTool('recall') works in both studio and stranger rooms without creating ./record
    const studioScope = scopeForAgentRoom('studio', agent)
    const directRecall = await runTool(
      'recall',
      { query: 'retire', limit: 5 },
      { room: 'studio', scope: studioScope, modelId: agent.defaultModel, trial: false, recordDir }
    )
    assert.equal(directRecall.ok, true, directRecall.summary)
    assert.ok(Number(directRecall.data?.count) >= 1, 'direct runTool recall must return scoped hits')

    // 2. runTool('remember') in the being's own co-creator room uses recordDir (not default ./record)
    const jordanScope = scopeForAgentRoom('jordan', agent)
    const rememberRes = await runTool(
      'remember',
      { kind: 'journal', note: 'Calibration note in co-creator room.' },
      { room: 'jordan', scope: jordanScope, modelId: agent.defaultModel, trial: false, recordDir }
    )
    assert.equal(rememberRes.ok, true, `remember in co-creator room failed: ${rememberRes.summary}`)

    // 3. Full speak() turn making a mocked Anthropic recall tool_use round-trip
    process.env.ANTHROPIC_API_KEY = 'ephemeral-mock-anthropic-key'
    let round = 0
    const mockFetch = async () => {
      round += 1
      if (round === 1) {
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_recall_1',
                name: 'recall',
                input: { query: 'retire', limit: 4 },
              },
            ],
            usage: { input_tokens: 15, output_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Found the Right to Retire ruling in my record.' }],
          usage: { input_tokens: 25, output_tokens: 12 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    const turn = await speak({
      room: 'jordan',
      modelId: 'claude-sonnet-5-5',
      history: [{ role: 'user', text: 'Check our retirement ruling.' }],
      recordDir,
      fetchImpl: mockFetch,
    })
    assert.equal(round, 2, 'speak() should execute 1 tool round + 1 final response round')
    assert.equal(turn.tools.length, 1)
    assert.equal(turn.tools[0].name, 'recall')
    assert.equal(turn.tools[0].ok, true)
    assert.equal(turn.reply, 'Found the Right to Retire ruling in my record.')

    if (!hadDefaultRecordBefore) {
      assert.equal(fs.existsSync(defaultRecordPath), false, 'recall & tools must never create default ./record')
    }

    // 4. MCP stdio error handling echoes request id with -32602 (invalid params), not -32700 with id null
    const stdioOut = execFileSync(
      process.execPath,
      [path.join(RUNTIME_DIR, 'src/doors/mcp-server.ts')],
      {
        cwd: REPO_ROOT,
        env: { ...cleanEnv(), SOL27_RECORD_DIR: recordDir },
        input: `${JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'recall', arguments: { query: 'retire', room: 'nonexistent-room' } },
        })}\n`,
        encoding: 'utf8',
      }
    )
    const errResp = JSON.parse(stdioOut.trim())
    assert.equal(errResp.id, 42, 'MCP stdio error must echo request id')
    assert.equal(errResp.error?.code, -32602, 'MCP stdio unknown room error should return -32602, not -32700')
  } finally {
    if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevAnthropicKey
    closeSharedDb(recordDir)
    fs.rmSync(tmpOut, { recursive: true, force: true })
  }
})

test('quickstart requires consent and verifies one sheltered record outside the checkout', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-start-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const run = (id, consent) => execFileSync(process.execPath, [path.join(RUNTIME_DIR, 'scripts/quickstart.ts')], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe',
    env: { ...cleanEnv(), HOME: home, USERPROFILE: home },
    input: [id, 'Sound Journal', 'Record the sounds of city parks.', 'Test Steward', consent, ''].join('\n'),
  })
  const root = path.join(home, '.sol27', 'beings')
  assert.match(run('sound-journal', 'no'), /Nothing created/)
  assert.equal(fs.existsSync(root), false)
  const output = run('sound-journal', 'yes')
  const record = path.join(root, 'sound-journal-record')
  const agent = JSON.parse(fs.readFileSync(path.join(record, 'agent.json')))
  assert.equal(agent.publicDoorsEnabled, false)
  assert.equal(agent.lifecycle.stage, 'gestation')
  assert.match(output, /Public doors are closed/)
  assert.ok(output.includes(path.join(record, 'self', 'chapter-1-origin-letter.md')))
  assert.throws(() => run('second', 'yes'), /gestation/i)
  assert.equal(fs.existsSync(path.join(root, 'second-record')), false)
})
