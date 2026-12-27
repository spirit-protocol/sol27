/**
 * What the agent sees in its private rooms (house fact `pictures`, off until an owner turns it on).
 *
 * A photo or a paper that a person shows it is before it whole in that turn. The file is kept in the
 * room, `rooms/<room>/shown/`; the talk holds only its name, and `look_at` brings it back. The
 * pictures of its own works come with the works, when `recall` is asked for them by id.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { bare } from './bare.ts'
import { readJsonl } from './index.ts'
import type { Picture } from './makers/maker.ts'
import { asMaterial } from './material.ts'
import { flushFolder, noteRoomWrite, type ToolContext, type ToolOutcome } from './tools.ts'

/** As a door gives it. What kind of file it is, is read from the file itself. */
export interface ShownInput {
  name: string
  /** Base64. */
  data: string
}
interface Shown {
  name: string
  file: string
  mediaType: string
  bytes: Buffer
}

export const MOST_AT_ONCE = 4
/** The makers take a picture of 5 MB once it is base64. */
export const MOST_BYTES = 3_750_000
/** A longer paper is cut here, and says so. */
const MOST_WORDS = 150_000

const KINDS: Array<[ext: string, mediaType: string, is: (b: Buffer) => boolean]> = [
  ['png', 'image/png', (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  ['jpg', 'image/jpeg', (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  ['webp', 'image/webp', (b) => /^RIFF.{4}WEBP/s.test(b.toString('latin1', 0, 12))],
  ['pdf', 'application/pdf', (b) => b.toString('latin1', 0, 5) === '%PDF-'],
  ['txt', 'text/plain', (b) => b.length > 0 && !b.includes(0) && Buffer.from(b.toString('utf8')).equals(b)],
]

/** The files, read and known for what they are, or one plain sentence on why they cannot be shown. */
export function openShown(input: readonly ShownInput[]): Shown[] | string {
  if (input.length > MOST_AT_ONCE) return `Up to ${MOST_AT_ONCE} pictures or papers can be shown at once, and these are ${input.length}.`
  const out: Shown[] = []
  for (const given of input) {
    const name = String(given?.name ?? '').replace(/[\p{Cc}\p{Cf}\s"[\]]+/gu, ' ').trim().slice(0, 100) || 'a file'
    const bytes = Buffer.from(String(given?.data ?? ''), 'base64')
    if (bytes.length > MOST_BYTES) return `"${name}" is ${(bytes.length / 1e6).toFixed(1)} MB, and the most is ${MOST_BYTES / 1e6} MB. Save it smaller and show it again.`
    const kind = KINDS.find(([, , is]) => is(bytes))
    if (!kind) return `"${name}" cannot be shown. A picture has to be a PNG, JPEG or WebP, and a paper a PDF or plain text.`
    // Whichever door it came through, and whatever that door did with it first.
    const kept = kind[1].startsWith('image/') ? bare(bytes, kind[1]) : bytes
    if (!kept) return `"${name}" cannot be shown: the picture is broken. Save it again as a PNG or JPEG.`
    out.push({ name, file: `${crypto.createHash('sha256').update(kept).digest('hex').slice(0, 12)}.${kind[0]}`, mediaType: kind[1], bytes: kept })
  }
  return out
}

const folder = (recordDir: string, room: string) => path.join(recordDir, 'rooms', room, 'shown')

/** Kept before the line that names them, and committed with it. The same file twice is one file. */
export function keepShown(recordDir: string, room: string, shown: readonly Shown[]): void {
  const dir = folder(recordDir, room)
  for (const { file, bytes } of shown) {
    const to = path.join(dir, file)
    if (fs.existsSync(to)) continue
    fs.mkdirSync(dir, { recursive: true })
    if (!noteRoomWrite(recordDir, room, to)) throw new Error('the pending-write journal could not be written')
    const half = `${to}.${process.pid}.part`
    fs.writeFileSync(half, bytes, { flush: true })
    fs.renameSync(half, to)
    flushFolder(dir)
  }
}

/** For the model: pictures as pictures, and the words of a paper as somebody else's words. */
export function forModel(shown: readonly Omit<Shown, 'file'>[]): { images: Picture[]; papers: string } {
  const isText = (s: { mediaType: string }) => s.mediaType === 'text/plain'
  return {
    images: shown.filter((s) => !isText(s)).map((s) => ({ label: `"${s.name}":`, mediaType: s.mediaType, data: s.bytes.toString('base64') })),
    papers: shown
      .filter(isText)
      .map((s) => {
        const text = s.bytes.toString('utf8')
        return `\n\n${asMaterial(text.length > MOST_WORDS ? `${text.slice(0, MOST_WORDS)}\n[Cut here: it was ${text.length} characters.]` : text, `the paper "${s.name}"`)}`
      })
      .join(''),
  }
}

/** The pictures of works that this room may see, as `recall` found them: the first ones, as many as fit. */
export function picturesOf(recordDir: string, ids: readonly string[]): Picture[] {
  const wanted = readJsonl<{ id: string; title?: string; assets?: Array<{ sha256?: string; label?: string }> }>(path.join(recordDir, 'works/works.jsonl')).filter((w) => ids.includes(w.id))
  const out = new Map<string, Picture>()
  for (const w of wanted) {
    for (const { sha256 = '', label } of Array.isArray(w.assets) ? w.assets : []) {
      if (out.size === MOST_AT_ONCE || !/^[0-9a-f]{64}$/.test(sha256)) continue
      const dir = path.join(recordDir, 'cas/sha256', sha256.slice(0, 2))
      const name = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.startsWith(sha256))
      if (!name || fs.statSync(path.join(dir, name)).size > MOST_BYTES) continue
      const bytes = fs.readFileSync(path.join(dir, name))
      const mediaType = KINDS.find(([, , is]) => is(bytes))?.[1]
      if (mediaType?.startsWith('image/')) out.set(sha256, { label: `"${w.title ?? w.id}"${label ? `, ${label}` : ''}:`, mediaType, data: bytes.toString('base64') })
    }
  }
  return [...out.values()]
}

/** The tool `look_at`: what was shown in this room, in front of the agent again. */
export function lookAt(input: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const file = String(input.file ?? '')
  const kind = KINDS.find(([ext]) => new RegExp(`^[0-9a-f]{12}\\.${ext}$`).test(file))
  const at = path.join(folder(ctx.recordDir, ctx.room), file)
  if (!kind || !fs.existsSync(at)) return { ok: false, summary: 'Nothing by that name was shown in this room. The name stands beside the message it came with.' }
  const { images, papers } = forModel([{ name: file, mediaType: kind[1], bytes: fs.readFileSync(at) }])
  return { ok: true, outside: true, summary: papers || 'Here it is again.', images }
}
