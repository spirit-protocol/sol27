// Decoupled External Dialogue & Optional Live Encounter Controller for sol27.
//
// Manages:
//   - Resolving external dialogue URLs from record.encounter.url, record.agent.encounterUrl,
//     or explicitly coupled encounter-pavilion places.
//   - Syncing #btn-encounter label ("Speak with <Agent> ↗" or custom record.agent.talkLabel)
//     and #encountermodal aria-label ("Speak with <Agent>").
//   - Explicit privacy/retention notice ("This leaves the World. Voice and text only, no camera. The World keeps nothing."
//     + optional record.agent.privacyUrl link) with exhibition/encounter rooms kept at rest
//     unless explicitly configured otherwise (liveInRoom / coupleEncounterRoom).
import { labelsFor } from './vocabulary.js'

const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

export const EXTERNAL_DIALOGUE_BASE_NOTICE =
  'This leaves the World. Voice and text only, no camera. The World keeps nothing.'

function formatTalkDisplayName(record) {
  const raw = String(
    record?.agent?.displayName ||
    record?.agent?.name ||
    record?.agent?.id ||
    labelsFor(record).nameFallback,
  ).trim()
  if (!raw) return labelsFor(record).nameFallback
  if (raw.length > 2 && raw === raw.toUpperCase() && /^[A-Z\s-]+$/.test(raw)) {
    return raw
      .toLowerCase()
      .replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
  }
  return raw
}

export function formatExternalDialogueLabel(record) {
  const customTalkLabel = String(record?.agent?.talkLabel ?? '').trim()
  if (customTalkLabel) return customTalkLabel
  return `Speak with ${formatTalkDisplayName(record)} ↗`
}

export function buildExternalDialogueNotice(record) {
  const rawPrivacyUrl = String(record?.agent?.privacyUrl ?? record?.encounter?.privacyUrl ?? '').trim()
  const privacyUrl = /^https?:\/\//i.test(rawPrivacyUrl) ? rawPrivacyUrl : ''
  const customNotice = String(record?.agent?.privacyNotice ?? record?.encounter?.privacyNotice ?? '').trim()
  let privacyHostLabel = ''
  if (privacyUrl) {
    try {
      const u = new URL(privacyUrl)
      const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
      privacyHostLabel = `${u.host.replace(/^www\./i, '')}${path}`
    } catch {
      privacyHostLabel = privacyUrl.replace(/^https?:\/\//i, '')
    }
  }
  const parts = [EXTERNAL_DIALOGUE_BASE_NOTICE]
  if (customNotice) parts.push(customNotice)
  if (privacyUrl) parts.push(`See ${privacyUrl}.`)
  return {
    baseText: EXTERNAL_DIALOGUE_BASE_NOTICE,
    customNotice,
    privacyUrl,
    privacyHostLabel,
    plainText: parts.join(' '),
  }
}

export function isEncounterRoomCoupled(record, place = null) {
  if (
    place?.liveInRoom === true ||
    place?.coupleEncounterRoom === true ||
    place?.encounter?.liveInRoom === true ||
    place?.encounter?.coupleEncounterRoom === true
  ) {
    return true
  }
  if (
    record?.agent?.coupleEncounterRoom === true ||
    record?.encounter?.coupleRoom === true
  ) {
    return true
  }
  return false
}

export function createLiveEncounter({
  modalEl = null,
  btnEl = null,
  getStore,
  getNames,
  getHere,
  setHereNull,
  isBusy,
  hasRenderer,
  getLoadedEntry,
  getPlaceConfig,
  getMe,
  glideTo,
  go3D,
  isCardOpen,
  isViewing2DOpen,
  selectRoomInCard,
  onEnter3DSurface,
  onBeforeOpen,
  onAfterOpen,
  onAfterClose,
  pauseGuideAudio,
  onTouchInput,
} = {}) {
  let preSeatedPose = null
  let encounterOpening = false
  let cleanupViewport = null

  function getRecord() {
    return getStore?.()?.raw ?? null
  }

  function resolveLiveEncounterUrl(raw = '') {
    const record = getRecord()
    const s = String(raw || '').trim()

    if (s && /^https?:\/\//i.test(s)) {
      return s
    }

    const site = String(record?.agent?.site ?? '').trim()
    if (s.startsWith('/')) {
      const base = site
        ? (/^https?:\/\//i.test(site) ? site.replace(/\/+$/, '') : `https://${site.replace(/\/+$/, '')}`)
        : (typeof location !== 'undefined' ? location.origin : '')
      return base ? `${base}${s}` : s
    }

    const explicitUrl = String(record?.encounter?.url || record?.agent?.encounterUrl || '').trim()
    if (explicitUrl) {
      return resolveLiveEncounterUrl(explicitUrl)
    }

    const encPlaces = (record?.places ?? []).filter(
      (p) =>
        p?.kind === 'encounter-pavilion' &&
        p?.role !== 'talk' &&
        p?.exhibitionRole !== 'talk' &&
        (p?.liveEndpoint?.url || (typeof p?.liveEndpoint === 'string' && p.liveEndpoint) || p?.href),
    )
    const framePlace = encPlaces.find((p) =>
      /\/(?:encounter|frame)\b/i.test(String(p.liveEndpoint?.url ?? p.liveEndpoint ?? p.href ?? '')),
    ) ?? encPlaces[0]

    const fallback =
      framePlace?.liveEndpoint?.url ??
      (typeof framePlace?.liveEndpoint === 'string' ? framePlace.liveEndpoint : null) ??
      framePlace?.href ??
      ''

    if (!fallback) return ''
    return resolveLiveEncounterUrl(fallback)
  }

  function findEncounterPlaceId() {
    const names = getNames?.() ?? []
    const record = getRecord()
    const places = record?.places ?? []
    const primary = places.find(
      (p) =>
        p.kind === 'encounter-pavilion' &&
        p.exhibitionRole !== 'talk' &&
        p.role !== 'talk' &&
        names.includes(p.id),
    )
    if (primary) return primary.id
    return places.find((p) => p.kind === 'encounter-pavilion' && names.includes(p.id))?.id ?? null
  }

  function computeSeatedPose(room, placeCfg) {
    const desktopShift = (typeof innerWidth !== 'undefined' && innerWidth >= 900) ? -0.12 : 0
    const sc = room?.seatedCamera
    if (sc?.pos?.length >= 3 && sc?.lookAt?.length >= 3) {
      const [sx, sy, sz] = sc.pos
      const [lx, ly, lz] = sc.lookAt
      const dx = lx - sx
      const dy = ly - sy
      const dz = lz - sz
      const yaw = Math.atan2(-dx, -dz) + desktopShift
      const pitch = Math.atan2(dy, Math.hypot(dx, dz) || 1e-6)
      return { x: sx, y: sy, z: sz, yaw, pitch }
    }
    const rect = placeCfg?.ground?.rect
    const fallbackZ = rect ? clamp((rect[1] + rect[3]) * 0.5 + 1.15, rect[1] + 0.6, rect[3] - 0.5) : -2.6
    return { x: 0, y: 1.24, z: fallbackZ, yaw: desktopShift, pitch: 0.06 }
  }

  function bindVisualViewport() {
    unbindVisualViewport()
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
    cleanupViewport = () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      rootStyle.removeProperty('--vvh')
      rootStyle.removeProperty('--vv-top')
    }
  }

  function unbindVisualViewport() {
    if (cleanupViewport) {
      cleanupViewport()
      cleanupViewport = null
    }
  }

  function syncHudButton() {
    const record = getRecord()
    const url = resolveLiveEncounterUrl()
    const labelText = formatExternalDialogueLabel(record)
    const labelNoArrow = labelText.replace(/\s*↗$/, '').trim()
    if (modalEl) {
      modalEl.setAttribute('aria-label', url ? labelNoArrow : 'External Dialogue')
    }
    if (!btnEl) return
    if (!url) {
      btnEl.style.display = 'none'
      return
    }
    btnEl.style.display = ''
    btnEl.title = `${labelNoArrow} [E]`
    const dot = document.createElement('i')
    dot.className = 'live-dot'
    dot.setAttribute('aria-hidden', 'true')
    btnEl.replaceChildren(dot, document.createTextNode(labelText))
  }

  function isOpen() {
    return Boolean(modalEl && modalEl.classList.contains('open'))
  }

  function closeLiveEncounter({ skipStandGlide = false, fromPopstate = false } = {}) {
    if (!isOpen()) return
    unbindVisualViewport()
    modalEl.classList.remove('open', 'em-seated')
    modalEl.replaceChildren()
    if (typeof document !== 'undefined') {
      document.body.classList.remove('encounter-seated-active')
    }
    const saved = preSeatedPose
    preSeatedPose = null
    const here = getHere?.()
    const p = here ? getPlaceConfig?.(here) : null
    const me = getMe?.()
    if (!skipStandGlide && hasRenderer?.() && !isCardOpen?.() && here && p && me) {
      const standEye = p.eye ?? 1.6
      if (saved && saved.placeId === here && Math.hypot(saved.x - me.x, saved.z - me.z) > 0.35) {
        glideTo?.(saved.x, saved.z, saved.yaw, saved.pitch, 0.55, standEye)
      } else {
        const rect = p.ground?.rect
        const backZ = rect ? clamp(me.z + 0.9, rect[1] + 0.25, rect[3] - 0.25) : me.z + 0.9
        glideTo?.(0, backZ, 0, 0, 0.55, standEye)
      }
    }
    onTouchInput?.()
    onAfterClose?.({ fromPopstate })
  }

  async function openLiveEncounter(rawUrl = '', title = '', { fromPopstate = false } = {}) {
    if (encounterOpening) return false
    const target = resolveLiveEncounterUrl(rawUrl)
    if (!target || !modalEl) return false
    encounterOpening = true
    try {
      pauseGuideAudio?.()
      onBeforeOpen?.({ fromPopstate })

      const record = getRecord()
      const candidateEncPlaceId = findEncounterPlaceId()
      const candidatePlace = candidateEncPlaceId
        ? (record?.places ?? []).find((p) => p.id === candidateEncPlaceId) ?? null
        : null
      // Decoupled by default: top-bar external dialogue opens right where the visitor stands
      // without teleporting into or coupling with exhibition/encounter rooms unless explicitly configured.
      const coupled = isEncounterRoomCoupled(record, candidatePlace)
      const encPlaceId = coupled ? candidateEncPlaceId : null
      const canUse3D =
        (typeof innerWidth !== 'undefined' && innerWidth > 760) ||
        (Boolean(hasRenderer?.()) && !isCardOpen?.() && !isViewing2DOpen?.())

      if (encPlaceId && canUse3D) {
        const wasIn2D = Boolean(isCardOpen?.() || isViewing2DOpen?.())
        const hadRenderer = Boolean(hasRenderer?.())
        if (wasIn2D) {
          onEnter3DSurface?.()
        }
        const waitStart = performance.now()
        while (isBusy?.() && performance.now() - waitStart < 1500) {
          await wait(50)
        }
        if (wasIn2D || !getLoadedEntry?.(encPlaceId) || getHere?.() !== encPlaceId) {
          if (wasIn2D || !getLoadedEntry?.(encPlaceId)) setHereNull?.()
          await go3D?.(encPlaceId, !hadRenderer, { push: true })
        }
        const curHere = getHere?.()
        const loadedEntry = curHere ? getLoadedEntry?.(curHere) : null
        if (curHere === encPlaceId && loadedEntry) {
          const p = getPlaceConfig?.(curHere)
          const me = getMe?.()
          if (!preSeatedPose && me) {
            preSeatedPose = {
              placeId: curHere,
              x: me.x,
              y: me.y ?? (p?.eye ?? 1.6),
              z: me.z,
              yaw: me.yaw,
              pitch: me.pitch,
            }
          }
          const seated = computeSeatedPose(loadedEntry.room, p)
          glideTo?.(seated.x, seated.z, seated.yaw, seated.pitch, 0.65, seated.y)
        }
      } else if (encPlaceId && isCardOpen?.()) {
        selectRoomInCard?.(encPlaceId, { push: true })
      }

      const agentName = record?.agent?.name || record?.agent?.displayName || labelsFor(record).nameFallback
      const labelNoArrow = formatExternalDialogueLabel(record).replace(/\s*↗$/, '').trim()
      modalEl.setAttribute('aria-label', labelNoArrow)

      const bar = document.createElement('header')
      bar.className = 'enc-bar'
      const left = document.createElement('div')
      left.className = 'enc-bar-left'
      const dot = document.createElement('i')
      dot.className = 'enc-dot'
      const tEl = document.createElement('span')
      tEl.className = 'enc-title'
      tEl.textContent = labelNoArrow
      left.append(dot, tEl)

      const acts = document.createElement('div')
      acts.className = 'enc-actions'
      const ext = document.createElement('a')
      ext.href = target
      ext.target = '_blank'
      ext.rel = 'noopener noreferrer'
      let targetHost = ''
      try { targetHost = new URL(target).host.replace(/^www\./i, '') } catch { targetHost = '' }
      ext.textContent = targetHost ? `Open ${targetHost} ↗` : 'Open in new tab ↗'
      const cls = document.createElement('button')
      cls.type = 'button'
      cls.className = 'enc-stand-btn'
      cls.innerHTML = coupled ? 'Stand up <span class="kb-hint">[Esc]</span>' : 'Close <span class="kb-hint">[Esc]</span>'
      cls.addEventListener('click', () => closeLiveEncounter())
      acts.append(ext, cls)
      bar.append(left, acts)

      const notice = buildExternalDialogueNotice(record)
      const disclosure = document.createElement('div')
      disclosure.className = 'enc-disclosure'
      disclosure.id = 'enc-disclosure'
      ext.setAttribute('aria-describedby', disclosure.id)
      const leadText = notice.customNotice ? `${notice.baseText} ${notice.customNotice}` : notice.baseText
      if (notice.privacyUrl) {
        const privacyLink = document.createElement('a')
        privacyLink.href = notice.privacyUrl
        privacyLink.target = '_blank'
        privacyLink.rel = 'noopener noreferrer'
        privacyLink.textContent = notice.privacyHostLabel || notice.privacyUrl
        disclosure.append(
          document.createTextNode(`${leadText} — see `),
          privacyLink,
          document.createTextNode('.'),
        )
      } else {
        disclosure.textContent = leadText
      }

      const children = [bar, disclosure]
      if (record?.agent?.conversation !== 'link') {
        const wrap = document.createElement('div')
        wrap.className = 'enc-frame-wrap'
        const iframe = document.createElement('iframe')
        iframe.src = target
        iframe.title = title ? `${agentName} · ${title}` : `${agentName} · Live Encounter`
        iframe.setAttribute('allow', 'microphone; autoplay')
        iframe.setAttribute('allowfullscreen', '')
        wrap.append(iframe)
        children.push(wrap)
      }
      modalEl.replaceChildren(...children)
      modalEl.classList.add('em-seated', 'open')
      if (typeof document !== 'undefined') {
        document.body.classList.add('encounter-seated-active')
      }
      bindVisualViewport()
      onAfterOpen?.({ fromPopstate })
      return true
    } finally {
      encounterOpening = false
    }
  }

  function handlePortalAction({ url, place } = {}) {
    const raw = String(
      url ??
      place?.liveEndpoint?.url ??
      (typeof place?.liveEndpoint === 'string' ? place.liveEndpoint : '') ??
      place?.href ??
      '',
    ).trim()
    if (!raw) return
    const target = resolveLiveEncounterUrl(raw)
    if (!/^https?:\/\//i.test(target)) return

    const isTalk =
      place?.role === 'talk' ||
      place?.exhibitionRole === 'talk' ||
      place?.exhibitionKind === 'talk'

    if (!isTalk && place?.kind === 'encounter-pavilion') {
      openLiveEncounter(target, place?.title || '')
      return
    }
    if (typeof window !== 'undefined') {
      window.open(target, '_blank', 'noopener,noreferrer')
    }
  }

  function onCustomEncounterEvent(e) {
    e.preventDefault()
    openLiveEncounter(e.detail?.url || '', e.detail?.label || '')
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('solworld:live-encounter', onCustomEncounterEvent)
  }

  return {
    resolveLiveEncounterUrl,
    findEncounterPlaceId,
    syncHudButton,
    openLiveEncounter,
    closeLiveEncounter,
    handlePortalAction,
    isOpen,
  }
}
