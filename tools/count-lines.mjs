#!/usr/bin/env node
/** How much one agent loads to wake up. The brake we watch: it should shrink. `npm run count` */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const START = 'runtime/src/brain-service.ts'
const linesOf = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').length - 1

/** Follow relative imports written out in full. Those inside `import('./x')` load only when reached; `import type` loads nothing. */
function follow(start, seen, later) {
  if (seen.has(start)) return
  seen.add(start)
  const text = fs.readFileSync(path.join(ROOT, start), 'utf8')
  const at = (spec) => path.posix.join(path.posix.dirname(start), spec)
  for (const m of text.matchAll(/\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g)) later.add(at(m[1]))
  for (const m of text.matchAll(/^\s*(?:(?:import|export)\b(?!\s+type\b)[^'"`;]*?\bfrom\s*|import\s*)['"](\.[^'"]+)['"]/gm)) follow(at(m[1]), seen, later)
}

const show = (label, files) => {
  const total = [...files].reduce((sum, f) => sum + linesOf(f), 0)
  console.log(`${label.padEnd(34)}${String([...files].length).padStart(4)} files ${total.toLocaleString('en-US').padStart(8)} lines`)
}

const awake = new Set()
const later = new Set()
follow(START, awake, later)
const onDemand = new Set()
for (const file of later) follow(file, onDemand, later) // `later` grows while we walk it

const code = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter((f) => /\.(?:ts|mjs|js)$/.test(f) && fs.existsSync(path.join(ROOT, f)))
show('One agent, to wake up', awake)
show('  loaded later, only if needed', [...onDemand].filter((f) => !awake.has(f)))
show('Whole program', code.filter((f) => !f.startsWith('test/')))
show('Tests', code.filter((f) => f.startsWith('test/')))
