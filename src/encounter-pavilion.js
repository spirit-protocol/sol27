// 3D WALKABLE ENCOUNTER PAVILION (Carbon Ruling v2, Section 2).
//
// First-class architectural room archetype for `kind: 'encounter-pavilion'` —
// live frame installations and dialogue talks that have no static print-series wall hung from works.jsonl.
//
// Spatial design:
//   - Intimate 8m × 8m × 4.2m monochrome museum pavilion: pale lime-plaster walls,
//     honed architectural stone floor, recessed overhead museum track skylight.
//   - Live frame mode (default): centered freestanding limestone stele/pedestal mounting
//     a true-to-scale 46 × 46 × 4 cm matte-black beech frame + frosted opal diffuser at eye level,
//     paired with a minimalist warm oak & limestone museum bench 1.35m directly in front of the frame.
//   - Dialogue talk mode (`role === 'talk'`): minimalist architectural lectern with
//     typographic talk sheet + subtle dialogue presence indicator.
//   - West Wall: Typographic Title & Colophon Wall (title, venue, city, dates, gallery/curator, premise).
//   - East Wall: Vitrine / Context Wall rendering `onView[]` and `publicFacts[]` cleanly.
import * as THREE from 'three'
import { addRoomDoorways } from './room-doorways.js'
import { labelsFor } from './vocabulary.js'
import {
  buildRoomShell,
  createRoomScope,
  fitCanvasLine,
  makeCanvasTexture,
  makePlasterTexture,
  makeWireBorder,
  wrapCanvasText,
} from './room-kit.js'

const OTHER_ARTIST_OR_COLLECTOR_RE = /\b(other (?:two|three|four|\d+) artists|collected by|bought by|owned by|private collection of)\b/i

function sanitizePublicFacts(rawList) {
  if (!Array.isArray(rawList)) return []
  return rawList
    .map((line) => String(line ?? '').trim())
    .filter((line) => line.length > 0 && !OTHER_ARTIST_OR_COLLECTOR_RE.test(line))
}

export function resolvePortalUrl(rawHref, agent = null) {
  const s = String(rawHref ?? '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  if (s.startsWith('/')) {
    const rawSite = String(agent?.site ?? '').trim()
    let base = ''
    if (rawSite) {
      base = /^https?:\/\//i.test(rawSite) ? rawSite.replace(/\/+$/, '') : `https://${rawSite.replace(/\/+$/, '')}`
    } else if (typeof location !== 'undefined' && /^https?:$/i.test(location.protocol)) {
      base = location.origin
    }
    return base ? `${base}${s}` : s
  }
  return ''
}

export function resolveEncounterMeta(store, placeDef) {
  const rec = store?.raw ?? {}
  const exh =
    placeDef.exhibition ??
    store?.get?.('exhibition', placeDef.exhibitionId ?? placeDef.exhibitionSlug ?? placeDef.id) ??
    null
  const enc = placeDef.encounter ?? {}

  const role = String(placeDef.role ?? enc.role ?? exh?.role ?? 'exhibition').toLowerCase()
  const isTalk = role === 'talk' || placeDef.apparatus === 'lectern' || enc.apparatus === 'lectern'

  const title = String(placeDef.title ?? exh?.title ?? placeDef.id ?? 'Encounter Pavilion')
  const venue = String(placeDef.venue ?? enc.venue ?? exh?.venue ?? '')
  const booth = String(placeDef.booth ?? enc.booth ?? '')
  const city = String(placeDef.city ?? enc.city ?? exh?.city ?? '')
  const country = String(placeDef.country ?? enc.country ?? exh?.country ?? '')
  const dates = String(placeDef.dates ?? enc.dates ?? exh?.dates ?? exh?.opens ?? '')
  const curator = String(placeDef.curator ?? enc.curator ?? exh?.curator ?? '')
  const gallery = String(placeDef.gallery ?? enc.gallery ?? exh?.gallery ?? '')
  const premise = String(
    placeDef.premise ??
      enc.premise ??
      exh?.premise ??
      placeDef.description ??
      exh?.description ??
      placeDef.roomLabel ??
      '',
  )

  const onView = Array.isArray(placeDef.onView)
    ? placeDef.onView
    : Array.isArray(enc.onView)
      ? enc.onView
      : Array.isArray(exh?.onView)
        ? exh.onView
        : []

  const rawFacts = Array.isArray(placeDef.publicFacts)
    ? placeDef.publicFacts
    : Array.isArray(enc.publicFacts)
      ? enc.publicFacts
      : Array.isArray(exh?.publicFacts)
        ? exh.publicFacts
        : []
  const publicFacts = sanitizePublicFacts(rawFacts)

  const liveEndpoint = placeDef.liveEndpoint ?? enc.liveEndpoint ?? null
  const liveInRoom = Boolean(
    placeDef.liveInRoom === true ||
    placeDef.coupleEncounterRoom === true ||
    enc.liveInRoom === true ||
    enc.coupleEncounterRoom === true ||
    rec?.agent?.coupleEncounterRoom === true ||
    rec?.encounter?.coupleRoom === true,
  )
  const rawHref =
    (typeof liveEndpoint === 'string' ? liveEndpoint : liveEndpoint?.url) ??
    placeDef.href ??
    enc.href ??
    exh?.href ??
    ''
  const portalUrl = liveInRoom || isTalk ? resolvePortalUrl(rawHref, rec.agent) : ''
  const portalLabel =
    (typeof liveEndpoint === 'object' && liveEndpoint?.label) ||
    placeDef.portalLabel ||
    (isTalk ? 'Open Dialogue Page' : 'Step Up to Frame')

  const physicalSpec = placeDef.physicalSpec ?? enc.physicalSpec ?? null
  const exhId = exh?.id ?? placeDef.exhibitionId ?? placeDef.exhibitionSlug ?? null

  return {
    exh,
    exhId,
    role,
    isTalk,
    liveInRoom,
    title,
    venue,
    booth,
    city,
    country,
    dates,
    curator,
    gallery,
    premise,
    onView: onView.map((x) => String(x ?? '').trim()).filter(Boolean),
    publicFacts,
    physicalSpec,
    portalUrl,
    portalLabel,
    labels: labelsFor(rec),
  }
}

function formatEncounterPhysicalSpec(rawSpec) {
  let out = ''
  if (typeof rawSpec === 'string') {
    out = rawSpec.trim()
  } else if (rawSpec && typeof rawSpec === 'object') {
    if (typeof rawSpec.summary === 'string' && rawSpec.summary.trim()) {
      out = rawSpec.summary.trim()
    } else {
      const dims = typeof rawSpec.dimensions === 'string' && rawSpec.dimensions.trim()
        ? rawSpec.dimensions.trim()
        : (() => {
            const nums = [rawSpec.widthCm, rawSpec.heightCm, rawSpec.depthCm]
              .filter((n) => Number.isFinite(Number(n)) && Number(n) > 0)
            return nums.length ? `${nums.join(' × ')} cm` : ''
          })()
      const mat = String(rawSpec.materials ?? rawSpec.material ?? rawSpec.framing ?? '').trim()
      out = [dims, mat].filter(Boolean).join(' · ')
    }
  }
  return out
}

function makeHonedStoneTexture(scope) {
  return makeCanvasTexture(512, 512, (ctx, w, h) => {
    ctx.fillStyle = '#c9c7c0'
    ctx.fillRect(0, 0, w, h)
    let s = 19
    const r = () => {
      s = (s * 48271) % 2147483647
      return s / 2147483647
    }
    for (let i = 0; i < 2800; i++) {
      ctx.fillStyle = r() > 0.5 ? 'rgba(255,255,255,0.04)' : 'rgba(30,32,36,0.03)'
      ctx.fillRect(r() * w, r() * h, 3 + r() * 8, 2 + r() * 6)
    }
    ctx.strokeStyle = 'rgba(28,30,34,0.11)'
    ctx.lineWidth = 2
    ctx.strokeRect(1, 1, w - 2, h - 2)
    ctx.strokeStyle = 'rgba(255,255,255,0.14)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(w / 2, 0)
    ctx.lineTo(w / 2, h)
    ctx.moveTo(0, h / 2)
    ctx.lineTo(w, h / 2)
    ctx.stroke()
  }, scope)
}

function makeWarmOakTexture(scope) {
  return makeCanvasTexture(512, 512, (ctx, w, h) => {
    ctx.fillStyle = '#c8aa82'
    ctx.fillRect(0, 0, w, h)
    let s = 211
    const r = () => {
      s = (s * 48271) % 2147483647
      return s / 2147483647
    }
    for (let y = 0; y < h; y += 2) {
      const alpha = 0.03 + r() * 0.06
      ctx.fillStyle = r() > 0.48 ? `rgba(124, 88, 52, ${alpha})` : `rgba(242, 224, 196, ${alpha})`
      ctx.fillRect(0, y, w, 1 + r() * 2.4)
    }
    ctx.fillStyle = 'rgba(112, 76, 44, 0.14)'
    for (let i = 0; i < 320; i++) {
      ctx.fillRect(r() * w, r() * h, 10 + r() * 24, 1.1)
    }
  }, scope)
}

function makeColophonWallTex(meta, skin, scope) {
  return makeCanvasTexture(1536, 930, (ctx, w, h) => {
    ctx.fillStyle = '#f5f4ef'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#d3d1c9'
    ctx.lineWidth = 3
    ctx.strokeRect(20, 20, w - 40, h - 40)

    const pad = 74
    const maxW = w - pad * 2
    let y = 96

    const roleMap = {
      fair: 'FAIR PRESENTATION',
      talk: `${meta.labels.talkEventLabel.toUpperCase()} · DIALOGUE`,
      solo: 'SOLO EXHIBITION',
      group: 'GROUP EXHIBITION',
      exhibition: 'EXHIBITION',
    }
    ctx.fillStyle = '#6c7078'
    ctx.font = `600 22px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `ENCOUNTER PAVILION  ·  ${roleMap[meta.role] ?? meta.role.toUpperCase()}`, maxW), pad, y)
    y += 66

    ctx.fillStyle = '#121316'
    ctx.font = `700 62px ${skin.fontDisplay}`
    const titleLines = wrapCanvasText(ctx, meta.title, pad, y, maxW, 72, 2)
    y += titleLines * 72 + 12

    const locParts = [meta.venue, meta.booth ? `Booth ${meta.booth}` : '', meta.city, meta.country].filter(Boolean)
    if (locParts.length) {
      ctx.fillStyle = '#2d3036'
      ctx.font = `500 30px ${skin.fontDisplay}`
      const locLines = wrapCanvasText(ctx, locParts.join(' · '), pad, y, maxW, 40, 2)
      y += locLines * 40 + 8
    }

    const metaParts = [
      meta.dates,
      meta.gallery ? `Gallery: ${meta.gallery}` : '',
      meta.curator ? `Curated by ${meta.curator}` : '',
    ].filter(Boolean)
    if (metaParts.length) {
      ctx.fillStyle = '#5f646d'
      ctx.font = `500 23px ${skin.fontMono}`
      const mLines = wrapCanvasText(ctx, metaParts.join('  ·  '), pad, y, maxW, 32, 2)
      y += mLines * 32 + 24
    }

    ctx.strokeStyle = '#c8c6be'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(pad, y)
    ctx.lineTo(w - pad, y)
    ctx.stroke()
    y += 46

    if (meta.premise) {
      ctx.fillStyle = '#1d1f24'
      ctx.font = `400 30px ${skin.fontBody}`
      wrapCanvasText(ctx, meta.premise, pad, y, maxW, 46, 7)
    }

    ctx.strokeStyle = '#d8d6ce'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(pad, h - 108)
    ctx.lineTo(w - pad, h - 108)
    ctx.stroke()

    const formattedSpec = formatEncounterPhysicalSpec(meta.physicalSpec)
    const fallbackVenueCity = [meta.venue, meta.city].filter(Boolean).join(' · ')
    const footerNote = meta.isTalk
      ? 'DIALOGUE FORMAT · NO STATIC INSTALLATION'
      : formattedSpec
        ? formattedSpec.toUpperCase()
        : (fallbackVenueCity ? fallbackVenueCity.toUpperCase() : 'LIVE ENCOUNTER INSTALLATION')
    ctx.fillStyle = '#6c7078'
    ctx.font = `600 20px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, footerNote, maxW), pad, h - 62)
  }, scope)
}

function makeVitrineWallTex(meta, skin, scope) {
  return makeCanvasTexture(1536, 930, (ctx, w, h) => {
    ctx.fillStyle = '#f5f4ef'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#d3d1c9'
    ctx.lineWidth = 3
    ctx.strokeRect(20, 20, w - 40, h - 40)

    const pad = 74
    const maxW = w - pad * 2
    let y = 92

    if (meta.onView.length > 0) {
      ctx.fillStyle = '#6c7078'
      ctx.font = `600 22px ${skin.fontMono}`
      ctx.fillText('ON VIEW', pad, y)
      y += 40

      ctx.fillStyle = '#14161a'
      ctx.font = `500 27px ${skin.fontBody}`
      for (const item of meta.onView.slice(0, 4)) {
        const lines = wrapCanvasText(ctx, `—  ${item}`, pad, y, maxW, 37, 2)
        y += lines * 37 + 10
      }

      y += 14
      ctx.strokeStyle = '#d3d1c9'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(pad, y)
      ctx.lineTo(w - pad, y)
      ctx.stroke()
      y += 42
    }

    ctx.fillStyle = '#6c7078'
    ctx.font = `600 22px ${skin.fontMono}`
    ctx.fillText(meta.publicFacts.length ? 'PUBLIC RECORD & CONTEXT' : 'EXHIBITION NOTES', pad, y)
    y += 42

    const factLimitY = h - (meta.portalUrl ? 132 : 76)
    const facts = meta.publicFacts.length
      ? meta.publicFacts
      : meta.premise
        ? [meta.premise]
        : ['Live encounter recorded in the public archive.']

    ctx.fillStyle = '#202227'
    ctx.font = `400 24px ${skin.fontBody}`
    for (let i = 0; i < facts.length && y < factLimitY - 24; i++) {
      const prefix = meta.publicFacts.length > 1 ? `${String(i + 1).padStart(2, '0')}  ` : ''
      const maxRemainingLines = Math.max(1, Math.min(3, Math.floor((factLimitY - y) / 33)))
      const lines = wrapCanvasText(ctx, `${prefix}${facts[i]}`, pad, y, maxW, 33, maxRemainingLines)
      y += lines * 33 + 14
    }

    if (meta.portalUrl) {
      ctx.fillStyle = '#121316'
      ctx.fillRect(pad, h - 108, maxW, 58)
      ctx.fillStyle = '#f5f4ef'
      ctx.font = `600 21px ${skin.fontMono}`
      const cleanHost = meta.portalUrl.replace(/^https?:\/\//i, '')
      ctx.fillText(fitCanvasLine(ctx, `${meta.portalLabel.toUpperCase()}  →  ${cleanHost}`, maxW - 48), pad + 24, h - 72)
    }
  }, scope)
}

function makeTombstoneTex(meta, skin, agentName = meta?.labels?.nameFallback, scope = null) {
  return makeCanvasTexture(640, 412, (ctx, w, h) => {
    ctx.fillStyle = '#f4f2ec'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = 'rgba(28, 26, 22, 0.12)'
    ctx.lineWidth = 2
    ctx.strokeRect(2, 2, w - 4, h - 4)

    const padX = 48
    const maxW = w - padX * 2
    ctx.fillStyle = '#1b1a18'
    ctx.font = `600 26px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, String(agentName || meta?.labels?.nameFallback || '').toUpperCase(), maxW), padX, 74)

    ctx.fillStyle = '#22211e'
    ctx.font = 'italic 400 29px Georgia, "Times New Roman", serif'
    wrapCanvasText(ctx, meta.title, padX, 118, maxW, 34, 1)

    ctx.fillStyle = '#55524c'
    ctx.fillRect(padX, 146, 32, 2)

    ctx.fillStyle = '#383632'
    ctx.font = `400 20px ${skin.fontBody}`
    const formattedSpec = formatEncounterPhysicalSpec(meta.physicalSpec)
    const venueCity = [meta.venue, meta.city].filter(Boolean).join(' · ')
    const descLine = meta.isTalk
      ? [meta.venue, meta.dates].filter(Boolean).join(' · ')
      : formattedSpec
        ? formattedSpec
        : (venueCity || 'Live encounter installation')
    wrapCanvasText(ctx, descLine, padX, 190, maxW, 30, 3)

    ctx.fillStyle = '#4a4742'
    ctx.font = `400 20px ${skin.fontBody}`
    const subLine = meta.isTalk
      ? (meta.city || '')
      : (venueCity || meta.dates || '')
    if (subLine) {
      ctx.fillText(fitCanvasLine(ctx, subLine, maxW), padX, 314)
    }

    ctx.fillStyle = 'rgba(27, 26, 24, 0.52)'
    ctx.font = `600 17px ${skin.fontMono}`
    const cta = meta.isTalk
      ? (meta.portalUrl ? `${meta.portalLabel.toUpperCase()}  ↗` : 'CLICK TO INSPECT')
      : meta.liveInRoom
        ? 'CLICK FRAME TO TALK  →'
        : 'AT REST · CLICK TO INSPECT'
    ctx.fillText(fitCanvasLine(ctx, cta, maxW), padX, 366)
  }, scope)
}

function makeOpalDiffuserTex(img = null, meta = null, skin = null, scope = null) {
  const tex = makeCanvasTexture(1024, 1024, (ctx, w, h) => {
    const bgGrad = ctx.createRadialGradient(w * 0.5, h * 0.48, w * 0.08, w * 0.5, h * 0.5, w * 0.72)
    bgGrad.addColorStop(0, '#9fa5ab')
    bgGrad.addColorStop(0.58, '#8d9297')
    bgGrad.addColorStop(1, '#797e83')
    ctx.fillStyle = bgGrad
    ctx.fillRect(0, 0, w, h)

    const edgeShade = ctx.createLinearGradient(0, 0, 0, 48)
    edgeShade.addColorStop(0, 'rgba(18, 20, 22, 0.32)')
    edgeShade.addColorStop(1, 'rgba(18, 20, 22, 0)')
    ctx.fillStyle = edgeShade
    ctx.fillRect(0, 0, w, 48)

    const pad = Math.round(w * 0.19)
    const inner = w - pad * 2

    if (img && (img.naturalWidth || img.width)) {
      const iw = img.naturalWidth || img.width
      const ih = img.naturalHeight || img.height
      const side = Math.min(iw, ih)
      const sx = (iw - side) / 2
      const sy = ih > iw ? (ih - side) * 0.15 : (ih - side) / 2

      ctx.save()
      ctx.shadowColor = 'rgba(205, 218, 232, 0.48)'
      ctx.shadowBlur = 32
      ctx.fillStyle = '#aeb6be'
      ctx.fillRect(pad, pad, inner, inner)
      ctx.restore()

      ctx.save()
      ctx.beginPath()
      ctx.rect(pad, pad, inner, inner)
      ctx.clip()
      ctx.filter = 'blur(1.4px) contrast(0.92) brightness(1.06) saturate(0.15)'
      ctx.drawImage(img, sx, sy, side, side, pad, pad, inner, inner)
      ctx.filter = 'none'

      ctx.fillStyle = 'rgba(176, 189, 202, 0.30)'
      ctx.fillRect(pad, pad, inner, inner)

      const innerEdge = ctx.createRadialGradient(w / 2, h / 2, inner * 0.38, w / 2, h / 2, inner * 0.72)
      innerEdge.addColorStop(0, 'rgba(155, 164, 174, 0)')
      innerEdge.addColorStop(1, 'rgba(138, 145, 152, 0.28)')
      ctx.fillStyle = innerEdge
      ctx.fillRect(pad, pad, inner, inner)
      ctx.restore()
    } else {
      const restGrad = ctx.createRadialGradient(w / 2, h / 2, inner * 0.08, w / 2, h / 2, inner * 0.65)
      restGrad.addColorStop(0, 'rgba(218, 224, 230, 0.55)')
      restGrad.addColorStop(1, 'rgba(148, 154, 160, 0.18)')
      ctx.fillStyle = restGrad
      ctx.fillRect(pad, pad, inner, inner)
      if (meta && skin && !img) {
        ctx.fillStyle = 'rgba(28, 32, 36, 0.42)'
        ctx.textAlign = 'center'
        ctx.font = `500 22px ${skin.fontMono}`
        ctx.fillText('ENCOUNTER', w / 2, h / 2 + 8)
        ctx.textAlign = 'left'
      }
    }
  }, scope)
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  return tex
}

function makeLecternSheetTex(meta, skin, scope) {
  return makeCanvasTexture(768, 512, (ctx, w, h) => {
    ctx.fillStyle = '#f7f6f2'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#d4d2ca'
    ctx.lineWidth = 2
    ctx.strokeRect(18, 18, w - 36, h - 36)

    const maxW = w - 88
    ctx.fillStyle = '#6c7078'
    ctx.font = `600 18px ${skin.fontMono}`
    ctx.fillText(`${meta.labels.talkEventLabel.toUpperCase()} · DIALOGUE FORMAT`, 44, 64)

    ctx.fillStyle = '#141518'
    ctx.font = `700 38px ${skin.fontDisplay}`
    wrapCanvasText(ctx, meta.title, 44, 120, maxW, 46, 2)

    ctx.fillStyle = '#575c64'
    ctx.font = `500 20px ${skin.fontMono}`
    const sub = [meta.venue, meta.city, meta.dates].filter(Boolean).join(' · ')
    wrapCanvasText(ctx, sub, 44, 218, maxW, 28, 2)

    ctx.strokeStyle = '#d3d1c9'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(44, 280)
    ctx.lineTo(w - 44, 280)
    ctx.stroke()

    ctx.fillStyle = '#222429'
    ctx.font = `400 23px ${skin.fontBody}`
    wrapCanvasText(ctx, meta.premise || meta.onView.join(' · '), 44, 322, maxW, 34, 4)
  }, scope)
}

export function buildEncounterPavilion(store, placeDef, opts = {}) {
  const { onPortalAction } = opts ?? {}
  const prevRoom = opts?.prevRoom ?? placeDef?._doorways?.prevRoom ?? null
  const nextRoom = opts?.nextRoom ?? placeDef?._doorways?.nextRoom ?? null

  const rec = store?.raw ?? {}
  const skin = rec.skin ?? {
    fontDisplay: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontBody: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    fontMono: 'ui-monospace, "SF Mono", Menlo, monospace',
    room: { wall: '#ebeae4', floor: '#c9c7c0', ceiling: '#f4f3ee', light: '#ecebe6', bg: '#e3e2dc' },
  }
  const meta = resolveEncounterMeta(store, placeDef)
  const agentName = String(rec.agent?.name ?? meta.labels.nameFallback).trim() || meta.labels.nameFallback
  const scope = createRoomScope()
  const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

  const W = Number(placeDef.geometry?.width) || 8.0
  const D = Number(placeDef.geometry?.depth) || 8.0
  const H = Number(placeDef.geometry?.height) || 4.2
  const centerZ = -D * 0.56
  const steleZ = centerZ
  const seatedCamera = {
    pos: [0, 1.38, steleZ + 1.32],
    lookAt: [0, 1.52, steleZ],
  }

  const root = new THREE.Group()
  root.name = `encounter-pavilion:${placeDef.id}`
  const interactables = []

  // ── Museum Lighting ────────────────────────────────────────────────────────
  root.add(new THREE.AmbientLight(0xf6f7fa, 0.76))

  const skylightDir = new THREE.DirectionalLight(0xfffdf8, 0.58)
  skylightDir.position.set(0.6, H + 2.2, -D * 0.45)
  root.add(skylightDir)

  const fillDir = new THREE.DirectionalLight(0xdce3ee, 0.28)
  fillDir.position.set(-2.4, H * 0.85, -1.2)
  root.add(fillDir)

  const centerSpot = new THREE.SpotLight(0xfffaf0, 2.4, 9.5, Math.PI / 4.2, 0.65, 1.3)
  centerSpot.position.set(0, H - 0.22, centerZ + 1.45)
  centerSpot.target.position.set(0, meta.isTalk ? 1.05 : 1.52, centerZ)
  root.add(centerSpot, centerSpot.target)

  const westWash = new THREE.SpotLight(0xf8f9fb, 1.4, 8.0, Math.PI / 3, 0.72, 1.4)
  westWash.position.set(-W / 2 + 1.8, H - 0.25, -D / 2)
  westWash.target.position.set(-W / 2, 1.72, -D / 2)
  root.add(westWash, westWash.target)

  const eastWash = new THREE.SpotLight(0xf8f9fb, 1.4, 8.0, Math.PI / 3, 0.72, 1.4)
  eastWash.position.set(W / 2 - 1.8, H - 0.25, -D / 2)
  eastWash.target.position.set(W / 2, 1.72, -D / 2)
  root.add(eastWash, eastWash.target)

  // ── Architectural Shell (8m × 8m × 4.2m Monochrome Museum Pavilion) ───────
  const floorTex = makeHonedStoneTexture(scope)
  floorTex.wrapS = floorTex.wrapT = THREE.RepeatWrapping
  floorTex.repeat.set(Math.max(1, Math.round(W / 1.6)), Math.max(1, Math.round(D / 1.6)))

  const plasterTex = makePlasterTexture('#ebeae4', scope)
  plasterTex.wrapS = plasterTex.wrapT = THREE.RepeatWrapping
  plasterTex.repeat.set(2, 1)
  const wallMat = new THREE.MeshStandardMaterial({ map: plasterTex, roughness: 0.92, metalness: 0.01 })

  buildRoomShell(root, {
    width: W,
    depth: D,
    height: H,
    wallMat,
    floorMat: new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.72, metalness: 0.05 }),
    ceilingColor: '#f3f2ed',
    ceilingRoughness: 0.96,
  })

  // Overhead recessed museum skylight coffer + anodized aluminum track rails
  const skyW = Math.min(4.6, W - 2.4)
  const skyD = Math.min(4.6, D - 2.4)
  const skylightFrame = new THREE.Mesh(
    new THREE.BoxGeometry(skyW + 0.16, 0.08, skyD + 0.16),
    new THREE.MeshStandardMaterial({ color: '#dcdbd4', roughness: 0.85 }),
  )
  skylightFrame.position.set(0, H - 0.04, -D / 2)
  root.add(skylightFrame)

  const skylightDiffuser = new THREE.Mesh(
    new THREE.PlaneGeometry(skyW, skyD),
    new THREE.MeshBasicMaterial({ color: 0xfefdf9 }),
  )
  skylightDiffuser.rotation.x = Math.PI / 2
  skylightDiffuser.position.set(0, H - 0.082, -D / 2)
  root.add(skylightDiffuser)

  const trackMat = new THREE.MeshStandardMaterial({ color: 0x222429, roughness: 0.48, metalness: 0.55 })
  const trackHalfW = skyW / 2 + 0.34
  const trackHalfD = skyD / 2 + 0.34
  for (const sx of [-1, 1]) {
    const railNS = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.032, skyD + 0.72), trackMat)
    railNS.position.set(sx * trackHalfW, H - 0.12, -D / 2)
    root.add(railNS)
  }
  for (const sz of [-1, 1]) {
    const railEW = new THREE.Mesh(new THREE.BoxGeometry(skyW + 0.72, 0.032, 0.032), trackMat)
    railEW.position.set(0, H - 0.12, -D / 2 + sz * trackHalfD)
    root.add(railEW)
  }
  const canGeo = new THREE.CylinderGeometry(0.038, 0.045, 0.13, 14)
  const canPositions = [
    [0, H - 0.2, centerZ + 1.45, 0.48, 0],
    [-trackHalfW, H - 0.2, -D / 2, 0, -0.55],
    [trackHalfW, H - 0.2, -D / 2, 0, 0.55],
    [0, H - 0.2, -D / 2 - trackHalfD, -0.35, 0],
  ]
  for (const [cx, cy, cz, rx, rz] of canPositions) {
    const can = new THREE.Mesh(canGeo, trackMat)
    can.position.set(cx, cy, cz)
    can.rotation.set(rx, 0, rz)
    root.add(can)
  }

  // Crisp shadow-gap skirting around all 4 walls
  const skirtMat = new THREE.MeshStandardMaterial({ color: 0x24262b, roughness: 0.65, metalness: 0.2 })
  for (const sx of [-1, 1]) {
    const s = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.055, D), skirtMat)
    s.position.set(sx * (W / 2 - 0.011), 0.028, -D / 2)
    root.add(s)
  }
  for (const sz of [0, -D]) {
    const s = new THREE.Mesh(new THREE.BoxGeometry(W, 0.055, 0.022), skirtMat)
    s.position.set(0, 0.028, sz === 0 ? -0.011 : -D + 0.011)
    root.add(s)
  }

  // North Wall quiet architectural frieze title — lifted cleanly above the central 2.42m stele sightline!
  const friezeTex = makeCanvasTexture(1200, 180, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#202227'
    ctx.font = `600 44px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, meta.title.toUpperCase(), w - 80), w / 2, 76)
    ctx.fillStyle = '#6c7078'
    ctx.font = `500 22px ${skin.fontMono}`
    const line2 = [meta.venue, meta.city, meta.dates].filter(Boolean).join('  ·  ')
    ctx.fillText(fitCanvasLine(ctx, line2, w - 80), w / 2, 128)
    ctx.textAlign = 'left'
  }, scope)
  const frieze = new THREE.Mesh(
    new THREE.PlaneGeometry(4.8, 0.72),
    new THREE.MeshBasicMaterial({ map: friezeTex, transparent: true }),
  )
  const friezeY = H >= 4.0 ? Math.min(H - 0.44, 3.64) : Math.max(3.05, H - 0.44)
  frieze.position.set(0, friezeY, -D + 0.025)
  root.add(frieze)

  // ── Portal Action Helper ───────────────────────────────────────────────────
  const triggerPortal = () => {
    if (!meta.portalUrl) return
    if (typeof onPortalAction === 'function') {
      onPortalAction({
        url: meta.portalUrl,
        label: meta.portalLabel,
        place: placeDef,
        exhibition: meta.exh,
      })
    } else if (typeof window !== 'undefined') {
      window.open(meta.portalUrl, '_blank', 'noopener,noreferrer')
    }
  }

  // ── Centerpiece Apparatus ──────────────────────────────────────────────────
  let presenceGlowLight = null
  let haloMat = null
  let lecternLedMat = null

  if (meta.isTalk) {
    const lecternGroup = new THREE.Group()
    lecternGroup.position.set(0, 0, centerZ)
    root.add(lecternGroup)

    const plinthBase = new THREE.Mesh(
      new THREE.BoxGeometry(0.76, 0.05, 0.62),
      new THREE.MeshStandardMaterial({ color: '#26282e', roughness: 0.72, metalness: 0.15 }),
    )
    plinthBase.position.set(0, 0.025, 0)
    lecternGroup.add(plinthBase)

    const column = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 1.06, 0.28),
      new THREE.MeshStandardMaterial({ color: '#deddd7', roughness: 0.82 }),
    )
    column.position.set(0, 0.58, 0)
    lecternGroup.add(column)

    const deskPivot = new THREE.Group()
    deskPivot.position.set(0, 1.13, 0.04)
    deskPivot.rotation.x = 0.32
    lecternGroup.add(deskPivot)

    const deskSlab = new THREE.Mesh(
      new THREE.BoxGeometry(0.72, 0.032, 0.46),
      new THREE.MeshStandardMaterial({ color: '#1b1d22', roughness: 0.6, metalness: 0.18 }),
    )
    deskPivot.add(deskSlab)

    const sheetTex = makeLecternSheetTex(meta, skin, scope)
    const sheetMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.62, 0.38),
      new THREE.MeshBasicMaterial({ map: sheetTex }),
    )
    sheetMesh.rotation.x = -Math.PI / 2
    sheetMesh.position.set(0, 0.018, 0)
    deskPivot.add(sheetMesh)

    const micStem = new THREE.Mesh(
      new THREE.CylinderGeometry(0.004, 0.005, 0.24, 8),
      trackMat,
    )
    micStem.position.set(0.24, 0.13, -0.14)
    micStem.rotation.x = 0.28
    deskPivot.add(micStem)

    const micHead = new THREE.Mesh(new THREE.SphereGeometry(0.014, 12, 12), trackMat)
    micHead.position.set(0.24, 0.24, -0.08)
    deskPivot.add(micHead)

    lecternLedMat = new THREE.MeshBasicMaterial({ color: 0xf4f4f2, transparent: true, opacity: 0.7 })
    const ledDot = new THREE.Mesh(new THREE.CircleGeometry(0.012, 16), lecternLedMat)
    ledDot.rotation.x = -Math.PI / 2
    ledDot.position.set(-0.26, 0.019, -0.16)
    deskPivot.add(ledDot)

    const benchTop = new THREE.Mesh(
      new THREE.BoxGeometry(1.7, 0.06, 0.44),
      new THREE.MeshStandardMaterial({ color: '#d8d7d0', roughness: 0.78 }),
    )
    benchTop.position.set(0, 0.44, centerZ + 2.05)
    root.add(benchTop)
    for (const bx of [-0.68, 0.68]) {
      const leg = new THREE.Mesh(
        new THREE.BoxGeometry(0.08, 0.42, 0.38),
        new THREE.MeshStandardMaterial({ color: '#26282e', roughness: 0.65 }),
      )
      leg.position.set(bx, 0.21, centerZ + 2.05)
      root.add(leg)
    }

    const lecternTitle = meta.portalUrl
      ? `${meta.portalLabel} · ${meta.portalUrl.replace(/^https?:\/\//i, '')}`
      : `${meta.title} · Dialogue Lectern`
    interactables.push({
      mesh: sheetMesh,
      kind: meta.portalUrl ? 'portal' : 'exhibition',
      id: meta.portalUrl ? placeDef.id : (meta.exhId ?? placeDef.id),
      title: lecternTitle,
      focus: { x: 0, z: centerZ + 1.15, yaw: 0, pitch: -0.26 },
      ...(meta.portalUrl ? { onSelect: triggerPortal } : {}),
    })
  } else {
    // Centered architectural pedestal + true-to-scale 46 × 46 × 4 cm matte-black beech frame + frosted opal diffuser
    const steleGroup = new THREE.Group()
    steleGroup.position.set(0, 0, centerZ)
    root.add(steleGroup)

    const steleW = 0.96
    const steleH = 2.38
    const steleD = 0.32

    const baseReveal = new THREE.Mesh(
      new THREE.BoxGeometry(steleW - 0.06, 0.045, steleD - 0.06),
      new THREE.MeshStandardMaterial({ color: '#202227', roughness: 0.7 }),
    )
    baseReveal.position.set(0, 0.0225, 0)
    steleGroup.add(baseReveal)

    const steleBody = new THREE.Mesh(
      new THREE.BoxGeometry(steleW, steleH, steleD),
      new THREE.MeshStandardMaterial({ map: plasterTex, color: '#f3f2ed', roughness: 0.84, metalness: 0.02 }),
    )
    steleBody.position.set(0, 0.045 + steleH / 2, 0)
    steleGroup.add(steleBody)

    const steleEdges = makeWireBorder(steleW + 0.004, steleH + 0.004, steleD + 0.004, 0xbbb9b0, 0.65)
    steleEdges.position.copy(steleBody.position)
    steleGroup.add(steleEdges)

    const FRAME_OUTER = 0.46
    const RAIL_W = 0.014
    const FRAME_DEPTH = 0.042
    const EYE_Y = 1.54
    const FRONT_Z = steleD / 2

    const frameGroup = new THREE.Group()
    frameGroup.position.set(0, EYE_Y, FRONT_Z + FRAME_DEPTH / 2)
    steleGroup.add(frameGroup)

    const shadowTex = makeCanvasTexture(256, 256, (ctx, w, h) => {
      const g = ctx.createLinearGradient(0, 0, 0, h)
      g.addColorStop(0, 'rgba(18, 17, 15, 0.34)')
      g.addColorStop(0.55, 'rgba(18, 17, 15, 0.14)')
      g.addColorStop(1, 'rgba(18, 17, 15, 0)')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, w, h)
    }, scope)
    const frameDropShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(FRAME_OUTER + 0.02, 0.14),
      new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }),
    )
    frameDropShadow.position.set(0, -FRAME_OUTER / 2 - 0.062, -FRAME_DEPTH / 2 + 0.002)
    frameGroup.add(frameDropShadow)

    const blackBeechMat = new THREE.MeshStandardMaterial({ color: 0x151618, roughness: 0.62, metalness: 0.04 })
    const topRail = new THREE.Mesh(new THREE.BoxGeometry(FRAME_OUTER, RAIL_W, FRAME_DEPTH), blackBeechMat)
    topRail.position.set(0, FRAME_OUTER / 2 - RAIL_W / 2, 0)
    const bottomRail = new THREE.Mesh(new THREE.BoxGeometry(FRAME_OUTER, RAIL_W, FRAME_DEPTH), blackBeechMat)
    bottomRail.position.set(0, -(FRAME_OUTER / 2 - RAIL_W / 2), 0)
    const sideLen = FRAME_OUTER - RAIL_W * 2
    const leftRail = new THREE.Mesh(new THREE.BoxGeometry(RAIL_W, sideLen, FRAME_DEPTH), blackBeechMat)
    leftRail.position.set(-(FRAME_OUTER / 2 - RAIL_W / 2), 0, 0)
    const rightRail = new THREE.Mesh(new THREE.BoxGeometry(RAIL_W, sideLen, FRAME_DEPTH), blackBeechMat)
    rightRail.position.set(FRAME_OUTER / 2 - RAIL_W / 2, 0, 0)
    frameGroup.add(topRail, bottomRail, leftRail, rightRail)

    haloMat = new THREE.MeshBasicMaterial({ color: 0xd9e2ec, transparent: true, opacity: 0.03 })
    const haloBack = new THREE.Mesh(new THREE.PlaneGeometry(FRAME_OUTER - RAIL_W * 2, FRAME_OUTER - RAIL_W * 2), haloMat)
    haloBack.position.set(0, 0, FRAME_DEPTH / 2 - 0.014)
    frameGroup.add(haloBack)

    const encounterWork =
      store?.get?.('work', 'encounter') ??
      (Array.isArray(placeDef.items)
        ? placeDef.items
            .filter((it) => it.entityKind === 'work' && it.entityId)
            .map((it) => store?.get?.('work', it.entityId))
            .find((w) => w?.image || w?.wallImage)
        : null) ??
      null
    const frameCandidates = [
      placeDef.frameImage,
      placeDef.encounter?.frameImage,
      encounterWork?.image,
      encounterWork?.wallImage,
    ]
      .map((u) => String(u ?? '').trim())
      .filter((u, i, arr) => u && arr.indexOf(u) === i)

    const initialOpalTex = makeOpalDiffuserTex(null, meta, skin, scope)
    const apertureSize = FRAME_OUTER - RAIL_W * 2 + 0.002
    const apertureMat = new THREE.MeshStandardMaterial({
      map: initialOpalTex,
      emissive: new THREE.Color(0xdce6f0),
      emissiveMap: initialOpalTex,
      emissiveIntensity: 0.28,
      roughness: 0.72,
      metalness: 0.02,
    })

    const loadOpalPortrait = (idx = 0) => {
      if (idx >= frameCandidates.length || scope.isDisposed()) return
      const img = new Image()
      img.crossOrigin = 'anonymous'
      scope.trackImage(img)
      img.onload = () => {
        scope.untrackImage(img)
        if (scope.isDisposed()) return
        const prevMap = apertureMat.map
        if (prevMap) {
          scope.untrackTexture(prevMap)
          prevMap.dispose?.()
        }
        const opalTex = makeOpalDiffuserTex(img, meta, skin, scope)
        apertureMat.map = opalTex
        apertureMat.emissiveMap = opalTex
        apertureMat.emissiveIntensity = 0.34
        apertureMat.needsUpdate = true
      }
      img.onerror = () => {
        scope.untrackImage(img)
        if (!scope.isDisposed()) loadOpalPortrait(idx + 1)
      }
      img.src = frameCandidates[idx]
    }
    loadOpalPortrait(0)

    const apertureMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(apertureSize, apertureSize),
      apertureMat,
    )
    apertureMesh.position.set(0, 0, FRAME_DEPTH / 2 - 0.01)
    frameGroup.add(apertureMesh)

    presenceGlowLight = new THREE.PointLight(0xeef3f8, 0.28, 2.4, 2)
    presenceGlowLight.position.set(0, EYE_Y, steleZ + FRONT_Z + 0.28)
    root.add(presenceGlowLight)

    const labelW = 0.22
    const labelH = 0.142
    const labelX = -(FRAME_OUTER / 2) + labelW / 2 + 0.008
    const labelY = EYE_Y - FRAME_OUTER / 2 - 0.165

    const labelShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(labelW + 0.008, labelH + 0.008),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.16, depthWrite: false }),
    )
    labelShadow.position.set(labelX + 0.003, labelY - 0.004, FRONT_Z + 0.002)
    steleGroup.add(labelShadow)

    const tombTex = makeTombstoneTex(meta, skin, agentName, scope)
    const tombMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(labelW, labelH),
      new THREE.MeshBasicMaterial({ map: tombTex }),
    )
    tombMesh.position.set(labelX, labelY, FRONT_Z + 0.005)
    steleGroup.add(tombMesh)

    // Minimalist warm oak & honed limestone museum viewing bench facing the frame
    const benchZ = steleZ + 1.35
    const benchGroup = new THREE.Group()
    benchGroup.name = 'encounter-viewing-bench'
    benchGroup.position.set(0, 0, benchZ)
    root.add(benchGroup)

    const oakTex = makeWarmOakTexture(scope)
    const oakMat = new THREE.MeshStandardMaterial({ map: oakTex, roughness: 0.54, metalness: 0.03 })
    const limestoneLegMat = new THREE.MeshStandardMaterial({ map: plasterTex, color: '#e4e2da', roughness: 0.84, metalness: 0.02 })
    const shadowRevealMat = new THREE.MeshStandardMaterial({ color: '#24262b', roughness: 0.72 })

    const benchW = 1.22
    const benchH = 0.44
    const benchD = 0.42
    const seatThickness = 0.064
    const legH = benchH - seatThickness - 0.024

    const benchShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(benchW + 0.24, benchD + 0.24),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.14, depthWrite: false }),
    )
    benchShadow.rotation.x = -Math.PI / 2
    benchShadow.position.set(0, 0.004, 0)
    benchGroup.add(benchShadow)

    for (const bx of [-0.42, 0.42]) {
      const foot = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.024, benchD - 0.09), shadowRevealMat)
      foot.position.set(bx, 0.012, 0)
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.135, legH, benchD - 0.06), limestoneLegMat)
      leg.position.set(bx, 0.024 + legH / 2, 0)
      benchGroup.add(foot, leg)
    }

    const benchTop = new THREE.Mesh(new THREE.BoxGeometry(benchW, seatThickness, benchD), oakMat)
    benchTop.position.set(0, benchH - seatThickness / 2, 0)
    benchGroup.add(benchTop)

    const stretcher = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.024, 0.036), shadowRevealMat)
    stretcher.position.set(0, 0.16, 0)
    benchGroup.add(stretcher)

    // Keep exhibition/encounter rooms at rest unless explicitly configured with liveInRoom / coupleEncounterRoom.
    const seatFocus = { x: 0, z: steleZ + 1.32, yaw: 0, pitch: 0.09 }
    const restSub = [meta.venue, meta.city, meta.dates].filter(Boolean).join(' · ') || 'At rest'
    const makeFrameInteractable = (mesh) =>
      meta.liveInRoom
        ? {
            mesh,
            kind: 'encounter-seat',
            action: 'live-encounter',
            id: placeDef.id,
            exhibitionId: meta.exhId ?? placeDef.id,
            title: `Speak with ${agentName}`,
            sub: meta.title,
            focus: seatFocus,
            seatedCamera,
            portalUrl: meta.portalUrl || null,
            maxDist: 12,
          }
        : {
            mesh,
            kind: 'exhibition',
            id: meta.exhId ?? placeDef.id,
            exhibitionId: meta.exhId ?? placeDef.id,
            title: meta.title || 'Encounter Pavilion',
            sub: `At rest · ${restSub}`,
            focus: seatFocus,
            maxDist: 12,
          }

    interactables.push(
      makeFrameInteractable(apertureMesh),
      makeFrameInteractable(tombMesh),
      makeFrameInteractable(benchTop),
    )
  }

  // ── West Wall: Typographic Title & Colophon Wall ───────────────────────────
  const colophonTex = makeColophonWallTex(meta, skin, scope)
  const colophonMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(3.8, 2.3),
    new THREE.MeshBasicMaterial({ map: colophonTex }),
  )
  colophonMesh.position.set(-W / 2 + 0.025, 1.72, -D / 2)
  colophonMesh.rotation.y = Math.PI / 2
  root.add(colophonMesh)

  if (meta.exhId) {
    interactables.push({
      mesh: colophonMesh,
      kind: 'exhibition',
      id: meta.exhId,
      title: `${meta.title} · Colophon & Exhibition Record`,
      focus: { x: -W / 2 + 2.25, z: -D / 2, yaw: Math.PI / 2, pitch: 0 },
    })
  }

  // ── East Wall: Vitrine / Context Wall (`onView[]` + `publicFacts[]`) ───────
  const vitrineTex = makeVitrineWallTex(meta, skin, scope)
  const vitrineMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(3.8, 2.3),
    new THREE.MeshBasicMaterial({ map: vitrineTex }),
  )
  vitrineMesh.position.set(W / 2 - 0.025, 1.72, -D / 2)
  vitrineMesh.rotation.y = -Math.PI / 2
  root.add(vitrineMesh)

  const vitrineEdge = makeWireBorder(3.84, 2.34, 0.04, 0x3b3f47, 0.72)
  vitrineEdge.position.set(W / 2 - 0.03, 1.72, -D / 2)
  vitrineEdge.rotation.y = -Math.PI / 2
  root.add(vitrineEdge)

  interactables.push({
    mesh: vitrineMesh,
    kind: meta.portalUrl && !meta.exhId ? 'portal' : 'exhibition',
    id: meta.exhId ?? placeDef.id,
    title: meta.portalUrl
      ? `${meta.title} · Context Wall (${meta.portalLabel})`
      : `${meta.title} · Vitrine & Context Wall`,
    focus: { x: W / 2 - 2.25, z: -D / 2, yaw: -Math.PI / 2, pitch: 0 },
    ...(meta.portalUrl && !meta.exhId ? { onSelect: triggerPortal } : {}),
  })

  // ── Architectural Room-to-Room Doorways (North doorway shifts right of central stele!) ─
  const doorways = addRoomDoorways(root, {
    prevRoom,
    nextRoom,
    width: W,
    depth: D,
    height: H,
    wallZBack: -D + 0.04,
    wallZFront: -0.04,
    backObstacles: [{ x: 0, w: 1.5 }],
    interactables,
    skin,
    scope,
  })

  // ── Subtle Ambient Halo Animation (`update(t)` & `tick(dt)`) ───────────────
  let elapsed = 0

  function update(t = 0) {
    if (reducedMotion) return
    const pulse = 0.5 + 0.5 * Math.sin(t * 1.1)
    if (haloMat) haloMat.opacity = 0.02 + pulse * 0.03
    if (presenceGlowLight) presenceGlowLight.intensity = 0.24 + pulse * 0.08
    if (lecternLedMat) lecternLedMat.opacity = 0.35 + pulse * 0.55
  }

  function tick(dt = 0) {
    if (reducedMotion) return
    elapsed += dt
    update(elapsed)
  }

  // ── Walkable Floor Bounds & Guided Tour ────────────────────────────────────
  const D2 = Math.PI / 180
  const blocks = [
    [-0.82, steleZ - 0.54, 0.82, steleZ + 0.54],
  ]
  if (meta.isTalk) {
    blocks.push([-0.96, steleZ + 1.72, 0.96, steleZ + 2.38])
  } else {
    blocks.push([-0.76, steleZ + 1.04, 0.76, steleZ + 1.66])
  }

  // Match the opening angle of the former 64 cm display at the real 46 cm scale.
  // Do not move the lectern entrance or put the visitor inside the bench.
  const entrance = meta.isTalk ? -0.92 : Math.min(-0.92, Math.max(steleZ + 1.85,
    steleZ + 0.19 + (-0.92 - steleZ - 0.20) * (0.46 / 0.64)))
  const placeConfig = {
    title: meta.title,
    eye: 1.6,
    pace: 1.05,
    start: { x: 0, z: entrance, yaw: 0, pitch: -0.04 },
    ground: {
      rect: [-W / 2 + 0.65, -D + 0.68, W / 2 - 0.65, -0.60],
      blocks,
    },
    walk: [
      { x: 0, z: entrance, yaw: 0, pitch: -0.04, hold: 2.2 },
      { x: 0, z: steleZ + 2.02, yaw: 0, pitch: -2 * D2, hold: 3.4 },
      { x: -1.65, z: -D / 2, yaw: 90 * D2, hold: 3.0 },
      { x: 1.65, z: -D / 2, yaw: -90 * D2, hold: 3.0 },
      { x: 0, z: steleZ + 1.98, yaw: 0, pitch: -2 * D2, hold: 3.5 },
    ],
    light: '#ecebe6',
    grade: 'none',
    bg: 0xe3e2dc,
    ink: 0x17181b,
  }

  return {
    root,
    placeConfig,
    interactables,
    doorways,
    seatedCamera,
    contributors: [],
    update,
    tick,
    updateForDate: () => {},
    setThreadsVisible: () => {},
    dispose: () => scope.dispose(),
  }
}
