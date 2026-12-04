// Discoverable Mobile 3D Touch Control Overlay.
// Activates only on touch-capable devices when 3D walk mode is visible.
// Provides a bottom-left translucent thumbstick ("MOVE"), a compact gesture pill,
// and bottom-right "Rooms" + "2D View" buttons so mobile visitors never feel trapped in 3D.
// All .thud-* styles and --z-* stacking tokens live in src/style.css.

const MAX_RADIUS = 48

function isTouchCapable() {
  return typeof window !== 'undefined' && ('ontouchstart' in window || (navigator.maxTouchPoints ?? 0) > 0)
}

export function createTouchHud({ onStickChange, onReturnToCard, getRooms, onSelectRoom, onOpenSheet } = {}) {
  let root = null
  let padEl = null
  let knobEl = null
  let pillEl = null
  let actionsEl = null
  let roomsBtn = null
  let cardBtn = null
  let sheetEl = null
  let sheetListEl = null
  let visible = false
  let destroyed = false
  let activePointerId = null
  let originX = 0
  let originY = 0

  function resetStick() {
    if (activePointerId === null) return
    activePointerId = null
    padEl?.classList.remove('active')
    if (knobEl) knobEl.style.transform = 'translate3d(0, 0, 0)'
    onStickChange?.(null)
  }

  function updateStick(clientX, clientY) {
    const rawX = clientX - originX
    const rawY = clientY - originY
    const dist = Math.hypot(rawX, rawY)
    const clamped = Math.min(dist, MAX_RADIUS)
    const scale = dist > 0 ? clamped / dist : 0
    const px = rawX * scale
    const py = rawY * scale

    if (knobEl) {
      knobEl.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`
    }
    onStickChange?.({
      dx: +(px / MAX_RADIUS).toFixed(4),
      dy: +(py / MAX_RADIUS).toFixed(4),
    })
  }

  function onPadDown(e) {
    e.preventDefault()
    e.stopPropagation()
    if (activePointerId !== null) return
    activePointerId = e.pointerId
    padEl?.setPointerCapture?.(e.pointerId)
    padEl?.classList.add('active')
    pillEl?.classList.add('faded')

    const rect = padEl.getBoundingClientRect()
    originX = rect.left + rect.width / 2
    originY = rect.top + rect.height / 2
    updateStick(e.clientX, e.clientY)
  }

  function onPadMove(e) {
    if (e.pointerId !== activePointerId) return
    e.preventDefault()
    e.stopPropagation()
    updateStick(e.clientX, e.clientY)
  }

  function onPadEnd(e) {
    if (e.pointerId !== activePointerId) return
    e.preventDefault()
    e.stopPropagation()
    resetStick()
  }

  function isSheetOpen() {
    return Boolean(sheetEl && sheetEl.classList.contains('open'))
  }

  function closeRoomSheet() {
    sheetEl?.classList.remove('open')
  }

  function openRoomSheet(e) {
    e.preventDefault()
    e.stopPropagation()
    resetStick()
    onOpenSheet?.()
    if (!sheetEl || !sheetListEl) return
    const rooms = typeof getRooms === 'function' ? getRooms() : []
    sheetListEl.replaceChildren()
    for (const rm of rooms) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = rm.here ? 'thud-room-item here' : 'thud-room-item'
      const titleSpan = document.createTextNode(rm.title)
      btn.append(titleSpan)
      if (rm.here) {
        const badge = document.createElement('span')
        badge.textContent = 'Here'
        btn.append(badge)
      }
      btn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        closeRoomSheet()
        onSelectRoom?.(rm.id)
      })
      sheetListEl.append(btn)
    }
    sheetEl.classList.add('open')
  }

  function onCardDown(e) {
    e.stopPropagation()
  }

  function onCardClick(e) {
    e.preventDefault()
    e.stopPropagation()
    resetStick()
    closeRoomSheet()
    onReturnToCard?.()
  }

  function ensureMounted() {
    if (root || destroyed || typeof document === 'undefined') return

    root = document.createElement('div')
    root.className = 'thud-root'
    root.setAttribute('aria-label', 'Touch navigation controls')

    padEl = document.createElement('div')
    padEl.className = 'thud-pad'
    padEl.setAttribute('role', 'application')
    padEl.setAttribute('aria-label', 'Move thumbstick')

    knobEl = document.createElement('div')
    knobEl.className = 'thud-knob'

    const labelEl = document.createElement('span')
    labelEl.className = 'thud-label'
    labelEl.textContent = 'MOVE'

    padEl.append(knobEl, labelEl)

    pillEl = document.createElement('div')
    pillEl.className = 'thud-pill'
    pillEl.textContent = 'Drag right to look · Tap any work'

    actionsEl = document.createElement('div')
    actionsEl.className = 'thud-actions'

    if (typeof getRooms === 'function' && typeof onSelectRoom === 'function') {
      roomsBtn = document.createElement('button')
      roomsBtn.type = 'button'
      roomsBtn.className = 'thud-rooms-btn'
      roomsBtn.textContent = 'Rooms'
      roomsBtn.setAttribute('aria-label', 'Switch gallery room')
      actionsEl.append(roomsBtn)
    }

    cardBtn = document.createElement('button')
    cardBtn.type = 'button'
    cardBtn.className = 'thud-card-btn'
    cardBtn.textContent = '2D View'
    cardBtn.setAttribute('aria-label', 'Return to 2D room view')
    actionsEl.append(cardBtn)

    sheetEl = document.createElement('div')
    sheetEl.className = 'thud-room-sheet'
    sheetEl.setAttribute('role', 'dialog')
    sheetEl.setAttribute('aria-modal', 'true')
    sheetEl.setAttribute('aria-label', 'Switch gallery room')
    const panel = document.createElement('div')
    panel.className = 'thud-room-panel'
    const head = document.createElement('div')
    head.className = 'thud-room-head'
    const headTitle = document.createElement('span')
    headTitle.textContent = 'Jump to Room'
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'thud-room-close'
    closeBtn.textContent = 'Close'
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closeRoomSheet() })
    head.append(headTitle, closeBtn)
    sheetListEl = document.createElement('div')
    sheetListEl.className = 'thud-room-list'
    panel.append(head, sheetListEl)
    sheetEl.append(panel)
    sheetEl.addEventListener('click', (e) => {
      if (e.target === sheetEl) closeRoomSheet()
    })

    root.append(padEl, pillEl, actionsEl, sheetEl)
    document.body.appendChild(root)

    padEl.addEventListener('pointerdown', onPadDown)
    padEl.addEventListener('pointermove', onPadMove)
    padEl.addEventListener('pointerup', onPadEnd)
    padEl.addEventListener('pointercancel', onPadEnd)
    padEl.addEventListener('lostpointercapture', onPadEnd)
    if (roomsBtn) {
      roomsBtn.addEventListener('pointerdown', onCardDown)
      roomsBtn.addEventListener('click', openRoomSheet)
    }
    cardBtn.addEventListener('pointerdown', onCardDown)
    cardBtn.addEventListener('click', onCardClick)
  }

  function setVisible(show) {
    if (destroyed) return
    const next = Boolean(show) && isTouchCapable()
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('touch-3d-active', next)
    }
    if (!next) {
      visible = false
      resetStick()
      closeRoomSheet()
      root?.classList.remove('visible')
      return
    }
    ensureMounted()
    visible = true
    pillEl?.classList.remove('faded')
    root?.classList.add('visible')
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    visible = false
    if (typeof document !== 'undefined') {
      document.body.classList.remove('touch-3d-active')
    }
    resetStick()
    closeRoomSheet()
    if (padEl) {
      padEl.removeEventListener('pointerdown', onPadDown)
      padEl.removeEventListener('pointermove', onPadMove)
      padEl.removeEventListener('pointerup', onPadEnd)
      padEl.removeEventListener('pointercancel', onPadEnd)
      padEl.removeEventListener('lostpointercapture', onPadEnd)
    }
    if (roomsBtn) {
      roomsBtn.removeEventListener('pointerdown', onCardDown)
      roomsBtn.removeEventListener('click', openRoomSheet)
    }
    if (cardBtn) {
      cardBtn.removeEventListener('pointerdown', onCardDown)
      cardBtn.removeEventListener('click', onCardClick)
    }
    root?.remove()
    root = null
    padEl = null
    knobEl = null
    pillEl = null
    actionsEl = null
    roomsBtn = null
    cardBtn = null
    sheetEl = null
    sheetListEl = null
  }

  return {
    setVisible,
    isVisible: () => visible,
    isSheetOpen,
    closeSheet: closeRoomSheet,
    destroy,
  }
}
