// Interactive Network Graph Overlay [M].
// Navigation by thread: follow a place, a body, a work, writing, an exhibition, a person, or a ruling.
// Features smart clustering for large record sets, persistent search/filter controls, pan/zoom, and mobile bottom-sheet layout.
import { esc } from './record-store.js'

const KIND_COLOR = {
  place: '#ffffff',
  body: '#a8d18a',
  exhibition: '#c6a5e8',
  work: '#8fd4c8',
  ruling: '#f0c674',
  text: '#9eb6e8',
  correction: '#e26a5a',
  person: '#e8b86d',
}

const KIND_ORDER = ['place', 'body', 'exhibition', 'work', 'ruling', 'text', 'correction', 'person']

const BASE_FILTERS = [
  ['all', 'All'],
  ['place', 'Places'],
  ['body', 'Bodies'],
  ['work', 'Works'],
  ['text', 'Writing'],
  ['exhibition', 'Exhibitions'],
  ['person', 'People'],
  ['ruling', 'Rulings'],
]

const CLUSTER_THRESHOLD = 24
const MAX_VISIBLE_NODES = 65
const BASE_W = 1200
const BASE_H = 780
const MIN_ZOOM = 0.6
const MAX_ZOOM = 4.5

function pluralizeKind(tk) {
  const s = String(tk || 'text').toLowerCase().trim()
  if (!s || s === 'self-canon') return s || 'texts'
  if (s.endsWith('s')) return s
  if (s.endsWith('y') && !/[aeiou]y$/.test(s)) return s.slice(0, -1) + 'ies'
  return s + 's'
}

function titleCase(s) {
  return String(s || '').replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
}

function dateSpanLabel(items) {
  const dates = items.map((x) => x.date).filter(Boolean).sort()
  if (!dates.length) return `${items.length} records`
  if (dates[0] === dates[dates.length - 1]) return `${dates[0]} · ${items.length} records`
  return `${dates[0]} – ${dates[dates.length - 1]} · ${items.length} records`
}

function toQuarter(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym)
  if (!m) return ym || 'undated'
  const q = Math.min(4, Math.max(1, Math.ceil(Number(m[2]) / 3)))
  return `${m[1]}-Q${q}`
}

function toYear(ym) {
  const m = /^(\d{4})/.exec(ym)
  return m ? m[1] : 'undated'
}

function truncate(str, maxLen = 26) {
  const s = String(str ?? '')
  return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s
}

function clusterTextNodes(items, store, maxBuckets = 18) {
  const bySub = new Map()
  for (const n of items) {
    const rec = store.get('text', n.id)
    const rawSubKind = (rec?.kind || String(n.sub || '').split(' · ')[0] || 'text').toLowerCase().trim()
    const subKind = rawSubKind || 'text'
    if (!bySub.has(subKind)) bySub.set(subKind, [])
    bySub.get(subKind).push(n)
  }

  // Sort subKinds largest first so primary writing streams get finer granularity
  const subEntries = [...bySub.entries()].sort((a, b) => b[1].length - a[1].length)
  const clusters = []

  subEntries.forEach(([subKind, list], idx) => {
    const plural = pluralizeKind(subKind)
    const bucketCap = idx === 0 ? Math.max(10, maxBuckets - Math.min(6, subEntries.length - 1)) : 6

    if (list.length <= 16) {
      clusters.push({
        key: `cluster:text:${subKind}`,
        kind: 'text',
        isCluster: true,
        id: `cluster-text-${subKind}`,
        label: `${plural} (${list.length})`,
        title: titleCase(plural),
        sub: dateSpanLabel(list),
        members: list,
      })
      return
    }

    const groupByKey = (fn) => {
      const m = new Map()
      for (const n of list) {
        const rec = store.get('text', n.id)
        const dt = n.date || rec?.publishedDate || ''
        const k = fn(dt)
        if (!m.has(k)) m.set(k, [])
        m.get(k).push(n)
      }
      return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    }

    let buckets = groupByKey((dt) => (dt.length >= 7 ? dt.slice(0, 7) : 'undated'))
    if (buckets.length > bucketCap) {
      buckets = groupByKey((dt) => toQuarter(dt.slice(0, 7)))
    }
    if (buckets.length > bucketCap) {
      buckets = groupByKey((dt) => toYear(dt))
    }

    for (const [period, members] of buckets) {
      clusters.push({
        key: `cluster:text:${subKind}:${period}`,
        kind: 'text',
        isCluster: true,
        id: `cluster-text-${subKind}-${period}`,
        label: `${plural} ${period} (${members.length})`,
        title: `${titleCase(plural)} · ${period}`,
        sub: dateSpanLabel(members),
        members,
      })
    }
  })

  return clusters
}

function clusterWorkNodes(items, store) {
  const byBody = new Map()
  for (const n of items) {
    const rec = store.get('work', n.id)
    const bodyId = rec?.bodyId || 'unassigned'
    if (!byBody.has(bodyId)) byBody.set(bodyId, [])
    byBody.get(bodyId).push(n)
  }

  const out = []
  for (const [bodyId, members] of [...byBody.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (members.length === 1) {
      out.push(members[0])
      continue
    }
    const bodyRec = store.get('body', bodyId)
    const bodyName = bodyRec?.name || bodyId
    out.push({
      key: `cluster:work:${bodyId}`,
      kind: 'work',
      isCluster: true,
      id: `cluster-work-${bodyId}`,
      label: `${truncate(bodyName, 20)} (${members.length})`,
      title: bodyName,
      sub: `${members.length} works in body`,
      members,
    })
  }
  return out
}

function clusterGenericKind(kind, items, maxBuckets = 10) {
  const byGroup = new Map()
  for (const n of items) {
    const grp = (String(n.sub || '').split(' · ')[0] || 'other').toLowerCase().trim() || 'other'
    if (!byGroup.has(grp)) byGroup.set(grp, [])
    byGroup.get(grp).push(n)
  }

  let entries = [...byGroup.entries()].sort((a, b) => b[1].length - a[1].length)
  if (entries.length > maxBuckets) {
    const head = entries.slice(0, maxBuckets - 1)
    const rest = entries.slice(maxBuckets - 1).flatMap(([, arr]) => arr)
    head.push(['other', rest])
    entries = head
  }

  return entries.map(([grp, members]) => {
    if (members.length === 1) return members[0]
    return {
      key: `cluster:${kind}:${grp}`,
      kind,
      isCluster: true,
      id: `cluster-${kind}-${grp}`,
      label: `${truncate(grp, 18)} (${members.length})`,
      title: `${titleCase(grp)} (${kind})`,
      sub: `${members.length} ${pluralizeKind(kind)}`,
      members,
    }
  })
}

function buildClusteredGraph(rawNodes, rawEdges, store) {
  const byKind = new Map()
  for (const n of rawNodes) {
    if (!byKind.has(n.kind)) byKind.set(n.kind, [])
    byKind.get(n.kind).push(n)
  }

  const visualByKind = new Map()
  for (const [kind, list] of byKind.entries()) {
    if (list.length > CLUSTER_THRESHOLD) {
      if (kind === 'text') visualByKind.set(kind, clusterTextNodes(list, store, 18))
      else if (kind === 'work') visualByKind.set(kind, clusterWorkNodes(list, store))
      else visualByKind.set(kind, clusterGenericKind(kind, list, 10))
    } else {
      visualByKind.set(kind, list.slice())
    }
  }

  // Enforce global node budget (~25–65 max) by clustering any remaining large kind
  const totalVisual = () => [...visualByKind.values()].reduce((s, arr) => s + arr.length, 0)
  if (totalVisual() > MAX_VISIBLE_NODES) {
    const candidates = [...visualByKind.entries()]
      .filter(([k, arr]) => k !== 'place' && arr.length > 10 && !arr.some((x) => x.isCluster))
      .sort((a, b) => b[1].length - a[1].length)
    for (const [kind, list] of candidates) {
      if (totalVisual() <= MAX_VISIBLE_NODES) break
      if (kind === 'text') visualByKind.set(kind, clusterTextNodes(list, store, 12))
      else if (kind === 'work') visualByKind.set(kind, clusterWorkNodes(list, store))
      else visualByKind.set(kind, clusterGenericKind(kind, list, 8))
    }
  }

  const visualNodes = []
  const visualByKey = new Map()
  const rawToVisual = new Map()

  for (const kind of KIND_ORDER) {
    const list = visualByKind.get(kind)
    if (!list?.length) continue
    for (const vn of list) {
      visualNodes.push(vn)
      visualByKey.set(vn.key, vn)
      if (vn.isCluster) {
        for (const m of vn.members) rawToVisual.set(m.key, vn.key)
      } else {
        rawToVisual.set(vn.key, vn.key)
      }
    }
  }
  for (const [kind, list] of visualByKind.entries()) {
    if (KIND_ORDER.includes(kind)) continue
    for (const vn of list) {
      visualNodes.push(vn)
      visualByKey.set(vn.key, vn)
      if (vn.isCluster) {
        for (const m of vn.members) rawToVisual.set(m.key, vn.key)
      } else {
        rawToVisual.set(vn.key, vn.key)
      }
    }
  }

  // Aggregate edges onto visual nodes so clusters connect cleanly without duplicate stacked paths
  const edgeMap = new Map()
  for (const e of rawEdges) {
    const vf = rawToVisual.get(e.from)
    const vt = rawToVisual.get(e.to)
    if (!vf || !vt || vf === vt) continue
    const [a, b] = vf < vt ? [vf, vt] : [vt, vf]
    const pairKey = `${a}||${b}`
    const existing = edgeMap.get(pairKey)
    if (existing) {
      existing.count += 1
      if (!existing.rels.has(e.rel)) existing.rels.add(e.rel)
    } else {
      edgeMap.set(pairKey, {
        from: vf,
        to: vt,
        rel: e.rel,
        rels: new Set([e.rel]),
        count: 1,
      })
    }
  }

  return {
    visualNodes,
    visualByKey,
    visualEdges: [...edgeMap.values()],
    rawToVisual,
  }
}

function layoutNodes(visualNodes) {
  const cx = BASE_W / 2
  const cy = BASE_H / 2
  const pos = new Map()
  const byKind = new Map()

  for (const n of visualNodes) {
    if (!byKind.has(n.kind)) byKind.set(n.kind, [])
    byKind.get(n.kind).push(n)
  }

  const activeKinds = KIND_ORDER.filter((k) => byKind.has(k))
  for (const k of byKind.keys()) {
    if (!activeKinds.includes(k)) activeKinds.push(k)
  }

  const ringGuides = []
  const count = activeKinds.length

  activeKinds.forEach((kind, idx) => {
    const list = byKind.get(kind)
    let baseR
    if (count === 1) {
      baseR = list.length <= 2 ? 120 : 285
    } else {
      const t = idx / (count - 1)
      baseR = 92 + t * 248
    }

    // If a single band has many items (> 14), stagger slightly across two sub-rings for extra label room
    const stagger = list.length > 14 ? 26 : 0
    const rx = baseR * 1.48
    const ry = baseR * 0.96
    ringGuides.push({ kind, rx, ry })

    const phase = -Math.PI / 2 + (idx * 0.43)
    list.forEach((n, i) => {
      if (list.length === 1 && count === 1) {
        pos.set(n.key, { x: cx, y: cy, angle: -Math.PI / 2 })
        return
      }
      const a = (i / Math.max(1, list.length)) * Math.PI * 2 + phase
      const dr = stagger ? (i % 2 === 0 ? -stagger * 0.45 : stagger * 0.55) : 0
      const nx = cx + Math.cos(a) * (rx + dr * 1.45)
      const ny = cy + Math.sin(a) * (ry + dr * 0.92)
      pos.set(n.key, { x: nx, y: ny, angle: a })
    })
  })

  // Compute radial outward label positions + lightweight bounding-box relaxation to eliminate overlap
  const labelBoxes = visualNodes.map((n) => {
    const p = pos.get(n.key)
    const r = nodeRadius(n)
    const text = truncate(n.label, 28)
    const cos = Math.cos(p.angle)
    const sin = Math.sin(p.angle)
    let anchor = 'start'
    let lx = p.x + r + 7
    let ly = p.y + 3.5

    if (Math.abs(cos) < 0.16 && Math.hypot(p.x - cx, p.y - cy) > 40) {
      anchor = 'middle'
      lx = p.x
      ly = sin < 0 ? p.y - r - 7 : p.y + r + 13
    } else if (cos < 0) {
      anchor = 'end'
      lx = p.x - r - 7
      ly = p.y + 3.5
    }

    const w = Math.max(36, text.length * 5.9 + 8)
    const h = 14
    return { key: n.key, x: p.x, y: p.y, r, lx, ly, anchor, text, w, h }
  })

  const boxRect = (b) => {
    const left = b.anchor === 'start' ? b.lx : b.anchor === 'end' ? b.lx - b.w : b.lx - b.w / 2
    return { left, right: left + b.w, top: b.ly - b.h + 3, bottom: b.ly + 3 }
  }

  for (let iter = 0; iter < 12; iter++) {
    let moved = false
    for (let i = 0; i < labelBoxes.length; i++) {
      for (let j = i + 1; j < labelBoxes.length; j++) {
        const a = labelBoxes[i]
        const b = labelBoxes[j]
        const ra = boxRect(a)
        const rb = boxRect(b)
        const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left)
        const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top)
        if (ox > 0 && oy > 0) {
          const push = (oy * 0.54) + 1.2
          if (a.ly <= b.ly) {
            a.ly -= push
            b.ly += push
          } else {
            a.ly += push
            b.ly -= push
          }
          a.ly = Math.max(18, Math.min(BASE_H - 12, a.ly))
          b.ly = Math.max(18, Math.min(BASE_H - 12, b.ly))
          moved = true
        }
      }
    }
    if (!moved) break
  }

  const labelPos = new Map(labelBoxes.map((b) => [b.key, b]))
  return { pos, labelPos, ringGuides }
}

function nodeRadius(n) {
  if (n.isCluster) return 7.5 + Math.min(4.5, Math.log2(Math.max(2, n.members.length)) * 0.9)
  if (n.kind === 'place') return 8
  if (n.kind === 'correction') return 6.5
  return 5.2
}

export function createMyceliumMap(el, { getStore, getDate, onWalkTo, onInspect, onClose }) {
  let filterKind = 'all'
  let search = ''
  let selectedKey = null
  let sheetExpanded = false

  // ViewBox pan/zoom state
  let vb = { x: 0, y: 0, w: BASE_W, h: BASE_H }
  let zoomLevel = 1

  let shellBuilt = false

  function resetView() {
    vb = { x: 0, y: 0, w: BASE_W, h: BASE_H }
    zoomLevel = 1
    applyViewBox()
  }

  function applyViewBox() {
    const svg = el.querySelector('#myc-svg')
    if (svg) svg.setAttribute('viewBox', `${vb.x.toFixed(1)} ${vb.y.toFixed(1)} ${vb.w.toFixed(1)} ${vb.h.toFixed(1)}`)
    const pct = el.querySelector('#myc-zoom-pct')
    if (pct) pct.textContent = `${Math.round(zoomLevel * 100)}%`
  }

  function zoomBy(factor, anchorClientX = null, anchorClientY = null) {
    const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoomLevel * factor))
    if (Math.abs(nextZoom - zoomLevel) < 0.001) return
    const nextW = BASE_W / nextZoom
    const nextH = BASE_H / nextZoom

    const svg = el.querySelector('#myc-svg')
    let fx = 0.5
    let fy = 0.5
    if (svg && anchorClientX != null && anchorClientY != null) {
      const rect = svg.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        fx = Math.min(1, Math.max(0, (anchorClientX - rect.left) / rect.width))
        fy = Math.min(1, Math.max(0, (anchorClientY - rect.top) / rect.height))
      }
    }

    const svgX = vb.x + vb.w * fx
    const svgY = vb.y + vb.h * fy
    vb = {
      x: svgX - nextW * fx,
      y: svgY - nextH * fy,
      w: nextW,
      h: nextH,
    }
    zoomLevel = nextZoom
    applyViewBox()
  }

  function ensureShell() {
    if (shellBuilt && el.querySelector('#myc-search')) return
    shellBuilt = true

    el.innerHTML = `
      <div class="myc-shell">
        <header class="myc-head">
          <div class="myc-head-top">
            <div>
              <div class="sw-eyebrow" id="myc-eyebrow">NETWORK GRAPH</div>
              <h2>Follow a room, body of work, writing stream, or person across the archive</h2>
            </div>
            <button type="button" id="myc-close" class="myc-close-btn">Close [M]</button>
          </div>
          <div class="myc-head-controls">
            <input id="myc-search" class="myc-search" type="search" autocomplete="off" spellcheck="false" placeholder="Search rooms, works, writing, people…" aria-label="Filter network graph" />
            <div id="myc-pills" class="myc-pills" role="tablist" aria-label="Filter by record kind"></div>
          </div>
        </header>
        <div class="myc-body">
          <div class="myc-stage" id="myc-stage">
            <svg id="myc-svg" class="myc-svg" viewBox="0 0 ${BASE_W} ${BASE_H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Archive network graph"></svg>
            <div id="myc-empty" class="myc-empty" style="display:none"></div>
            <div id="myc-stats" class="myc-stats"></div>
            <div class="myc-zoom-bar" aria-label="Map zoom controls">
              <button id="myc-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
              <span id="myc-zoom-pct" class="myc-zoom-pct">100%</span>
              <button id="myc-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
              <button id="myc-zoom-reset" title="Reset zoom and pan" aria-label="Reset view">Reset</button>
            </div>
          </div>
          <aside class="myc-side compact" id="myc-side"></aside>
        </div>
      </div>
    `

    el.querySelector('#myc-close')?.addEventListener('click', () => close())

    // Persistent search input — never recreated on render, so focus/caret/IME never break
    const searchInput = el.querySelector('#myc-search')
    searchInput?.addEventListener('input', (e) => {
      search = e.target.value
      render()
    })

    el.querySelector('#myc-zoom-in')?.addEventListener('click', () => zoomBy(1.3))
    el.querySelector('#myc-zoom-out')?.addEventListener('click', () => zoomBy(1 / 1.3))
    el.querySelector('#myc-zoom-reset')?.addEventListener('click', () => resetView())

    // Pan + wheel zoom + pinch zoom on SVG stage
    const stage = el.querySelector('#myc-stage')
    const svg = el.querySelector('#myc-svg')

    stage?.addEventListener('wheel', (e) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14
      zoomBy(factor, e.clientX, e.clientY)
    }, { passive: false })

    const activePointers = new Map()
    let dragState = null
    let pinchState = null
    let suppressClick = false

    svg?.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

      if (activePointers.size === 2) {
        svg.setPointerCapture?.(e.pointerId)
        const pts = [...activePointers.values()]
        pinchState = {
          dist: Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1,
          midX: (pts[0].x + pts[1].x) / 2,
          midY: (pts[0].y + pts[1].y) / 2,
        }
        dragState = null
        return
      }

      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        vbX: vb.x,
        vbY: vb.y,
        moved: false,
      }
    })

    svg?.addEventListener('pointermove', (e) => {
      if (!activePointers.has(e.pointerId)) return
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

      if (activePointers.size === 2 && pinchState) {
        const pts = [...activePointers.values()]
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1
        const midX = (pts[0].x + pts[1].x) / 2
        const midY = (pts[0].y + pts[1].y) / 2
        const ratio = dist / pinchState.dist
        if (Math.abs(ratio - 1) > 0.015) {
          zoomBy(ratio, midX, midY)
          pinchState.dist = dist
        }
        suppressClick = true
        return
      }

      if (!dragState || dragState.pointerId !== e.pointerId) return
      const dx = e.clientX - dragState.startX
      const dy = e.clientY - dragState.startY
      if (!dragState.moved && Math.hypot(dx, dy) > 5) {
        dragState.moved = true
        suppressClick = true
        svg.setPointerCapture?.(e.pointerId)
        svg.classList.add('dragging')
      }
      if (!dragState.moved) return

      const rect = svg.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      // Scale pixel delta into SVG viewBox units accounting for preserveAspectRatio="xMidYMid meet"
      const scale = Math.max(vb.w / rect.width, vb.h / rect.height)
      vb.x = dragState.vbX - dx * scale
      vb.y = dragState.vbY - dy * scale
      applyViewBox()
    })

    const endPointer = (e) => {
      activePointers.delete(e.pointerId)
      if (activePointers.size < 2) pinchState = null
      if (dragState?.pointerId === e.pointerId) {
        svg?.classList.remove('dragging')
        const wasDragged = dragState.moved
        dragState = null
        if (wasDragged) {
          setTimeout(() => { suppressClick = false }, 40)
        }
      }
    }
    svg?.addEventListener('pointerup', endPointer)
    svg?.addEventListener('pointercancel', endPointer)

    // Delegated click & keyboard handler on SVG for nodes & background deselection
    svg?.addEventListener('click', (e) => {
      if (suppressClick) return
      const nodeEl = e.target.closest?.('.myc-node')
      if (nodeEl) {
        selectedKey = nodeEl.dataset.key
        render()
        return
      }
      if (selectedKey) {
        selectedKey = null
        sheetExpanded = false
        render()
      }
    })

    svg?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      const nodeEl = e.target.closest?.('.myc-node')
      if (!nodeEl) return
      e.preventDefault()
      selectedKey = nodeEl.dataset.key
      render()
      if (selectedKey) {
        const nextFocus = [...el.querySelectorAll('.myc-node')].find((g) => g.dataset.key === selectedKey)
        nextFocus?.focus?.()
      }
    })
  }

  function isNeighbor(sel, key, edges) {
    return sel === key || edges.some((e) => (e.from === sel && e.to === key) || (e.to === sel && e.from === key))
  }

  function matchesSearch(n, q, store) {
    if (!q) return true
    if (n.label.toLowerCase().includes(q) || n.sub.toLowerCase().includes(q) || n.id.toLowerCase().includes(q) || n.kind.toLowerCase().includes(q)) return true
    if (n.date && n.date.toLowerCase().includes(q)) return true
    if (n.kind === 'work') {
      const w = store.get('work', n.id)
      const b = w?.bodyId ? store.get('body', w.bodyId) : null
      if (b?.name?.toLowerCase().includes(q)) return true
    }
    if (n.kind === 'text') {
      const t = store.get('text', n.id)
      if (t?.kind?.toLowerCase().includes(q)) return true
    }
    return false
  }

  function render() {
    const store = getStore()
    if (!store) return
    ensureShell()

    const { nodes, edges } = store.mycelium
    const asOfDate = getDate()
    const q = search.trim().toLowerCase()

    const eyebrow = el.querySelector('#myc-eyebrow')
    if (eyebrow) eyebrow.textContent = `NETWORK GRAPH · ${store.raw.agent.name} · AS OF ${asOfDate}`

    const searchInput = el.querySelector('#myc-search')
    if (searchInput && searchInput.value !== search) searchInput.value = search

    // Kind counts across the full graph
    const kindCounts = {}
    for (const n of nodes) kindCounts[n.kind] = (kindCounts[n.kind] ?? 0) + 1

    const filters = [...BASE_FILTERS]
    if ((kindCounts.correction ?? 0) > 0) filters.push(['correction', 'Corrections'])

    const pillsEl = el.querySelector('#myc-pills')
    if (pillsEl) {
      pillsEl.innerHTML = filters.map(([k, lbl]) => {
        const cnt = k === 'all' ? nodes.length : (kindCounts[k] ?? 0)
        return `<button class="${filterKind === k ? 'on' : ''}" data-fk="${k}" role="tab" aria-selected="${filterKind === k}">${esc(lbl)} <span>${cnt}</span></button>`
      }).join('')
      pillsEl.querySelectorAll('[data-fk]').forEach((b) => {
        b.addEventListener('click', () => {
          filterKind = b.dataset.fk
          if (selectedKey && filterKind !== 'all') {
            const rawSel = nodes.find((n) => n.key === selectedKey)
            if (rawSel && rawSel.kind !== filterKind) selectedKey = null
            else if (selectedKey.startsWith('cluster:') && !selectedKey.startsWith(`cluster:${filterKind}:`)) selectedKey = null
          }
          resetView()
          render()
        })
      })
    }

    // Filter raw nodes first
    const rawSelected = selectedKey && !selectedKey.startsWith('cluster:') ? selectedKey : null
    const filteredRawNodes = nodes.filter((n) => {
      const isDirectNeighbor = rawSelected ? isNeighbor(rawSelected, n.key, edges) : false
      const kindOk = filterKind === 'all' || n.kind === filterKind || isDirectNeighbor
      const qOk = matchesSearch(n, q, store) || isDirectNeighbor
      return kindOk && qOk
    })
    const filteredRawSet = new Set(filteredRawNodes.map((n) => n.key))
    const filteredRawEdges = edges.filter((e) => filteredRawSet.has(e.from) && filteredRawSet.has(e.to))

    // Smart clustering so visible SVG stays crisp (~25–65 nodes max)
    const graph = buildClusteredGraph(filteredRawNodes, filteredRawEdges, store)
    const { visualNodes, visualByKey, visualEdges, rawToVisual } = graph

    // Resolve active highlight key on the visual SVG (supports both cluster keys and raw node keys)
    const activeVisualKey = selectedKey
      ? (visualByKey.has(selectedKey) ? selectedKey : (rawToVisual.get(selectedKey) ?? null))
      : null

    const activeNeighborSet = new Set(activeVisualKey ? [activeVisualKey] : [])
    if (activeVisualKey) {
      for (const e of visualEdges) {
        if (e.from === activeVisualKey) activeNeighborSet.add(e.to)
        if (e.to === activeVisualKey) activeNeighborSet.add(e.from)
      }
    }

    const svgEl = el.querySelector('#myc-svg')
    const emptyEl = el.querySelector('#myc-empty')
    const statsEl = el.querySelector('#myc-stats')

    const clusterCount = visualNodes.filter((n) => n.isCluster).length
    if (statsEl) {
      statsEl.textContent = clusterCount
        ? `${visualNodes.length} nodes (${clusterCount} clusters · ${filteredRawNodes.length} records) · Scroll/pinch to zoom`
        : `${visualNodes.length} nodes · ${visualEdges.length} threads · Scroll/pinch to zoom`
    }

    if (!visualNodes.length) {
      if (svgEl) svgEl.innerHTML = ''
      if (emptyEl) {
        emptyEl.style.display = 'grid'
        emptyEl.textContent = q
          ? `No threads match “${search}”. Clear the filter to restore the map.`
          : 'No records in this category.'
      }
    } else {
      if (emptyEl) emptyEl.style.display = 'none'
      const { pos, labelPos, ringGuides } = layoutNodes(visualNodes)
      const cx = BASE_W / 2
      const cy = BASE_H / 2

      const svgGuides = ringGuides.map((g) => {
        const col = KIND_COLOR[g.kind] ?? '#888'
        return `<ellipse cx="${cx}" cy="${cy}" rx="${g.rx.toFixed(1)}" ry="${g.ry.toFixed(1)}" fill="none" stroke="${col}" stroke-opacity="0.09" stroke-dasharray="3 6" />`
      }).join('')

      const svgEdges = visualEdges.map((e) => {
        const a = pos.get(e.from)
        const b = pos.get(e.to)
        if (!a || !b) return ''
        const hi = activeVisualKey && (e.from === activeVisualKey || e.to === activeVisualKey)
        const mx = (a.x + b.x) / 2 + (cy - (a.y + b.y) / 2) * 0.13
        const my = (a.y + b.y) / 2 + ((a.x + b.x) / 2 - cx) * 0.08
        const baseWidth = e.count > 1 ? Math.min(2.1, 0.75 + Math.log2(e.count) * 0.25) : 0.75
        const sw = hi ? Math.max(1.8, baseWidth + 0.6) : baseWidth
        const op = hi ? 0.92 : (activeVisualKey ? 0.07 : 0.22)
        return `<path d="M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}" fill="none" stroke="${hi ? '#8fd4c8' : 'currentColor'}" stroke-width="${sw.toFixed(2)}" stroke-opacity="${op}" />`
      }).join('')

      const svgCircles = visualNodes.map((n) => {
        const p = pos.get(n.key)
        const col = KIND_COLOR[n.kind] ?? '#ccc'
        const hi = !activeVisualKey || activeNeighborSet.has(n.key)
        const isSel = n.key === activeVisualKey
        const r = nodeRadius(n)
        const ring = n.isCluster
          ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${(isSel ? r + 6 : r + 3.5).toFixed(1)}" fill="none" stroke="${col}" stroke-width="${isSel ? 1.8 : 1}" stroke-opacity="${isSel ? 0.95 : 0.55}" stroke-dasharray="2.5 2.5" />`
          : ''
        return `<g class="myc-node ${isSel ? 'sel' : ''} ${n.isCluster ? 'is-cluster' : ''}" data-key="${esc(n.key)}" tabindex="0" role="button" aria-label="${esc(n.label)}${n.sub ? ` — ${esc(n.sub)}` : ''}" opacity="${hi ? 1 : 0.18}" style="cursor:pointer">
          <title>${esc(n.label)}${n.sub ? ` — ${esc(n.sub)}` : ''}</title>
          ${ring}
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${(isSel ? r + 2.5 : r).toFixed(1)}" fill="${col}" stroke="var(--bg)" stroke-width="1.5" />
          ${n.isCluster ? `<text x="${p.x.toFixed(1)}" y="${(p.y + 3).toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="700" fill="var(--bg)" style="pointer-events:none">${n.members.length}</text>` : ''}
        </g>`
      }).join('')

      const svgLabels = visualNodes.map((n) => {
        const b = labelPos.get(n.key)
        const hi = !activeVisualKey || activeNeighborSet.has(n.key)
        const isSel = n.key === activeVisualKey
        const movedDist = Math.hypot(b.lx - b.x, b.ly - b.y)
        const leader = movedDist > b.r + 16
          ? `<line x1="${b.x.toFixed(1)}" y1="${b.y.toFixed(1)}" x2="${b.lx.toFixed(1)}" y2="${(b.ly - 3).toFixed(1)}" stroke="var(--muted)" stroke-width="0.6" stroke-opacity="${hi ? 0.45 : 0.12}" style="pointer-events:none" />`
          : ''
        const fontSize = isSel ? 11.5 : (n.kind === 'place' || n.isCluster ? 10.5 : 9.8)
        const weight = isSel || n.isCluster ? '600' : '400'
        return `${leader}<text class="myc-label" x="${b.lx.toFixed(1)}" y="${b.ly.toFixed(1)}" text-anchor="${b.anchor}" font-size="${fontSize}" font-weight="${weight}" fill="var(--ink)" opacity="${hi ? 1 : 0.18}">${esc(b.text)}</text>`
      }).join('')

      if (svgEl) {
        svgEl.innerHTML = `<g class="myc-guides">${svgGuides}</g><g class="myc-edges">${svgEdges}</g><g class="myc-nodes">${svgCircles}</g><g class="myc-labels">${svgLabels}</g>`
        applyViewBox()
      }
    }

    renderSidePanel(store, nodes, edges, kindCounts, graph, activeVisualKey)
  }

  function renderSidePanel(store, rawNodes, rawEdges, kindCounts, graph, activeVisualKey) {
    const sideEl = el.querySelector('#myc-side')
    if (!sideEl) return

    const { visualByKey, visualEdges, rawToVisual } = graph
    const nodeByKey = new Map(rawNodes.map((n) => [n.key, n]))
    const selCluster = selectedKey && visualByKey.get(selectedKey)?.isCluster ? visualByKey.get(selectedKey) : null
    const selRaw = !selCluster && selectedKey ? nodeByKey.get(selectedKey) : null

    const hasSelection = Boolean(selCluster || selRaw)
    sideEl.classList.toggle('compact', !hasSelection && !sheetExpanded)
    sideEl.classList.toggle('expanded', sheetExpanded)

    const sheetBar = `
      <div class="myc-sheet-bar">
        <span class="sw-eyebrow">${selCluster ? 'CLUSTER' : selRaw ? esc(selRaw.kind.toUpperCase()) : 'LEGEND'}</span>
        <div class="myc-sheet-grip" aria-hidden="true"></div>
        <button class="myc-sheet-toggle" id="myc-sheet-toggle">${sheetExpanded ? 'Collapse ↓' : 'Expand ↑'}</button>
      </div>
    `

    if (selCluster) {
      const sortedMembers = [...selCluster.members].sort((a, b) => {
        const da = a.date || ''
        const db = b.date || ''
        if (da !== db) return db.localeCompare(da)
        return a.label.localeCompare(b.label)
      })
      const connectedVisual = visualEdges.filter((e) => e.from === selCluster.key || e.to === selCluster.key)

      sideEl.innerHTML = `
        ${sheetBar}
        <div class="sw-eyebrow">${esc(selCluster.kind.toUpperCase())} CLUSTER · ${sortedMembers.length} ITEMS</div>
        <h3>${esc(selCluster.title)}</h3>
        <p class="fv-meta">${esc(selCluster.sub)}</p>
        <div class="sw-eyebrow" style="margin-top:14px">ITEMS IN CLUSTER (CLICK TO INSPECT)</div>
        <ul class="myc-cluster-list">
          ${sortedMembers.map((m) => {
            const has3D = m.kind === 'place' || store.placementByEntity.has(m.id)
            return `<li class="myc-member-row">
              <button class="myc-member-btn" data-member-inspect="${esc(m.kind)}:${esc(m.id)}">
                <span>${esc(m.date || m.sub || m.kind)}</span>
                <strong>${esc(m.label)}</strong>
              </button>
              ${has3D ? `<button class="myc-member-walk" data-member-walk="${esc(m.kind)}:${esc(m.id)}" title="Walk to item in 3D">3D →</button>` : ''}
            </li>`
          }).join('')}
        </ul>
        ${connectedVisual.length ? `
          <div class="sw-eyebrow" style="margin-top:16px">CONNECTED THREADS (${connectedVisual.length})</div>
          <ul class="myc-list">${connectedVisual.slice(0, 14).map((e) => {
            const otherKey = e.from === selCluster.key ? e.to : e.from
            const other = visualByKey.get(otherKey)
            return other ? `<li><button data-jump="${esc(other.key)}"><span>${esc(e.rel)}${e.count > 1 ? ` · ×${e.count}` : ''}</span> <strong>${esc(other.label)}</strong></button></li>` : ''
          }).join('')}</ul>
        ` : ''}
      `
    } else if (selRaw) {
      const selEdges = rawEdges.filter((e) => e.from === selRaw.key || e.to === selRaw.key)
      const canWalk = selRaw.kind === 'place' || store.placementByEntity.has(selRaw.id)
      const ownerVisualKey = rawToVisual.get(selRaw.key)
      const ownerCluster = ownerVisualKey && ownerVisualKey !== selRaw.key ? visualByKey.get(ownerVisualKey) : null

      sideEl.innerHTML = `
        ${sheetBar}
        <div class="sw-eyebrow">${esc(selRaw.kind.toUpperCase())}</div>
        <h3>${esc(selRaw.label)}</h3>
        <p class="fv-meta">${esc(selRaw.sub)}</p>
        <div class="myc-acts">
          ${canWalk ? `<button id="myc-walk" class="primary">Walk there in 3D →</button>` : ''}
          ${selRaw.kind !== 'place' ? `<button id="myc-inspect">Inspect provenance</button>` : ''}
          ${ownerCluster ? `<button data-jump="${esc(ownerCluster.key)}">Cluster: ${esc(ownerCluster.label)}</button>` : ''}
        </div>
        <div class="sw-eyebrow" style="margin-top:16px">CONNECTED THREADS (${selEdges.length})</div>
        <ul class="myc-list">${selEdges.slice(0, 24).map((e) => {
          const other = nodeByKey.get(e.from === selRaw.key ? e.to : e.from)
          return other ? `<li><button data-jump="${esc(other.key)}"><span>${esc(e.rel)}</span> <strong>${esc(other.label)}</strong></button></li>` : ''
        }).join('')}</ul>
      `
    } else {
      sideEl.innerHTML = `
        ${sheetBar}
        <div class="sw-eyebrow">LEGEND · CLICK A KIND TO FILTER</div>
        <ul class="myc-legend">
          ${Object.entries(KIND_COLOR)
            .filter(([k]) => (kindCounts[k] ?? 0) > 0)
            .map(([k, c]) => `<li>
              <button class="myc-legend-btn" data-legend-kind="${k}">
                <span class="myc-legend-left"><i style="background:${c}"></i>${k === 'text' ? 'WRITING' : k.toUpperCase()}</span>
                <span class="myc-legend-cnt">${kindCounts[k]}</span>
              </button>
            </li>`).join('')}
        </ul>
        <p class="fv-meta" style="margin-top:12px">Click any node or numbered cluster to explore its threads, inspect member records directly, or walk to its wall in 3D. Drag to pan; scroll or pinch to zoom.</p>
      `
    }

    sideEl.querySelector('#myc-sheet-toggle')?.addEventListener('click', () => {
      sheetExpanded = !sheetExpanded
      sideEl.classList.toggle('expanded', sheetExpanded)
      sideEl.classList.toggle('compact', !hasSelection && !sheetExpanded)
      const btn = sideEl.querySelector('#myc-sheet-toggle')
      if (btn) btn.textContent = sheetExpanded ? 'Collapse ↓' : 'Expand ↑'
    })

    sideEl.querySelectorAll('[data-legend-kind]').forEach((b) => {
      b.addEventListener('click', () => {
        filterKind = filterKind === b.dataset.legendKind ? 'all' : b.dataset.legendKind
        resetView()
        render()
      })
    })

    sideEl.querySelectorAll('[data-jump]').forEach((b) => {
      b.addEventListener('click', () => {
        selectedKey = b.dataset.jump
        render()
      })
    })

    sideEl.querySelectorAll('[data-member-inspect]').forEach((b) => {
      b.addEventListener('click', () => {
        const raw = b.dataset.memberInspect
        const idx = raw.indexOf(':')
        const kind = raw.slice(0, idx)
        const id = raw.slice(idx + 1)
        close()
        onInspect?.(kind, id)
      })
    })

    sideEl.querySelectorAll('[data-member-walk]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation()
        const raw = b.dataset.memberWalk
        const idx = raw.indexOf(':')
        const kind = raw.slice(0, idx)
        const id = raw.slice(idx + 1)
        close()
        onWalkTo?.(kind, id)
      })
    })

    sideEl.querySelector('#myc-walk')?.addEventListener('click', () => {
      if (!selRaw) return
      close()
      onWalkTo?.(selRaw.kind, selRaw.id)
    })

    sideEl.querySelector('#myc-inspect')?.addEventListener('click', () => {
      if (!selRaw) return
      close()
      onInspect?.(selRaw.kind, selRaw.id)
    })
  }

  function open(focusKey = null) {
    if (focusKey) selectedKey = focusKey
    el.classList.add('open')
    render()
  }

  function close() {
    el.classList.remove('open')
    onClose?.()
  }

  return { open, close, render, isOpen: () => el.classList.contains('open') }
}
