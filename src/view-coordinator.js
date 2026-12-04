// Unified Surface, Modal Stack, Escape Unwinder & Global Media Arbiter for SolWorld (Wave A).
//
// Architecture:
//   - Tier 1 Surface ('3d' | 'card' | 'walk' | 'viewing-2d') + sticky prefer2D flag
//     (initialized true on <= 760px or ?view=card, cleared ONLY on explicit enter3D() so
//     visiting 2D Viewing Room on mobile never causes subsequent room taps to boot 3D WebGL).
//   - Tier 2 Exclusive Modal Coordination: opening any modal closes moreMenu, touchSheet,
//     and welcome; opening any full-screen modal closes competing full modals and pushes
//     modal history state ({ modal }) so iOS Safari swipe-back closes the modal instead of
//     exiting SolWorld.
//   - Layered Escape Unwinding: one Escape press closes ONLY the single topmost layer:
//     moreMenu -> touchSheet -> welcome -> search -> inspector ->
//     (encounter | map | archive | mycelium | flat | pack) -> viewing-2d theater (if 3D active).
//   - Global Media Arbiter: capture-phase 'play' listener ensuring Guided Tour audio,
//     3D Viewing Room video, Inspector Forecast Reels, and 2D Viewing Room never talk over each other.

import { isEntityOrArchiveHash } from './url-router.js'

export function createViewCoordinator({
  initialPrefer2D = false,
  isTouchDevice = false,
  hudMoreMenu = null,
  btnMore = null,
  campusAxisBar = null,
  getStore,
  getNames,
  getLoadedRoom,
  hasRenderer,
  clearScreeningDock,
  onSurfaceChange,
  onClearEntityHash,
  getViews,
  onNavigate3D,
  onSelectCardRoom,
  onOpenViewing2D,
  onExitViewing2DTo3D,
} = {}) {
  let surface = initialPrefer2D ? 'card' : '3d'
  let prefer2D = Boolean(initialPrefer2D)
  let activeFullModal = null
  let cleanupSearchViewport = null

  function views() {
    return getViews?.() ?? {}
  }

  function isMoreMenuOpen() {
    return Boolean(hudMoreMenu && hudMoreMenu.classList.contains('open'))
  }

  function setMoreMenuOpen(open) {
    if (!hudMoreMenu || !btnMore) return
    const next = Boolean(open)
    if (next) {
      const v = views()
      v.touchHud?.closeSheet?.()
    }
    hudMoreMenu.classList.toggle('open', next)
    btnMore.classList.toggle('on', next)
    btnMore.setAttribute('aria-expanded', next ? 'true' : 'false')
  }

  function bindSearchVisualViewport() {
    unbindSearchVisualViewport()
    if (typeof window === 'undefined' || !window.visualViewport || typeof document === 'undefined') return
    const vv = window.visualViewport
    const rootStyle = document.documentElement.style
    const sync = () => {
      rootStyle.setProperty('--vvh', `${Math.round(vv.height)}px`)
      rootStyle.setProperty('--vv-top', `${Math.max(0, Math.round(vv.offsetTop))}px`)
    }
    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    cleanupSearchViewport = () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      if (!views().liveEncounter?.isOpen?.()) {
        rootStyle.removeProperty('--vvh')
        rootStyle.removeProperty('--vv-top')
      }
    }
  }

  function unbindSearchVisualViewport() {
    if (cleanupSearchViewport) {
      cleanupSearchViewport()
      cleanupSearchViewport = null
    }
  }

  function setSurface(nextSurface) {
    surface = nextSurface
    const overlay2D = surface !== '3d'
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('overlay-2d-active', overlay2D)
    }
    const v = views()
    v.touchHud?.setVisible?.(Boolean(isTouchDevice && surface === '3d'))
    if (overlay2D) {
      getLoadedRoom?.('viewing-room')?.pause?.()
      clearScreeningDock?.()
      campusAxisBar?.classList.remove('on')
    }
    onSurfaceChange?.(surface)
  }

  function setPrefer2D(next) {
    prefer2D = Boolean(next)
  }

  function closeTransients({ closeWelcome = true } = {}) {
    setMoreMenuOpen(false)
    const v = views()
    v.touchHud?.closeSheet?.()
    if (closeWelcome) {
      if (v.guidedTour?.isWelcomeOpen?.()) {
        v.guidedTour.closeWelcome({ mark: true, notify: false })
      } else if (v.guidedTour?.isWelcomePending?.()) {
        v.guidedTour.cancelPendingWelcome?.()
      }
    }
  }

  function closeOtherFullModals(exceptId = null) {
    const v = views()
    if (exceptId !== 'encounter' && v.liveEncounter?.isOpen?.()) {
      v.liveEncounter.closeLiveEncounter({ skipStandGlide: true, fromPopstate: true })
    }
    if (exceptId !== 'map' && v.campusMap?.isOpen?.()) {
      v.campusMap.close()
    }
    if (exceptId !== 'archive' && v.archiveDrawer?.isOpen?.()) {
      v.archiveDrawer.close()
    }
    if (exceptId !== 'mycelium' && v.mycelium?.isOpen?.()) {
      v.mycelium.close()
    }
    if (exceptId !== 'flat' && v.flatView?.isOpen?.()) {
      v.flatView.close()
    }
    if (exceptId !== 'pack' && v.packDrawer?.isOpen?.()) {
      v.packDrawer.close()
    }
    if (exceptId !== 'search' && v.searchOverlay?.isOpen?.()) {
      unbindSearchVisualViewport()
      v.searchOverlay.close()
    }
  }

  function pushOrReplaceModalHistory(modalId, { hadPriorModal = false, fromPopstate = false } = {}) {
    if (fromPopstate || typeof history === 'undefined' || typeof location === 'undefined') return
    if (isEntityOrArchiveHash(location.hash)) return
    const baseState = (history.state && typeof history.state === 'object') ? { ...history.state } : {}
    const alreadyTagged = Boolean(baseState.modal)
    baseState.modal = modalId
    const url = `${location.pathname}${location.search}${location.hash}`
    if (hadPriorModal || alreadyTagged) {
      history.replaceState(baseState, '', url)
    } else {
      history.pushState(baseState, '', url)
    }
  }

  function stripModalFromHistory(modalId) {
    if (typeof history === 'undefined' || typeof location === 'undefined') return
    if (history.state && history.state.modal === modalId) {
      const next = { ...history.state }
      delete next.modal
      history.replaceState(next, '', `${location.pathname}${location.search}${location.hash}`)
    }
  }

  function prepareFullModalOpen(modalId, { fromPopstate = false, pushHistory = true } = {}) {
    closeTransients({ closeWelcome: true })
    const v = views()
    if (v.inspector?.isOpen?.()) {
      v.inspector.close()
      onClearEntityHash?.()
    }
    const hadPriorModal = activeFullModal !== null && activeFullModal !== modalId
    closeOtherFullModals(modalId)
    activeFullModal = modalId
    if (modalId === 'search') bindSearchVisualViewport()
    else unbindSearchVisualViewport()
    if (pushHistory) {
      pushOrReplaceModalHistory(modalId, { hadPriorModal, fromPopstate })
    }
  }

  function openModal(modalId, openArg = undefined, { fromPopstate = false } = {}) {
    const v = views()
    prepareFullModalOpen(modalId, { fromPopstate, pushHistory: modalId !== 'encounter' })
    if (modalId === 'map') v.campusMap?.open(openArg)
    else if (modalId === 'archive') v.archiveDrawer?.open(openArg)
    else if (modalId === 'mycelium') v.mycelium?.open(openArg)
    else if (modalId === 'flat') v.flatView?.open(
      ...(Array.isArray(openArg) ? openArg : (openArg !== undefined ? [openArg] : [])),
    )
    else if (modalId === 'pack') v.packDrawer?.open(openArg)
    else if (modalId === 'search') v.searchOverlay?.open(openArg)
    else if (modalId === 'encounter') {
      return v.liveEncounter?.openLiveEncounter?.(
        openArg?.url ?? '',
        openArg?.title ?? '',
        { fromPopstate },
      )
    }
    return true
  }

  function notifyModalOpened(modalId, { fromPopstate = false } = {}) {
    activeFullModal = modalId
    pushOrReplaceModalHistory(modalId, { hadPriorModal: false, fromPopstate })
  }

  function notifyModalClosed(modalId, { fromPopstate = false } = {}) {
    if (modalId === 'search') unbindSearchVisualViewport()
    if (activeFullModal === modalId) activeFullModal = null
    if (!fromPopstate) stripModalFromHistory(modalId)
  }

  function toggleModal(modalId, openArg = undefined) {
    const v = views()
    const checkOpen = {
      map: () => v.campusMap?.isOpen?.(),
      archive: () => v.archiveDrawer?.isOpen?.(),
      mycelium: () => v.mycelium?.isOpen?.(),
      flat: () => v.flatView?.isOpen?.(),
      pack: () => v.packDrawer?.isOpen?.(),
      search: () => v.searchOverlay?.isOpen?.(),
      encounter: () => v.liveEncounter?.isOpen?.(),
    }[modalId]

    if (checkOpen?.()) {
      closeModal(modalId)
      return false
    }
    return openModal(modalId, openArg)
  }

  function closeModal(modalId, { fromPopstate = false } = {}) {
    const v = views()
    if (modalId === 'encounter') {
      v.liveEncounter?.closeLiveEncounter?.({ fromPopstate })
      return
    }
    if (modalId === 'map' && v.campusMap?.isOpen?.()) v.campusMap.close()
    else if (modalId === 'archive' && v.archiveDrawer?.isOpen?.()) v.archiveDrawer.close()
    else if (modalId === 'mycelium' && v.mycelium?.isOpen?.()) v.mycelium.close()
    else if (modalId === 'flat' && v.flatView?.isOpen?.()) v.flatView.close()
    else if (modalId === 'pack' && v.packDrawer?.isOpen?.()) v.packDrawer.close()
    else if (modalId === 'search' && v.searchOverlay?.isOpen?.()) v.searchOverlay.close()
    notifyModalClosed(modalId, { fromPopstate })
  }

  function closeAllModals({ skipUrlSync = false, skipStandGlide = true } = {}) {
    closeTransients({ closeWelcome: true })
    unbindSearchVisualViewport()
    const v = views()
    if (v.liveEncounter?.isOpen?.()) {
      v.liveEncounter.closeLiveEncounter({ skipStandGlide, fromPopstate: skipUrlSync })
    }
    if (v.campusMap?.isOpen?.()) v.campusMap.close()
    if (v.archiveDrawer?.isOpen?.()) v.archiveDrawer.close()
    if (v.mycelium?.isOpen?.()) v.mycelium.close()
    if (v.flatView?.isOpen?.()) v.flatView.close()
    if (v.packDrawer?.isOpen?.()) v.packDrawer.close()
    if (v.searchOverlay?.isOpen?.()) v.searchOverlay.close()
    if (v.inspector?.isOpen?.()) {
      v.inspector.close()
      if (!skipUrlSync) onClearEntityHash?.()
    }
    const prevModal = activeFullModal
    activeFullModal = null
    if (!skipUrlSync && prevModal) stripModalFromHistory(prevModal)
  }

  function openInspector(kind, id, item = null, opts = {}) {
    closeTransients({ closeWelcome: true })
    const v = views()
    if (v.searchOverlay?.isOpen?.()) {
      v.searchOverlay.close()
      notifyModalClosed('search', { fromPopstate: true })
    }
    v.inspector?.open(kind, id, item, opts)
  }

  function closeInspector({ fromPopstate = false } = {}) {
    const v = views()
    if (v.inspector?.isOpen?.()) {
      v.inspector.close()
      if (!fromPopstate) onClearEntityHash?.()
    }
  }

  function openWelcomeExplicit() {
    setMoreMenuOpen(false)
    const v = views()
    v.touchHud?.closeSheet?.()
    closeOtherFullModals(null)
    if (v.inspector?.isOpen?.()) {
      v.inspector.close()
      onClearEntityHash?.()
    }
    activeFullModal = null
    return v.guidedTour?.openWelcome?.()
  }

  function handleModalPopstate(ev) {
    const wantedModal = ev?.state?.modal ?? null
    const v = views()
    const currentlyOpen =
      (v.liveEncounter?.isOpen?.() && 'encounter') ||
      (v.campusMap?.isOpen?.() && 'map') ||
      (v.archiveDrawer?.isOpen?.() && 'archive') ||
      (v.mycelium?.isOpen?.() && 'mycelium') ||
      (v.flatView?.isOpen?.() && 'flat') ||
      (v.packDrawer?.isOpen?.() && 'pack') ||
      (v.searchOverlay?.isOpen?.() && 'search') ||
      null

    if (currentlyOpen && currentlyOpen !== wantedModal) {
      closeModal(currentlyOpen, { fromPopstate: true })
      if (wantedModal) {
        openModal(wantedModal, undefined, { fromPopstate: true })
      }
      return true
    }

    if (!currentlyOpen && wantedModal) {
      openModal(wantedModal, undefined, { fromPopstate: true })
      return true
    }

    return false
  }

  function handleEscape() {
    const v = views()
    // 1. HUD More menu
    if (isMoreMenuOpen()) {
      setMoreMenuOpen(false)
      return true
    }
    // 2. Mobile 3D Touch HUD Rooms sheet
    if (v.touchHud?.isSheetOpen?.()) {
      v.touchHud.closeSheet()
      return true
    }
    // 3. Welcome Card
    if (v.guidedTour?.isWelcomeOpen?.()) {
      v.guidedTour.closeWelcome({ mark: true })
      return true
    }
    // 4. Search Overlay
    if (v.searchOverlay?.isOpen?.()) {
      closeModal('search')
      return true
    }
    // 5. Provenance Inspector
    if (v.inspector?.isOpen?.()) {
      closeInspector()
      return true
    }
    // 6. Full-screen / seated modals
    if (v.liveEncounter?.isOpen?.()) {
      v.liveEncounter.closeLiveEncounter()
      return true
    }
    if (v.campusMap?.isOpen?.()) {
      closeModal('map')
      return true
    }
    if (v.archiveDrawer?.isOpen?.()) {
      closeModal('archive')
      return true
    }
    if (v.mycelium?.isOpen?.()) {
      closeModal('mycelium')
      return true
    }
    if (v.flatView?.isOpen?.()) {
      closeModal('flat')
      return true
    }
    if (v.packDrawer?.isOpen?.()) {
      closeModal('pack')
      return true
    }
    // 7. 2D Viewing Room theater back to 3D Screening Room if WebGL renderer is active
    if (surface === 'viewing-2d' && v.viewingRoomView?.isOpen?.() && hasRenderer?.() && !prefer2D) {
      onExitViewing2DTo3D?.()
      return true
    }
    return false
  }

  function navigateToPlace(placeId, { push = true, quickCrossfade = false } = {}) {
    if (!placeId) return
    closeTransients({ closeWelcome: true })

    if (placeId === '__campus__') {
      if (prefer2D) {
        openModal('map')
      } else {
        closeOtherFullModals(null)
        activeFullModal = null
        onNavigate3D?.('__campus__', false, { push, quickCrossfade })
      }
      return
    }

    const names = getNames?.() ?? []
    if (placeId === 'archive-vault' && prefer2D) {
      closeOtherFullModals(null)
      activeFullModal = null
      if (names.includes('archive-vault')) {
        onSelectCardRoom?.('archive-vault', { push })
      } else {
        views().guidedTour?.updateRoom?.('archive-vault')
        openModal('archive')
      }
      return
    }

    if (!names.includes(placeId)) return
    closeOtherFullModals(null)
    activeFullModal = null

    const placeRec = getStore?.()?.get('place', placeId)
    if (prefer2D) {
      if (placeRec?.kind === 'viewing-room') {
        onOpenViewing2D?.(placeId, { push })
      } else {
        onSelectCardRoom?.(placeId, { push })
      }
    } else {
      onNavigate3D?.(placeId, false, { push, quickCrossfade })
    }
  }

  function hasAnyBlockingModal() {
    const v = views()
    return Boolean(
      v.guidedTour?.isWelcomeOpen?.() ||
      v.touchHud?.isSheetOpen?.() ||
      v.liveEncounter?.isOpen?.() ||
      v.campusMap?.isOpen?.() ||
      v.searchOverlay?.isOpen?.() ||
      v.mycelium?.isOpen?.() ||
      v.flatView?.isOpen?.() ||
      v.packDrawer?.isOpen?.() ||
      v.archiveDrawer?.isOpen?.()
    )
  }

  function uiBlocking() {
    const v = views()
    const mobileInspector = Boolean(
      v.inspector?.isOpen?.() && typeof innerWidth !== 'undefined' && innerWidth <= 760,
    )
    return surface !== '3d' || hasAnyBlockingModal() || mobileInspector
  }

  function isIdleAttractBlocked() {
    const v = views()
    return Boolean(
      uiBlocking() ||
      v.inspector?.isOpen?.() ||
      v.touchHud?.isSheetOpen?.() ||
      v.guidedTour?.isWelcomePending?.() ||
      isMoreMenuOpen()
    )
  }

  function canAutoOpenWelcome() {
    const v = views()
    return Boolean(
      !hasAnyBlockingModal() &&
      !v.inspector?.isOpen?.() &&
      !isMoreMenuOpen() &&
      surface !== 'walk'
    )
  }

  // ── Global Media Arbiter ───────────────────────────────────────────────────
  function pauseOtherMedia(exceptEl = null) {
    const v = views()
    const activeGuideAudio = v.guidedTour?.getActiveAudio?.() ?? null
    if (!exceptEl || exceptEl !== activeGuideAudio) {
      v.guidedTour?.pauseAudio?.()
    }
    if (typeof document !== 'undefined') {
      document.querySelectorAll('video, audio').forEach((media) => {
        if (media !== exceptEl && !media.paused) {
          try {
            media.pause()
          } catch {
            // Ignore pause errors
          }
        }
      })
      // If a non-3D-screen element started playing, also ensure 3D Viewing Room state syncs paused
      if (!exceptEl || exceptEl.parentElement !== document.body) {
        getLoadedRoom?.('viewing-room')?.pause?.()
      }
    }
  }

  function onDocumentMediaPlay(e) {
    const target = e.target
    if (!target || (target.tagName !== 'VIDEO' && target.tagName !== 'AUDIO')) return
    pauseOtherMedia(target)
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('play', onDocumentMediaPlay, true)
  }

  return {
    getSurface: () => surface,
    setSurface,
    isOverlay2D: () => surface !== '3d',
    getPrefer2D: () => prefer2D,
    setPrefer2D,
    isMoreMenuOpen,
    setMoreMenuOpen,
    closeTransients,
    prepareFullModalOpen,
    openModal,
    closeModal,
    toggleModal,
    closeAllModals,
    notifyModalOpened,
    notifyModalClosed,
    openInspector,
    closeInspector,
    openWelcomeExplicit,
    handleModalPopstate,
    handleEscape,
    navigateToPlace,
    uiBlocking,
    isIdleAttractBlocked,
    canAutoOpenWelcome,
    pauseOtherMedia,
  }
}
