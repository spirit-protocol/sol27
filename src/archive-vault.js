// ARCHIVE HALL (Walkable 3D Index Into All Generated Outputs & Prompts).
// Spatially situates the agent's broader generated archive (Studio, Chat, Early Archive, Manifestos)
// in strict chronological order (oldest near entrance → newest at the far end):
//   - Left Wall: Prompted generations by month (Studio/Chat in Studio Preview; Illustrated
//     Manifestos & Prompts when only manifesto prompts are in the public archive)
//   - Right Wall: Full chronological monthly archive bays across all eras (real sample + count)
//   - Clicking any image or monthly bay opens the searchable Studio Archive [V]
//     filtered directly to that exact image or month.
import * as THREE from 'three'
import { formatDateHuman } from './record-store.js'
import { addRoomDoorways } from './room-doorways.js'
import {
  buildRoomShell,
  createRoomScope,
  fitCanvasLine,
  loadFramedImageMaterial,
  makeCanvasTexture,
  makeTiledFloorTexture,
  wrapCanvasText,
} from './room-kit.js'

function makePromptPlaque(sample, monthCount, skin, accent, scope) {
  return makeCanvasTexture(640, 320, (ctx, w, h) => {
    ctx.fillStyle = '#111318'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = accent
    ctx.lineWidth = 3
    ctx.strokeRect(8, 8, w - 16, h - 16)

    ctx.save()
    ctx.beginPath()
    ctx.rect(16, 16, w - 32, h - 32)
    ctx.clip()

    const maxW = w - 48
    ctx.fillStyle = accent
    ctx.font = `bold 15px ${skin.fontMono}`
    const meta = [formatDateHuman(sample.date), (sample.era ?? sample.class ?? '').toUpperCase(), sample.style || sample.engine || '']
      .filter(Boolean)
      .join(' · ')
    ctx.fillText(fitCanvasLine(ctx, meta, maxW), 24, 42)

    ctx.fillStyle = '#e8e8e4'
    ctx.font = `20px ${skin.fontBody}`
    wrapCanvasText(
      ctx,
      sample.prompt || sample.description || 'Studio output — prompt not in public archive.',
      24,
      82,
      maxW,
      28,
      6,
    )

    ctx.fillStyle = '#8e9299'
    ctx.font = `14px ${skin.fontMono}`
    const monthPart = String(sample.date ?? '').slice(0, 7)
    const footer = monthCount > 0
      ? `Click to read prompt · ${monthCount.toLocaleString()} public in ${formatDateHuman(monthPart)}`
      : `Click to inspect in Studio Archive · ${formatDateHuman(monthPart)}`
    ctx.fillText(fitCanvasLine(ctx, footer, maxW), 24, h - 24)
    ctx.restore()
  }, scope)
}

function makeMonthPlaque(m, skin, accent, scope, early) {
  return makeCanvasTexture(640, 300, (ctx, w, h) => {
    ctx.fillStyle = '#14161b'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = accent
    ctx.lineWidth = 3
    ctx.strokeRect(8, 8, w - 16, h - 16)

    ctx.save()
    ctx.beginPath()
    ctx.rect(16, 16, w - 32, h - 32)
    ctx.clip()

    const maxW = w - 52
    ctx.fillStyle = accent
    ctx.font = `bold 18px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, formatDateHuman(m.month), maxW), 26, 46)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `bold 36px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, `${m.total.toLocaleString()} Images`, maxW), 26, 102)

    ctx.fillStyle = '#b4b8c0'
    ctx.font = `17px ${skin.fontMono}`
    const breakdown = [
      m[early.id] ? `${early.label} ${m[early.id].toLocaleString()}` : '',
      m.studio ? `Studio ${m.studio.toLocaleString()}` : '',
      m.chat ? `Chat ${m.chat.toLocaleString()}` : '',
      m.manifesto ? `Manifesto ${m.manifesto}` : '',
    ].filter(Boolean).join(' · ')
    ctx.fillText(fitCanvasLine(ctx, breakdown, maxW), 26, 154)

    ctx.fillStyle = m.withPrompt ? '#8fd4c8' : '#9aa0aa'
    ctx.font = `16px ${skin.fontMono}`
    const promptNote = m.withPrompt
      ? `${m.withPrompt.toLocaleString()} with preserved prompts`
      : (m[early.id] && !m.studio && !m.chat
        ? early.label + ' · Studio outputs'
        : 'Studio output — prompt not in public archive.')
    ctx.fillText(fitCanvasLine(ctx, promptNote, maxW), 26, 204)

    ctx.fillStyle = accent
    ctx.font = `14px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `Click to browse ${formatDateHuman(m.month)} in Studio Archive`, maxW), 26, h - 24)
    ctx.restore()
  }, scope)
}

function makePlaceholderTex(label, skin, scope) {
  return makeCanvasTexture(384, 384, (ctx, w, h) => {
    ctx.fillStyle = '#181a20'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#313540'
    ctx.lineWidth = 3
    ctx.strokeRect(10, 10, w - 20, h - 20)
    ctx.fillStyle = '#8e9299'
    ctx.font = `16px ${skin.fontMono}`
    ctx.textAlign = 'center'
    ctx.fillText(fitCanvasLine(ctx, label, w - 48), w / 2, h / 2)
    ctx.textAlign = 'left'
  }, scope)
}

// Distance along the aisle, independent of which side the visitor faces.
// Keep the existing date tile on distant bays. Load each picture at most once.
export function archiveApproach() {
  const pending = new Map()
  return {
    defer(z, load, distance = 3) { pending.set(load, {z, distance}) },
    visit(z) {
      if (!Number.isFinite(z)) return
      for (const [load, bay] of pending) {
        if (Math.abs(bay.z - z) > bay.distance) continue
        pending.delete(load)
        load()
      }
    },
    clear() { pending.clear() },
  }
}

export function buildArchiveVault(store, placeDef, genSummary, opts = {}) {
  const prevRoom = opts?.prevRoom ?? placeDef?._doorways?.prevRoom ?? null
  const nextRoom = opts?.nextRoom ?? placeDef?._doorways?.nextRoom ?? null

  const early = genSummary?.earlyEra ?? {id:'early',label:'Early Archive'}
  const rec = store.raw
  const skin = rec.skin
  const pal = skin.room
  const scope = createRoomScope()
  const approach = archiveApproach()
  scope.onDispose(approach.clear)
  // Include bays just inside the forward field of view as well as the ones at the shoulder.
  const nearby = z => ({ defer: load => approach.defer(z, load, 6.8) })

  const months = genSummary?.months ?? []
  const showMonths = placeDef.monthlyWall !== false
  const promptedMonths = showMonths ? months.filter((m) => m.promptedSamples?.length > 0) : []

  // Left wall: prompted Studio & Chat bays when present, else public illustrated manifestos & prompts
  const leftBays = []
  for (const m of promptedMonths) {
    for (const s of m.promptedSamples.slice(0, 2)) {
      leftBays.push({ month: m, sample: s, isTextFallback: false })
    }
  }

  if (leftBays.length === 0) {
    const illustratedManifestos = (rec.texts ?? [])
      .filter((t) => t.kind === 'manifesto' && (t.thumbUrl || t.image))
      .sort((a, b) => String(a.publishedDate ?? '').localeCompare(String(b.publishedDate ?? '')))
    const byMonth = new Map()
    for (const t of illustratedManifestos) {
      const mk = String(t.publishedDate ?? '').slice(0, 7)
      if (!mk) continue
      if (!byMonth.has(mk)) byMonth.set(mk, [])
      byMonth.get(mk).push(t)
    }
    for (const [mk, list] of byMonth.entries()) {
      for (const t of list.slice(0, 2)) {
        leftBays.push({
          month: { month: mk, withPrompt: list.filter((x) => Boolean(x.imagePrompt)).length },
          sample: {
            id: t.id,
            date: t.publishedDate,
            era: 'manifesto',
            thumbUrl: t.thumbUrl ?? t.image,
            imgUrl: t.image ?? t.thumbUrl,
            prompt: t.imagePrompt || t.excerpt || '',
          },
          isTextFallback: true,
        })
      }
    }
  }

  const hasStudioChatPrompts = leftBays.some(({ sample }) => {
    const cls = String(sample?.era ?? sample?.class ?? '').toLowerCase()
    return cls === 'studio' || cls === 'chat'
  })

  // Right wall: every month across the entire archive
  const rightBays = showMonths ? months.filter((m) => m.samples?.length > 0) : []

  const slots = Math.max(leftBays.length, rightBays.length, 6)
  const W = placeDef.geometry?.width ?? 6.8
  const bayStep = 1.92
  const D = Math.max(15.0, 4.6 + slots * bayStep)
  const H = placeDef.geometry?.height ?? 3.4

  const root = new THREE.Group()
  root.name = `archive-vault:${placeDef.id}`
  const interactables = []
  const datedMeshes = []

  root.add(new THREE.AmbientLight(0xf6f7fa, 0.82))
  const sun = new THREE.DirectionalLight(0xfffaf0, 0.52)
  sun.position.set(1.2, H + 2, -D * 0.35)
  root.add(sun)

  const floorTex = makeTiledFloorTexture(pal.floor, 'rgba(255,255,255,0.06)', W, D, scope)
  buildRoomShell(root, {
    width: W,
    depth: D,
    height: H,
    wallMat: new THREE.MeshStandardMaterial({ color: pal.wall, roughness: 0.9 }),
    floorMat: new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.72, metalness: 0.08 }),
    ceilingColor: pal.ceiling,
    ceilingRoughness: 0.95,
  })

  const stripMat = new THREE.MeshBasicMaterial({ color: 0xfdfcf8 })
  for (let z = -2.0; z > -D + 1.2; z -= 2.8) {
    const s = new THREE.Mesh(new THREE.PlaneGeometry(0.55, 1.7), stripMat)
    s.rotation.x = Math.PI / 2
    s.position.set(0, H - 0.01, z)
    root.add(s)
  }

  // Far-wall title & honest public-scope wall legend
  const bannerLegend = !showMonths ? 'ILLUSTRATED MANIFESTOS' : hasStudioChatPrompts
    ? 'LEFT: STUDIO & CHAT WITH PROMPTS · RIGHT: CHRONOLOGICAL STUDIO ARCHIVE'
    : 'LEFT: ILLUSTRATED MANIFESTOS & PROMPTS · RIGHT: CHRONOLOGICAL STUDIO ARCHIVE'
  const bannerTex = makeCanvasTexture(1080, 220, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#15161a'
    ctx.font = `bold 44px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, placeDef.title, w - 64), w / 2, 92)
    ctx.fillStyle = '#535862'
    ctx.font = `18px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, bannerLegend, w - 64), w / 2, 148)
    ctx.textAlign = 'left'
  }, scope)
  const bannerW = nextRoom ? 3.2 : 4.8
  const bannerH = nextRoom ? 0.52 : 1.1
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(bannerW, bannerH),
    new THREE.MeshBasicMaterial({ map: bannerTex, transparent: true }),
  )
  banner.position.set(0, nextRoom ? Math.max(3.0, H - 0.30) : 2.25, -D + 0.05)
  root.add(banner)

  // Compact central Archive Plinth inclined gently toward entrance (center-aligned like One a Day)
  const tableZ = -3.4
  const pedestalMat = new THREE.MeshStandardMaterial({ color: 0x16181d, roughness: 0.6 })
  const pedestal = new THREE.Mesh(new THREE.BoxGeometry(1.56, 0.86, 0.94), pedestalMat)
  pedestal.position.set(0, 0.38, tableZ)
  root.add(pedestal)

  const tableCradle = new THREE.Mesh(new THREE.BoxGeometry(1.50, 0.03, 0.86), pedestalMat)
  tableCradle.position.set(0, 0.86, tableZ)
  tableCradle.rotation.x = 0.16
  root.add(tableCradle)

  const totalImgs = genSummary?.total ?? 0
  const totalPrompts = genSummary?.withPrompt ?? 0
  const eras = genSummary?.eraCounts ?? {}
  const mods = genSummary?.modalities ?? {}
  const asOfDate = formatDateHuman(String(rec.generatedAt ?? '').slice(0, 10))
  const plinthTex = makeCanvasTexture(780, 440, (ctx, w, h) => {
    ctx.fillStyle = '#0e1014'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = '#8fd4c8'
    ctx.lineWidth = 3
    ctx.strokeRect(12, 12, w - 24, h - 24)

    ctx.save()
    ctx.beginPath()
    ctx.rect(22, 22, w - 44, h - 44)
    ctx.clip()

    const maxW = w - 64
    ctx.textAlign = 'center'
    ctx.fillStyle = '#8fd4c8'
    ctx.font = `bold 18px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `STUDIO ARCHIVE · AS OF ${asOfDate.toUpperCase()}`, maxW), w / 2, 68)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `bold 36px ${skin.fontDisplay}`
    ctx.fillText(
      fitCanvasLine(ctx, `${totalImgs.toLocaleString()} Images · ${(mods.motionTotal ?? 0)} Films & Motion`, maxW),
      w / 2,
      138,
    )

    ctx.fillStyle = '#8fd4c8'
    ctx.font = `bold 18px ${skin.fontMono}`
    ctx.fillText(
      fitCanvasLine(ctx, `${totalPrompts.toLocaleString()} Public Prompts · ${(mods.xPosts ?? 0).toLocaleString()} X Posts · ${mods.igPosts ?? 0} IG`, maxW),
      w / 2,
      198,
    )

    ctx.fillStyle = '#b9bec7'
    ctx.font = `16px ${skin.fontMono}`
    ctx.fillText(
      fitCanvasLine(
        ctx,
        `Studio ${(eras.studio ?? 0).toLocaleString()} · Chat ${(eras.chat ?? 0).toLocaleString()} · ${early.label} ${(eras[early.id] ?? 0).toLocaleString()} · Manifesto ${eras.manifesto ?? 0}`,
        maxW,
      ),
      w / 2,
      258,
    )

    ctx.fillStyle = '#9aa0aa'
    ctx.font = `17px ${skin.fontBody}`
    ctx.fillText(fitCanvasLine(ctx, showMonths ? 'Click any bay to explore prompts and monthly contact sheets.' : 'Click any picture to open its text.', maxW), w / 2, 326)
    ctx.fillText(fitCanvasLine(ctx, 'Press [V] anytime to browse Images, Films & Motion, and Dispatches.', maxW), w / 2, 368)
    ctx.textAlign = 'left'
    ctx.restore()
  }, scope)

  const tableTop = new THREE.Mesh(
    new THREE.PlaneGeometry(1.46, 0.82),
    new THREE.MeshBasicMaterial({ map: plinthTex, toneMapped: false }),
  )
  tableTop.rotation.x = -Math.PI / 2 + 0.16
  tableTop.position.set(0, 0.88, tableZ)
  root.add(tableTop)
  interactables.push({
    mesh: tableTop,
    kind: 'archive-query',
    id: 'all',
    archiveFilter: { era: 'all', month: '', sample: null },
    title: 'Open Studio Archive',
    sub: `${totalImgs.toLocaleString()} images · ${totalPrompts.toLocaleString()} prompts`,
  })

  // Left Wall: Prompted bays (or calm architectural fallback plaque when zero prompted bays exist)
  if (leftBays.length > 0) {
    leftBays.forEach(({ month: m, sample, isTextFallback }, idx) => {
      const z = -2.4 - idx * ((D - 4.4) / Math.max(leftBays.length, 1))
      const x = -W / 2 + 0.06
      const g = new THREE.Group()
      g.position.set(x, 1.56, z)
      g.rotation.y = Math.PI / 2

      const imgW = 1.24
      const imgH = 1.18
      const frame = new THREE.Mesh(
        new THREE.BoxGeometry(imgW + 0.06, imgH + 0.06, 0.05),
        new THREE.MeshStandardMaterial({ color: 0x15171c, roughness: 0.6 }),
      )
      frame.position.set(0, 0.34, 0)
      const face = new THREE.Mesh(
        new THREE.PlaneGeometry(imgW, imgH),
        loadFramedImageMaterial(sample.thumbUrl ?? sample.imgUrl, makePlaceholderTex(sample.date, skin, scope), imgW, imgH, scope, nearby(z)),
      )
      face.position.set(0, 0.34, 0.03)
      const plaque = new THREE.Mesh(
        new THREE.PlaneGeometry(1.36, 0.68),
        new THREE.MeshBasicMaterial({ map: makePromptPlaque(sample, m.withPrompt ?? 0, skin, pal.thread, scope), toneMapped: false }),
      )
      plaque.position.set(0, -0.66, 0.025)
      g.add(frame, face, plaque)
      root.add(g)

      if (isTextFallback) {
        interactables.push(
          { mesh: face, kind: 'text', id: sample.id, title: `${sample.date} · Manifesto`, sub: 'Illustrated manifesto & prompt' },
          { mesh: plaque, kind: 'text', id: sample.id, title: `Prompt · ${sample.date}`, sub: 'Read manifesto & verbatim image prompt' },
        )
      } else {
        const sampleClass = String(sample.era ?? sample.class ?? '').toLowerCase()
        const filterEra = sampleClass === 'manifesto' ? 'manifesto' : (hasStudioChatPrompts ? 'studio-chat' : 'all')
        const filter = { era: filterEra, month: m.month, sample }
        interactables.push(
          { mesh: face, kind: 'archive-query', id: sample.id, archiveFilter: filter, title: `${sample.date} · ${(sample.era ?? sample.class ?? 'ARCHIVE').toUpperCase()}`, sub: (sample.prompt ?? '').slice(0, 52) },
          { mesh: plaque, kind: 'archive-query', id: sample.id, archiveFilter: filter, title: `Prompt · ${sample.date}`, sub: `Browse ${(m.withPrompt ?? 0).toLocaleString()} prompted in ${m.month}` },
        )
      }
      datedMeshes.push({ group: g, sinceDate: sample.date })
    })
  } else {
    const emptyLeftTex = makeCanvasTexture(768, 420, (ctx, w, h) => {
      ctx.fillStyle = '#12141a'
      ctx.fillRect(0, 0, w, h)
      ctx.strokeStyle = pal.thread
      ctx.lineWidth = 3
      ctx.strokeRect(12, 12, w - 24, h - 24)
      ctx.fillStyle = pal.thread
      ctx.font = `bold 17px ${skin.fontMono}`
      ctx.fillText('ILLUSTRATED MANIFESTOS & PROMPTS', 36, 62)
      ctx.fillStyle = '#f4f4f2'
      ctx.font = `bold 30px ${skin.fontDisplay}`
      wrapCanvasText(ctx, 'Public Manifesto Prompts & Monthly Contact Sheets', 36, 118, w - 72, 38, 2)
      ctx.fillStyle = '#b4b8c0'
      ctx.font = `21px ${skin.fontBody}`
      wrapCanvasText(
        ctx,
        showMonths ? 'Studio output — prompt not in public archive. Browse monthly visual contact sheets along the opposite wall or open Studio Archive [V].' : 'Open Studio Archive [V].',
        36,
        214,
        w - 72,
        32,
        4,
      )
    }, scope)
    const emptyNote = new THREE.Mesh(
      new THREE.PlaneGeometry(2.1, 1.15),
      new THREE.MeshBasicMaterial({ map: emptyLeftTex, toneMapped: false }),
    )
    emptyNote.position.set(-W / 2 + 0.04, 1.58, -5.2)
    emptyNote.rotation.y = Math.PI / 2
    root.add(emptyNote)
    interactables.push({
      mesh: emptyNote,
      kind: 'archive-query',
      id: 'all-left',
      archiveFilter: { era: 'all', month: '', sample: null },
      title: 'Open Studio Archive',
      sub: 'Browse public visual outputs & manifestos',
    })
  }

  // Right Wall: Chronological Monthly Archive Monoliths across all eras (Early Archive + Studio + Chat + Manifesto)
  rightBays.forEach((m, idx) => {
    const z = -2.4 - idx * ((D - 4.4) / Math.max(rightBays.length, 1))
    const x = W / 2 - 0.06
    const g = new THREE.Group()
    g.position.set(x, 1.56, z)
    g.rotation.y = -Math.PI / 2

    const s0 = m.samples[0]
    const s1 = m.samples[1] ?? s0
    const imgW = 0.66
    const imgH = 0.86
    const f0 = new THREE.Mesh(
      new THREE.PlaneGeometry(imgW, imgH),
      loadFramedImageMaterial(s0?.thumbUrl ?? s0?.imgUrl, makePlaceholderTex(m.month, skin, scope), imgW, imgH, scope, nearby(z)),
    )
    f0.position.set(-0.36, 0.44, 0.025)
    const f1 = new THREE.Mesh(
      new THREE.PlaneGeometry(imgW, imgH),
      loadFramedImageMaterial(s1?.thumbUrl ?? s1?.imgUrl, makePlaceholderTex(m.month, skin, scope), imgW, imgH, scope, nearby(z)),
    )
    f1.position.set(0.36, 0.44, 0.025)
    const accent = m.withPrompt > 0 ? pal.plan : '#b0a695'
    const plaque = new THREE.Mesh(
      new THREE.PlaneGeometry(1.38, 0.66),
      new THREE.MeshBasicMaterial({ map: makeMonthPlaque(m, skin, accent, scope, early), toneMapped: false }),
    )
    plaque.position.set(0, -0.44, 0.025)
    g.add(f0, f1, plaque)
    root.add(g)

    const filter = { era: 'all', month: m.month, sample: null }
    const monthLabel = formatDateHuman(m.month)
    interactables.push(
      { mesh: f0, kind: 'archive-query', id: `month-${m.month}`, archiveFilter: filter, title: `${monthLabel} (${m.total.toLocaleString()} images)`, sub: 'Open month in Studio Archive' },
      { mesh: f1, kind: 'archive-query', id: `month-${m.month}`, archiveFilter: filter, title: `${monthLabel} (${m.total.toLocaleString()} images)`, sub: 'Open month in Studio Archive' },
      { mesh: plaque, kind: 'archive-query', id: `month-${m.month}`, archiveFilter: filter, title: `${monthLabel} (${m.total.toLocaleString()} images)`, sub: m.withPrompt ? `${m.withPrompt.toLocaleString()} preserved prompts` : 'Studio outputs' },
    )
    datedMeshes.push({ group: g, sinceDate: `${m.month}-01` })
  })

  function updateForDate(isoDate) {
    for (const dm of datedMeshes) {
      const visible = (dm.sinceDate ?? '') <= isoDate
      dm.group.traverse((o) => {
        if (o.isMesh && o.material) {
          o.material.transparent = !visible
          o.material.opacity = visible ? 1 : 0.16
        }
      })
    }
  }

  // Architectural room-to-room doorways
  const doorways = addRoomDoorways(root, {
    prevRoom,
    nextRoom,
    width: W,
    depth: D,
    height: H,
    wallZBack: -D + 0.04,
    wallZFront: -0.04,
    doorHeightMax: 2.38,
    interactables,
    skin,
    scope,
  })

  const D2 = Math.PI / 180
  const startZ = prevRoom ? -1.18 : -1.05
  const placeConfig = {
    title: placeDef.title,
    eye: 1.6,
    pace: 1.6,
    start: { x: 0, z: startZ, yaw: 0 },
    ground: {
      rect: [-W / 2 + 0.55, -D + 0.68, W / 2 - 0.55, -0.55],
      blocks: [[-1.0, tableZ - 0.70, 1.0, tableZ + 0.70]],
    },
    walk: [
      { x: 0, z: startZ, yaw: 0, hold: 2.5 },
      { x: -1.2, z: -5.6, yaw: 48 * D2, hold: 3 },
      { x: 1.2, z: -10.0, yaw: -48 * D2, hold: 3 },
      { x: 0, z: -Math.min(D - 2.6, 18), yaw: 0, hold: 4 },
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
    setThreadsVisible() {},
    tick(dt, z) { approach.visit(z) },
    dispose: () => scope.dispose(),
    placeConfig,
  }
}
