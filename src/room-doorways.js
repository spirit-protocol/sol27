// Shared Architectural Room-to-Room Doorways & Portals (Three.js).
// Renders calm, museum-grade architectural archways on room end walls with:
//   - Recessed dark threshold with soft distant-gallery gradient
//   - Thin satin bronze / blackened-steel door casing + floor sill strip
//   - Soft warm floor light spill + subtle lintel downlight
//   - Crisp museum lintel plaque ("NEXT ROOM · <Title> →" / "PREVIOUS · ← <Title>")
//   - Generous invisible raycast hit plane pushed into `interactables`
//   - Walk-through trigger descriptors returned as `[{ targetId, targetTitle, x, z, radius }]`
import * as THREE from 'three'
import { fitCanvasLine, makeCanvasTexture } from './room-kit.js'

function makeThresholdBackingTexture(scope = null) {
  return makeCanvasTexture(256, 512, (ctx, w, h) => {
    const grad = ctx.createLinearGradient(0, 0, 0, h)
    grad.addColorStop(0, '#0e1014')
    grad.addColorStop(0.55, '#15181f')
    grad.addColorStop(1, '#1d2027')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)

    // Faint warm ambient light suggestive of the adjacent gallery beyond
    const glow = ctx.createRadialGradient(w * 0.5, h * 0.42, 8, w * 0.5, h * 0.48, w * 0.72)
    glow.addColorStop(0, 'rgba(244, 232, 206, 0.16)')
    glow.addColorStop(0.55, 'rgba(220, 212, 194, 0.06)')
    glow.addColorStop(1, 'rgba(14, 16, 20, 0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, 0, w, h)

    // Subtle interior jamb shadow vignette
    const leftSh = ctx.createLinearGradient(0, 0, w * 0.18, 0)
    leftSh.addColorStop(0, 'rgba(0,0,0,0.45)')
    leftSh.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = leftSh
    ctx.fillRect(0, 0, w * 0.18, h)

    const rightSh = ctx.createLinearGradient(w, 0, w * 0.82, 0)
    rightSh.addColorStop(0, 'rgba(0,0,0,0.45)')
    rightSh.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = rightSh
    ctx.fillRect(w * 0.82, 0, w * 0.18, h)
  }, scope)
}

function makeFloorSpillTexture(scope = null) {
  return makeCanvasTexture(256, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h)
    // Top of canvas (y = 0) sits at the doorway threshold; fades smoothly into the room
    const grad = ctx.createLinearGradient(0, 0, 0, h)
    grad.addColorStop(0, 'rgba(255, 245, 224, 0.30)')
    grad.addColorStop(0.35, 'rgba(255, 243, 218, 0.13)')
    grad.addColorStop(0.75, 'rgba(255, 240, 210, 0.03)')
    grad.addColorStop(1, 'rgba(255, 240, 210, 0)')
    ctx.fillStyle = grad
    ctx.beginPath()
    ctx.moveTo(w * 0.18, 0)
    ctx.lineTo(w * 0.82, 0)
    ctx.lineTo(w * 0.98, h)
    ctx.lineTo(w * 0.02, h)
    ctx.closePath()
    ctx.fill()
  }, scope)
}

function makeLintelPlaqueTexture(eyebrow, titleLine, skin, scope = null) {
  const fontDisplay = skin?.fontDisplay ?? '"Helvetica Neue", Helvetica, Arial, sans-serif'
  const fontMono = skin?.fontMono ?? 'ui-monospace, "SF Mono", Menlo, monospace'

  return makeCanvasTexture(768, 168, (ctx, w, h) => {
    ctx.fillStyle = '#14161b'
    ctx.fillRect(0, 0, w, h)

    // Refined bronze hairline inset border
    ctx.strokeStyle = 'rgba(186, 158, 114, 0.58)'
    ctx.lineWidth = 3
    ctx.strokeRect(8, 8, w - 16, h - 16)

    // Subtle top accent rule
    ctx.fillStyle = '#b99b6d'
    ctx.fillRect(8, 8, w - 16, 4)

    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'

    ctx.fillStyle = '#b99b6d'
    ctx.font = `600 21px ${fontMono}`
    ctx.fillText(fitCanvasLine(ctx, eyebrow, w - 64), w / 2, 52)

    ctx.fillStyle = '#f4f2ec'
    let fontSize = 36
    ctx.font = `600 ${fontSize}px ${fontDisplay}`
    const rawLabel = String(titleLine ?? '').trim()
    while (ctx.measureText(rawLabel).width > w - 64 && fontSize > 24) {
      fontSize -= 2
      ctx.font = `600 ${fontSize}px ${fontDisplay}`
    }
    ctx.fillText(fitCanvasLine(ctx, rawLabel, w - 64), w / 2, 112)
    ctx.textAlign = 'left'
  }, scope)
}

/**
 * Resolves a doorway X coordinate on an end wall that strictly avoids wall obstacles.
 * Checks preferred architectural slots first, then scans stepped candidates across
 * `[-maxAbsX, +maxAbsX]` (0.15m step), and picks the candidate maximizing minimum
 * clearance if all candidates overlap.
 */
export function resolveClearEndWallX({
  width,
  doorWidth = 1.55,
  obstacles = [],
  preferredX = 0,
}) {
  const halfRoom = width / 2
  const halfDoor = doorWidth / 2
  const margin = 0.16
  const maxAbsX = Math.max(0, halfRoom - halfDoor - margin)
  const clampX = (x) => Math.max(-maxAbsX, Math.min(maxAbsX, x))

  if (!Array.isArray(obstacles) || obstacles.length === 0) {
    return clampX(preferredX)
  }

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

  const priority = [
    clampX(preferredX),
    clampX(halfRoom - 1.1),
    clampX(-(halfRoom - 1.1)),
  ]
  const stepped = []
  for (let x = -maxAbsX; x <= maxAbsX + 1e-6; x += 0.15) {
    stepped.push(clampX(Number(x.toFixed(4))))
  }
  if (!stepped.includes(clampX(maxAbsX))) stepped.push(clampX(maxAbsX))
  stepped.sort((a, b) => Math.abs(a - preferredX) - Math.abs(b - preferredX) || b - a)

  const allCandidates = [...priority, ...stepped]
  for (const cx of allCandidates) {
    if (minClearance(cx) >= 0.18) return cx
  }

  let bestX = clampX(preferredX)
  let bestClearance = -Infinity
  for (const cx of allCandidates) {
    const clr = minClearance(cx)
    if (clr > bestClearance + 1e-6) {
      bestClearance = clr
      bestX = cx
    }
  }
  return bestX
}

/**
 * Adds museum-grade architectural doorways on the far end wall (nextRoom) and
 * entrance wall (prevRoom) — or mounts both on the South rear wall when
 * `bothOnFrontWall` / `backOnFrontWall` / `nextWall === 'front'` is set (for cinema rooms).
 */
export function addRoomDoorways(
  root,
  {
    prevRoom = null,
    nextRoom = null,
    width = 6.0,
    depth = 10.0,
    height = 3.2,
    wallZBack,
    wallZFront,
    backX,
    frontX,
    backObstacles = [],
    frontObstacles = [],
    bothOnFrontWall = false,
    backOnFrontWall = false,
    nextWall = 'back',
    interactables = null,
    skin = null,
    doorHeightMax = 2.55,
    scope = null,
  } = {},
) {
  const doorways = []
  if (!root || (!prevRoom && !nextRoom)) return doorways

  const zBack = Number.isFinite(wallZBack) ? wallZBack : -depth + 0.04
  const zFront = Number.isFinite(wallZFront) ? wallZFront : -0.04
  const nextOnFront = Boolean(bothOnFrontWall || backOnFrontWall || nextWall === 'front')

  const doorW = Math.min(1.55, Math.max(1.15, width - 1.2))
  const doorH = Math.min(doorHeightMax, Math.max(2.15, height - 0.56))
  const casingW = 0.068
  const casingD = 0.082
  const plaqueW = Math.min(doorW + 0.24, 1.72)
  const plaqueH = 0.34

  const casingMat = new THREE.MeshStandardMaterial({
    color: 0x3b332a,
    roughness: 0.42,
    metalness: 0.56,
  })
  const innerRevealMat = new THREE.MeshStandardMaterial({
    color: 0x16181d,
    roughness: 0.72,
    metalness: 0.18,
  })
  const sillMat = new THREE.MeshStandardMaterial({
    color: 0x6c5c47,
    roughness: 0.36,
    metalness: 0.62,
  })

  const thresholdTex = makeThresholdBackingTexture(scope)
  const spillTex = makeFloorSpillTexture(scope)

  function mountDoorway({ target, isNext, wallZ, doorX, onFrontWall }) {
    if (!target?.id) return
    const targetTitle = String(target.title ?? target.id).trim() || target.id

    const group = new THREE.Group()
    group.name = `doorway:${isNext ? 'next' : 'prev'}:${target.id}`
    group.position.set(doorX, 0, wallZ)
    // North/back wall faces +Z (rotY = 0); South/front wall faces -Z (rotY = Math.PI)
    group.rotation.y = onFrontWall ? Math.PI : 0
    root.add(group)

    // 1. Recessed dark threshold opening
    const openW = doorW - casingW * 1.4
    const openH = doorH - casingW * 0.8
    const backing = new THREE.Mesh(
      new THREE.PlaneGeometry(openW, openH),
      new THREE.MeshBasicMaterial({ map: thresholdTex, toneMapped: false }),
    )
    backing.position.set(0, openH / 2, 0.008)
    group.add(backing)

    // Inner dark shadow reveal box framing the recessed threshold
    const revealLeft = new THREE.Mesh(new THREE.BoxGeometry(0.022, openH, 0.052), innerRevealMat)
    revealLeft.position.set(-openW / 2 + 0.011, openH / 2, 0.026)
    const revealRight = new THREE.Mesh(new THREE.BoxGeometry(0.022, openH, 0.052), innerRevealMat)
    revealRight.position.set(openW / 2 - 0.011, openH / 2, 0.026)
    const revealTop = new THREE.Mesh(new THREE.BoxGeometry(openW, 0.024, 0.052), innerRevealMat)
    revealTop.position.set(0, openH - 0.012, 0.026)
    group.add(revealLeft, revealRight, revealTop)

    // 2. Thin satin bronze / architectural steel door casing
    const leftJamb = new THREE.Mesh(new THREE.BoxGeometry(casingW, doorH, casingD), casingMat)
    leftJamb.position.set(-doorW / 2 + casingW / 2, doorH / 2, casingD / 2)
    const rightJamb = new THREE.Mesh(new THREE.BoxGeometry(casingW, doorH, casingD), casingMat)
    rightJamb.position.set(doorW / 2 - casingW / 2, doorH / 2, casingD / 2)
    const headerBar = new THREE.Mesh(new THREE.BoxGeometry(doorW + 0.04, casingW * 1.15, casingD + 0.014), casingMat)
    headerBar.position.set(0, doorH - (casingW * 1.15) / 2 + 0.01, (casingD + 0.014) / 2)
    group.add(leftJamb, rightJamb, headerBar)

    // Subtle recessed warm glow strip inside the top lintel soffit
    const soffitGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(openW - 0.08, 0.022),
      new THREE.MeshBasicMaterial({ color: 0xfff3dc, transparent: true, opacity: 0.72 }),
    )
    soffitGlow.rotation.x = Math.PI / 2
    soffitGlow.position.set(0, openH - 0.025, 0.034)
    group.add(soffitGlow)

    // Flush brushed-bronze floor threshold sill
    const sill = new THREE.Mesh(new THREE.BoxGeometry(doorW + 0.08, 0.01, 0.16), sillMat)
    sill.position.set(0, 0.005, 0.05)
    group.add(sill)

    // 3. Soft warm floor light spill projecting into the room
    const spillDepth = 1.32
    const spill = new THREE.Mesh(
      new THREE.PlaneGeometry(doorW + 0.56, spillDepth),
      new THREE.MeshBasicMaterial({
        map: spillTex,
        transparent: true,
        depthWrite: false,
      }),
    )
    spill.rotation.x = -Math.PI / 2
    spill.position.set(0, 0.007, 0.06 + spillDepth / 2)
    group.add(spill)

    // Gentle warm architectural accent light at threshold
    const spillLight = new THREE.PointLight(0xfff1d6, 0.55, 3.6, 1.8)
    spillLight.position.set(0, doorH - 0.22, 0.42)
    group.add(spillLight)

    // 4. Crisp museum lintel plaque directly above the doorway header
    const eyebrow = isNext ? 'NEXT ROOM' : 'PREVIOUS'
    const plaqueTitle = isNext ? `${targetTitle} →` : `← ${targetTitle}`
    const plaqueTex = makeLintelPlaqueTexture(eyebrow, plaqueTitle, skin, scope)
    const plaqueY = Math.min(height - plaqueH / 2 - 0.06, doorH + plaqueH / 2 + 0.08)

    const plaqueBacking = new THREE.Mesh(
      new THREE.BoxGeometry(plaqueW + 0.03, plaqueH + 0.03, 0.022),
      casingMat,
    )
    plaqueBacking.position.set(0, plaqueY, 0.014)
    group.add(plaqueBacking)

    const plaqueMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(plaqueW, plaqueH),
      new THREE.MeshBasicMaterial({ map: plaqueTex, toneMapped: false }),
    )
    plaqueMesh.position.set(0, plaqueY, 0.028)
    group.add(plaqueMesh)

    // 5. Generous invisible click plane covering the doorway opening + lintel plaque
    const hitH = plaqueY + plaqueH / 2
    const hitPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(doorW + 0.26, hitH),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
    )
    hitPlane.position.set(0, hitH / 2, casingD + 0.025)
    group.add(hitPlane)

    const directionLabel = isNext ? 'Next room' : 'Previous room'
    if (Array.isArray(interactables)) {
      interactables.push({
        mesh: hitPlane,
        kind: 'doorway',
        id: target.id,
        targetId: target.id,
        targetTitle,
        direction: isNext ? 'next' : 'prev',
        title: `Enter ${targetTitle}`,
        sub: `${directionLabel} · Walk through or click to enter`,
        maxDist: 32,
      })
    }

    // Tightened 0.85m walk-through threshold trigger so spawning near z = -0.88..-1.28
    // never sits inside a rear doorway trigger, while intentionally walking up to the
    // doorway crosses cleanly.
    const triggerZ = onFrontWall ? wallZ + 0.12 : (isNext ? wallZ - 0.10 : wallZ + 0.12)
    doorways.push({
      targetId: target.id,
      targetTitle,
      x: doorX,
      z: triggerZ,
      radius: 0.85,
      direction: isNext ? 'next' : 'prev',
    })
  }

  let resolvedFrontX = null
  if (prevRoom?.id) {
    const defaultPrevPreferred = nextOnFront && nextRoom?.id ? -Math.min(2.05, width / 2 - doorW / 2 - 0.24) : 0
    resolvedFrontX = Number.isFinite(frontX)
      ? frontX
      : resolveClearEndWallX({ width, doorWidth: doorW, obstacles: frontObstacles, preferredX: defaultPrevPreferred })
    mountDoorway({
      target: prevRoom,
      isNext: false,
      wallZ: zFront,
      doorX: resolvedFrontX,
      onFrontWall: true,
    })
  }

  if (nextRoom?.id) {
    if (nextOnFront) {
      const combinedFrontObs = resolvedFrontX !== null
        ? [...frontObstacles, { x: resolvedFrontX, w: doorW + 0.45 }]
        : frontObstacles
      const defaultNextPreferred = prevRoom?.id ? Math.min(2.05, width / 2 - doorW / 2 - 0.24) : 0
      const resolvedNextFrontX = Number.isFinite(backX)
        ? backX
        : resolveClearEndWallX({ width, doorWidth: doorW, obstacles: combinedFrontObs, preferredX: defaultNextPreferred })
      mountDoorway({
        target: nextRoom,
        isNext: true,
        wallZ: zFront,
        doorX: resolvedNextFrontX,
        onFrontWall: true,
      })
    } else {
      const resolvedBackX = Number.isFinite(backX)
        ? backX
        : resolveClearEndWallX({ width, doorWidth: doorW, obstacles: backObstacles, preferredX: 0 })
      mountDoorway({
        target: nextRoom,
        isNext: true,
        wallZ: zBack,
        doorX: resolvedBackX,
        onFrontWall: false,
      })
    }
  }

  return doorways
}
