/** `npm run life`, whole: every step a person would type, on a made-up agent, with stand-ins for the makers. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

test("one agent's life holds from birth to stop, and an environment full of keys and settings does not reach it", () => {
  const root = path.join(import.meta.dirname, '..')
  const res = spawnSync(process.execPath, [path.join(root, 'runtime/life/life.mjs')], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, OPENAI_API_KEY: 'not-to-be-used', SOL27_RECORD_DIR: '/nowhere', SOL27_ADMIN_TOKEN: 'not-to-be-used' },
  })
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /\n38 checks, all of them hold\.\n$/)
})
