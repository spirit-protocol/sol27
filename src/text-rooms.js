// Rooms for non-visual entries that the compiler routes into rec.texts (media-less audio, datasets, specifications).
//
// Dependency-free ESM shared by the compiler, query engine, room views and the browser, so every surface agrees on
// which hall holds which entry. Each such modality gets its own practice-hall place (place.textModality); the
// Writing hall (no textModality) keeps everything else. A record compiled before these halls existed has no
// textModality places, so its Writing hall keeps every text exactly as before.

export const TEXT_ROOMS = Object.freeze({
  audio: Object.freeze({
    placeId: 'audio-hall',
    title: 'Audio Logs',
    kindLabel: 'Audio Log',
    singular: 'recording',
    plural: 'recordings',
    roomLabel: 'Audio logs and listening notes published without a playable file.',
  }),
  dataset: Object.freeze({
    placeId: 'dataset-hall',
    title: 'Datasets',
    kindLabel: 'Dataset',
    singular: 'dataset',
    plural: 'datasets',
    roomLabel: 'Published datasets, indexes, and structured snapshots.',
  }),
  specification: Object.freeze({
    placeId: 'specification-hall',
    title: 'Specifications',
    kindLabel: 'Specification',
    singular: 'specification',
    plural: 'specifications',
    roomLabel: 'Authored specifications, protocols, and policy instructions.',
  }),
})

export const TEXT_ROOM_MODALITIES = Object.freeze(Object.keys(TEXT_ROOMS))

/** The text-room modality of a compiled text ('audio' | 'dataset' | 'specification'), or null for writing. */
export function textRoomModality(t) {
  if (!t || t.kind === 'self-canon') return null
  const m = String(t.modality ?? t.kind ?? '').trim().toLowerCase()
  return Object.hasOwn(TEXT_ROOMS, m) ? m : null
}

/** Real kind to show for a text in one of these rooms ('Dataset', 'Specification', 'Audio Log'), else null. */
export function textKindLabel(t) {
  const m = textRoomModality(t)
  return m ? TEXT_ROOMS[m].kindLabel : null
}

export function countLabelFor(modality, n) {
  const room = TEXT_ROOMS[modality]
  return `${Number(n).toLocaleString()} ${n === 1 ? room.singular : room.plural}`
}

function separateModalities(rec) {
  return new Set((rec?.places ?? []).filter((p) => p?.kind === 'practice-hall' && p.textModality).map((p) => p.textModality))
}

/** The texts a practice-hall place holds. */
export function textsForPlace(rec, place) {
  const texts = (rec?.texts ?? []).filter((t) => t && t.kind !== 'self-canon')
  if (place?.textModality) return texts.filter((t) => textRoomModality(t) === place.textModality)
  const separate = separateModalities(rec)
  if (separate.size === 0) return texts
  return texts.filter((t) => !separate.has(textRoomModality(t)))
}

/** The practice-hall place that holds a (non self-canon) text, or null. */
export function practicePlaceForText(rec, t) {
  const halls = (rec?.places ?? []).filter((p) => p?.kind === 'practice-hall')
  const m = textRoomModality(t)
  return (m && halls.find((p) => p.textModality === m)) || halls.find((p) => !p.textModality) || null
}
