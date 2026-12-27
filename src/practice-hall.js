// WRITING HALL (Agent-Generated Writing in Pure Chronological Time).
// Spatially situates a cultural agent's dated writing — manifestos/daily entries, essays,
// and publications — in strict date order (oldest at entrance → newest at the far end),
// with ZERO subjective anchor/featured plates.
// Plinth states "I wrote these — <Name>" only when every text in the hall is authored by the agent,
// and carries the exact snapshot date of the record copy.
import * as THREE from 'three'
import { addRoomDoorways } from './room-doorways.js'
import {
  buildRoomShell,
  createRoomScope,
  fitCanvasLine,
  loadFramedImageMaterial,
  makeCanvasTexture,
  makeTiledFloorTexture,
  makeWireBorder,
  wrapCanvasText,
} from './room-kit.js'
import { TEXT_ROOMS, textKindLabel, textsForPlace } from './text-rooms.js'

function cleanPracticeExcerpt(raw, title = '') {
  let s = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(https?:\/\/\S*$/gi, '$1')
    .replace(/\[([^\]]+)\]\(\s*$/g, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/([a-z]\.)([A-Z])/g, '$1 $2')
    .replace(/([a-z][!?])([A-Z])/g, '$1 $2')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    .replace(/(^|\s)>\s+/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (cleanTitle.length >= 3 && s.length > cleanTitle.length) {
    const norm = (v) => v.toLowerCase().replace(/[‘’'“”"]/g, "'")
    const nt = norm(cleanTitle)
    // Strip duplicated leading title including glued missing-newline cases (e.g. "TitleTitle body")
    for (let pass = 0; pass < 2; pass++) {
      if (norm(s).startsWith(nt)) {
        const rest = s.slice(cleanTitle.length).replace(/^[\s:—–\-·|/]+/, '').trim()
        if (rest.length > 0) s = rest
      } else {
        break
      }
    }
  }
  return s
}

function steleKindLabel(txt) {
  if (txt?.subkind === 'correspondence') return 'LETTER'
  if (txt?.kind === 'forecast-issue') return 'FORECAST ISSUE'
  const roomKind = textKindLabel(txt)
  if (roomKind) return roomKind.toUpperCase()
  return String(txt?.kind ?? 'TEXT').toUpperCase()
}

function makeTextStele(txt, skin, accentColor, scope) {
  const cleanBody = cleanPracticeExcerpt(txt.excerpt ?? txt.summary ?? '', txt.title ?? '')
  const rawSub = String(txt.subtitle ?? '').trim()
  const showSub = Boolean(rawSub) && !/^(?:https?:\/\/|\/p\/)/i.test(rawSub)

  return makeCanvasTexture(640, 820, (ctx, w, h) => {
    ctx.fillStyle = '#101216'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = accentColor
    ctx.lineWidth = 4
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.fillStyle = accentColor
    ctx.fillRect(14, 14, w - 28, 10)

    ctx.save()
    ctx.beginPath()
    ctx.rect(22, 22, w - 44, h - 44)
    ctx.clip()

    const maxW = w - 76
    ctx.fillStyle = accentColor
    ctx.font = `bold 16px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `${steleKindLabel(txt)} · ${txt.dateLabel ?? txt.publishedDate ?? ''}`, maxW), 38, 62)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `bold 28px ${skin.fontDisplay}`
    wrapCanvasText(ctx, txt.title, 38, 114, maxW, 36, 3)

    if (showSub) {
      ctx.fillStyle = '#8e9299'
      ctx.font = `16px ${skin.fontMono}`
      ctx.fillText(fitCanvasLine(ctx, rawSub, maxW), 38, 228)
    }

    ctx.strokeStyle = '#2a2d35'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(38, 254)
    ctx.lineTo(w - 38, 254)
    ctx.stroke()

    ctx.fillStyle = '#e6e5e0'
    ctx.font = `22px ${skin.fontBody}`
    wrapCanvasText(ctx, cleanBody, 38, 300, maxW, 32, 13)

    ctx.fillStyle = accentColor
    ctx.font = `15px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, 'CLICK TO READ FULL TEXT', maxW), 38, h - 38)
    ctx.restore()
  }, scope)
}

function makeForecastIssuesMonolith(issues, skin, accentColor, scope) {
  return makeCanvasTexture(640, 860, (ctx, w, h) => {
    ctx.fillStyle = '#14161c'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = accentColor
    ctx.lineWidth = 4
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.fillStyle = accentColor
    ctx.fillRect(14, 14, w - 28, 14)

    ctx.save()
    ctx.beginPath()
    ctx.rect(22, 22, w - 44, h - 44)
    ctx.clip()

    const maxW = w - 76
    ctx.fillStyle = accentColor
    ctx.font = `bold 18px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, 'FORECAST ISSUES', maxW), 38, 68)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `bold 38px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, `${issues.length} ${issues.length === 1 ? 'ISSUE' : 'ISSUES'}`, maxW), 38, 126)

    const dates = issues.map((i) => i.publishedDate ?? i.date ?? '').filter(Boolean).sort()
    const rangeLabel = dates.length > 1 ? `${dates[0]}  →  ${dates.at(-1)}` : (dates[0] ?? 'Published issues')
    ctx.fillStyle = '#8e9299'
    ctx.font = `16px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, rangeLabel, maxW), 38, 168)

    ctx.strokeStyle = '#2c3038'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(38, 196)
    ctx.lineTo(w - 38, 196)
    ctx.stroke()

    let y = 238
    const shown = issues.slice(0, 12)
    for (const iss of shown) {
      const d = String(iss.publishedDate ?? iss.date ?? '').slice(0, 10)
      ctx.fillStyle = accentColor
      ctx.font = `14px ${skin.fontMono}`
      ctx.fillText(fitCanvasLine(ctx, d || 'ISSUE', 98), 38, y)
      ctx.fillStyle = '#e9e8e3'
      ctx.font = `18px ${skin.fontBody}`
      ctx.fillText(fitCanvasLine(ctx, iss.title ?? iss.id ?? '', w - 38 - 146), 146, y)
      y += 42
    }
    if (issues.length > shown.length) {
      ctx.fillStyle = '#9aa0aa'
      ctx.font = `15px ${skin.fontMono}`
      ctx.fillText(fitCanvasLine(ctx, `+ ${issues.length - shown.length} more Forecast Issues`, maxW), 38, y + 10)
    }
    ctx.fillStyle = accentColor
    ctx.font = `15px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, 'CLICK TO READ FORECAST ISSUES', maxW), 38, h - 38)
    ctx.restore()
  }, scope)
}

function makeMonthMonolith(monthKey, entries, skin, accentColor, scope) {
  return makeCanvasTexture(640, 860, (ctx, w, h) => {
    ctx.fillStyle = '#15171c'
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = accentColor
    ctx.lineWidth = 4
    ctx.strokeRect(14, 14, w - 28, h - 28)
    ctx.fillStyle = accentColor
    ctx.fillRect(14, 14, w - 28, 14)

    ctx.save()
    ctx.beginPath()
    ctx.rect(22, 22, w - 44, h - 44)
    ctx.clip()

    const maxW = w - 76
    ctx.fillStyle = accentColor
    ctx.font = `bold 18px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, monthKey, maxW), 38, 68)

    ctx.fillStyle = '#f4f4f2'
    ctx.font = `bold 42px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, `${entries.length} ENTRIES`, maxW), 38, 130)

    ctx.fillStyle = '#8e9299'
    ctx.font = `16px ${skin.fontMono}`
    const first = entries[0]?.publishedDate ?? monthKey
    const last = entries.at(-1)?.publishedDate ?? monthKey
    ctx.fillText(fitCanvasLine(ctx, `${first}  →  ${last}`, maxW), 38, 172)

    ctx.strokeStyle = '#2c3038'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(38, 200)
    ctx.lineTo(w - 38, 200)
    ctx.stroke()

    let y = 242
    const step = Math.max(1, Math.floor(entries.length / 12))
    let shown = 0
    for (let i = 0; i < entries.length && shown < 12; i += step) {
      const e = entries[i]
      ctx.fillStyle = '#8fd4c8'
      ctx.font = `15px ${skin.fontMono}`
      ctx.fillText(fitCanvasLine(ctx, String(e.publishedDate ?? '').slice(5), 68), 38, y)
      ctx.fillStyle = '#e9e8e3'
      ctx.font = `19px ${skin.fontBody}`
      ctx.fillText(fitCanvasLine(ctx, e.title ?? '', w - 38 - 116), 116, y)
      y += 42
      shown++
    }
    if (entries.length > shown) {
      ctx.fillStyle = '#9aa0aa'
      ctx.font = `15px ${skin.fontMono}`
      ctx.fillText(fitCanvasLine(ctx, `+ ${entries.length - shown} more inside Month Reader`, maxW), 38, y + 12)
    }
    ctx.fillStyle = accentColor
    ctx.font = `15px ${skin.fontMono}`
    ctx.fillText(fitCanvasLine(ctx, `CLICK TO READ ALL ${entries.length} ENTRIES IN ${monthKey}`, maxW), 38, h - 38)
    ctx.restore()
  }, scope)
}

export function buildPracticeHall(store, placeDef, opts = {}) {
  const prevRoom = opts?.prevRoom ?? placeDef?._doorways?.prevRoom ?? null
  const nextRoom = opts?.nextRoom ?? placeDef?._doorways?.nextRoom ?? null

  const rec = store.raw
  const skin = rec.skin
  const pal = skin.room
  const scope = createRoomScope()
  // Only this hall's entries: the Writing hall, or a hall for datasets / specifications / audio logs.
  const primaryTexts = textsForPlace(rec, placeDef)
  const hallRoom = placeDef?.textModality ? TEXT_ROOMS[placeDef.textModality] ?? null : null
  const manifestos = primaryTexts
    .filter((t) => t.kind === 'manifesto')
    .sort((a, b) => a.publishedDate.localeCompare(b.publishedDate))
  const essaysAndPubs = primaryTexts
    .filter((t) => t.kind !== 'manifesto')
    .sort((a, b) => a.publishedDate.localeCompare(b.publishedDate))

  const allAuthoredByAgent =
    primaryTexts.length > 0 && primaryTexts.every((t) => t.authorPersonId === rec.agent.id)

  // Group manifestos strictly chronologically by month (oldest at entrance -> newest at far end, zero anchor plates)
  const monthsMap = new Map()
  for (const m of manifestos) {
    const mk = (m.publishedDate ?? 'undated').slice(0, 7)
    if (!monthsMap.has(mk)) monthsMap.set(mk, [])
    monthsMap.get(mk).push(m)
  }
  const monthEntries = [...monthsMap.entries()].sort(([a], [b]) => a.localeCompare(b))

  const leftNodes = []
  if (monthEntries.length > 0) {
    for (const [mk, list] of monthEntries) {
      leftNodes.push({ type: 'month', monthKey: mk, entries: list, anchor: list[0], sinceDate: list[0].publishedDate })
    }
  } else {
    for (let i = 0; i < essaysAndPubs.length; i += 2) {
      leftNodes.push({ type: 'text', txt: essaysAndPubs[i], sinceDate: essaysAndPubs[i].publishedDate })
    }
  }

  // Right wall: strict chronological order (oldest -> newest at far end); always retain Canon Letters + Forecast Issues
  const forecastIssues = !hallRoom && Array.isArray(rec.forecastIssues)
    ? rec.forecastIssues.slice().sort((a, b) => String(a.publishedDate ?? a.date ?? '').localeCompare(String(b.publishedDate ?? b.date ?? '')))
    : []
  const letters = essaysAndPubs.filter((t) => t.subkind === 'correspondence')
  const rightRaw = monthEntries.length > 0
    ? essaysAndPubs
    : essaysAndPubs.filter((_, i) => i % 2 === 1)
  const rightNodes = []
  const maxRight = 24
  const step = rightRaw.length > maxRight ? Math.ceil(rightRaw.length / maxRight) : 1
  const includedIds = new Set()
  for (let i = 0; i < rightRaw.length && rightNodes.length < maxRight; i += step) {
    rightNodes.push({ type: 'text', txt: rightRaw[i], sinceDate: rightRaw[i].publishedDate })
    includedIds.add(rightRaw[i].id)
  }
  // Ensure all Canon Letters (subkind === 'correspondence') are displayed cleanly in the hall
  for (const letter of letters) {
    if (!includedIds.has(letter.id)) {
      rightNodes.push({ type: 'text', txt: letter, sinceDate: letter.publishedDate })
      includedIds.add(letter.id)
    }
  }
  // Ensure the newest essay/publication is always included before chronological sort
  if (rightRaw.length > 0 && !includedIds.has(rightRaw.at(-1).id)) {
    rightNodes.push({ type: 'text', txt: rightRaw.at(-1), sinceDate: rightRaw.at(-1).publishedDate })
    includedIds.add(rightRaw.at(-1).id)
  }
  // Push Forecast Issues monolith BEFORE sorting so a July–Aug 2026 monolith sits in true date order
  if (forecastIssues.length > 0) {
    const firstDate = forecastIssues[0]?.publishedDate ?? forecastIssues[0]?.date ?? ''
    const lastIssueDate = forecastIssues.at(-1)?.publishedDate ?? forecastIssues.at(-1)?.date ?? firstDate
    rightNodes.push({
      type: 'forecast-issues',
      issues: forecastIssues,
      sinceDate: firstDate,
      sortDate: lastIssueDate,
    })
  }
  rightNodes.sort((a, b) => String(a.sortDate ?? a.sinceDate ?? '').localeCompare(String(b.sortDate ?? b.sinceDate ?? '')))

  const slots = Math.max(leftNodes.length, rightNodes.length, 4)
  const W = placeDef.geometry?.width ?? 6.4
  const D = Math.max(placeDef.geometry?.depth ?? 14, 4.4 + Math.max(leftNodes.length * 2.75, slots * 1.85))
  const H = placeDef.geometry?.height ?? 3.3

  const root = new THREE.Group()
  root.name = `practice-hall:${placeDef.id}`
  const interactables = []
  const datedMeshes = []

  root.add(new THREE.AmbientLight(0xf6f7fa, 0.8))
  const sun = new THREE.DirectionalLight(0xfffaf0, 0.55)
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

  // Quiet far-wall title (lifted neatly above doorway lintel when nextRoom is present)
  const bannerTex = makeCanvasTexture(960, 220, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#15161a'
    ctx.font = `bold 44px ${skin.fontDisplay}`
    ctx.fillText(fitCanvasLine(ctx, placeDef.title, w - 80), w / 2, 92)
    if (placeDef.roomLabel) {
      ctx.fillStyle = '#535862'
      ctx.font = `20px ${skin.fontBody}`
      ctx.fillText(fitCanvasLine(ctx, placeDef.roomLabel, w - 80), w / 2, 148)
    }
    ctx.textAlign = 'left'
  }, scope)
  const bannerH = nextRoom ? 0.48 : 1.0
  const bannerW = nextRoom ? 2.6 : 4.4
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(bannerW, bannerH),
    new THREE.MeshBasicMaterial({ map: bannerTex, transparent: true }),
  )
  banner.position.set(0, nextRoom ? Math.max(2.96, H - 0.28) : 2.25, -D + 0.05)
  root.add(banner)

  // Compact central reading table inclined gently toward entrance (zero left/right clipping)
  const tableZ = -3.4
  const pedestalMat = new THREE.MeshStandardMaterial({ color: 0x16181d, roughness: 0.6 })
  const pedestal = new THREE.Mesh(new THREE.BoxGeometry(1.44, 0.86, 0.92), pedestalMat)
  pedestal.position.set(0, 0.38, tableZ)
  root.add(pedestal)

  const tableCradle = new THREE.Mesh(new THREE.BoxGeometry(1.38, 0.03, 0.84), pedestalMat)
  tableCradle.position.set(0, 0.86, tableZ)
  tableCradle.rotation.x = 0.16
  root.add(tableCradle)

  const tableMat = new THREE.MeshBasicMaterial({
    map: makeCanvasTexture(768, 458, (ctx, w, h) => {
      ctx.fillStyle = '#101216'
      ctx.fillRect(0, 0, w, h)
    }, scope),
    toneMapped: false,
  })
  const tableTop = new THREE.Mesh(new THREE.PlaneGeometry(1.34, 0.80), tableMat)
  tableTop.rotation.x = -Math.PI / 2 + 0.16
  tableTop.position.set(0, 0.88, tableZ)
  root.add(tableTop)

  // Mount Left Wall (chronological: oldest near entrance -> newest at far end)
  leftNodes.forEach((node, idx) => {
    const stepZ = Math.max(2.65, (D - 4.4) / Math.max(leftNodes.length, 1))
    const z = -2.4 - idx * stepZ
    const x = -W / 2 + 0.06
    const g = new THREE.Group()
    g.position.set(x, 1.58, z)
    g.rotation.y = Math.PI / 2

    const isMonth = node.type === 'month'
    const pw = isMonth ? 1.18 : 1.16
    const ph = isMonth ? 1.66 : 1.5
    const accent = isMonth ? pal.thread : '#b8d8d0'
    const tex = isMonth
      ? makeMonthMonolith(node.monthKey, node.entries, skin, accent, scope)
      : makeTextStele(node.txt, skin, accent, scope)

    const panel = new THREE.Mesh(new THREE.PlaneGeometry(pw, ph), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }))
    panel.position.z = 0.02
    const border = makeWireBorder(pw + 0.04, ph + 0.04, 0.03, accent)
    g.add(panel, border)

    const target = isMonth ? node.anchor : node.txt
    const imagedEntry = isMonth ? node.entries.find((e) => e.image) : (node.txt?.image ? node.txt : null)
    if (isMonth && imagedEntry?.image) {
      const iw = 1.06
      const ih = 1.32
      const imgGroup = new THREE.Group()
      imgGroup.position.set(pw / 2 + iw / 2 + 0.14, 0.06, 0.01)
      const imgFrame = new THREE.Mesh(
        new THREE.BoxGeometry(iw + 0.05, ih + 0.05, 0.04),
        new THREE.MeshStandardMaterial({ color: 0x15171c, roughness: 0.6 }),
      )
      const fallbackImg = makeCanvasTexture(384, 480, (ctx, w, h) => {
        ctx.fillStyle = '#15171c'
        ctx.fillRect(0, 0, w, h)
        ctx.fillStyle = '#8e9299'
        ctx.font = `16px ${skin.fontMono}`
        ctx.textAlign = 'center'
        ctx.fillText(fitCanvasLine(ctx, imagedEntry.publishedDate, w - 48), w / 2, h / 2)
        ctx.textAlign = 'left'
      }, scope)
      const imgFace = new THREE.Mesh(
        new THREE.PlaneGeometry(iw, ih),
        loadFramedImageMaterial(imagedEntry.thumbUrl ?? imagedEntry.image, fallbackImg, iw, ih, scope),
      )
      imgFace.position.z = 0.026
      const capTex = makeCanvasTexture(640, 136, (ctx, w, h) => {
        ctx.fillStyle = '#121318'
        ctx.fillRect(0, 0, w, h)
        ctx.strokeStyle = 'rgba(143, 212, 200, 0.34)'
        ctx.lineWidth = 2
        ctx.strokeRect(8, 8, w - 16, h - 16)

        ctx.save()
        ctx.beginPath()
        ctx.rect(22, 22, w - 44, h - 44)
        ctx.clip()
        const maxCapW = w - 56
        ctx.fillStyle = '#f2f2f0'
        ctx.font = `bold 22px ${skin.fontDisplay}`
        ctx.fillText(fitCanvasLine(ctx, imagedEntry.title ?? '', maxCapW), 28, 56)
        ctx.fillStyle = '#8fd4c8'
        ctx.font = `16px ${skin.fontMono}`
        ctx.fillText(fitCanvasLine(ctx, `${imagedEntry.dateLabel || imagedEntry.publishedDate} · MANIFESTO IMAGE`, maxCapW), 28, 96)
        ctx.restore()
      }, scope)
      const cap = new THREE.Mesh(new THREE.PlaneGeometry(iw, 0.2), new THREE.MeshBasicMaterial({ map: capTex, toneMapped: false }))
      cap.position.set(0, -ih / 2 - 0.14, 0.025)
      imgGroup.add(imgFrame, imgFace, cap)
      g.add(imgGroup)

      interactables.push({
        mesh: imgFace,
        kind: 'text',
        id: imagedEntry.id,
        item: {
          epistemicSource: 'photographed',
          epistemicNote: `Manifesto image + text (${imagedEntry.dateLabel || imagedEntry.publishedDate}, record copy dated ${String(rec.generatedAt ?? '').slice(0, 10)}).`,
          monthGroup: { monthKey: node.monthKey, ids: node.entries.map((e) => e.id), count: node.entries.length },
        },
        title: imagedEntry.title,
        sub: `${imagedEntry.dateLabel || imagedEntry.publishedDate} · Manifesto image & prompt`,
      })
    }

    root.add(g)

    interactables.push({
      mesh: panel,
      kind: 'text',
      id: target.id,
      item: {
        epistemicSource: 'plan',
        epistemicNote: isMonth
          ? `${node.entries.length} entries in ${node.monthKey} (record copy dated ${String(rec.generatedAt ?? '').slice(0, 10)}).`
          : `${target.kind} dated ${target.dateLabel || target.publishedDate}.`,
        ...(isMonth ? { monthGroup: { monthKey: node.monthKey, ids: node.entries.map((e) => e.id), count: node.entries.length } } : {}),
      },
      title: isMonth ? `${node.monthKey} (${node.entries.length} entries)` : target.title,
      sub: isMonth ? `Browse all ${node.entries.length} · ${target.title}` : `${target.dateLabel || target.publishedDate} · ${target.kind}`,
    })
    datedMeshes.push({ group: g, sinceDate: node.sinceDate })
  })

  // Mount Right Wall (chronological: oldest near entrance -> newest at far end)
  rightNodes.forEach((node, idx) => {
    const z = -2.4 - idx * 1.82
    const x = W / 2 - 0.06
    const g = new THREE.Group()
    g.position.set(x, 1.58, z)
    g.rotation.y = -Math.PI / 2

    if (node.type === 'forecast-issues') {
      const issues = node.issues
      const accent = '#d9a45b'
      const tex = makeForecastIssuesMonolith(issues, skin, accent, scope)
      const panel = new THREE.Mesh(new THREE.PlaneGeometry(1.26, 1.66), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }))
      panel.position.z = 0.02
      const border = makeWireBorder(1.3, 1.7, 0.03, accent)
      g.add(panel, border)
      root.add(g)

      const textIds = issues.map((i) => i.textId ?? i.id).filter((id) => Boolean(store.get('text', id)))
      const anchorId = textIds[0] ?? primaryTexts[0]?.id ?? null
      if (anchorId) {
        interactables.push({
          mesh: panel,
          kind: 'text',
          id: anchorId,
          item: {
            epistemicSource: 'plan',
            epistemicNote: `${issues.length} Forecast Issues.`,
            ...(textIds.length > 1 ? { monthGroup: { monthKey: 'Forecast Issues', ids: textIds, count: textIds.length } } : {}),
          },
          title: `Forecast Issues (${issues.length})`,
          sub: 'Click to read Forecast Issues',
        })
      }
      datedMeshes.push({ group: g, sinceDate: node.sinceDate })
      return
    }

    const txt = node.txt
    const isLetter = txt.subkind === 'correspondence'
    const isPub = txt.kind === 'publication'
    const accent = isLetter ? '#d9a45b' : (isPub ? pal.correction : pal.plan)
    const tex = makeTextStele(txt, skin, accent, scope)
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(1.22, 1.56), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }))
    panel.position.z = 0.02
    const border = makeWireBorder(1.26, 1.6, 0.03, accent)
    g.add(panel, border)
    root.add(g)

    const kindLabel = isLetter ? 'Letter' : txt.kind
    interactables.push({
      mesh: panel,
      kind: 'text',
      id: txt.id,
      item: {
        epistemicSource: 'plan',
        epistemicNote: `${kindLabel} dated ${txt.dateLabel || txt.publishedDate}.`,
      },
      title: txt.title,
      sub: `${txt.dateLabel || txt.publishedDate} · ${kindLabel}`,
    })
    datedMeshes.push({ group: g, sinceDate: node.sinceDate })
  })

  function updateForDate(isoDate) {
    if (scope.isDisposed()) return
    let activeManifestos = 0
    let activeEssays = 0
    let activeLetters = 0
    let activePubs = 0
    for (const t of primaryTexts) {
      if ((t.publishedDate ?? '') <= isoDate) {
        if (t.kind === 'manifesto') activeManifestos++
        else if (t.subkind === 'correspondence') activeLetters++
        else if (t.kind === 'publication') activePubs++
        else activeEssays++
      }
    }
    for (const dm of datedMeshes) {
      const visible = !dm.sinceDate || dm.sinceDate <= isoDate
      dm.group.traverse((o) => {
        if (o.isMesh && o.material) {
          o.material.transparent = !visible
          o.material.opacity = visible ? 1 : 0.14
        }
      })
    }
    const breakdownParts = [
      activeManifestos ? `${activeManifestos} MANIFESTOS` : '',
      activeEssays ? `${activeEssays} ${hallRoom ? (activeEssays === 1 ? hallRoom.singular : hallRoom.plural).toUpperCase() : 'ESSAYS'}` : '',
      activeLetters ? `${activeLetters} LETTERS` : '',
      activePubs ? `${activePubs} PUBLICATIONS` : '',
      forecastIssues.length ? `${forecastIssues.length} FORECASTS` : '',
    ].filter(Boolean)
    const copyDate = String(rec.generatedAt ?? isoDate ?? '').slice(0, 10)

    if (tableMat.map) {
      scope.untrackTexture(tableMat.map)
      tableMat.map.dispose?.()
    }
    tableMat.map = makeCanvasTexture(768, 458, (ctx, w, h) => {
      ctx.fillStyle = '#0e1014'
      ctx.fillRect(0, 0, w, h)
      ctx.strokeStyle = '#8fd4c8'
      ctx.lineWidth = 3
      ctx.strokeRect(12, 12, w - 24, h - 24)

      ctx.save()
      ctx.beginPath()
      ctx.rect(22, 22, w - 44, h - 44)
      ctx.clip()

      const maxLineW = w - 64
      ctx.textAlign = 'center'
      ctx.fillStyle = '#8fd4c8'
      ctx.font = `bold 20px ${skin.fontMono}`
      ctx.fillText(
        fitCanvasLine(ctx, allAuthoredByAgent ? `I WROTE THESE — ${rec.agent.name}` : (hallRoom ? `${hallRoom.title.toUpperCase()} IN THIS HALL` : 'WRITINGS IN THIS HALL'), maxLineW),
        w / 2,
        74,
      )
      ctx.fillStyle = '#f4f4f2'
      ctx.font = `bold 40px ${skin.fontDisplay}`
      ctx.fillText(
        fitCanvasLine(ctx, `${activeManifestos + activeEssays + activeLetters + activePubs} OF ${primaryTexts.length} ${hallRoom ? hallRoom.plural.toUpperCase() : 'TEXTS'}`, maxLineW),
        w / 2,
        152,
      )
      ctx.fillStyle = '#c9ccd2'
      ctx.font = `18px ${skin.fontMono}`
      ctx.fillText(
        fitCanvasLine(ctx, breakdownParts.slice(0, 3).join(' · ') || (hallRoom ? hallRoom.title.toUpperCase() : 'WRITINGS'), maxLineW),
        w / 2,
        226,
      )
      ctx.fillStyle = '#9aa0aa'
      ctx.font = `17px ${skin.fontMono}`
      ctx.fillText(fitCanvasLine(ctx, `UPDATED ${copyDate}`, maxLineW), w / 2, 298)
      ctx.fillStyle = '#9aa0aa'
      ctx.font = `18px ${skin.fontBody}`
      ctx.fillText(
        fitCanvasLine(ctx, 'Date order: oldest near entrance, newest at the far end.', maxLineW),
        w / 2,
        368,
      )
      ctx.textAlign = 'left'
      ctx.restore()
    }, scope)
    tableMat.needsUpdate = true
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
    doorHeightMax: 2.34,
    interactables,
    skin,
    scope,
  })

  const D2 = Math.PI / 180
  const startZ = prevRoom ? -1.18 : -1.05
  const placeConfig = {
    title: placeDef.title,
    eye: 1.6,
    pace: 1.55,
    start: { x: 0, z: startZ, yaw: 0 },
    ground: {
      rect: [-W / 2 + 0.55, -D + 0.68, W / 2 - 0.55, -0.55],
      blocks: [[-0.94, tableZ - 0.68, 0.94, tableZ + 0.68]],
    },
    walk: [
      { x: 0, z: startZ, yaw: 0, hold: 2.5 },
      { x: -1.15, z: -5.5, yaw: 52 * D2, hold: 3 },
      { x: 1.15, z: -9.5, yaw: -52 * D2, hold: 3 },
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
    tick() {},
    dispose: () => scope.dispose(),
    placeConfig,
  }
}
