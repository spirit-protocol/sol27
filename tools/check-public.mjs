#!/usr/bin/env node
/**
 * The leak check: refuses what must never reach a public repository.
 *
 *   npm run check:public                              tracked, staged and new (not ignored) files
 *   npm run check:public -- --commits <base>..<head>  also that range: messages, authors, file names, and every
 *                                                     version of a file it holds (a leak removed again
 *                                                     in the next commit is still pushed)
 *   npm run check:public -- --install-hook            check what goes out before each `git push`
 *
 * It says where and what kind, never the value: its output is public too.
 * Exceptions: tools/check-public.exceptions. Private names: see `privateWords` below.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const HOOK_MARK = 'sol27: the leak check'
const HOOK = `#!/bin/sh
# ${HOOK_MARK} (npm run check:public -- --install-hook). Delete this file to remove it.
[ -f tools/check-public.mjs ] || { echo "Leak check skipped: this branch does not have it." >&2; exit 0; }
exec node tools/check-public.mjs --pre-push "$1"
`

// --- What a leak looks like -------------------------------------------------------------------

/** Text that says of itself that it is made up. */
const MADE_UP = /example|placeholder|your[-_]|dummy|fake|invented|planted|redacted|x{6}|12345678|process\.env/i
/** A long stretch of mixed letters and digits: what a machine writes. People write words-with-hyphens-7. */
const looksRandom = (v) => !MADE_UP.test(v) && v.split(/[-_.:/\\]/).some((part) => part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part))

/** Domains nobody owns (RFC 2606), and the two this program gives its own agents' commits. */
const INVENTED_DOMAIN = /(?:^|\.)(?:example(?:\.(?:com|org|net))?|invalid|test|localhost|sol27\.local|cultural-agent\.local)$/i
const NOT_A_MAILBOX = /^(?:noreply|no-reply|git)@|@users\.noreply\.github\.com$/i
const FILE_ENDING = /\.(?:png|jpe?g|webp|gif|svg|avif|m?[jt]s|css|json|html)$/i

/** Addresses that name no particular machine: this one, link-local, documentation, multicast, whole networks. */
const NOBODYS_IP = /^(?:0|127|22[4-9]|2[3-5]\d)\.|^169\.254\.|^192\.0\.2\.|^198\.51\.100\.|^203\.0\.113\.|\.0$/
const isIpv4 = (ip) => ip.split('.').every((n) => Number(n) <= 255 && String(Number(n)) === n)

/** Each rule: what to say, and patterns; a match counts when the optional test on it says so. */
const RULES = {
  secret: {
    says: 'this looks like a real key, token or password. Take it out, and replace it at its maker: it must count as known.',
    find: [
      [/(?<![A-Za-z0-9])(?:sk-(?:ant|proj|svcacct|admin|or)-|sk_live_|sk_test_|rk_live_|whsec_|github_pat_|xox[a-z]-|xapp-|xai-|tskey-|GOCSPX-|ya29\.)[\w-]{16,}/g, ([v]) => !MADE_UP.test(v)],
      [/(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|(?:npm|hf)_[A-Za-z0-9]{30,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}|\d{15,20}-[A-Za-z0-9]{35,}|\d{8,10}:AA[\w-]{30,})/g, ([v]) => !MADE_UP.test(v)],
      [/(?<![\w+/])A{20,23}[A-Za-z0-9%]{50,}/g],
      [/hooks\.slack\.com\/services\/T\w+\/B\w+\/\w+/g],
      [/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g],
      [/(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g],
      [/\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*[ \t]*[=:][ \t]*["'`]?([^\s"'`$<>{}(),;]{16,})/g, (m) => looksRandom(m[1])],
      [/(?:key|token|secret|password|passwd|credential)s?["']?\s*[=:]\s*["'`]([^\s"'`$<>{}]{16,})["'`]/gi, (m) => looksRandom(m[1])],
      [/\bBearer\s+([\w.~+/=-]{20,})/g, (m) => looksRandom(m[1])],
      [/:\/\/[^\s/:@"'`]+:([^\s/@"'`]{8,})@/g, (m) => looksRandom(m[1])],
    ],
  },
  email: {
    says: 'an e-mail address that may be somebody\'s. Use one at example.com or .invalid.',
    find: [
      [/[\w.%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![\w-])/g, ([v, host]) => !INVENTED_DOMAIN.test(host) && !NOT_A_MAILBOX.test(v) && !FILE_ENDING.test(v)],
    ],
  },
  author: {
    says: 'an e-mail address that may be somebody\'s own. Set git config user.email to your GitHub noreply address, and make the commit again.',
  },
  network: {
    says: 'a network address or machine name. Use 127.0.0.1, 192.0.2.x or a name under example.com.',
    find: [
      [/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)/g, ([v]) => isIpv4(v) && !NOBODYS_IP.test(v)],
      [/(?<![\w:])(?:f[cd][0-9a-f]{2}|fe80):[0-9a-f:]*[0-9a-f](?![\w:])/gi],
      [/(?<![\w-])[\w-]+\.ts\.net\b/gi],
      [/(?<![\w./@-])[A-Za-z0-9][\w-]*\.local(?![\w-]|\.\w|\()/g, ([v]) => !INVENTED_DOMAIN.test(v)],
    ],
  },
  'home-path': {
    says: 'a path in somebody\'s home folder. Use a relative path or <home>.',
    find: [
      [/(?<![\w.])(?:\/|[A-Z]:\\+)(?:Users|home)[/\\]+(?!(?:you|user|username|name|me|node|runner|shared)\b)[A-Za-z0-9]/g],
      [/-Users-(?!(?:you|user|username|name|me)\b)[A-Za-z0-9]+-/g], // the same, as tools fold it into one folder name
    ],
  },
  cloud: {
    says: 'a cloud account or machine number. Use 123456789012.',
    find: [
      [/\barn:aws[\w-]*:[\w-]*:[\w-]*:(\d{12})\b/g, (m) => !/^(?:123456789012|111122223333|0{12})$/.test(m[1])],
      [/\b(\d{12})\.dkr\.ecr\./g, (m) => m[1] !== '123456789012'],
      [/\bACCOUNT(?:_ID)?["']?\s*[=:]\s*["']?(\d{12})\b/gi, (m) => m[1] !== '123456789012'],
      [/\bi-[0-9a-f]{17}\b/g],
    ],
  },
  'room-words': {
    says: 'a line marked private to one room (stays_with, confided, private_self). It belongs in the agent\'s own folder.',
    find: [[/\b(?:stays_with|confided):[A-Za-z0-9][\w-]*/gi], [/"telling"\s*:\s*"private_self"/g]],
  },
  // The next two look at the file's name only.
  'secret-file': {
    says: 'a file that holds secrets by its name. Take it out, and replace what was in it.',
    names: /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)[^/]*|secrets\.env|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx|p8))$/i,
  },
  'private-folder': {
    says: 'part of an agent\'s private folder. It belongs in the agent\'s own repository, not here.',
    names: /(?:^|\/)(?:rooms|sealed|keys|\.cache)\/|(?:^|\/)self\/self-memory\.md$/i,
  },
  'private-word': { says: 'a word on your private list.' },
}

// --- Private names ----------------------------------------------------------------------------

/**
 * A public list of private names would itself be the leak. So they come from a file git ignores,
 * `.hygiene-denylist.local` (here, or in the main checkout when this is a linked worktree), or from
 * PUBLIC_CHECK_WORDS. One word or name per line; `#` starts a comment; `exact:Name` also minds case.
 */
function privateWords() {
  const files = [ROOT, path.dirname(path.resolve(ROOT, git('rev-parse', '--git-common-dir').trim()))]
    .map((dir) => path.join(dir, '.hygiene-denylist.local'))
  const file = files.find((f) => fs.existsSync(f))
  const lines = `${file ? fs.readFileSync(file, 'utf8') : ''}\n${process.env.PUBLIC_CHECK_WORDS || ''}`
    .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  return lines.map((line) => {
    const exact = line.startsWith('exact:')
    const parts = unaccented(exact ? line.slice(6) : line).split(/[\s_.-]+/).filter(Boolean)
    // "Jane Doe" is also jane-doe, janeDoe, jane_doe, and Jane at the end of one line with Doe on the next.
    const body = parts.map((p) => p.replace(/[^\p{L}\p{N}]/gu, '\\$&')).join('(?:[\\s_.*#/+-]|%20)*')
    return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, exact ? 'gu' : 'giu')
  })
}

const unaccented = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[øØłŁß]/g, (c) => ({ ø: 'o', Ø: 'O', ł: 'l', Ł: 'L', ß: 'ss' })[c])
const splitCamel = (s) => s.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')

// --- Looking ----------------------------------------------------------------------------------

const lineAt = (text, index) => text.slice(0, index).split('\n').length

/** Every [rule, line] found in a text. */
function lookAt(whole) {
  // An address that is public on purpose is taken out first; every other word beside it is still looked at.
  const text = PUBLIC_ADDRESSES.reduce((t, address) => t.replace(new RegExp(`(?<![\\w.@-])${address.replaceAll('.', '\\.')}(?![\\w@-]|\\.\\w)`, 'g'), ''), whole)
  const found = []
  for (const [rule, { find = [] }] of Object.entries(RULES)) {
    for (const [re, counts = () => true] of find) {
      for (const m of text.matchAll(re)) if (counts(m)) found.push([rule, lineAt(text, m.index)])
    }
  }
  if (WORDS.length) {
    const plain = unaccented(text)
    for (const version of [plain, splitCamel(plain)]) {
      for (const re of WORDS) for (const m of version.matchAll(re)) found.push(['private-word', lineAt(version, m.index)])
    }
  }
  return found
}

/** A file as text. From a picture or other binary, only its readable stretches (a camera's or a tool's notes). */
function asText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le')
  if (!buf.subarray(0, 8000).includes(0)) return buf.toString('utf8')
  return (buf.toString('latin1').match(/[\x20-\x7e]{16,}/g) || []).join(' ')
}

const hits = new Map()
let looked = 0

function report(rule, file, line, note = '') {
  if (file && EXCEPTIONS.some((e) => e.rule === rule && (e.path.endsWith('/') ? file.startsWith(e.path) : file === e.path))) return
  // The name of a file may itself hold the found value.
  const masked = file.split('/').map((part) => (lookAt(part).length ? '***' : part)).join('/')
  const where = lookAt(masked).length ? '***' : masked
  const key = `${rule} ${file || note} ${line}`
  if (!hits.has(key)) hits.set(key, `${where}${line ? `${where ? ':' : 'line '}${line}` : ''}${note}  [${rule}] ${RULES[rule].says}`)
}

function checkName(file, note = '') {
  for (const [rule, { names }] of Object.entries(RULES)) if (names?.test(file)) report(rule, file, 0, `${note} (its name)`)
  for (const [rule] of lookAt(file)) report(rule, file, 0, `${note} (its name)`)
}

function checkContent(file, buf, note = '') {
  looked++
  for (const [rule, line] of lookAt(asText(buf))) report(rule, file, line, note)
}

/** Files as they stand: on disk, plus the staged version where it differs from the one on disk. */
function checkFiles() {
  for (const file of names('ls-files', '-z', '--cached', '--others', '--exclude-standard')) {
    checkName(file)
    const full = path.join(ROOT, file)
    const stat = fs.lstatSync(full, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) checkContent(file, Buffer.from(fs.readlinkSync(full)))
    else if (stat?.isFile()) checkContent(file, fs.readFileSync(full))
  }
  const changed = new Set(names('diff', '--name-only', '--no-renames', '-z'))
  const staged = names('ls-files', '-z', '--stage')
    .map((row) => /^(\d+) (\w+) \d\t([^]*)$/.exec(row))
    .filter(([, mode, , file]) => changed.has(file) && mode !== '160000')
  readBlobs(staged.map(([, , sha, file]) => ({ sha, file, note: ' (staged)' })))
}

/** A commit carries its author's and its committer's address for good, and nothing on screen says so. */
function checkAuthors(commits) {
  for (const commit of commits.filter((c) => c.trim())) {
    const [sha, author, committer] = commit.trim().split('\n')
    for (const [who, address] of [['author', author], ['committer', committer]]) {
      if (!lookAt(address || '').length) continue
      // On a pull request the address is out already, and it is the sender's own to show.
      if (process.env.CI) console.log(`Commit ${sha.slice(0, 9)}: its ${who}'s e-mail address is public.`)
      else report('author', '', 0, `The ${who} of commit ${sha.slice(0, 9)}`)
    }
  }
}

/** Commits: their messages, and the name and content of every file version they bring. */
function checkCommits(range) {
  const log = (...args) => git('-c', 'log.showSignature=false', '-c', 'log.showRoot=true', 'log', '-z', ...args, ...range, '--')
  const commits = log('--format=%H%n%B').split('\0').filter((c) => c.trim())
  for (const commit of commits) {
    const [sha, ...message] = commit.trimStart().split('\n')
    for (const [rule, line] of lookAt(message.join('\n'))) report(rule, '', line, ` of the message of commit ${sha.slice(0, 9)}`)
  }
  checkAuthors(log('--format=%H%n%ae%n%ce').split('\0'))
  const blobs = new Map()
  let commit = ''
  const parts = log('--format=%x01%H', '--raw', '--no-abbrev', '--no-renames', '-m').split('\0')
  parts.forEach((part, i) => {
    commit = /\x01(\w+)/.exec(part)?.[1] || commit
    const row = /:\d{6} (\d{6}) \w+ (\w+) [A-Z]$/.exec(part)
    if (!row) return
    const [, mode, sha] = row
    const file = parts[i + 1]
    const note = ` (in commit ${commit.slice(0, 9)})`
    checkName(file, note)
    if (mode !== '000000' && mode !== '160000') blobs.set(`${sha} ${file}`, { sha, file, note })
  })
  readBlobs([...blobs.values()])
  return commits.length
}

function readBlobs(blobs) {
  if (!blobs.length) return
  const out = run(['cat-file', '--batch'], { input: blobs.map((b) => `${b.sha}\n`).join('') })
  let at = 0
  for (const { file, note } of blobs) {
    const eol = out.indexOf(10, at)
    const size = Number(out.toString('utf8', at, eol).split(' ')[2])
    if (!(size >= 0)) throw new Refusal('A file version of that range is missing from this clone. Fetch it first.')
    checkContent(file, out.subarray(eol + 1, eol + 1 + size), note)
    at = eol + 1 + size + 1
  }
}

// --- Git, exceptions, the hook ----------------------------------------------------------------

class Refusal extends Error {}

function run(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, maxBuffer: 2 ** 30, stdio: ['pipe', 'pipe', 'ignore'], ...opts })
}
const git = (...args) => run(args).toString('utf8')
const names = (...args) => [...new Set(git(...args).split('\0').filter(Boolean))]
function hasCommit(sha) {
  try {
    run(['cat-file', '-e', `${sha}^{commit}`])
    return true
  } catch {
    return false
  }
}

function readExceptions() {
  const file = path.join(ROOT, 'tools/check-public.exceptions')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((line, i) => {
    if (!line.trim() || line.startsWith('#')) return []
    const [rule, where, ...why] = line.trim().split(/\s+/)
    if (rule === 'public-address' && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(where) && why.length) {
      PUBLIC_ADDRESSES.push(where)
      return []
    }
    if (!RULES[rule] || !where || !why.length) throw new Refusal(`tools/check-public.exceptions:${i + 1} needs a known rule, a path and a reason.`)
    return [{ rule, path: where }]
  })
}

function installHook() {
  const file = path.resolve(ROOT, git('rev-parse', '--git-path', 'hooks').trim(), 'pre-push')
  // A hooks folder shared by other repositories, or a hook that is already there, is not ours to change.
  const own = file.startsWith(fs.realpathSync(path.resolve(ROOT, git('rev-parse', '--git-common-dir').trim())) + path.sep)
  if (!own || (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(HOOK_MARK))) {
    throw new Refusal('This clone already has its own pre-push hook or hooks folder. Add this line to it: node tools/check-public.mjs --pre-push "$1"')
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, HOOK, { mode: 0o755 })
  console.log('Installed: every `git push` from this clone now runs the leak check over what goes out.')
}

/** What a push sends: git gives the hook `<local ref> <local sha> <remote ref> <remote sha>` lines. */
function checkPush(remote) {
  let commits = 0
  for (const line of fs.readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
    const [, local, ref, theirs] = line.split(' ')
    if (/^0+$/.test(local)) continue // deleting a branch sends nothing
    for (const [rule] of lookAt(ref)) report(rule, '', 0, 'The name of the branch or tag')
    commits += checkCommits([local, '--not', ...(hasCommit(theirs) ? [theirs] : []), `--remotes=${remote}`])
  }
  return commits
}

let ROOT = process.cwd()
let WORDS = []
let EXCEPTIONS = []
const PUBLIC_ADDRESSES = []

function main([flag, value]) {
  try {
    ROOT = git('rev-parse', '--show-toplevel').trim()
  } catch {
    throw new Refusal('This is not a git repository, so there is nothing to check.')
  }
  if (flag === '--install-hook') return installHook()
  WORDS = privateWords()
  EXCEPTIONS = readExceptions()
  let commits = 0
  if (flag === '--pre-push' && value) {
    commits = checkPush(value)
  } else if (!flag) {
    checkFiles()
  } else if (flag === '--commits' && /^[^.\s-][^\s]*\.\.[^.\s][^\s]*$/.test(value || '')) {
    const [base, head] = value.split('..')
    if (!hasCommit(head)) throw new Refusal('The last commit of that range is not in this clone. Fetch it first.')
    checkFiles()
    // A new or rewritten branch has no known start: then look at all of it.
    commits = checkCommits(hasCommit(base) ? [head, '--not', base] : [head])
  } else {
    throw new Refusal('Use: npm run check:public [-- --commits <base>..<head> | -- --install-hook]')
  }
  if (!WORDS.length) console.log('No private word list here (.hygiene-denylist.local or PUBLIC_CHECK_WORDS), so private names were not looked for.')
  if (hits.size) {
    console.error([...hits.values()].join('\n'))
    console.error(`\nLeak check: ${hits.size} found. This repository is public: take them out, of the commits too. If one is truly invented, say so in tools/check-public.exceptions.`)
    process.exitCode = 1
  } else {
    console.log(`Leak check: nothing private in ${looked} ${commits ? `file versions and ${commits} commits` : 'files'}.`)
  }
}

try {
  main(process.argv.slice(2))
} catch (err) {
  // Never git's own words: they repeat what was asked.
  console.error(err instanceof Refusal ? err.message : `The leak check could not finish (${err.code || err.name}), so nothing was cleared.`)
  process.exitCode = 2
}
