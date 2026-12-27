import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const CHECK = path.join(REPO_ROOT, 'tools/check-public.mjs')

/** Nothing of the person running the tests: no word list, no git settings. */
const cleanEnv = (extra = {}) => ({
  PATH: process.env.PATH,
  HOME: os.tmpdir(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  ...extra,
})

function run(cwd, cmd, args, env) {
  const r = spawnSync(cmd, args, { cwd, env: cleanEnv(env), encoding: 'utf8' })
  return { code: r.status, out: r.stdout + r.stderr }
}
const check = (dir, args = [], env) => run(dir, process.execPath, [CHECK, ...args], env)

function git(dir, ...args) {
  const r = run(dir, 'git', args)
  assert.equal(r.code, 0, r.out)
  return r.out.trim()
}

function write(dir, file, content) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), content)
}

function commit(dir, message) {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '--allow-empty', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}

/** A small clean repository with one commit. */
function newRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sol27-public-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q', '-b', 'main')
  write(dir, 'README.md', 'A small thing.\n')
  commit(dir, 'first')
  return dir
}

function assertRefused(result, rule, value, where) {
  assert.equal(result.code, 1, `${rule} was let through:\n${result.out}`)
  assert.ok(result.out.includes(`[${rule}]`), `expected [${rule}] in:\n${result.out}`)
  assert.ok(result.out.includes(where), `expected ${where} in:\n${result.out}`)
  assert.ok(!result.out.includes(value), `${rule}: the output repeats what it found`)
}

// Planted leaks, put together from pieces so this file holds none itself.
const R = 'q7Rk2mXv9LpT4sWz8NbY3cHd6FgJ5aQe1UoK' // 36 letters and digits
const LEAKS = [
  ['secret', 'an Anthropic key', 'sk-' + `ant-api03-${R}`],
  ['secret', 'an OpenAI key', 'sk-' + `proj-${R}`],
  ['secret', 'an older OpenAI key', 'sk-' + R],
  ['secret', 'a Google key', 'AI' + `zaSy${R.slice(0, 33)}`],
  ['secret', 'a GitHub token', 'gh' + `p_${R}`],
  ['secret', 'a fine-grained GitHub token', 'github' + `_pat_${R}`],
  ['secret', 'an AWS key id', 'AK' + 'IAQ7RK2MXV9LPT4SWZ'],
  ['secret', 'a Slack token', 'xo' + `xb-2210987654-${R}`],
  ['secret', 'an X bearer token', 'A'.repeat(22) + R + '%2B' + R],
  ['secret', 'an X access token', '1734567890987654321' + `-${R}Abcd`],
  ['secret', 'a private key', '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----'],
  ['secret', 'a JWT', `ey${'J'}${R}.ey${'J'}${R}.${R}`],
  ['secret', 'a setting with a value', 'WEATHER_API' + `_KEY=${R}`, R],
  ['secret', 'a password in code', 'const db = { pass' + `word: "${R}" }`, R],
  ['email', 'an address', 'write to jo.miller' + '@gmail.com'],
  ['network', 'a private address', 'ssh 192.' + '168.4.17'],
  ['network', 'a tailnet address', 'http://100.' + '101.12.9:4000'],
  ['network', 'a tailnet name', 'studio-box.tail1234' + '.ts.net'],
  ['network', 'a machine name', 'ping jos-laptop' + '.local'],
  ['home-path', 'a Mac home folder', 'see /Us' + 'ers/jomiller/notes'],
  ['home-path', 'a Linux home folder', 'cd /ho' + 'me/jomiller'],
  ['cloud', 'an account number', 'arn:aws:iam::' + '481516234299:role/deploy'],
  ['room-words', 'a private line', '{"telling":"stays_' + 'with:jo","text":"x"}'],
  ['room-words', 'a confided line', 'telling: confi' + 'ded:jo'],
]

test('each kind of leak is refused by file and line, without repeating it', async (t) => {
  const dir = newRepo(t)
  for (const [rule, name, line, value = line] of LEAKS) {
    await t.test(name, () => {
      write(dir, 'notes/a.txt', `fine\n${line}\nfine\n`)
      assertRefused(check(dir), rule, value, 'notes/a.txt:2 ')
    })
  }
})

test('look-alikes that give nothing away pass', (t) => {
  const dir = newRepo(t)
  write(dir, 'notes/a.md', [
    'ANTHROPIC_API_KEY=sk-ant-your-key-goes-here',
    'ANTHROPIC_API_KEY=${{ secrets.ANTHROPIC_API_KEY }}',
    'const apiKey = process.env.WEATHER_API_KEY2 || ""',
    'SOL27_ADMIN_TOKEN=admin-token-long-enough-1',
    'const GUIDE_KEY = "museum.guideMode.version-12"',
    'clara@example.com, git@github.com:someone/thing.git, noreply@github.com, icon@2x.png',
    'http://127.0.0.1:4840 0.0.0.0 192.0.2.10 10.0.0.0/8 three@0.187.0 v1.2.3',
    'read .env.local and settings.local.json',
    '/Users/you/museum, /home/node/app, https://example.com/home/page',
    'arn:aws:iam::123456789012:role/deploy arn:aws:s3:::$BUCKET/*',
    'Private rooms use `stays_with:<person>` or `confided:*`; he confided: later.',
    `sha256: ${'0f1e2d3c'.repeat(8)}`,
  ].join('\n'))
  write(dir, '.env.example', 'ANTHROPIC_API_KEY=\n')
  write(dir, 'src/keys.ts', 'export {}\n')
  const result = check(dir)
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /No private word list here/)
})

test('secret files and an agent\'s private folder are refused by name', (t) => {
  for (const [rule, file] of [
    ['secret-file', '.env'],
    ['secret-file', 'app/.env.production'],
    ['secret-file', 'home/secrets.env'],
    ['secret-file', 'server.pem'],
    ['private-folder', 'reed/rooms/studio/today.md'],
    ['private-folder', 'sealed/box.json'],
    ['private-folder', 'reed/keys/history.jsonl'],
    ['private-folder', 'reed/self/self-memory.md'],
  ]) {
    const dir = newRepo(t)
    write(dir, file, 'x\n')
    git(dir, 'add', '-Af')
    const result = check(dir)
    assert.equal(result.code, 1, file)
    assert.ok(result.out.includes(`${file} (its name)  [${rule}]`), result.out)
  }
})

test('it reads staged and new files, and leaves ignored ones alone', (t) => {
  const dir = newRepo(t)
  const leak = `ssh 10.${'1'}.2.3\n`
  write(dir, '.gitignore', 'mine.txt\n')
  write(dir, 'mine.txt', leak)
  assert.equal(check(dir).code, 0)

  write(dir, 'new.txt', leak)
  assertRefused(check(dir), 'network', leak.trim(), 'new.txt:1')

  git(dir, 'add', 'new.txt')
  write(dir, 'new.txt', 'cleaned on disk, still staged\n')
  assertRefused(check(dir), 'network', leak.trim(), 'new.txt:1 (staged)')
})

test('an exception holds for its file and its rule only, and needs a reason', (t) => {
  const dir = newRepo(t)
  const address = `10.${'1'}.2.3`
  write(dir, 'test/a.txt', address)
  write(dir, 'tools/check-public.exceptions', '# why\nnetwork test/ invented addresses\n')
  assert.equal(check(dir).code, 0)

  write(dir, 'src/a.txt', address)
  assertRefused(check(dir), 'network', address, 'src/a.txt:1')
  fs.rmSync(path.join(dir, 'src/a.txt'))
  write(dir, 'test/a.txt', 'jo.miller' + '@gmail.com')
  assertRefused(check(dir), 'email', 'jo.miller', 'test/a.txt:1')

  write(dir, 'test/a.txt', address)
  // An address that is public on purpose stands anywhere; the same word beside it does not.
  write(dir, 'tools/check-public.exceptions', 'network test/ invented addresses\npublic-address walk.heronname.example shown on purpose\n')
  write(dir, 'NOTE.md', 'See walk.heronname.example.\n')
  const words = { PUBLIC_CHECK_WORDS: 'heronname' }
  assert.equal(check(dir, [], words).code, 0, check(dir, [], words).out)
  write(dir, 'NOTE.md', 'See walk.heronname.example, by Heronname.\n')
  assertRefused(check(dir, [], words), 'private-word', 'Heronname', 'NOTE.md')
  // Nor does a mailbox at that address, or another address under it.
  for (const near of ['jo@walk.heronname.example', 'inner.walk.heronname.example', 'walk.heronname.example.evil.example']) {
    write(dir, 'NOTE.md', `See ${near}.\n`)
    assert.equal(check(dir, [], words).code, 1, near)
  }
  fs.rmSync(path.join(dir, 'NOTE.md'))
  write(dir, 'tools/check-public.exceptions', 'network test/\n')
  assert.equal(check(dir).code, 2)
})

test('with --commits, a leak in a message or in a version already removed is refused', (t) => {
  const dir = newRepo(t)
  const base = git(dir, 'rev-parse', 'HEAD')
  const address = 'jo.miller' + '@gmail.com'
  commit(dir, `Tidy\n\nAs asked by ${address}`)
  const range = `${base}..HEAD`
  assert.equal(check(dir).code, 0, 'the files themselves are clean')
  assertRefused(check(dir, ['--commits', range]), 'email', address, 'line 3 of the message of commit')

  git(dir, 'reset', '-q', '--hard', base)
  write(dir, 'a.txt', address)
  commit(dir, 'add')
  fs.rmSync(path.join(dir, 'a.txt'))
  commit(dir, 'remove')
  assert.equal(check(dir).code, 0)
  assertRefused(check(dir, ['--commits', range]), 'email', address, 'a.txt:1 (in commit')

  git(dir, 'reset', '-q', '--hard', base)
  write(dir, 'sealed/a.txt', 'x')
  commit(dir, 'add')
  git(dir, 'mv', 'sealed/a.txt', 'a.txt')
  commit(dir, 'move')
  assertRefused(check(dir, ['--commits', range]), 'private-folder', address, 'sealed/a.txt (in commit')

  // An unknown start (a new or rewritten branch) means: look at everything.
  assert.equal(check(dir, ['--commits', `${'0'.repeat(40)}..HEAD`]).code, 1)
  // An unknown end can't be checked, so it is not passed.
  assert.equal(check(dir, ['--commits', `${base}..nowhere`]).code, 2)
})

test('with --commits, a personal address as author or committer is refused, and only told of on a pull request', (t) => {
  const dir = newRepo(t)
  const base = git(dir, 'rev-parse', 'HEAD')
  const address = ['ada.nobody', 'mailbox.org'].join('@')
  for (const who of ['author', 'committer']) {
    git(dir, 'checkout', '-q', '-B', who, base)
    const made = run(dir, 'git', ['commit', '-q', '--allow-empty', '-m', 'x'], { [`GIT_${who.toUpperCase()}_EMAIL`]: address })
    assert.equal(made.code, 0, made.out)
    assertRefused(check(dir, ['--commits', `${base}..HEAD`]), 'author', address, `The ${who} of commit`)
    const onCi = check(dir, ['--commits', `${base}..HEAD`], { CI: 'true' })
    assert.equal(onCi.code, 0, onCi.out)
    assert.ok(onCi.out.includes('address is public') && !onCi.out.includes(address))
  }
  git(dir, 'checkout', '-q', '-B', 'fine', base)
  const env = { GIT_AUTHOR_EMAIL: '1234+ada@users.noreply.github.com', GIT_COMMITTER_EMAIL: 'noreply@github.com' }
  assert.equal(run(dir, 'git', ['commit', '-q', '--allow-empty', '-m', 'x'], env).code, 0)
  assert.equal(check(dir, ['--commits', `${base}..HEAD`]).code, 0)
})

test('private words, from the file or the environment, are found but never printed', async (t) => {
  const dir = newRepo(t)
  write(dir, '.gitignore', '.hygiene-denylist.local\n')
  const list = '# ours\nZoë Quillfeather\nBram\nexact:SAGE\n'
  const sources = {
    file: () => (write(dir, '.hygiene-denylist.local', list), {}),
    environment: () => (fs.rmSync(path.join(dir, '.hygiene-denylist.local'), { force: true }), { PUBLIC_CHECK_WORDS: list }),
  }
  for (const [source, prepare] of Object.entries(sources)) {
    await t.test(source, () => {
      const env = prepare()
      for (const text of ['by ZOE QUILLFEATHER', 'zoe-quillfeather', 'const zoeQuillfeather = 1', 'Zoé\nQuillfeather', "Bram's", 'askBramFirst', 'bram_notes', 'SAGE']) {
        write(dir, 'a.txt', `fine\n${text}\n`)
        const result = check(dir, [], env)
        assertRefused(result, 'private-word', text, 'a.txt:2')
        assert.match(result.out, /a word on your private list/)
        assert.doesNotMatch(result.out, /quillfeather|bram|sage\b(?!s)/i)
      }
      write(dir, 'a.txt', 'Zoe, quillfeathers, Bramble, bramante, a sage plant\n')
      const innocent = check(dir, [], env)
      assert.equal(innocent.code, 0, innocent.out)
      assert.doesNotMatch(innocent.out, /No private word list/)
    })
  }
  await t.test('in a file\'s name, a message and a branch', () => {
    const env = { PUBLIC_CHECK_WORDS: 'Bram' }
    const base = commit(dir, 'clean')
    write(dir, 'notes/bram.txt', 'x\n')
    const named = check(dir, [], env)
    assertRefused(named, 'private-word', 'bram', 'notes/*** (its name)')
    fs.rmSync(path.join(dir, 'notes/bram.txt'))
    commit(dir, 'for Bram')
    assertRefused(check(dir, ['--commits', `${base}..HEAD`], env), 'private-word', 'Bram', 'of the message of commit')
  })
})

test('the installed hook stops a push that carries a leak, and lets a clean one go', (t) => {
  const dir = newRepo(t)
  const remote = `${dir}-remote`
  t.after(() => fs.rmSync(remote, { recursive: true, force: true }))
  git(dir, 'init', '-q', '--bare', remote)
  git(dir, 'remote', 'add', 'origin', remote)
  write(dir, 'tools/check-public.mjs', fs.readFileSync(CHECK))
  commit(dir, 'the check')
  const push = (...args) => run(dir, 'git', ['push', '-q', 'origin', ...args], { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, PUBLIC_CHECK_WORDS: 'Bram' })

  assert.equal(check(dir, ['--install-hook']).code, 0)
  assert.equal(check(dir, ['--install-hook']).code, 0, 'installing twice is fine')
  const first = push('main')
  assert.equal(first.code, 0, first.out)

  const leak = 'jo.miller' + '@gmail.com'
  write(dir, 'a.txt', leak)
  commit(dir, 'add')
  assertRefused(push('main'), 'email', leak, 'a.txt:1')
  assert.notEqual(git(dir, 'ls-remote', 'origin', 'main').split('\t')[0], git(dir, 'rev-parse', 'HEAD'))
  assertRefused(push('HEAD:refs/heads/new'), 'email', leak, 'a.txt:1')
  assertRefused(push('HEAD~1:refs/heads/bram-asked'), 'private-word', 'a word on Bram', 'The name of the branch')

  // Somebody's own hook is never replaced.
  write(dir, '.git/hooks/pre-push', '#!/bin/sh\nexit 0\n')
  assert.equal(check(dir, ['--install-hook']).code, 2)
  assert.equal(fs.readFileSync(path.join(dir, '.git/hooks/pre-push'), 'utf8'), '#!/bin/sh\nexit 0\n')
})

test('this repository passes its own leak check', () => {
  // With the maintainer's private words, where there are any.
  const result = check(REPO_ROOT, [], process.env.PUBLIC_CHECK_WORDS ? { PUBLIC_CHECK_WORDS: process.env.PUBLIC_CHECK_WORDS } : {})
  assert.equal(result.code, 0, result.out)
})
