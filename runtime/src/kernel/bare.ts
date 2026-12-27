/**
 * A photo without what stands in it unseen (`runtime/src/kernel/bare.ts`): the place and the time a phone
 * writes, names, notes, a small copy of the photo as it was before it was cut, whatever hangs on after its end.
 * What is needed to draw it stays: the picture itself, its colours, and in a JPEG which way up it is. Nothing is
 * drawn anew. Parts it does not know are left out.
 */
type Take = (part: Buffer) => void

const JPEG_COLOURS = [[0xe0, 'JFIF\0'], [0xe2, 'ICC_PROFILE\0'], [0xee, 'Adobe']] as const
const PNG_DRAWS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT'])
const WEBP_DRAWS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP'])

/** Which way up it is (2 to 8), from the block a camera writes, or 1. */
function turned(exif: Buffer): number {
  try {
    const tiff = exif.subarray(6)
    const little = tiff.toString('latin1', 0, 2) === 'II'
    const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
    const list = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
    for (let i = 0; i < u16(list); i++) {
      const at = list + 2 + i * 12
      if (u16(at) === 0x0112) return u16(at + 8)
    }
  } catch {
    // a block that ends too early says nothing
  }
  return 1
}
/** A block that says only that. */
const saysTurned = (way: number): Buffer => Buffer.concat([Buffer.from([0xff, 0xe1, 0, 34]), Buffer.from('Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0', 'latin1'), Buffer.from([way, 0, 0, 0, 0, 0, 0])])

function jpeg(b: Buffer, take: Take): void {
  take(b.subarray(0, 2))
  let at = 2
  while (at < b.length) {
    if (b[at] !== 0xff) throw new Error('no marker')
    const kind = b[at + 1]
    if (kind === 0xff) {
      at += 1
      continue
    }
    if (kind === 0xd9) return take(b.subarray(at, at + 2))
    const end = at + 2 + b.readUInt16BE(at + 2)
    if (end < at + 4 || end > b.length) throw new Error('cut')
    const begins = (words: string) => b.toString('latin1', at + 4, at + 4 + words.length) === words
    if (kind === 0xe1 && begins('Exif\0\0')) {
      const way = turned(b.subarray(at + 4, end))
      if (way >= 2 && way <= 8) take(saysTurned(way))
    } else if ((kind < 0xe0 || kind > 0xef) && kind !== 0xfe ? true : JPEG_COLOURS.some(([k, words]) => k === kind && begins(words))) {
      take(b.subarray(at, end))
    }
    at = end
    if (kind !== 0xda) continue
    // The picture itself runs on to the next marker; one that breaks off in it is still a picture.
    while (at < b.length && !(b[at] === 0xff && b[at + 1] !== 0 && !(b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7))) at++
    take(b.subarray(end, at))
  }
}

function png(b: Buffer, take: Take): void {
  take(b.subarray(0, 8))
  for (let at = 8; at < b.length; ) {
    const end = at + 12 + b.readUInt32BE(at)
    if (end > b.length) throw new Error('cut')
    const kind = b.toString('latin1', at + 4, at + 8)
    if (PNG_DRAWS.has(kind)) take(b.subarray(at, end))
    if (kind === 'IEND') return
    at = end
  }
}

function webp(b: Buffer, take: Take): void {
  const whole = Math.min(b.length, 8 + b.readUInt32LE(4))
  for (let at = 12; at < whole; ) {
    const size = b.readUInt32LE(at + 4)
    const end = at + 8 + size + (size % 2)
    if (at + 8 + size > b.length) throw new Error('cut')
    const kind = b.toString('latin1', at, at + 4)
    const part = Buffer.from(b.subarray(at, end))
    // The first part says which others there are: no longer the camera's block, nor the notes.
    if (kind === 'VP8X') part[8] &= ~0x0c
    if (WEBP_DRAWS.has(kind)) take(part)
    at = end
  }
}

/** Null when it is not a whole picture of its kind, so that nobody knows what else it holds. */
export function bare(b: Buffer, mediaType: string): Buffer | null {
  const parts: Buffer[] = []
  try {
    if (mediaType === 'image/webp') {
      webp(b, (part) => parts.push(part))
      const head = Buffer.from(b.subarray(0, 12))
      head.writeUInt32LE(4 + parts.reduce((sum, p) => sum + p.length, 0), 4)
      parts.unshift(head)
    } else {
      ;(mediaType === 'image/png' ? png : jpeg)(b, (part) => parts.push(part))
    }
  } catch {
    return null
  }
  return Buffer.concat(parts)
}
