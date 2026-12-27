import { homedir } from 'node:os'
import { resolve } from 'node:path'

/**
 * The folder or file a person named, in full. A leading `~` is their home folder: no shell writes it out after
 * `--to=`, in an answer to a question, or in a file, and as a plain name it would make a folder called `~`.
 * @param {string} typed
 * @param {string} [from] where a path that is not whole begins; this folder when left out
 */
export const typedPath = (typed, from = '') => resolve(from, typed.replace(/^~(?=$|[\\/])/, () => homedir()))
