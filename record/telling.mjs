/**
 * Who a row or a text is kept for (`record/telling.mjs`). The kernel, the move into a home and every exporter ask here.
 *
 * `telling` is the one word on who may hear a row. Some records also name a person in a field of its
 * own (`"stays_with": "ada"`, `"confided_to": ["ada"]`). A named person always wins: such a row reads
 * as if its `telling` said that it stays with ada, whatever its `telling` or `public` do say. Two people, or a name that
 * is no room's, and it reads as nobody's: no room and no public place gets it.
 *
 * Case and spaces never decide who somebody is. A mark that cannot be read closes, and `public` counts only as it is.
 */
const NAMES = /^\s*(?:stays[_-]?with|confided(?:[_-]?(?:to|by))?)\s*$/i
const NAMED = /^(?:stays_with|confided):/
export const NOBODY = 'stays_with:?'

const isRow = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Whose name this is, as an id. Null when nothing is written there, `?` when it is no id. */
export function idOf(name) {
  if (name === undefined || name === null || name === false) return null
  const id = typeof name === 'string' ? name.trim().toLowerCase() : '?'
  return id === '' ? null : /^[a-z0-9_-]+$/.test(id) ? id : '?'
}

/** A `telling` as it was written, with the person in it as an id. */
function markOf(said) {
  if (said === undefined || said === null) return said
  if (typeof said !== 'string') return NOBODY
  const [, kind, name] = /^\s*(stays[_ -]?with|confided|room)\s*:(.*)$/is.exec(said) ?? []
  if (!kind) return said
  const id = idOf(name) ?? '?'
  return id === '?' ? NOBODY : `${/^stays/i.test(kind) ? 'stays_with' : kind.toLowerCase()}:${id}`
}

/** What its naming fields hold, also in an object inside it. */
const whoIn = (row) => Object.entries(row).flatMap(([k, v]) => (NAMES.test(k) ? v : isRow(v) ? whoIn(v) : []))

export function keptFor(row) {
  if (!isRow(row)) return row
  const telling = markOf(row.telling)
  const who = new Set(whoIn(row).map((v) => (typeof v === 'string' ? idOf(v.replace(/^\s*(?:stays[_ -]?with|confided)\s*:/i, '')) : idOf(v))).filter((id) => id !== null))
  if (who.size === 0) return telling === row.telling ? row : { ...row, telling }
  if (NAMED.test(telling ?? '')) who.add(telling.replace(NAMED, ''))
  const [one] = who
  return { ...row, telling: who.size === 1 && one !== '?' ? `stays_with:${one}` : NOBODY, public: false }
}

/**
 * Who a row in the folder of a private room (`rooms/<room>/`) is for. What lies in a person's folder is for
 * that person's room and no other, whatever it says; when it says that it is somebody else's, it is nobody's.
 */
export function keptForInRoom(row, room) {
  const said = String(keptFor(row)?.telling ?? '').trim()
  if (room === 'studio') return said || 'private_self'
  return NAMED.test(said) && said.replace(NAMED, '') !== idOf(room) ? NOBODY : `stays_with:${room}`
}

/** Whether that room itself is told of it. */
export const heardInRoom = (row, room) => (room === 'studio' ? !NAMED.test(keptForInRoom(row, room)) : keptForInRoom(row, room) !== NOBODY)

/** What a text says of who it is for, as a row: from its front matter, or else a `telling:` in its first lines. */
export function frontOf(text) {
  const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  const read = (lines, wanted) => {
    const row = {}
    for (const [i, line] of lines.entries()) {
      const [, key, value] = /^\s*([A-Za-z_-]+)\s*:\s*(.*?)\s*$/.exec(line) ?? []
      const name = /^(?:telling|room)$/i.test(key) ? key.toLowerCase() : key
      if (!wanted(name)) continue
      // A list on the lines below: more than this reads, so nobody's.
      const said = value === '' ? (/^\s*-/.test(lines[i + 1] ?? '') ? '?' : null)
        : /^(?:false|null|~|\[\s*\])$/.test(value) ? null : value.replace(/\s+#.*$/, '').replace(/^\[(.*)\]$/, '$1').replace(/["']/g, '')
      row[name] = [...new Set([row[name], said].filter(Boolean))].join(',') || null
    }
    return row
  }
  const row = read(front.split(/\r?\n/), (name) => ['telling', 'room'].includes(name) || NAMES.test(name))
  return row.telling ? row : { ...row, ...read(text.slice(0, 400).split(/\r?\n/), (name) => name === 'telling') }
}

/** Who may hear a whole text: the person it names, else the `telling` it gives, else `fallback`. */
export const tellingOfText = (text, fallback) => keptFor(frontOf(text)).telling || fallback
