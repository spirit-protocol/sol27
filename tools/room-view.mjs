// Pure Programmatic Spatial Sight Engine (`cultural-agent.room-view/v1`).
//
// Lets any AI agent "see" and walk a sol27 / SolWorld museum programmatically
// with ZERO PNGs and ZERO Chromium:
//   - `buildRoomView(record, placeOrSlug, opts)` -> deterministic Architectural Room View JSON
//   - `projectRoomView(roomView, pose)`          -> pure-math FOV frustum + bird's-eye ASCII floorplan
//   - `approachTarget(roomView, targetId)`       -> ideal standing pose (~2.2m) facing any work/plaque
//   - `buildLlmsTxt(record, opts)`               -> concise machine-readable `/llms.txt` agent guide
//
// Coordinate & compass conventions (matching Three.js room shell in src/room-kit.js):
//   - Room bounds: x in [-W/2, +W/2] (West -> East), z in [-D, 0] (North far wall -> South entrance)
//   - Compass yaw_deg in [0, 360): 0 = North (-Z), 90 = East (+X), 180 = South (+Z), 270 = West (-X)
//   - Relative bearing_deg in (-180, 180]: negative = left of gaze, positive = right of gaze
import { slugify } from './record/normalizers.mjs'
import { labelsFor } from '../src/vocabulary.js'
import { textKindLabel, textsForPlace } from '../src/text-rooms.js'

export const ROOM_VIEW_SCHEMA_VERSION = 'cultural-agent.room-view/v1'

export function displayRoomKind(kind) {
  const k = String(kind ?? '').trim()
  if (!k || k === 'restaged-room') return 'gallery'
  return k
}

const HEX_SHA_RE = /^[a-f0-9]{7,40}$/i
const CARDINAL_TO_YAW = {
  north: 0,
  n: 0,
  ne: 45,
  northeast: 45,
  east: 90,
  e: 90,
  se: 135,
  southeast: 135,
  south: 180,
  s: 180,
  sw: 225,
  southwest: 225,
  west: 270,
  w: 270,
  nw: 315,
  northwest: 315,
}
const COMPASS_SECTORS = [
  { label: 'N', arrow: '↑', dx: 0, dr: -1 },
  { label: 'NE', arrow: '↗', dx: 1, dr: -1 },
  { label: 'E', arrow: '→', dx: 1, dr: 0 },
  { label: 'SE', arrow: '↘', dx: 1, dr: 1 },
  { label: 'S', arrow: '↓', dx: 0, dr: 1 },
  { label: 'SW', arrow: '↙', dx: -1, dr: 1 },
  { label: 'W', arrow: '←', dx: -1, dr: 0 },
  { label: 'NW', arrow: '↖', dx: -1, dr: -1 },
]

function round2(n) {
  return Math.round(Number(n) * 100) / 100
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

export function normalizeYawDeg(deg) {
  const n = Number(deg)
  if (!Number.isFinite(n)) return 0
  return round1(((n % 360) + 360) % 360)
}

export function wrapBearingDeg(deg) {
  let a = ((Number(deg) + 180) % 360 + 360) % 360 - 180
  if (a <= -180) a += 360
  return a
}

export function compassSectorForYaw(yawDeg) {
  const norm = normalizeYawDeg(yawDeg)
  const idx = Math.floor(((norm + 22.5) % 360) / 45)
  return COMPASS_SECTORS[idx] ?? COMPASS_SECTORS[0]
}

export function yawForCardinal(face) {
  if (typeof face !== 'string') return null
  const key = face.trim().toLowerCase()
  return key in CARDINAL_TO_YAW ? CARDINAL_TO_YAW[key] : null
}

function formatCommitPin(commit) {
  const s = String(commit ?? '').trim()
  if (HEX_SHA_RE.test(s)) return s.slice(0, 7)
  return s || 'local'
}

function cleanExcerpt(text, maxLen = 240) {
  const s = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return null
  if (s.length <= maxLen) return s
  const cut = s.slice(0, maxLen - 1)
  const sp = cut.lastIndexOf(' ')
  return `${(sp > maxLen * 0.6 ? cut.slice(0, sp) : cut).replace(/[,;:\s]+$/, '')}…`
}

function markerForIndex(idx1Based) {
  if (idx1Based >= 1 && idx1Based <= 9) return String(idx1Based)
  if (idx1Based >= 10 && idx1Based <= 35) return String.fromCharCode(55 + idx1Based) // 10->A .. 35->Z
  return '*'
}

function positionCueForBearing(bearingDeg) {
  const abs = Math.abs(bearingDeg)
  if (abs <= 6) return 'dead ahead'
  const rounded = Math.round(abs)
  return bearingDeg < 0 ? `${rounded}° left` : `${rounded}° right`
}

function resolveClearEndWallX({ width, doorWidth = 1.55, obstacles = [], preferredX = 0 }) {
  const halfRoom = width / 2
  const halfDoor = doorWidth / 2
  const margin = 0.16
  const maxAbsX = Math.max(0, halfRoom - halfDoor - margin)
  const clampX = (x) => clamp(x, -maxAbsX, maxAbsX)

  if (!Array.isArray(obstacles) || obstacles.length === 0) return round2(clampX(preferredX))

  const minClearance = (cx) => {
    let minGap = Infinity
    for (const obs of obstacles) {
      const ox = Number(obs?.x) || 0
      const ow = Number(obs?.w) || 1.0
      const gap = Math.abs(cx - ox) - (halfDoor + ow / 2)
      if (gap < minGap) minGap = gap
    }
    return minGap
  }

  const priority = [clampX(preferredX), clampX(halfRoom - 1.1), clampX(-(halfRoom - 1.1))]
  const stepped = []
  for (let x = -maxAbsX; x <= maxAbsX + 1e-6; x += 0.15) {
    stepped.push(clampX(Number(x.toFixed(4))))
  }
  if (!stepped.includes(clampX(maxAbsX))) stepped.push(clampX(maxAbsX))
  stepped.sort((a, b) => Math.abs(a - preferredX) - Math.abs(b - preferredX) || b - a)

  const candidates = [...priority, ...stepped]
  for (const cx of candidates) {
    if (minClearance(cx) >= 0.18) return round2(cx)
  }
  let bestX = clampX(preferredX)
  let bestClr = -Infinity
  for (const cx of candidates) {
    const clr = minClearance(cx)
    if (clr > bestClr + 1e-6) {
      bestClr = clr
      bestX = cx
    }
  }
  return round2(bestX)
}

export function resolvePlace(record, placeOrSlug) {
  const places = Array.isArray(record?.places) ? record.places : []
  if (!places.length) return null
  if (placeOrSlug && typeof placeOrSlug === 'object' && placeOrSlug.id) {
    return places.find((p) => p.id === placeOrSlug.id) ?? placeOrSlug
  }
  const raw = String(placeOrSlug ?? '').trim()
  if (!raw) {
    return places.find((p) => !p.unlisted && !p.railHidden) ?? places[0]
  }
  const low = raw.toLowerCase()
  const sl = slugify(raw, '')
  return (
    places.find((p) => String(p.id ?? '').toLowerCase() === low) ??
    places.find((p) => slugify(p.title, p.id) === sl) ??
    places.find((p) => p.id === `body-${sl}` || p.id === `exh-${sl}`) ??
    places.find((p) => slugify(p.shortRailTitle ?? '', '') === sl) ??
    null
  )
}

function classifyWall(item, W, D) {
  const explicit = String(item?.wall ?? '').trim().toLowerCase()
  if (explicit === 'north' || explicit === 'east' || explicit === 'west' || explicit === 'south') {
    return explicit
  }
  const pos = Array.isArray(item?.pos) ? item.pos : null
  if (pos && pos.length >= 3) {
    const x = Number(pos[0]) || 0
    const z = Number(pos[2]) || -D / 2
    const dWest = Math.abs(x - -W / 2)
    const dEast = Math.abs(x - W / 2)
    const dNorth = Math.abs(z - -D)
    const dSouth = Math.abs(z - 0)
    const min = Math.min(dWest, dEast, dNorth, dSouth)
    if (min === dWest) return 'west'
    if (min === dEast) return 'east'
    if (min === dNorth) return 'north'
    return 'south'
  }
  return 'west'
}

const SURFACE_DEFAULTS = {
  lightbox: { surface: 'lightbox', lit: true, relative_brightness_0_to_10: 8.5, brightness_estimated: true },
  screen: { surface: 'screen', lit: true, relative_brightness_0_to_10: 8.0, brightness_estimated: true },
  'plinth-box': { surface: 'plinth-box', lit: false, relative_brightness_0_to_10: 3.5, brightness_estimated: true },
  print: { surface: 'print', lit: false, relative_brightness_0_to_10: 5.5, brightness_estimated: true },
  plaque: { surface: 'plaque', lit: false, relative_brightness_0_to_10: 4.5, brightness_estimated: true },
  text: { surface: 'text', lit: false, relative_brightness_0_to_10: 4.5, brightness_estimated: true },
}

const SURFACE_ALIASES = {
  lightbox: 'lightbox',
  'light-box': 'lightbox',
  light_box: 'lightbox',
  backlit: 'lightbox',
  'backlit-lightbox': 'lightbox',
  duratrans: 'lightbox',
  screen: 'screen',
  video: 'screen',
  monitor: 'screen',
  projection: 'screen',
  display: 'screen',
  'plinth-box': 'plinth-box',
  plinth_box: 'plinth-box',
  plinth: 'plinth-box',
  box: 'plinth-box',
  vitrine: 'plinth-box',
  object: 'plinth-box',
  edition: 'plinth-box',
  print: 'print',
  'matte-print': 'print',
  photograph: 'print',
  drawing: 'print',
  paper: 'print',
  plaque: 'plaque',
  text: 'text',
  ruling: 'text',
}

function normalizeSurfaceName(raw) {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase().replace(/\s+/g, '-')
  return SURFACE_ALIASES[key] ?? null
}

function claimText(v) {
  if (typeof v === 'string') return v.trim()
  if (v && typeof v === 'object') {
    if (typeof v.value === 'string') return v.value.trim()
    return Object.values(v)
      .filter((x) => typeof x === 'string')
      .join(' ')
      .trim()
  }
  return ''
}

function firstDefinedBoolean(...vals) {
  for (const v of vals) {
    if (typeof v === 'boolean') return v
  }
  return null
}

function firstFiniteNumber(...vals) {
  for (const v of vals) {
    if (v === undefined || v === null || v === '') continue
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

const ARRANGEMENT_ALIASES = {
  'facing-walls': 'facing-walls',
  facing_walls: 'facing-walls',
  facing: 'facing-walls',
  opposite: 'facing-walls',
  'opposite-walls': 'facing-walls',
  opposite_walls: 'facing-walls',
  corridor: 'facing-walls',
  'side-by-side': 'side-by-side',
  side_by_side: 'side-by-side',
  sidebyside: 'side-by-side',
  beside: 'side-by-side',
  adjacent: 'side-by-side',
  unspecified: 'unspecified',
  unknown: 'unspecified',
}

function normalizeArrangement(raw) {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase().replace(/\s+/g, '-')
  return ARRANGEMENT_ALIASES[key] ?? null
}

function extractTone({ item = null, entity = null, isCounterpart = false } = {}) {
  const cpObj =
    (item?.counterpart && typeof item.counterpart === 'object' ? item.counterpart : null) ??
    (entity?.counterpart && typeof entity.counterpart === 'object' ? entity.counterpart : null)
  const rawTone = isCounterpart
    ? (cpObj?.tone ?? item?.presentation?.tone ?? item?.tone ?? entity?.presentation?.tone ?? entity?.tone)
    : (item?.presentation?.tone ?? item?.tone ?? entity?.presentation?.tone ?? entity?.tone)
  if (typeof rawTone === 'string' && rawTone.trim()) {
    const key = rawTone.trim().toLowerCase().replace(/\s+/g, '-')
    if (
      key === 'black-and-white' ||
      key === 'b&w' ||
      key === 'bw' ||
      key === 'monochrome' ||
      key === 'grayscale' ||
      key === 'greyscale'
    ) {
      return 'black-and-white'
    }
    return rawTone.trim()
  }
  const mono = firstDefinedBoolean(
    isCounterpart ? cpObj?.monochrome : null,
    item?.presentation?.monochrome,
    item?.monochrome,
    entity?.presentation?.monochrome,
    entity?.monochrome,
  )
  if (mono === true) return 'black-and-white'
  return null
}

function extractPairedDisplay({ item = null, entity = null, hasCounterpart = false, wall = null }) {
  if (!hasCounterpart) return null
  const explicit = item?.presentation?.paired_display ?? item?.paired_display ?? entity?.presentation?.paired_display ?? null
  const counterpartObj =
    (item?.counterpart && typeof item.counterpart === 'object' ? item.counterpart : null) ??
    (entity?.counterpart && typeof entity.counterpart === 'object' ? entity.counterpart : null)

  const explicitArrangement =
    normalizeArrangement(explicit?.arrangement) ??
    normalizeArrangement(counterpartObj?.arrangement) ??
    normalizeArrangement(item?.presentation?.arrangement) ??
    normalizeArrangement(entity?.presentation?.arrangement)

  const explicitSideBySide = firstDefinedBoolean(
    explicit?.side_by_side,
    explicit?.sideBySide,
    counterpartObj?.side_by_side,
    counterpartObj?.sideBySide,
  )

  const isCorridorHang = String(item?.wall ?? '').trim().toLowerCase() === 'corridor'

  const arrangement =
    explicitArrangement ??
    (explicitSideBySide === true
      ? 'side-by-side'
      : explicitSideBySide === false || isCorridorHang
        ? 'facing-walls'
        : 'unspecified')

  const sideBySide =
    arrangement === 'side-by-side'
      ? true
      : arrangement === 'facing-walls'
        ? false
        : null

  const facingWall =
    arrangement === 'facing-walls' && (wall === 'west' || wall === 'east' || wall === 'north' || wall === 'south')
      ? oppositeWallFor(wall)
      : null

  const rawLabel =
    explicit?.counterpart_title ??
    counterpartObj?.title ??
    entity?.counterpartTitle ??
    entity?.counterpartLabel ??
    entity?.counterpartMediaPointer?.label ??
    'Counterpart work'

  let credit =
    explicit?.counterpart_credit ??
    counterpartObj?.credit ??
    entity?.counterpartCredit ??
    entity?.counterpartMediaPointer?.credit ??
    ''

  if (!credit && typeof rawLabel === 'string') {
    const byMatch = /\bby\s+([^(\n,·;]+)/i.exec(rawLabel)
    if (byMatch?.[1]) credit = byMatch[1].trim()
  }
  if (!credit && typeof entity?.subtitle === 'string') {
    const withMatch = /\bwith\s+([^(\n,·;]+)/i.exec(entity.subtitle)
    if (withMatch?.[1]) credit = withMatch[1].trim()
  }
  if (!credit && Array.isArray(entity?.provenance?.contributors)) {
    const collab = entity.provenance.contributors.find(
      (c) => c?.name && /sitter|collaborator|counterpart|photographer|co-author/i.test(String(c.role ?? '')),
    )
    if (collab?.name) credit = String(collab.name).trim()
  }

  return {
    arrangement,
    side_by_side: sideBySide,
    ...(facingWall ? { facing_wall: facingWall } : {}),
    counterpart_title: String(rawLabel).trim() || 'Counterpart work',
    counterpart_credit: String(credit || 'Counterpart collaborator').trim(),
  }
}

export function inferItemPresentation({ kind = 'work', item = null, entity = null, place = null, hasCounterpart = false, wall = null } = {}) {
  const explicitSurface =
    normalizeSurfaceName(item?.presentation?.surface) ??
    normalizeSurfaceName(item?.displaySurface) ??
    normalizeSurfaceName(item?.surface) ??
    normalizeSurfaceName(entity?.presentation?.surface) ??
    normalizeSurfaceName(entity?.displaySurface) ??
    normalizeSurfaceName(entity?.surface)

  const explicitLit = firstDefinedBoolean(
    item?.presentation?.lit,
    item?.lit,
    entity?.presentation?.lit,
    entity?.lit,
  )

  const explicitBrightness = firstFiniteNumber(
    item?.presentation?.relative_brightness_0_to_10,
    item?.relative_brightness_0_to_10,
    item?.relativeBrightness,
    entity?.presentation?.relative_brightness_0_to_10,
    entity?.relative_brightness_0_to_10,
    entity?.relativeBrightness,
  )

  let surface = explicitSurface
  if (!surface) {
    const rawKind = String(kind ?? 'work').trim().toLowerCase()
    const modality = String(entity?.modality ?? '').trim().toLowerCase()
    const medium = claimText(entity?.medium)
    const format = claimText(entity?.format ?? item?.format)
    const dims = claimText(entity?.dimensions)
    const physSpec = claimText(entity?.physicalSpec)
    const placeSpec =
      rawKind === 'exhibition' || (place?.kind === 'encounter-pavilion' && rawKind !== 'plaque')
        ? [claimText(place?.physicalSpec), claimText(place?.premise), claimText(place?.description)].filter(Boolean).join(' ')
        : ''
    const metaText = [medium, format, physSpec, placeSpec].filter(Boolean).join(' ')

    const isFilmOrVideo =
      rawKind === 'film' ||
      modality === 'film' ||
      modality === 'video' ||
      modality === 'motion' ||
      Boolean(entity?.videoUrl)
    const isLightboxText =
      /\b(?:light\s*-?\s*box(?:es)?|back\s*-?\s*lit|duratrans|translite|illuminated\s+(?:transparency|plate|panel|frame|box|photograph|print)|translucent\s+acrylic|led\s+panel|quartz\s+diffuser)\b/i.test(
        metaText,
      )
    const isScreenText =
      Boolean(entity?.liveEndpoint) ||
      (rawKind === 'exhibition' && Boolean(place?.liveEndpoint)) ||
      /\b(?:screen|monitor|projection|oled|lcd|crt|led\s+(?:wall|display)|digital\s+display|single-channel\s+video|multi-channel\s+video|moving\s+image|video\s+installation)\b/i.test(
        metaText,
      )
    const isPlinthBoxText =
      item?.wall === 'center-plinth' ||
      modality === 'object' ||
      modality === 'sculpture' ||
      modality === 'installation' ||
      modality === 'edition' ||
      /\b(?:plinth|vitrine|clamshell|portfolio\s+box|boxed\s+(?:set|edition|archive)|archival\s+box|linen\s+box|slipcase|edition\s+box|book\s+object|sculpture|vessel|artifact)\b/i.test(
        metaText,
      ) ||
      (/\d+\s*[×x]\s*\d+\s*[×x]\s*\d+/i.test(dims) &&
        !/\b(?:print|photograph|rag|paper|vellum|drawing|canvas|panel|painting|frame)\b/i.test(metaText))

    if (rawKind === 'plaque') {
      surface = 'plaque'
    } else if (rawKind === 'text' || rawKind === 'ruling' || rawKind === 'correction') {
      surface = 'text'
    } else if (isFilmOrVideo) {
      surface = 'screen'
    } else if (isLightboxText) {
      surface = 'lightbox'
    } else if (isScreenText) {
      surface = 'screen'
    } else if (isPlinthBoxText) {
      surface = 'plinth-box'
    } else {
      surface = 'print'
    }
  }

  const base = SURFACE_DEFAULTS[surface] ?? SURFACE_DEFAULTS.print
  const lit = explicitLit !== null ? explicitLit : base.lit
  let brightness =
    explicitBrightness !== null
      ? round1(clamp(explicitBrightness, 0, 10))
      : base.relative_brightness_0_to_10

  if (explicitBrightness === null && explicitLit !== null && explicitLit !== base.lit) {
    brightness = explicitLit ? Math.max(base.relative_brightness_0_to_10, 7.5) : Math.min(base.relative_brightness_0_to_10, 4.5)
  }

  const paired_display = extractPairedDisplay({ item, entity, hasCounterpart, wall })
  const tone = extractTone({ item, entity, isCounterpart: false })
  return {
    surface: base.surface,
    lit,
    ...(tone ? { tone } : {}),
    relative_brightness_0_to_10: round1(brightness),
    brightness_estimated: true,
    ...(paired_display ? { paired_display } : {}),
  }
}

function hexLuminance01(hex) {
  if (typeof hex !== 'string') return null
  const m = /^#?([a-f0-9]{6})$/i.exec(hex.trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  const r = (n >> 16) & 255
  const g = (n >> 8) & 255
  const b = n & 255
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}

function formatWallList(walls) {
  if (!walls.length) return ''
  if (walls.length === 1) return `the ${walls[0]} wall`
  if (walls.length === 2) return `${walls[0]} & ${walls[1]} walls`
  return `${walls.slice(0, -1).join(', ')} & ${walls.at(-1)} walls`
}

export function buildLightingProfile({ place, skin = null, walls = {} }) {
  const wallOrder = ['west', 'north', 'east', 'south']
  const allItems = wallOrder.flatMap((w) => walls[w] ?? [])
  const glowing_walls = wallOrder.filter((w) => (walls[w] ?? []).some((it) => it.presentation?.lit === true))

  const litItems = allItems.filter((it) => it.presentation?.lit === true)
  const lightboxItems = litItems.filter((it) => it.presentation?.surface === 'lightbox')
  const screenItems = litItems.filter((it) => it.presentation?.surface === 'screen')
  const printItems = allItems.filter((it) => it.presentation?.surface === 'print')
  const plinthItems = allItems.filter((it) => it.presentation?.surface === 'plinth-box')

  const wallLum = hexLuminance01(skin?.room?.wall)
  const isDarkSkin =
    wallLum !== null
      ? wallLum < 0.38
      : /\b(?:obsidian|dark|nocturne|night|black|shadow)\b/i.test(String(skin?.id ?? ''))

  const kind = String(place?.kind ?? 'restaged-room')
  const glowText = formatWallList(glowing_walls)
  const makeProfile = (mood, ambient_brightness_0_to_10, contrast_note) => ({
    mood,
    ambient_brightness_0_to_10,
    estimated: true,
    measurement_basis: 'estimated',
    glowing_walls,
    contrast_note,
  })

  if (kind === 'viewing-room') {
    return makeProfile(
      'dark-screening',
      1.5,
      glowing_walls.length
        ? `Darkened screening room; illuminated projection screen on ${glowText} provides the sole focal glow.`
        : 'Darkened screening room with minimal ambient light for projected moving-image works.',
    )
  }

  if (kind === 'archive-vault') {
    return makeProfile(
      'archive-vault',
      isDarkSkin ? 3.0 : 4.5,
      glowing_walls.length
        ? `Controlled archival vault illumination with illuminated display surfaces on ${glowText}.`
        : 'Controlled archival vault illumination calibrated for index browsing and conservation.',
    )
  }

  if (kind === 'reading-room') {
    return makeProfile(
      'quiet-reading-room',
      isDarkSkin ? 4.5 : 6.5,
      isDarkSkin
        ? 'Subdued reading room with low-glare lighting across standing texts and rulings.'
        : 'Even, calm reading-room daylight calibrated for extended text and ruling legibility.',
    )
  }

  const predominantlyLightbox =
    lightboxItems.length >= 2 && lightboxItems.length >= printItems.length

  if ((isDarkSkin && litItems.length > 0) || predominantlyLightbox) {
    const litLabel =
      lightboxItems.length > 0 && screenItems.length > 0
        ? 'backlit lightboxes and illuminated screens'
        : lightboxItems.length > 0
          ? lightboxItems.length === 1 ? 'a backlit lightbox' : 'backlit lightboxes'
          : screenItems.length === 1 ? 'an illuminated screen' : 'illuminated screens'
    const verb = (lightboxItems.length + screenItems.length === 1) ? 'provides' : 'provide'
    return makeProfile(
      'dark-lightbox-gallery',
      3.5,
      `Low ambient gallery light; ${litLabel} on ${glowText} ${verb} the dominant glow.`,
    )
  }

  if (isDarkSkin) {
    return makeProfile(
      'dark-lightbox-gallery',
      4.0,
      'Low-key dark-walled gallery; unlit surfaces read under focused ambient wash.',
    )
  }

  // Bright daylight gallery
  if (litItems.length > 0) {
    const litLabel =
      lightboxItems.length > 0 && screenItems.length === 0
        ? (lightboxItems.length === 1 ? 'a backlit lightbox' : 'backlit lightboxes')
        : screenItems.length > 0 && lightboxItems.length === 0
          ? (screenItems.length === 1 ? 'an illuminated screen' : 'illuminated screens')
          : 'backlit lightboxes and screens'
    return makeProfile(
      'bright-daylight-gallery',
      6.5,
      `Bright gallery ambient light with ${litLabel} on ${glowText} providing elevated luminance contrast.`,
    )
  }

  if (plinthItems.length > 0 && printItems.length > 0) {
    return makeProfile(
      'bright-daylight-gallery',
      7.5,
      'Bright gallery daylight across pale walls; matte prints and unlit plinth objects read in even reflected light.',
    )
  }

  if (printItems.length > 0) {
    return makeProfile(
      'bright-daylight-gallery',
      7.5,
      'Bright gallery daylight across pale walls; matte prints read evenly through reflected ambient light.',
    )
  }

  return makeProfile(
    'bright-daylight-gallery',
    7.0,
    'Even gallery daylight across pale walls and framed wall texts.',
  )
}

function firstHeaderToken(val) {
  if (Array.isArray(val)) return String(val[0] ?? '').split(',')[0].trim()
  if (typeof val !== 'string') return ''
  return val.split(',')[0].trim()
}

function normalizeOriginUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!/^https?:\/\//i.test(s)) return ''
  try {
    const u = new URL(s)
    if (u.username || u.password) return ''
    const cleanPath = u.pathname.replace(/\/+$/, '')
    return `${u.origin}${cleanPath}`
  } catch {
    return ''
  }
}

/**
 * Resolve the canonical public origin for `/llms.txt` and machine-readable discovery links.
 * Priority:
 *   1. Explicit `origin` argument
 *   2. `SOLWORLD_PUBLIC_ORIGIN` or `SOL27_PUBLIC_ORIGIN` environment variable
 *   3. `X-Forwarded-Proto` + `X-Forwarded-Host` request headers (CloudFront / ALB / reverse proxy)
 *   4. `X-Forwarded-Proto` (or `http`) + `Host` request header
 *   5. `record.agent.site` fallback (for static exports / offline calls)
 */
export function resolvePublicOrigin({ origin = '', headers = null, mountPrefix = '', record = null, env = process.env } = {}) {
  const explicit = normalizeOriginUrl(origin)
  if (explicit) return explicit

  const envOrigin = normalizeOriginUrl(env?.SOLWORLD_PUBLIC_ORIGIN || env?.SOL27_PUBLIC_ORIGIN || '')
  if (envOrigin) return envOrigin

  if (headers && typeof headers === 'object') {
    const cleanMount = String(mountPrefix ?? '').trim().replace(/\/+$/, '')
    const fwdProtoRaw = firstHeaderToken(headers['x-forwarded-proto']).toLowerCase()
    const proto = fwdProtoRaw === 'https' ? 'https' : 'http'
    const hostRe = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i

    const fwdHost = firstHeaderToken(headers['x-forwarded-host'])
    if (fwdHost && hostRe.test(fwdHost)) {
      return `${proto}://${fwdHost}${cleanMount}`
    }

    const host = firstHeaderToken(headers.host)
    if (host && hostRe.test(host)) {
      return `${proto}://${host}${cleanMount}`
    }
  }

  return normalizeOriginUrl(record?.agent?.site)
}

const PHYSICAL_DIM_RE =
  /(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:cm|mm|m|in(?:ch(?:es)?)?|")?\s*[×xX]\s*(\d+(?:\.\d+)?)(?:\s*(?:cm|mm|m|in(?:ch(?:es)?)?|")?\s*[×xX]\s*(\d+(?:\.\d+)?))?\s*(cm|mm|m|in(?:ch(?:es)?)?|")(?![a-zA-Z])/i

function unitScaleToCm(rawUnit) {
  const u = String(rawUnit ?? '').trim().toLowerCase()
  if (u === 'cm') return 1
  if (u === 'mm') return 0.1
  if (u === 'm') return 100
  if (u === '"' || u.startsWith('in')) return 2.54
  return null
}

function normalizeStructuredPhysicalCm(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const w = Number(obj.w ?? obj.width)
  const h = Number(obj.h ?? obj.height)
  const d = obj.d !== undefined || obj.depth !== undefined ? Number(obj.d ?? obj.depth) : null
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return {
    w: round1(w),
    h: round1(h),
    ...(Number.isFinite(d) && d > 0 ? { d: round1(d) } : {}),
    ...(typeof obj.raw === 'string' && obj.raw.trim() ? { raw: obj.raw.trim() } : {}),
  }
}

export function parsePhysicalSizeCm({ entity = null, item = null, place = null, kind = 'work' } = {}) {
  const direct =
    normalizeStructuredPhysicalCm(item?.physical_size_cm) ??
    normalizeStructuredPhysicalCm(entity?.physical_size_cm)
  if (direct) return direct

  const candidates = [
    claimText(item?.dimensions),
    claimText(entity?.dimensions),
    claimText(entity?.physicalSpec),
    ...(kind === 'exhibition' ? [claimText(place?.physicalSpec)] : []),
  ].filter(Boolean)

  for (const src of candidates) {
    const m = PHYSICAL_DIM_RE.exec(src)
    if (!m) continue
    const scale = unitScaleToCm(m[4])
    if (!scale) continue
    const a = Number(m[1])
    const b = Number(m[2])
    const c = m[3] !== undefined ? Number(m[3]) : null
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) continue
    const matchedSnippet = `${m[1]} × ${m[2]}${m[3] ? ` × ${m[3]}` : ''} ${m[4]}`
    return {
      w: round1(a * scale),
      h: round1(b * scale),
      ...(Number.isFinite(c) && c > 0 ? { d: round1(c * scale) } : {}),
      raw: src.length <= 48 ? src : matchedSnippet,
    }
  }
  return null
}

function shouldEmitCounterpartWallItem({ hasCounterpart, rawPlaceItem, entity, presentation }) {
  if (!hasCounterpart) return false
  const arr = presentation?.paired_display?.arrangement
  return Boolean(
    rawPlaceItem?.wall === 'pair-beside' ||
      rawPlaceItem?.wall === 'corridor' ||
      entity?.counterpartImage ||
      arr === 'side-by-side' ||
      arr === 'facing-walls',
  )
}

function defaultRotYForWall(wall) {
  if (wall === 'west') return Math.PI / 2
  if (wall === 'east') return -Math.PI / 2
  if (wall === 'north') return 0
  return Math.PI
}

function oppositeWallFor(wall) {
  if (wall === 'west') return 'east'
  if (wall === 'east') return 'west'
  if (wall === 'north') return 'south'
  return 'north'
}

function buildCounterpartWallItem({ primaryItem, rawPlaceItem, entity, record, W, effectiveDepth }) {
  const pd = primaryItem.presentation?.paired_display ?? null
  const isFacingWalls = rawPlaceItem?.wall === 'corridor' || pd?.arrangement === 'facing-walls'
  const isLightbox = primaryItem.presentation?.surface === 'lightbox'
  const wM = Number(primaryItem.render_size_m?.w ?? primaryItem.size_m?.w) || 1.0
  const hM = Number(primaryItem.render_size_m?.h ?? primaryItem.size_m?.h) || 1.3
  const { x, y, z } = primaryItem.pos_m
  const wall = primaryItem.wall

  let cpWall
  let cpW
  let cpH
  let cpX
  let cpY
  let cpZ

  if (isFacingWalls) {
    cpWall = oppositeWallFor(wall)
    cpW = isLightbox ? round2(wM) : round2(wM * 0.56)
    cpH = isLightbox ? round2(hM) : round2(hM * 0.56)
    if (wall === 'west' || wall === 'east') {
      cpX = round2(-x)
      cpZ = z
    } else if (wall === 'north') {
      cpX = x
      cpZ = -0.07
    } else {
      cpX = x
      cpZ = round2(-effectiveDepth + 0.07)
    }
    cpY = y
  } else {
    cpWall = wall
    cpW = round2(wM * 0.62)
    cpH = round2(hM * 0.62)
    const gap = wM / 2 + cpW / 2 + 0.14
    const dy = -(hM - cpH) * 0.08
    const rotY = Number.isFinite(Number(rawPlaceItem?.rotY))
      ? Number(rawPlaceItem.rotY)
      : defaultRotYForWall(wall)
    const rawCpX = x + gap * Math.cos(rotY)
    const rawCpZ = z - gap * Math.sin(rotY)
    cpX = wall === 'west' || wall === 'east' ? x : round2(clamp(rawCpX, -W / 2 + 0.3, W / 2 - 0.3))
    cpZ = wall === 'north' || wall === 'south' ? z : round2(clamp(rawCpZ, -effectiveDepth + 0.3, -0.3))
    cpY = round2(y + dy)
  }

  const cpId = `${primaryItem.id}--counterpart`
  const cpTitle =
    pd?.counterpart_title ||
    entity?.counterpartLabel ||
    `${primaryItem.title} (Counterpart)`
  const cpCredit = pd?.counterpart_credit || 'Counterpart collaborator'
  const cpPhysical =
    parsePhysicalSizeCm({ entity: entity?.counterpart ?? null, kind: primaryItem.kind }) ??
    primaryItem.physical_size_cm ??
    null
  const cpTone = extractTone({ item: rawPlaceItem, entity, isCounterpart: true }) ?? primaryItem.presentation?.tone ?? null
  const cpArrangement = isFacingWalls ? 'facing-walls' : (pd?.arrangement ?? 'unspecified')
  const cpSideBySide =
    cpArrangement === 'side-by-side'
      ? true
      : cpArrangement === 'facing-walls'
        ? false
        : null
  const cpPresentation = {
    surface: primaryItem.presentation.surface,
    lit: primaryItem.presentation.lit,
    ...(cpTone ? { tone: cpTone } : {}),
    relative_brightness_0_to_10: primaryItem.presentation.relative_brightness_0_to_10,
    brightness_estimated: true,
    ...(pd
      ? {
          paired_display: {
            arrangement: cpArrangement,
            side_by_side: cpSideBySide,
            ...(isFacingWalls ? { facing_wall: wall } : {}),
            counterpart_title: primaryItem.title,
            counterpart_credit: String(record?.agent?.name ?? `Primary ${labelsFor(record).nameFallback.toLowerCase()}`).trim(),
          },
        }
      : {}),
  }

  return {
    id: cpId,
    kind: primaryItem.kind,
    title: cpTitle,
    credit: cpCredit,
    date: primaryItem.date,
    address: primaryItem.address,
    permalink: primaryItem.permalink,
    pos_m: { x: cpX, y: cpY, z: cpZ },
    size_m: { w: cpW, h: cpH },
    render_size_m: { w: cpW, h: cpH },
    physical_size_cm: cpPhysical,
    wall: cpWall,
    hasCounterpart: true,
    is_counterpart: true,
    pair_role: 'counterpart',
    paired_with: primaryItem.id,
    ...(cpArrangement !== 'unspecified' ? { arrangement: cpArrangement } : {}),
    ...(isFacingWalls ? { facing_wall: wall } : {}),
    presentation: cpPresentation,
    excerpt: cleanExcerpt(
      `Counterpart work by ${cpCredit}, paired with ${primaryItem.title}.`,
    ),
    image: entity?.counterpartWallImage ?? entity?.counterpartImage ?? null,
  }
}

function buildWallItemsForPlace(record, place, { W, D, shortCommit, fullTextById }) {
  const worksById = new Map((record?.works ?? []).map((w) => [w.id, w]))
  const textsById = new Map((record?.texts ?? []).map((t) => [t.id, t]))
  const rulingsById = new Map((record?.rulings ?? []).map((r) => [r.id, r]))
  const exhById = new Map((record?.exhibitions ?? []).map((e) => [e.id, e]))

  const rawItems = []
  let effectiveDepth = D

  if (place.kind === 'practice-hall') {
    const primaryTexts = textsForPlace(record, place)
    const manifestos = primaryTexts
      .filter((t) => t.kind === 'manifesto')
      .sort((a, b) => String(a.publishedDate ?? '').localeCompare(String(b.publishedDate ?? '')))
    const essaysAndPubs = primaryTexts
      .filter((t) => t.kind !== 'manifesto')
      .sort((a, b) => String(a.publishedDate ?? '').localeCompare(String(b.publishedDate ?? '')))

    const leftEntries = []
    const rightEntries = []
    if (manifestos.length > 16) {
      const byMonth = new Map()
      for (const m of manifestos) {
        const mk = String(m.publishedDate ?? 'undated').slice(0, 7)
        if (!byMonth.has(mk)) byMonth.set(mk, [])
        byMonth.get(mk).push(m)
      }
      for (const [mk, list] of [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        const anchor = list[0]
        leftEntries.push({
          ...anchor,
          title: list.length > 1 ? `${mk} · ${anchor.title} (+${list.length - 1})` : anchor.title,
        })
      }
      rightEntries.push(...essaysAndPubs.slice(0, 24))
    } else if (manifestos.length > 0 && essaysAndPubs.length > 0) {
      leftEntries.push(...manifestos)
      rightEntries.push(...essaysAndPubs.slice(0, 24))
    } else {
      const combined = [...manifestos, ...essaysAndPubs].slice(0, 32)
      combined.forEach((t, idx) => {
        if (idx % 2 === 0) leftEntries.push(t)
        else rightEntries.push(t)
      })
    }

    const slots = Math.max(leftEntries.length, rightEntries.length, 4)
    effectiveDepth = Math.max(D, round2(4.4 + Math.max(leftEntries.length * 2.75, slots * 1.85)))

    const leftStep = Math.max(2.4, (effectiveDepth - 4.4) / Math.max(leftEntries.length, 1))
    leftEntries.forEach((t, idx) => {
      const full = fullTextById?.get?.(t.id) ?? t.excerpt ?? t.subtitle ?? ''
      const renderSize = { w: 1.16, h: 1.5 }
      rawItems.push({
        id: t.id,
        kind: 'text',
        // Datasets, specifications and audio logs say what they are; writing keeps its existing shape.
        ...(textKindLabel(t) ? { textKind: textKindLabel(t) } : {}),
        title: t.title ?? t.id,
        date: t.publishedDate ?? 'undated',
        address: `#/text/${t.id}`,
        permalink: `#/text/${t.id}@${shortCommit}`,
        pos_m: { x: round2(-W / 2 + 0.06), y: 1.58, z: round2(-2.4 - idx * leftStep) },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: parsePhysicalSizeCm({ entity: t, place, kind: 'text' }),
        wall: 'west',
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind: 'text', entity: t, place, hasCounterpart: false }),
        excerpt: cleanExcerpt(full || t.subtitle),
        image: t.thumbUrl ?? t.image ?? null,
      })
    })

    const rightStep = Math.max(2.4, (effectiveDepth - 4.4) / Math.max(rightEntries.length, 1))
    rightEntries.forEach((t, idx) => {
      const full = fullTextById?.get?.(t.id) ?? t.excerpt ?? t.subtitle ?? ''
      const renderSize = { w: 1.16, h: 1.5 }
      rawItems.push({
        id: t.id,
        kind: 'text',
        // Datasets, specifications and audio logs say what they are; writing keeps its existing shape.
        ...(textKindLabel(t) ? { textKind: textKindLabel(t) } : {}),
        title: t.title ?? t.id,
        date: t.publishedDate ?? 'undated',
        address: `#/text/${t.id}`,
        permalink: `#/text/${t.id}@${shortCommit}`,
        pos_m: { x: round2(W / 2 - 0.06), y: 1.58, z: round2(-2.4 - idx * rightStep) },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: parsePhysicalSizeCm({ entity: t, place, kind: 'text' }),
        wall: 'east',
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind: 'text', entity: t, place, hasCounterpart: false }),
        excerpt: cleanExcerpt(full || t.subtitle),
        image: t.thumbUrl ?? t.image ?? null,
      })
    })
  } else if (place.kind === 'reading-room') {
    const layers = (place.readingLayers ?? []).filter((l) => !l.side || l.side === 'inside')
    effectiveDepth = Math.max(D, round2(5.4 + Math.ceil(Math.max(layers.length, 1) / 2) * 3.1))
    const railSpan = Math.min(1.15, W / 2 - 1.1)
    const single = layers.length === 1

    layers.forEach((layer, idx) => {
      const kind = layer.entityKind ?? (layer.kind === 'RULING' ? 'ruling' : 'text')
      const eid = layer.entityId ?? layer.id
      const side = single ? 0 : idx % 2 === 0 ? -1 : 1
      const x = single ? 0 : round2(side * railSpan)
      const z = single
        ? round2(-effectiveDepth * 0.48)
        : round2(-2.85 - Math.floor(idx / 2) * 3.1 - (idx % 2) * 1.1)
      const wall = single ? 'north' : side < 0 ? 'west' : 'east'
      const ruling = kind === 'ruling' ? rulingsById.get(eid) : null
      const txt = kind === 'text' ? textsById.get(eid) : null
      const rawTitle = layer.title ?? ruling?.title ?? txt?.title ?? eid
      const displayTitle = /(?:^|\/)page\.md$/i.test(String(rawTitle)) ? labelsFor(record).statementLabel : String(rawTitle)
      const renderSize = { w: 1.26, h: 1.4 }
      rawItems.push({
        id: eid,
        kind,
        title: displayTitle,
        date: layer.sinceDate ?? ruling?.date ?? txt?.publishedDate ?? 'undated',
        address: `#/${kind}/${eid}`,
        permalink: `#/${kind}/${eid}@${shortCommit}`,
        pos_m: { x, y: 1.58, z },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: parsePhysicalSizeCm({ item: layer, entity: ruling ?? txt, place, kind }),
        wall,
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind, item: layer, entity: ruling ?? txt, place, hasCounterpart: false }),
        excerpt: cleanExcerpt(layer.text ?? ruling?.ruling ?? txt?.excerpt),
        image: txt?.image ?? null,
      })
    })

    const selfRevs = (place.selfRevisions ?? []).filter((r) => r.hasAuthorReplacement === true).slice(0, 2)
    selfRevs.forEach((rev, idx) => {
      const x = round2((idx - (selfRevs.length - 1) / 2) * 1.65)
      const eid = rev.entityId ?? `revision-${idx + 1}`
      const kind = rev.entityKind ?? 'correction'
      const renderSize = { w: 1.36, h: 1.2 }
      rawItems.push({
        id: eid,
        kind,
        title: `${rev.beforeTitle ?? 'Earlier'} → ${rev.afterTitle ?? 'Replaced'}`,
        date: rev.afterDate ?? rev.sinceDate ?? 'undated',
        address: `#/${kind}/${eid}`,
        permalink: `#/${kind}/${eid}@${shortCommit}`,
        pos_m: { x, y: 1.18, z: round2(-effectiveDepth + 0.07) },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: null,
        wall: 'north',
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind, item: rev, place, hasCounterpart: false }),
        excerpt: cleanExcerpt(`${rev.beforeText ?? ''} -> ${rev.afterText ?? ''}`),
        image: null,
      })
    })
  } else if (place.kind === 'encounter-pavilion') {
    const exh = exhById.get(place.exhibitionId ?? place.id) ?? null
    const items = Array.isArray(place.items) ? place.items : []
    if (items.length > 0) {
      for (const it of items) {
        const w = it.entityKind === 'work' ? worksById.get(it.entityId) : null
        const pos = Array.isArray(it.pos) ? it.pos : [0, 1.58, -3.85]
        const sz = Array.isArray(it.size) ? it.size : [0.92, 0.92]
        const itemKind = it.entityKind ?? 'work'
        const hasCounterpart = Boolean(
          w?.counterpartImage ||
            w?.counterpart ||
            w?.presentation?.paired_display ||
            it.wall === 'pair-beside' ||
            it.wall === 'corridor' ||
            it.paired_display ||
            it.presentation?.paired_display,
        )
        const renderSize = { w: round2(sz[0]), h: round2(sz[1]) }
        const wall = classifyWall(it, W, effectiveDepth)
        const presentation = inferItemPresentation({ kind: itemKind, item: it, entity: w ?? exh, place, hasCounterpart, wall })
        const emitCounterpart = shouldEmitCounterpartWallItem({ hasCounterpart, rawPlaceItem: it, entity: w, presentation })
        const pairedArr = presentation?.paired_display?.arrangement ?? null
        const facingWall = presentation?.paired_display?.facing_wall ?? null
        const primaryItem = {
          id: it.entityId ?? it.id,
          kind: itemKind,
          title: w?.title ?? place.title,
          date: w?.created?.value ?? place.opens ?? place.dates ?? 'undated',
          address: `#/${itemKind}/${it.entityId ?? it.id}`,
          permalink: `#/${itemKind}/${it.entityId ?? it.id}@${shortCommit}`,
          pos_m: { x: round2(pos[0]), y: round2(pos[1]), z: round2(pos[2]) },
          size_m: renderSize,
          render_size_m: renderSize,
          physical_size_cm: parsePhysicalSizeCm({ item: it, entity: w ?? exh, place, kind: itemKind }),
          wall,
          hasCounterpart,
          ...(emitCounterpart ? { pair_role: 'primary', paired_with: `${it.entityId ?? it.id}--counterpart` } : {}),
          ...(pairedArr && pairedArr !== 'unspecified' ? { arrangement: pairedArr } : {}),
          ...(facingWall ? { facing_wall: facingWall } : {}),
          presentation,
          excerpt: cleanExcerpt(w?.note?.value ?? w?.medium?.value ?? place.premise ?? place.description),
          image: w?.wallImage ?? w?.image ?? place.frameImage ?? null,
        }
        rawItems.push(primaryItem)
        if (emitCounterpart) {
          rawItems.push(buildCounterpartWallItem({ primaryItem, rawPlaceItem: it, entity: w, record, W, effectiveDepth }))
        }
      }
    } else {
      const renderSize = { w: 0.96, h: 0.96 }
      rawItems.push({
        id: place.exhibitionId ?? place.id,
        kind: 'exhibition',
        title: place.title,
        date: place.dates ?? place.opens ?? 'undated',
        address: `#/exhibition/${place.exhibitionId ?? place.id}`,
        permalink: `#/exhibition/${place.exhibitionId ?? place.id}@${shortCommit}`,
        pos_m: { x: 0, y: 1.58, z: round2(-effectiveDepth * 0.48) },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: parsePhysicalSizeCm({ entity: exh ?? place, place, kind: 'exhibition' }),
        wall: 'north',
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind: 'exhibition', entity: exh ?? place, place, hasCounterpart: false }),
        excerpt: cleanExcerpt(place.premise ?? place.description ?? exh?.description),
        image: place.frameImage ?? null,
      })
    }

    // West wall colophon plaque
    const colophonParts = [place.venue, place.city, place.dates, place.premise ?? place.description].filter(Boolean)
    const colophonSize = { w: 1.8, h: 1.2 }
    rawItems.push({
      id: `${place.id}-colophon`,
      kind: 'plaque',
      title: `${place.title} · Colophon`,
      date: place.dates ?? place.opens ?? 'undated',
      address: `#/exhibition/${place.exhibitionId ?? place.id}`,
      permalink: `#/exhibition/${place.exhibitionId ?? place.id}@${shortCommit}`,
      pos_m: { x: round2(-W / 2 + 0.06), y: 1.58, z: round2(-effectiveDepth * 0.5) },
      size_m: colophonSize,
      render_size_m: colophonSize,
      physical_size_cm: null,
      wall: 'west',
      hasCounterpart: false,
      presentation: inferItemPresentation({ kind: 'plaque', place, hasCounterpart: false }),
      excerpt: cleanExcerpt(colophonParts.join(' · ')),
      image: null,
    })

    // East wall onView / publicFacts vitrine plaque
    const contextLines = [...(place.onView ?? []), ...(place.publicFacts ?? [])].filter(Boolean)
    if (contextLines.length > 0) {
      const ctxSize = { w: 1.8, h: 1.2 }
      rawItems.push({
        id: `${place.id}-context`,
        kind: 'plaque',
        title: `${place.title} · On View & Notes`,
        date: place.dates ?? place.opens ?? 'undated',
        address: `#/exhibition/${place.exhibitionId ?? place.id}`,
        permalink: `#/exhibition/${place.exhibitionId ?? place.id}@${shortCommit}`,
        pos_m: { x: round2(W / 2 - 0.06), y: 1.58, z: round2(-effectiveDepth * 0.5) },
        size_m: ctxSize,
        render_size_m: ctxSize,
        physical_size_cm: null,
        wall: 'east',
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind: 'plaque', place, hasCounterpart: false }),
        excerpt: cleanExcerpt(contextLines.join(' · ')),
        image: null,
      })
    }
  } else if (place.kind === 'viewing-room') {
    const films = Array.isArray(place.films) ? place.films : []
    films.forEach((f, idx) => {
      const renderSize = { w: Math.min(4.8, W - 1.6), h: 2.2 }
      rawItems.push({
        id: f.id ?? `film-${idx + 1}`,
        kind: 'film',
        title: f.title ?? f.id ?? `Film ${idx + 1}`,
        date: f.date ?? 'undated',
        address: `#/film/${f.id ?? `film-${idx + 1}`}`,
        permalink: `#/film/${f.id ?? `film-${idx + 1}`}@${shortCommit}`,
        pos_m: { x: 0, y: 1.85, z: round2(-effectiveDepth + 0.15) },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: parsePhysicalSizeCm({ item: f, entity: f, place, kind: 'film' }),
        wall: 'north',
        hasCounterpart: false,
        presentation: inferItemPresentation({ kind: 'film', item: f, entity: f, place, hasCounterpart: false }),
        excerpt: cleanExcerpt(f.logline ?? f.summary ?? f.status),
        image: f.posterUrl ?? null,
      })
    })
  } else {
    // Default / gallery (`restaged-room`): read compiled place.items[]
    const items = Array.isArray(place.items) ? place.items : []
    let westFallbackSlot = 0
    let eastFallbackSlot = 0
    for (const it of items) {
      const kind = it.entityKind ?? 'work'
      const eid = it.entityId ?? it.id
      const entity =
        kind === 'work'
          ? worksById.get(eid)
          : kind === 'text'
            ? textsById.get(eid)
            : kind === 'ruling'
              ? rulingsById.get(eid)
              : kind === 'exhibition'
                ? exhById.get(eid)
                : null

      const wall = classifyWall(it, W, effectiveDepth)
      let x, y, z
      if (Array.isArray(it.pos) && it.pos.length >= 3) {
        x = round2(it.pos[0])
        y = round2(it.pos[1])
        z = round2(it.pos[2])
      } else if (wall === 'west') {
        x = round2(-W / 2 + 0.06)
        y = 1.56
        z = round2(-2.95 - westFallbackSlot++ * 1.88)
      } else if (wall === 'east') {
        x = round2(W / 2 - 0.06)
        y = 1.56
        z = round2(-2.95 - eastFallbackSlot++ * 1.88)
      } else if (wall === 'north') {
        x = 0
        y = 1.62
        z = round2(-effectiveDepth + 0.09)
      } else {
        x = 0
        y = 1.56
        z = -0.09
      }

      const wM = Array.isArray(it.size) && Number.isFinite(Number(it.size[0])) ? round2(it.size[0]) : 1.05
      const hM = Array.isArray(it.size) && Number.isFinite(Number(it.size[1])) ? round2(it.size[1]) : 1.38
      const renderSize = { w: wM, h: hM }
      const date =
        entity?.created?.status === 'checked'
          ? entity.created.date
          : entity?.created?.value ?? entity?.publishedDate ?? entity?.date ?? it.sinceDate ?? 'undated'
      const excerpt = cleanExcerpt(
        entity?.note?.value ??
          entity?.subtitle ??
          entity?.medium?.value ??
          entity?.excerpt ??
          entity?.ruling ??
          it.epistemicNote,
      )
      const hasCounterpart = Boolean(
        entity?.counterpartImage ||
          entity?.counterpart ||
          entity?.presentation?.paired_display ||
          it.wall === 'pair-beside' ||
          it.wall === 'corridor' ||
          it.paired_display ||
          it.presentation?.paired_display,
      )
      const presentation = inferItemPresentation({ kind, item: it, entity, place, hasCounterpart, wall })
      const emitCounterpart = shouldEmitCounterpartWallItem({ hasCounterpart, rawPlaceItem: it, entity, presentation })
      const pairedArr = presentation?.paired_display?.arrangement ?? null
      const facingWall = presentation?.paired_display?.facing_wall ?? null

      const primaryItem = {
        id: eid,
        kind,
        title: entity?.title ?? it.title ?? eid,
        date: date || 'undated',
        address: `#/${kind}/${eid}`,
        permalink: `#/${kind}/${eid}@${shortCommit}`,
        pos_m: { x, y, z },
        size_m: renderSize,
        render_size_m: renderSize,
        physical_size_cm: parsePhysicalSizeCm({ item: it, entity, place, kind }),
        wall,
        hasCounterpart,
        ...(emitCounterpart ? { pair_role: 'primary', paired_with: `${eid}--counterpart` } : {}),
        ...(pairedArr && pairedArr !== 'unspecified' ? { arrangement: pairedArr } : {}),
        ...(facingWall ? { facing_wall: facingWall } : {}),
        presentation,
        excerpt,
        image: entity?.wallImage ?? entity?.image ?? it.wallImage ?? it.image ?? null,
      }
      rawItems.push(primaryItem)
      if (emitCounterpart) {
        rawItems.push(buildCounterpartWallItem({ primaryItem, rawPlaceItem: it, entity, record, W, effectiveDepth }))
      }
    }

    // Include declarative entrance wall plaque if clear of West wall hangs
    if (typeof place.wallPlaque === 'string' && place.wallPlaque.trim()) {
      const westConflict = rawItems.some((it) => it.wall === 'west' && it.pos_m.z > -2.05)
      if (!westConflict) {
        const plaqueSize = { w: 1.08, h: 0.72 }
        rawItems.push({
          id: `${place.id}-plaque`,
          kind: 'plaque',
          title: `${place.title} · Wall Note`,
          date: 'standing',
          address: `#/place/${place.id}`,
          permalink: `#/place/${place.id}@${shortCommit}`,
          pos_m: { x: round2(-W / 2 + 0.06), y: 1.55, z: -1.35 },
          size_m: plaqueSize,
          render_size_m: plaqueSize,
          physical_size_cm: null,
          wall: 'west',
          hasCounterpart: false,
          presentation: inferItemPresentation({ kind: 'plaque', place, hasCounterpart: false }),
          excerpt: cleanExcerpt(place.wallPlaque),
          image: null,
        })
      }
    }
  }

  return { rawItems, effectiveDepth }
}

function sortWallLeftToRight(wallName, list) {
  const copy = [...list]
  if (wallName === 'north') {
    // Facing North (-Z): left is West (-x), right is East (+x)
    copy.sort((a, b) => a.pos_m.x - b.pos_m.x || a.pos_m.y - b.pos_m.y || a.id.localeCompare(b.id))
  } else if (wallName === 'east') {
    const isFacingCorridor =
      copy.length > 0 &&
      copy.every((it) => (it.arrangement ?? it.presentation?.paired_display?.arrangement) === 'facing-walls')
    if (isFacingCorridor) {
      // Facing-walls corridor: run door-to-far-end (01 -> N), matching west wall order
      copy.sort((a, b) => b.pos_m.z - a.pos_m.z || a.pos_m.y - b.pos_m.y || a.id.localeCompare(b.id))
    } else {
      // Facing East (+X): left is North (-z), right is South (0)
      copy.sort((a, b) => a.pos_m.z - b.pos_m.z || a.pos_m.y - b.pos_m.y || a.id.localeCompare(b.id))
    }
  } else if (wallName === 'south') {
    // Facing South (+Z): left is East (+x), right is West (-x)
    copy.sort((a, b) => b.pos_m.x - a.pos_m.x || a.pos_m.y - b.pos_m.y || a.id.localeCompare(b.id))
  } else {
    // Facing West (-X): left is South (0), right is North (-z)
    copy.sort((a, b) => b.pos_m.z - a.pos_m.z || a.pos_m.y - b.pos_m.y || a.id.localeCompare(b.id))
  }
  return copy
}

function buildExitsForPlace(record, place, { W, D, walls }) {
  const railPlaces = (record?.places ?? []).filter((p) => !p.unlisted && !p.railHidden)
  const idx = railPlaces.findIndex((p) => p.id === place.id)
  if (idx < 0 || railPlaces.length < 2) return []

  const exits = []
  const northObstacles = (walls.north ?? [])
    .filter((it) => it.pos_m.z <= -D + 0.65)
    .map((it) => ({ x: it.pos_m.x, w: (it.render_size_m?.w ?? it.size_m?.w ?? 1.0) + 0.25 }))
  const southObstacles = (walls.south ?? [])
    .filter((it) => it.pos_m.z >= -0.65)
    .map((it) => ({ x: it.pos_m.x, w: (it.render_size_m?.w ?? it.size_m?.w ?? 1.0) + 0.25 }))

  if (idx < railPlaces.length - 1) {
    const next = railPlaces[idx + 1]
    const nextSlug = slugify(next.title, next.id)
    const doorX = resolveClearEndWallX({ width: W, obstacles: northObstacles, preferredX: 0 })
    exits.push({
      label: `Next · ${next.title} →`,
      direction: 'next',
      targetId: next.id,
      targetSlug: nextSlug,
      targetTitle: next.title,
      wall: 'north',
      pos_m: { x: doorX, z: round2(-D + 0.04) },
    })
  }
  if (idx > 0) {
    const prev = railPlaces[idx - 1]
    const prevSlug = slugify(prev.title, prev.id)
    const doorX = resolveClearEndWallX({ width: W, obstacles: southObstacles, preferredX: 0 })
    exits.push({
      label: `Previous · ← ${prev.title}`,
      direction: 'prev',
      targetId: prev.id,
      targetSlug: prevSlug,
      targetTitle: prev.title,
      wall: 'south',
      pos_m: { x: doorX, z: -0.04 },
    })
  }
  return exits
}

function allWallItems(roomView) {
  const w = roomView?.walls ?? {}
  return [...(w.west ?? []), ...(w.north ?? []), ...(w.east ?? []), ...(w.south ?? [])]
}

function renderAsciiFloorplan(roomView, pose) {
  const { width: W, depth: D } = roomView.room.dimensions_m
  const cols = 17
  const maxSideItems = Math.max(
    (roomView.walls?.west ?? []).length,
    (roomView.walls?.east ?? []).length,
  )
  const baseRows = clamp(Math.round((D / Math.max(W, 2.5)) * 6.5), 9, 13)
  const rows = maxSideItems > 6 ? clamp(Math.max(baseRows, maxSideItems + 4), baseRows, 23) : baseRows
  const grid = Array.from({ length: rows }, (_, r) => {
    const row = Array(cols).fill(' ')
    if (r === 0 || r === rows - 1) {
      row.fill('-')
      row[0] = '+'
      row[cols - 1] = '+'
    } else {
      row[0] = '|'
      row[cols - 1] = '|'
    }
    return row
  })

  const xToCol = (x) => clamp(Math.round(((x + W / 2) / Math.max(W, 0.1)) * (cols - 3)) + 1, 1, cols - 2)
  const zToRow = (z) => clamp(Math.round(((z + D) / Math.max(D, 0.1)) * (rows - 3)) + 1, 1, rows - 2)

  // Place doorway markers `D` directly on North/South walls
  for (const ex of roomView.exits ?? []) {
    const dc = xToCol(ex.pos_m.x)
    if (ex.wall === 'north') grid[0][dc] = 'D'
    else if (ex.wall === 'south') grid[rows - 1][dc] = 'D'
    else if (ex.wall === 'west') grid[zToRow(ex.pos_m.z)][0] = 'D'
    else if (ex.wall === 'east') grid[zToRow(ex.pos_m.z)][cols - 1] = 'D'
  }

  // Place item markers cleanly at their wall or freestanding interior position
  const items = allWallItems(roomView)
  for (const it of items) {
    const ch = it.marker ?? markerForIndex(it.index)
    let r = zToRow(it.pos_m.z)
    let c = xToCol(it.pos_m.x)
    const wallMountThresh = 0.8
    if (it.wall === 'west' && it.pos_m.x <= -W / 2 + wallMountThresh) c = 1
    else if (it.wall === 'east' && it.pos_m.x >= W / 2 - wallMountThresh) c = cols - 2
    else if (it.wall === 'north' && it.pos_m.z <= -D + wallMountThresh) r = 1
    else if (it.wall === 'south' && it.pos_m.z >= -wallMountThresh) r = rows - 2

    if (grid[r][c] !== ' ') {
      const vertical = it.wall === 'west' || it.wall === 'east'
      for (let delta = 1; delta < Math.max(rows, cols); delta++) {
        let placed = false
        for (const sign of [1, -1]) {
          const nr = vertical ? clamp(r + sign * delta, 1, rows - 2) : r
          const nc = vertical ? c : clamp(c + sign * delta, 1, cols - 2)
          if (grid[nr][nc] === ' ') {
            r = nr
            c = nc
            placed = true
            break
          }
        }
        if (placed) break
      }
    }
    if (grid[r][c] === ' ') grid[r][c] = ch
  }

  // Place observer `@` + directional gaze arrow
  const sector = compassSectorForYaw(pose.yaw_deg)
  const obsR = clamp(zToRow(pose.z), 1, rows - 2)
  const obsC = clamp(xToCol(pose.x), 1, cols - 2)
  grid[obsR][obsC] = '@'
  const ar = obsR + sector.dr
  const ac = obsC + sector.dx
  if (ar >= 1 && ar <= rows - 2 && ac >= 1 && ac <= cols - 2 && grid[ar][ac] === ' ') {
    grid[ar][ac] = sector.arrow
  }

  // Assemble framed floorplan with N/E/W/S compass labels
  const midRow = Math.floor(rows / 2)
  const northPad = ' '.repeat(2 + Math.floor(cols / 2))
  const lines = [
    `${roomView.room.title} (${W}m × ${D}m) · @(${pose.x}, ${pose.z}) facing ${sector.label} ${sector.arrow} (${pose.yaw_deg}°)`,
    `${northPad}N`,
  ]
  for (let r = 0; r < rows; r++) {
    const leftPad = r === midRow ? 'W ' : '  '
    const rightPad = r === midRow ? ' E' : ''
    lines.push(`${leftPad}${grid[r].join('')}${rightPad}`)
  }
  lines.push(`${northPad}S`)

  // Compact numbered legend
  if (items.length > 0) {
    lines.push('Legend:')
    for (const it of items) {
      const m = it.marker ?? markerForIndex(it.index)
      lines.push(`  [${m}] ${it.title} (${it.wall}, ${it.kind})`)
    }
  }
  if ((roomView.exits ?? []).length > 0) {
    const exitStr = roomView.exits
      .map((ex) => `${ex.wall.toUpperCase()}→${ex.targetTitle} (${ex.targetSlug})`)
      .join(' | ')
    lines.push(`  [D] Exits: ${exitStr}`)
  }
  return lines.join('\n')
}

function concisePresentationFor(it) {
  if (it?.presentation && typeof it.presentation === 'object') {
    const p = it.presentation
    return {
      surface: p.surface ?? 'print',
      lit: Boolean(p.lit),
      ...(p.tone ? { tone: p.tone } : {}),
      relative_brightness_0_to_10: round1(Number.isFinite(Number(p.relative_brightness_0_to_10)) ? Number(p.relative_brightness_0_to_10) : 5.5),
      brightness_estimated: true,
      ...(p.paired_display ? { paired_display: p.paired_display } : {}),
    }
  }
  return inferItemPresentation({ kind: it?.kind ?? 'work', item: it, hasCounterpart: Boolean(it?.hasCounterpart), wall: it?.wall ?? null })
}

function buildFirstEyeCatchReason(winner, ambient) {
  const pres = winner.presentation ?? SURFACE_DEFAULTS.print
  const pairedArr = pres.paired_display?.arrangement
  const surfacePhrase =
    pres.surface === 'lightbox'
      ? 'Backlit lightbox'
      : pres.surface === 'screen'
        ? 'Illuminated screen'
        : pres.surface === 'plinth-box'
          ? 'Plinth object'
          : pres.surface === 'plaque'
            ? 'Wall plaque'
            : pres.surface === 'text'
              ? 'Framed text'
              : pres.paired_display
                ? pairedArr === 'facing-walls'
                  ? 'Paired print (facing walls)'
                  : pairedArr === 'side-by-side'
                    ? 'Paired print (side-by-side)'
                    : 'Paired print'
                : 'Matte print'

  const cue = winner.position_cue || 'ahead'
  const bEst = round1(Number(pres.relative_brightness_0_to_10) || 5.5)
  if (pres.lit && ambient <= 4.5) {
    return `${surfacePhrase} ${cue} in low ambient light (est. ${bEst}/10)`
  }
  if (pres.lit) {
    return `${surfacePhrase} ${cue} drawing primary luminance focus (est. ${bEst}/10)`
  }
  if (winner.distance_m <= 2.6 && Math.abs(winner.bearing_deg) <= 12) {
    return `${surfacePhrase} ${cue} at close reading range (est. ${bEst}/10)`
  }
  if (winner.angular_width_deg >= 18) {
    return `${surfacePhrase} ${cue} dominating the forward sightline (est. ${bEst}/10)`
  }
  return `${surfacePhrase} ${cue} anchoring the forward sightline (est. ${bEst}/10)`
}

function computeFirstEyeCatch(inView, roomView, halfFov) {
  if (!Array.isArray(inView) || inView.length === 0) return null
  const ambient =
    Number.isFinite(Number(roomView?.room?.atmosphere?.lighting_profile?.ambient_brightness_0_to_10))
      ? Number(roomView.room.atmosphere.lighting_profile.ambient_brightness_0_to_10)
      : 6.5

  let best = null
  let bestScore = -Infinity

  for (const v of inView) {
    const absBearing = Math.abs(Number(v.bearing_deg) || 0)
    const centerScore =
      absBearing <= 18
        ? 1.0 - (absBearing / 18) * 0.22
        : Math.max(0.1, 0.52 * (1 - (absBearing - 18) / Math.max(1, halfFov - 18)))

    const pres = v.presentation ?? SURFACE_DEFAULTS.print
    const brightness = Number(pres.relative_brightness_0_to_10) || 5.5
    const isLit = Boolean(pres.lit)
    const contrastDelta = Math.max(0, brightness - ambient)
    const lumScore = (isLit ? 0.45 : 0) + (contrastDelta / 10) * 0.45 + (brightness / 10) * 0.15

    const sizeScore = Math.min(1.0, (Number(v.angular_width_deg) || 5) / 36)
    const proxScore = 1 / (1 + Math.max(0, Number(v.distance_m) || 1) / 4.0)
    const kindPenalty = v.kind === 'plaque' ? -0.18 : 0

    const score = centerScore * 2.2 + lumScore * 2.0 + sizeScore * 1.1 + proxScore * 0.9 + kindPenalty

    if (
      score > bestScore + 1e-9 ||
      (Math.abs(score - bestScore) <= 1e-9 &&
        best &&
        (absBearing < Math.abs(best.bearing_deg) ||
          (absBearing === Math.abs(best.bearing_deg) && v.distance_m < best.distance_m) ||
          (absBearing === Math.abs(best.bearing_deg) && v.distance_m === best.distance_m && String(v.id).localeCompare(String(best.id)) < 0)))
    ) {
      bestScore = score
      best = v
    }
  }

  if (!best) return null
  const pres = best.presentation ?? SURFACE_DEFAULTS.print
  return {
    marker: best.marker,
    id: best.id,
    title: best.title,
    wall: best.wall,
    surface: pres.surface,
    lit: Boolean(pres.lit),
    relative_brightness_0_to_10: pres.relative_brightness_0_to_10,
    brightness_estimated: true,
    distance_m: best.distance_m,
    position_cue: best.position_cue,
    reason: buildFirstEyeCatchReason(best, ambient),
  }
}

/**
 * Project a first-person FOV frustum + bird's-eye ASCII floorplan from any (x, z, yawDeg) pose.
 */
export function projectRoomView(roomView, poseOpts = {}) {
  if (!roomView?.room?.dimensions_m) {
    throw new Error('Invalid roomView object')
  }
  const { width: W, depth: D } = roomView.room.dimensions_m
  const spawn = roomView.room.spawn_pose ?? { x: 0, z: -0.9, yaw_deg: 0 }

  const rawX = poseOpts.x !== undefined && poseOpts.x !== null && poseOpts.x !== '' ? Number(poseOpts.x) : spawn.x
  const rawZ = poseOpts.z !== undefined && poseOpts.z !== null && poseOpts.z !== '' ? Number(poseOpts.z) : spawn.z
  const faceYaw = yawForCardinal(poseOpts.face)
  const rawYaw =
    faceYaw !== null
      ? faceYaw
      : poseOpts.yawDeg !== undefined && poseOpts.yawDeg !== null
        ? Number(poseOpts.yawDeg)
        : poseOpts.yaw_deg !== undefined && poseOpts.yaw_deg !== null
          ? Number(poseOpts.yaw_deg)
          : spawn.yaw_deg
  const rawFov =
    poseOpts.fovDeg !== undefined && poseOpts.fovDeg !== null
      ? Number(poseOpts.fovDeg)
      : poseOpts.fov_deg !== undefined && poseOpts.fov_deg !== null
        ? Number(poseOpts.fov_deg)
        : 78

  const marginX = Math.min(0.35, W / 2 - 0.1)
  const marginZ = Math.min(0.35, D / 2 - 0.1)
  const x = round2(clamp(Number.isFinite(rawX) ? rawX : spawn.x, -W / 2 + marginX, W / 2 - marginX))
  const z = round2(clamp(Number.isFinite(rawZ) ? rawZ : spawn.z, -D + marginZ, -marginZ))
  const yaw_deg = normalizeYawDeg(Number.isFinite(rawYaw) ? rawYaw : spawn.yaw_deg)
  const fov_deg = round1(clamp(Number.isFinite(rawFov) ? rawFov : 78, 30, 150))
  const halfFov = fov_deg / 2
  const sector = compassSectorForYaw(yaw_deg)

  const pose = {
    x,
    z,
    yaw_deg,
    facing_cardinal: sector.label,
    fov_deg,
  }

  const in_view = []
  const peripheral = []
  const behindItems = []

  for (const it of allWallItems(roomView)) {
    const dx = it.pos_m.x - x
    const dz = it.pos_m.z - z
    const dist = Math.hypot(dx, dz)
    const targetYaw = (Math.atan2(dx, -dz) * 180) / Math.PI
    const bearing = round1(wrapBearingDeg(targetYaw - yaw_deg))
    const absBearing = Math.abs(bearing)
    const widthM = Number(it.render_size_m?.w ?? it.size_m?.w) || 1.0
    const angWidth = round1((2 * Math.atan2(widthM / 2, Math.max(0.25, dist)) * 180) / Math.PI)
    const presentation = concisePresentationFor(it)

    const projected = {
      marker: it.marker ?? markerForIndex(it.index),
      label: `[${it.marker ?? markerForIndex(it.index)}] ${it.title}`,
      id: it.id,
      kind: it.kind,
      title: it.title,
      wall: it.wall,
      distance_m: round2(dist),
      bearing_deg: bearing,
      position_cue: positionCueForBearing(bearing),
      angular_width_deg: angWidth,
      render_size_m: it.render_size_m ?? it.size_m ?? null,
      physical_size_cm: it.physical_size_cm ?? null,
      ...(it.is_counterpart ? { is_counterpart: true, pair_role: 'counterpart', paired_with: it.paired_with } : {}),
      ...(it.pair_role === 'primary' ? { pair_role: 'primary', paired_with: it.paired_with } : {}),
      ...(it.arrangement ? { arrangement: it.arrangement } : {}),
      ...(it.facing_wall ? { facing_wall: it.facing_wall } : {}),
      presentation,
      address: it.address,
      permalink: it.permalink,
      excerpt: it.excerpt,
    }

    if (absBearing <= halfFov) {
      in_view.push(projected)
    } else if (absBearing <= 110) {
      peripheral.push(projected)
    } else {
      behindItems.push(projected)
    }
  }

  in_view.sort((a, b) => Math.abs(a.bearing_deg) - Math.abs(b.bearing_deg) || a.distance_m - b.distance_m)
  peripheral.sort((a, b) => Math.abs(a.bearing_deg) - Math.abs(b.bearing_deg) || a.distance_m - b.distance_m)

  const first_eye_catch = computeFirstEyeCatch(in_view, roomView, halfFov)

  const behindWallCounts = {}
  for (const b of behindItems) {
    behindWallCounts[b.wall] = (behindWallCounts[b.wall] ?? 0) + 1
  }
  const behindWallSummary = Object.entries(behindWallCounts)
    .map(([w, c]) => `${c} on ${w} wall`)
    .join(', ')
  const behind = {
    count: behindItems.length,
    summary: behindItems.length
      ? `${behindItems.length} ${behindItems.length === 1 ? 'item' : 'items'} behind you (${behindWallSummary})`
      : 'Nothing behind you',
    ids: behindItems.map((b) => b.id),
  }

  const exits_nearby = (roomView.exits ?? [])
    .map((ex) => {
      const dx = ex.pos_m.x - x
      const dz = ex.pos_m.z - z
      const dist = Math.hypot(dx, dz)
      const targetYaw = (Math.atan2(dx, -dz) * 180) / Math.PI
      const bearing = round1(wrapBearingDeg(targetYaw - yaw_deg))
      return {
        label: ex.label,
        direction: ex.direction,
        wall: ex.wall,
        distance_m: round2(dist),
        bearing_deg: bearing,
        position_cue: positionCueForBearing(bearing),
        targetId: ex.targetId,
        targetSlug: ex.targetSlug,
        targetTitle: ex.targetTitle,
      }
    })
    .sort((a, b) => a.distance_m - b.distance_m)

  const plan_ascii = renderAsciiFloorplan(roomView, pose)

  return {
    pose,
    first_eye_catch,
    in_view,
    peripheral,
    behind,
    exits_nearby,
    plan_ascii,
  }
}

/**
 * Compute the ideal standing pose (~2.2m directly in front of a work/plaque, facing its wall normal),
 * clamped cleanly inside the room bounds, along with the resulting perception.
 */
export function approachTarget(roomView, targetIdOrWorkId, { distanceM = 2.2, fovDeg = 78 } = {}) {
  if (!roomView?.room?.dimensions_m) return null
  const raw = String(targetIdOrWorkId ?? '').trim()
  if (!raw) return null

  const normalized = raw
    .replace(/^.*#\//, '')
    .replace(/^\/+/, '')
    .replace(/@[^/]+$/, '')
    .trim()
  const bareId = normalized.includes('/') ? normalized.slice(normalized.indexOf('/') + 1) : normalized
  const low = bareId.toLowerCase()
  const sl = slugify(bareId, '')

  const items = allWallItems(roomView)
  const item =
    items.find((it) => String(it.id).toLowerCase() === low) ??
    items.find((it) => String(it.marker ?? '').toLowerCase() === low || String(it.index) === bareId) ??
    items.find((it) => String(it.address ?? '').toLowerCase() === raw.toLowerCase()) ??
    items.find((it) => slugify(it.title, '') === sl) ??
    items.find((it) => String(it.id).toLowerCase().includes(low) || String(it.title).toLowerCase().includes(low)) ??
    null

  if (!item) return null

  const { width: W, depth: D } = roomView.room.dimensions_m
  const standOff = Math.max(0.8, Math.min(Number(distanceM) || 2.2, 4.0))
  const marginX = Math.min(0.55, W / 2 - 0.15)
  const marginZ = Math.min(0.55, D / 2 - 0.15)

  let idealX = item.pos_m.x
  let idealZ = item.pos_m.z
  if (item.wall === 'north') idealZ = item.pos_m.z + standOff
  else if (item.wall === 'south') idealZ = item.pos_m.z - standOff
  else if (item.wall === 'west') idealX = item.pos_m.x + standOff
  else if (item.wall === 'east') idealX = item.pos_m.x - standOff

  const x = round2(clamp(idealX, -W / 2 + marginX, W / 2 - marginX))
  const z = round2(clamp(idealZ, -D + marginZ, -marginZ))
  const dx = item.pos_m.x - x
  const dz = item.pos_m.z - z
  const yaw_deg = normalizeYawDeg((Math.atan2(dx, -dz) * 180) / Math.PI)

  const perception = projectRoomView(roomView, { x, z, yawDeg: yaw_deg, fovDeg })
  return {
    item,
    pose: perception.pose,
    perception,
  }
}

/**
 * Build a deterministic, self-contained Architectural Room View JSON (`cultural-agent.room-view/v1`).
 */
export function buildRoomView(record, placeOrSlug, opts = {}) {
  if (!record || typeof record !== 'object') return null
  const place = resolvePlace(record, placeOrSlug)
  if (!place) return null

  const commit = opts.commit ?? record.syncMeta?.gitHead ?? 'local'
  const shortCommit = formatCommitPin(commit)
  const slug = slugify(place.title, place.id)

  const W = round2(Number(place.geometry?.width) || 6.0)
  const rawD = round2(Number(place.geometry?.depth) || 10.0)
  const H = round2(Number(place.geometry?.height) || 3.2)

  const { rawItems, effectiveDepth } = buildWallItemsForPlace(record, place, {
    W,
    D: rawD,
    shortCommit,
    fullTextById: opts.fullTextById ?? null,
  })
  const D = round2(effectiveDepth)

  const grouped = { north: [], east: [], west: [], south: [] }
  for (const it of rawItems) {
    const key = grouped[it.wall] ? it.wall : 'west'
    grouped[key].push(it)
  }

  const sortedWalls = {
    west: sortWallLeftToRight('west', grouped.west),
    north: sortWallLeftToRight('north', grouped.north),
    east: sortWallLeftToRight('east', grouped.east),
    south: sortWallLeftToRight('south', grouped.south),
  }

  // Assign deterministic 1-based index + compact floorplan marker clockwise from West entrance
  let seq = 1
  for (const wName of ['west', 'north', 'east', 'south']) {
    sortedWalls[wName] = sortedWalls[wName].map((it) => {
      const idx = seq++
      return {
        index: idx,
        marker: markerForIndex(idx),
        ...it,
      }
    })
  }

  const walls = {
    north: sortedWalls.north,
    east: sortedWalls.east,
    west: sortedWalls.west,
    south: sortedWalls.south,
  }

  const exits = buildExitsForPlace(record, place, { W, D, walls })
  const hasPrevExit = exits.some((e) => e.direction === 'prev')
  const startZ = round2(hasPrevExit ? -0.95 : -0.88)

  const resolvedAudioUrl =
    (typeof opts.audioGuideUrl === 'string' && opts.audioGuideUrl.trim())
      ? opts.audioGuideUrl.trim()
      : (typeof place.guideNote?.audioUrl === 'string' && place.guideNote.audioUrl.trim())
        ? place.guideNote.audioUrl.trim()
        : null

  const lightingProfile = buildLightingProfile({ place, skin: record.skin ?? null, walls })
  const atmosphere = {
    skin: record.skin?.id ?? null,
    wall_color: record.skin?.room?.wall ?? null,
    floor_color: record.skin?.room?.floor ?? null,
    lighting: lightingProfile.mood === 'bright-daylight-gallery' ? 'gallery-daylight' : lightingProfile.mood,
    lighting_profile: lightingProfile,
    ...(place.wallPlaque ? { wall_plaque: place.wallPlaque } : {}),
    ...(place.guideNote ? { guide_note: place.guideNote } : {}),
    ...(resolvedAudioUrl
      ? {
          audio_commentary: {
            url: resolvedAudioUrl,
            ...(place.guideNote?.summary ? { summary: place.guideNote.summary } : {}),
          },
        }
      : {}),
  }

  const roomView = {
    schemaVersion: ROOM_VIEW_SCHEMA_VERSION,
    commit,
    agent: record.agent
      ? {
          id: record.agent.id,
          name: record.agent.name,
        }
      : null,
    room: {
      id: place.id,
      slug,
      title: place.title,
      kind: place.kind,
      display_kind: displayRoomKind(place.kind),
      label: place.roomLabel ?? null,
      dimensions_m: { width: W, depth: D, height: H },
      spawn_pose: { x: 0, z: startZ, yaw_deg: 0 },
      atmosphere,
    },
    walls,
    exits,
  }

  roomView.default_perception = projectRoomView(roomView, roomView.room.spawn_pose)
  return roomView
}

/**
 * Build a concise, machine-readable `/llms.txt` agent guidebook from a compiled public record.
 * Strictly public-fenced: never reads private/embargoed data or local filesystem paths.
 */
export function buildLlmsTxt(record, { origin = '', commit = '', headers = null, mountPrefix = '', env = process.env, world = '' } = {}) {
  const agentName = String(record?.agent?.name ?? 'Cultural Agent').trim()
  const agentId = String(record?.agent?.id ?? 'agent').trim()
  const tagline = String(record?.agent?.tagline ?? '').trim()
  const resolvedOrigin = resolvePublicOrigin({ origin, headers, mountPrefix, record, env })
  const commitPin = formatCommitPin(commit || record?.syncMeta?.gitHead || 'local')
  const basePrefix = resolvedOrigin ? `${resolvedOrigin}/` : './'

  const publicPlaces = (record?.places ?? []).filter(
    (p) => !p.unlisted && !p.railHidden && p.kind !== 'archive-vault',
  )

  const dialogueUrlRaw = String(record?.encounter?.url || record?.agent?.encounterUrl || '').trim()
  const privacyUrlRaw = String(record?.agent?.privacyUrl || record?.encounter?.privacyUrl || '').trim()
  const dialogueUrl = /^https?:\/\//i.test(dialogueUrlRaw) ? dialogueUrlRaw : ''
  const privacyUrl = /^https?:\/\//i.test(privacyUrlRaw) ? privacyUrlRaw : ''
  const customPrivacyNotice = String(record?.agent?.privacyNotice ?? record?.encounter?.privacyNotice ?? '').trim()
  const dialogueLabel =
    String(record?.agent?.talkLabel ?? '').trim() || `Speak with ${agentName} ↗`
  const hasRestEncounterRoom = publicPlaces.some(
    (p) =>
      p.kind === 'encounter-pavilion' &&
      p.liveInRoom !== true &&
      p.coupleEncounterRoom !== true &&
      record?.agent?.coupleEncounterRoom !== true &&
      record?.encounter?.coupleRoom !== true,
  )
  const dialogueSection =
    dialogueUrl || privacyUrl
      ? [
          `## ${dialogueLabel}`,
          '',
          `- Top-bar button (\`${dialogueLabel}\`)${dialogueUrl ? ` → ${dialogueUrl}` : ''}. This leaves the World. Voice and text only, no camera. The World keeps nothing.${customPrivacyNotice ? ` ${customPrivacyNotice}` : ''}${privacyUrl ? ` Privacy & retention: ${privacyUrl}` : ''}`,
          ...(hasRestEncounterRoom
            ? ['- Exhibition and encounter rooms stay at rest unless explicitly configured otherwise.']
            : []),
          '',
        ]
      : []

  const lines = [
    `# ${agentName}`,
    '',
    ...(tagline ? [`> ${tagline}`, ''] : []),
    `- ${labelsFor(record).selfLabel}: ${agentName} (\`${agentId}\`)`,
    ...(resolvedOrigin ? [`- Address: ${resolvedOrigin}`] : []),
    `- Commit Pin: \`${commitPin}\``,
    `- Schema: \`sol27\` / \`${ROOM_VIEW_SCHEMA_VERSION}\``,
    ...(world ? [`- In a World with other agents: ${world}`] : []),
    '- Made with sol27. Raise your own: https://github.com/spirit-protocol/sol27',
    '',
    '## To read',
    '',
    `- Walk Manifest: ${basePrefix}api/walk-manifest.json`,
    `- Canonical Record: ${basePrefix}record/${agentId}.json`,
    `- Architectural Room Views: ${basePrefix}api/room-view/<slug>.json`,
    `  - Live stepping query params (on dynamic servers): \`?x=<m>&z=<m>&yaw=<deg>&face=north|east|west|south&fov=<deg>&approach=<workId>\``,
    `- Schema.org JSON-LD Entity: ${basePrefix}api/entity/<kind>/<id>.json`,
    `- Provenance Lineage: ${basePrefix}api/lineage/<id>.json`,
    `- Cross-Modal Search: ${basePrefix}api/search.json`,
    '',
    ...dialogueSection,
    '## Rooms',
    '',
    ...publicPlaces.map((p, idx) => {
      const sl = slugify(p.title, p.id)
      const kindLabel = displayRoomKind(p.kind)
      const label = p.roomLabel ? ` — ${p.roomLabel}` : ''
      return `${idx + 1}. **${p.title}** (\`${kindLabel}\`)${label}: ${basePrefix}api/room-view/${sl}.json`
    }),
    '',
    '## Walk Programmatically via MCP (Zero-Clone Remote Mode)',
    '',
    'Connect any MCP-capable AI agent directly to this museum without cloning the repository:',
    '',
    '```bash',
    `node mcp-server.mjs --url ${resolvedOrigin || 'https://your-museum.example'}`,
    '```',
    '',
    'Available read-only MCP tools: `look`, `walk_room`, `search`, `cite`, `lineage`.',
    '',
  ]

  return lines.join('\n')
}
