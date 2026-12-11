// Universal <5ms 2D Architectural Site Plan Overlay (Map [B] — Carbon Ruling #5 & v2).
//
// Consumes the shared projectPlacesForAxis() -> computeCampusLayout() courtyard solver so every
// pavilion footprint, proportion, axis lens, and walkway matches the 3D Bird's-Eye Campus Grounds
// 1:1 with zero drift. Zero WebGL cost — switches all 5 axes instantaneously on mobile and desktop.
import {
  AXIS_META,
  availableAxes,
  computeCampusLayout,
  projectPlacesForAxis,
} from './campus-layout.js'
import { labelsFor } from './vocabulary.js'
import { TEXT_ROOMS } from './text-rooms.js'
import { esc } from './record-store.js'

function archetypeBadgeFor(p) {
  if (!p) return 'GALLERY'
  if (p.axis === 'relationship') return String(p.badge || 'COLLABORATOR').toUpperCase()
  if (p.axis === 'chronology') return String(p.badge || 'CHAPTER').toUpperCase()
  if (p.kind === 'viewing-room') return 'SCREENING'
  if (p.exhibitionRole === 'talk' || p.exhibitionKind === 'talk') return 'TALK'
  if (p.kind === 'encounter-pavilion') return 'INSTALLATION'
  // Halls and pavilions for datasets, specifications and audio logs name their own kind (never "Studio Archive").
  if (p.textModality && TEXT_ROOMS[p.textModality]) return TEXT_ROOMS[p.textModality].title.toUpperCase()
  if (p.kind === 'practice-hall' || p.kind === 'reading-room') return 'WRITINGS'
  if (p.kind === 'archive-vault') return 'STUDIO ARCHIVE'
  return 'GALLERY'
}

function axisCountNoun(axis, count) {
  const one = count === 1
  if (axis === 'body') return one ? 'room' : 'rooms'
  if (axis === 'exhibition') return one ? 'exhibition' : 'exhibitions'
  if (axis === 'chronology') return one ? 'chapter' : 'chapters'
  if (axis === 'relationship') return one ? 'collaborator' : 'collaborators'
  if (axis === 'modality') return one ? 'medium' : 'mediums'
  return one ? 'room' : 'rooms'
}

function isPavilionHere(p, activeId, allPavilions = []) {
  if (!p || !activeId) return false
  if (!p.isVirtual) return p.id === activeId
  if (p.directPlaceId && p.directPlaceId === activeId) return true
  if (allPavilions.some((x) => x.directPlaceId === activeId)) return false
  return p.targetPlaceId === activeId
}

function wrapSvgLines(text, maxChars, maxLines = 3) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const words = clean.split(' ')
  const lines = []
  let current = ''
  for (const w of words) {
    const next = current ? `${current} ${w}` : w
    if (next.length <= maxChars || !current) {
      current = next
    } else {
      lines.push(current)
      current = w
    }
  }
  if (current) lines.push(current)
  if (lines.length <= maxLines) return lines
  // Re-balance across maxLines instead of truncating with ellipsis whenever possible
  const totalLen = clean.length
  const targetLen = Math.ceil(totalLen / maxLines) + 2
  const balanced = []
  let cur = ''
  for (const w of words) {
    const nxt = cur ? `${cur} ${w}` : w
    if (nxt.length <= targetLen || !cur || balanced.length === maxLines - 1) {
      cur = nxt
    } else {
      balanced.push(cur)
      cur = w
    }
  }
  if (cur) balanced.push(cur)
  return balanced
}

function fitTextBlock(text, boxW, { baseFont, minFont, charRatio = 0.56, maxLines = 3 }) {
  const usableW = Math.max(3.6, boxW - 1.0)
  let fontSize = baseFont
  let lines = []
  for (let attempt = 0; attempt < 6; attempt++) {
    const maxChars = Math.max(8, Math.floor(usableW / (fontSize * charRatio)))
    lines = wrapSvgLines(text, maxChars, maxLines)
    const longest = Math.max(...lines.map((l) => l.length), 1)
    const estW = longest * fontSize * charRatio
    if (estW <= usableW * 1.04 && lines.length <= maxLines) break
    const nextFs = Math.max(minFont, fontSize * 0.87)
    if (nextFs === fontSize) break
    fontSize = nextFs
  }
  // Final shrink safeguard so longest line never breaches box walls
  const longest = Math.max(...lines.map((l) => l.length), 1)
  const estW = longest * fontSize * charRatio
  if (estW > usableW) {
    fontSize = Math.max(minFont * 0.85, (usableW / longest) / charRatio)
  }
  return {
    lines,
    fontSize: Number(fontSize.toFixed(3)),
    lineHeight: Number((fontSize * 1.24).toFixed(3)),
  }
}

function renderTspans(x, startY, lines, lineHeight) {
  return lines
    .map((line, i) => `<tspan x="${x.toFixed(2)}" ${i === 0 ? `y="${startY.toFixed(2)}"` : `dy="${lineHeight.toFixed(2)}"`}>${esc(line)}</tspan>`)
    .join('')
}

function kindArchitecturalDetail(p) {
  const x0 = p.x - p.w / 2
  const z0 = p.z - p.d / 2
  const isTalk = p.exhibitionRole === 'talk' || p.exhibitionKind === 'talk'
  // Subtle architectural plan signatures (encounter plinth, talk plaque, group plaque, cinema, vault)
  if (p.kind === 'encounter-pavilion' && !isTalk) {
    const pad = Math.min(0.76, Math.min(p.w, p.d) * 0.14)
    const frame = 0.42
    const plinthY = z0 + p.d - pad - 0.56
    return `
      <rect x="${(x0 + 0.75).toFixed(2)}" y="${(z0 + 0.75).toFixed(2)}" width="${Math.max(1.2, p.w - 1.5).toFixed(2)}" height="${Math.max(1.2, p.d - 1.5).toFixed(2)}" class="cm-skylight" />
      <rect x="${(p.x - pad / 2).toFixed(2)}" y="${plinthY.toFixed(2)}" width="${pad.toFixed(2)}" height="${pad.toFixed(2)}" class="cm-plinth" />
      <rect x="${(p.x - frame / 2).toFixed(2)}" y="${(plinthY + pad / 2 - frame / 2).toFixed(2)}" width="${frame.toFixed(2)}" height="${frame.toFixed(2)}" class="cm-frame-square" />
    `
  }
  if (p.presentationType === 'group-plaque' || isTalk) {
    // Architectural wall-plaque bar along the north edge + subtle recessed alcove
    return `
      <line x1="${(x0 + 0.85).toFixed(2)}" y1="${(z0 + 0.55).toFixed(2)}" x2="${(x0 + p.w - 0.85).toFixed(2)}" y2="${(z0 + 0.55).toFixed(2)}" class="cm-screen-line" />
      <rect x="${(x0 + 0.85).toFixed(2)}" y="${(z0 + 0.95).toFixed(2)}" width="${Math.max(1.2, p.w - 1.7).toFixed(2)}" height="${Math.max(1.0, p.d - 1.85).toFixed(2)}" class="cm-skylight" stroke-dasharray="0.4 0.35" />
    `
  }
  if (p.kind === 'viewing-room') {
    // Cinema screen wall on the far side + subtle bench
    return `
      <line x1="${(x0 + 0.8).toFixed(2)}" y1="${(z0 + 0.52).toFixed(2)}" x2="${(x0 + p.w - 0.8).toFixed(2)}" y2="${(z0 + 0.52).toFixed(2)}" class="cm-screen-line" />
    `
  }
  if (p.kind === 'reading-room') {
    const s = Math.min(p.w, p.d) * 0.34
    return `<rect x="${(p.x - s / 2).toFixed(2)}" y="${(p.z - s / 2).toFixed(2)}" width="${s.toFixed(2)}" height="${s.toFixed(2)}" class="cm-skylight" />`
  }
  if (p.kind === 'archive-vault') {
    const lines = []
    for (let i = 1; i <= 3; i++) {
      const lx = x0 + (p.w / 4) * i
      lines.push(`<line x1="${lx.toFixed(2)}" y1="${(z0 + 0.65).toFixed(2)}" x2="${lx.toFixed(2)}" y2="${(z0 + p.d - 0.65).toFixed(2)}" class="cm-bay-line" />`)
    }
    return lines.join('')
  }
  if (p.kind === 'practice-hall') {
    return `<rect x="${(p.x - 0.4).toFixed(2)}" y="${(z0 + 0.75).toFixed(2)}" width="0.8" height="${Math.max(1.2, p.d - 1.5).toFixed(2)}" class="cm-skylight" />`
  }
  // Restaged exhibition gallery: recessed perimeter wall shadow
  return `<rect x="${(x0 + 0.85).toFixed(2)}" y="${(z0 + 0.85).toFixed(2)}" width="${Math.max(1.2, p.w - 1.7).toFixed(2)}" height="${Math.max(1.2, p.d - 1.7).toFixed(2)}" class="cm-skylight" />`
}

function renderFocusInner(pav, activeId, allPavilions = []) {
  const isHere = isPavilionHere(pav, activeId, allPavilions)
  const archLabel = archetypeBadgeFor(pav)
  const kickerLeft = isHere
    ? 'You are here'
    : pav.badge
      ? pav.badge
      : archLabel
  const metaParts = [
    pav.countLabel,
    pav.localPreviewOnly ? 'Studio Preview' : '',
  ].filter(Boolean)
  const actionLabel = pav.axis === 'chronology'
    ? `Explore ${pav.badge || pav.title} →`
    : pav.isVirtual && pav.entityKind === 'exhibition'
      ? `Open ${pav.title} →`
      : pav.kind === 'viewing-room' && !pav.isVirtual
        ? `Enter ${pav.title} →`
        : `Enter ${pav.title} →`

  const dualFilmActions = pav.modality === 'film' && pav.viewingRoomId && pav.forecastRoomId
    ? `
      <button type="button" class="cm-enter-btn" data-cm-enter="${esc(pav.id)}" data-cm-enter-place="${esc(pav.viewingRoomId)}">Watch Origin Story (Viewing Room) →</button>
      <button type="button" class="cm-enter-btn cm-enter-btn-sec" data-cm-enter="${esc(pav.id)}" data-cm-enter-place="${esc(pav.forecastRoomId)}">Enter Forecast Reels →</button>
    `
    : `<button type="button" class="cm-enter-btn" data-cm-enter="${esc(pav.id)}">${esc(actionLabel)}</button>`

  return `
    <div class="cm-focus-kicker">
      <span>${esc(kickerLeft)}</span>
      ${isHere ? `<span>${esc(archLabel)}</span>` : ''}
    </div>
    <h2>${esc(pav.title)}</h2>
    <div class="cm-focus-meta">${esc(metaParts.join(' · '))}</div>
    ${pav.subtitle ? `<div class="cm-focus-sub">${esc(pav.subtitle)}</div>` : ''}
    ${pav.roomLabel ? `<p class="cm-focus-label">${esc(pav.roomLabel)}</p>` : ''}
    ${dualFilmActions}
  `
}

export function createCampusMap(
  el,
  {
    getStore,
    getGenSummary,
    getActivePlaceId,
    getAxis,
    onAxisChange,
    onEnterRoom,
    onEnter3DGrounds,
    onClose,
  },
) {
  let hoveredId = null
  let activeAxis = null
  let lastLayout = null
  let mobilePlanOpen = true

  function resolveAxis(rec, genSummary) {
    const campusZones = rec.syncMeta?.spatialLayout?.campusZones ?? null
    const axes = availableAxes(rec, { genSummary, campusZones })
    const preferred = activeAxis ?? getAxis?.() ?? rec.syncMeta?.spatialLayout?.defaultAxis ?? 'body'
    const resolved = axes.includes(preferred) ? preferred : (axes[0] ?? 'body')
    activeAxis = resolved
    return { axes, resolved, campusZones }
  }

  function render() {
    const store = getStore?.()
    if (!store?.raw) return
    const rec = store.raw
    const genSummary = getGenSummary?.() ?? null
    const activeId = getActivePlaceId?.() ?? null
    const { axes, resolved: axis, campusZones } = resolveAxis(rec, genSummary)

    const projected = projectPlacesForAxis(rec, axis, { genSummary, campusZones })
    const layout = computeCampusLayout(projected, {
      axis,
      campusZones,
      texts: rec.texts,
      genSummary,
      vocabulary: labelsFor(rec),
    })
    lastLayout = layout

    const { pavilions, courtyard, paths, zones, bounds } = layout
    const activePav =
      (hoveredId ? pavilions.find((p) => p.id === hoveredId) : null) ??
      pavilions.find((p) => isPavilionHere(p, activeId, pavilions)) ??
      pavilions[0] ??
      null
    const vb = `${bounds.minX} ${bounds.minZ} ${bounds.width} ${bounds.depth}`
    const axisInfo = AXIS_META[axis] ?? { label: axis, subtitle: 'Interactive floor plan' }

    // Subtle 4m architectural grid
    const gridLines = []
    const gxStart = Math.ceil(bounds.minX / 4) * 4
    for (let x = gxStart; x <= bounds.maxX; x += 4) {
      gridLines.push(`<line x1="${x}" y1="${bounds.minZ}" x2="${x}" y2="${bounds.maxZ}" class="cm-grid" />`)
    }
    const gzStart = Math.ceil(bounds.minZ / 4) * 4
    for (let z = gzStart; z <= bounds.maxZ; z += 4) {
      gridLines.push(`<line x1="${bounds.minX}" y1="${z}" x2="${bounds.maxX}" y2="${z}" class="cm-grid" />`)
    }

    const pathEls = paths
      .map((pt) => {
        const d = pt.points.map(([x, z], i) => `${i === 0 ? 'M' : 'L'} ${x} ${z}`).join(' ')
        return `<path d="${d}" class="cm-walkway" />`
      })
      .join('')

    const pavEls = pavilions
      .map((p) => {
        const x0 = p.x - p.w / 2
        const z0 = p.z - p.d / 2
        const isHere = isPavilionHere(p, activeId, pavilions)
        const isDark = p.kind === 'viewing-room'
        const isTalk = p.exhibitionRole === 'talk' || p.exhibitionKind === 'talk'
        const isEncounter = p.kind === 'encounter-pavilion' && !isTalk
        const isGroupPlaque = p.presentationType === 'group-plaque' || isTalk
        const archBadge = archetypeBadgeFor(p)

        // Box-aware 2-3 line word-wrapping with adaptive font sizing (zero truncation, zero spill!)
        const titleFit = fitTextBlock(p.title, p.w, {
          baseFont: p.w >= 9.0 ? 0.94 : 0.88,
          minFont: 0.66,
          charRatio: 0.56,
          maxLines: 3,
        })
        const countFit = fitTextBlock(p.countLabel, p.w, {
          baseFont: 0.64,
          minFont: 0.48,
          charRatio: 0.58,
          maxLines: 2,
        })

        const titleBlockH = titleFit.lines.length * titleFit.lineHeight
        const countBlockH = countFit.lines.length * countFit.lineHeight
        const gapBetween = 0.32
        const totalBlockH = titleBlockH + gapBetween + countBlockH
        const centerZ = isEncounter && axis !== 'chronology'
          ? (titleFit.lines.length >= 2 ? p.z + 0.04 : p.z - 0.20)
          : p.z + 0.34
        const titleStartY = centerZ - totalBlockH / 2 + titleFit.fontSize * 0.85
        const countStartY = titleStartY + (titleFit.lines.length - 1) * titleFit.lineHeight + gapBetween + countFit.fontSize * 0.85

        const cls = [
          'cm-pav',
          isHere ? 'here' : '',
          isDark ? 'dark' : '',
          isEncounter ? 'encounter' : '',
          isGroupPlaque ? 'group-plaque' : '',
        ]
          .filter(Boolean)
          .join(' ')
        return `
        <g class="${cls}" data-cm-room="${esc(p.id)}" role="button" tabindex="0" aria-label="${isHere ? 'You are here · ' : ''}Enter ${esc(p.title)} (${esc(p.countLabel)})">
          <rect x="${x0.toFixed(2)}" y="${z0.toFixed(2)}" width="${p.w.toFixed(2)}" height="${p.d.toFixed(2)}" class="cm-footprint" />
          ${axis === 'chronology' ? '' : kindArchitecturalDetail(p)}
          <circle cx="${p.entryX.toFixed(2)}" cy="${p.entryZ.toFixed(2)}" r="0.30" class="cm-door" />
          <text x="${(isHere ? x0 + p.w - 0.55 : p.x).toFixed(2)}" y="${(z0 + 1.05).toFixed(2)}" class="cm-arch-badge" text-anchor="${isHere ? 'end' : 'middle'}" style="font:600 0.45px var(--font-mono);letter-spacing:0.11px;fill:#8e9299;pointer-events:none">${esc(archBadge.slice(0, 18))}</text>
          ${
            isHere
              ? `
            <rect x="${(x0 + 0.42).toFixed(2)}" y="${(z0 + 0.44).toFixed(2)}" width="2.45" height="0.88" rx="0.16" class="cm-here-pill" fill="#f4f4f2" />
            <circle cx="${(x0 + 0.80).toFixed(2)}" cy="${(z0 + 0.88).toFixed(2)}" r="0.16" class="cm-you-dot" fill="#090a0c" />
            <text x="${(x0 + 1.84).toFixed(2)}" y="${(z0 + 1.05).toFixed(2)}" class="cm-here-txt" text-anchor="middle" style="font:700 0.48px var(--font-mono);letter-spacing:0.1px;fill:#090a0c;pointer-events:none">HERE</text>
          `
              : ''
          }
          <text x="${p.x.toFixed(2)}" y="${titleStartY.toFixed(2)}" class="cm-title" style="font-size:${titleFit.fontSize}px">${renderTspans(p.x, titleStartY, titleFit.lines, titleFit.lineHeight)}</text>
          <text x="${p.x.toFixed(2)}" y="${countStartY.toFixed(2)}" class="cm-count" style="font-size:${countFit.fontSize}px">${renderTspans(p.x, countStartY, countFit.lines, countFit.lineHeight)}</text>
        </g>
      `
      })
      .join('')

    const zoneEls = zones
      .map((z) => {
        const pillW = Math.max(6.4, z.label.length * 0.58 + 1.6)
        const pillH = 1.28
        return `
      <g class="cm-zone-group">
        <rect x="${(z.x - pillW / 2).toFixed(2)}" y="${(z.z - 0.92).toFixed(2)}" width="${pillW.toFixed(2)}" height="${pillH.toFixed(2)}" rx="0.28" class="cm-zone-bg" fill="#0c0d10" stroke="rgba(255,255,255,0.08)" stroke-width="0.06" />
        <text x="${z.x.toFixed(2)}" y="${z.z.toFixed(2)}" class="cm-zone">${esc(z.label)}</text>
      </g>
    `
      })
      .join('')

    const axisTabsHtml =
      axes.length > 1
        ? `
          <nav class="cm-axes" role="tablist" aria-label="View floor plan by">
            ${axes
              .map((ax) => {
                const meta = AXIS_META[ax] ?? { label: ax }
                const isOn = ax === axis
                return `<button type="button" class="cm-axis-btn${isOn ? ' on' : ''}" data-cm-axis="${esc(ax)}" role="tab" aria-selected="${isOn ? 'true' : 'false'}">${esc(meta.label)}</button>`
              })
              .join('')}
          </nav>
        `
        : ''

    const hasOutsideArchive = axis === 'body' && pavilions.some((p) => p.kind === 'archive-vault')
    const walkRoomCount = hasOutsideArchive
      ? pavilions.filter((p) => p.kind !== 'archive-vault').length
      : pavilions.length
    const headerSub = hasOutsideArchive
      ? `${walkRoomCount} ${axisCountNoun(axis, walkRoomCount)} in the walk · Studio Archive outside the walk`
      : `${pavilions.length} ${axisCountNoun(axis, pavilions.length)} · ${axisInfo.subtitle}`

    el.innerHTML = `
      <div class="cm-shell" data-cm-active-axis="${esc(axis)}">
        <header class="cm-head">
          <div class="cm-head-row">
            <div class="cm-head-left">
              <span class="cm-kicker">${esc(rec.agent.name)} · Floor Plan</span>
              <span class="cm-sub">${esc(headerSub)}</span>
            </div>
            <div class="cm-head-right">
              ${onEnter3DGrounds ? `<button type="button" class="cm-btn cm-btn-primary" data-cm-3d-grounds="1">3D Flyover</button>` : ''}
              <button type="button" class="cm-btn" data-cm-close="1">Close <span class="kb-hint">[Esc]</span></button>
            </div>
          </div>
          ${axisTabsHtml}
        </header>

        <div class="cm-body">
          <button type="button" class="cm-plan-toggle" data-cm-toggle-plan="1" aria-expanded="${mobilePlanOpen ? 'true' : 'false'}">
            ${mobilePlanOpen ? 'Hide Floor Plan ▲' : 'Show Floor Plan ▼'}
          </button>

          <div class="cm-plan-wrap${mobilePlanOpen ? ' mobile-open' : ''}">
            <svg class="cm-svg" viewBox="${vb}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Floor plan (${esc(axisInfo.label)})">
              <g class="cm-grid-layer">${gridLines.join('')}</g>
              <rect
                x="${(courtyard.x - courtyard.w / 2).toFixed(2)}"
                y="${(courtyard.z - courtyard.d / 2).toFixed(2)}"
                width="${courtyard.w.toFixed(2)}"
                height="${courtyard.d.toFixed(2)}"
                class="cm-courtyard"
              />
              <text x="${courtyard.x}" y="${(courtyard.z + 0.35).toFixed(2)}" class="cm-court-label">COURTYARD</text>
              <g class="cm-paths">${pathEls}</g>
              <g class="cm-zones">${zoneEls}</g>
              <g class="cm-pavilions">${pavEls}</g>
              <g class="cm-north">
                <text x="${bounds.maxX - 1.8}" y="${bounds.minZ + 2.0}" class="cm-north-txt">N ↑</text>
              </g>
            </svg>
          </div>

          <aside class="cm-sidebar" aria-label="Directory">
            ${activePav ? `<div class="cm-focus">${renderFocusInner(activePav, activeId, pavilions)}</div>` : ''}

            <div class="cm-list">
              ${pavilions
                .map((p) => {
                  const isHere = isPavilionHere(p, activeId, pavilions)
                  const arch = archetypeBadgeFor(p)
                  const hasDualFilm = p.modality === 'film' && p.viewingRoomId && p.forecastRoomId
                  return `
                <div class="cm-list-item" style="display:flex;flex-direction:column;gap:4px;">
                  <button type="button" class="cm-list-row${isHere ? ' here' : ''}" data-cm-room="${esc(p.id)}"${hasDualFilm ? ` data-cm-enter="${esc(p.id)}" data-cm-enter-place="${esc(p.viewingRoomId)}"` : ''}>
                    <span class="cm-row-main">
                      <strong>${esc(p.title)}</strong>
                      <small>${esc(arch)} · ${esc(p.countLabel)}</small>
                    </span>
                    ${isHere ? '<span class="cm-here-badge" style="flex:0 0 auto;padding:3px 6px;border:1px solid var(--ink);background:var(--ink);color:#090a0c;font:700 9px/1 var(--font-mono);letter-spacing:.08em;text-transform:uppercase;">You are here</span>' : ''}
                  </button>
                  ${hasDualFilm ? `<button type="button" class="cm-enter-btn cm-enter-btn-sec" style="margin-top:0;padding:7px 10px;font-size:10px;" data-cm-enter="${esc(p.id)}" data-cm-enter-place="${esc(p.forecastRoomId)}">Forecast Reels →</button>` : ''}
                </div>
              `
                })
                .join('')}
            </div>
          </aside>
        </div>
      </div>
    `
  }

  function findPav(id) {
    return lastLayout?.pavilions?.find((p) => p.id === id) ?? null
  }

  function activatePavilion(id, explicitPlaceId = null) {
    if (!id) return
    const pav = findPav(id)
    close()
    const resolvedTarget = explicitPlaceId || pav?.targetPlaceId || id
    const payload = explicitPlaceId && pav ? { ...pav, targetPlaceId: explicitPlaceId } : pav
    onEnterRoom?.(resolvedTarget, payload)
  }

  function handleHighlightRoom(e) {
    const target = e.target.closest?.('[data-cm-room]')
    if (!target) return
    const id = target.dataset.cmRoom
    if (id && id !== hoveredId) {
      hoveredId = id
      // Update only the focus card smoothly without rebuilding SVG during hover/focus
      const pav = findPav(id)
      const box = el.querySelector('.cm-focus')
      if (pav && box) {
        box.innerHTML = renderFocusInner(pav, getActivePlaceId?.() ?? null, lastLayout?.pavilions ?? [])
      }
    }
  }

  el.addEventListener('pointerover', handleHighlightRoom)
  el.addEventListener('focusin', handleHighlightRoom)

  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-cm-close]')) {
      close()
      return
    }
    if (e.target.closest('[data-cm-toggle-plan]')) {
      mobilePlanOpen = !mobilePlanOpen
      render()
      return
    }
    const axisBtn = e.target.closest('[data-cm-axis]')
    if (axisBtn) {
      const nextAxis = axisBtn.dataset.cmAxis
      if (nextAxis && nextAxis !== activeAxis) {
        activeAxis = nextAxis
        hoveredId = null
        onAxisChange?.(activeAxis)
        render()
      }
      return
    }
    if (e.target.closest('[data-cm-3d-grounds]')) {
      const axis = activeAxis ?? getAxis?.() ?? 'body'
      close()
      onEnter3DGrounds?.(axis)
      return
    }
    const enterBtn = e.target.closest('[data-cm-enter]')
    if (enterBtn) {
      activatePavilion(enterBtn.dataset.cmEnter, enterBtn.dataset.cmEnterPlace || null)
      return
    }
    const roomEl = e.target.closest('[data-cm-room]')
    if (roomEl) {
      activatePavilion(roomEl.dataset.cmRoom)
    }
  })

  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const roomEl = e.target.closest('[data-cm-room]')
    if (roomEl && roomEl.tagName.toLowerCase() !== 'button') {
      e.preventDefault()
      activatePavilion(roomEl.dataset.cmRoom)
    }
  })

  function setAxis(nextAxis) {
    activeAxis = nextAxis || 'body'
    hoveredId = null
    if (el.classList.contains('open')) render()
  }

  function open(axisOverride = null) {
    if (typeof axisOverride === 'string' && axisOverride) {
      activeAxis = axisOverride
    } else if (typeof getAxis === 'function') {
      const synced = getAxis()
      if (synced) activeAxis = synced
    }
    hoveredId = null
    mobilePlanOpen = true
    el.classList.add('open')
    render()
  }

  function close() {
    el.classList.remove('open')
    onClose?.()
  }

  return {
    open,
    close,
    render,
    setAxis,
    getAxis: () => activeAxis ?? getAxis?.() ?? 'body',
    isOpen: () => el.classList.contains('open'),
  }
}
