import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COMMIT_DRAIN_FLOOR_MS,
  createBrainServer,
  stopBrainServer,
  stopGraceSecFromEnv,
} from '../runtime/src/brain-service.ts'
import { SHELTERED_ALLOWED_EXACT } from '../runtime/src/kernel/gestation.ts'
import { enqueueGitOp, gitQueueStats } from '../runtime/src/kernel/git-queue.ts'
import { gitCommitRecord } from '../runtime/src/kernel/record-io.ts'
import { closeSharedDb } from '../runtime/src/kernel/index.ts'
import { offlineEnv, stayOffline } from './helpers/offline.mjs'
import { born } from './helpers/being.mjs'

// No test in this file may reach a real model provider.
stayOffline()

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRAIN_ENTRY = path.join(REPO_ROOT, 'runtime/src/brain-service.ts')
const STUDIO_KEY = 'graceful-stop-test-studio-key'

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Birth a sheltered being (a git repository) in its own temp parent directory. */
function birthTempBeing(t, id) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-graceful-stop-'))
  const recordDir = path.join(out, id, 'record')
  t.after(() => {
    closeSharedDb(recordDir)
    fs.rmSync(out, { recursive: true, force: true })
  })
  born(out, id, `Test Being ${id}`)
  assert.ok(fs.existsSync(path.join(recordDir, '.git')), 'test record must be a git repository')
  return { out, recordDir }
}

function withStudioKey(t) {
  const prev = process.env.SOL27_ROOM_KEY_STUDIO
  process.env.SOL27_ROOM_KEY_STUDIO = STUDIO_KEY
  t.after(() => {
    if (prev === undefined) delete process.env.SOL27_ROOM_KEY_STUDIO
    else process.env.SOL27_ROOM_KEY_STUDIO = prev
  })
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server.address().port
}

function ownerChat(port, message) {
  return fetch(`http://127.0.0.1:${port}/api/owner/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${STUDIO_KEY}` },
    body: JSON.stringify({ room: 'studio', message }),
  })
}

/**
 * Open a raw connection and send only the first line of a request, so the connection is busy
 * (not idle) but no request has been dispatched yet. `finish()` sends the rest; `response`
 * resolves with the raw response text once the server closes the connection.
 */
async function partialRequest(port, method, pathname) {
  const socket = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  let raw = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    raw += chunk
  })
  const response = new Promise((resolve) => {
    socket.once('close', () => resolve(raw))
    socket.once('error', () => resolve(raw))
  })
  socket.write(`${method} ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\n`)
  await sleep(50)
  return {
    response,
    finish() {
      socket.write(`Authorization: Bearer ${STUDIO_KEY}\r\nConnection: keep-alive\r\nContent-Length: 0\r\n\r\n`)
    },
  }
}

function parseRaw(raw) {
  const [head, body = ''] = raw.split('\r\n\r\n')
  const [statusLine, ...headerLines] = head.split('\r\n')
  const headers = {}
  for (const line of headerLines) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  // The body may be chunked; the JSON object is everything between the outer braces.
  const json = body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)
  return { status: Number(statusLine.split(' ')[1]), headers, body: json }
}

function gitLog(recordDir) {
  return execFileSync('git', ['log', '--format=%s'], { cwd: recordDir, encoding: 'utf8' })
}

test('a turn in flight finishes with its full answer, new requests get 503, and a commit queued in the turn lands before the stop resolves', async (t) => {
  withStudioKey(t)
  const { recordDir } = birthTempBeing(t, 'stop-inflight')

  const turnStarted = deferred()
  const releaseTurn = deferred()
  const speakImpl = async (params) => {
    turnStarted.resolve()
    await releaseTurn.promise
    // Queue a record commit behind a slow git operation, so it is still queued after the reply is sent.
    fs.mkdirSync(path.join(recordDir, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(recordDir, 'notes', 'stop-test.md'), 'written during the turn\n', 'utf8')
    void enqueueGitOp(recordDir, () => sleep(400))
    void enqueueGitOp(recordDir, async () => gitCommitRecord(recordDir, ['notes/stop-test.md'], 'test: commit queued during the turn', {}))
    return {
      reply: `Full answer to "${params.history.at(-1).text}"`,
      modelId: 'stand-in',
      toolCalls: [],
      usage: { inputTokens: 1, outputTokens: 1 },
    }
  }

  const server = createBrainServer({ recordDir, speakImpl })
  const port = await listen(server)

  const inFlight = ownerChat(port, 'a long question')
  await turnStarted.promise

  // Connections that are mid-request when the stop begins.
  const lateChat = await partialRequest(port, 'GET', '/api/manifest')
  const lateHealth = await partialRequest(port, 'GET', '/health')
  const lateHealthz = await partialRequest(port, 'GET', '/healthz')

  const stopping = stopBrainServer(server, { graceMs: 10_000 })
  assert.equal(stopBrainServer(server), stopping, 'a second call returns the same stop')

  lateChat.finish()
  lateHealth.finish()
  lateHealthz.finish()

  const chat = parseRaw(await lateChat.response)
  assert.equal(chat.status, 503)
  assert.equal(chat.headers['retry-after'], '5')
  assert.equal(chat.headers.connection, 'close')
  assert.equal(JSON.parse(chat.body).error, 'stopping')

  const health = parseRaw(await lateHealth.response)
  assert.equal(health.status, 503, '/health tells the truth while stopping')
  assert.equal(JSON.parse(health.body).stopping, true)
  assert.equal(JSON.parse(health.body).ok, false)

  const healthz = parseRaw(await lateHealthz.response)
  assert.equal(healthz.status, 200, '/healthz is unchanged while stopping')
  assert.deepEqual(JSON.parse(healthz.body), { ok: true, service: 'sol27-open-runtime' })

  releaseTurn.resolve()
  const res = await inFlight
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.reply, 'Full answer to "a long question"')
  assert.equal(json.persisted, true)

  const result = await stopping
  assert.deepEqual(result, { clean: true, cutRequests: 0, commitsDrained: true, cutRuns: 0 })
  assert.equal(gitQueueStats(recordDir).pending, 0)
  assert.match(gitLog(recordDir), /test: commit queued during the turn/, 'queued commit is in git when the stop resolves')
  assert.equal(server.listening, false)
})

test('a client that disconnects mid-turn does not make a stop look clean before the turn is committed', async (t) => {
  withStudioKey(t)
  const { recordDir } = birthTempBeing(t, 'stop-disconnect')
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: recordDir, encoding: 'utf8' }).trim()

  const turnStarted = deferred()
  const releaseTurn = deferred()
  const server = createBrainServer({
    recordDir,
    speakImpl: async (params) => {
      turnStarted.resolve()
      await releaseTurn.promise
      return {
        reply: 'an answer nobody is waiting for',
        modelId: 'stand-in',
        provider: 'openai-compat',
        room: params.room,
        trial: false,
        composed: null,
        tools: [],
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 },
      }
    },
  })
  const port = await listen(server)

  // A raw private request whose client goes away while the turn is still running.
  const body = JSON.stringify({ room: 'studio', message: 'are you still there' })
  const socket = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  socket.on('error', () => {})
  socket.write(
    `POST /api/owner/chat HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${STUDIO_KEY}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  )
  await turnStarted.promise
  socket.destroy()
  await sleep(100) // the server has seen the socket close

  let settled = null
  const stopping = stopBrainServer(server, { graceMs: 10_000 }).then((r) => (settled = r))
  await sleep(300)
  assert.equal(settled, null, 'the stop waits for the turn whose client went away')

  releaseTurn.resolve()
  const result = await stopping
  assert.deepEqual(result, { clean: true, cutRequests: 0, commitsDrained: true, cutRuns: 0 })
  // Committed by the time the stop reports clean.
  const log = execFileSync('git', ['log', '--format=%s', `${headBefore}..HEAD`], { cwd: recordDir, encoding: 'utf8' })
  assert.match(log, /memory\(studio\): private-room turn/)
  const day = new Date().toISOString().slice(0, 10)
  const committed = execFileSync('git', ['show', `HEAD:rooms/studio/transcripts/${day}.jsonl`], { cwd: recordDir, encoding: 'utf8' })
  assert.ok(committed.includes('an answer nobody is waiting for'))
})

test('a turn longer than the grace period is cut and reported as not clean', async (t) => {
  withStudioKey(t)
  const { recordDir } = birthTempBeing(t, 'stop-cut')

  const turnStarted = deferred()
  const never = new Promise(() => {})
  const server = createBrainServer({
    recordDir,
    speakImpl: async () => {
      turnStarted.resolve()
      await never
    },
  })
  const port = await listen(server)

  const inFlight = ownerChat(port, 'this will not finish').then(
    (r) => ({ status: r.status }),
    (err) => ({ error: err })
  )
  await turnStarted.promise

  const startedAt = Date.now()
  const result = await stopBrainServer(server, { graceMs: 200 })
  const elapsed = Date.now() - startedAt
  assert.deepEqual(result, { clean: false, cutRequests: 1, commitsDrained: true, cutRuns: 0 })
  assert.ok(elapsed >= 190 && elapsed < 2000, `stop should end near the deadline, took ${elapsed}ms`)

  const outcome = await inFlight
  assert.ok(outcome.error, 'the cut request gets no answer: its connection is closed')
})

test('a turn ending a hair before the deadline still gets its queued commit into git', async (t) => {
  withStudioKey(t)
  const { recordDir } = birthTempBeing(t, 'stop-late-commit')
  const graceMs = 300

  const turnStarted = deferred()
  let stopStartedAt = 0
  const server = createBrainServer({
    recordDir,
    speakImpl: async () => {
      turnStarted.resolve()
      // End the turn ~20ms before the deadline, leaving a commit that needs well over 20ms.
      while (!stopStartedAt) await sleep(5)
      await sleep(Math.max(0, stopStartedAt + graceMs - 20 - Date.now()))
      fs.mkdirSync(path.join(recordDir, 'notes'), { recursive: true })
      fs.writeFileSync(path.join(recordDir, 'notes', 'late.md'), 'written at the end of the grace period\n', 'utf8')
      void enqueueGitOp(recordDir, () => sleep(400))
      void enqueueGitOp(recordDir, async () => gitCommitRecord(recordDir, ['notes/late.md'], 'test: commit queued at the deadline', {}))
      return { reply: 'just in time', modelId: 'stand-in', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
    },
  })
  const port = await listen(server)

  const inFlight = ownerChat(port, 'finish near the deadline')
  await turnStarted.promise
  stopStartedAt = Date.now()
  const stopping = stopBrainServer(server, { graceMs })

  const res = await inFlight
  assert.equal(res.status, 200)
  assert.equal((await res.json()).reply, 'just in time')

  const result = await stopping
  const elapsed = Date.now() - stopStartedAt
  assert.deepEqual(result, { clean: true, cutRequests: 0, commitsDrained: true, cutRuns: 0 })
  assert.ok(elapsed > graceMs, `the commit ran past the grace period on the floor (took ${elapsed}ms)`)
  assert.ok(elapsed < graceMs + COMMIT_DRAIN_FLOOR_MS, `and finished inside it (took ${elapsed}ms)`)
  assert.match(gitLog(recordDir), /test: commit queued at the deadline/)
})

test('an idle server with a kept-alive connection stops promptly', async (t) => {
  const { recordDir } = birthTempBeing(t, 'stop-idle')
  const server = createBrainServer({ recordDir, speakImpl: async () => ({ reply: 'unused', modelId: 'x', toolCalls: [] }) })
  const port = await listen(server)

  const agent = new http.Agent({ keepAlive: true })
  t.after(() => agent.destroy())
  const status = await new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/healthz', agent }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      .on('error', reject)
  })
  assert.equal(status, 200)
  await sleep(20)
  const socketsBefore = Object.values(agent.freeSockets).flat().length
  assert.equal(socketsBefore, 1, 'a kept-alive idle connection is open before the stop')

  const startedAt = Date.now()
  const result = await stopBrainServer(server, { graceMs: 30_000 })
  const elapsed = Date.now() - startedAt
  assert.deepEqual(result, { clean: true, cutRequests: 0, commitsDrained: true, cutRuns: 0 })
  assert.ok(elapsed < 1000, `idle stop should be prompt, took ${elapsed}ms`)
})

test('a sheltered being refuses the same paths while stopping as before', async (t) => {
  const { recordDir } = birthTempBeing(t, 'stop-sheltered')

  assert.deepEqual(
    SHELTERED_ALLOWED_EXACT.map((e) => `${e.method} ${e.path}`),
    ['GET /health', 'GET /healthz', 'GET /api/manifest', 'POST /api/owner/chat', 'POST /api/studio/chat',
      'GET /talk', 'GET /talk/room', 'GET /talk/picture', 'POST /talk/enter', 'POST /talk/say'],
    'nothing passes a closed door but liveness, the private rooms, and a page that names nobody'
  )

  withStudioKey(t)
  const turnStarted = deferred()
  const releaseTurn = deferred()
  const server = createBrainServer({
    recordDir,
    speakImpl: async () => {
      turnStarted.resolve()
      await releaseTurn.promise
      return { reply: 'done', modelId: 'stand-in', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
    },
  })
  const port = await listen(server)

  const refusedPaths = [
    ['GET', '/api/public/opener'],
    ['POST', '/api/public/chat'],
    ['GET', '/.well-known/spirit-mind.json'],
    ['GET', '/api/spirit-index/passport.json'],
    ['GET', '/not-a-route'],
  ]
  for (const [method, route] of refusedPaths) {
    const before = await fetch(`http://127.0.0.1:${port}${route}`, { method })
    assert.equal(before.status, 403, `${method} ${route} refused before the stop`)
    await before.arrayBuffer()
  }

  // Hold the stop open with a private turn in flight, then send requests on connections opened before it.
  const inFlight = ownerChat(port, 'keep the stop open')
  await turnStarted.promise
  const late = []
  for (const [method, route] of refusedPaths) late.push(await partialRequest(port, method, route))
  const stopping = stopBrainServer(server, { graceMs: 5_000 })
  for (const p of late) p.finish()
  for (let i = 0; i < late.length; i++) {
    const r = parseRaw(await late[i].response)
    const [method, route] = refusedPaths[i]
    assert.equal(r.status, 403, `${method} ${route} still refused (403, not 503) while stopping`)
    assert.equal(JSON.parse(r.body).error, 'sheltered_gestation')
    assert.equal(r.headers.connection, 'close')
  }
  releaseTurn.resolve()
  assert.equal((await inFlight).status, 200)
  assert.deepEqual(await stopping, { clean: true, cutRequests: 0, commitsDrained: true, cutRuns: 0 })
})

test('SOL27_STOP_GRACE_SEC parsing falls back to the default for missing or bad values', () => {
  assert.equal(stopGraceSecFromEnv(undefined), 150)
  assert.equal(stopGraceSecFromEnv(''), 150)
  assert.equal(stopGraceSecFromEnv('abc'), 150)
  assert.equal(stopGraceSecFromEnv('-3'), 150)
  assert.equal(stopGraceSecFromEnv('0'), 0)
  assert.equal(stopGraceSecFromEnv('2.5'), 2.5)
})

/** Start `npm run brain` equivalent as a child process; resolves with the child and its bound port. */
async function spawnBrain(t, recordDir, extraEnv = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-graceful-stop-cwd-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const child = spawn(process.execPath, [BRAIN_ENTRY], {
    cwd,
    env: offlineEnv(
      {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: cwd,
        SOL27_RECORD_DIR: recordDir,
        SOL27_BRAIN_HOST: '127.0.0.1',
        SOL27_BRAIN_PORT: '0',
        SOL27_ROOM_KEY_STUDIO: STUDIO_KEY,
        ...extraEnv,
      },
      {}
    ),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
  child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  const startedAt = Date.now()
  while (!/listening on http:\/\/127\.0\.0\.1:(\d+)/.test(stdout)) {
    if (Date.now() - startedAt > 10_000) throw new Error(`brain did not start: ${stderr}`)
    if (child.exitCode !== null) throw new Error(`brain exited early: ${stderr}`)
    await sleep(25)
  }
  const port = Number(stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)[1])
  return { child, port, exited, output: () => ({ stdout, stderr }) }
}

/** A loopback stand-in for a local model server that accepts a request and never answers. */
async function hangingModelServer(t) {
  const hit = deferred()
  const server = http.createServer(() => hit.resolve())
  const port = await listen(server)
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${port}`, hit: hit.promise }
}

/** The agent plays on that server's model. */
function playLocally(recordDir) {
  fs.writeFileSync(path.join(recordDir, 'models.json'), JSON.stringify({ default: 'local:stand-in' }))
}

function startLocalModelTurn(port) {
  return fetch(`http://127.0.0.1:${port}/api/owner/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${STUDIO_KEY}` },
    body: JSON.stringify({ room: 'studio', message: 'hold on' }),
  }).catch(() => null)
}

test('process: SIGTERM on an idle brain exits 0', async (t) => {
  const { recordDir } = birthTempBeing(t, 'stop-proc-idle')
  const brain = await spawnBrain(t, recordDir)
  const res = await fetch(`http://127.0.0.1:${brain.port}/healthz`)
  assert.equal(res.status, 200)
  await res.arrayBuffer()
  brain.child.kill('SIGTERM')
  const { code } = await brain.exited
  assert.equal(code, 0, brain.output().stderr)
  assert.match(brain.output().stdout, /stopped cleanly/)
})

test('process: a turn past SOL27_STOP_GRACE_SEC is cut, reported on stderr, and the exit is non-zero', async (t) => {
  const { recordDir } = birthTempBeing(t, 'stop-proc-cut')
  playLocally(recordDir)
  const model = await hangingModelServer(t)
  const brain = await spawnBrain(t, recordDir, { SOL27_LOCAL_URL: model.url, SOL27_STOP_GRACE_SEC: '0.5' })
  void startLocalModelTurn(brain.port)
  await model.hit
  const startedAt = Date.now()
  brain.child.kill('SIGTERM')
  const { code } = await brain.exited
  assert.equal(code, 1)
  assert.ok(Date.now() - startedAt < 5000)
  assert.match(brain.output().stderr, /stop was forced after 0\.5s: cut 1 request\(s\) in flight; record commits drained/)
})

test('process: a second signal during the grace period exits at once', async (t) => {
  const { recordDir } = birthTempBeing(t, 'stop-proc-twice')
  playLocally(recordDir)
  const model = await hangingModelServer(t)
  const brain = await spawnBrain(t, recordDir, { SOL27_LOCAL_URL: model.url, SOL27_STOP_GRACE_SEC: '60' })
  void startLocalModelTurn(brain.port)
  await model.hit
  brain.child.kill('SIGTERM')
  await sleep(200)
  assert.equal(brain.child.exitCode, null, 'still waiting on the turn in flight after the first signal')
  const startedAt = Date.now()
  brain.child.kill('SIGINT')
  const { code } = await brain.exited
  assert.equal(code, 2)
  assert.ok(Date.now() - startedAt < 2000, 'second signal exits without waiting for the grace period')
  assert.match(brain.output().stderr, /second SIGINT during stop: exiting now without waiting/, 'the line reaches a piped stderr')
})
