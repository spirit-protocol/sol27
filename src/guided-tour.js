// Guided Tour, Room Curatorial Narratives & Audio Commentary for sol27.
// Self-contained module providing:
//   - getRoomGuide(place, rec, stepIndex, totalSteps): declarative museum wall notes & audio guide
//     metadata from spatial/layout.json (`guideNotes`) + universal derivation from place/record fields.
//   - createGuidedTour(opts): first-visit ~2.5s gallery reveal welcome card, toggleable
//     Off | Wall Notes | Voice bar, native recorded-audio playback with scrubber, and graceful
//     speechSynthesis readout fallback when a studio voice track is not yet mounted.
//   All CSS lives in src/style.css (#welcome-card / .gt-welcome* and #guide-bar / .gt-bar*).
import { labelsFor } from './vocabulary.js'

const GUIDE_MODE_KEY = 'solworld.guideMode.v1'
const WELCOMED_PREFIX = 'solworld.welcomed.v1:'
const VALID_MODES = new Set(['off', 'text', 'voice'])
const DEEP_LINK_PARAMS = ['room', 'at', 'walk', 'view', 'work', 'q', 'stewards', 'flat', 'tour']

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[c]))

function storageGet(key) {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function storageSet(key, val) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem(key, val)
  } catch {
    // Ignore private-mode / sandboxed storage errors
  }
}

function formatTime(sec) {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

const DEFAULT_FRAMEWORK_URL = 'https://github.com/spirit-protocol/sol27'

function unwrapRecord(recOrStore) {
  if (!recOrStore || typeof recOrStore !== 'object') return null
  if (recOrStore.raw && typeof recOrStore.raw === 'object') return recOrStore.raw
  return recOrStore
}

function cleanText(v) {
  return typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : ''
}

function derivePlaceTitle(placeObj) {
  const raw = cleanText(
    placeObj?.shortRailTitle ||
    placeObj?.railTitle ||
    placeObj?.title ||
    placeObj?.name ||
    placeObj?.id ||
    '',
  )
  return raw || 'Gallery Room'
}

function derivePlaceEra(placeObj, record) {
  const direct = cleanText(
    placeObj?.era ||
    (typeof placeObj?.dates === 'object' ? placeObj?.dates?.value : placeObj?.dates) ||
    placeObj?.year ||
    '',
  )
  if (direct) return direct

  if (placeObj?.bodyId && Array.isArray(record?.bodies)) {
    const body = record.bodies.find((b) => b.id === placeObj.bodyId)
    const bDates = cleanText(typeof body?.dates === 'object' ? body?.dates?.value : body?.dates)
    if (bDates) return bDates
  }

  if (placeObj?.exhibitionId && Array.isArray(record?.exhibitions)) {
    const exh = record.exhibitions.find((e) => e.id === placeObj.exhibitionId)
    const eDates = cleanText(typeof exh?.dates === 'object' ? exh?.dates?.value : exh?.dates)
    if (eDates) return eDates
  }

  return ''
}

function deriveUniversalSummary(placeObj, record) {
  const directGuideNote = typeof placeObj?.guideNote === 'string' ? placeObj.guideNote : placeObj?.guideNote?.summary
  const primary = cleanText(
    placeObj?.curatorialIntro ||
    directGuideNote ||
    placeObj?.description ||
    placeObj?.roomLabel ||
    placeObj?.subtitle ||
    '',
  )
  if (primary) return primary

  if (placeObj?.bodyId && Array.isArray(record?.bodies)) {
    const body = record.bodies.find((b) => b.id === placeObj.bodyId)
    const bodyText = cleanText(
      (typeof body?.line === 'object' ? body?.line?.value : body?.line) ||
      body?.description ||
      '',
    )
    if (bodyText) return bodyText
  }

  if (placeObj?.exhibitionId && Array.isArray(record?.exhibitions)) {
    const exh = record.exhibitions.find((e) => e.id === placeObj.exhibitionId)
    const exhText = cleanText(exh?.premise || exh?.description || '')
    if (exhText) return exhText
  }

  return ''
}

function buildVoiceScript(title, summary, explicitScript) {
  const custom = cleanText(explicitScript)
  if (custom) return custom
  if (summary) {
    const prefix = title ? (/[.!?]$/.test(title) ? title : `${title}.`) : ''
    return prefix ? `${prefix} ${summary}` : summary
  }
  return title ? (/[.!?]$/.test(title) ? title : `${title}.`) : ''
}

function buildChapterLabel(stepIndex, totalSteps, era, title, fallbackTitle) {
  const total = Math.max(0, Math.floor(Number(totalSteps) || 0))
  const idx = Math.floor(Number(stepIndex) || 0)
  if (total > 1 && idx >= 0 && idx < total) {
    const suffix = era || title
    return suffix ? `Chapter ${idx + 1} of ${total} · ${suffix}` : `Chapter ${idx + 1} of ${total}`
  }
  if (title && era && title.toLowerCase() !== era.toLowerCase()) {
    return `${title} · ${era}`
  }
  return title || cleanText(fallbackTitle) || ''
}

/**
 * Returns curatorial guide metadata for a gallery room.
 * Reads optional declarative `spatialLayout.guideNotes[placeId]` or `placeObj.guideNote` first,
 * falling back to universal place/record fields and `./audio-guide/<agentId>/<placeId>.mp3`.
 */
export function getRoomGuide(place, rec, stepIndex = 0, totalSteps = 1) {
  const record = unwrapRecord(rec)
  const placeObj = typeof place === 'string'
    ? ((record?.places ?? []).find((p) => p.id === place) ?? { id: place, title: place })
    : (place ?? {})

  const placeId = cleanText(placeObj?.id)
  const agentId = cleanText(record?.agent?.id)
  const layoutNotes = record?.syncMeta?.spatialLayout?.guideNotes ?? record?.syncMeta?.guideNotes ?? null
  const rawDecl = (placeId && layoutNotes?.[placeId]) ?? placeObj?.guideNote ?? null
  const decl = typeof rawDecl === 'string'
    ? { summary: rawDecl }
    : (rawDecl && typeof rawDecl === 'object' ? rawDecl : null)

  const title = cleanText(decl?.title) || derivePlaceTitle(placeObj)
  const era = cleanText(decl?.era) || derivePlaceEra(placeObj, record)
  const summary = cleanText(decl?.summary) || deriveUniversalSummary(placeObj, record)
  const voiceScript = buildVoiceScript(title, summary, decl?.voiceScript || placeObj?.voiceScript)

  const explicitAudioUrl = cleanText(
    decl?.audioUrl ||
      placeObj?.audioGuideUrl ||
      (placeId ? record?.audioGuides?.[placeId] : '') ||
      '',
  )
  const fallbackAudioUrl =
    agentId && placeId
      ? `./audio-guide/${encodeURIComponent(agentId)}/${encodeURIComponent(placeId)}.mp3`
      : ''
  const audioUrl = explicitAudioUrl || fallbackAudioUrl || null
  const hasRecordedAudio = Boolean(audioUrl)
  const chapterLabel = buildChapterLabel(stepIndex, totalSteps, era, title, placeObj?.title)

  return {
    chapterLabel,
    title,
    era,
    summary,
    voiceScript,
    audioUrl,
    hasRecordedAudio,
  }
}

const INITIAL_SEARCH = typeof location !== 'undefined' ? String(location.search || '') : ''
const INITIAL_HASH = typeof location !== 'undefined' ? String(location.hash || '') : ''

function hasDeepLinkIntent() {
  if (typeof location === 'undefined') return false
  try {
    const params = new URLSearchParams(INITIAL_SEARCH)
    for (const key of DEEP_LINK_PARAMS) {
      if (params.has(key)) return true
    }
    if (/^#\/(?:work|text|ruling|person|exhibition|correction|body|witness|forecastIssue|generation|motion|x-post|ig-post|room|archive|walk)\//i.test(INITIAL_HASH)) {
      return true
    }
  } catch {
    return false
  }
  return false
}

function formatAgentDisplayName(record) {
  const agent = record?.agent
  const raw = cleanText(agent?.displayName || agent?.name || agent?.id) || `the ${labelsFor(record).nameFallback}`
  if (raw === raw.toUpperCase() && /[A-Z]/.test(raw)) {
    return raw.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
  }
  return raw
}

function formatAgentWelcomeIntro(record) {
  const agent = record?.agent
  const explicitIntro = cleanText(
    agent?.welcomeIntro ||
    record?.syncMeta?.spatialLayout?.welcomeIntro ||
    record?.syncMeta?.welcomeIntro ||
    '',
  )
  // Agents born before December 2026 were given this line; what they work on says more.
  if (explicitIntro && !explicitIntro.endsWith('— Sovereign Archive')) return explicitIntro
  const raw = cleanText(
    agent?.tagline ||
    agent?.bio ||
    (typeof agent?.statement === 'object' ? agent?.statement?.value : agent?.statement) ||
    '',
  )
  if (!raw) return 'Its rooms, its works and its own words.'
  if (raw.length <= 200) return raw
  const cut = raw.slice(0, 196)
  const sp = cut.lastIndexOf(' ')
  return `${(sp > 100 ? cut.slice(0, sp) : cut).replace(/[,;:\s]+$/, '')}…`
}

function formatAgentKicker(record, agentName) {
  return cleanText(record?.agent?.kicker)
}

function hasEncounterAvailable(record, onTalkToHer) {
  if (typeof onTalkToHer !== 'function') return false
  if (cleanText(record?.encounter?.url || record?.agent?.encounterUrl)) return true
  return (record?.places ?? []).some(
    (p) => p?.kind === 'encounter-pavilion' && p?.role !== 'talk' && p?.exhibitionRole !== 'talk' && Boolean(p?.liveEndpoint?.url || p?.href),
  )
}

/**
 * Creates the Guided Tour controller for sol27.
 */
export function createGuidedTour({
  welcomeEl = null,
  barEl = null,
  getStore,
  getVisiblePlaces,
  getActivePlaceId,
  getFrameworkUrl,
  onSelectRoom,
  onTalkToHer,
  onModeChange,
  onWelcomeOpened,
  onWelcomeClosed,
  onAudioPlay,
  canAutoOpenWelcome,
  welcomeDelayMs = 2500,
} = {}) {
  const storedMode = storageGet(GUIDE_MODE_KEY)
  let mode = VALID_MODES.has(storedMode) ? storedMode : 'off'
  let currentPlaceId = null
  let lastRenderedPlaceId = null
  let lastRenderedAgentId = null
  let lastRenderedMode = null
  let activeAudio = null
  let activeAudioUrl = null
  let speaking = false
  let welcomeTimer = null
  let destroyed = false

  if (welcomeEl) welcomeEl.classList.add('gt-welcome')
  if (barEl) barEl.classList.add('gt-bar')

  function getRecord() {
    return unwrapRecord(getStore?.())
  }

  function getAgentId() {
    return cleanText(getRecord()?.agent?.id) || 'artist'
  }

  function markWelcomed() {
    storageSet(`${WELCOMED_PREFIX}${getAgentId()}`, '1')
  }

  function hasBeenWelcomed() {
    return Boolean(storageGet(`${WELCOMED_PREFIX}${getAgentId()}`))
  }

  function clearWelcomeTimer() {
    if (welcomeTimer !== null) {
      clearTimeout(welcomeTimer)
      welcomeTimer = null
    }
  }

  function isWelcomePending() {
    return welcomeTimer !== null
  }

  function resolveVisiblePlaces() {
    const record = getRecord()
    const allPlaces = Array.isArray(record?.places) ? record.places : []
    const byId = new Map(allPlaces.map((p) => [p.id, p]))
    const rawList = typeof getVisiblePlaces === 'function' ? getVisiblePlaces() : null

    if (Array.isArray(rawList) && rawList.length) {
      return rawList
        .map((entry) => {
          if (typeof entry === 'string') return byId.get(entry) ?? { id: entry, title: entry }
          return entry && typeof entry === 'object' ? entry : null
        })
        .filter(Boolean)
    }

    return allPlaces.filter((p) => p && !p.unlisted)
  }

  function syncSpeechButton(btn) {
    if (!btn) return
    btn.textContent = speaking ? 'Stop' : 'Read aloud'
    btn.classList.toggle('on', speaking)
    btn.setAttribute('aria-pressed', speaking ? 'true' : 'false')
  }

  function stopAudioAndSpeech() {
    if (activeAudio) {
      try {
        activeAudio.pause()
        activeAudio.currentTime = 0
        activeAudio.removeAttribute('src')
        activeAudio.load()
      } catch {
        // Ignore teardown audio errors
      }
      activeAudio = null
      activeAudioUrl = null
    }

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        if (speaking || window.speechSynthesis.speaking || window.speechSynthesis.pending) {
          window.speechSynthesis.cancel()
        }
      } catch {
        // Ignore synthesis cancel errors
      }
    }
    if (speaking) {
      speaking = false
      syncSpeechButton(barEl?.querySelector?.('[data-gt-speak]'))
    }
  }

  function pauseAudio() {
    if (activeAudio && !activeAudio.paused) {
      try {
        activeAudio.pause()
      } catch {
        // Ignore pause errors
      }
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        if (speaking || window.speechSynthesis.speaking || window.speechSynthesis.pending) {
          window.speechSynthesis.cancel()
        }
      } catch {
        // Ignore synthesis cancel errors
      }
    }
    if (speaking) {
      speaking = false
      syncSpeechButton(barEl?.querySelector?.('[data-gt-speak]'))
    }
  }

  function isWelcomeOpen() {
    return Boolean(welcomeEl && welcomeEl.classList.contains('open'))
  }

  function closeWelcome({ mark = true, notify = true } = {}) {
    clearWelcomeTimer()
    if (mark) markWelcomed()
    const wasOpen = isWelcomeOpen()
    if (welcomeEl) {
      welcomeEl.classList.remove('open')
      welcomeEl.hidden = true
      welcomeEl.replaceChildren()
    }
    if (wasOpen && notify) {
      onWelcomeClosed?.()
    }
  }

  function openWelcome() {
    clearWelcomeTimer()
    if (destroyed || !welcomeEl) return false
    onWelcomeOpened?.()
    const record = getRecord()
    const agentName = formatAgentDisplayName(record)
    const kicker = formatAgentKicker(record, agentName)
    const intro = formatAgentWelcomeIntro(record)
    const showTalk = hasEncounterAvailable(record, onTalkToHer)
    const frameworkUrl = cleanText(getFrameworkUrl?.()) || DEFAULT_FRAMEWORK_URL
    const talkBtnLabel = cleanText(record?.agent?.talkLabel) || `Talk to ${agentName}`

    welcomeEl.hidden = false
    welcomeEl.setAttribute('role', 'dialog')
    welcomeEl.setAttribute('aria-modal', 'true')
    welcomeEl.setAttribute('aria-labelledby', 'gt-welcome-heading')
    welcomeEl.innerHTML = `
      <div class="gt-welcome-card" data-gt-card>
        <button type="button" class="gt-welcome-close" data-gt-dismiss aria-label="Dismiss welcome">×</button>
        ${kicker ? `<div class="gt-welcome-kicker">${esc(kicker)}</div>` : ''}
        <h2 id="gt-welcome-heading" class="gt-welcome-title">${esc(agentName)}</h2>
        <p class="gt-welcome-intro">${esc(intro)}</p>
        <div class="gt-welcome-actions">
          <button type="button" class="gt-btn gt-btn-primary" data-gt-guided>Take a Guided Walk</button>
          <button type="button" class="gt-btn gt-btn-secondary" data-gt-explore>Explore Rooms</button>
          ${showTalk
            ? `<button type="button" class="gt-btn gt-btn-live" data-gt-talk><i class="gt-live-dot" aria-hidden="true"></i>${esc(talkBtnLabel)}</button>`
            : ''}
        </div>
        <div class="gt-welcome-footer">
          <a class="sol27-colophon-link" href="${esc(frameworkUrl)}" target="_blank" rel="noopener noreferrer">${esc(window.__sol27FrameworkLabel || 'Made with sol27. Raise your own.')}</a>
        </div>
      </div>
    `
    welcomeEl.classList.add('open')

    welcomeEl.onclick = (e) => {
      if (e.target === welcomeEl) closeWelcome({ mark: true })
    }
    welcomeEl.querySelector('[data-gt-dismiss]')?.addEventListener('click', () => {
      closeWelcome({ mark: true })
    })
    welcomeEl.querySelector('[data-gt-explore]')?.addEventListener('click', () => {
      closeWelcome({ mark: true })
    })
    welcomeEl.querySelector('[data-gt-guided]')?.addEventListener('click', () => {
      markWelcomed()
      closeWelcome({ mark: true })
      const places = resolveVisiblePlaces()
      const firstPlace = places[0] ?? null
      const firstId = firstPlace?.id ?? getActivePlaceId?.() ?? null
      setMode('voice')
      if (firstId) {
        onSelectRoom?.(firstId)
      }
    })
    welcomeEl.querySelector('[data-gt-talk]')?.addEventListener('click', () => {
      markWelcomed()
      closeWelcome({ mark: true, notify: false })
      onTalkToHer?.()
    })

    welcomeEl.querySelector('[data-gt-guided]')?.focus?.()
    return true
  }

  function maybeShowWelcome() {
    if (destroyed || !welcomeEl) return false
    if (hasDeepLinkIntent()) return false
    if (hasBeenWelcomed()) return false
    clearWelcomeTimer()
    const delay = Number.isFinite(welcomeDelayMs) && welcomeDelayMs >= 0 ? welcomeDelayMs : 2500
    if (delay === 0) return openWelcome()
    welcomeTimer = setTimeout(() => {
      welcomeTimer = null
      if (destroyed || hasBeenWelcomed()) return
      if (typeof canAutoOpenWelcome === 'function' && !canAutoOpenWelcome()) return
      openWelcome()
    }, delay)
    return true
  }

  function getMode() {
    return mode
  }

  function setMode(nextMode) {
    clearWelcomeTimer()
    const normalized = VALID_MODES.has(nextMode) ? nextMode : 'off'
    const prev = mode
    mode = normalized
    storageSet(GUIDE_MODE_KEY, mode)

    if (mode !== 'voice') {
      stopAudioAndSpeech()
    }

    if (prev !== mode) {
      onModeChange?.(mode)
    }

    updateRoom(currentPlaceId ?? getActivePlaceId?.())
    return mode
  }

  function cycleMode() {
    const order = ['off', 'text', 'voice']
    const next = order[(order.indexOf(mode) + 1) % order.length]
    return setMode(next)
  }

  function bindSpeechSynthesis(btn, scriptText) {
    stopAudioAndSpeech()
    if (!btn) return
    const supported = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
    if (!supported || !scriptText) {
      btn.disabled = true
      btn.title = 'Browser voice readout unavailable'
      return
    }

    btn.addEventListener('click', () => {
      if (speaking) {
        stopAudioAndSpeech()
        syncSpeechButton(btn)
        return
      }
      stopAudioAndSpeech()
      try {
        onAudioPlay?.(null)
        const utter = new SpeechSynthesisUtterance(scriptText)
        utter.rate = 0.96
        utter.pitch = 1.0
        utter.onend = () => {
          speaking = false
          syncSpeechButton(btn)
        }
        utter.onerror = () => {
          speaking = false
          syncSpeechButton(btn)
        }
        speaking = true
        syncSpeechButton(btn)
        window.speechSynthesis.speak(utter)
      } catch {
        speaking = false
        syncSpeechButton(btn)
      }
    })
  }

  function bindRecordedAudio(container, audioUrl, fallbackVoiceScript = '') {
    stopAudioAndSpeech()
    if (!container || !audioUrl || typeof Audio === 'undefined') return
    const playBtn = container.querySelector('[data-gt-audio-toggle]')
    const scrub = container.querySelector('[data-gt-audio-scrub]')
    const timeEl = container.querySelector('[data-gt-audio-time]')
    const audio = new Audio()
    audio.preload = 'metadata'
    audio.src = audioUrl
    activeAudio = audio
    activeAudioUrl = audioUrl

    const syncUi = () => {
      if (activeAudio !== audio) return
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
      const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
      if (playBtn) {
        playBtn.textContent = audio.paused ? '▶ Play' : '❚❚ Pause'
        playBtn.setAttribute('aria-pressed', audio.paused ? 'false' : 'true')
      }
      if (scrub && dur > 0) {
        scrub.value = String(Math.round((cur / dur) * 1000))
      }
      if (timeEl) {
        timeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`
      }
    }

    audio.addEventListener('loadedmetadata', syncUi)
    audio.addEventListener('timeupdate', syncUi)
    audio.addEventListener('play', () => {
      syncUi()
      if (activeAudio === audio) onAudioPlay?.(audio)
    })
    audio.addEventListener('pause', syncUi)
    audio.addEventListener('ended', () => {
      audio.currentTime = 0
      syncUi()
    })
    audio.addEventListener('error', () => {
      if (activeAudio !== audio) return
      activeAudio = null
      activeAudioUrl = null
      if (fallbackVoiceScript && container.isConnected) {
        container.innerHTML = `
          <span class="gt-voice-status">Studio voice track optional · browser readout ready</span>
          <button type="button" class="gt-speak-btn" data-gt-speak aria-pressed="false">Read aloud</button>
        `
        bindSpeechSynthesis(container.querySelector('[data-gt-speak]'), fallbackVoiceScript)
      } else if (playBtn) {
        playBtn.textContent = 'Unavailable'
        playBtn.disabled = true
      }
    })

    playBtn?.addEventListener('click', () => {
      if (audio.paused) {
        const p = audio.play()
        if (p && typeof p.catch === 'function') {
          p.catch(() => {
            if (activeAudio === audio) syncUi()
          })
        }
      } else {
        audio.pause()
      }
    })

    scrub?.addEventListener('input', () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
      if (dur > 0) {
        audio.currentTime = (Number(scrub.value) / 1000) * dur
      }
      syncUi()
    })

    syncUi()
    const autoP = audio.play()
    if (autoP && typeof autoP.catch === 'function') {
      autoP.catch(() => {
        if (activeAudio === audio) syncUi()
      })
    }
  }

  function updateRoom(placeId) {
    if (destroyed) return null
    const resolvedId = placeId ?? getActivePlaceId?.() ?? currentPlaceId ?? null
    const agentId = getAgentId()
    const roomChanged = resolvedId !== lastRenderedPlaceId
    const agentChanged = agentId !== lastRenderedAgentId
    const modeChanged = mode !== lastRenderedMode
    currentPlaceId = resolvedId

    if (!barEl || mode === 'off' || resolvedId === '__campus__') {
      stopAudioAndSpeech()
      if (barEl) {
        barEl.classList.remove('open')
        barEl.hidden = true
        barEl.replaceChildren()
      }
      lastRenderedPlaceId = resolvedId
      lastRenderedAgentId = agentId
      lastRenderedMode = mode
      return null
    }

    const record = getRecord()
    const visiblePlaces = resolveVisiblePlaces()
    const totalSteps = visiblePlaces.length
    const stepIndex = resolvedId
      ? visiblePlaces.findIndex((p) => p.id === resolvedId)
      : (totalSteps > 0 ? 0 : -1)

    let placeObj = stepIndex >= 0 ? visiblePlaces[stepIndex] : null
    if (!placeObj && resolvedId) {
      placeObj = (record?.places ?? []).find((p) => p.id === resolvedId) ?? { id: resolvedId, title: resolvedId }
    }
    if (!placeObj) {
      stopAudioAndSpeech()
      barEl.classList.remove('open')
      barEl.hidden = true
      barEl.replaceChildren()
      lastRenderedPlaceId = resolvedId
      lastRenderedAgentId = agentId
      lastRenderedMode = mode
      return null
    }

    const guide = getRoomGuide(placeObj, record, stepIndex, totalSteps)
    const effectivePlaceId = placeObj.id ?? resolvedId

    // Avoid interrupting an already-playing voice track when the exact same room/agent/mode re-syncs
    if (
      !roomChanged &&
      !agentChanged &&
      !modeChanged &&
      barEl.classList.contains('open') &&
      mode === 'voice' &&
      activeAudio &&
      activeAudioUrl === guide.audioUrl &&
      !activeAudio.error
    ) {
      return guide
    }

    if (roomChanged || agentChanged) {
      stopAudioAndSpeech()
    }

    lastRenderedPlaceId = effectivePlaceId
    lastRenderedAgentId = agentId
    lastRenderedMode = mode

    const hasPrev = totalSteps > 1 && stepIndex > 0
    const hasNext = totalSteps > 1 && (stepIndex < totalSteps - 1)
    const nextLabel = stepIndex < 0 ? 'Start Tour →' : 'Next Stop →'
    const headerKicker = totalSteps > 1 && stepIndex >= 0
      ? `Chapter ${stepIndex + 1} of ${totalSteps} · ${guide.title}`
      : guide.chapterLabel
    const showEraBadge = Boolean(guide.era && !headerKicker.toLowerCase().includes(guide.era.toLowerCase()))

    let voiceHtml = ''
    if (mode === 'voice') {
      if (guide.hasRecordedAudio) {
        voiceHtml = `
          <div class="gt-voice-row" data-gt-audio-wrap>
            <div class="gt-audio-player">
              <button type="button" class="gt-speak-btn" data-gt-audio-toggle aria-pressed="false">▶ Play</button>
              <input type="range" class="gt-audio-scrub" data-gt-audio-scrub min="0" max="1000" value="0" aria-label="Audio guide progress" />
              <span class="gt-audio-time" data-gt-audio-time>0:00 / 0:00</span>
            </div>
          </div>
        `
      } else {
        voiceHtml = `
          <div class="gt-voice-row">
            <span class="gt-voice-status">${esc(labelsFor(record).nameFallback)} voice track pending · showing wall note</span>
            <button type="button" class="gt-speak-btn" data-gt-speak aria-pressed="false">Read aloud</button>
          </div>
        `
      }
    }

    barEl.hidden = false
    barEl.innerHTML = `
      <div class="gt-bar-shell">
        <div class="gt-bar-top">
          <div class="gt-bar-meta">
            <span class="gt-bar-kicker">${esc(headerKicker)}</span>
            ${showEraBadge ? `<span class="gt-bar-title">${esc(guide.era)}</span>` : ''}
          </div>
          <div class="gt-bar-controls">
            <div class="gt-mode-seg" role="group" aria-label="Guide mode">
              <button type="button" class="gt-mode-btn ${mode === 'off' ? 'on' : ''}" data-gt-mode="off" aria-pressed="${mode === 'off'}">Off</button>
              <button type="button" class="gt-mode-btn ${mode === 'text' ? 'on' : ''}" data-gt-mode="text" aria-pressed="${mode === 'text'}">Wall Notes</button>
              <button type="button" class="gt-mode-btn ${mode === 'voice' ? 'on' : ''}" data-gt-mode="voice" aria-pressed="${mode === 'voice'}">Voice</button>
            </div>
            ${totalSteps > 1 ? `
              <button type="button" class="gt-nav-btn" data-gt-prev aria-label="Previous room" ${hasPrev ? '' : 'disabled'}>←</button>
              <button type="button" class="gt-nav-btn" data-gt-next aria-label="Next room" ${hasNext ? '' : 'disabled'}>${esc(nextLabel)}</button>
            ` : ''}
            <button type="button" class="gt-close-btn" data-gt-close aria-label="Close guided tour">×</button>
          </div>
        </div>
        ${guide.summary ? `<p class="gt-bar-summary">${esc(guide.summary)}</p>` : ''}
        ${voiceHtml}
      </div>
    `
    barEl.classList.add('open')

    barEl.querySelectorAll('[data-gt-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setMode(btn.dataset.gtMode)
      })
    })

    barEl.querySelector('[data-gt-close]')?.addEventListener('click', () => {
      setMode('off')
    })

    barEl.querySelector('[data-gt-prev]')?.addEventListener('click', () => {
      if (!hasPrev) return
      const target = visiblePlaces[stepIndex - 1]
      if (target?.id) {
        onSelectRoom?.(target.id)
      }
    })

    barEl.querySelector('[data-gt-next]')?.addEventListener('click', () => {
      if (!hasNext) return
      const nextIdx = stepIndex < 0 ? 0 : stepIndex + 1
      const target = visiblePlaces[nextIdx]
      if (target?.id) {
        onSelectRoom?.(target.id)
      }
    })

    if (mode === 'voice') {
      if (guide.hasRecordedAudio) {
        bindRecordedAudio(barEl.querySelector('[data-gt-audio-wrap]'), guide.audioUrl, guide.voiceScript)
      } else {
        bindSpeechSynthesis(barEl.querySelector('[data-gt-speak]'), guide.voiceScript)
      }
    }

    return guide
  }

  function onKeyDown(e) {
    if ((e.key === 'Escape' || e.code === 'Escape') && isWelcomeOpen()) {
      if (typeof document !== 'undefined' && document.getElementById('hud-more-menu')?.classList.contains('open')) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      closeWelcome({ mark: true })
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onKeyDown)
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    clearWelcomeTimer()
    stopAudioAndSpeech()
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', onKeyDown)
    }
    if (welcomeEl) {
      welcomeEl.onclick = null
      welcomeEl.classList.remove('open')
      welcomeEl.hidden = true
      welcomeEl.replaceChildren()
    }
    if (barEl) {
      barEl.classList.remove('open')
      barEl.hidden = true
      barEl.replaceChildren()
    }
  }

  return {
    maybeShowWelcome,
    openWelcome,
    closeWelcome,
    cancelPendingWelcome: clearWelcomeTimer,
    isWelcomeOpen,
    isWelcomePending,
    setMode,
    getMode,
    cycleMode,
    pauseAudio,
    getActiveAudio: () => activeAudio,
    updateRoom,
    renderBar: updateRoom,
    getRoomGuide,
    destroy,
  }
}
