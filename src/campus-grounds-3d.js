// 3D BIRD'S-EYE CAMPUS GROUNDS (Carbon Ruling #5 & v2 Multi-Axis).
//
// Consumes the EXACT same projectPlacesForAxis() -> computeCampusLayout() footprints as the 2D
// Architectural Site Plan and extrudes every pavilion vertically to its real geometry.height
// (zero 2D <-> 3D drift across all 5 axes).
// Visitors hover above the open monochrome architectural grounds, switch axes live,
// inspect any pavilion's title & count, and click any pavilion to step straight inside.
import * as THREE from 'three'
import {
  AXIS_META,
  availableAxes,
  computeCampusLayout,
  projectPlacesForAxis,
} from './campus-layout.js'
import { labelsFor } from './vocabulary.js'
import {
  createRoomScope,
  fitCanvasLine,
  makeCanvasTexture,
  makeTiledFloorTexture,
  makeWireBorder,
} from './room-kit.js'

function makeRoofPlateTex(p, isHere, skin, scope) {
  return makeCanvasTexture(640, 260, (ctx, w, h) => {
    const dark = p.kind === 'viewing-room'
    const warm = p.kind === 'encounter-pavilion'
    const isGroupShow = p.presentationType === 'group-plaque'
    ctx.fillStyle = dark ? '#0b0c0e' : warm ? '#181613' : isGroupShow ? '#13161b' : '#14161a'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = isHere ? '#ffffff' : warm ? '#d8ccb8' : isGroupShow ? '#788296' : dark ? '#4d525c' : '#353942'
    ctx.lineWidth = isHere ? 8 : 3
    ctx.strokeRect(10, 10, w - 20, h - 20)

    const maxW = w - 56
    ctx.textAlign = 'center'
    ctx.fillStyle = isHere ? '#ffffff' : warm ? '#dfd2bc' : isGroupShow ? '#aeb8ca' : '#8e9299'
    ctx.font = `600 22px ${skin.fontMono}`
    const kickerRight = p.badge || p.zone.toUpperCase()
    const kickerText = isHere
      ? `●  ${p.index}  ·  YOU WERE HERE`
      : `${p.index}  ·  ${kickerRight}`
    ctx.fillText(fitCanvasLine(ctx, kickerText, maxW), w / 2, 62)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `600 ${p.title.length > 22 ? '34px' : '42px'} ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, p.title, maxW), w / 2, 134)

    ctx.fillStyle = isGroupShow ? '#c9d1df' : '#a7acb5'
    ctx.font = `500 23px ${skin.fontMono}`
    const bottomText = isGroupShow && p.facadeCredit ? p.facadeCredit : p.countLabel
    ctx.fillText(fitCanvasLine(ctx, bottomText, maxW), w / 2, 198)
    ctx.textAlign = 'left'
  }, scope)
}

export function buildCampusGrounds3D(
  store,
  { axis = 'body', genSummary = null, previousPlaceId = null, onEnterRoom } = {},
) {
  const rec = store.raw
  const skin = rec.skin
  const scope = createRoomScope()
  const campusZones = rec.syncMeta?.spatialLayout?.campusZones ?? null
  const validAxes = availableAxes(rec, { genSummary, campusZones })
  const activeAxis = validAxes.includes(axis) ? axis : (validAxes[0] ?? 'body')
  const projectedPlaces = projectPlacesForAxis(rec, activeAxis, { genSummary, campusZones })
  const layout = computeCampusLayout(projectedPlaces, {
    axis: activeAxis,
    campusZones,
    texts: rec.texts,
    genSummary,
    vocabulary: labelsFor(rec),
  })
  const { pavilions, courtyard, paths, bounds } = layout

  const root = new THREE.Group()
  root.name = `campus-grounds-3d:${activeAxis}`
  const interactables = []

  // Soft architectural overcast daylight (monochrome scale-model clarity)
  root.add(new THREE.AmbientLight(0xeef1f6, 0.92))
  const sun = new THREE.DirectionalLight(0xffffff, 0.95)
  sun.position.set(18, 36, 22)
  root.add(sun)
  const fill = new THREE.DirectionalLight(0xcdd6e4, 0.35)
  fill.position.set(-22, 18, -14)
  root.add(fill)

  // Architectural ground plane with crisp subtle meter grid
  const groundW = Math.max(76, bounds.width + 36)
  const groundD = Math.max(76, bounds.depth + 36)
  const gridTex = makeTiledFloorTexture('#1b1d22', 'rgba(255,255,255,0.045)', groundW / 4, groundD / 4, scope)
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(groundW, groundD),
    new THREE.MeshStandardMaterial({ map: gridTex, roughness: 0.9, metalness: 0.04 }),
  )
  ground.rotation.x = -Math.PI / 2
  ground.position.set(bounds.centerX, 0, bounds.centerZ)
  root.add(ground)

  // Raised honed concrete campus plinth + central courtyard plaza
  const plinth = new THREE.Mesh(
    new THREE.BoxGeometry(bounds.width + 2, 0.16, bounds.depth + 2),
    new THREE.MeshStandardMaterial({ color: '#24272e', roughness: 0.88 }),
  )
  plinth.position.set(bounds.centerX, 0.08, bounds.centerZ)
  root.add(plinth)

  const courtMesh = new THREE.Mesh(
    new THREE.BoxGeometry(courtyard.w, 0.04, courtyard.d),
    new THREE.MeshStandardMaterial({ color: '#2f333c', roughness: 0.82 }),
  )
  courtMesh.position.set(courtyard.x, 0.18, courtyard.z)
  root.add(courtMesh)

  // Walkways connecting the central courtyard to each pavilion threshold (1:1 with 2D Site Plan)
  const pathMat = new THREE.MeshBasicMaterial({ color: 0x5c6270 })
  for (const pt of paths) {
    for (let i = 0; i < pt.points.length - 1; i++) {
      const [x1, z1] = pt.points[i]
      const [x2, z2] = pt.points[i + 1]
      const len = Math.hypot(x2 - x1, z2 - z1)
      if (len < 0.05) continue
      const seg = new THREE.Mesh(new THREE.BoxGeometry(len + 0.24, 0.03, 0.24), pathMat)
      seg.position.set((x1 + x2) / 2, 0.19, (z1 + z2) / 2)
      seg.rotation.y = -Math.atan2(z2 - z1, x2 - x1)
      root.add(seg)
    }
  }

  // Extrude each 2D pavilion footprint to its exact geometry.height
  const PAV_COLORS = {
    'restaged-room': '#dcdbd6',
    'encounter-pavilion': '#e6dfd3',
    'practice-hall': '#c8cbd2',
    'reading-room': '#ecebe6',
    'archive-vault': '#8e949f',
    'viewing-room': '#121317',
  }

  for (const p of pavilions) {
    const isHere = !p.isVirtual && p.id === previousPlaceId
    const isEncounter = p.kind === 'encounter-pavilion'
    const isGroupPlaque = p.presentationType === 'group-plaque'
    const baseColor = isGroupPlaque ? '#b9bec7' : (PAV_COLORS[p.kind] ?? '#d8d7d2')
    const pavMat = new THREE.MeshStandardMaterial({
      color: baseColor,
      roughness: p.kind === 'viewing-room' ? 0.65 : isEncounter ? 0.8 : 0.85,
      metalness: p.kind === 'archive-vault' ? 0.12 : 0.04,
    })

    const body = new THREE.Mesh(new THREE.BoxGeometry(p.w, p.h, p.d), pavMat)
    body.position.set(p.x, 0.16 + p.h / 2, p.z)
    root.add(body)

    const edgeColor = isHere
      ? 0xffffff
      : isEncounter
        ? 0x4b4338
        : p.kind === 'viewing-room'
          ? 0x6c727f
          : 0x262930
    const edges = makeWireBorder(p.w + 0.03, p.h + 0.03, p.d + 0.03, edgeColor)
    edges.position.copy(body.position)
    root.add(edges)

    const roofY = 0.16 + p.h + 0.04
    if (isEncounter) {
      const oculusSize = Math.min(p.w, p.d) * 0.42
      const oculus = new THREE.Mesh(
        new THREE.BoxGeometry(oculusSize, 0.12, oculusSize),
        new THREE.MeshStandardMaterial({ color: '#d4cab9', roughness: 0.78 }),
      )
      oculus.position.set(p.x, roofY + 0.04, p.z)
      root.add(oculus)

      const plinthPad = new THREE.Mesh(
        new THREE.BoxGeometry(1.5, 0.2, 1.5),
        new THREE.MeshStandardMaterial({ color: '#ede7dc', roughness: 0.72 }),
      )
      plinthPad.position.set(p.x, roofY + 0.18, p.z)
      root.add(plinthPad)

      const beacon = new THREE.Mesh(
        new THREE.BoxGeometry(0.54, 0.68, 0.54),
        new THREE.MeshStandardMaterial({
          color: '#f8f2e6',
          emissive: '#f5e6c8',
          emissiveIntensity: 0.68,
          roughness: 0.32,
        }),
      )
      beacon.position.set(p.x, roofY + 0.58, p.z)
      root.add(beacon)
    } else if (isGroupPlaque) {
      const plaqueRidge = new THREE.Mesh(
        new THREE.BoxGeometry(Math.max(1.8, p.w - 1.6), 0.24, 0.22),
        new THREE.MeshStandardMaterial({ color: '#eef0f4', emissive: '#ffffff', emissiveIntensity: 0.14 }),
      )
      plaqueRidge.position.set(p.x, roofY + 0.1, p.z - p.d / 2 + 0.65)
      root.add(plaqueRidge)
    } else if (p.kind === 'reading-room') {
      const s = Math.min(p.w, p.d) * 0.36
      const lantern = new THREE.Mesh(
        new THREE.BoxGeometry(s, 0.35, s),
        new THREE.MeshStandardMaterial({ color: '#f6f6f3', emissive: '#ffffff', emissiveIntensity: 0.18 }),
      )
      lantern.position.set(p.x, roofY + 0.16, p.z)
      root.add(lantern)
    } else if (p.kind !== 'viewing-room') {
      const sky = new THREE.Mesh(
        new THREE.BoxGeometry(Math.max(1.4, p.w - 2.0), 0.12, Math.max(1.4, p.d - 2.0)),
        new THREE.MeshStandardMaterial({ color: '#f2f3f5', emissive: '#ffffff', emissiveIntensity: 0.08 }),
      )
      sky.position.set(p.x, roofY + 0.04, p.z)
      root.add(sky)
    }

    const doorMat = new THREE.MeshBasicMaterial({
      color: isHere ? 0xffffff : isEncounter ? 0xf2e8d5 : 0xd8dce4,
    })
    const doorW = p.entrySide === 'south' || p.entrySide === 'north' ? 1.5 : 0.12
    const doorD = p.entrySide === 'east' || p.entrySide === 'west' ? 1.5 : 0.12
    const door = new THREE.Mesh(new THREE.BoxGeometry(doorW, 2.2, doorD), doorMat)
    door.position.set(p.entryX, 0.16 + 1.1, p.entryZ)
    root.add(door)

    const plateTex = makeRoofPlateTex(p, isHere, skin, scope)
    const plateW = Math.min(p.w + 1.4, 6.2)
    const plateH = plateW * (260 / 640)
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(plateW, plateH),
      new THREE.MeshBasicMaterial({ map: plateTex }),
    )
    const plateLift = isEncounter ? 1.02 : 0.72
    plate.position.set(p.x, roofY + plateLift + plateH / 2, p.z)
    plate.rotation.x = -0.52
    root.add(plate)

    const selectAction = () => onEnterRoom?.(p.targetPlaceId || p.id, p)
    const label = `${p.index} · ${p.title} (${p.countLabel}) — Click to enter`
    interactables.push(
      { mesh: body, kind: 'campus-pavilion', id: p.id, title: label, maxDist: 95, onSelect: selectAction },
      { mesh: plate, kind: 'campus-pavilion', id: p.id, title: label, maxDist: 95, onSelect: selectAction },
    )
  }

  const span = Math.max(bounds.width, bounds.depth)
  const camY = Math.max(15.5, span * 0.44)
  const camZ = bounds.maxZ + Math.max(9.5, span * 0.28)
  const axisLabel = AXIS_META[activeAxis]?.label ?? activeAxis
  const placeConfig = {
    title: activeAxis === 'body' ? 'Campus Grounds' : `Campus · ${axisLabel}`,
    eye: camY,
    pace: 8.5,
    start: { x: bounds.centerX, z: camZ, yaw: 0, pitch: -0.56 },
    ground: {
      rect: [bounds.minX - 14, bounds.minZ - 8, bounds.maxX + 14, camZ + 12],
    },
    walk: [
      { x: bounds.centerX, z: camZ, yaw: 0, pitch: -0.56, hold: 6 },
      { x: bounds.centerX - 10, z: camZ - 3, yaw: -0.28, pitch: -0.54, hold: 4 },
      { x: bounds.centerX + 10, z: camZ - 3, yaw: 0.28, pitch: -0.54, hold: 4 },
    ],
    light: '#16181d',
    grade: 'contrast(1.04)',
    bg: 0x131519,
    ink: 0xf2f2f0,
  }

  return {
    root,
    placeConfig,
    interactables,
    axis: activeAxis,
    availableAxes: validAxes,
    layout,
    contributors: [],
    updateForDate: () => {},
    setThreadsVisible: () => {},
    dispose: () => scope.dispose(),
  }
}
