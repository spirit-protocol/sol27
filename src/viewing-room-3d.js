// 3D WALKABLE VIEWING ROOM (Local Preview Only).
//
// Architectural dark monochrome cinema gallery matching SolWorld's spatial language:
//   - Matte charcoal plaster walls, dark waxed concrete floor, recessed ceiling baffles,
//     and a monolithic dark viewing bench centered facing the far projection wall.
//   - Large 16:9 cinema screen (5.6m x 3.15m) on the north wall driven by a live THREE.VideoTexture
//     with NO autoplay. Clicking the screen (or the bottom dock) toggles Play / Pause.
//   - South rear wall mounts BOTH `prevRoom` (`← Encounter`) and `nextRoom` (`One a Day →`)
//     so the North projection screen wall stays 100% dark and unobstructed.
//   - Live WebVTT captions ON by default rendered cleanly onto a high-DPI canvas strip along
//     the lower edge of the 3D screen (from the film's .en.vtt track).
//   - West wall: museum wall label placard rendered directly from the film's manifest.
//   - East wall: clickable 3D chapter plaques parsed from the film's .chapters.vtt (laid out
//     in 2 columns when chapters.length > 6 so chapters never clip below the floor).
import * as THREE from 'three'
import { addRoomDoorways } from './room-doorways.js'
import {
  buildRoomShell,
  createRoomScope,
  fitCanvasLine,
  makeCanvasTexture,
  makeTiledFloorTexture,
  wrapCanvasText,
} from './room-kit.js'

function fmtTime(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(t / 60)
  const s = t % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function stripVttTags(raw) {
  return String(raw ?? '').replace(/<v\s+([^>]+)>/gi, '').replace(/<[^>]+>/g, '').trim()
}

function extractSpeaker(raw) {
  const m = /<v\s+([^>]+)>/i.exec(String(raw ?? ''))
  return m ? m[1].trim() : ''
}

function makePlacardTex(film, skin, scope) {
  return makeCanvasTexture(960, 760, (ctx, w, h) => {
    ctx.fillStyle = '#0d0e10'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#2d3036'
    ctx.lineWidth = 3
    ctx.strokeRect(16, 16, w - 32, h - 32)

    const maxW = w - 104
    ctx.fillStyle = '#8e9299'
    ctx.font = `600 18px ${skin.fontMono}`
    ctx.fillText(
      fitCanvasLine(
        ctx,
        film.localPreviewOnly === false
          ? 'VIEWING ROOM  ·  WORK IN PROGRESS'
          : 'VIEWING ROOM  ·  LOCAL PREVIEW  ·  WORK IN PROGRESS',
        maxW,
      ),
      52,
      74,
    )

    ctx.fillStyle = '#f2f2f0'
    ctx.font = `600 52px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, film.title, maxW), 52, 148)

    ctx.fillStyle = '#9aa0a8'
    ctx.font = `500 20px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `${film.runtimeLabel}  ·  ${String(film.status ?? '').toUpperCase()}`, maxW), 52, 192)

    ctx.strokeStyle = '#26282e'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(52, 224)
    ctx.lineTo(w - 52, 224)
    ctx.stroke()

    ctx.fillStyle = '#e4e4e0'
    ctx.font = `400 27px ${skin.fontBody}`
    const lines = wrapCanvasText(ctx, film.wallLabel, 52, 276, maxW, 40, 7)

    let y = 276 + lines * 40 + 26
    if (film.credits) {
      ctx.fillStyle = '#9aa0a8'
      ctx.font = `400 20px ${skin.fontMono}`
      const cLines = []
      if (film.credits.film_by) cLines.push(`Film: ${film.credits.film_by}`)
      if (film.credits.words) cLines.push(`Words: ${film.credits.words}`)
      if (film.credits.family_photographs) cLines.push(`Family photographs: ${film.credits.family_photographs}`)
      for (const cl of cLines) {
        y += wrapCanvasText(ctx, cl, 52, y, maxW, 30, 2) * 30 + 6
      }
    }

    ctx.fillStyle = '#7e838c'
    ctx.font = `500 17px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, 'CLICK SCREEN OR PLACARD FOR FULL SCREEN & TRANSCRIPT', maxW), 52, h - 46)
  }, scope)
}

function makeIdleScreenTex(film, skin, scope) {
  return makeCanvasTexture(1280, 720, (ctx, w, h) => {
    ctx.fillStyle = '#060607'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#1f2126'
    ctx.lineWidth = 2
    ctx.strokeRect(28, 28, w - 56, h - 56)

    const maxW = w - 120
    ctx.textAlign = 'center'
    ctx.fillStyle = '#8b8f97'
    ctx.font = `500 20px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `VIEWING ROOM  ·  ${film.runtimeLabel}`, maxW), w / 2, h / 2 - 86)

    ctx.fillStyle = '#f2f2f0'
    ctx.font = `500 68px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, film.title, maxW), w / 2, h / 2 - 12)

    ctx.fillStyle = '#a4a8b0'
    ctx.font = `400 22px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, film.status, maxW), w / 2, h / 2 + 38)

    ctx.strokeStyle = '#e8e8e4'
    ctx.lineWidth = 2
    ctx.strokeRect(w / 2 - 130, h / 2 + 86, 260, 56)
    ctx.fillStyle = '#f2f2f0'
    ctx.font = `600 19px ${skin.fontMono}`
    ctx.fillText('▶  CLICK SCREEN TO PLAY', w / 2, h / 2 + 121)
    ctx.textAlign = 'left'
  }, scope)
}

function makeChapterPlaqueCanvas(ch, active, skin) {
  const c = document.createElement('canvas')
  c.width = 720
  c.height = 112
  drawChapterPlaque(c.getContext('2d'), c.width, c.height, ch, active, skin)
  return c
}

function drawChapterPlaque(ctx, w, h, ch, active, skin) {
  ctx.fillStyle = active ? '#1b1d22' : '#0d0e10'
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = active ? '#f2f2f0' : '#2a2c32'
  ctx.lineWidth = active ? 4 : 2
  ctx.strokeRect(6, 6, w - 12, h - 12)
  if (active) {
    ctx.fillStyle = '#f2f2f0'
    ctx.fillRect(6, 6, 10, h - 12)
  }
  ctx.fillStyle = active ? '#f2f2f0' : '#8e9299'
  ctx.font = `600 24px ${skin.fontMono}`
  ctx.fillText(fitCanvasLine(ctx, ch.startLabel ?? fmtTime(ch.start), 106), 36, 66)

  ctx.fillStyle = active ? '#ffffff' : '#d2d4d9'
  ctx.font = `${active ? '600' : '400'} 28px ${skin.fontDisplay}`
  ctx.fillText(fitCanvasLine(ctx, ch.title, w - 152 - 28), 152, 66)
}

export function buildViewingRoom3D(store, placeDef, opts = {}) {
  const { onOpenTheater, onStateChange } = opts ?? {}
  const prevRoom = opts?.prevRoom ?? opts?.doorways?.prevRoom ?? placeDef?._doorways?.prevRoom ?? null
  const nextRoom = opts?.nextRoom ?? opts?.doorways?.nextRoom ?? placeDef?._doorways?.nextRoom ?? null

  const rec = store.raw
  const skin = rec.skin
  const scope = createRoomScope()
  let disposed = false
  const films = Array.isArray(placeDef.films) ? placeDef.films : []
  let activeFilmIdx = 0
  const film = films[activeFilmIdx] ?? null

  const W = placeDef.geometry?.width ?? 8.2
  const D = placeDef.geometry?.depth ?? 10.2
  const H = placeDef.geometry?.height ?? 3.85

  const root = new THREE.Group()
  root.name = `viewing-room-3d:${placeDef.id}`
  const interactables = []

  // Subtle dark cinema architecture lighting (Dia Beacon / MoMA black-box gallery)
  root.add(new THREE.AmbientLight(0xd8dce4, 0.72))
  const benchDownLight = new THREE.SpotLight(0xf6f6f2, 2.2, 11, Math.PI / 2.8, 0.72, 1.1)
  benchDownLight.position.set(0, H - 0.12, -4.6)
  benchDownLight.target.position.set(0, 0, -4.6)
  root.add(benchDownLight, benchDownLight.target)

  const westWallWash = new THREE.SpotLight(0xeef0f4, 2.1, 10.5, Math.PI / 2.6, 0.65, 1.1)
  westWallWash.position.set(-1.3, H - 0.15, -5.8)
  westWallWash.target.position.set(-W / 2, 1.65, -5.8)
  root.add(westWallWash, westWallWash.target)

  const eastWallWash = new THREE.SpotLight(0xeef0f4, 2.1, 10.5, Math.PI / 2.6, 0.65, 1.1)
  eastWallWash.position.set(1.3, H - 0.15, -5.8)
  eastWallWash.target.position.set(W / 2, 1.7, -5.8)
  root.add(eastWallWash, eastWallWash.target)

  const screenGlow = new THREE.PointLight(0xe6e8ee, 0.65, 11.5, 1.3)
  screenGlow.position.set(0, 2.0, -D + 1.3)
  root.add(screenGlow)

  // Dark honed concrete floor + matte charcoal acoustic gallery walls & ceiling
  const floorTex = makeTiledFloorTexture('#202227', 'rgba(255,255,255,0.065)', W, D, scope)
  buildRoomShell(root, {
    width: W,
    depth: D,
    height: H,
    wallMat: new THREE.MeshStandardMaterial({ color: '#181a1f', roughness: 0.9, metalness: 0.03 }),
    floorMat: new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.54, metalness: 0.12 }),
    ceilingColor: '#111216',
    ceilingRoughness: 0.96,
  })

  // Architectural ceiling acoustic baffles + subtle perimeter floor/cove graze lines
  const baffleMat = new THREE.MeshStandardMaterial({ color: '#22252c', roughness: 0.82 })
  for (let z = -1.6; z >= -D + 1.4; z -= 1.45) {
    const b = new THREE.Mesh(new THREE.BoxGeometry(W - 0.8, 0.16, 0.08), baffleMat)
    b.position.set(0, H - 0.08, z)
    root.add(b)
  }
  const coveMat = new THREE.MeshBasicMaterial({ color: 0x3b3f48 })
  for (const sx of [-W / 2 + 0.02, W / 2 - 0.02]) {
    const floorTrim = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, D - 0.4), coveMat)
    floorTrim.position.set(sx, 0.02, -D / 2)
    const ceilingTrim = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.02, D - 0.4), coveMat)
    ceilingTrim.position.set(sx, H - 0.03, -D / 2)
    root.add(floorTrim, ceilingTrim)
  }

  // Monolithic low dark gallery bench facing the north screen
  const benchMat = new THREE.MeshStandardMaterial({ color: '#2a2d34', roughness: 0.58, metalness: 0.1 })
  const benchSeat = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.13, 0.72), benchMat)
  benchSeat.position.set(0, 0.45, -4.6)
  const benchBase = new THREE.Mesh(new THREE.BoxGeometry(2.7, 0.39, 0.48), new THREE.MeshStandardMaterial({ color: '#14161a', roughness: 0.88 }))
  benchBase.position.set(0, 0.195, -4.6)
  root.add(benchSeat, benchBase)

  // Live offscreen HTML5 <video> element driving the 3D screen (NO autoplay!)
  let videoEl = null
  let videoTex = null
  let idleTex = null
  let screenMat = null
  let captionsOn = true
  let useLightVideo = false
  let hasStarted = false
  let activeChapterIdx = 0

  // 3D Caption Strip CanvasTexture (floating cleanly over lower edge of 3D screen)
  const capCanvas = document.createElement('canvas')
  capCanvas.width = 1600
  capCanvas.height = 170
  const capCtx = capCanvas.getContext('2d')
  const capTex = scope.trackTexture(new THREE.CanvasTexture(capCanvas))
  capTex.colorSpace = THREE.SRGBColorSpace
  const capMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(5.28, 0.56),
    new THREE.MeshBasicMaterial({ map: capTex, transparent: true, depthWrite: false }),
  )
  capMesh.position.set(0, 0.84, -D + 0.095)
  root.add(capMesh)

  let lastCaptionKey = '__init__'
  function drawCaption3D(rawText) {
    if (disposed || scope.isDisposed()) return
    const clean = captionsOn ? stripVttTags(rawText) : ''
    const speaker = captionsOn ? extractSpeaker(rawText) : ''
    const key = `${captionsOn ? 1 : 0}|${speaker}|${clean}`
    if (key === lastCaptionKey) return
    lastCaptionKey = key
    capCtx.clearRect(0, 0, capCanvas.width, capCanvas.height)
    if (!clean) {
      capTex.needsUpdate = true
      return
    }
    capCtx.font = `500 32px ${skin.fontBody}`
    const maxW = 1420
    const words = clean.split(/\s+/)
    const lines = []
    let cur = ''
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w
      if (capCtx.measureText(test).width > maxW && cur) {
        lines.push(cur)
        cur = w
      } else {
        cur = test
      }
    }
    if (cur) lines.push(cur)
    const shownLines = lines.slice(0, 3).map((l) => fitCanvasLine(capCtx, l, maxW))
    const lineH = 42
    const padY = 16
    const boxH = shownLines.length * lineH + padY * 2
    const boxY = capCanvas.height - boxH - 8
    const widest = Math.min(maxW + 64, Math.max(...shownLines.map((l) => capCtx.measureText(l).width)) + 56)
    const boxX = (capCanvas.width - widest) / 2

    capCtx.fillStyle = 'rgba(6, 6, 7, 0.84)'
    capCtx.fillRect(boxX, boxY, widest, boxH)
    capCtx.fillStyle = '#f6f6f3'
    capCtx.textAlign = 'center'
    shownLines.forEach((line, i) => {
      capCtx.fillText(line, capCanvas.width / 2, boxY + padY + 30 + i * lineH)
    })
    capCtx.textAlign = 'left'
    capTex.needsUpdate = true
  }

  function syncActiveCaptionFromTrack() {
    if (disposed || !videoEl?.textTracks) return
    let activeText = ''
    for (let i = 0; i < videoEl.textTracks.length; i++) {
      const tr = videoEl.textTracks[i]
      if (tr.kind === 'captions' || tr.kind === 'subtitles') {
        if (tr.mode === 'disabled') tr.mode = 'hidden'
        if (tr.activeCues && tr.activeCues.length > 0) {
          activeText = Array.from(tr.activeCues).map((c) => c.text).join(' ')
        }
      }
    }
    drawCaption3D(activeText)
  }

  const chapterPlaques = [] // { ch, canvas, ctx, tex, idx }

  function updateChapterHighlights(currentTime) {
    if (disposed || !chapterPlaques.length) return
    let best = 0
    for (let i = 0; i < chapterPlaques.length; i++) {
      if (currentTime + 0.15 >= chapterPlaques[i].ch.start) best = i
    }
    if (best !== activeChapterIdx) {
      const prev = activeChapterIdx
      activeChapterIdx = best
      for (const idx of [prev, best]) {
        const p = chapterPlaques[idx]
        if (!p) continue
        drawChapterPlaque(p.ctx, p.canvas.width, p.canvas.height, p.ch, idx === activeChapterIdx, skin)
        p.tex.needsUpdate = true
      }
    }
  }

  function emitState() {
    if (disposed || scope.isDisposed()) return
    onStateChange?.({
      film,
      films,
      activeFilmIdx,
      paused: videoEl ? videoEl.paused : true,
      currentTime: videoEl ? videoEl.currentTime : 0,
      duration: videoEl && Number.isFinite(videoEl.duration) ? videoEl.duration : (film?.runtimeSeconds ?? 0),
      captionsOn,
      useLightVideo,
      activeChapterIdx,
    })
  }

  function switchToVideoTexture() {
    if (disposed || !screenMat || !videoTex || hasStarted) return
    hasStarted = true
    screenMat.map = videoTex
    screenMat.needsUpdate = true
    screenGlow.intensity = 0.72
  }

  async function togglePlay() {
    if (disposed || !videoEl) return
    switchToVideoTexture()
    if (videoEl.paused) {
      try { await videoEl.play() } catch { /* autoplay policy */ }
    } else {
      videoEl.pause()
    }
    emitState()
  }

  function seekTo(seconds, { autoPlay = false } = {}) {
    if (disposed || !videoEl || !Number.isFinite(seconds)) return
    switchToVideoTexture()
    const apply = () => {
      if (disposed || !videoEl) return
      videoEl.currentTime = Math.max(0, seconds)
      updateChapterHighlights(seconds)
      syncActiveCaptionFromTrack()
      if (autoPlay && videoEl.paused) videoEl.play().catch(() => {})
      emitState()
    }
    if (videoEl.readyState >= 1) apply()
    else {
      videoEl.addEventListener('loadedmetadata', apply, { once: true })
      videoEl.load()
    }
  }

  function setCaptions(next) {
    if (disposed) return
    captionsOn = Boolean(next)
    syncActiveCaptionFromTrack()
    emitState()
  }

  function setQuality(light) {
    if (disposed || !film?.urls?.lightVideo || !videoEl) return
    const nextLight = Boolean(light)
    if (nextLight === useLightVideo) return
    const t = videoEl.currentTime
    const wasPlaying = !videoEl.paused
    useLightVideo = nextLight
    videoEl.src = useLightVideo ? film.urls.lightVideo : film.urls.video
    videoEl.addEventListener('loadedmetadata', () => {
      if (disposed || !videoEl) return
      try { videoEl.currentTime = t } catch { /* noop */ }
      if (wasPlaying) videoEl.play().catch(() => {})
      emitState()
    }, { once: true })
    videoEl.load()
    emitState()
  }

  // Build far-wall cinema screen, west-wall placard, and east-wall chapter plaques
  if (film) {
    videoEl = document.createElement('video')
    videoEl.src = film.urls.video
    videoEl.playsInline = true
    videoEl.preload = 'metadata'
    videoEl.crossOrigin = 'anonymous'
    videoEl.style.display = 'none'
    if (film.urls.captions) {
      const tr = document.createElement('track')
      tr.kind = 'captions'
      tr.srclang = film.language || 'en'
      tr.label = 'English'
      tr.src = film.urls.captions
      tr.default = true
      videoEl.appendChild(tr)
    }
    document.body.appendChild(videoEl)

    const initTracks = () => {
      if (disposed || !videoEl) return
      for (let i = 0; i < videoEl.textTracks.length; i++) {
        const tr = videoEl.textTracks[i]
        if (tr.kind === 'captions' || tr.kind === 'subtitles') {
          tr.mode = 'hidden'
          tr.addEventListener('cuechange', syncActiveCaptionFromTrack)
        }
      }
      syncActiveCaptionFromTrack()
    }
    initTracks()
    videoEl.addEventListener('loadedmetadata', () => { initTracks(); emitState() })
    videoEl.addEventListener('timeupdate', () => {
      if (disposed || !videoEl) return
      updateChapterHighlights(videoEl.currentTime)
      syncActiveCaptionFromTrack()
      emitState()
    })
    videoEl.addEventListener('seeked', () => {
      if (disposed || !videoEl) return
      updateChapterHighlights(videoEl.currentTime)
      syncActiveCaptionFromTrack()
      emitState()
    })
    videoEl.addEventListener('play', () => { switchToVideoTexture(); emitState() })
    videoEl.addEventListener('pause', emitState)

    videoTex = scope.trackTexture(new THREE.VideoTexture(videoEl))
    videoTex.colorSpace = THREE.SRGBColorSpace
    videoTex.minFilter = THREE.LinearFilter
    videoTex.magFilter = THREE.LinearFilter

    idleTex = makeIdleScreenTex(film, skin, scope)

    const screenW = 5.6
    const screenH = 3.15
    const screenY = 2.08
    const bezel = new THREE.Mesh(
      new THREE.BoxGeometry(screenW + 0.18, screenH + 0.18, 0.08),
      new THREE.MeshStandardMaterial({ color: '#070708', roughness: 0.5, metalness: 0.22 }),
    )
    bezel.position.set(0, screenY, -D + 0.04)
    root.add(bezel)

    screenMat = new THREE.MeshBasicMaterial({ map: idleTex })
    const screenMesh = new THREE.Mesh(new THREE.PlaneGeometry(screenW, screenH), screenMat)
    screenMesh.position.set(0, screenY, -D + 0.085)
    root.add(screenMesh)
    interactables.push({
      mesh: screenMesh,
      kind: 'viewing-screen',
      id: film.id,
      title: `${film.title} — Click to Play / Pause`,
      maxDist: 11.5,
      focus: { x: 0, z: -5.4, yaw: 0, pitch: 0.06 },
      onSelect: () => togglePlay(),
    })

    // West gallery wall: museum placard rendered from the film manifest
    const placardTex = makePlacardTex(film, skin, scope)
    const placardMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(2.4, 1.9),
      new THREE.MeshStandardMaterial({ map: placardTex, roughness: 0.85 }),
    )
    placardMesh.position.set(-W / 2 + 0.02, 1.72, -5.4)
    placardMesh.rotation.y = Math.PI / 2
    root.add(placardMesh)
    interactables.push({
      mesh: placardMesh,
      kind: 'viewing-placard',
      id: film.id,
      title: `${film.title} · Wall Label & Archival Data (Click for Full Screen & Transcript)`,
      maxDist: 9.5,
      onSelect: () => {
        const t = videoEl?.currentTime ?? 0
        const wasPlaying = Boolean(videoEl && !videoEl.paused)
        if (videoEl && !videoEl.paused) videoEl.pause()
        onOpenTheater?.({ filmId: film.id, currentTime: t, autoPlay: wasPlaying })
      },
    })

    // East gallery wall: heading + clickable 3D chapter plaques (2 columns when chapters.length > 6)
    const chapters = film.chapters ?? []
    const twoCols = chapters.length > 6
    const chHeadTex = makeCanvasTexture(720, 96, (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h)
      ctx.fillStyle = '#8e9299'
      ctx.font = `600 22px ${skin.fontMono}`
      ctx.fillText('CHAPTERS  ·  CLICK ANY CHAPTER TO JUMP', 12, 58)
    }, scope)
    const chHead = new THREE.Mesh(
      new THREE.PlaneGeometry(2.3, 0.3),
      new THREE.MeshBasicMaterial({ map: chHeadTex, transparent: true }),
    )
    chHead.position.set(W / 2 - 0.02, 2.98, twoCols ? -5.45 : -5.5)
    chHead.rotation.y = -Math.PI / 2
    root.add(chHead)

    const rowsPerCol = twoCols ? Math.ceil(chapters.length / 2) : chapters.length
    const rowStep = rowsPerCol > 6 ? Math.min(0.37, 2.02 / Math.max(1, rowsPerCol - 1)) : 0.37
    const plaqueW = twoCols ? 2.18 : 2.3
    const plaqueH = Math.min(0.33, rowStep - 0.035)
    const colZs = [-4.2, -6.7]

    chapters.forEach((ch, idx) => {
      const c = makeChapterPlaqueCanvas(ch, idx === 0, skin)
      const ctx = c.getContext('2d')
      const tex = scope.trackTexture(new THREE.CanvasTexture(c))
      tex.colorSpace = THREE.SRGBColorSpace
      tex.anisotropy = 8
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(plaqueW, plaqueH),
        new THREE.MeshBasicMaterial({ map: tex }),
      )
      const col = twoCols ? Math.floor(idx / rowsPerCol) : 0
      const row = twoCols ? (idx % rowsPerCol) : idx
      const zPos = twoCols ? (colZs[col] ?? -6.7) : -5.5
      mesh.position.set(W / 2 - 0.02, 2.58 - row * rowStep, zPos)
      mesh.rotation.y = -Math.PI / 2
      root.add(mesh)
      chapterPlaques.push({ ch, canvas: c, ctx, tex, idx })
      interactables.push({
        mesh,
        kind: 'viewing-chapter',
        id: `${film.id}:ch:${idx}`,
        title: `Jump to ${ch.title} (${ch.startLabel})`,
        maxDist: 9.5,
        focus: { x: 0, z: -5.4, yaw: 0, pitch: 0.06 },
        onSelect: () => seekTo(ch.start, { autoPlay: false }),
      })
    })
  }

  // Mount BOTH `prevRoom` (`← Encounter` at x = -2.05) and `nextRoom` (`One a Day →` at x = +2.05)
  // on the South rear wall (`z = -0.04`) so the North projection screen wall stays 100% dark!
  const doorways = addRoomDoorways(root, {
    prevRoom,
    nextRoom,
    bothOnFrontWall: true,
    width: W,
    depth: D,
    height: H,
    wallZFront: -0.04,
    frontX: prevRoom && nextRoom ? -2.05 : undefined,
    backX: prevRoom && nextRoom ? 2.05 : undefined,
    interactables,
    skin,
    scope,
  })

  const placeConfig = {
    title: placeDef.title || 'Viewing Room',
    eye: 1.6,
    pace: 1.15,
    start: { x: 0, z: -2.65, yaw: 0 },
    ground: {
      rect: [-W / 2 + 0.55, -D + 1.35, W / 2 - 0.55, -0.55],
      blocks: [[-1.8, -5.02, 1.8, -4.18]],
    },
    walk: [
      { x: 0, z: -2.65, yaw: 0, hold: 4.5 },
      { x: 0, z: -5.6, yaw: 0, pitch: 0.06, hold: 8 },
    ],
    light: '#0f1014',
    grade: 'contrast(1.03)',
    bg: 0x0d0e12,
    ink: 0xf2f2f0,
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (videoEl) {
      try { videoEl.pause() } catch { /* noop */ }
      videoEl.replaceChildren()
      videoEl.removeAttribute('src')
      videoEl.load()
      videoEl.remove()
      videoEl = null
    }
    scope.dispose()
  }

  return {
    root,
    placeConfig,
    interactables,
    doorways,
    contributors: [],
    updateForDate: () => {},
    setThreadsVisible: () => {},
    togglePlay,
    seekTo,
    setCaptions,
    setQuality,
    getState: () => ({
      film,
      films,
      activeFilmIdx,
      paused: videoEl ? videoEl.paused : true,
      currentTime: videoEl ? videoEl.currentTime : 0,
      duration: videoEl && Number.isFinite(videoEl.duration) ? videoEl.duration : (film?.runtimeSeconds ?? 0),
      captionsOn,
      useLightVideo,
      activeChapterIdx,
    }),
    pause: () => { if (videoEl && !videoEl.paused) { videoEl.pause(); emitState() } },
    dispose,
  }
}
