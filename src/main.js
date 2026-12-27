// sol27 Spatial Museum: One Plain-Git Record, Multiple Renderings (2D Mobile/QR Card + Walkable 3D Rooms + Flat Catalogue).
// Architecture:
//   - Canonical plain-Git record (`git-record`) is compiled on demand with strict public/private scope fencing.
//   - Three.js (412 KB), 3D room builders, and Spark (3 MB) are dynamically imported ONLY when
//     entering 3D mode — phones landing on 2D QR Cards download zero Three.js or WebGL code.
//   - Off-screen 3D rooms are disposed on switch to bound GPU/RAM usage.
//   - URL routing (url-router.js), surface/modal/media coordination (view-coordinator.js),
//     and seated Live Encounter (live-encounter.js) keep shell state deterministic.
import { loadRecord, applySkin } from './record-store.js'

const PLACES = {}
const ORDER = []
function registerPlace(id, cfg) {
  PLACES[id] = cfg
}
import { createCardView } from './card-view.js'
import { createWalkView } from './walk-view.js'
import { createSearchOverlay } from './search-overlay.js'
import { createTouchHud } from './touch-hud.js'
import { createInspector } from './inspector.js'
import { createNetworkGraph } from './network-graph.js'
import { createCampusMap } from './campus-map.js'
import * as campusLayout from './campus-layout.js'
import { createFlatView } from './flat-view.js'
import { createArchiveDrawer } from './archive-drawer.js'
import { createGuidedTour } from './guided-tour.js'
import { getInitialUrlSnapshot, createUrlRouter } from './url-router.js'
import { createViewCoordinator } from './view-coordinator.js'
import { createLiveEncounter } from './live-encounter.js'
import { labelsFor } from './vocabulary.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[c]))

const bootUrl = getInitialUrlSnapshot()
const $ = (id) => document.getElementById(id)
const veil = $('veil'), bootStatus = $('boot-status'), nameEl = $('name'), hintEl = $('hint'), nav = $('places')
const hud = $('hud'), hudAgent = $('hud-agent'), hudPlace = $('hud-place'), hudStudioBadge = $('hud-studio-badge')
const campusAxisBar = $('campus-axis-bar'), screeningDock = $('screeningdock')
const epLegend = $('ep-legend'), pillarBar = $('pillar-bar'), reticleLabel = $('reticle-label')
const timebar = $('timebar'), tbDate = $('tb-date'), tbSummary = $('tb-summary'), tbStops = $('tb-stops'), tbClear = $('tb-clear')
const btnDateFilter = $('btn-date-filter')
const btnMap = $('btn-map'), btnSearch = $('btn-search'), btnMore = $('btn-more'), hudMoreMenu = $('hud-more-menu')
const btnMoreSearch = $('btn-more-search'), btnMoreArchive = $('btn-more-archive')
const btnGuide = $('btn-guide'), btnWelcome = $('btn-welcome'), guideBar = $('guide-bar'), welcomeCardEl = $('welcome-card')
const btnEncounter = $('btn-encounter'), encounterModal = $('encountermodal')
const btnCard = $('btn-card'), btnCurator = $('btn-curator'), btnNetwork = $('btn-network')
const btnThreads = $('btn-threads'), btnPack = $('btn-pack'), btnArchive = $('btn-archive')
const btnFlat = $('btn-flat'), btnShare = $('btn-share'), btnSource = $('btn-source'), btnAgent = $('btn-agent')

function shortRailTitle(pRec, fallback) {
  if (typeof pRec?.shortRailTitle === 'string' && pRec.shortRailTitle.trim()) return pRec.shortRailTitle.trim()
  const explicit = typeof pRec?.railTitle === 'string' && pRec.railTitle.trim() ? pRec.railTitle.trim() : null
  if (explicit) return explicit
  let raw = String(pRec?.title ?? fallback ?? '').trim()
  if (!raw) return ''
  raw = raw.split(/\s*[·—]\s*/)[0].trim()
  raw = raw.replace(/,\s*(?:20\d{2}|19\d{2})(?:\s*[–-]\s*(?:20\d{2}|present))?$/i, '').trim()
  const titleCasing = {
    'AI STATE SALE': 'AI State Sale',
    'RENTED GAZE': 'Rented Gaze',
    'FORECAST REELS': 'Forecast Reels',
    'GENESIS PORTRAITS': 'Genesis Portraits',
    'ENCOUNTER': 'Encounter',
  }
  if (titleCasing[raw.toUpperCase()]) raw = titleCasing[raw.toUpperCase()]
  if (raw.length > 26) {
    const cut = raw.slice(0, 25)
    const sp = cut.lastIndexOf(' ')
    raw = `${(sp > 12 ? cut.slice(0, sp) : cut).replace(/[&,:\-–—\s]+$/, '').trim()}…`
  }
  return raw
}

const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0
const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const tour = bootUrl.tour

let curatorMode = bootUrl.quiet
function syncHudButtonLabels() {
  if (btnMap) btnMap.textContent = 'Map'
  if (btnSearch) btnSearch.textContent = 'Search'
  if (btnMoreSearch) btnMoreSearch.textContent = 'Search'
  if (btnArchive) btnArchive.textContent = 'Studio Archive'
  if (btnMoreArchive) btnMoreArchive.textContent = 'Studio Archive'
  if (btnNetwork) btnNetwork.textContent = 'Network Graph'
  if (btnFlat) btnFlat.textContent = 'Full Catalogue'
  if (btnCurator) {
    btnCurator.classList.toggle('on', curatorMode)
    btnCurator.textContent = curatorMode ? 'Show Controls' : 'Hide Controls'
    if (isTouchDevice) btnCurator.style.display = 'none'
  }
}
function setCuratorMode(on) {
  curatorMode = Boolean(on)
  document.body.classList.toggle('curator-mode', curatorMode)
  syncHudButtonLabels()
}
setCuratorMode(curatorMode)

const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
const ease = (t) => t * t * t * (t * (6 * t - 15) + 10)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Lazy 3D Runtime & WebGL Renderer (Zero Three.js Loaded in 2D Card Mode!) ──
let THREE = null
let buildRecordRoomFn = null
let renderer = null
let canvas = null
let scene = null
let camera = null
let raycaster = null
let pointerNDC = null
let pointerMoved = false
let sparkModule = null
let sparkRendererAttached = false
const DPR = Math.min(devicePixelRatio, Number(bootUrl.dpr ?? 1.5))

async function ensure3DRuntime() {
  if (THREE && buildRecordRoomFn) return
  const [threeMod, rr] = await Promise.all([
    import('three'),
    import('./record-room.js'),
  ])
  THREE = threeMod
  buildRecordRoomFn = rr.buildRecordRoom
  raycaster = new THREE.Raycaster()
  pointerNDC = new THREE.Vector2(0, 0)
}

async function ensureRenderer() {
  await ensure3DRuntime()
  if (renderer) return renderer
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
  renderer.setPixelRatio(DPR)
  renderer.setSize(innerWidth, innerHeight)
  document.body.prepend(renderer.domElement)
  canvas = renderer.domElement
  scene = new THREE.Scene()
  camera = new THREE.PerspectiveCamera(58, innerWidth / innerHeight, 0.05, 400)
  camera.rotation.order = 'YXZ'
  scene.add(camera)
  bindCanvasEvents(canvas)
  startRenderLoop()
  return renderer
}

addEventListener('resize', () => {
  if (!renderer || !camera) return
  camera.aspect = innerWidth / innerHeight
  camera.updateProjectionMatrix()
  renderer.setSize(innerWidth, innerHeight)
})

// ── Boot Data Fetches (Parallelized; Legacy Gated on legacyRoutesEnabled!) ────
async function fetchJsonSafe(url, fallback = null) {
  try {
    const r = await fetch(url, { cache: 'no-cache' })
    return r.ok ? await r.json() : fallback
  } catch {
    return fallback
  }
}

const [packInfo, genSummary] = await Promise.all([
  fetchJsonSafe('./api/pack-info.json', null),
  fetchJsonSafe('./api/generations/summary.json', { available: false }),
])
const legacyAllowed = false
const legacyRequested = false
const have = {}
const packSummary = { available: false }
const packGraph = null

const frameworkUrl = packInfo?.frameworkUrl || 'https://github.com/spirit-protocol/sol27'
const frameworkLabel = packInfo?.frameworkLabel || 'Made with sol27. Raise your own.'
window.__sol27FrameworkUrl = frameworkUrl
window.__sol27FrameworkLabel = frameworkLabel
Object.assign(document.getElementById('foot-made') ?? {}, { href: frameworkUrl, textContent: frameworkLabel })

// The World this place is in: the address it was given, or the folder it stands in when that is a World that lists it.
function showWorld(href, title) {
  window.__sol27World = { href, title }
  Object.assign(document.getElementById('foot-world') ?? {}, { href, textContent: `In ${title}`, hidden: false })
}
if (/^https?:\/\//.test(packInfo?.world ?? '')) showWorld(packInfo.world, new URL(packInfo.world).host)
else if (packInfo?.staticBundle) {
  void fetchJsonSafe('../world.json', null).then((world) => {
    const id = packInfo.drivers?.gitRecord?.agentId
    if (world?.schemaVersion === 'world/1' && world.entrances?.some((e) => e.agent === id)) showWorld('../', String(world.title || 'World').slice(0, 120))
  })
}

if (hudStudioBadge) {
  hudStudioBadge.style.display = packInfo?.studioPreviewMode === true ? '' : 'none'
}

const VALID_CAMPUS_AXES = new Set(['body', 'exhibition', 'chronology', 'relationship', 'modality'])
const AXIS_LABELS = {
  body: 'Rooms',
  exhibition: 'Exhibitions',
  chronology: 'Timeline',
  relationship: 'People',
  modality: 'Mediums',
}
let campusAxis = VALID_CAMPUS_AXES.has(bootUrl.axis) ? bootUrl.axis : 'body'

const primaryAgentId = packInfo?.drivers?.gitRecord?.agentId ?? 'artist'
let activeRecordId = bootUrl.agent || primaryAgentId
let sourceMode = 'git-record'
const activeGenSummary = () => (activeRecordId === primaryAgentId ? genSummary : { available: false })
let stewardsMode = bootUrl.stewards
let store = null
let activeDate = null
let dateFilterActive = false
let dateFilterChapterLabel = ''
let threadsOn = false
let mutedPillarId = null
let names = []
let railNames = []
let lastNonCampusPlace = null
const loaded = new Map()
let here = null
let busy = false
let transitionEpoch = 0
let roomEnteredAt = 0
let doorwayCrossing = false

const me = { x: 0, y: null, z: 0, yaw: 0, pitch: 0, vx: 0, vz: 0, lookYaw: 0, lookPitch: 0 }
const held = new Set()
let stick = null, lastInput = performance.now(), guided = null, glide = null, hoveredHit = null
let nameTimer = null, hintShowTimer = null, hintHideTimer = null

const initialPrefer2D =
  (Boolean(bootUrl.requestedWalkSlug) || innerWidth <= 760 || bootUrl.wantsCardParam) &&
  !bootUrl.wants3DParam &&
  !tour &&
  !legacyRequested

function formatHumanDate(iso) {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(String(iso ?? '').trim())
  if (!m) return String(iso ?? '')
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const mo = months[Number(m[2]) - 1] ?? m[2]
  return m[3] ? `${mo} ${Number(m[3])}, ${m[1]}` : `${mo} ${m[1]}`
}

function showRoomBanner(title) {
  if (!nameEl || !title) return
  if (nameTimer) clearTimeout(nameTimer)
  nameEl.textContent = title
  nameEl.classList.add('on')
  nameTimer = setTimeout(() => {
    nameEl.classList.remove('on')
    nameTimer = null
  }, 4200)
}

function showNavigationHint() {
  if (!hintEl || viewCoordinator.isOverlay2D() || viewCoordinator.uiBlocking()) return
  if (hintShowTimer) clearTimeout(hintShowTimer)
  if (hintHideTimer) clearTimeout(hintHideTimer)
  const visiblePlaces = railNames.length ? railNames : names.filter((n) => !store?.get('place', n)?.unlisted)
  const roomIdx = visiblePlaces.indexOf(here)
  hintEl.textContent = here === '__campus__'
    ? 'World Overview · Click any room to enter · Switch views below'
    : roomIdx >= 0
      ? `Room ${roomIdx + 1} of ${visiblePlaces.length} · Drag to look · Click any work or floor · Map for Overview`
      : 'Drag to look · Click any work or floor · Click Map for Overview'
  hintShowTimer = setTimeout(() => {
    if (!viewCoordinator.uiBlocking() && !viewCoordinator.isOverlay2D()) {
      hintEl.classList.add('on')
    }
  }, 900)
  hintHideTimer = setTimeout(() => {
    hintEl.classList.remove('on')
  }, 9500)
}

// ── Screening Dock (3D Viewing Room) ─────────────────────────────────────────
let viewingRoomView = null

function fmtDockTime(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0))
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`
}

function renderScreeningDock(room, state) {
  if (!screeningDock) return
  if (!room || !state?.film) {
    screeningDock.classList.remove('on')
    screeningDock.replaceChildren()
    return
  }
  const f = state.film
  const chapters = f.chapters ?? []
  screeningDock.classList.add('on')
  screeningDock.innerHTML = `
    <div class="sd-row">
      <div class="sd-left">
        <button type="button" class="sd-btn sd-play" data-sd-act="toggle">${state.paused ? '▶ Play' : '❚❚ Pause'}</button>
        <span class="sd-time">${esc(fmtDockTime(state.currentTime))} / ${esc(f.runtimeLabel)}</span>
        <span class="sd-title">${esc(f.title)} <small>· ${esc(f.status)}</small></span>
      </div>
      <div class="sd-right">
        <button type="button" class="sd-btn${state.captionsOn ? ' on' : ''}" data-sd-act="cc">CC ${state.captionsOn ? 'ON' : 'OFF'}</button>
        ${f.urls?.lightVideo ? `<button type="button" class="sd-btn" data-sd-act="quality">${state.useLightVideo ? '540p' : '1080p'}</button>` : ''}
        <button type="button" class="sd-btn" data-sd-act="theater">Full Screen &amp; Data</button>
      </div>
    </div>
    <div class="sd-chapters">
      ${chapters.map((ch, idx) => `
        <button type="button" class="sd-ch${idx === state.activeChapterIdx ? ' on' : ''}" data-sd-seek="${esc(ch.start)}">
          <span>${esc(ch.startLabel)}</span> ${esc(ch.title)}
        </button>
      `).join('')}
    </div>
  `
}

screeningDock?.addEventListener('click', (e) => {
  const cur = loaded.get(here)
  const room = cur?.room
  if (!room || !room.togglePlay) return
  const seekBtn = e.target.closest('[data-sd-seek]')
  if (seekBtn) {
    e.stopPropagation()
    const sec = Number(seekBtn.dataset.sdSeek)
    if (Number.isFinite(sec)) room.seekTo(sec, { autoPlay: false })
    return
  }
  const actBtn = e.target.closest('[data-sd-act]')
  if (!actBtn) return
  e.stopPropagation()
  const act = actBtn.dataset.sdAct
  const st = room.getState()
  if (act === 'toggle') room.togglePlay()
  else if (act === 'cc') room.setCaptions(!st.captionsOn)
  else if (act === 'quality') room.setQuality(!st.useLightVideo)
  else if (act === 'theater') {
    const t = st.currentTime
    const wasPlaying = !st.paused
    room.pause()
    openViewingRoom(here, { push: false, filmId: st.film?.id, currentTime: t, autoPlay: wasPlaying })
  }
})

// ── Coordinator, URL Router & Live Encounter Wiring ──────────────────────────
let guidedTour = null
let walkView = null
let cardView = null
let inspector = null
let network = null
let campusMap = null
let flatView = null
let packDrawer = null
let archiveDrawer = null
let searchOverlay = null
let touchHud = null
let liveEncounter = null
let urlRouter = null

const viewCoordinator = createViewCoordinator({
  initialPrefer2D,
  isTouchDevice,
  hudMoreMenu,
  btnMore,
  campusAxisBar,
  getStore: () => store,
  getNames: () => names,
  getLoadedRoom: (id) => loaded.get(id)?.room ?? null,
  hasRenderer: () => Boolean(renderer),
  clearScreeningDock: () => renderScreeningDock(null, null),
  onSurfaceChange: () => syncDateFilterUI(),
  onClearEntityHash: () => urlRouter?.clearEntityHash(),
  getViews: () => ({
    guidedTour,
    walkView,
    cardView,
    viewingRoomView,
    inspector,
    network,
    campusMap,
    flatView,
    packDrawer,
    archiveDrawer,
    searchOverlay,
    touchHud,
    liveEncounter,
  }),
  onNavigate3D: (placeId, first, opts) => {
    viewingRoomView?.close()
    walkView?.close()
    cardView?.close()
    return go(placeId, first, opts)
  },
  onSelectCardRoom: (placeId, opts) => selectRoomInCard(placeId, opts),
  onOpenViewing2D: (placeId, opts) => openViewingRoom(placeId, opts),
  onExitViewing2DTo3D: () => {
    viewingRoomView?.close()
    viewCoordinator.setSurface('3d')
    const curRoom = loaded.get(here)?.room
    if (curRoom?.getState) renderScreeningDock(curRoom, curRoom.getState())
  },
})

function syncDateFilterUI() {
  const placeRec = here && here !== '__campus__' ? store?.get('place', here) : null
  const isTouch3D = document.body.classList.contains('touch-3d-active')
  const isOverlay2D = viewCoordinator.isOverlay2D()
  const inCampus = here === '__campus__'
  const inPracticeHall = placeRec?.kind === 'practice-hall'
  const showBar = Boolean(dateFilterActive && !isTouch3D && !isOverlay2D && !inCampus && here && placeRec?.kind !== 'viewing-room')
  timebar?.classList.toggle('on', showBar)

  if (btnDateFilter) {
    if (isOverlay2D || inCampus || !here || placeRec?.kind === 'viewing-room') {
      btnDateFilter.classList.remove('on', 'active')
    } else if (dateFilterActive && isTouch3D) {
      btnDateFilter.textContent = `Filtered: ${dateFilterChapterLabel || formatHumanDate(activeDate)} · Show all`
      btnDateFilter.classList.add('on', 'active')
    } else if (inPracticeHall && !dateFilterActive && !isTouch3D) {
      btnDateFilter.textContent = 'Filter by date'
      btnDateFilter.classList.add('on')
      btnDateFilter.classList.remove('active')
    } else {
      btnDateFilter.classList.remove('on', 'active')
    }
  }
}

function clearDateFilter() {
  dateFilterActive = false
  dateFilterChapterLabel = ''
  const latest = store?.raw?.timeline?.at(-1)?.date
  if (latest) setDate(latest)
  else syncDateFilterUI()
}

tbClear?.addEventListener('click', (e) => {
  e.stopPropagation()
  clearDateFilter()
})

btnDateFilter?.addEventListener('click', (e) => {
  e.stopPropagation()
  if (dateFilterActive) clearDateFilter()
  else {
    dateFilterActive = true
    syncDateFilterUI()
  }
})

liveEncounter = createLiveEncounter({
  modalEl: encounterModal,
  btnEl: btnEncounter,
  getStore: () => store,
  getNames: () => names,
  getHere: () => here,
  setHereNull: () => { here = null },
  isBusy: () => busy,
  hasRenderer: () => Boolean(renderer),
  getLoadedEntry: (id) => loaded.get(id) ?? null,
  getPlaceConfig: (id) => PLACES[id] ?? null,
  getMe: () => me,
  glideTo: (...args) => glideTo(...args),
  go3D: (id, first, opts) => go(id, first, opts),
  isCardOpen: () => Boolean(cardView?.isOpen?.()),
  isViewing2DOpen: () => Boolean(viewingRoomView?.isOpen?.()),
  selectRoomInCard: (id, opts) => selectRoomInCard(id, opts),
  onEnter3DSurface: () => {
    viewCoordinator.setPrefer2D(false)
    cardView?.close()
    viewingRoomView?.close()
    walkView?.close()
    viewCoordinator.setSurface('3d')
  },
  onBeforeOpen: ({ fromPopstate }) => {
    viewCoordinator.prepareFullModalOpen('encounter', { fromPopstate, pushHistory: false })
    walkView?.close()
    viewCoordinator.pauseOtherMedia()
  },
  onAfterOpen: ({ fromPopstate }) => {
    viewCoordinator.notifyModalOpened('encounter', { fromPopstate })
  },
  onAfterClose: ({ fromPopstate }) => {
    viewCoordinator.notifyModalClosed('encounter', { fromPopstate })
  },
  pauseGuideAudio: () => guidedTour?.pauseAudio?.(),
  onTouchInput: () => { lastInput = performance.now() },
})

urlRouter = createUrlRouter({
  getStore: () => store,
  getNames: () => names,
  getHere: () => here,
  getCampusAxis: () => campusAxis,
  isValidCampusAxis: (ax) => VALID_CAMPUS_AXES.has(ax),
  setCampusAxisState: (ax) => {
    campusAxis = ax
    campusMap?.setAxis?.(campusAxis)
  },
  isCuratorMode: () => curatorMode,
  getSourceMode: () => sourceMode,
  isLegacyAllowed: () => legacyAllowed,
  hasGitRecord: () => Boolean(packInfo?.drivers?.gitRecord?.available),
  getActiveRecordId: () => activeRecordId,
  getPrimaryAgentId: () => primaryAgentId,
  getActiveGenSummary: () => activeGenSummary(),
  fetchJsonSafe,
  isCardSurface: () => viewCoordinator.getSurface() === 'card',
  getPrefer2D: () => viewCoordinator.getPrefer2D(),
  onSelectCardRoom: (id, opts) => selectRoomInCard(id, opts),
  onOpenViewingRoom: (id, opts) => openViewingRoom(id, opts),
  onEnter3D: (id, opts) => enter3D(id, opts),
  onGo3D: (id, first, opts) => go(id, first, opts),
  onRefreshCampusAxis: (ax, opts) => setCampusAxis(ax, opts),
  onOpenWalk: (slug, step, opts) => {
    cardView?.close()
    viewingRoomView?.close()
    const ok = walkView.open(slug, step, opts)
    if (ok) viewCoordinator.setSurface('walk')
    return ok
  },
  onCloseWalk: () => {
    walkView.close()
    if (viewCoordinator.getSurface() === 'walk') {
      viewCoordinator.setSurface(viewCoordinator.getPrefer2D() ? 'card' : '3d')
    }
  },
  isWalkOpen: () => Boolean(walkView?.isOpen?.()),
  onOpenInspector: (kind, id, item, opts) => viewCoordinator.openInspector(kind, id, item, opts),
  onCloseInspector: (opts) => viewCoordinator.closeInspector(opts),
  isInspectorOpen: () => Boolean(inspector?.isOpen?.()),
  onWalkToEntity: (kind, id, openAfter) => walkToEntity(kind, id, openAfter),
  onOpenFlat: (kind, id) => viewCoordinator.openModal('flat', [kind, id]),
  onOpenArchive: (opts, meta) => viewCoordinator.openModal('archive', opts, meta),
  handleModalPopstate: (ev) => viewCoordinator.handleModalPopstate(ev),
})

// ── Overlays & Views ─────────────────────────────────────────────────────────
walkView = createWalkView($('walkview'), {
  getStore: () => store,
  isStaticBundle: () => Boolean(packInfo?.staticBundle),
  onInspect: (kind, id) => {
    const p = store?.placementByEntity?.get(id)
    viewCoordinator.openInspector(kind, id, p?.item ?? null)
  },
  onEnter3D: (placeId) => {
    walkView.close()
    enter3D(placeId, { push: true })
  },
  onExitToRooms: (placeId) => {
    walkView.close()
    const target = placeId && names.includes(placeId) ? placeId : (railNames[0] ?? names[0] ?? here)
    if (viewCoordinator.getPrefer2D() || innerWidth <= 760) {
      viewCoordinator.setPrefer2D(true)
      viewCoordinator.navigateToPlace(target, { push: true })
    } else {
      enter3D(target, { push: true })
    }
  },
})

function syncGuideButton(mode = guidedTour?.getMode?.() ?? 'off') {
  if (!btnGuide) return
  const norm = mode === 'voice' ? 'voice' : (mode === 'text' || mode === 'notes' ? 'text' : 'off')
  btnGuide.textContent = norm === 'voice' ? 'Guide: Voice' : norm === 'text' ? 'Guide: Notes' : 'Guide: Off'
  btnGuide.classList.toggle('on', norm !== 'off')
  btnGuide.setAttribute('aria-pressed', norm !== 'off' ? 'true' : 'false')
}

cardView = createCardView($('cardview'), {
  getStore: () => store,
  getGenSummary: () => activeGenSummary(),
  getGuideMode: () => guidedTour?.getMode?.() ?? 'off',
  onToggleGuide: () => guidedTour?.cycleMode?.(),
  onSelectRoom: (placeId) => viewCoordinator.navigateToPlace(placeId, { push: true }),
  onInspect: (kind, id) => {
    const p = store?.placementByEntity?.get(id)
    viewCoordinator.openInspector(kind, id, p?.item ?? null)
  },
  onOpenMap: () => viewCoordinator.openModal('map', campusAxis),
  onOpenSearch: () => viewCoordinator.openModal('search'),
  onOpenArchive: (opts) => viewCoordinator.openModal('archive', opts),
  onOpenFlat: () => viewCoordinator.openModal('flat'),
  onEnter3D: (placeId) => enter3D(placeId),
  onCopyLink: (btnEl) => urlRouter.copyDeepLink(btnEl),
  onPortalAction: (payload) => liveEncounter.handlePortalAction(payload),
})

guidedTour = createGuidedTour({
  welcomeEl: welcomeCardEl,
  barEl: guideBar,
  getStore: () => store,
  getVisiblePlaces: () => {
    const base = railNames.map((id) => store?.get('place', id)).filter(Boolean)
    if (activeGenSummary()?.available && !base.some((p) => p.id === 'archive-vault')) {
      const vault = store?.get('place', 'archive-vault')
      if (vault && !vault.unlisted) base.push(vault)
    }
    return base
  },
  getActivePlaceId: () => here,
  onSelectRoom: (id) => viewCoordinator.navigateToPlace(id, { push: true }),
  onTalkToHer: () => liveEncounter.openLiveEncounter(),
  onModeChange: (mode) => {
    syncGuideButton(mode)
    if (cardView.isOpen()) cardView.refresh?.()
  },
  onWelcomeOpened: () => {
    viewCoordinator.setMoreMenuOpen(false)
    touchHud?.closeSheet?.()
  },
  onWelcomeClosed: () => {
    lastInput = performance.now()
    if (!viewCoordinator.isOverlay2D() && !viewCoordinator.uiBlocking() && here && PLACES[here]) {
      showRoomBanner(PLACES[here].title)
      showNavigationHint()
    }
  },
  onAudioPlay: (audioEl) => viewCoordinator.pauseOtherMedia(audioEl),
  canAutoOpenWelcome: () => viewCoordinator.canAutoOpenWelcome(),
})
syncGuideButton(guidedTour.getMode?.() ?? 'off')

async function ensureViewingRoomView() {
  if (viewingRoomView) return viewingRoomView
  const mod = await import('./viewing-room.js')
  viewingRoomView = mod.createViewingRoomView($('screeningroom'), {
    getStore: () => store,
    onSelectRoom: (placeId) => {
      viewingRoomView.close()
      viewCoordinator.navigateToPlace(placeId, { push: true })
    },
    onEnter3D: async ({ placeId, currentTime, autoPlay } = {}) => {
      const target = placeId || here || 'viewing-room'
      viewingRoomView.close()
      viewCoordinator.setPrefer2D(false)
      cardView.close()
      viewCoordinator.setSurface('3d')
      await ensureRenderer()
      if (here === target && loaded.get(target)?.room?.seekTo) {
        const rm = loaded.get(target).room
        if (Number.isFinite(currentTime) && currentTime > 0) rm.seekTo(currentTime, { autoPlay })
        else if (autoPlay) rm.togglePlay()
        renderScreeningDock(rm, rm.getState())
      } else {
        here = null
        await go(target, true, { push: false })
        const rm = loaded.get(target)?.room
        if (rm?.seekTo && Number.isFinite(currentTime) && currentTime > 0) {
          rm.seekTo(currentTime, { autoPlay })
        }
      }
      viewCoordinator.setSurface('3d')
    },
  })
  return viewingRoomView
}

async function openViewingRoom(placeId, { push = false, filmId = null, currentTime = null, autoPlay = false } = {}) {
  const placeRec = store?.get('place', placeId)
  if (!placeRec || placeRec.kind !== 'viewing-room') return false
  guidedTour?.pauseAudio?.()
  viewCoordinator.pauseOtherMedia()
  cardView.close()
  walkView.close()
  const vr = await ensureViewingRoomView()
  here = placeId
  viewCoordinator.setSurface('viewing-2d')
  urlRouter.syncRoomUrl(placeId, { push })
  hudPlace.textContent = placeRec.title
  epLegend.classList.remove('on')
  timebar.classList.remove('on')
  syncPlaceRail(placeId)
  vr.open(placeRec, { filmId, currentTime, autoPlay })
  guidedTour?.updateRoom?.(placeId)
  veil.classList.add('clear')
  return true
}

inspector = createInspector($('inspector'), {
  getStore: () => store,
  getDate: () => activeDate,
  isStaticBundle: () => Boolean(packInfo?.staticBundle),
  onNavigate: (kind, id) => {
    if (kind === 'place') {
      inspector.close()
      urlRouter.clearEntityHash()
      viewCoordinator.navigateToPlace(id, { push: true })
      return
    }
    if (viewCoordinator.getPrefer2D() || viewCoordinator.isOverlay2D()) {
      const p = store?.placementByEntity?.get(id)
      if (p?.placeId && p.placeId !== here) {
        viewCoordinator.navigateToPlace(p.placeId, { push: true })
      }
      viewCoordinator.openInspector(kind, id, p?.item ?? null)
    } else {
      walkToEntity(kind, id, true)
    }
  },
  onOpenFlat: (kind, id) => {
    inspector.close()
    urlRouter.clearEntityHash()
    viewCoordinator.openModal('flat', [kind, id])
  },
  onClose: () => {
    urlRouter.clearEntityHash()
    lastInput = performance.now()
  },
})

network = createNetworkGraph($('network'), {
  getStore: () => store,
  getDate: () => activeDate,
  onWalkTo: (kind, id) => {
    if (kind === 'place') {
      viewCoordinator.closeModal('network')
      viewCoordinator.navigateToPlace(id, { push: true })
      return
    }
    if (viewCoordinator.getPrefer2D() || viewCoordinator.isOverlay2D()) {
      const p = store?.placementByEntity?.get(id)
      if (p?.placeId && p.placeId !== here) {
        viewCoordinator.closeModal('network')
        viewCoordinator.navigateToPlace(p.placeId, { push: true })
      }
      viewCoordinator.openInspector(kind, id, p?.item ?? null)
    } else {
      viewCoordinator.closeModal('network')
      walkToEntity(kind, id, false)
    }
  },
  onInspect: (kind, id) => {
    const p = store?.placementByEntity?.get(id)
    viewCoordinator.openInspector(kind, id, p?.item ?? null)
  },
  onClose: () => {
    viewCoordinator.notifyModalClosed('network')
    lastInput = performance.now()
  },
})

function normalizeCampusAxes() {
  if (!store?.raw) return []
  const campusZones = store.raw.syncMeta?.spatialLayout?.campusZones ?? null
  const fromRoom = loaded.get('__campus__')?.room?.availableAxes
  const raw = Array.isArray(fromRoom) && fromRoom.length
    ? fromRoom
    : typeof campusLayout.availableAxes === 'function'
      ? campusLayout.availableAxes(store.raw, { genSummary: activeGenSummary(), campusZones })
      : ['body']
  if (!Array.isArray(raw)) return []
  const metaMap = campusLayout.AXIS_META ?? null
  return raw
    .map((entry) => {
      if (typeof entry === 'string') {
        return { id: entry, label: metaMap?.[entry]?.label ?? AXIS_LABELS[entry] ?? entry, count: null }
      }
      const id = entry?.id ?? entry?.axis ?? entry?.key ?? ''
      if (!id) return null
      return {
        id,
        label: entry.label ?? entry.title ?? metaMap?.[id]?.label ?? AXIS_LABELS[id] ?? id,
        count: Number.isFinite(entry.count) ? entry.count : null,
      }
    })
    .filter(Boolean)
}

function renderCampusAxisBar() {
  if (!campusAxisBar) return
  if (here !== '__campus__' || viewCoordinator.isOverlay2D() || !store?.raw) {
    campusAxisBar.classList.remove('on')
    campusAxisBar.replaceChildren()
    return
  }
  const axes = normalizeCampusAxes()
  if (axes.length < 2) {
    campusAxisBar.classList.remove('on')
    campusAxisBar.replaceChildren()
    return
  }
  campusAxisBar.classList.add('on')
  campusAxisBar.replaceChildren()
  const kicker = document.createElement('span')
  kicker.className = 'cm-axis-bar-kicker'
  kicker.textContent = 'View by'
  const strip = document.createElement('div')
  strip.className = 'cm-axes'
  strip.setAttribute('role', 'tablist')
  strip.setAttribute('aria-label', 'Switch 3D floor plan view')
  for (const ax of axes) {
    const btn = document.createElement('button')
    btn.type = 'button'
    const isActive = ax.id === campusAxis
    btn.className = isActive ? 'cm-axis-btn on' : 'cm-axis-btn'
    btn.dataset.campusAxis = ax.id
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false')
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false')
    btn.textContent = ax.label
    if (ax.count != null) {
      const cnt = document.createElement('span')
      cnt.textContent = String(ax.count)
      btn.append(' ', cnt)
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      touched()
      setCampusAxis(ax.id, { push: true })
    })
    strip.append(btn)
  }
  campusAxisBar.append(kicker, strip)
}

function handleCampusRoomSelect(placeId, pav = null) {
  const enterPlace = (pid) => viewCoordinator.navigateToPlace(pid, { push: true })

  // 1. Relationship axis: open Person / Institution dossier directly
  if (pav?.axis === 'relationship') {
    const personId = pav.personId ?? (store?.get('person', pav.relationId) ? pav.relationId : null) ?? (store?.get('person', placeId) ? placeId : null)
    if (personId && store?.get('person', personId)) {
      viewCoordinator.openInspector('person', personId)
    } else {
      viewCoordinator.closeTransients({ closeWelcome: true })
      inspector.openRelationship(pav)
    }
    return
  }

  // 2. Modality axis: route directly to matching filtered modality view
  if (pav?.axis === 'modality') {
    if (pav.modality === 'film') {
      if (pav.targetPlaceId && names.includes(pav.targetPlaceId) && !store?.get('place', pav.targetPlaceId)?.unlisted) {
        enterPlace(pav.targetPlaceId)
        return
      }
      const listedVr = names.find((n) => {
        const pr = store?.get('place', n)
        return pr?.kind === 'viewing-room' && !pr.unlisted
      })
      if (listedVr) { enterPlace(listedVr); return }
      if (names.includes('body-forecasts')) { enterPlace('body-forecasts'); return }
      if (activeGenSummary()?.available) { viewCoordinator.openModal('archive', { modality: 'motion' }); return }
    }
    if (pav.archiveModality && activeGenSummary()?.available) {
      viewCoordinator.openModal('archive', { modality: pav.archiveModality })
      return
    }
    const modTarget = pav.targetPlaceId
    if (modTarget && names.includes(modTarget) && !store?.get('place', modTarget)?.unlisted) {
      enterPlace(modTarget)
      return
    }
    viewCoordinator.openModal('flat')
    return
  }

  // 3. Exhibition axis: enter dedicated room or open Exhibition Dossier
  if (pav?.axis === 'exhibition') {
    if (pav.directPlaceId && names.includes(pav.directPlaceId) && !store?.get('place', pav.directPlaceId)?.unlisted) {
      enterPlace(pav.directPlaceId)
      return
    }
    const exhId = pav.exhibitionId ?? (store?.get('exhibition', placeId) ? placeId : null)
    if (exhId && store?.get('exhibition', exhId)) {
      viewCoordinator.openInspector('exhibition', exhId, pav)
      return
    }
  }

  // 4. Chronology axis: apply chapter endDate filter, then enter target room
  if (pav?.axis === 'chronology') {
    if (pav.endDate) {
      dateFilterActive = true
      dateFilterChapterLabel = pav.badge || pav.title || pav.endDate
      setDate(pav.endDate)
    }
    const chronoTarget = pav.targetPlaceId && names.includes(pav.targetPlaceId) && !store?.get('place', pav.targetPlaceId)?.unlisted
      ? pav.targetPlaceId
      : (railNames[0] ?? names[0])
    if (chronoTarget) {
      enterPlace(chronoTarget)
      return
    }
  }

  // 5. Default (Body / direct rooms)
  const target = pav?.targetPlaceId ?? placeId
  if (target && names.includes(target) && !store?.get('place', target)?.unlisted) {
    enterPlace(target)
    return
  }
  if (pav?.archiveModality && activeGenSummary()?.available) {
    viewCoordinator.openModal('archive', { modality: pav.archiveModality })
    return
  }
  const inspectKind = pav?.inspectKind ?? pav?.entityKind ?? null
  const inspectId = pav?.inspectId ?? pav?.entityId ?? null
  if (inspectKind && inspectId) {
    if (inspectKind === 'place' && names.includes(inspectId)) enterPlace(inspectId)
    else viewCoordinator.openInspector(inspectKind, inspectId)
    return
  }
  const exhId = pav?.exhibitionId ?? (store?.get('exhibition', placeId) ? placeId : null)
  if (exhId) {
    viewCoordinator.openInspector('exhibition', exhId)
    return
  }
  const personId = pav?.relationId ?? pav?.personId ?? (store?.get('person', placeId) ? placeId : null)
  if (personId) {
    viewCoordinator.openInspector('person', personId)
    return
  }
  const portalUrl = pav?.portalUrl ?? pav?.liveEndpoint?.url ?? pav?.href ?? ''
  if (portalUrl) {
    liveEncounter.handlePortalAction({ url: portalUrl, place: pav })
    return
  }
  viewCoordinator.openModal('flat')
}

campusMap = createCampusMap($('campusmap'), {
  getStore: () => store,
  getGenSummary: () => activeGenSummary(),
  getActivePlaceId: () => (here === '__campus__' ? lastNonCampusPlace : here),
  getAxis: () => campusAxis,
  onAxisChange: (nextAxis) => {
    if (VALID_CAMPUS_AXES.has(nextAxis)) campusAxis = nextAxis
  },
  onEnterRoom: (placeId, pav) => handleCampusRoomSelect(placeId, pav),
  onEnter3DGrounds: (axis) => enterCampusGrounds3D({ axis, push: true }),
  onClose: () => {
    viewCoordinator.notifyModalClosed('map')
    lastInput = performance.now()
  },
})

async function setCampusAxis(nextAxis, { push = false } = {}) {
  if (!VALID_CAMPUS_AXES.has(nextAxis)) return
  const changed = campusAxis !== nextAxis
  campusAxis = nextAxis
  campusMap.setAxis?.(campusAxis)
  if (here !== '__campus__' || !scene) {
    renderCampusAxisBar()
    return
  }
  if (!changed && loaded.has('__campus__')) {
    renderCampusAxisBar()
    return
  }
  if (busy) return
  busy = true
  const epoch = ++transitionEpoch
  try {
    await ensureRenderer()
    if (epoch !== transitionEpoch) return
    const old = loaded.get('__campus__')
    if (old) {
      if (old.room) scene.remove(old.room.root)
      disposeEntry(old)
      loaded.delete('__campus__')
    }
    const entry = await load('__campus__')
    if (epoch !== transitionEpoch) return
    if (entry.room) scene.add(entry.room.root)
    const p = PLACES.__campus__
    if (p) {
      const initPitch = p.start.pitch ?? 0
      glide = null
      guided = null
      Object.assign(me, {
        x: p.start.x,
        y: p.eye ?? 1.6,
        z: p.start.z,
        yaw: p.start.yaw,
        pitch: initPitch,
        lookYaw: p.start.yaw,
        lookPitch: initPitch,
        vx: 0,
        vz: 0,
      })
      hudPlace.textContent = p.title
      hudPlace.title = p.title
    }
    urlRouter.syncRoomUrl('__campus__', { push })
    renderCampusAxisBar()
    lastInput = performance.now()
  } finally {
    if (epoch === transitionEpoch) {
      busy = false
      doorwayCrossing = false
    }
  }
}

async function enterCampusGrounds3D({ axis = null, push = true } = {}) {
  if (axis && VALID_CAMPUS_AXES.has(axis)) {
    campusAxis = axis
    campusMap.setAxis?.(campusAxis)
  }
  viewCoordinator.setPrefer2D(false)
  cardView.close()
  walkView.close()
  viewingRoomView?.close()
  viewCoordinator.closeModal('map')
  viewCoordinator.setSurface('3d')
  if (here === '__campus__') {
    await setCampusAxis(campusAxis, { push })
  } else {
    if (loaded.has('__campus__')) {
      const old = loaded.get('__campus__')
      if (scene && old.room) scene.remove(old.room.root)
      disposeEntry(old)
      loaded.delete('__campus__')
    }
    await go('__campus__', false, { push })
  }
}

flatView = createFlatView($('flatview'), {
  getStore: () => store,
  getDate: () => activeDate,
  onInspect: (kind, id) => {
    const p = store?.placementByEntity?.get(id)
    viewCoordinator.openInspector(kind, id, p?.item ?? null)
  },
  onWalkTo: (kind, id) => {
    if (kind === 'place') {
      viewCoordinator.closeModal('flat')
      viewCoordinator.navigateToPlace(id, { push: true })
      return
    }
    if (viewCoordinator.getPrefer2D() || viewCoordinator.isOverlay2D()) {
      const p = store?.placementByEntity?.get(id)
      if (p?.placeId && p.placeId !== here) {
        viewCoordinator.closeModal('flat')
        viewCoordinator.navigateToPlace(p.placeId, { push: true })
      }
      viewCoordinator.openInspector(kind, id, p?.item ?? null)
    } else {
      viewCoordinator.closeModal('flat')
      walkToEntity(kind, id, false)
    }
  },
  onSwitchAgent: () => {},
  onToggleStewards: () => setStewards(!stewardsMode),
  onClose: () => {
    viewCoordinator.notifyModalClosed('flat')
    lastInput = performance.now()
  },
})

packDrawer = { open() {}, close() {}, isOpen: () => false }

archiveDrawer = createArchiveDrawer($('archivedrawer'), {
  getSummary: () => activeGenSummary(),
  onClose: () => {
    viewCoordinator.notifyModalClosed('archive')
    lastInput = performance.now()
  },
})

searchOverlay = createSearchOverlay($('searchoverlay'), {
  getStore: () => store,
  isStaticBundle: () => Boolean(packInfo?.staticBundle),
  onSelectRecordEntity: (kind, id) => {
    viewCoordinator.notifyModalClosed('search')
    if (kind === 'film') {
      const vr = store?.get('place', 'viewing-room')
      if (vr && !vr.unlisted) {
        viewCoordinator.navigateToPlace('viewing-room', { push: true })
        return
      }
      if (names.includes('body-forecasts')) {
        viewCoordinator.navigateToPlace('body-forecasts', { push: true })
        return
      }
      viewCoordinator.openModal('archive', { modality: 'motion' })
      return
    }
    const p = store?.placementByEntity?.get(id)
    viewCoordinator.openInspector(kind, id, p?.item ?? null)
  },
  onWalkToEntity: (kind, id) => {
    viewCoordinator.notifyModalClosed('search')
    if (kind === 'film') {
      const vr = store?.get('place', 'viewing-room')
      if (vr && !vr.unlisted) {
        viewCoordinator.navigateToPlace('viewing-room', { push: true })
        return
      }
      if (names.includes('body-forecasts')) {
        viewCoordinator.navigateToPlace('body-forecasts', { push: true })
        return
      }
      viewCoordinator.openModal('archive', { modality: 'motion' })
      return
    }
    if (viewCoordinator.getPrefer2D() || viewCoordinator.isOverlay2D()) {
      const p = store?.placementByEntity?.get(id)
      if (p?.placeId) viewCoordinator.navigateToPlace(p.placeId, { push: true })
      viewCoordinator.openInspector(kind, id, p?.item ?? null)
    } else {
      walkToEntity(kind, id, true)
    }
  },
  onSelectArchiveEntity: async (kind, id) => {
    viewCoordinator.notifyModalClosed('search')
    if (kind === 'film') {
      const vr = store?.get('place', 'viewing-room')
      if (vr && !vr.unlisted) {
        viewCoordinator.navigateToPlace('viewing-room', { push: true })
        return
      }
      viewCoordinator.openModal('archive', { modality: 'motion' })
      return
    }
    const doc = await fetchJsonSafe(`./api/entity/${encodeURIComponent(kind)}/${encodeURIComponent(id)}.json`, null)
    if (!doc?.entity) return
    const mod = kind === 'motion' ? 'motion' : kind === 'x-post' ? 'x' : kind === 'ig-post' ? 'instagram' : 'images'
    viewCoordinator.openModal('archive', { modality: mod, sample: doc.entity })
  },
  onClose: () => {
    viewCoordinator.notifyModalClosed('search')
    lastInput = performance.now()
  },
})

touchHud = createTouchHud({
  onStickChange: (s) => {
    if (s) {
      touched()
      stick = { id: 'touch-hud', dx: s.dx * 60, dy: s.dy * 60 }
    } else if (stick?.id === 'touch-hud') {
      stick = null
    }
  },
  onReturnToCard: () => openCardView(),
  onOpenSheet: () => {
    viewCoordinator.setMoreMenuOpen(false)
    guidedTour?.cancelPendingWelcome?.()
  },
  getRooms: () => [
    { id: '__campus__', title: 'Overview', here: here === '__campus__' },
    ...railNames.map((n) => ({
      id: n,
      title: shortRailTitle(store?.get('place', n), n),
      here: here === n,
    })),
  ],
  onSelectRoom: (pid) => {
    touched()
    go(pid, false, { push: true })
  },
})

// ── 3D Room Loader & GPU Teardown ────────────────────────────────────────────
function proud(material) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
      mvPosition.xyz -= normalize(mvPosition.xyz) * min(0.14, length(mvPosition.xyz) * 0.3);
      gl_Position = projectionMatrix * mvPosition;`)
  }
  material.needsUpdate = true
}

function disposeMaterial(mat) {
  if (!mat) return
  if (Array.isArray(mat)) { mat.forEach(disposeMaterial); return }
  for (const k of ['map', 'alphaMap', 'aoMap', 'bumpMap', 'emissiveMap', 'normalMap', 'roughnessMap']) {
    if (mat[k]?.dispose) mat[k].dispose()
  }
  mat.dispose?.()
}

function disposeEntry(e) {
  e.room?.dispose?.()
  e.splats?.dispose?.()
  e.sky?.geometry?.dispose?.()
  disposeMaterial(e.sky?.material)
  e.overlay?.traverse((o) => {
    if (o.isMesh || o.isLine || o.isLineSegments) {
      o.geometry?.dispose?.()
      disposeMaterial(o.material)
    }
  })
  e.room?.root?.traverse((o) => {
    if (o.isMesh || o.isLine || o.isLineSegments) {
      o.geometry?.dispose?.()
      disposeMaterial(o.material)
    }
  })
}

function computeRoomDoorways(placeId) {
  const idx = railNames.indexOf(placeId)
  if (idx < 0 || railNames.length < 2) return { prevRoom: null, nextRoom: null }
  const toInfo = (id) => {
    if (!id) return null
    const rec = store?.get('place', id)
    return { id, title: shortRailTitle(rec, id) || rec?.title || id }
  }
  return {
    prevRoom: idx > 0 ? toInfo(railNames[idx - 1]) : null,
    nextRoom: idx < railNames.length - 1 ? toInfo(railNames[idx + 1]) : null,
  }
}

async function load(name) {
  if (loaded.has(name)) return loaded.get(name)
  await ensure3DRuntime()
  if (name === '__campus__') {
    const { buildCampusGrounds3D } = await import('./campus-grounds-3d.js')
    const room = buildCampusGrounds3D(store, {
      axis: campusAxis,
      genSummary: activeGenSummary(),
      previousPlaceId: lastNonCampusPlace,
      onEnterRoom: (placeId, pav) => handleCampusRoomSelect(placeId, pav),
    })
    registerPlace('__campus__', room.placeConfig)
    const entry = { room }
    loaded.set('__campus__', entry)
    return entry
  }
  const placeRec = store?.get('place', name)
  const doorways = computeRoomDoorways(name)
  if (placeRec) {
    placeRec._doorways = doorways
  }
  if (placeRec?.kind === 'viewing-room') {
    const { buildViewingRoom3D } = await import('./viewing-room-3d.js')
    const room = buildViewingRoom3D(store, placeRec, {
      onOpenTheater: ({ filmId, currentTime, autoPlay }) => {
        openViewingRoom(name, { push: false, filmId, currentTime, autoPlay })
      },
      onStateChange: (st) => {
        if (here === name && !viewingRoomView?.isOpen()) renderScreeningDock(room, st)
      },
      doorways,
      prevRoom: doorways.prevRoom,
      nextRoom: doorways.nextRoom,
    })
    registerPlace(name, room.placeConfig)
    const entry = { room }
    loaded.set(name, entry)
    return entry
  }
  if (placeRec?.kind === 'encounter-pavilion') {
    const { buildEncounterPavilion } = await import('./encounter-pavilion.js')
    const room = buildEncounterPavilion(store, placeRec, {
      onPortalAction: (payload) => liveEncounter.handlePortalAction(payload),
      doorways,
      prevRoom: doorways.prevRoom,
      nextRoom: doorways.nextRoom,
    })
    registerPlace(name, room.placeConfig)
    const entry = { room }
    loaded.set(name, entry)
    return entry
  }
  if (
    placeRec?.kind === 'restaged-room' ||
    placeRec?.kind === 'reading-room' ||
    placeRec?.kind === 'practice-hall' ||
    placeRec?.kind === 'archive-vault'
  ) {
    const doorOpts = { doorways, prevRoom: doorways.prevRoom, nextRoom: doorways.nextRoom }
    let room
    if (placeRec.kind === 'reading-room') {
      const { buildReadingRoom } = await import('./reading-room.js')
      room = buildReadingRoom(store, placeRec, doorOpts)
    } else if (placeRec.kind === 'practice-hall') {
      const { buildPracticeHall } = await import('./practice-hall.js')
      room = buildPracticeHall(store, placeRec, doorOpts)
    } else if (placeRec.kind === 'archive-vault') {
      const { buildArchiveVault } = await import('./archive-vault.js')
      room = buildArchiveVault(store, placeRec, activeGenSummary(), doorOpts)
    } else {
      room = buildRecordRoomFn(store, placeRec, doorOpts)
    }
    registerPlace(name, room.placeConfig)
    room.updateForDate(activeDate)
    room.setThreadsVisible(threadsOn)
    const entry = { room }
    loaded.set(name, entry)
    return entry
  }

  // Lazy-import Spark (3 MB) + GLTFLoader ONLY for legacy Atlas splat rooms!
  if (!sparkModule) sparkModule = await import('@sparkjsdev/spark')
  if (!sparkRendererAttached && camera && renderer) {
    camera.add(new sparkModule.SparkRenderer({ renderer }))
    sparkRendererAttached = true
  }
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js')

  const p = PLACES[name], info = have[name]
  const splats = new sparkModule.SplatMesh({ url: `./data/${name}/${info.splats}` })
  splats.position.set(info.origin[0], 0, info.origin[1])
  const jobs = [splats.initialized]
  let overlay = null
  if (info.overlay) jobs.push(new GLTFLoader().loadAsync(`./data/${name}/overlay.glb`).then((g) => {
    overlay = g.scene
    overlay.traverse((o) => {
      if (!o.isMesh) return
      if (!o.material.map) { o.visible = false; return }
      const size = new THREE.Box3().setFromObject(o).getSize(new THREE.Vector3())
      if (size.y < 0.06 && size.x * size.z > 2) { o.visible = false; return }
      if (size.y > 1.5 && Math.max(size.x, size.z) < 1.2 && Math.min(size.x, size.z) < 0.2) { o.visible = false; return }
      o.material.map.anisotropy = 8
      o.material.color.set(p.ink)
      o.material.toneMapped = false
      if (o.material.transparent) { o.renderOrder = 5; o.material.depthWrite = false }
      proud(o.material)
    })
  }).catch(() => {}))
  if (p.fromCameras) jobs.push(fetch(`./data/${name}/capture/cameras.json`).then((r) => r.json()).then((c) => p.fromCameras(c)))
  await Promise.all(jobs)
  let sky = null
  if (p.sky) {
    sky = new THREE.Mesh(new THREE.SphereGeometry(380, 32, 16), new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { top: { value: new THREE.Color(p.sky.top) }, horizon: { value: new THREE.Color(p.sky.horizon) } },
      vertexShader: 'varying float h; void main() { h = normalize(position).y; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'uniform vec3 top; uniform vec3 horizon; varying float h; void main() { float t = pow(clamp(h, 0.0, 1.0), 0.55); gl_FragColor = vec4(mix(horizon, top, t), 1.0); }',
    }))
    sky.renderOrder = -10
  }
  const entry = { splats, overlay, sky }
  loaded.set(name, entry)
  return entry
}

// ── Time Control & Contributor Pillars ───────────────────────────────────────
function renderTimebar() {
  const tl = store?.raw?.timeline ?? []
  if (!tl.length) return
  if (!activeDate) activeDate = tl.at(-1).date
  const exact = tl.find((t) => t.date === activeDate) ?? null
  if (exact) {
    tbDate.textContent = exact.label
    tbSummary.textContent = exact.summary
  } else {
    tbDate.textContent = dateFilterChapterLabel || formatHumanDate(activeDate)
    tbSummary.textContent = `Showing works and writings through ${formatHumanDate(activeDate)}`
  }
  tbStops.replaceChildren()
  for (const t of tl) {
    const b = document.createElement('button')
    if (t.date === activeDate) b.className = 'on'
    b.dataset.date = t.date
    b.textContent = t.label
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      dateFilterChapterLabel = ''
      setDate(t.date)
    })
    tbStops.append(b)
  }
}

function renderPillarBar() {
  const cur = loaded.get(here)
  const list = cur?.room?.contributors
  if (!list || list.length <= 1 || !threadsOn) {
    pillarBar.classList.remove('on')
    return
  }
  pillarBar.classList.add('on')
  pillarBar.replaceChildren()
  const lbl = document.createElement('span')
  lbl.textContent = 'REMOVE PILLAR:'
  pillarBar.append(lbl)
  for (const p of list.slice(0, 5)) {
    const b = document.createElement('button')
    if (mutedPillarId === p.id) b.className = 'muted'
    b.dataset.pid = p.id
    b.textContent = String(p.name ?? p.id).split(' · ')[0]
    b.addEventListener('click', (e) => { e.stopPropagation(); setMutedPillar(mutedPillarId === p.id ? null : p.id) })
    pillarBar.append(b)
  }
  if (mutedPillarId) {
    const reset = document.createElement('button')
    reset.textContent = 'Restore All'
    reset.addEventListener('click', (e) => { e.stopPropagation(); setMutedPillar(null) })
    pillarBar.append(reset)
  }
}

function setMutedPillar(pid) {
  mutedPillarId = pid || null
  loaded.get(here)?.room?.setMutedPillar?.(mutedPillarId)
  renderPillarBar()
}

function setDate(isoDate) {
  activeDate = isoDate
  renderTimebar()
  syncDateFilterUI()
  loaded.get(here)?.room?.updateForDate?.(activeDate)
  if (flatView.isOpen()) flatView.render()
  if (network.isOpen()) network.render()
}

function setThreads(on) {
  threadsOn = Boolean(on)
  btnThreads.classList.toggle('on', threadsOn)
  loaded.get(here)?.room?.setThreadsVisible?.(threadsOn)
  renderPillarBar()
}

// ── Movement, Guided Walk & Smooth Glide ─────────────────────────────────────
function allowed(g, x, z) {
  if (g.rect) {
    const [x0, z0, x1, z1] = g.rect
    if (x < x0 || x > x1 || z < z0 || z > z1) return false
  } else {
    const [a, b] = g.rail, dx = b.x - a.x, dz = b.z - a.z, L2 = dx * dx + dz * dz
    const t = ((x - a.x) * dx + (z - a.z) * dz) / L2
    if (t < 0 || t > 1) return false
    if (Math.abs((x - a.x) * dz - (z - a.z) * dx) / Math.sqrt(L2) > g.half) return false
  }
  return !(g.blocks ?? []).some(([x0, z0, x1, z1]) => x > x0 && x < x1 && z > z0 && z < z1)
}

function touched() {
  lastInput = performance.now()
  guided = null
  glide = null
  guidedTour?.cancelPendingWelcome?.()
  hintEl.classList.remove('on')
  nav.classList.remove('quiet')
  hud.classList.remove('quiet')
}

function turnTo(a, b) {
  let d = (b - a) % (2 * Math.PI)
  if (d > Math.PI) d -= 2 * Math.PI
  if (d < -Math.PI) d += 2 * Math.PI
  return a + d
}

function glideTo(x, z, yaw, pitch = 0, secs = 1.1, y = null) {
  guided = null
  const dur = reducedMotion ? 0.01 : secs
  const curY = me.y ?? (PLACES[here]?.eye ?? 1.6)
  const toY = Number.isFinite(y) ? y : (PLACES[here]?.eye ?? 1.6)
  glide = {
    t: 0,
    secs: dur,
    from: { x: me.x, y: curY, z: me.z, yaw: me.yaw, pitch: me.pitch },
    to: { x, y: toY, z, yaw: turnTo(me.yaw, yaw), pitch },
  }
}

function step(dt) {
  const p = PLACES[here]
  if (!p) return
  if (glide) {
    glide.t += dt
    const u = ease(clamp(glide.t / glide.secs, 0, 1))
    me.x = glide.from.x + (glide.to.x - glide.from.x) * u
    me.y = glide.from.y + (glide.to.y - glide.from.y) * u
    me.z = glide.from.z + (glide.to.z - glide.from.z) * u
    me.yaw = me.lookYaw = glide.from.yaw + (glide.to.yaw - glide.from.yaw) * u
    me.pitch = me.lookPitch = glide.from.pitch + (glide.to.pitch - glide.from.pitch) * u
    if (glide.t >= glide.secs) glide = null
    return
  }
  if (viewCoordinator.uiBlocking()) return
  if (guided) return guide(dt, p)
  const k = (c) => held.has(c)
  let fwd = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0)
  let side = (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0)
  const turn = (k('ArrowLeft') ? 1 : 0) - (k('ArrowRight') ? 1 : 0)
  if (stick) { fwd += clamp(-stick.dy / 60, -1, 1); side += clamp(stick.dx / 60, -1, 1) }
  me.lookYaw += turn * 0.75 * dt
  const dl = 1 - Math.exp(-dt * 9)
  me.yaw += (me.lookYaw - me.yaw) * dl
  me.pitch += (me.lookPitch - me.pitch) * dl
  const len = Math.hypot(fwd, side) || 1
  const pace = p.pace * (k('ShiftLeft') || k('ShiftRight') ? 2.2 : 1)
  const sin = Math.sin(me.yaw), cos = Math.cos(me.yaw)
  const tx = (-sin * fwd + cos * side) / len * pace, tz = (-cos * fwd - sin * side) / len * pace
  const dv = 1 - Math.exp(-dt * 3.2)
  me.vx += (tx - me.vx) * dv; me.vz += (tz - me.vz) * dv
  const nx = me.x + me.vx * dt, nz = me.z + me.vz * dt
  if (allowed(p.ground, nx, nz)) { me.x = nx; me.z = nz }
  else if (allowed(p.ground, nx, me.z)) { me.x = nx; me.vz = 0 }
  else if (allowed(p.ground, me.x, nz)) { me.z = nz; me.vx = 0 }
  else { me.vx = 0; me.vz = 0 }
}

function startGuide(i = 0) {
  const p = PLACES[here], w = p?.walk
  if (!w?.length) return
  const to = w[i % w.length]
  const from = { x: me.x, z: me.z, yaw: me.yaw, pitch: me.pitch }
  const dist = Math.hypot(to.x - from.x, to.z - from.z)
  const yaw = turnTo(from.yaw, to.yaw)
  const secs = Math.max(dist / (p.pace * 0.65), Math.abs(yaw - from.yaw) / 0.25, 1.4)
  guided = { i, t: 0, secs, from, to: { ...to, yaw, pitch: to.pitch ?? 0 }, hold: to.hold ?? 0.6 }
}

function guide(dt, p) {
  const g = guided
  g.t += dt
  const u = ease(clamp(g.t / g.secs, 0, 1))
  me.x = g.from.x + (g.to.x - g.from.x) * u; me.z = g.from.z + (g.to.z - g.from.z) * u
  me.yaw = me.lookYaw = g.from.yaw + (g.to.yaw - g.from.yaw) * u
  me.pitch = me.lookPitch = g.from.pitch + (g.to.pitch - g.from.pitch) * u
  me.vx = me.vz = 0
  if (g.t > g.secs + g.hold) {
    const next = g.i + 1
    if (tour && next >= p.walk.length) { guided = null; go(names[(names.indexOf(here) + 1) % names.length]); return }
    startGuide(next % p.walk.length)
  }
}

// ── Surface & Room Switching ─────────────────────────────────────────────────
function selectRoomInCard(placeId, { push = false } = {}) {
  if (!names.includes(placeId)) return
  if (store?.get('place', placeId)?.kind === 'viewing-room') {
    openViewingRoom(placeId, { push })
    return
  }
  viewingRoomView?.close()
  walkView?.close()
  here = placeId
  if (placeId !== '__campus__') lastNonCampusPlace = placeId
  cardView.open(placeId)
  viewCoordinator.setSurface('card')
  urlRouter.syncRoomUrl(placeId, { push })
  guidedTour?.updateRoom?.(placeId)
  veil.classList.add('clear')
}

async function enter3D(placeId = null, { push = true } = {}) {
  const target = placeId || cardView.activePlaceId() || here || railNames[0] || names[0]
  viewCoordinator.setPrefer2D(false)
  viewingRoomView?.close()
  walkView?.close()
  cardView.close()
  viewCoordinator.setSurface('3d')
  await ensureRenderer()
  here = null
  await go(target, true, { push })
  viewCoordinator.setSurface('3d')
}

function openCardView() {
  viewCoordinator.setPrefer2D(true)
  const target = (here && here !== '__campus__' ? here : lastNonCampusPlace) || railNames[0] || names[0]
  selectRoomInCard(target, { push: true })
}

function syncPlaceRail(activeId) {
  if (!nav) return
  const idx = railNames.indexOf(activeId)
  const prevId = idx > 0 ? railNames[idx - 1] : null
  const nextId = idx >= 0 && idx < railNames.length - 1 ? railNames[idx + 1] : null
  let activeBtn = null
  for (const b of nav.children) {
    if (b.dataset.placeStep === 'prev') {
      b.disabled = !prevId
      b.dataset.targetPlace = prevId || ''
      b.title = prevId ? `Previous room: ${shortRailTitle(store?.get('place', prevId), prevId)}` : 'First room'
      continue
    }
    if (b.dataset.placeStep === 'next') {
      b.disabled = !nextId
      b.dataset.targetPlace = nextId || ''
      b.title = nextId ? `Next room: ${shortRailTitle(store?.get('place', nextId), nextId)}` : 'Last room'
      continue
    }
    const isHere = b.dataset.place === activeId
    b.classList.toggle('here', isHere)
    if (b.dataset.unlisted === '1') b.style.display = isHere ? '' : 'none'
    if (isHere && b.style.display !== 'none') activeBtn = b
  }
  if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
    requestAnimationFrame(() => {
      try {
        activeBtn.scrollIntoView({ block: 'nearest', inline: 'center', behavior: reducedMotion ? 'auto' : 'smooth' })
      } catch {
        // Ignore scrollIntoView errors in headless / older environments
      }
    })
  }
}

async function go(name, first = false, { push = false, quickCrossfade = false } = {}) {
  if (busy || (name !== '__campus__' && !names.includes(name)) || name === here) return
  if (liveEncounter.isOpen() && name !== liveEncounter.findEncounterPlaceId()) {
    liveEncounter.closeLiveEncounter({ skipStandGlide: true })
  }
  busy = true
  const epoch = ++transitionEpoch
  try {
    const placeRec = name === '__campus__' ? null : store?.get('place', name)
    viewingRoomView?.close()
    await ensureRenderer()
    if (epoch !== transitionEpoch) return

    const isCustom =
      name === '__campus__' ||
      placeRec?.kind === 'restaged-room' ||
      placeRec?.kind === 'reading-room' ||
      placeRec?.kind === 'practice-hall' ||
      placeRec?.kind === 'archive-vault' ||
      placeRec?.kind === 'viewing-room' ||
      placeRec?.kind === 'encounter-pavilion'

    nameEl.classList.remove('on')
    if (!first) {
      if (hintShowTimer) clearTimeout(hintShowTimer)
      if (hintHideTimer) clearTimeout(hintHideTimer)
      hintEl.classList.remove('on')
      veil.classList.toggle('quick', quickCrossfade)
      veil.style.backgroundColor = PLACES[name]?.light ?? store.raw.skin.room.light
      veil.classList.remove('clear')
      await wait(reducedMotion ? 60 : (quickCrossfade ? 220 : 620))
      if (epoch !== transitionEpoch) return
    }

    const entry = await load(name)
    if (epoch !== transitionEpoch) return
    const p = PLACES[name]

    // Guarantee no two 3D rooms remain mounted in scene simultaneously
    for (const [k, old] of loaded) {
      if (k === name) continue
      if (old.splats) scene.remove(old.splats)
      if (old.overlay) scene.remove(old.overlay)
      if (old.sky) scene.remove(old.sky)
      if (old.room?.root) scene.remove(old.room.root)
    }
    if (entry.splats) scene.add(entry.splats)
    if (entry.sky) scene.add(entry.sky)
    if (entry.overlay) scene.add(entry.overlay)
    if (entry.room) scene.add(entry.room.root)
    scene.background = new THREE.Color(p.bg)
    scene.fog = isCustom ? new THREE.FogExp2(p.bg, name === '__campus__' ? 0.0055 : 0.018) : null
    canvas.style.transition = 'none'; canvas.style.filter = p.grade; void canvas.offsetWidth; canvas.style.transition = ''
    glide = null
    guided = null
    mutedPillarId = null
    hoveredHit = null
    const initPitch = p.start.pitch ?? 0
    Object.assign(me, {
      x: p.start.x,
      y: p.eye ?? 1.6,
      z: p.start.z,
      yaw: p.start.yaw,
      pitch: initPitch,
      lookYaw: p.start.yaw,
      lookPitch: initPitch,
      vx: 0,
      vz: 0,
    })

    // Dispose off-screen rooms so GPU texture memory stays bounded
    for (const [k, e] of loaded) {
      if (k === name) continue
      disposeEntry(e)
      loaded.delete(k)
    }

    if (name !== '__campus__') lastNonCampusPlace = name
    here = name
    viewCoordinator.setSurface('3d')
    urlRouter.syncRoomUrl(name, { push })
    hudPlace.textContent = p.title
    hudPlace.title = p.title
    epLegend.classList.toggle('on', placeRec?.kind === 'restaged-room' && sourceMode === 'legacy')
    renderCampusAxisBar()
    if (placeRec?.kind === 'viewing-room' && entry.room?.getState) {
      renderScreeningDock(entry.room, entry.room.getState())
    } else {
      renderScreeningDock(null, null)
    }
    const hasMultipleContributors = (entry.room?.contributors?.length ?? 0) > 1
    btnThreads.style.display = isCustom && hasMultipleContributors ? '' : 'none'
    btnThreads.classList.toggle('on', threadsOn)
    entry.room?.updateForDate?.(activeDate)
    entry.room?.setThreadsVisible?.(threadsOn && hasMultipleContributors)
    renderPillarBar()
    syncPlaceRail(name)
    guidedTour?.updateRoom?.(name)

    await wait(first ? 180 : (reducedMotion ? 50 : (quickCrossfade ? 120 : 320)))
    if (epoch !== transitionEpoch) return

    veil.classList.add('clear')
    if (quickCrossfade) setTimeout(() => veil.classList.remove('quick'), 320)
    if (!first) {
      showRoomBanner(p.title)
    }
    roomEnteredAt = performance.now()
    lastInput = performance.now()
    if (tour && !reducedMotion) {
      setTimeout(() => { if (here === name && !guided) startGuide(0) }, 1100)
    }
  } finally {
    if (epoch === transitionEpoch) {
      busy = false
      doorwayCrossing = false
    }
  }
}

async function walkToEntity(kind, id, openInspectorAfter = true) {
  if (kind === 'place') { await go(id, false, { push: true }); return }
  const targetId = kind === 'correction' ? store.get('correction', id)?.targetId : id
  const placement = store.placementByEntity.get(targetId ?? id)
  if (!placement) { viewCoordinator.openInspector(kind, id); return }
  if (here !== placement.placeId) await go(placement.placeId, false, { push: true })
  const p = PLACES[here]
  const it = placement.item
  if (p?.ground?.rect && it?.pos) {
    const nx = Math.sin(it.rotY ?? 0), nz = Math.cos(it.rotY ?? 0)
    const px = clamp(it.pos[0] + nx * 1.55, p.ground.rect[0] + 0.1, p.ground.rect[2] - 0.1)
    const pz = clamp(it.pos[2] + nz * 1.55, p.ground.rect[1] + 0.1, p.ground.rect[3] - 0.1)
    const yawBias = openInspectorAfter && innerWidth >= 960 ? -0.14 : 0
    const yaw = Math.atan2(-(it.pos[0] - px), -(it.pos[2] - pz)) + yawBias
    const pitch = clamp(Math.atan2((it.pos[1] ?? 1.6) - (p.eye ?? 1.6), 1.55), -0.32, 0.32)
    glideTo(px, pz, yaw, pitch, 0.95)
  }
  if (openInspectorAfter) viewCoordinator.openInspector(kind, id, it)
}

// ── Record / Agent Switching ─────────────────────────────────────────────────
async function setStewards(on) {
  stewardsMode = Boolean(on)
  const wasFlatOpen = flatView.isOpen()
  await bootRecord(activeRecordId, here)
  if (wasFlatOpen) viewCoordinator.openModal('flat')
}

async function bootRecord(recordId, targetPlace = null) {
  ++transitionEpoch
  busy = false
  doorwayCrossing = false
  viewCoordinator.closeAllModals({ skipUrlSync: true, skipStandGlide: true })

  for (const [, e] of loaded) {
    if (scene) {
      if (e.splats) scene.remove(e.splats)
      if (e.overlay) scene.remove(e.overlay)
      if (e.sky) scene.remove(e.sky)
      if (e.room) scene.remove(e.room.root)
    }
    disposeEntry(e)
  }
  loaded.clear()
  here = null

  try {
    activeRecordId = recordId
    if (bootStatus) bootStatus.textContent = 'Loading record…'
    store = await loadRecord(recordId, packGraph, { stewards: stewardsMode, source: sourceMode })
    applySkin(store.raw.skin)
    activeDate = store.raw.timeline.at(-1).date
    hudAgent.textContent = store.raw.agent.name

    document.title = `${store.raw.agent?.displayName || store.raw.agent?.name || recordId.toUpperCase()}`

    const extraAgentsList = Array.isArray(packInfo?.availableAgents) ? packInfo.availableAgents : []
    const multiAgentLocal = packInfo?.studioPreviewMode === true && extraAgentsList.length > 1
    if (btnAgent) {
      if (multiAgentLocal) {
        const nextAgent = extraAgentsList[(extraAgentsList.indexOf(recordId) + 1) % extraAgentsList.length] ?? primaryAgentId
        btnAgent.style.display = ''
        btnAgent.textContent = `Agent: ${nextAgent.toUpperCase()}`
        btnAgent.title = `Switch Cultural Agent (${extraAgentsList.join(' / ')})`
      } else {
        btnAgent.style.display = 'none'
      }
    }
    if (btnSource) {
      btnSource.style.display = 'none'
    }
    renderTimebar()

    ORDER.length = 0
    names = []
    for (const p of store.raw.places) {
      if (p.kind === 'splat' && have[p.palaceKey ?? p.id]) {
        ORDER.push(p.id); names.push(p.id)
      } else if (
        p.kind === 'restaged-room' ||
        p.kind === 'reading-room' ||
        p.kind === 'practice-hall' ||
        p.kind === 'archive-vault' ||
        p.kind === 'viewing-room' ||
        p.kind === 'encounter-pavilion'
      ) {
        ORDER.push(p.id); names.push(p.id)
      }
    }
    const layoutDefaultAxis = String(store.raw.syncMeta?.spatialLayout?.defaultAxis ?? '').toLowerCase()
    if (!VALID_CAMPUS_AXES.has(bootUrl.axis) && VALID_CAMPUS_AXES.has(layoutDefaultAxis)) {
      campusAxis = layoutDefaultAxis
      campusMap.setAxis?.(campusAxis)
    }

    liveEncounter.syncHudButton()
    if (btnPack) btnPack.style.display = 'none'
    const archiveAvail = Boolean(activeGenSummary()?.available)
    if (btnArchive) btnArchive.style.display = archiveAvail ? '' : 'none'
    if (btnMoreArchive) btnMoreArchive.style.display = archiveAvail ? '' : 'none'
    syncHudButtonLabels()

    railNames = names.filter((n) => {
      const pRec = store.get('place', n)
      return !pRec?.unlisted && !pRec?.railHidden
    })

    nav.replaceChildren()
    if (railNames.length > 1) {
      const prevBtn = document.createElement('button')
      prevBtn.type = 'button'
      prevBtn.className = 'place-step'
      prevBtn.dataset.placeStep = 'prev'
      prevBtn.setAttribute('aria-label', 'Previous room')
      prevBtn.textContent = '← Prev'
      prevBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        const target = prevBtn.dataset.targetPlace
        if (target) { touched(); go(target, false, { push: true, quickCrossfade: true }) }
      })
      nav.append(prevBtn)
    }
    names.forEach((n) => {
      const pRec = store.get('place', n)
      const isHiddenFromRail = Boolean(pRec?.unlisted || pRec?.railHidden)
      const b = document.createElement('button')
      b.dataset.place = n
      if (isHiddenFromRail) {
        b.dataset.unlisted = '1'
        b.style.display = 'none'
      }
      b.title = pRec?.title ?? PLACES[n]?.title ?? n
      const dot = document.createElement('i')
      const sp = document.createElement('span')
      sp.textContent = shortRailTitle(pRec, n)
      b.append(dot, sp)
      b.addEventListener('click', (e) => { e.stopPropagation(); touched(); go(n, false, { push: true }) })
      nav.append(b)
    })
    if (railNames.length > 1) {
      const nextBtn = document.createElement('button')
      nextBtn.type = 'button'
      nextBtn.className = 'place-step'
      nextBtn.dataset.placeStep = 'next'
      nextBtn.setAttribute('aria-label', 'Next room')
      nextBtn.textContent = 'Next →'
      nextBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        const target = nextBtn.dataset.targetPlace
        if (target) { touched(); go(target, false, { push: true, quickCrossfade: true }) }
      })
      nav.append(nextBtn)
    }

    const resolvedTarget = urlRouter.resolveRoomSlug(targetPlace)
    const defaultPlace = resolvedTarget
      ? resolvedTarget
      : (railNames.find((n) => store.get('place', n)?.kind === 'restaged-room') ??
         railNames[0] ??
         names.find((n) => !store.get('place', n)?.unlisted) ??
         names[0])

    if (bootUrl.requestedWalkSlug && walkView.open(bootUrl.requestedWalkSlug, bootUrl.requestedWalkStep, { push: false })) {
      here = defaultPlace
      viewCoordinator.setSurface('walk')
      veil.classList.add('clear')
    } else if (viewCoordinator.getPrefer2D() && defaultPlace && defaultPlace !== '__campus__') {
      selectRoomInCard(defaultPlace, { push: false })
    } else if (defaultPlace) {
      viewCoordinator.setPrefer2D(false)
      await go(defaultPlace, true, { push: false })
    }
  } finally {
    busy = false
    doorwayCrossing = false
  }
}

async function switchAgent(nextId) {
  sourceMode = 'git-record'
  const u = new URL(location.href)
  if (nextId && nextId !== primaryAgentId) u.searchParams.set('agent', nextId)
  else u.searchParams.delete('agent')
  u.searchParams.delete('room')
  history.replaceState({}, '', u.pathname + u.search)
  await bootRecord(nextId, null)
}

async function setSourceMode() {
  const recId = packInfo?.drivers?.gitRecord?.agentId ?? primaryAgentId
  const wasFlatOpen = flatView.isOpen()
  await bootRecord(recId)
  if (wasFlatOpen) viewCoordinator.openModal('flat')
}

// ── Inputs & Exclusive Shortcuts ─────────────────────────────────────────────
urlRouter.bindPopstate()

btnMore?.addEventListener('click', (e) => {
  e.stopPropagation()
  viewCoordinator.setMoreMenuOpen(!viewCoordinator.isMoreMenuOpen())
})
addEventListener('click', (e) => {
  if (!viewCoordinator.isMoreMenuOpen()) return
  if (e.target instanceof Node && (hudMoreMenu?.contains(e.target) || btnMore?.contains(e.target))) return
  viewCoordinator.setMoreMenuOpen(false)
})

btnGuide?.addEventListener('click', (e) => {
  e.stopPropagation()
  viewCoordinator.setMoreMenuOpen(false)
  guidedTour?.cycleMode?.()
})
btnWelcome?.addEventListener('click', (e) => {
  e.stopPropagation()
  viewCoordinator.openWelcomeExplicit()
})
btnEncounter?.addEventListener('click', () => {
  viewCoordinator.toggleModal('encounter')
})
btnMap?.addEventListener('click', () => viewCoordinator.toggleModal('map', campusAxis))
btnSearch?.addEventListener('click', () => viewCoordinator.toggleModal('search'))
btnMoreSearch?.addEventListener('click', () => viewCoordinator.toggleModal('search'))
btnCard?.addEventListener('click', () => {
  viewCoordinator.closeAllModals({ skipStandGlide: true })
  if (cardView.isOpen()) enter3D()
  else openCardView()
})
btnCurator?.addEventListener('click', () => {
  viewCoordinator.setMoreMenuOpen(false)
  setCuratorMode(!curatorMode)
  if (here) urlRouter.syncRoomUrl(here, { push: false, keepEntityHash: true })
})
btnNetwork?.addEventListener('click', () => viewCoordinator.toggleModal('network'))
btnThreads?.addEventListener('click', () => {
  viewCoordinator.setMoreMenuOpen(false)
  setThreads(!threadsOn)
})
btnPack?.addEventListener('click', () => viewCoordinator.toggleModal('pack'))
btnArchive?.addEventListener('click', () => viewCoordinator.toggleModal('archive'))
btnMoreArchive?.addEventListener('click', () => viewCoordinator.toggleModal('archive'))
btnFlat?.addEventListener('click', () => viewCoordinator.toggleModal('flat'))
btnShare?.addEventListener('click', () => {
  urlRouter.copyDeepLink(btnShare)
  setTimeout(() => viewCoordinator.setMoreMenuOpen(false), 700)
})
btnSource?.addEventListener('click', () => {
  viewCoordinator.setMoreMenuOpen(false)
  setSourceMode(sourceMode === 'git-record' ? 'legacy' : 'git-record')
})
btnAgent?.addEventListener('click', () => {
  viewCoordinator.setMoreMenuOpen(false)
  const list = Array.isArray(packInfo?.availableAgents) ? packInfo.availableAgents : []
  if (packInfo?.studioPreviewMode === true && list.length > 1) {
    const next = list[(list.indexOf(activeRecordId) + 1) % list.length] ?? primaryAgentId
    switchAgent(next)
  }
})

addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return
  if (e.code === 'Escape' || e.key === 'Escape') {
    if (viewCoordinator.handleEscape()) {
      e.preventDefault()
    }
    return
  }
  // Block all background hotkeys while Welcome Card is open
  if (guidedTour?.isWelcomeOpen?.()) return

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    viewCoordinator.toggleModal('search')
    return
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return

  if (e.key === '/') { e.preventDefault(); viewCoordinator.openModal('search'); return }
  if (e.code === 'KeyT') { e.preventDefault(); guidedTour?.cycleMode?.(); return }
  if (e.code === 'KeyE' && liveEncounter.resolveLiveEncounterUrl()) { e.preventDefault(); viewCoordinator.toggleModal('encounter'); return }
  if (e.code === 'KeyB') { e.preventDefault(); viewCoordinator.toggleModal('map', campusAxis); return }
  if (e.code === 'KeyC') {
    e.preventDefault()
    setCuratorMode(!curatorMode)
    if (here) urlRouter.syncRoomUrl(here, { push: false, keepEntityHash: true })
    return
  }
  if (e.code === 'KeyF') { e.preventDefault(); viewCoordinator.toggleModal('flat'); return }
  if (e.code === 'KeyM') { e.preventDefault(); viewCoordinator.toggleModal('network'); return }
  if (e.code === 'KeyV' && activeGenSummary()?.available) { e.preventDefault(); viewCoordinator.toggleModal('archive'); return }
  if (e.code === 'KeyP' && sourceMode === 'legacy' && legacyAllowed && packSummary?.available && !curatorMode) { e.preventDefault(); viewCoordinator.toggleModal('pack'); return }
  if (e.code === 'KeyG' && legacyAllowed && (legacyRequested || sourceMode === 'legacy') && packInfo?.drivers?.gitRecord?.available && !curatorMode) {
    e.preventDefault()
    setSourceMode(sourceMode === 'git-record' ? 'legacy' : 'git-record')
    return
  }
  if (e.code === 'KeyL' && !curatorMode) { e.preventDefault(); setThreads(!threadsOn); return }
  if (e.code === 'KeyI' && hoveredHit) {
    e.preventDefault()
    viewCoordinator.openInspector(hoveredHit.kind, hoveredHit.id, hoveredHit.item)
    return
  }
  if (walkView.isOpen() && !inspector.isOpen() && !searchOverlay.isOpen()) {
    if (e.code === 'ArrowRight') { e.preventDefault(); walkView.setStep(walkView.currentStep() + 1, { push: true }); return }
    if (e.code === 'ArrowLeft') { e.preventDefault(); walkView.setStep(walkView.currentStep() - 1, { push: true }); return }
  }
  if (viewCoordinator.uiBlocking()) return
  if (e.code === 'Space') {
    if (viewCoordinator.isIdleAttractBlocked()) return
    e.preventDefault()
    if (guided) touched()
    else { lastInput = performance.now(); startGuide(0) }
    return
  }
  touched()
  const n = /^Digit([0-9])$/.exec(e.code)?.[1]
  if (n) {
    if (n === '0') return go('__campus__', false, { push: true })
    const idx = Number(n) - 1
    if (railNames[idx]) return go(railNames[idx], false, { push: true })
  }
  if (e.code === 'BracketRight' || e.code === 'BracketLeft') {
    const cycle = railNames.length ? railNames : names
    const i = cycle.indexOf(here) + (e.code === 'BracketRight' ? 1 : -1)
    return go(cycle[(i + cycle.length) % cycle.length], false, { push: true })
  }
  held.add(e.code)
  if (e.code.startsWith('Arrow')) e.preventDefault()
})
addEventListener('keyup', (e) => held.delete(e.code))
addEventListener('blur', () => held.clear())

// ── Raycasting, Click-Floor-to-Walk & Pointer Controls ───────────────────────
function updatePointerNdc(e) {
  pointerNDC.x = (e.clientX / innerWidth) * 2 - 1
  pointerNDC.y = -(e.clientY / innerHeight) * 2 + 1
}

function pickHit() {
  const cur = loaded.get(here)
  if (!cur?.room || !camera || viewCoordinator.uiBlocking()) return null
  raycaster.setFromCamera(pointerNDC, camera)
  const meshes = cur.room.interactables.map((x) => x.mesh)
  const hits = raycaster.intersectObjects(meshes, false)
  if (!hits[0]) return null
  const item = cur.room.interactables.find((x) => x.mesh === hits[0].object) ?? null
  const maxDist = item?.maxDist ?? 28
  if (!item || hits[0].distance >= maxDist) return null
  return item
}

function glideToFloorTap() {
  const p = PLACES[here]
  if (!p?.ground?.rect || !camera || !raycaster) return false
  raycaster.setFromCamera(pointerNDC, camera)
  const dirY = raycaster.ray.direction.y
  const origY = raycaster.ray.origin.y
  if (dirY >= -0.02 || origY <= 0) return false
  const t = -origY / dirY
  if (t < 0.35 || t > 32) return false
  const fx = raycaster.ray.origin.x + raycaster.ray.direction.x * t
  const fz = raycaster.ray.origin.z + raycaster.ray.direction.z * t
  const [x0, z0, x1, z1] = p.ground.rect
  // Reject clicks on blank walls whose extended downward ray exits the room bounds
  if (fx < x0 - 0.25 || fx > x1 + 0.25 || fz < z0 - 0.25 || fz > z1 + 0.25) return false
  const tx = clamp(fx, x0 + 0.15, x1 - 0.15)
  const tz = clamp(fz, z0 + 0.15, z1 - 0.15)
  if (!allowed(p.ground, tx, tz)) return false
  const dist = Math.hypot(fx - me.x, fz - me.z)
  const targetYaw = dist > 0.25 ? Math.atan2(-(fx - me.x), -(fz - me.z)) : me.yaw
  const secs = clamp(dist / Math.max((p.pace ?? 1.2) * 2.1, 2.2), 0.38, 1.35)
  glideTo(tx, tz, targetYaw, 0, secs)
  return true
}

function glideToHit(hit, { opensInspector = false } = {}) {
  const p = PLACES[here]
  if (!p?.ground?.rect) return
  const yawBias = opensInspector && innerWidth >= 960 ? -0.14 : 0
  if (hit.focus) {
    glideTo(hit.focus.x, hit.focus.z, hit.focus.yaw + yawBias, hit.focus.pitch ?? 0, 0.72)
    return
  }
  const wp = new THREE.Vector3(), wq = new THREE.Quaternion()
  hit.mesh.getWorldPosition(wp)
  hit.mesh.getWorldQuaternion(wq)
  const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(wq)
  const [x0, z0, x1, z1] = p.ground.rect
  const px = clamp(wp.x + normal.x * 1.65, x0 + 0.15, x1 - 0.15)
  const pz = clamp(wp.z + normal.z * 1.65, z0 + 0.15, z1 - 0.15)
  const yaw = Math.atan2(-(wp.x - px), -(wp.z - pz)) + yawBias
  const pitch = clamp(Math.atan2((wp.y ?? 1.6) - (p.eye ?? 1.6), 1.65), -0.32, 0.32)
  glideTo(px, pz, yaw, pitch, 0.72)
}

function bindCanvasEvents(cvs) {
  const pointers = new Map()
  let downPos = null

  cvs.addEventListener('pointerdown', (e) => {
    if (viewCoordinator.uiBlocking()) return
    touched()
    updatePointerNdc(e)
    downPos = { x: e.clientX, y: e.clientY }
    cvs.setPointerCapture(e.pointerId)
    const walks = e.pointerType === 'touch' && e.clientX < innerWidth * 0.45 && !stick
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, walks })
    if (walks) stick = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 }
  })

  cvs.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'touch') pointerMoved = true
    updatePointerNdc(e)
    const p = pointers.get(e.pointerId)
    if (!p) return
    lastInput = performance.now()
    if (p.walks) { stick.dx = e.clientX - stick.x0; stick.dy = e.clientY - stick.y0; return }
    const k = e.pointerType === 'touch' ? 0.0042 : 0.0026
    me.lookYaw += (e.clientX - p.x) * k
    me.lookPitch = clamp(me.lookPitch + (e.clientY - p.y) * k, -1.1, 1.1)
    p.x = e.clientX; p.y = e.clientY
  })

  const lift = (e) => {
    if (stick?.id === e.pointerId) stick = null
    pointers.delete(e.pointerId)
    if (downPos && Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) < 8 && !viewCoordinator.uiBlocking()) {
      updatePointerNdc(e)
      const hit = pickHit()
      if (hit) {
        if (hit.kind === 'doorway' && hit.targetId) {
          go(hit.targetId, false, { push: true, quickCrossfade: true })
        } else if (hit.kind === 'encounter-seat') {
          liveEncounter.openLiveEncounter(hit.portalUrl ?? hit.url ?? '', hit.title ?? '')
        } else if (hit.onSelect) {
          if (hit.focus && hit.kind !== 'portal') glideToHit(hit, { opensInspector: false })
          hit.onSelect()
        } else if (hit.kind === 'archive-query') {
          glideToHit(hit, { opensInspector: false })
          viewCoordinator.openModal('archive', hit.archiveFilter ?? {})
        } else {
          glideToHit(hit, { opensInspector: true })
          viewCoordinator.openInspector(hit.kind, hit.id, hit.item)
        }
      } else {
        glideToFloorTap()
      }
    }
    downPos = null
  }
  cvs.addEventListener('pointerup', lift)
  cvs.addEventListener('pointercancel', lift)
  cvs.addEventListener('contextmenu', (e) => e.preventDefault())
}

// ── Render Loop (Paused Whenever overlay-2d-active or Background Tab) ────────
const frames = []
let last = performance.now()
function startRenderLoop() {
  renderer.setAnimationLoop((now) => {
    const dt = Math.min(0.05, (now - last) / 1000)
    last = now
    if (document.hidden || viewCoordinator.isOverlay2D() || !here) return
    frames.push(dt * 1000); if (frames.length > 600) frames.shift()
    step(dt)
    const cur = loaded.get(here)
    cur?.room?.tick?.(dt, me.z)
    const p = PLACES[here]
    camera.position.set(me.x, me.y ?? (p?.eye ?? 1.6), me.z)
    camera.rotation.set(me.pitch, me.yaw, 0)
    renderer.render(scene, camera)

    // Walkable room-to-room doorway proximity detection & forward-facing approach prompt
    let nearDoorway = null
    const roomDoorways = cur?.room?.doorways
    if (Array.isArray(roomDoorways) && roomDoorways.length && !busy && !doorwayCrossing && !viewCoordinator.uiBlocking()) {
      let bestDist = Infinity
      const fwdX = -Math.sin(me.yaw)
      const fwdZ = -Math.cos(me.yaw)
      for (const d of roomDoorways) {
        if (!d?.targetId || !names.includes(d.targetId)) continue
        const dx = d.x - me.x
        const dz = d.z - me.z
        const dist = Math.hypot(dx, dz)
        const rad = Number.isFinite(d.radius) ? d.radius : 0.85
        if (!guided && !glide && dist <= rad && (now - roomEnteredAt) > 1600) {
          doorwayCrossing = true
          go(d.targetId, false, { push: true, quickCrossfade: true })
          break
        }
        const fwdDot = dist > 1e-4 ? (fwdX * dx + fwdZ * dz) / dist : 0
        if (dist <= rad + 0.9 && fwdDot > 0.35 && dist < bestDist) {
          bestDist = dist
          nearDoorway = d
        }
      }
    }

    if (cur?.room && !viewCoordinator.uiBlocking()) {
      hoveredHit = pointerMoved ? pickHit() : null
      canvas.style.cursor = hoveredHit ? 'pointer' : 'default'
      if (hoveredHit) {
        if (hoveredHit.kind === 'doorway') {
          const dTitle = hoveredHit.targetTitle || hoveredHit.title || shortRailTitle(store?.get('place', hoveredHit.targetId), hoveredHit.targetId)
          reticleLabel.textContent = `Walk through or click → Enter ${dTitle}`
        } else if (hoveredHit.kind === 'encounter-seat') {
          reticleLabel.textContent = hoveredHit.title || `Sit down · Talk with ${store?.raw?.agent?.name ?? labelsFor(store?.raw).nameFallback}`
        } else {
          reticleLabel.textContent = hoveredHit.onSelect
            ? hoveredHit.title
            : curatorMode
              ? `${hoveredHit.title} · click to read`
              : hoveredHit.sub
                ? `${hoveredHit.title} · ${hoveredHit.sub} · click to inspect`
                : `${hoveredHit.title} · click to inspect`
        }
        reticleLabel.classList.add('on')
      } else if (nearDoorway) {
        const dTitle = nearDoorway.targetTitle || shortRailTitle(store?.get('place', nearDoorway.targetId), nearDoorway.targetId)
        reticleLabel.textContent = `Walk through or click → Enter ${dTitle}`
        reticleLabel.classList.add('on')
      } else {
        reticleLabel.classList.remove('on')
      }
    } else {
      hoveredHit = null
      reticleLabel.classList.remove('on')
    }

    const idle = now - lastInput
    if (idle > 6000 && !viewCoordinator.isMoreMenuOpen()) {
      nav.classList.add('quiet')
      hud.classList.add('quiet')
    }
    if (
      !reducedMotion &&
      !bootUrl.still &&
      !guided &&
      !glide &&
      !busy &&
      !viewCoordinator.isIdleAttractBlocked() &&
      here &&
      idle > 45000
    ) {
      startGuide(0)
    }
  })
}

// ── Verification & Scripting API (100% Preserved!) ───────────────────────────
const openLiveEncounter = (...args) => liveEncounter.openLiveEncounter(...args)
const closeLiveEncounter = (...args) => liveEncounter.closeLiveEncounter(...args)

window.__palace = {
  me, go, enter3D, openCardView, openLiveEncounter, closeLiveEncounter,
  get names() { return names },
  get here() { return here },
  get busy() { return busy },
  get guided() { return Boolean(guided) },
  get cardMode() { return cardView.isOpen() },
  get walkMode() { return walkView.isOpen() },
  openWalk: (slug, step = 0) => {
    const ok = walkView.open(slug, step, { push: true })
    if (ok) viewCoordinator.setSurface('walk')
    return ok
  },
  get loadedRooms() { return [...loaded.keys()] },
  walk: () => startGuide(0), stop: touched,
  place(x, z, yaw, pitch = 0) {
    guided = null; glide = null
    Object.assign(me, { x, z, yaw, pitch, lookYaw: yaw, lookPitch: pitch, vx: 0, vz: 0 })
    lastInput = performance.now()
  },
  setDate, setThreads, setMutedPillar, setCuratorMode, setStewards, setSourceMode, switchAgent, setCampusAxis,
  get campusAxis() { return campusAxis },
  openFlat: (k, id) => viewCoordinator.openModal('flat', [k, id]),
  closeFlat: () => viewCoordinator.closeModal('flat'),
  openPack: (t) => viewCoordinator.openModal('pack', t),
  closePack: () => viewCoordinator.closeModal('pack'),
  openArchive: (opts) => viewCoordinator.openModal('archive', opts),
  closeArchive: () => viewCoordinator.closeModal('archive'),
  openSearch: (q = null) => viewCoordinator.openModal('search', q),
  closeSearch: () => viewCoordinator.closeModal('search'),
  openWelcome: () => viewCoordinator.openWelcomeExplicit(),
  closeWelcome: () => guidedTour?.closeWelcome?.(),
  setGuideMode: (m) => guidedTour?.setMode?.(m),
  get guideMode() { return guidedTour?.getMode?.() ?? 'off' },
  openNetwork: (key) => viewCoordinator.openModal('network', key),
  closeNetwork: () => viewCoordinator.closeModal('network'),
  inspect: (k, id) => {
    const p = store?.placementByEntity?.get(id)
    viewCoordinator.openInspector(k, id, p?.item ?? null)
  },
  closeInspect: () => viewCoordinator.closeInspector(),
  fps() {
    const f = frames.slice(-300).sort((a, b) => a - b)
    if (!f.length) return null
    return {
      median: +(1000 / f[f.length >> 1]).toFixed(1),
      p5: +(1000 / f[Math.floor(f.length * 0.95)]).toFixed(1),
      frames: f.length,
      dpr: DPR,
      size: [innerWidth, innerHeight],
    }
  },
  resetFps() { frames.length = 0 },
  bench(n = 60) {
    if (!renderer) return null
    const gl = renderer.getContext(), px = new Uint8Array(4), t = []
    for (let i = 0; i < n; i++) {
      const t0 = performance.now()
      renderer.render(scene, camera)
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
      t.push(performance.now() - t0)
    }
    t.sort((a, b) => a - b)
    return { medianMs: +t[n >> 1].toFixed(2), p95Ms: +t[Math.floor(n * 0.95)].toFixed(2) }
  },
  splats: () => loaded.get(here)?.splats?.numSplats ?? null,
}

// ── Boot Sequence with Snapshotted Deep Links & ~2.5s Welcome Reveal ─────────
try {
  await bootRecord(activeRecordId, bootUrl.requestedPlace)
  const deepLinked = await urlRouter.applyBootDeepLink()
  const welcomeScheduled = !deepLinked && Boolean(guidedTour?.maybeShowWelcome?.())

  if (!welcomeScheduled && !viewCoordinator.isOverlay2D() && !viewCoordinator.uiBlocking() && here && PLACES[here]) {
    showRoomBanner(PLACES[here].title)
    showNavigationHint()
  }
} catch (err) {
  if (bootStatus) bootStatus.textContent = `Unable to load archive: ${err?.message ?? 'unknown error'}`
  console.error('[SolWorld boot error]', err)
}
