// One resolved vocabulary for every being, so labels are not hardcoded to visual artists.
//
// Dependency-free ESM shared by the Node compiler (tools/record/universal-compiler.mjs, tools/room-view.mjs)
// and the browser (src/*.js). It lives in src/ because the static exporter ships src/*.js and never ships tools/.
//
// The compiler resolves the map once and writes it to rec.agent.vocabulary; the browser reads it back through
// labelsFor(rec) instead of re-deriving it.

// The artist preset IS the wording this repo used before vocabulary existed. Keep it byte-identical so existing
// artist records render and compile exactly as before.
export const VOCABULARY_PRESETS = Object.freeze({
  artist: Object.freeze({
    agentRole: 'Artist / Cultural Agent',
    workContributorRole: 'Artist',
    nameFallback: 'Artist',
    selfLabel: 'Artist / Agent',
    statementLabel: 'Artist Statement',
    rulingLabel: 'Artist Ruling',
    rulingsLabel: 'Artist Rulings',
    talkEventLabel: 'Artist Talk',
  }),
  neutral: Object.freeze({
    agentRole: 'Cultural Agent',
    workContributorRole: 'Creator',
    nameFallback: 'Agent',
    selfLabel: 'Agent',
    statementLabel: 'Statement',
    rulingLabel: 'Ruling',
    rulingsLabel: 'Rulings',
    talkEventLabel: 'Talk',
  }),
})

export const VOCABULARY_KEYS = Object.freeze(Object.keys(VOCABULARY_PRESETS.neutral))

const cleanString = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')

/**
 * Resolve the label map for one being. Most specific wins:
 *   1. agent.vocabulary per-key overrides (known keys, non-empty strings only)
 *   2. agent.roleLabel (e.g. "Field Researcher") drives the role and the labels derived from it
 *   3. a preset named exactly by agent.category ('artist' or 'neutral')
 *   4. inferred: 'artist' when the public record has visual works, otherwise 'neutral'
 * @param {object} agent  raw agent.json (or any object carrying those keys)
 * @param {{ hasVisualWorks?: boolean }} opts
 * @returns {Record<string, string>} flat map with every key in VOCABULARY_KEYS
 */
export function resolveVocabulary(agent = {}, { hasVisualWorks = false } = {}) {
  const a = agent && typeof agent === 'object' ? agent : {}
  const category = cleanString(a.category).toLowerCase()
  const presetName = Object.hasOwn(VOCABULARY_PRESETS, category) ? category : (hasVisualWorks ? 'artist' : 'neutral')
  const out = { ...VOCABULARY_PRESETS[presetName] }

  const role = cleanString(a.roleLabel)
  if (role) {
    out.agentRole = role
    out.workContributorRole = role
    out.nameFallback = role
    out.selfLabel = role
    out.statementLabel = `${role} Statement`
    out.rulingLabel = `${role} Ruling`
    out.rulingsLabel = `${role} Rulings`
    out.talkEventLabel = `${role} Talk`
  }

  const overrides = a.vocabulary && typeof a.vocabulary === 'object' && !Array.isArray(a.vocabulary) ? a.vocabulary : {}
  for (const key of VOCABULARY_KEYS) {
    const v = cleanString(overrides[key])
    if (v) out[key] = v
  }
  return out
}

// Same set as VISUAL_WORK_MODALITIES in tools/record/normalizers.mjs (src/ cannot import tools/, which the static
// export does not ship).
const VISUAL_MODALITIES = new Set(['artwork', 'edition', 'live-work', 'film'])

/**
 * Browser accessor: the compiled record's resolved labels. A record compiled before rec.agent.vocabulary existed
 * is resolved the way the compiler would: artist labels when it holds visual works, neutral otherwise. A work with
 * no modality counts as visual, since older compiled records only carried modality on non-visual works.
 */
export function labelsFor(rec) {
  const v = rec?.agent?.vocabulary
  if (v && typeof v === 'object') return { ...VOCABULARY_PRESETS.neutral, ...v }
  const hasVisualWorks = (rec?.works ?? []).some((w) => {
    const m = String(w?.modality ?? '').trim().toLowerCase()
    return !m || VISUAL_MODALITIES.has(m)
  })
  return resolveVocabulary(rec?.agent ?? {}, { hasVisualWorks })
}
