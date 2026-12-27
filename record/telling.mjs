/**
 * Who a row is kept for (`record/telling.mjs`). The kernel and every exporter read rows through this.
 *
 * `telling` is the one word on who may hear a row. Some records also name a person in a field of its
 * own (`"stays_with": "ada"`, `"confided_to": ["ada"]`). A named person always wins: such a row reads
 * as if its `telling` said that it stays with ada, whatever its `telling` or `public` do say. Two people, or a name that
 * is no room's, and it reads as nobody's: no room and no public place gets it.
 */
const NAMES = /^\s*(?:stays_?with|confided(?:_?(?:to|by))?)\s*$/i
const NAMED = /^(?:stays_with|confided):/i
export const NOBODY = 'stays_with:?'

const isRow = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What its naming fields hold, also in an object inside it. */
const whoIn = (row) => Object.entries(row).flatMap(([k, v]) => (NAMES.test(k) ? v : isRow(v) ? whoIn(v) : []))

export function keptFor(row) {
  if (!isRow(row)) return row
  const named = whoIn(row).filter((v) => v !== null && v !== undefined && v !== false && v !== '')
  if (named.length === 0) return row
  const said = String(row.telling ?? '').trim()
  if (NAMED.test(said)) named.push(said)
  const who = new Set(named.map((v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(NAMED, '') : '?')))
  const [one] = who
  return { ...row, telling: who.size === 1 && /^[a-z0-9_-]+$/.test(one) ? `stays_with:${one}` : NOBODY, public: false }
}

/**
 * Who a row in the folder of a private room (`rooms/<room>/`) is for. What lies in a person's folder is for
 * that person's room and no other, whatever it says; when it says that it is somebody else's, it is nobody's.
 */
export function keptForInRoom(row, room) {
  const said = String(keptFor(row)?.telling ?? '').trim()
  if (room === 'studio') return said || 'private_self'
  return NAMED.test(said) && said.toLowerCase().replace(NAMED, '') !== room.toLowerCase() ? NOBODY : `stays_with:${room}`
}

/** Whether that room itself is told of it. */
export const heardInRoom = (row, room) => (room === 'studio' ? !NAMED.test(keptForInRoom(row, room)) : keptForInRoom(row, room) !== NOBODY)

/** The same for a whole text: the person its front matter names, else the `telling` it gives, else `fallback`. */
export const tellingOfText = (text, fallback) => keptForInFrontMatter(text) ?? /^telling:\s*([a-zA-Z0-9._:-]+)/m.exec(text.slice(0, 400))?.[1] ?? fallback

/** The same as `keptFor`, for the front matter of a text. Null when it names nobody. */
export function keptForInFrontMatter(text) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  const row = {}
  const lines = front.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    const [, key, value] = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(line) ?? []
    if (!key || !(NAMES.test(key) || /^telling\s*:/.test(line))) continue
    // A list on the lines below: more than this reads, so nobody's.
    const said = value === '' ? (/^\s*-/.test(lines[i + 1] ?? '') ? '?' : null)
      : /^(?:false|null|~|\[\s*\])$/.test(value) ? null : value.replace(/^\[(.*)\]$/, '$1').replace(/["']/g, '')
    row[key] = [row[key], said].filter(Boolean).join(',') || null
  }
  const kept = keptFor(row)
  return kept !== row ? kept.telling : NAMED.test(row.telling ?? '') ? row.telling : null
}
