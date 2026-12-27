/**
 * Runs the real, unchanged program against the stand-ins:
 *
 *   STAND_IN_MIND=/path/to/mind.mjs node --import ./runtime/stand-ins/preload.mjs runtime/src/brain-service.ts --house=<home>
 *
 * The mind file's default export is `mind` (see `makers.mjs`); it may also export `log` and `down`.
 * The home still needs a key for each maker it uses; any made-up word will do. Nothing leaves the machine.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { standInFetch } from './makers.mjs'

const file = process.env.STAND_IN_MIND
if (!file) throw new Error('Set STAND_IN_MIND to the file that says what the stand-in model does.')
const { default: mind, log, down } = await import(pathToFileURL(path.resolve(file)).href)
globalThis.fetch = standInFetch({ mind, log, down })
