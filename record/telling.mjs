/**
 * Who a row is kept for (`record/telling.mjs`). The kernel and every exporter read rows through this.
 *
 * `telling` is the one word on who may hear a row. Some records also name a person in a field of its
 * own (`"stays_with": "ada"`, `"confided_to": ["ada"]`). A named person always wins: such a row reads
 * as if its `telling` said that it stays with ada, whatever its `telling` or `public` do say. Two people, or a name that
 * is no room's, and it reads as nobody's: no room and no public place gets it.
 */
const NAMES = /^(?:stays_?with|confided(?:_?to)?)$/i
const NAMED = /^(?:stays_with|confided):/i
export const NOBODY = 'stays_with:?'

const isRow = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

export function keptFor(row) {
  if (!isRow(row)) return row
  const fields = Object.keys(row).filter((k) => NAMES.test(k))
  if (fields.length === 0) return row
  const named = fields.flatMap((k) => row[k]).filter((v) => v !== null && v !== undefined && v !== false && v !== '')
  if (named.length === 0) return row
  const said = String(row.telling ?? '').trim()
  if (NAMED.test(said)) named.push(said)
  const who = new Set(named.map((v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(NAMED, '') : '?')))
  const [one] = who
  return { ...row, telling: who.size === 1 && /^[a-z0-9_-]+$/.test(one) ? `stays_with:${one}` : NOBODY, public: false }
}

/** The same, for the front matter of a text. Null when it names nobody. */
export function keptForInFrontMatter(text) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  const row = {}
  const lines = front.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    const [, key, value] = /^([A-Za-z_]+):\s*(.*?)\s*$/.exec(line) ?? []
    if (!key || !(NAMES.test(key) || key === 'telling')) continue
    // A list on the lines below: more than this reads, so nobody's.
    if (value === '') row[key] = /^\s*-/.test(lines[i + 1] ?? '') ? '?' : null
    else row[key] = /^(?:false|null|~|\[\s*\])$/.test(value) ? null : value.replace(/^\[(.*)\]$/, '$1').replace(/["']/g, '')
  }
  const kept = keptFor(row)
  return kept === row ? null : kept.telling
}
