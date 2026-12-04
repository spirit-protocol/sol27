// Guided Exhibition Walk Card Stack (?walk=<slug>).
// Turns a wall QR scan into a beginning-to-end 5–6 stop reading sequence driven strictly
// from the agent's declarative record (`rec.walks` / `walk-manifest.json`), with zero WebGL
// loaded until the visitor taps "Walk this room in 3D".
import { esc } from './record-store.js'

export function createWalkView(el, { getStore, isStaticBundle, onInspect, onEnter3D, onExitToRooms }) {
  let activeWalk = null
  let stepIndex = 0
  let touchStartX = null
  let touchStartY = null

  function resolveWalk(slug) {
    const store = getStore?.()
    if (!store) return null
    const rec = store.raw
    const clean = String(slug ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    const walks = rec.walks ?? []
    const exact = walks.find((w) => w.slug === clean)
    if (exact) return exact

    // Graceful room-based fallback: if ?walk=<room-slug> matches a listed room, synthesize an ordered walk
    const room = (rec.places ?? []).filter((p) => p && !p.unlisted).find((p) => {
      const pSlug = String(p.title ?? p.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
      return p.id === clean || pSlug === clean || p.id === `body-${clean}`
    })
    if (room && (room.items ?? []).length) {
      const stops = (room.items ?? [])
        .filter((it) => it.entityKind === 'work')
        .slice(0, 6)
        .map((it) => store.get('work', it.entityId))
        .filter(Boolean)
        .map((w) => ({
          kind: 'work',
          id: w.id,
          address: `#/work/${w.id}`,
          title: w.title,
          subtitle: w.subtitle ?? null,
          caption: w.note?.value ?? w.medium?.value ?? null,
          image: w.wallImage ?? w.image ?? null,
          inspectImage: w.image ?? null,
          counterpartImage: w.counterpartWallImage ?? w.counterpartImage ?? null,
          counterpartLabel: w.counterpartLabel ?? null,
          placeId: room.id,
          roomTitle: room.title,
        }))
      if (stops.length) {
        return { slug: clean, title: room.title, subtitle: room.roomLabel ?? null, authored: false, stops }
      }
    }
    return walks[0] ?? null
  }

  function mediaSrc(url, fallback = null) {
    if (!url) return fallback ?? null
    if (isStaticBundle?.()) return fallback ?? url
    if (/^\.?\/(?:media\/sha256|api\/generations\/img)\//i.test(url) && !url.includes('?w=')) {
      return `${url}?w=1024`
    }
    return url
  }

  function render() {
    const store = getStore?.()
    if (!store || !activeWalk || !activeWalk.stops?.length) return
    const stops = activeWalk.stops
    stepIndex = Math.max(0, Math.min(stops.length - 1, stepIndex))
    const stop = stops[stepIndex]
    const isFirst = stepIndex === 0
    const isLast = stepIndex === stops.length - 1
    const pct = Math.round(((stepIndex + 1) / stops.length) * 100)

    const mainImg = mediaSrc(stop.inspectImage ?? stop.image, stop.image)
    const cpImg = mediaSrc(stop.counterpartImage, stop.counterpartImage)

    let mediaHtml = ''
    if (mainImg && cpImg) {
      mediaHtml = `<div class="wv-pair">
        <figure><img src="${esc(mainImg)}" decoding="async" alt="${esc(stop.title)}" /></figure>
        <figure><img src="${esc(cpImg)}" decoding="async" alt="${esc(stop.counterpartLabel ?? 'Counterpart')}" /></figure>
      </div>`
    } else if (mainImg) {
      mediaHtml = `<div class="wv-single"><img src="${esc(mainImg)}" decoding="async" alt="${esc(stop.title)}" /></div>`
    }

    el.innerHTML = `
      <div class="wv-shell">
        <header class="wv-head">
          <div class="wv-head-meta">
            <span class="wv-agent">${esc(store.raw.agent.name)}</span>
            <span class="wv-step-count">${stepIndex + 1} / ${stops.length}</span>
          </div>
          <div class="wv-head-row">
            <div>
              <h1 class="wv-walk-title">${esc(activeWalk.title)}</h1>
              ${activeWalk.subtitle ? `<p class="wv-walk-sub">${esc(activeWalk.subtitle)}</p>` : ''}
            </div>
            <button id="wv-exit" class="wv-ghost-btn">All Rooms</button>
          </div>
          <div class="wv-progress" role="progressbar" aria-valuenow="${stepIndex + 1}" aria-valuemin="1" aria-valuemax="${stops.length}">
            <div class="wv-progress-fill" style="width:${pct}%"></div>
          </div>
        </header>

        <main class="wv-stage" id="wv-stage">
          <article class="wv-card">
            ${mediaHtml}
            <div class="wv-body">
              ${stop.roomTitle ? `<div class="wv-room-tag">${esc(stop.roomTitle)}</div>` : ''}
              <h2>${esc(stop.title)}</h2>
              ${stop.subtitle ? `<div class="wv-sub">${esc(stop.subtitle)}</div>` : ''}
              ${stop.caption ? `<p class="wv-caption">${esc(stop.caption)}</p>` : ''}
              <div class="wv-card-actions">
                ${stop.kind !== 'place' ? `<button id="wv-details">Details &amp; Lineage</button>` : ''}
                ${stop.placeId ? `<button id="wv-walk-3d" class="wv-3d-btn">Walk this room in 3D</button>` : ''}
              </div>
            </div>
          </article>
        </main>

        <footer class="wv-nav">
          <button id="wv-prev" ${isFirst ? 'disabled' : ''}>← Previous</button>
          <div class="wv-dots" aria-label="Walk stops">
            ${stops.map((s, i) => `<button class="wv-dot ${i === stepIndex ? 'on' : ''}" data-wv-dot="${i}" aria-label="Stop ${i + 1}: ${esc(s.title)}"></button>`).join('')}
          </div>
          ${isLast
            ? `<button id="wv-finish" class="wv-primary-btn">Explore Archive →</button>`
            : `<button id="wv-next" class="wv-primary-btn">Next →</button>`}
        </footer>
      </div>
    `

    el.querySelector('#wv-exit')?.addEventListener('click', () => onExitToRooms?.(stop.placeId))
    el.querySelector('#wv-finish')?.addEventListener('click', () => onExitToRooms?.(stop.placeId))
    el.querySelector('#wv-prev')?.addEventListener('click', () => setStep(stepIndex - 1, { push: true }))
    el.querySelector('#wv-next')?.addEventListener('click', () => setStep(stepIndex + 1, { push: true }))
    el.querySelector('#wv-details')?.addEventListener('click', () => onInspect?.(stop.kind, stop.id))
    el.querySelector('#wv-walk-3d')?.addEventListener('click', () => onEnter3D?.(stop.placeId))
    el.querySelectorAll('[data-wv-dot]').forEach((d) => {
      d.addEventListener('click', () => setStep(Number(d.dataset.wvDot), { push: true }))
    })

    const stage = el.querySelector('#wv-stage')
    stage?.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return
      touchStartX = e.touches[0].clientX
      touchStartY = e.touches[0].clientY
    }, { passive: true })
    stage?.addEventListener('touchend', (e) => {
      if (touchStartX == null || !e.changedTouches.length) return
      const dx = e.changedTouches[0].clientX - touchStartX
      const dy = e.changedTouches[0].clientY - touchStartY
      touchStartX = touchStartY = null
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        if (dx < 0 && !isLast) setStep(stepIndex + 1, { push: true })
        else if (dx > 0 && !isFirst) setStep(stepIndex - 1, { push: true })
      }
    }, { passive: true })
  }

  function syncUrl({ push = false } = {}) {
    if (!activeWalk) return
    const params = new URLSearchParams(location.search)
    params.set('walk', activeWalk.slug)
    if (stepIndex > 0) params.set('step', String(stepIndex + 1))
    else params.delete('step')
    params.delete('room')
    params.delete('view')
    const url = `${location.pathname}?${params.toString()}`
    const st = { walk: activeWalk.slug, step: stepIndex }
    if (push) history.pushState(st, '', url)
    else history.replaceState(st, '', url)
  }

  function setStep(idx, { push = false } = {}) {
    if (!activeWalk) return
    const next = Math.max(0, Math.min(activeWalk.stops.length - 1, idx))
    if (next === stepIndex && el.classList.contains('open')) return
    stepIndex = next
    render()
    syncUrl({ push })
  }

  function open(slug, startStep = null, { push = false } = {}) {
    const resolved = resolveWalk(slug)
    if (!resolved) return false
    activeWalk = resolved
    let initialIdx = 0
    if (startStep != null) {
      initialIdx = Number(startStep) || 0
    } else if (typeof location !== 'undefined') {
      const qp = new URLSearchParams(location.search).get('step')
      const legacyHash = /^#\/walk\/[\w-]+\/(\d+)/.exec(location.hash)?.[1]
      const rawStep = qp ?? legacyHash
      if (rawStep != null) initialIdx = Math.max(0, (Number(rawStep) || 1) - 1)
    }
    stepIndex = Math.max(0, Math.min(resolved.stops.length - 1, initialIdx))
    el.classList.add('open')
    render()
    syncUrl({ push })
    return true
  }

  function close() {
    el.classList.remove('open')
  }

  return {
    open,
    close,
    setStep,
    isOpen: () => el.classList.contains('open'),
    activeSlug: () => activeWalk?.slug ?? null,
    currentStep: () => stepIndex,
  }
}
