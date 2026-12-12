#!/usr/bin/env node
/** Interactive entry point for the existing single-being birth workflow. */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { birthBeing } from './birth-being.ts'

async function main() {
  if (process.argv.length > 2) throw new Error('For command-line options, use npm run birth instead.')
  const outDir = path.join(os.homedir(), '.sol27', 'beings')
  const input = createInterface({ input: process.stdin, output: process.stdout, crlfDelay: Infinity })
  const lines = input[Symbol.asyncIterator]()
  async function ask(prompt: string) {
    process.stdout.write(prompt + ' ')
    const line = await lines.next()
    if (line.done) throw new Error('Input closed. Nothing created.')
    return line.value.trim()
  }

  try {
    console.log('Create one private being. No model, payment or public server will start.')
    console.log('Local folder  ' + outDir)
    const agentId = await ask('Short ID (lowercase letters, digits and hyphens, e.g. kestrel)')
    const displayName = await ask('Display name')
    const practiceSummary = await ask('What will this being work on?')
    const coCreatorName = await ask('Your co-creator credit (name or alias, recorded in Git)')
    if (!agentId || !displayName || !practiceSummary || !coCreatorName) {
      throw new Error('All four fields are required. Nothing created.')
    }
    const statement = 'I consent to create ' + agentId + ' in sheltered gestation.'
    if (await ask(statement + ' Type yes to confirm.') !== 'yes') {
      console.log('Cancelled. Nothing created.')
      return
    }
    const { conception } = birthBeing({
      agentId, displayName, practiceSummary, coCreatorName, outDir,
      coCreatorConsent: statement, coCreatorConsentDate: new Date().toISOString().slice(0, 10),
      starterRoot: path.resolve(import.meta.dirname, '../..'),
    })
    console.log('Verified and restored a test copy. Public doors are closed.')
    console.log('Record  ' + conception.recordDir)
    console.log('Next, write your origin letter in ' + conception.chapterOneOriginLetterPath)
  } finally {
    input.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  main().catch(err => {
    console.error(err.message)
    process.exitCode = 1
  })
}
