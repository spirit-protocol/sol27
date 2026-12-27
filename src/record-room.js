// Generic Record-Driven Walkable Room Renderer (Three.js).
// Museum-grade architecture built directly from solworld.record/v1:
//   - Procedural lime-plaster wall grain, honed gallery floor, soft wall-wash track light pools, curved VTV plan wall
//   - Epistemic Material Coding: Photographed vs Measured Plan / Rendering vs Inferred wireframe
//   - Opposite-wall corridor pairing (AI backlit left wall; human self-photos on thin nylon wires right wall)
//   - Smooth Animated Time Control (tick): Correction Seams glide proud; pre-existence items ghost out smoothly
//   - Interactive Relationships as Architecture: Contributor Pillars + 3D mycelium filaments + Mute/Isolate Pillar
import * as THREE from 'three'
import { addRoomDoorways } from './room-doorways.js'
import { getRoomGuide } from './guided-tour.js'
import {
  buildBacklitLightboxAssembly,
  buildRoomShell,
  computeLightboxRoomLighting,
  createRoomScope,
  fitCanvasLine,
  isBacklitLightboxWork,
  isMonochromeWork,
  loadFramedImageMaterial,
  makeCanvasTexture,
  makeLightboxGlowTexture,
  makePlasterTexture,
  makeWireBorder,
  wrapCanvasText,
} from './room-kit.js'

function makeTextPlate(title, meta, body, { bg = '#121316', ink = '#f2f2f0', accent = '#8e9299', border = '#444', badge = '' } = {}, scope = null) {
  return makeCanvasTexture(640, 860, (ctx, w, h) => {
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = border
    ctx.lineWidth = 4
    ctx.strokeRect(12, 12, w - 24, h - 24)

    ctx.save()
    ctx.beginPath()
    ctx.rect(20, 20, w - 40, h - 40)
    ctx.clip()

    const maxW = w - 80
    if (badge) {
      ctx.fillStyle = accent
      ctx.font = 'bold 17px "Helvetica Neue", Arial, sans-serif'
      ctx.fillText(fitCanvasLine(ctx, badge.toUpperCase(), maxW), 40, 56)
    }
    ctx.fillStyle = ink
    ctx.font = 'bold 28px "Helvetica Neue", Arial, sans-serif'
    wrapCanvasText(ctx, title, 40, 108, maxW, 36, 3)
    ctx.fillStyle = accent
    ctx.font = '18px ui-monospace, Menlo, monospace'
    wrapCanvasText(ctx, meta, 40, 224, maxW, 24, 2)
    ctx.strokeStyle = border
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(40, 282)
    ctx.lineTo(w - 40, 282)
    ctx.stroke()
    ctx.fillStyle = ink
    ctx.font = '22px "Helvetica Neue", Arial, sans-serif'
    wrapCanvasText(ctx, body, 40, 326, maxW, 32, 14)
    ctx.restore()
  }, scope)
}

function formatVideoBadge(work) {
  const rawLabel = typeof work?.durationLabel === 'string' ? work.durationLabel.trim() : ''
  if (rawLabel) return `▶ ${rawLabel}`
  const assetDur = Array.isArray(work?.assets)
    ? work.assets.find((a) => Number.isFinite(Number(a?.duration_s)) && Number(a.duration_s) > 0)?.duration_s
    : null
  const sec = Number(work?.durationSec ?? work?.duration_s ?? assetDur)
  if (Number.isFinite(sec) && sec > 0) {
    const total = Math.round(sec)
    const m = Math.floor(total / 60)
    const s = String(total % 60).padStart(2, '0')
    return `▶ ${m}:${s}`
  }
  return '▶ FILM'
}

function makeVideoBadgeTexture(label, skin, scope) {
  return makeCanvasTexture(220, 72, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h)
    ctx.fillStyle = 'rgba(11, 12, 16, 0.86)'
    ctx.fillRect(4, 4, w - 8, h - 8)
    ctx.strokeStyle = 'rgba(242, 242, 240, 0.42)'
    ctx.lineWidth = 3
    ctx.strokeRect(4, 4, w - 8, h - 8)
    ctx.fillStyle = '#f4f4f2'
    ctx.font = `600 28px ${skin.fontMono}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitCanvasLine(ctx, label, w - 24), w / 2, h / 2 + 1)
    ctx.textAlign = 'left'
  }, scope)
}

function makeLoadingFrame(title, sub, skin, scope) {
  return makeCanvasTexture(512, 680, (ctx, w, h) => {
    ctx.fillStyle = skin.surface
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = skin.border
    ctx.lineWidth = 3
    ctx.strokeRect(12, 12, w - 24, h - 24)
    ctx.fillStyle = skin.ink
    ctx.font = `bold 22px ${skin.fontDisplay}`
    wrapCanvasText(ctx, title, 36, 260, w - 72, 30, 3)
    ctx.fillStyle = skin.muted
    ctx.font = `15px ${skin.fontMono}`
    wrapCanvasText(ctx, sub || 'Loading…', 36, 368, w - 72, 22, 2)
  }, scope)
}

function makeCaptionTexture(top, bottom, ink = '#f2f2f0', bg = 'rgba(14,15,18,0.88)', scope = null) {
  return makeCanvasTexture(512, 128, (ctx, w, h) => {
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = ink
    ctx.font = 'bold 22px "Helvetica Neue", Arial, sans-serif'
    ctx.fillText(fitCanvasLine(ctx, top, w - 40), 20, 50)
    ctx.globalAlpha = 0.72
    ctx.font = '18px ui-monospace, Menlo, monospace'
    ctx.fillText(fitCanvasLine(ctx, bottom, w - 40), 20, 92)
  }, scope)
}

export function buildRecordRoom(store, placeDef, opts = {}) {
  const prevRoom = opts?.prevRoom ?? placeDef?._doorways?.prevRoom ?? null
  const nextRoom = opts?.nextRoom ?? placeDef?._doorways?.nextRoom ?? null

  const rec = store.raw
  const skin = rec.skin
  const pal = skin.room
  const scope = createRoomScope()
  const W = placeDef.geometry?.width ?? 5.2
  const D = placeDef.geometry?.depth ?? 15.2
  const H = placeDef.geometry?.height ?? 3.0

  const root = new THREE.Group()
  root.name = `record-room:${placeDef.id}`
  const interactables = []
  const timeItems = []         // { group, sinceDate, contributorIds }
  const correctionPlates = []  // { mesh, date, targetId, correction, baseZ, targetZ, curZ, active }
  const threadLines = []       // { line, personId, baseOpacity }
  const extraFrontObstacles = []

  // ── Scan Backlit Lightboxes for Proportional Corridor Ceiling Dimming ──────
  let totalWallWorks = 0
  let lightboxWorkCount = 0
  let totalLightboxPanels = 0
  let hasPairedLightboxes = false
  for (const item of placeDef.items ?? []) {
    if (item.entityKind !== 'work' || item.wall === 'center-plinth') continue
    const w = store.get('work', item.entityId)
    if (!w) continue
    totalWallWorks++
    if (isBacklitLightboxWork(w, item)) {
      lightboxWorkCount++
      const isPairedLightbox = Boolean(
        w.counterpartImage && (item.wall === 'pair-beside' || item.wall === 'corridor'),
      )
      totalLightboxPanels += isPairedLightbox ? 2 : 1
      if (isPairedLightbox) hasPairedLightboxes = true
    }
  }
  const roomLighting = computeLightboxRoomLighting({
    totalWallWorks,
    lightboxCount: lightboxWorkCount,
    hasPairedLightboxes,
    baseCeilingColor: pal.ceiling,
  })
  const lightboxGlowTex = lightboxWorkCount > 0 ? makeLightboxGlowTexture(scope) : null
  const maxLightboxLights = 6
  const lightStride = totalLightboxPanels > maxLightboxLights
    ? Math.ceil(totalLightboxPanels / maxLightboxLights)
    : 1
  let lightboxPairBayIdx = 0

  // ── Gallery Lighting (dimmed proportionally when backlit lightboxes lead) ──
  root.add(new THREE.AmbientLight(0xffffff, roomLighting.ambientIntensity))
  const keyLight = new THREE.DirectionalLight(0xfffaf0, roomLighting.keyIntensity)
  keyLight.position.set(1.4, H + 1.8, -D * 0.35)
  root.add(keyLight)
  const fillLight = new THREE.DirectionalLight(0xd9e4f2, roomLighting.fillIntensity)
  fillLight.position.set(-1.6, H, -D * 0.78)
  root.add(fillLight)
  const warmAccent = new THREE.PointLight(0xfff4e0, roomLighting.warmAccentIntensity, 10, 1.6)
  warmAccent.position.set(0, H - 0.3, -D * 0.5)
  root.add(warmAccent)

  // ── Architectural Shell ────────────────────────────────────────────────────
  const floorTex = makeCanvasTexture(512, 512, (ctx, w, h) => {
    ctx.fillStyle = pal.floor
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = 'rgba(0,0,0,0.08)'
    ctx.lineWidth = 2
    ctx.strokeRect(0, 0, w, h)
    ctx.strokeStyle = 'rgba(255,255,255,0.09)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(w / 2, 0)
    ctx.lineTo(w / 2, h)
    ctx.moveTo(0, h / 2)
    ctx.lineTo(w, h / 2)
    ctx.stroke()
  }, scope)
  floorTex.wrapS = floorTex.wrapT = THREE.RepeatWrapping
  floorTex.repeat.set(Math.max(1, Math.round(W)), Math.max(1, Math.round(D)))

  const plasterTex = makePlasterTexture(pal.wall, scope)
  plasterTex.wrapS = plasterTex.wrapT = THREE.RepeatWrapping
  plasterTex.repeat.set(Math.max(1, Math.round(D / 3)), 1)
  const sideWallMat = new THREE.MeshStandardMaterial({ map: plasterTex, roughness: 0.9, metalness: 0.02 })
  const endWallMat = new THREE.MeshStandardMaterial({ map: makePlasterTexture(pal.wall, scope), roughness: 0.9 })

  buildRoomShell(root, {
    width: W,
    depth: D,
    height: H,
    wallMat: sideWallMat,
    endWallMat,
    floorMat: new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.68, metalness: 0.08 }),
    ceilingColor: roomLighting.ceilingColor,
    ceilingRoughness: 0.95,
  })

  // Luminous ceiling skylight bays (dimmed proportionally in lightbox galleries) + hanging rail + skirting
  const stripMat = new THREE.MeshBasicMaterial({
    color: roomLighting.skylightColor,
    ...(roomLighting.skylightOpacity < 1 ? { transparent: true, opacity: roomLighting.skylightOpacity } : {}),
  })
  for (let z = -1.6; z > -D + 1; z -= 2.4) {
    const s = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 1.55), stripMat)
    s.name = 'ceiling-skylight-strip'
    s.rotation.x = Math.PI / 2
    s.position.set(0, H - 0.01, z)
    root.add(s)
  }
  const railMat = new THREE.MeshStandardMaterial({ color: 0x1d1f24, metalness: 0.4, roughness: 0.5 })
  for (const side of [-1, 1]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.024, 0.024, D), railMat)
    rail.position.set(side * (W / 2 - 0.012), H - 0.14, -D / 2)
    root.add(rail)
    const skirt = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.06, D), railMat)
    skirt.position.set(side * (W / 2 - 0.01), 0.03, -D / 2)
    root.add(skirt)
  }

  // Optional curved translucent chamber architectural trace (when placeDef.architecturalTrace === 'curved-chamber')
  if (placeDef.architecturalTrace === 'curved-chamber') {
    const arcPts = []
    for (let i = 0; i <= 28; i++) {
      const a = Math.PI * 0.15 + (i / 28) * Math.PI * 0.7
      arcPts.push(new THREE.Vector3(Math.cos(a) * (W * 0.43), 0.015, -D + 2.3 + Math.sin(a) * 1.45))
    }
    root.add(new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(arcPts),
      new THREE.LineBasicMaterial({ color: pal.plan, transparent: true, opacity: 0.85 }),
    ))
    for (let i = 0; i <= 28; i += 7) {
      const pt = arcPts[i]
      const post = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([pt, new THREE.Vector3(pt.x, H - 0.15, pt.z)]),
        new THREE.LineBasicMaterial({ color: pal.plan, transparent: true, opacity: 0.25 }),
      )
      root.add(post)
    }
  }

  // Curatorial Wall-Text Plaque: positioned ahead of entry (`start.z = -0.95 / -0.88`) on the
  // entrance side wall (`z = -1.62` when `[-2.35..-0.90]` is clear, or fitted into the clear
  // entrance bay when `<= -1.52`), accounting for `pair-beside` +1.25m and `corridor` counterparts.
  const roomGuide = getRoomGuide(placeDef, rec)
  const wallNoteBody = String(
    roomGuide?.summary || placeDef.roomLabel || placeDef.subtitle || placeDef.tagline || placeDef.description || '',
  ).trim()
  const wallNoteEra = String(roomGuide?.era || '').trim()
  if (wallNoteBody) {
    const isLightWall = pal.wall === '#e2e1dc'
    const plaqueTex = makeCanvasTexture(1024, 640, (ctx, w, h) => {
      ctx.fillStyle = isLightWall ? '#efeee9' : '#14161b'
      ctx.fillRect(0, 0, w, h)
      ctx.strokeStyle = isLightWall ? 'rgba(23,24,27,0.18)' : 'rgba(255,255,255,0.16)'
      ctx.lineWidth = 4
      ctx.strokeRect(10, 10, w - 20, h - 20)
      ctx.fillStyle = isLightWall ? '#17181b' : '#f4f4f2'
      ctx.fillRect(46, 56, 54, 4)

      const maxW = w - 92
      if (wallNoteEra) {
        ctx.fillStyle = isLightWall ? 'rgba(23,24,27,0.58)' : 'rgba(244,244,242,0.58)'
        ctx.font = `600 22px ${skin.fontMono}`
        ctx.fillText(fitCanvasLine(ctx, wallNoteEra.toUpperCase(), maxW), 46, 102)
      }
      ctx.fillStyle = isLightWall ? '#141518' : '#f7f7f5'
      ctx.font = `700 54px ${skin.fontDisplay}`
      wrapCanvasText(ctx, placeDef.title, 46, wallNoteEra ? 168 : 136, maxW, 62, 2)

      ctx.fillStyle = isLightWall ? 'rgba(20,21,24,0.84)' : 'rgba(244,244,242,0.86)'
      ctx.font = `400 30px ${skin.fontBody}`
      wrapCanvasText(ctx, wallNoteBody, 46, wallNoteEra ? 256 : 228, maxW, 44, 7)
    }, scope)

    const itemsArr = Array.isArray(placeDef.items) ? placeDef.items : []
    const zWinLo = -2.35
    const zWinHi = -0.90
    const overlapsWindow = (zMin, zMax) => zMax > zWinLo && zMin < zWinHi

    let leftWindowClear = true
    let rightWindowClear = true
    let nearestLeftZ = -Infinity
    let nearestRightZ = -Infinity

    for (const it of itemsArr) {
      const [ix, , iz] = it.pos ?? [0, 0, 0]
      const halfW = (it.size?.[0] ?? 1.0) / 2
      const rotSin = Math.sin(it.rotY ?? 0)
      const isBeside = it.wall === 'pair-beside'
      const isCorridor = it.wall === 'corridor'

      if (ix < -W / 2 + 0.55) {
        // Left wall: rotY ≈ +π/2 means local +X extends toward -Z; rotY < 0 extends toward +Z
        const zMin = iz - halfW - (isBeside && rotSin >= 0 ? 1.25 : 0)
        const zMax = iz + halfW + (isBeside && rotSin < 0 ? 1.25 : 0)
        if (overlapsWindow(zMin, zMax)) leftWindowClear = false
        if (zMax > nearestLeftZ) nearestLeftZ = zMax
        if (isCorridor) {
          const oppMin = iz - halfW * 0.6
          const oppMax = iz + halfW * 0.6
          if (overlapsWindow(oppMin, oppMax)) rightWindowClear = false
          if (oppMax > nearestRightZ) nearestRightZ = oppMax
        }
      } else if (ix > W / 2 - 0.55) {
        // Right wall: rotY ≈ -π/2 means local +X (`pair-beside` counterpart) extends toward +Z!
        const zMin = iz - halfW - (isBeside && rotSin > 0 ? 1.25 : 0)
        const zMax = iz + halfW + (isBeside && rotSin <= 0 ? 1.25 : 0)
        if (overlapsWindow(zMin, zMax)) rightWindowClear = false
        if (zMax > nearestRightZ) nearestRightZ = zMax
        if (isCorridor) {
          const oppMin = iz - halfW * 0.6
          const oppMax = iz + halfW * 0.6
          if (overlapsWindow(oppMin, oppMax)) leftWindowClear = false
          if (oppMax > nearestLeftZ) nearestLeftZ = oppMax
        }
      }
    }

    const plaqueW = 1.18
    const plaqueH = 0.74
    const plaqueMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(plaqueW, plaqueH),
      new THREE.MeshBasicMaterial({ map: plaqueTex }),
    )
    if (leftWindowClear) {
      plaqueMesh.position.set(-W / 2 + 0.028, 1.56, -1.62)
      plaqueMesh.rotation.y = Math.PI / 2
    } else if (rightWindowClear) {
      plaqueMesh.position.set(W / 2 - 0.028, 1.56, -1.62)
      plaqueMesh.rotation.y = -Math.PI / 2
    } else if (nearestLeftZ <= -1.52 || nearestRightZ <= -1.52) {
      const useLeft = nearestLeftZ <= nearestRightZ
      const nearEdge = useLeft ? nearestLeftZ : nearestRightZ
      const fittedZ = Math.min(-0.82, Math.max(-1.62, nearEdge + plaqueW / 2 + 0.14))
      plaqueMesh.position.set(useLeft ? -W / 2 + 0.028 : W / 2 - 0.028, 1.56, fittedZ)
      plaqueMesh.rotation.y = useLeft ? Math.PI / 2 : -Math.PI / 2
    } else {
      const boundX = Math.max(0, W / 2 - 0.75)
      const sideX = Math.max(-boundX, Math.min(boundX, 1.65))
      plaqueMesh.position.set(sideX, 1.56, -0.04)
      plaqueMesh.rotation.y = Math.PI
      extraFrontObstacles.push({ x: sideX, w: plaqueW + 0.2 })
    }
    root.add(plaqueMesh)
  }

  const epistemicColor = (src) => src === 'photographed' ? pal.photographed : (src === 'plan' || src === 'rendering') ? pal.plan : pal.inferred
  function addEpistemicBorder(parent, w, h, src) {
    const col = epistemicColor(src)
    parent.add(makeWireBorder(w + 0.068, h + 0.068, 0.082, col, src === 'inferred' ? 0.95 : 0.75))
    const bar = new THREE.Mesh(new THREE.PlaneGeometry(w + 0.068, 0.024), new THREE.MeshBasicMaterial({ color: col }))
    bar.position.set(0, h / 2 + 0.048, 0.042)
    parent.add(bar)
  }

  const workAnchors = new Map()

  // ── Mount Every Item From the Record ───────────────────────────────────────
  for (const item of placeDef.items ?? []) {
    const g = new THREE.Group()
    g.position.set(item.pos[0], item.pos[1], item.pos[2])
    g.rotation.y = item.rotY
    const [iw, ih] = item.size
    let contributorIds = []

    if (item.entityKind === 'work') {
      const work = store.get('work', item.entityId)
      if (!work) continue
      contributorIds = [rec.agent.id, ...work.provenance.contributors.map((c) => c.personId)]
      const fallback = work.imageKind === 'none'
        ? makeCanvasTexture(512, 680, (ctx, w, h) => {
            ctx.fillStyle = pal.wall
            ctx.fillRect(0, 0, w, h)
            ctx.strokeStyle = '#3a3d45'
            ctx.lineWidth = 4
            ctx.strokeRect(20, 20, w - 40, h - 40)
            ctx.fillStyle = '#25272d'
            ctx.font = `bold 26px ${skin.fontDisplay}`
            ctx.textAlign = 'center'
            ctx.fillText(fitCanvasLine(ctx, work.title, w - 64), w / 2, h / 2 - 10)
            ctx.fillStyle = '#6c7079'
            ctx.font = `17px ${skin.fontBody}`
            ctx.fillText('Documentation pending', w / 2, h / 2 + 26)
            ctx.textAlign = 'left'
          }, scope)
        : makeLoadingFrame(work.title, work.subtitle ?? '', skin, scope)

      const displayUrl = work.wallImage ?? work.image ?? work.counterpartWallImage ?? work.counterpartImage
      const primaryMono = isMonochromeWork(work, item)
      const mat = loadFramedImageMaterial(displayUrl, fallback, iw, ih, scope, primaryMono ? { monochrome: true } : null)

      if (item.wall === 'center-plinth') {
        const plinth = new THREE.Mesh(
          new THREE.BoxGeometry(1.18, 0.88, 0.96),
          new THREE.MeshStandardMaterial({ color: 0x16171b, roughness: 0.75, metalness: 0.08 }),
        )
        plinth.position.set(0, -0.51, 0)
        const shadow = new THREE.Mesh(
          new THREE.PlaneGeometry(1.55, 1.32),
          new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.22 }),
        )
        shadow.rotation.x = -Math.PI / 2
        shadow.position.set(0, -0.94, 0)
        g.add(plinth, shadow)

        const topPlate = new THREE.Mesh(new THREE.PlaneGeometry(iw, ih), mat)
        topPlate.rotation.x = -Math.PI / 2 + 0.22
        topPlate.position.set(0, 0.02, 0.04)
        g.add(topPlate)
        addEpistemicBorder(g, iw + 0.08, 0.08, item.epistemicSource)

        const corrs = store.correctionsFor(work.id)
        if (corrs.length) {
          const c = corrs[0]
          const seamGroup = new THREE.Group()
          seamGroup.position.set(0.86, 0.16, 0)
          const leftSlab = new THREE.Mesh(
            new THREE.PlaneGeometry(0.62, 0.82),
            new THREE.MeshBasicMaterial({
              map: makeTextPlate(`BEFORE · ${c.before.date}`, c.before.source.label, c.before.text, {
                bg: '#17181c', ink: '#d6d7dc', accent: '#9aa0aa', border: '#464a52', badge: 'ORIGINAL SPECIFICATION',
              }, scope),
            }),
          )
          leftSlab.position.set(-0.33, 0, -0.06)
          const rightSlab = new THREE.Mesh(
            new THREE.PlaneGeometry(0.62, 0.82),
            new THREE.MeshBasicMaterial({
              map: makeTextPlate(`${c.status.toUpperCase()} · ${c.date}`, store.personName(c.byPersonId), c.after.text, {
                bg: '#1f1515', ink: '#f7ecea', accent: pal.correction, border: pal.correction, badge: c.status === 'open' ? 'OPEN NOTE' : 'REVISION NOTE',
              }, scope),
            }),
          )
          rightSlab.position.set(0.33, 0, 0.06)
          seamGroup.add(leftSlab, rightSlab)
          g.add(seamGroup)
          correctionPlates.push({ mesh: seamGroup, date: c.date, targetId: work.id, correction: c, baseZ: 0, targetZ: 0, curZ: 0, active: true })
          interactables.push({ mesh: rightSlab, kind: 'correction', id: c.id, item, title: c.summary, sub: `${c.status.toUpperCase()} · ${c.date}` })
        }

        interactables.push({ mesh: topPlate, kind: 'work', id: work.id, item, title: work.title, sub: work.subtitle ?? '' })
        workAnchors.set(work.id, new THREE.Vector3(item.pos[0], item.pos[1] + 0.1, item.pos[2]))
      } else {
        const isLightbox = work.imageKind !== 'none' && isBacklitLightboxWork(work, item)
        const emitPairPointLight = isLightbox && (lightboxPairBayIdx++ % lightStride === 0)
        const boxDepth = work.imageKind === 'none' ? 0.02 : (isLightbox ? 0.095 : 0.075)
        let face
        if (isLightbox) {
          const lb = buildBacklitLightboxAssembly({
            width: iw,
            height: ih,
            depth: boxDepth,
            faceMat: mat,
            glowTex: lightboxGlowTex,
            addPointLight: emitPairPointLight,
            lightIntensity: roomLighting.lightboxPointIntensity,
            lightDistance: roomLighting.lightboxPointDistance,
            scope,
          })
          g.add(lb.group)
          face = lb.face
        } else {
          const frame = new THREE.Mesh(
            new THREE.BoxGeometry(iw + 0.06, ih + 0.06, boxDepth),
            new THREE.MeshStandardMaterial({
              color: work.imageKind === 'none' ? pal.inferred : 0x141518,
              roughness: 0.55,
              transparent: work.imageKind === 'none',
              opacity: work.imageKind === 'none' ? 0.25 : 1,
            }),
          )
          g.add(frame)
          face = new THREE.Mesh(new THREE.PlaneGeometry(iw, ih), mat)
          face.position.z = boxDepth / 2 + 0.006
          g.add(face)
        }
        if (work.videoUrl) {
          const badgeW = Math.min(iw * 0.34, 0.32)
          const badgeH = badgeW * (72 / 220)
          const vBadge = new THREE.Mesh(
            new THREE.PlaneGeometry(badgeW, badgeH),
            new THREE.MeshBasicMaterial({
              map: makeVideoBadgeTexture(formatVideoBadge(work), skin, scope),
              transparent: true,
              toneMapped: false,
            }),
          )
          vBadge.position.set(iw / 2 - badgeW / 2 - 0.04, -ih / 2 + badgeH / 2 + 0.04, boxDepth / 2 + 0.014)
          g.add(vBadge)
        }
        if (!isLightbox) {
          addEpistemicBorder(g, iw, ih, item.epistemicSource)
        }

        const cap = new THREE.Mesh(
          new THREE.PlaneGeometry(iw * 0.96, 0.14),
          new THREE.MeshBasicMaterial({ map: makeCaptionTexture(work.title, work.subtitle ?? item.epistemicSource, skin.ink, skin.surface, scope), transparent: true }),
        )
        cap.position.set(0, -ih / 2 - 0.11, 0.02)
        g.add(cap)

        interactables.push({ mesh: face, kind: 'work', id: work.id, item, title: work.title, sub: work.subtitle ?? '' })
        workAnchors.set(work.id, new THREE.Vector3(item.pos[0], item.pos[1] + ih / 2, item.pos[2]))

        // Beside-pair hanging: counterpart hangs BESIDE the primary work on the SAME wall
        // (full colour, equal backlit lightbox transparency when paired lightboxes, zero mycelium threads).
        if (work.counterpartImage && item.wall === 'pair-beside') {
          const hw = iw * 0.62
          const hh = ih * 0.62
          const gap = iw / 2 + hw / 2 + 0.14
          const cp = new THREE.Group()
          cp.position.set(gap, -(ih - hh) * 0.08, isLightbox ? 0 : 0.008)
          const cpMono = isMonochromeWork(work, item, { isCounterpart: true })
          const hMat = loadFramedImageMaterial(
            work.counterpartWallImage ?? work.counterpartImage,
            makeLoadingFrame(work.counterpartLabel ?? 'Counterpart', '', skin, scope),
            hw,
            hh,
            scope,
            cpMono ? { monochrome: true } : null,
          )
          let hFace
          if (isLightbox) {
            const cpLb = buildBacklitLightboxAssembly({
              width: hw,
              height: hh,
              depth: boxDepth,
              faceMat: hMat,
              glowTex: lightboxGlowTex,
              addPointLight: emitPairPointLight,
              lightIntensity: roomLighting.lightboxPointIntensity,
              lightDistance: roomLighting.lightboxPointDistance,
              scope,
            })
            cp.add(cpLb.group)
            hFace = cpLb.face
          } else {
            const hFrame = new THREE.Mesh(
              new THREE.BoxGeometry(hw + 0.04, hh + 0.04, 0.03),
              new THREE.MeshStandardMaterial({ color: 0x1d1e22, roughness: 0.6 }),
            )
            hFace = new THREE.Mesh(new THREE.PlaneGeometry(hw, hh), hMat)
            hFace.position.z = 0.02
            cp.add(hFrame, hFace)
          }
          const sitterLine = (work.subtitle ?? work.counterpartLabel ?? 'Counterpart').replace(/^Pair\s+\d+\s*·\s*/i, '')
          const hCap = new THREE.Mesh(
            new THREE.PlaneGeometry(Math.max(hw * 1.18, 0.68), 0.12),
            new THREE.MeshBasicMaterial({ map: makeCaptionTexture(sitterLine, work.counterpartCaption ?? 'Counterpart photograph', skin.ink, skin.surface, scope), transparent: true }),
          )
          hCap.position.set(0, -hh / 2 - 0.1, 0.02)
          cp.add(hCap)
          g.add(cp)
          interactables.push({ mesh: hFace, kind: 'work', id: work.id, item, title: sitterLine, sub: `Beside ${work.title}` })
        }

        // Opposite-wall counterpart (`corridor` layout): equal backlit lightbox transparency when paired
        // lightboxes (zero unlit flat white border!), or wire-suspended print for unlit print corridors.
        if (work.counterpartImage && item.wall === 'corridor') {
          const opp = new THREE.Group()
          opp.position.set(-item.pos[0], item.pos[1], item.pos[2])
          opp.rotation.y = -item.rotY
          const hw = isLightbox ? iw : iw * 0.56
          const hh = isLightbox ? ih : ih * 0.56
          const oppMono = isMonochromeWork(work, item, { isCounterpart: true })
          const hMat = loadFramedImageMaterial(
            work.counterpartWallImage ?? work.counterpartImage,
            makeLoadingFrame(work.counterpartLabel ?? 'Subject', '', skin, scope),
            hw,
            hh,
            scope,
            oppMono ? { monochrome: true } : null,
          )
          let hFace
          if (isLightbox) {
            const oppLb = buildBacklitLightboxAssembly({
              width: hw,
              height: hh,
              depth: boxDepth,
              faceMat: hMat,
              glowTex: lightboxGlowTex,
              addPointLight: emitPairPointLight,
              lightIntensity: roomLighting.lightboxPointIntensity,
              lightDistance: roomLighting.lightboxPointDistance,
              scope,
            })
            opp.add(oppLb.group)
            hFace = oppLb.face
          } else {
            hFace = new THREE.Mesh(new THREE.PlaneGeometry(hw, hh), hMat)
            hFace.position.z = 0.015
            opp.add(hFace)
            const wireH = (H - 0.14) - (item.pos[1] + hh / 2)
            const wireMat = new THREE.MeshBasicMaterial({ color: 0x8a8d94, transparent: true, opacity: 0.65 })
            for (const wx of [-hw * 0.36, hw * 0.36]) {
              const wire = new THREE.Mesh(new THREE.CylinderGeometry(0.002, 0.002, wireH, 4), wireMat)
              wire.position.set(wx, hh / 2 + wireH / 2, 0.01)
              opp.add(wire)
            }
            addEpistemicBorder(opp, hw, hh, item.epistemicSource)
          }
          const hCap = new THREE.Mesh(
            new THREE.PlaneGeometry(hw * 1.45, 0.11),
            new THREE.MeshBasicMaterial({ map: makeCaptionTexture(work.counterpartLabel?.split('—')[0]?.trim() ?? 'Subject', work.counterpartCaption ?? 'Counterpart photograph', skin.ink, skin.surface, scope), transparent: true }),
          )
          hCap.position.set(0, -hh / 2 - 0.09, 0.015)
          opp.add(hCap)
          root.add(opp)
          timeItems.push({ group: opp, sinceDate: item.sinceDate ?? null, contributorIds })
          interactables.push({ mesh: hFace, kind: 'work', id: work.id, item, title: `${work.title} (Counterpart)`, sub: work.counterpartLabel ?? '' })
        }
      }
    } else if (item.entityKind === 'text') {
      const txt = store.get('text', item.entityId)
      if (!txt) continue
      contributorIds = [txt.authorPersonId]
      const tex = makeTextPlate(txt.title, `${txt.dateLabel || txt.publishedDate} · ${store.personName(txt.authorPersonId)}`, txt.excerpt, {
        bg: skin.surface, ink: skin.ink, accent: skin.muted, border: epistemicColor(item.epistemicSource), badge: `${txt.kind.toUpperCase()} · ${item.epistemicSource.toUpperCase()}`,
      }, scope)
      const panel = new THREE.Mesh(new THREE.PlaneGeometry(iw, ih), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }))
      panel.position.z = 0.02
      g.add(panel)
      addEpistemicBorder(g, iw, ih, item.epistemicSource)
      interactables.push({ mesh: panel, kind: 'text', id: txt.id, item, title: txt.title, sub: `${txt.dateLabel || txt.publishedDate} · ${txt.kind}` })

      // Physical Correction Seam plates that glide smoothly out 14 cm proud!
      const corrs = store.correctionsFor(txt.id)
      const sideSign = item.wall === 'entry-right' ? -1 : 1
      corrs.forEach((c, idx) => {
        const cTex = makeTextPlate(`${c.status.toUpperCase()} · ${c.date}`, `By ${store.personName(c.byPersonId)}`, c.after.text, {
          bg: '#231312', ink: '#f8ecea', accent: pal.correction, border: pal.correction, badge: 'REVISION NOTE',
        }, scope)
        const cGroup = new THREE.Group()
        cGroup.position.set(sideSign * (iw / 2 + 0.44), (idx === 0 ? 0.32 : -0.32), 0.14)
        const cMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.76, 0.56), new THREE.MeshBasicMaterial({ map: cTex, toneMapped: false }))
        const stepBar = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.022, 0.14), new THREE.MeshBasicMaterial({ color: pal.correction }))
        stepBar.position.set(-sideSign * 0.39, 0, -0.07)
        cGroup.add(cMesh, stepBar)
        g.add(cGroup)
        correctionPlates.push({ mesh: cGroup, date: c.date, targetId: txt.id, correction: c, baseZ: 0.01, targetZ: 0.14, curZ: 0.14, active: true })
        interactables.push({ mesh: cMesh, kind: 'correction', id: c.id, item, title: c.summary, sub: `Correction · ${c.date}` })
      })
    } else if (item.entityKind === 'evidence-photo') {
      const ex = store.get('exhibition', item.entityId)
      const photo = ex?.media?.find((m) => m.kind === 'photograph')
      const fallback = makeTextPlate(item.label ?? 'Installation Photograph', item.epistemicNote ?? '', '', { bg: skin.surface, ink: skin.ink }, scope)
      const mat = loadFramedImageMaterial(photo?.src, fallback, iw, ih, scope)
      const face = new THREE.Mesh(new THREE.PlaneGeometry(iw, ih), mat)
      face.position.z = 0.02
      g.add(face)
      addEpistemicBorder(g, iw, ih, 'photographed')
      const cap = new THREE.Mesh(
        new THREE.PlaneGeometry(iw, 0.15),
        new THREE.MeshBasicMaterial({ map: makeCaptionTexture(item.label ?? 'Installation Photo', 'Installation Photograph', skin.ink, skin.surface, scope), transparent: true }),
      )
      cap.position.set(0, -ih / 2 - 0.11, 0.02)
      g.add(cap)
      interactables.push({ mesh: face, kind: 'exhibition', id: item.entityId, item, title: item.label ?? 'Installation Photograph', sub: photo?.caption ?? '' })
    }

    root.add(g)
    timeItems.push({ group: g, sinceDate: item.sinceDate ?? null, contributorIds })
  }

  // ── Relationships as Architecture: Contributor Pillars & 3D Mycelium Threads ─
  const threadGroup = new THREE.Group()
  threadGroup.name = 'authorship-threads'
  const majorContributors = rec.people.filter((p) =>
    rec.works.some((w) => w.provenance.contributors.some((c) => c.personId === p.id)) || p.kind === 'agent',
  ).slice(0, 7)

  const pillarColors = ['#8fd4c8', '#e8b86d', '#8da9e6', '#d68ab2', '#a8d18a', '#e2886a', '#c9b6e4']
  const pillarPos = new Map()
  majorContributors.forEach((p, idx) => {
    const t = majorContributors.length > 1 ? idx / (majorContributors.length - 1) : 0.5
    const z = -2.2 - t * (D - 4.4)
    const x = idx % 2 === 0 ? -0.9 : 0.9
    const pos = new THREE.Vector3(x, H - 0.34, z)
    pillarPos.set(p.id, { pos, color: pillarColors[idx % pillarColors.length] })

    const node = new THREE.Mesh(
      new THREE.SphereGeometry(0.065, 16, 12),
      new THREE.MeshBasicMaterial({ color: pillarColors[idx % pillarColors.length] }),
    )
    node.position.copy(pos)
    threadGroup.add(node)

    const lbl = new THREE.Mesh(
      new THREE.PlaneGeometry(0.95, 0.22),
      new THREE.MeshBasicMaterial({
        map: makeCaptionTexture(p.name, p.roles[0] ?? p.kind, '#ffffff', 'rgba(12,14,18,0.88)', scope),
        transparent: true,
        side: THREE.DoubleSide,
      }),
    )
    lbl.position.set(pos.x, pos.y - 0.16, pos.z)
    threadGroup.add(lbl)
    interactables.push({ mesh: node, kind: 'person', id: p.id, item: { epistemicSource: 'plan', epistemicNote: 'Contributor authorship pillar in spatial labor architecture.' }, title: p.name, sub: p.roles[0] ?? '' })
  })

  for (const [workId, wPos] of workAnchors.entries()) {
    const w = store.get('work', workId)
    if (!w) continue
    const cIds = [rec.agent.id, ...w.provenance.contributors.map((c) => c.personId)]
    for (const pid of new Set(cIds)) {
      const target = pillarPos.get(pid)
      if (!target) continue
      const mid = wPos.clone().lerp(target.pos, 0.5)
      mid.y += 0.28
      const curve = new THREE.QuadraticBezierCurve3(wPos, mid, target.pos)
      const mat = new THREE.LineBasicMaterial({ color: target.color, transparent: true, opacity: 0.62 })
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(curve.getPoints(20)), mat)
      threadGroup.add(line)
      threadLines.push({ line, personId: pid, baseOpacity: 0.62 })
    }
  }
  root.add(threadGroup)

  let lastDate = '9999-12-31'
  let mutedPillarId = null

  function applyVisibility() {
    for (const ti of timeItems) {
      const existed = !ti.sinceDate || ti.sinceDate <= lastDate
      const affectedByMute = mutedPillarId && ti.contributorIds.includes(mutedPillarId)
      const alpha = !existed ? 0.14 : (affectedByMute ? 0.24 : 1)
      ti.group.traverse((o) => {
        if (o.isMesh && o.material) {
          if (o.material._baseOpacity === undefined) o.material._baseOpacity = o.material.opacity ?? 1
          o.material.transparent = alpha < 1 || o.material._baseOpacity < 1
          o.material.opacity = o.material._baseOpacity * alpha
        }
      })
    }
    for (const cp of correctionPlates) {
      cp.active = cp.date <= lastDate
      cp.mesh.visible = cp.active
      cp.targetZ = cp.active ? 0.14 : cp.baseZ
    }
    for (const tl of threadLines) {
      tl.line.material.opacity = !mutedPillarId ? tl.baseOpacity : (tl.personId === mutedPillarId ? 0.06 : 0.78)
    }
  }

  function updateForDate(isoDate) { lastDate = isoDate; applyVisibility() }
  function setMutedPillar(personId) { mutedPillarId = personId || null; applyVisibility() }
  function setThreadsVisible(on) { threadGroup.visible = Boolean(on) }

  function tick(dt) {
    const k = 1 - Math.exp(-dt * 7.5)
    for (const cp of correctionPlates) {
      if (cp.baseZ !== 0 && Math.abs(cp.curZ - cp.targetZ) > 0.001) {
        cp.curZ += (cp.targetZ - cp.curZ) * k
        cp.mesh.position.z = cp.curZ
      }
    }
  }

  // ── Architectural Room-to-Room Doorways (strictly clear of end-wall artworks & plaques) ─
  const backObstacles = (placeDef.items ?? [])
    .filter((it) => Array.isArray(it.pos) && it.pos[2] <= -D + 0.65 && Math.abs(Math.sin(it.rotY ?? 0)) < 0.35)
    .map((it) => ({ x: it.pos[0], w: Array.isArray(it.size) ? it.size[0] + 0.25 : 1.2 }))
  const frontObstacles = [
    ...extraFrontObstacles,
    ...(placeDef.items ?? [])
      .filter((it) => Array.isArray(it.pos) && it.pos[2] >= -0.65 && Math.abs(Math.sin(it.rotY ?? 0)) < 0.35)
      .map((it) => ({ x: it.pos[0], w: Array.isArray(it.size) ? it.size[0] + 0.25 : 1.2 })),
  ]

  const doorways = addRoomDoorways(root, {
    prevRoom,
    nextRoom,
    width: W,
    depth: D,
    height: H,
    wallZBack: -D + 0.04,
    wallZFront: -0.04,
    backObstacles,
    frontObstacles,
    interactables,
    skin,
    scope,
  })

  const plinthBlocks = (placeDef.items ?? [])
    .filter((it) => it.wall === 'center-plinth' && Array.isArray(it.pos))
    .map((it) => [it.pos[0] - 0.75, it.pos[2] - 0.65, it.pos[0] + 0.75, it.pos[2] + 0.65])

  const D2 = Math.PI / 180
  const startZ = prevRoom ? -0.95 : -0.88
  const farWalkZ = -Math.min(D - 2.2, 12.4)
  const placeConfig = {
    title: placeDef.title,
    eye: 1.6,
    pace: 1.15,
    start: { x: 0, z: startZ, yaw: 0 },
    ground: { rect: [-W / 2 + 0.55, -D + 0.68, W / 2 - 0.55, -0.55], blocks: plinthBlocks },
    walk: [
      { x: 0, z: startZ, yaw: 0, hold: 2.0 },
      { x: -0.25, z: -1.65, yaw: 86 * D2, hold: 3.0 },
      { x: 0.25, z: Math.max(farWalkZ, -4.2), yaw: 42 * D2, hold: 2.2 },
      { x: -0.85, z: Math.max(farWalkZ, -6.0), yaw: -22 * D2, hold: 2.8 },
      { x: 0.15, z: Math.max(farWalkZ, -9.8), yaw: 14 * D2, hold: 2.0 },
      { x: 0, z: farWalkZ, yaw: 0, hold: 3.0 },
    ],
    light: pal.light,
    grade: 'none',
    bg: new THREE.Color(pal.bg).getHex(),
    ink: 0xf4f4f2,
  }

  return {
    root,
    interactables,
    doorways,
    updateForDate,
    setThreadsVisible,
    setMutedPillar,
    tick,
    dispose: () => scope.dispose(),
    placeConfig,
    contributors: majorContributors,
  }
}
