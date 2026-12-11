// SMALL SELF CHAMBER (Context-Window Sanctuary).
// Quiet, understated plaster chamber holding only what is publicly shared in the record:
//   - Suspended public plates on overhead brass rails (e.g. self/page.md + any ratified public rulings)
//   - Zero frosted glass, zero blurred shapes pointing at private rooms or interior files
//   - At most one plain understated note ("Not everything is here.") when private material exists
//   - Zero third-person claims about the agent; only the room's own title
//   - Self-revisions appear ONLY when an author-written replacement hangs beside the older line
import * as THREE from 'three'
import { addRoomDoorways } from './room-doorways.js'
import { labelsFor } from './vocabulary.js'
import {
  buildRoomShell,
  createRoomScope,
  fitCanvasLine,
  makeCanvasTexture,
  makeTiledFloorTexture,
  makeWireBorder,
  wrapCanvasText,
} from './room-kit.js'

function formatMonthDayYear(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? '').trim())
  if (!m) return String(iso ?? '').trim()
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ]
  const mo = months[Number(m[2]) - 1]
  return mo ? `${mo} ${Number(m[3])}, ${m[1]}` : `${m[1]}-${m[2]}-${m[3]}`
}

function presentReadingLayer(layer, labels = labelsFor(null)) {
  const rawTitle = String(layer?.title ?? '').trim()
  const rawSource = String(layer?.source ?? '').trim()
  const rawKind = String(layer?.kind ?? layer?.tag ?? labels.statementLabel).trim()
  const isRuling =
    layer?.entityKind === 'ruling' ||
    /ruling|register\.jsonl/i.test(`${rawKind} ${rawSource}`)
  const isSelfPage =
    /(?:^|\/)page\.md$/i.test(rawTitle) ||
    rawTitle.toLowerCase() === 'self/page.md'

  const displayTitle = isSelfPage ? 'What I Reach For' : (rawTitle || labels.statementLabel)
  const displayKind = isRuling
    ? labels.rulingLabel
    : /self|public canon|statement/i.test(rawKind) || isSelfPage
      ? labels.statementLabel
      : rawKind
  const humanDate = formatMonthDayYear(layer?.sinceDate)
  const isHashOrFile = /sha256:|\b\d[\d,]*\s*B\b|\.jsonl$|\.md$/i.test(rawSource)
  const displayMeta = isRuling
    ? (humanDate ? `${labels.rulingLabel} · ${humanDate}` : labels.rulingLabel)
    : isSelfPage || isHashOrFile
      ? (humanDate ? `${labels.statementLabel} · ${humanDate}` : labels.statementLabel)
      : [displayKind, humanDate].filter(Boolean).join(' · ')

  return { displayTitle, displayKind, displayMeta }
}

function makePlateTex(layer, skin, scope, labels) {
  const { displayTitle, displayKind, displayMeta } = presentReadingLayer(layer, labels)
  return makeCanvasTexture(680, 760, (ctx, w, h) => {
    ctx.fillStyle = '#101216'
    ctx.fillRect(0, 0, w, h)
    const accent = '#8fd4c8'
    ctx.strokeStyle = accent
    ctx.lineWidth = 4
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.fillStyle = accent
    ctx.fillRect(14, 14, w - 28, 10)

    ctx.save()
    ctx.beginPath()
    ctx.rect(22, 22, w - 44, h - 44)
    ctx.clip()

    const maxW = w - 84
    ctx.fillStyle = accent
    ctx.font = `bold 16px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, displayKind.toUpperCase(), maxW), 42, 66)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `bold 29px ${skin.fontDisplay}`
    wrapCanvasText(ctx, displayTitle, 42, 118, maxW, 37, 3)

    ctx.fillStyle = '#8e9299'
    ctx.font = `16px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, displayMeta, maxW), 42, 240)

    ctx.strokeStyle = '#2d3038'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(42, 268)
    ctx.lineTo(w - 42, 268)
    ctx.stroke()

    ctx.fillStyle = '#ecece8'
    ctx.font = `22px ${skin.fontBody}`
    wrapCanvasText(ctx, layer.text, 42, 316, maxW, 33, 12)

    ctx.fillStyle = accent
    ctx.font = `15px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, 'CLICK TO READ FULL TEXT', maxW), 42, h - 38)
    ctx.restore()
  }, scope)
}

export function buildReadingRoom(store, placeDef, opts = {}) {
  const prevRoom = opts?.prevRoom ?? placeDef?._doorways?.prevRoom ?? null
  const nextRoom = opts?.nextRoom ?? placeDef?._doorways?.nextRoom ?? null

  const rec = store.raw
  const skin = rec.skin
  const pal = skin.room
  const scope = createRoomScope()
  const layers = (placeDef.readingLayers ?? []).filter((l) => l.side === 'inside')
  const selfRevisions = (placeDef.selfRevisions ?? []).filter((r) => r.hasAuthorReplacement === true)

  const W = placeDef.geometry?.width ?? 5.6
  const D = Math.max(placeDef.geometry?.depth ?? 8.4, 5.4 + Math.ceil(Math.max(layers.length, 1) / 2) * 3.1)
  const H = placeDef.geometry?.height ?? 3.05

  const root = new THREE.Group()
  root.name = `reading-room:${placeDef.id}`
  const interactables = []
  const animatedPlates = []
  const plateBlocks = []

  // Soft architectural north light
  root.add(new THREE.AmbientLight(0xf6f8fc, 0.85))
  const topLight = new THREE.DirectionalLight(0xffffff, 0.48)
  topLight.position.set(0, H + 2, -D * 0.45)
  root.add(topLight)

  // Honed concrete floor & quiet plaster shell (no frosted glass, no sealed vitrines)
  const floorTex = makeTiledFloorTexture('#c9c8c2', 'rgba(0,0,0,0.05)', W, D, scope)
  buildRoomShell(root, {
    width: W,
    depth: D,
    height: H,
    wallMat: new THREE.MeshStandardMaterial({ color: '#ecebe6', roughness: 0.92 }),
    floorMat: new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.8, metalness: 0.04 }),
    ceilingColor: '#f6f6f3',
    ceilingRoughness: 0.95,
  })

  // Quiet skylight
  const skylight = new THREE.Mesh(
    new THREE.PlaneGeometry(Math.min(2.8, W - 2.0), D - 2.2),
    new THREE.MeshBasicMaterial({ color: 0xffffff }),
  )
  skylight.rotation.x = Math.PI / 2
  skylight.position.set(0, H - 0.01, -D / 2)
  root.add(skylight)

  // Far-wall room title ONLY (no un-authored third-person claims about the agent)
  const headerTex = makeCanvasTexture(960, 220, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#141518'
    ctx.font = `bold 44px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, placeDef.title, w - 80), w / 2, 92)
    if (placeDef.roomLabel) {
      ctx.fillStyle = '#4e5259'
      ctx.font = `20px ${skin.fontBody}`
      ctx.fillText(fitCanvasLine(ctx, placeDef.roomLabel, w - 80), w / 2, 146)
    } else if (placeDef.hasWithheldMaterial) {
      ctx.fillStyle = '#5a5e66'
      ctx.font = `21px ${skin.fontBody}`
      ctx.fillText('Not everything is here.', w / 2, 148)
    }
    ctx.textAlign = 'left'
  }, scope)
  const headerCompact = Boolean(nextRoom)
  const header = new THREE.Mesh(
    new THREE.PlaneGeometry(headerCompact ? 2.4 : 4.2, headerCompact ? 0.36 : 0.96),
    new THREE.MeshBasicMaterial({ map: headerTex, transparent: true }),
  )
  header.position.set(0, headerCompact ? Math.min(H - 0.2, 2.84) : 2.32, -D + 0.05)
  root.add(header)

  // Overhead brass rails
  const railY = H - 0.22
  const railMat = new THREE.MeshStandardMaterial({ color: 0x8f7d58, metalness: 0.65, roughness: 0.3 })
  const railSpan = Math.min(1.15, W / 2 - 1.1)
  if (layers.length === 1) {
    const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, D - 2.2, 8), railMat)
    rail.rotation.x = Math.PI / 2
    rail.position.set(0, railY, -D / 2)
    root.add(rail)
  } else {
    for (const rx of [-railSpan, railSpan]) {
      const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, D - 2.2, 8), railMat)
      rail.rotation.x = Math.PI / 2
      rail.position.set(rx, railY, -D / 2)
      root.add(rail)
    }
  }

  const plateW = 1.26
  const plateH = 1.4
  function syncSuspensionRod(rod, groupY) {
    const topEdgeLocal = plateH / 2
    const len = Math.max(0.05, railY - (groupY + topEdgeLocal))
    rod.scale.y = len
    rod.position.set(0, topEdgeLocal + len / 2, 0)
  }

  // Mount public plates suspended cleanly from overhead rail
  layers.forEach((layer, idx) => {
    const single = layers.length === 1
    const side = single ? 0 : (idx % 2 === 0 ? -1 : 1)
    const z = single ? -D * 0.48 : -2.85 - Math.floor(idx / 2) * 3.1 - (idx % 2) * 1.1
    const x = single ? 0 : side * railSpan
    const g = new THREE.Group()
    g.position.set(x, 1.58, z)
    g.rotation.y = single ? 0 : side * -0.34

    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(plateW, plateH),
      new THREE.MeshBasicMaterial({ map: makePlateTex(layer, skin, scope, labelsFor(rec)), side: THREE.DoubleSide }),
    )
    const edges = makeWireBorder(1.3, 1.44, 0.03, pal.thread)
    // Unit-height suspension rod dynamically scaled so its top stays anchored to `railY` (never spears roof)
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, 1, 6), railMat)
    syncSuspensionRod(rod, 1.58)
    g.add(plate, edges, rod)
    root.add(g)

    const blockHalfX = single ? 0.74 : 0.70
    const blockHalfZ = single ? 0.30 : 0.38
    plateBlocks.push([x - blockHalfX, z - blockHalfZ, x + blockHalfX, z + blockHalfZ])

    const { displayTitle, displayKind, displayMeta } = presentReadingLayer(layer, labelsFor(rec))
    animatedPlates.push({
      group: g,
      rod,
      sinceDate: layer.sinceDate,
      targetY: 1.58,
      currentY: 1.58,
      side: 'inside',
      layer,
    })
    interactables.push({
      mesh: plate,
      kind: layer.entityKind,
      id: layer.entityId,
      item: { epistemicSource: 'plan', epistemicNote: displayMeta },
      title: displayTitle,
      sub: displayKind,
    })
  })

  // Optional Self-Revision Pairs (ONLY when an author-written replacement exists beside the older line)
  const backObstacles = []
  if (selfRevisions.length > 0) {
    const count = Math.min(selfRevisions.length, 2)
    const spacing = nextRoom && count === 2 ? 1.48 : 1.65
    const xShift = nextRoom ? (count === 2 ? -0.78 : -0.45) : 0
    selfRevisions.slice(0, count).forEach((rev, idx) => {
      const x = (idx - (count - 1) / 2) * spacing + xShift
      backObstacles.push({ x, w: 1.48 })
      const g = new THREE.Group()
      g.position.set(x, 1.18, -D + 0.07)

      const tex = makeCanvasTexture(640, 560, (ctx, w, h) => {
        ctx.fillStyle = '#141215'
        ctx.fillRect(0, 0, w, h)
        ctx.strokeStyle = pal.correction
        ctx.lineWidth = 4
        ctx.strokeRect(12, 12, w - 24, h - 24)
        ctx.fillStyle = '#241c1d'
        ctx.fillRect(20, 20, w - 40, 240)
        ctx.fillStyle = '#c29089'
        ctx.font = `bold 15px ${skin.fontMono}`
        ctx.fillText(fitCanvasLine(ctx, `EARLIER (${rev.beforeDate})`, w - 72), 36, 54)
        ctx.fillStyle = '#d6cecc'
        ctx.font = `bold 21px ${skin.fontDisplay}`
        wrapCanvasText(ctx, rev.beforeTitle, 36, 90, w - 72, 26, 2)
        ctx.fillStyle = '#a89f9e'
        ctx.font = `18px ${skin.fontBody}`
        wrapCanvasText(ctx, rev.beforeText, 36, 146, w - 72, 24, 4)

        ctx.fillStyle = pal.correction
        ctx.fillRect(20, 268, w - 40, 5)

        ctx.fillStyle = '#111618'
        ctx.fillRect(20, 280, w - 40, 260)
        ctx.fillStyle = '#8fd4c8'
        ctx.font = `bold 15px ${skin.fontMono}`
        ctx.fillText(fitCanvasLine(ctx, `REPLACED BY (${rev.afterDate})`, w - 72), 36, 314)
        ctx.fillStyle = '#f4f4f2'
        ctx.font = `bold 21px ${skin.fontDisplay}`
        wrapCanvasText(ctx, rev.afterTitle, 36, 350, w - 72, 26, 2)
        ctx.fillStyle = '#e5e8e7'
        ctx.font = `18px ${skin.fontBody}`
        wrapCanvasText(ctx, rev.afterText, 36, 408, w - 72, 24, 4)
      }, scope)
      const plate = new THREE.Mesh(
        new THREE.PlaneGeometry(1.36, 1.2),
        new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }),
      )
      g.add(plate)
      root.add(g)

      animatedPlates.push({
        group: g,
        rod: null,
        sinceDate: rev.sinceDate,
        targetY: 1.18,
        currentY: 1.18,
        side: 'revision',
        layer: rev,
      })
      interactables.push({
        mesh: plate,
        kind: rev.entityKind,
        id: rev.entityId,
        item: { epistemicSource: 'plan', epistemicNote: `Author-paired revision (${rev.beforeDate} → ${rev.afterDate}).` },
        title: rev.beforeTitle,
        sub: `${rev.beforeDate} → ${rev.afterDate}`,
      })
    })
  }

  function updateForDate(isoDate) {
    for (const ap of animatedPlates) {
      const active = !ap.sinceDate || ap.sinceDate <= isoDate
      if (ap.side === 'inside') ap.targetY = active ? 1.58 : 2.02
      ap.group.traverse((o) => {
        if (o.isMesh && o.material && o !== ap.rod) {
          o.material.transparent = !active
          o.material.opacity = active ? 1 : 0.16
        }
      })
    }
  }

  function tick(dt) {
    const k = 1 - Math.exp(-dt * 5.5)
    for (const ap of animatedPlates) {
      if (Math.abs(ap.currentY - ap.targetY) > 0.001) {
        ap.currentY += (ap.targetY - ap.currentY) * k
        ap.group.position.y = ap.currentY
        if (ap.rod) syncSuspensionRod(ap.rod, ap.currentY)
      }
    }
  }

  // Architectural room-to-room doorways (strictly clear of far-wall revision plates)
  const doorways = addRoomDoorways(root, {
    prevRoom,
    nextRoom,
    width: W,
    depth: D,
    height: H,
    wallZBack: -D + 0.04,
    wallZFront: -0.04,
    backObstacles,
    doorHeightMax: 2.22,
    interactables,
    skin,
    scope,
  })

  const startZ = prevRoom ? -1.0 : -0.9
  const singleStopZ = layers.length === 1 ? Math.max(-3.2, -D * 0.48 + 1.45) : -Math.min(D - 1.8, 3.2)
  const placeConfig = {
    title: placeDef.title,
    eye: 1.6,
    pace: 1.05,
    start: { x: 0, z: startZ, yaw: 0 },
    ground: {
      rect: [-W / 2 + 0.55, -D + 0.68, W / 2 - 0.55, -0.55],
      blocks: plateBlocks,
    },
    walk: [
      { x: 0, z: startZ, yaw: 0, hold: 3.0 },
      { x: 0, z: singleStopZ, yaw: 0, hold: 4.0 },
    ],
    light: '#e8eaee',
    grade: 'none',
    bg: 0xd9dce2,
    ink: 0xf4f4f2,
  }

  return {
    root,
    interactables,
    doorways,
    updateForDate,
    setThreadsVisible() {},
    tick,
    dispose: () => scope.dispose(),
    placeConfig,
  }
}
