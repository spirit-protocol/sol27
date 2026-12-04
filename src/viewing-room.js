// Monochrome Viewing Room.
//
// Displays films configured in the viewing-room list on a dark screening wall.
// Captions are ON by default from each film's WebVTT file; chapters jump directly to
// timestamps parsed from the chapters VTT; no autoplay with sound.
// Never speaks in the artist's voice unless authored in the manifest — all titles, runtime,
// status, chapters, and credits come directly from the film's manifest.
import { esc, unloadMediaIn } from './record-store.js'

function fmtTime(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(t / 60)
  const s = t % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function fmtMB(bytes) {
  if (!bytes || bytes <= 0) return ''
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

function parseVttCues(text) {
  const cues = []
  const blocks = String(text ?? '').replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
    if (!lines.length || /^WEBVTT\b/i.test(lines[0]) || /^NOTE\b/i.test(lines[0])) continue
    const idx = lines.findIndex((l) => l.includes('-->'))
    if (idx < 0) continue
    const [rawStart, rawEnd] = lines[idx].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const toSec = (v) => {
      const p = v.replace(',', '.').split(':').map(Number)
      if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2]
      if (p.length === 2) return p[0] * 60 + p[1]
      return p[0] || 0
    }
    const title = lines.slice(idx + 1).join(' ').trim()
    if (title) {
      const start = toSec(rawStart)
      const end = toSec(rawEnd)
      cues.push({ index: cues.length + 1, title, start, end, startLabel: fmtTime(start) })
    }
  }
  return cues
}

export function createViewingRoomView(el, { getStore, onSelectRoom, onEnter3D }) {
  let activePlace = null
  let activeFilmId = null
  let activeDoorways = { prevRoom: null, nextRoom: null }
  let useLightVideo = false
  let loadedChaptersByFilm = new Map()
  let transcriptCache = new Map()
  let transcriptOpen = false
  let pendingSeekTime = null
  let pendingAutoPlay = false

  function getVideoEl() {
    return el.querySelector('#vr-video')
  }

  function enableDefaultCaptions(video) {
    if (!video?.textTracks) return
    const activate = () => {
      for (let i = 0; i < video.textTracks.length; i++) {
        const tr = video.textTracks[i]
        if (tr.kind === 'captions' || tr.kind === 'subtitles') {
          tr.mode = 'showing'
        }
      }
    }
    activate()
    video.addEventListener('loadedmetadata', activate, { once: true })
    setTimeout(activate, 120)
  }

  function highlightActiveChapter(currentTime) {
    const btns = [...el.querySelectorAll('[data-vr-chapter-start]')]
    if (!btns.length) return
    let best = btns[0]
    for (const b of btns) {
      const start = Number(b.dataset.vrChapterStart)
      if (currentTime + 0.15 >= start) best = b
    }
    for (const b of btns) b.classList.toggle('active', b === best)
  }

  async function ensureChaptersLoaded(film) {
    if (!film?.urls?.chapters || loadedChaptersByFilm.has(film.id)) return
    try {
      const res = await fetch(film.urls.chapters)
      if (!res.ok) return
      const vtt = await res.text()
      const parsed = parseVttCues(vtt)
      if (parsed.length > 0) {
        loadedChaptersByFilm.set(film.id, parsed)
        renderChapterList(film, parsed)
      }
    } catch { /* fallback to manifest chapters already rendered */ }
  }

  function renderChapterList(film, chapters) {
    const list = el.querySelector('#vr-chapters')
    if (!list) return
    list.innerHTML = chapters.map((ch, idx) => `
      <button class="vr-chapter${idx === 0 ? ' active' : ''}" data-vr-chapter-start="${ch.start}" data-vr-chapter-index="${idx}" type="button">
        <span class="vr-ch-time">${esc(ch.startLabel ?? fmtTime(ch.start))}</span>
        <span class="vr-ch-title">${esc(ch.title)}</span>
      </button>
    `).join('')
  }

  async function loadTranscriptPreview(film) {
    const box = el.querySelector('#vr-transcript-body')
    if (!box || !film?.urls?.transcript) return
    if (transcriptCache.has(film.id)) {
      box.textContent = transcriptCache.get(film.id)
      return
    }
    box.textContent = 'Loading transcript…'
    try {
      const res = await fetch(film.urls.transcript)
      const md = res.ok ? await res.text() : 'Transcript unavailable.'
      transcriptCache.set(film.id, md)
      box.textContent = md
    } catch {
      box.textContent = 'Transcript unavailable.'
    }
  }

  function render() {
    if (!activePlace) return
    const store = getStore?.()
    const places = store?.raw?.places ?? []
    const films = Array.isArray(activePlace.films) ? activePlace.films : []
    const film = films.find((f) => f.id === activeFilmId) ?? films[0] ?? null
    if (film) activeFilmId = film.id

    const chapters = (film && loadedChaptersByFilm.get(film.id)) || film?.chapters || []
    const videoSrc = film
      ? (useLightVideo && film.urls?.lightVideo ? film.urls.lightVideo : film.urls?.video)
      : ''

    const creditsParts = []
    if (film?.credits?.film_by) creditsParts.push(`Film: ${film.credits.film_by}`)
    if (film?.credits?.words) creditsParts.push(`Words: ${film.credits.words}`)
    if (film?.credits?.family_photographs) creditsParts.push(`Family photographs: ${film.credits.family_photographs}`)

    const vrBadgeText = activePlace?.localPreviewOnly ? 'Studio Preview' : 'Work in Progress'
    const roomLabelFor = (p) => p?.railTitle ?? p?.shortRailTitle ?? p?.title ?? ''
    const visibleRooms = places.filter((p) => (!p.unlisted && !p.railHidden) || p.id === activePlace.id)
    const curRoomIdx = visibleRooms.findIndex((p) => p.id === activePlace.id)
    const fallbackPrev = curRoomIdx > 0 ? visibleRooms[curRoomIdx - 1] : null
    const fallbackNext = curRoomIdx >= 0 && curRoomIdx < visibleRooms.length - 1 ? visibleRooms[curRoomIdx + 1] : null
    const prevRoom = activeDoorways.prevRoom ?? activePlace?._doorways?.prevRoom ?? (fallbackPrev ? { id: fallbackPrev.id, title: roomLabelFor(fallbackPrev) } : null)
    const nextRoom = activeDoorways.nextRoom ?? activePlace?._doorways?.nextRoom ?? (fallbackNext ? { id: fallbackNext.id, title: roomLabelFor(fallbackNext) } : null)

    unloadMediaIn(el)
    el.innerHTML = `
      <div class="vr-shell">
        <header class="vr-topbar">
          <div class="vr-topbar-left">
            <span class="vr-kicker">${esc(activePlace.title || 'Viewing Room')}</span>
            <span class="vr-badge">${esc(vrBadgeText)}</span>
            ${onEnter3D ? `<button type="button" class="vr-3d-btn" data-vr-enter-3d="1">← Step into 3D Room</button>` : ''}
          </div>
          <nav class="vr-rooms" aria-label="Switch room">
            ${visibleRooms.map((p) => `
              <button type="button" class="vr-room-pill${p.id === activePlace.id ? ' on' : ''}" data-vr-room="${esc(p.id)}">
                ${esc(roomLabelFor(p))}
              </button>
            `).join('')}
          </nav>
        </header>

        ${films.length > 1 ? `
          <div class="vr-film-switcher" role="tablist" aria-label="Films in Viewing Room">
            ${films.map((f) => {
              const isSelected = f.id === film?.id
              return `
              <button type="button" role="tab" aria-selected="${isSelected ? 'true' : 'false'}" class="vr-film-tab${isSelected ? ' on' : ''}" data-vr-film="${esc(f.id)}">
                <strong>${esc(f.title)}</strong>
                <span>${esc(f.runtimeLabel)}</span>
              </button>
            `
            }).join('')}
          </div>
        ` : ''}

        ${film ? `
          <main class="vr-stage">
            <section class="vr-wall" aria-label="Film screening wall">
              <div class="vr-screen-frame">
                <video
                  id="vr-video"
                  class="vr-video"
                  controls
                  playsinline
                  preload="metadata"
                  src="${esc(videoSrc)}"
                >
                  ${film.urls?.captions ? `<track kind="captions" srclang="${esc(film.language || 'en')}" label="English" src="${esc(film.urls.captions)}" default />` : ''}
                  ${film.urls?.chapters ? `<track kind="chapters" srclang="${esc(film.language || 'en')}" label="Chapters" src="${esc(film.urls.chapters)}" />` : ''}
                </video>
              </div>

              <div class="vr-placard">
                <div class="vr-placard-head">
                  <div>
                    <h1 class="vr-title">${esc(film.title)}</h1>
                    <p class="vr-status">${esc(film.status)}</p>
                  </div>
                  <div class="vr-meta-right">
                    <span class="vr-mono">${esc(film.runtimeLabel)}${film.picture ? ` · ${esc(film.picture)}` : ''}</span>
                    ${film.urls?.lightVideo ? `
                      <div class="vr-quality" role="group" aria-label="Video file size">
                        <button type="button" class="${!useLightVideo ? 'on' : ''}" data-vr-quality="full">1080p (${esc(fmtMB(film.videoBytes))})</button>
                        <button type="button" class="${useLightVideo ? 'on' : ''}" data-vr-quality="light">540p (${esc(fmtMB(film.lightVideoBytes))})</button>
                      </div>
                    ` : ''}
                  </div>
                </div>
                <p class="vr-wall-label">${esc(film.wallLabel)}</p>
                ${creditsParts.length ? `<p class="vr-credits">${esc(creditsParts.join(' · '))}</p>` : ''}
                ${film.source?.shown?.length ? `<p class="vr-source-note">Source work: ${esc(film.source.work)} (${esc(film.source.shown.join('; '))})</p>` : ''}
              </div>
            </section>

            <aside class="vr-sidebar" aria-label="Chapters and archival records">
              <div class="vr-panel">
                <div class="vr-panel-head">
                  <h2>Chapters</h2>
                  <span class="vr-mono">${chapters.length} markers</span>
                </div>
                <div id="vr-chapters" class="vr-chapters"></div>
              </div>

              <div class="vr-panel">
                <div class="vr-panel-head">
                  <h2>Transcript &amp; Captions</h2>
                  <span class="vr-mono">${film.shotCount} shots</span>
                </div>
                <div class="vr-links">
                  ${film.urls?.transcript ? `<a href="${esc(film.urls.transcript)}" target="_blank" rel="noopener">Transcript (Markdown)</a>` : ''}
                  ${film.urls?.captions ? `<a href="${esc(film.urls.captions)}" target="_blank" rel="noopener">Captions (WebVTT)</a>` : ''}
                  ${film.urls?.chapters ? `<a href="${esc(film.urls.chapters)}" target="_blank" rel="noopener">Chapters (WebVTT)</a>` : ''}
                </div>
                ${film.urls?.transcript ? `
                  <details class="vr-transcript-box"${transcriptOpen ? ' open' : ''}>
                    <summary>Read Transcript</summary>
                    <pre id="vr-transcript-body" class="vr-transcript-body"></pre>
                  </details>
                ` : ''}
                <details class="vr-research-disclosure">
                  <summary>For Researchers &amp; Agents (Manifest &amp; JSON-LD)</summary>
                  <div class="vr-links">
                    ${film.urls?.manifest ? `<a href="${esc(film.urls.manifest)}" target="_blank" rel="noopener">Shot Manifest (JSON)</a>` : ''}
                    ${film.urls?.jsonld ? `<a href="${esc(film.urls.jsonld)}" target="_blank" rel="noopener">Linked Data (JSON-LD)</a>` : ''}
                  </div>
                  <p class="vr-agent-note">Agents can read this film shot by shot via MCP <code>read_film</code> or <code>cite("film", "${esc(film.id)}")</code> without playing video.</p>
                </details>
              </div>
            </aside>
          </main>
        ` : `
          <div class="vr-empty">No films are mounted in this viewing room.</div>
        `}

        ${(prevRoom || nextRoom) ? `
          <nav class="vr-doorways" aria-label="Adjacent rooms">
            ${prevRoom ? `
              <button type="button" class="vr-doorway-btn vr-doorway-prev" data-vr-room="${esc(prevRoom.id)}">
                <span class="vr-doorway-kicker">Previous Room</span>
                <span class="vr-doorway-title">← ${esc(prevRoom.title)}</span>
              </button>
            ` : '<span></span>'}
            ${nextRoom ? `
              <button type="button" class="vr-doorway-btn vr-doorway-next" data-vr-room="${esc(nextRoom.id)}">
                <span class="vr-doorway-kicker">Next Room</span>
                <span class="vr-doorway-title">${esc(nextRoom.title)} →</span>
              </button>
            ` : '<span></span>'}
          </nav>
        ` : ''}
      </div>
    `

    if (!film) return
    renderChapterList(film, chapters)
    ensureChaptersLoaded(film)

    const video = getVideoEl()
    if (video) {
      enableDefaultCaptions(video)
      video.addEventListener('timeupdate', () => highlightActiveChapter(video.currentTime))
      video.addEventListener('seeked', () => highlightActiveChapter(video.currentTime))
      if (pendingSeekTime !== null) {
        const t = pendingSeekTime
        const shouldPlay = pendingAutoPlay
        pendingSeekTime = null
        pendingAutoPlay = false
        const apply = () => {
          try { video.currentTime = t } catch { /* noop */ }
          highlightActiveChapter(t)
          if (shouldPlay) video.play().catch(() => {})
        }
        if (video.readyState >= 1) apply()
        else video.addEventListener('loadedmetadata', apply, { once: true })
      }
    }

    const details = el.querySelector('.vr-transcript-box')
    if (details) {
      details.addEventListener('toggle', () => {
        transcriptOpen = details.open
        if (details.open) loadTranscriptPreview(film)
      })
      if (details.open) loadTranscriptPreview(film)
    }
  }

  el.addEventListener('click', (e) => {
    const enter3dBtn = e.target.closest('[data-vr-enter-3d]')
    if (enter3dBtn) {
      const video = getVideoEl()
      const t = video?.currentTime ?? 0
      const wasPlaying = Boolean(video && !video.paused)
      if (video && !video.paused) video.pause()
      onEnter3D?.({ placeId: activePlace?.id, currentTime: t, autoPlay: wasPlaying })
      return
    }
    const roomBtn = e.target.closest('[data-vr-room]')
    if (roomBtn) {
      const targetId = roomBtn.dataset.vrRoom
      if (targetId && targetId !== activePlace?.id) {
        const video = getVideoEl()
        if (video && !video.paused) video.pause()
        onSelectRoom?.(targetId)
      }
      return
    }
    const filmBtn = e.target.closest('[data-vr-film]')
    if (filmBtn) {
      const nextId = filmBtn.dataset.vrFilm
      if (nextId && nextId !== activeFilmId) {
        activeFilmId = nextId
        transcriptOpen = false
        render()
      }
      return
    }
    const qualBtn = e.target.closest('[data-vr-quality]')
    if (qualBtn) {
      const nextLight = qualBtn.dataset.vrQuality === 'light'
      if (nextLight !== useLightVideo) {
        const video = getVideoEl()
        const t = video?.currentTime ?? 0
        const wasPlaying = Boolean(video && !video.paused)
        useLightVideo = nextLight
        render()
        const nextVideo = getVideoEl()
        if (nextVideo) {
          const restore = () => {
            try { nextVideo.currentTime = t } catch { /* noop */ }
            if (wasPlaying) nextVideo.play().catch(() => {})
          }
          if (nextVideo.readyState >= 1) restore()
          else nextVideo.addEventListener('loadedmetadata', restore, { once: true })
        }
      }
      return
    }
    const chBtn = e.target.closest('[data-vr-chapter-start]')
    if (chBtn) {
      const start = Number(chBtn.dataset.vrChapterStart)
      const video = getVideoEl()
      if (video && Number.isFinite(start)) {
        const seekNow = () => {
          video.currentTime = start
          highlightActiveChapter(start)
        }
        if (video.readyState >= 1) {
          seekNow()
        } else {
          video.addEventListener('loadedmetadata', seekNow, { once: true })
          video.load()
        }
      }
    }
  })

  return {
    open(place, opts = {}) {
      activePlace = place
      activeDoorways = {
        prevRoom: opts?.prevRoom ?? place?._doorways?.prevRoom ?? null,
        nextRoom: opts?.nextRoom ?? place?._doorways?.nextRoom ?? null,
      }
      if (opts.filmId) activeFilmId = opts.filmId
      else if (!activeFilmId && place?.films?.[0]?.id) activeFilmId = place.films[0].id
      pendingSeekTime = Number.isFinite(opts.currentTime) ? opts.currentTime : null
      pendingAutoPlay = Boolean(opts.autoPlay)
      el.classList.add('open')
      render()
    },
    close() {
      unloadMediaIn(el)
      el.classList.remove('open')
    },
    isOpen: () => el.classList.contains('open'),
    activePlaceId: () => activePlace?.id ?? null,
    render,
  }
}
