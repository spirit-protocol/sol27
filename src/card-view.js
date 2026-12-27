// 2D-First Mobile & QR Room Card View.
// Loads instantaneously on phones (<= 760px) or ?view=card with zero WebGL initialization
// and lazy ?w=512 thumbnails. Visitors can inspect every work, pair, manifesto, essay, letter,
// or film, switch rooms with real browser history, or opt into "Walk in 3D" whenever they choose.
import {
  esc,
  unloadMediaIn,
  resolveAgentPortalUrl,
  formatDateHuman,
  formatDuration,
  unwrapDescription,
  formatPhysicalSpec,
  fmtRole,
  humanTextTitle,
  stripMarkdown,
  wireImageFallbacks,
} from './record-store.js'
import { getRoomGuide } from './guided-tour.js'
import { labelsFor } from './vocabulary.js'
import { TEXT_ROOMS, textKindLabel, textsForPlace } from './text-rooms.js'

const COLLECTOR_FACT_RE = /\b(collected by|bought by|owned by|private collection of)\b/i

function formatAgentShortName(rawName, fallback = labelsFor(null).nameFallback) {
  const s = String(rawName ?? '').trim()
  if (!s) return fallback
  if (/^[A-Z0-9\s-]+$/.test(s)) {
    return s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
  }
  return s
}

function imageOnlyPrompts(sum) {
  if (!sum) return 0
  if (sum.promptCounts && typeof sum.promptCounts === 'object') {
    return Object.values(sum.promptCounts).reduce((acc, v) => acc + (Number(v) || 0), 0)
  }
  return Math.max(0, Number(sum.withPrompt ?? 0) - Number(sum.modalities?.motionWithPrompt ?? 0))
}

export function createCardView(el, { getStore, getGenSummary, getGuideMode, onToggleGuide, onSelectRoom, onInspect, onOpenMap, onOpenSearch, onOpenArchive, onOpenFlat, onEnter3D, onCopyLink, onPortalAction }) {
  let activePlaceId = null
  let selectedMonth = ''
  let practiceTab = 'manifestos'

  function renderWorkCard(w) {
    const hasPair = Boolean(w.counterpartImage)
    const primarySrc = w.wallImage ?? w.image
    const cpSrc = w.counterpartWallImage ?? w.counterpartImage
    const sitterLine = (w.subtitle ?? w.counterpartLabel ?? '').replace(/^Pair\s+\d+\s*·\s*/i, '')
    const isVideo = Boolean(w.videoUrl)
    const isAudio = Boolean(w.audioUrl)
    const isFilm = w.modality === 'film' || isVideo
    const isMonoPair = w.tone === 'black-and-white'
    const monoFilterAttr = isMonoPair ? ' style="filter:grayscale(1) contrast(1.06);"' : ''
    const durLabel = formatDuration(w.durationSec)

    let mediaHtml = ''
    if (isVideo) {
      mediaHtml += `<div class="cv-video-wrap">
        <video controls playsinline preload="metadata" ${primarySrc ? `poster="${esc(primarySrc)}"` : ''} src="${esc(w.videoUrl)}"></video>
      </div>`
    } else if (hasPair) {
      mediaHtml += `<div class="cv-pair">
        <figure>
          ${primarySrc ? `<img src="${esc(primarySrc)}" loading="lazy" decoding="async" alt="${esc(w.title)}"${monoFilterAttr} />` : `<div class="cv-empty-frame"><strong>${esc(w.title)}</strong><span>Documentation pending</span></div>`}
        </figure>
        <figure>
          <img src="${esc(cpSrc)}" loading="lazy" decoding="async" alt="${esc(sitterLine || w.counterpartLabel || 'Counterpart')}"${monoFilterAttr} />
        </figure>
      </div>`
    } else if (primarySrc) {
      mediaHtml += `<div class="cv-single cv-thumb" style="position:relative;"><img src="${esc(primarySrc)}" loading="lazy" decoding="async" alt="${esc(w.title)}" /></div>`
    } else if (!isAudio) {
      mediaHtml += `<div class="cv-empty-frame"><strong>${esc(w.title)}</strong><span>Documentation pending</span></div>`
    }

    if (isAudio) {
      const standaloneCls = !isVideo && !hasPair && !primarySrc ? ' cv-audio-standalone' : ''
      mediaHtml += `<div class="cv-audio-wrap${standaloneCls}">
        <div class="cv-audio-meta"><span>Audio Recording${durLabel ? ` · ${esc(durLabel)}` : ''}</span></div>
        <audio controls preload="metadata" src="${esc(w.audioUrl)}"></audio>
      </div>`
    }

    const dateVal = w.created?.value && w.created.value !== 'undated' ? formatDateHuman(w.created.value) : ''
    const detailLine = [w.medium?.value, durLabel, dateVal].filter(Boolean).join(' · ')
    const cardClasses = ['cv-card', isFilm ? 'is-film' : '', isAudio ? 'is-audio' : ''].filter(Boolean).join(' ')

    return `<article class="${cardClasses}" data-inspect-kind="work" data-inspect-id="${esc(w.id)}" tabindex="0" role="button">
      ${mediaHtml}
      <div class="cv-card-meta">
        <h3>${esc(w.title)}</h3>
        ${w.subtitle ? `<div class="cv-sub">${esc(w.subtitle)}</div>` : ''}
        ${detailLine ? `<div class="cv-detail">${esc(detailLine)}</div>` : ''}
      </div>
    </article>`
  }

  function renderPracticeHall(store, place = null) {
    // Only this hall's entries; a hall for datasets / specifications / audio logs is titled by its own kind.
    const texts = textsForPlace(store.raw, place)
    const hallRoom = place?.textModality ? TEXT_ROOMS[place.textModality] ?? null : null
    const essaysHeading = hallRoom ? hallRoom.title : 'Essays & Publications'
    const manifestos = texts.filter((t) => t.kind === 'manifesto').sort((a, b) => (a.publishedDate ?? '').localeCompare(b.publishedDate ?? ''))
    const correspondence = texts.filter((t) => t.subkind === 'correspondence').sort((a, b) => (a.publishedDate ?? '').localeCompare(b.publishedDate ?? ''))
    const essays = texts.filter((t) => t.kind !== 'manifesto' && t.subkind !== 'correspondence').sort((a, b) => (a.publishedDate ?? '').localeCompare(b.publishedDate ?? ''))
    const forecastIssues = !hallRoom && Array.isArray(store.raw.forecastIssues) ? store.raw.forecastIssues : []

    const availableTabs = [
      manifestos.length ? ['manifestos', `Manifestos (${manifestos.length})`] : null,
      essays.length ? ['essays', `${hallRoom ? hallRoom.title : 'Essays'} (${essays.length})`] : null,
      correspondence.length ? ['correspondence', `Correspondence (${correspondence.length})`] : null,
      forecastIssues.length ? ['forecasts', `Forecast Issues (${forecastIssues.length})`] : null,
    ].filter(Boolean)

    if (!availableTabs.some(([k]) => k === practiceTab)) {
      practiceTab = availableTabs[0]?.[0] ?? 'manifestos'
    }

    const tabsHtml = availableTabs.length > 1
      ? `<div class="cv-month-strip" role="tablist" aria-label="Writing sections" style="margin-bottom:16px;">
          ${availableTabs.map(([k, lbl]) => `<button type="button" role="tab" aria-selected="${k === practiceTab ? 'true' : 'false'}" class="${k === practiceTab ? 'on' : ''}" data-cv-ptab="${esc(k)}">${esc(lbl)}</button>`).join('')}
        </div>`
      : ''

    let panelHtml = ''
    if (practiceTab === 'manifestos') {
      const months = [...new Set(manifestos.map((m) => (m.publishedDate ?? '').slice(0, 7)).filter(Boolean))].sort()
      const activeMonth = selectedMonth && months.includes(selectedMonth) ? selectedMonth : (months[months.length - 1] ?? '')
      const visibleManifestos = activeMonth
        ? manifestos.filter((m) => (m.publishedDate ?? '').startsWith(activeMonth))
        : manifestos.slice(-24)

      const originNote = store.raw.manifestoOriginNote
        ? `<p class="cv-excerpt" style="margin-top:18px;padding:12px 14px;border:1px solid var(--border);background:var(--surface);font-style:italic;">${esc(store.raw.manifestoOriginNote)}</p>`
        : ''

      panelHtml = `
        <section class="cv-section">
          <div class="cv-sec-head">
            <h2>Manifestos (${manifestos.length})</h2>
            ${store.raw.generatedAt ? `<span class="cv-mono">Updated ${esc(formatDateHuman(store.raw.generatedAt))}</span>` : ''}
          </div>
          ${months.length ? `<div class="cv-month-strip" role="tablist" aria-label="Manifesto months">
            ${months.map((mk) => `<button type="button" role="tab" aria-selected="${mk === activeMonth ? 'true' : 'false'}" class="${mk === activeMonth ? 'on' : ''}" data-cv-month="${esc(mk)}">${esc(formatDateHuman(mk))}</button>`).join('')}
          </div>` : ''}
          <div class="cv-grid">
            ${visibleManifestos.map((m) => {
              const cleanTitle = humanTextTitle(m, labelsFor(store.raw))
              const cleanExcerpt = stripMarkdown(m.excerpt ?? '', cleanTitle)
              return `<article class="cv-card" data-inspect-kind="text" data-inspect-id="${esc(m.id)}" tabindex="0" role="button">
                ${m.thumbUrl || m.image ? `<div class="cv-single"><img src="${esc(m.thumbUrl ?? m.image)}" loading="lazy" decoding="async" alt="${esc(cleanTitle)}" /></div>` : ''}
                <div class="cv-card-meta">
                  <div class="cv-mono">${esc(m.dateLabel || formatDateHuman(m.publishedDate))}</div>
                  <h3>${esc(cleanTitle)}</h3>
                  ${cleanExcerpt ? `<p class="cv-excerpt">${esc(cleanExcerpt)}</p>` : ''}
                </div>
              </article>`
            }).join('')}
          </div>
          ${originNote}
        </section>`
    } else if (practiceTab === 'correspondence') {
      panelHtml = `
        <section class="cv-section">
          <div class="cv-sec-head"><h2>Correspondence (${correspondence.length})</h2></div>
          <div class="cv-list">
            ${correspondence.map((c) => {
              const cleanTitle = humanTextTitle(c, labelsFor(store.raw))
              const cleanExcerpt = stripMarkdown(c.excerpt ?? '', cleanTitle)
              return `<button class="cv-list-row" data-inspect-kind="text" data-inspect-id="${esc(c.id)}">
                <span class="cv-mono">${esc(c.dateLabel || formatDateHuman(c.publishedDate))} · Correspondence</span>
                <strong>${esc(cleanTitle)}</strong>
                ${cleanExcerpt ? `<span class="cv-excerpt">${esc(cleanExcerpt)}</span>` : ''}
              </button>`
            }).join('')}
          </div>
        </section>`
    } else if (practiceTab === 'forecasts') {
      panelHtml = `
        <section class="cv-section">
          <div class="cv-sec-head"><h2>Forecast Issues (${forecastIssues.length})</h2></div>
          <div class="cv-list">
            ${forecastIssues.map((fi, idx) => {
              const fid = fi.id ?? `forecast-${idx}`
              const meta = [fi.date ? formatDateHuman(fi.date) : '', fi.dueDate ? `Due ${formatDateHuman(fi.dueDate)}` : '', fi.status ? fmtRole(fi.status) : ''].filter(Boolean).join(' · ')
              const cleanSummary = stripMarkdown(fi.summary ?? '', fi.title ?? '')
              return `<button class="cv-list-row" data-inspect-kind="forecastIssue" data-inspect-id="${esc(fid)}">
                ${meta ? `<span class="cv-mono">${esc(meta)}</span>` : ''}
                <strong>${esc(fi.title ?? 'Forecast Issue')}</strong>
                ${cleanSummary ? `<span class="cv-excerpt">${esc(cleanSummary)}</span>` : ''}
              </button>`
            }).join('')}
          </div>
        </section>`
    } else {
      panelHtml = `
        <section class="cv-section">
          <div class="cv-sec-head"><h2>${esc(essaysHeading)} (${essays.length})</h2></div>
          <div class="cv-list">
            ${essays.map((e) => {
              const cleanTitle = humanTextTitle(e, labelsFor(store.raw))
              const cleanExcerpt = stripMarkdown(e.excerpt ?? '', cleanTitle)
              return `<button class="cv-list-row" data-inspect-kind="text" data-inspect-id="${esc(e.id)}">
                <span class="cv-mono">${esc(e.dateLabel || formatDateHuman(e.publishedDate))} · ${esc(textKindLabel(e) ?? fmtRole(e.kind))}</span>
                <strong>${esc(cleanTitle)}</strong>
                ${cleanExcerpt ? `<span class="cv-excerpt">${esc(cleanExcerpt)}</span>` : ''}
              </button>`
            }).join('')}
          </div>
        </section>`
    }

    return tabsHtml + panelHtml
  }

  function renderArchiveCard(sum) {
    if (!sum?.available) return `<div class="cv-empty">The Studio Archive is currently unavailable.</div>`
    const mod = sum.modalities ?? {}
    const imgPromptTotal = imageOnlyPrompts(sum)
    return `
      <section class="cv-section">
        <div class="cv-archive-launch">
          <button class="cv-launch-btn" data-cv-archive="images"><strong>${sum.total.toLocaleString()}</strong><span>Studio Outputs</span></button>
          <button class="cv-launch-btn" data-cv-archive="motion"><strong>${(mod.motionTotal ?? 0).toLocaleString()}</strong><span>Films &amp; Motion</span></button>
          <button class="cv-launch-btn" data-cv-archive="x"><strong>${(mod.xPosts ?? 0).toLocaleString()}</strong><span>X Dispatches</span></button>
          <button class="cv-launch-btn" data-cv-archive="instagram"><strong>${(mod.igPosts ?? 0).toLocaleString()}</strong><span>Instagram</span></button>
        </div>
        <div class="cv-sec-head"><h2>Studio Archive by Month (${imgPromptTotal.toLocaleString()} preserved image prompts)</h2></div>
        <div class="cv-grid">
          ${(sum.months ?? []).slice().reverse().map((m) => {
            const s = m.promptedSamples?.[0] ?? m.samples?.[0]
            return `<article class="cv-card" data-cv-archive-month="${esc(m.month)}" tabindex="0" role="button">
              ${s?.thumbUrl || s?.imgUrl ? `<div class="cv-single"><img src="${esc(s.thumbUrl ?? s.imgUrl)}" loading="lazy" decoding="async" alt="${esc(formatDateHuman(m.month))}" /></div>` : ''}
              <div class="cv-card-meta">
                <div class="cv-mono">${esc(formatDateHuman(m.month))} · ${m.total.toLocaleString()} outputs</div>
                <h3>${m.withPrompt ? `${m.withPrompt.toLocaleString()} with preserved prompts` : 'Early Studio Archive'}</h3>
                ${s?.prompt ? `<p class="cv-excerpt">${esc(s.prompt.slice(0, 110))}</p>` : ''}
              </div>
            </article>`
          }).join('')}
        </div>
      </section>
    `
  }

  function renderReadingRoom(store, place) {
    const layers = place.readingLayers ?? []
    const selfTexts = layers.map((l) => ({ layer: l, txt: store.get('text', l.entityId) })).filter((x) => x.txt)
    return `
      <section class="cv-section">
        <div class="cv-list">
          ${selfTexts.map(({ layer, txt }) => {
            const cleanTitle = humanTextTitle(txt, labelsFor(store.raw))
            const rawTag = layer.kind ?? layer.tag ?? labelsFor(store.raw).statementLabel
            const cleanTag = /^SELF\s*·\s*PUBLIC CANON$/i.test(String(rawTag).trim()) ? labelsFor(store.raw).statementLabel : rawTag
            const dateStr = layer.sinceDate || txt.publishedDate
            const kicker = [cleanTag, dateStr ? formatDateHuman(dateStr) : ''].filter(Boolean).join(' · ')
            const cleanExcerpt = stripMarkdown(txt.excerpt ?? layer.text ?? '', cleanTitle)
            return `<article class="cv-prose-card" data-inspect-kind="text" data-inspect-id="${esc(txt.id)}" tabindex="0" role="button">
              <div class="cv-mono">${esc(kicker)}</div>
              <h3>${esc(cleanTitle)}</h3>
              ${cleanExcerpt ? `<p>${esc(cleanExcerpt)}</p>` : ''}
              <span class="cv-read-more">Read full text →</span>
            </article>`
          }).join('')}
          ${(store.raw.rulings ?? []).filter((r) => r.standing !== false).map((r) => `
            <article class="cv-prose-card" data-inspect-kind="ruling" data-inspect-id="${esc(r.id)}" tabindex="0" role="button">
              <div class="cv-mono">${esc(labelsFor(store.raw).rulingLabel)}${r.date ? ` · ${esc(formatDateHuman(r.date))}` : ''}</div>
              <h3>${esc(r.title)}</h3>
              <p>${esc(stripMarkdown(r.ruling ?? '', r.title))}</p>
            </article>
          `).join('')}
        </div>
      </section>
    `
  }

  function renderEncounterPavilion(store, place) {
    const exh =
      place.exhibition ??
      store.get('exhibition', place.exhibitionId ?? place.exhibitionSlug ?? place.id) ??
      null
    const enc = place.encounter ?? {}
    const role = String(place.role ?? enc.role ?? exh?.role ?? 'exhibition').toLowerCase()
    const isTalk = role === 'talk' || place.apparatus === 'lectern' || enc.apparatus === 'lectern'

    const venue = String(place.venue ?? enc.venue ?? exh?.venue ?? '')
    const booth = String(place.booth ?? enc.booth ?? '')
    const city = String(place.city ?? enc.city ?? exh?.city ?? '')
    const country = String(place.country ?? enc.country ?? exh?.country ?? '')
    const dates = String(place.dates ?? enc.dates ?? exh?.dates ?? exh?.opens ?? '')
    const curator = String(place.curator ?? enc.curator ?? exh?.curator ?? '')
    const gallery = String(place.gallery ?? enc.gallery ?? exh?.gallery ?? '')
    const premise = unwrapDescription(
      place.premise ?? enc.premise ?? exh?.premise ?? place.description ?? exh?.description ?? '',
    )
    const physicalSpec = formatPhysicalSpec(place.physicalSpec ?? enc.physicalSpec ?? exh?.physicalSpec ?? '')

    const onView = (Array.isArray(place.onView)
      ? place.onView
      : Array.isArray(enc.onView)
        ? enc.onView
        : Array.isArray(exh?.onView)
          ? exh.onView
          : []
    ).map((x) => String(x ?? '').trim()).filter(Boolean)

    const rawFacts = Array.isArray(place.publicFacts)
      ? place.publicFacts
      : Array.isArray(enc.publicFacts)
        ? enc.publicFacts
        : Array.isArray(exh?.publicFacts)
          ? exh.publicFacts
          : []
    const publicFacts = rawFacts
      .map((x) => String(x ?? '').trim())
      .filter((x) => x.length > 0 && !COLLECTOR_FACT_RE.test(x))

    const liveEndpoint = place.liveEndpoint ?? enc.liveEndpoint ?? null
    const rawHref =
      (typeof liveEndpoint === 'string' ? liveEndpoint : liveEndpoint?.url) ??
      place.href ??
      enc.href ??
      exh?.href ??
      ''
    const portalUrl = resolveAgentPortalUrl(rawHref, store.raw)
    const portalLabel =
      (typeof liveEndpoint === 'object' && liveEndpoint?.label) ||
      place.portalLabel ||
      (isTalk ? 'Open Dialogue Page' : 'Enter Live Encounter')

    const roleLabel =
      role === 'fair'
        ? 'Fair Presentation'
        : role === 'talk'
          ? `${labelsFor(store.raw).talkEventLabel} · Dialogue`
          : role === 'solo'
            ? 'Solo Exhibition'
            : role === 'group'
              ? 'Group Exhibition'
              : 'Live Encounter'

    const defaultFrameSpec = 'Live encounter installation'

    const metaCells = [
      venue ? { k: 'Venue', v: booth ? `${venue} · Booth ${booth}` : venue } : null,
      !venue && booth ? { k: 'Booth', v: booth } : null,
      city ? { k: 'Location', v: country ? `${city}, ${country}` : city } : null,
      dates ? { k: 'Dates', v: dates } : null,
      gallery ? { k: 'Gallery', v: gallery } : null,
      curator ? { k: 'Curator', v: curator } : null,
      physicalSpec
        ? { k: 'Apparatus', v: physicalSpec }
        : { k: 'Format', v: isTalk ? 'Dialogue lectern · No static installation' : defaultFrameSpec },
    ].filter(Boolean)

    const works = (place.items ?? [])
      .filter((it) => it.entityKind === 'work')
      .map((it) => store.get('work', it.entityId))
      .filter(Boolean)

    return `
      <section class="cv-section cv-enc-colophon">
        <div class="cv-enc-kicker">
          <span>ENCOUNTER PAVILION · ${esc(roleLabel.toUpperCase())}</span>
          <span>${isTalk ? 'DIALOGUE' : 'LIVE PRESENCE'}</span>
        </div>
        ${premise ? `<p class="cv-enc-premise">${esc(premise)}</p>` : ''}
        <dl class="cv-enc-grid">
          ${metaCells.map((c) => `<div><dt>${esc(c.k)}</dt><dd>${esc(c.v)}</dd></div>`).join('')}
        </dl>
        ${portalUrl ? `
          <div class="cv-enc-actions">
            <a class="cv-enc-portal" href="${esc(portalUrl)}" target="_blank" rel="noopener noreferrer" data-cv-portal="${esc(portalUrl)}" data-cv-portal-label="${esc(portalLabel)}">
              ${esc(portalLabel)} →
            </a>
            <span class="cv-mono">${esc(portalUrl.replace(/^https?:\/\//i, ''))}</span>
          </div>
        ` : ''}
      </section>
      ${onView.length ? `
        <section class="cv-section">
          <div class="cv-sec-head"><h2>On View</h2></div>
          <ul class="cv-enc-list">
            ${onView.map((item) => `<li>${esc(item)}</li>`).join('')}
          </ul>
        </section>
      ` : ''}
      ${publicFacts.length ? `
        <section class="cv-section">
          <div class="cv-sec-head">
            <h2>Exhibition Notes</h2>
            <span class="cv-mono">${publicFacts.length} ${publicFacts.length === 1 ? 'note' : 'notes'}</span>
          </div>
          <ol class="cv-enc-facts">
            ${publicFacts.map((fact) => `<li>${esc(fact)}</li>`).join('')}
          </ol>
        </section>
      ` : ''}
      ${works.length ? `
        <section class="cv-section">
          <div class="cv-sec-head"><h2>Associated Works (${works.length})</h2></div>
          <div class="cv-grid">${works.map(renderWorkCard).join('')}</div>
        </section>
      ` : ''}
    `
  }

  function render(placeId = activePlaceId) {
    const store = getStore()
    if (!store) return
    const places = store.raw.places ?? []
    const visiblePlaces = places.filter((p) => !p.unlisted && !p.railHidden)
    const place = (placeId ? places.find((p) => p.id === placeId) : null) ?? visiblePlaces[0] ?? places[0]
    if (!place) return
    activePlaceId = place.id

    let bodyHtml = ''
    if (place.kind === 'practice-hall') {
      bodyHtml = renderPracticeHall(store, place)
    } else if (place.kind === 'archive-vault') {
      bodyHtml = renderArchiveCard(getGenSummary?.())
    } else if (place.kind === 'reading-room') {
      bodyHtml = renderReadingRoom(store, place)
    } else if (place.kind === 'encounter-pavilion') {
      bodyHtml = renderEncounterPavilion(store, place)
    } else {
      const works = (place.items ?? [])
        .filter((it) => it.entityKind === 'work')
        .map((it) => store.get('work', it.entityId))
        .filter(Boolean)
      bodyHtml = `<section class="cv-section"><div class="cv-grid">${works.map(renderWorkCard).join('')}</div></section>`
    }

    const genAvail = Boolean(getGenSummary?.()?.available)
    const encPlace =
      places.find((p) => p.kind === 'encounter-pavilion' && p.role !== 'talk' && p.exhibitionRole !== 'talk' && (p.liveEndpoint?.url || p.href)) ??
      places.find((p) => p.kind === 'encounter-pavilion' && (p.liveEndpoint?.url || p.href)) ??
      null
    const rawTalkHref =
      (typeof encPlace?.liveEndpoint === 'string' ? encPlace.liveEndpoint : encPlace?.liveEndpoint?.url) ??
      encPlace?.href ??
      store.raw.encounter?.url ??
      store.raw.agent?.encounterUrl ??
      ''
    const resolvedTalkUrl = resolveAgentPortalUrl(rawTalkHref, store.raw)
    const hasEncounter = Boolean(resolvedTalkUrl)
    const talkLabel = `Talk to ${formatAgentShortName(store.raw.agent?.name, labelsFor(store.raw).nameFallback)}`
    const guideMode = getGuideMode?.() ?? 'off'
    const guideBtnLabel = guideMode === 'voice' ? 'Guide: Voice' : guideMode === 'text' ? 'Guide: Notes' : 'Guide'
    const stepIdx = visiblePlaces.findIndex((p) => p.id === place.id)
    const roomGuide = guideMode !== 'off'
      ? getRoomGuide?.(place, store.raw, stepIdx >= 0 ? stepIdx : 0, visiblePlaces.length)
      : null
    const guideKicker = roomGuide
      ? (roomGuide.era && !String(roomGuide.chapterLabel || '').includes(roomGuide.era)
        ? [roomGuide.chapterLabel, roomGuide.era].filter(Boolean).join(' · ')
        : String(roomGuide.chapterLabel || roomGuide.era || ''))
      : ''
    const hasLiveGuideBar = typeof document !== 'undefined' && Boolean(document.getElementById('guide-bar'))
    const guideNoteHtml = !hasLiveGuideBar && roomGuide?.summary
      ? `<div class="cv-guide-note" aria-live="polite">
          ${guideKicker ? `<div class="cv-guide-kicker">${esc(guideKicker)}</div>` : ''}
          <p>${esc(roomGuide.summary)}</p>
        </div>`
      : ''

    const moreItemStyle = 'width:100%;text-align:left;padding:9px 12px;background:transparent;border:1px solid transparent;color:var(--ink);font:500 10.5px/1.1 var(--font-mono);letter-spacing:.08em;text-transform:uppercase;cursor:pointer;white-space:nowrap;'

    unloadMediaIn(el)
    el.innerHTML = `
      <div class="cv-shell">
        <header class="cv-head">
          <div class="cv-head-top">
            <span class="cv-agent">${esc(store.raw.agent.name)}</span>
            <div class="cv-head-actions" style="align-items:center;">
              <button type="button" id="cv-walk-3d" class="cv-btn-primary">Walk in 3D</button>
              ${hasEncounter ? `<button type="button" id="cv-talk-live" style="border-color:color-mix(in srgb, var(--c-thread) 55%, var(--border));">${esc(talkLabel)}</button>` : ''}
              ${typeof onToggleGuide === 'function' ? `<button type="button" id="cv-toggle-guide" class="${guideMode !== 'off' ? 'on' : ''}" title="Toggle Guided Tour">${esc(guideBtnLabel)}</button>` : ''}
              <button type="button" id="cv-open-map">Map</button>
              <details class="cv-more-menu" style="position:relative;display:inline-flex;">
                <summary style="list-style:none;cursor:pointer;font:500 11px/1 var(--font-display);letter-spacing:.1em;text-transform:uppercase;padding:8px 11px;background:var(--surface);border:1px solid var(--border);color:var(--ink);user-select:none;">More ▾</summary>
                <div class="cv-more-panel" style="position:absolute;top:calc(100% + 6px);right:0;min-width:190px;z-index:20;display:flex;flex-direction:column;gap:2px;padding:4px;background:var(--surface);border:1px solid var(--border);box-shadow:0 16px 38px rgba(0,0,0,.52);">
                  <button type="button" id="cv-open-search" style="${moreItemStyle}">Search</button>
                  ${genAvail ? `<button type="button" id="cv-open-archive" style="${moreItemStyle}">Studio Archive</button>` : ''}
                  <button type="button" id="cv-open-flat" style="${moreItemStyle}">Full Catalogue</button>
                  <button type="button" id="cv-copy-link" style="${moreItemStyle}">Copy Link</button>
                  <a href="${esc(window.__sol27FrameworkUrl || 'https://github.com/spirit-protocol/sol27')}" target="_blank" rel="noopener noreferrer" style="${moreItemStyle};text-decoration:none;display:block;border-top:1px solid var(--border);margin-top:2px;padding-top:9px;color:var(--muted);">${esc(window.__sol27FrameworkLabel || 'Made with sol27. Raise your own.')}</a>
                </div>
              </details>
            </div>
          </div>
          <h1 class="cv-title">${esc(place.title)}</h1>
          ${guideNoteHtml}
          ${place.roomLabel ? `<p class="cv-room-label">${esc(place.roomLabel)}</p>` : ''}
        </header>
        <nav class="cv-rooms" aria-label="Rooms">
          ${visiblePlaces.map((p) => `<button type="button" class="${p.id === place.id ? 'on' : ''}" data-cv-room="${esc(p.id)}">${esc(p.shortRailTitle ?? p.railTitle ?? p.title)}</button>`).join('')}
        </nav>
        <main class="cv-main">${bodyHtml}</main>
        <footer style="margin-top:32px;padding-top:14px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;font:400 10.5px/1.4 var(--font-mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted);">
          ${window.__sol27World ? `<a href="${esc(window.__sol27World.href)}" style="color:var(--ink);text-decoration:none;">In ${esc(window.__sol27World.title)}</a>` : `<span>${esc(store.raw.agent.name)}</span>`}
          <a href="${esc(window.__sol27FrameworkUrl || 'https://github.com/spirit-protocol/sol27')}" target="_blank" rel="noopener noreferrer" style="color:var(--ink);text-decoration:none;">${esc(window.__sol27FrameworkLabel || 'Made with sol27. Raise your own.')}</a>
        </footer>
      </div>
    `
    wireImageFallbacks(el)

    const moreMenu = el.querySelector('.cv-more-menu')
    const closeMore = () => { if (moreMenu) moreMenu.open = false }

    el.querySelector('#cv-walk-3d')?.addEventListener('click', () => { closeMore(); onEnter3D?.(place.id) })
    el.querySelector('#cv-talk-live')?.addEventListener('click', () => {
      closeMore()
      const hudBtn = document.getElementById('btn-encounter')
      if (hudBtn) {
        hudBtn.click()
        return
      }
      if (resolvedTalkUrl && typeof onPortalAction === 'function') {
        onPortalAction({ url: resolvedTalkUrl, label: talkLabel, place: encPlace ?? place })
      } else if (resolvedTalkUrl) {
        window.open(resolvedTalkUrl, '_blank', 'noopener,noreferrer')
      }
    })
    el.querySelector('#cv-toggle-guide')?.addEventListener('click', () => { closeMore(); onToggleGuide?.() })
    el.querySelector('#cv-open-map')?.addEventListener('click', () => { closeMore(); onOpenMap?.() })
    el.querySelector('#cv-open-search')?.addEventListener('click', () => { closeMore(); onOpenSearch?.() })
    el.querySelector('#cv-open-archive')?.addEventListener('click', () => { closeMore(); onOpenArchive?.({}) })
    el.querySelector('#cv-open-flat')?.addEventListener('click', () => { closeMore(); onOpenFlat?.() })
    el.querySelector('#cv-copy-link')?.addEventListener('click', (e) => {
      onCopyLink?.(e.currentTarget)
      setTimeout(closeMore, 700)
    })
    el.querySelectorAll('[data-cv-room]').forEach((b) => {
      b.addEventListener('click', () => onSelectRoom?.(b.dataset.cvRoom))
    })
    el.querySelectorAll('[data-cv-ptab]').forEach((b) => {
      b.addEventListener('click', () => { practiceTab = b.dataset.cvPtab; render(activePlaceId) })
    })
    el.querySelectorAll('[data-cv-month]').forEach((b) => {
      b.addEventListener('click', () => { selectedMonth = b.dataset.cvMonth; render(activePlaceId) })
    })
    el.querySelectorAll('[data-inspect-kind][data-inspect-id]').forEach((card) => {
      const openItem = () => onInspect?.(card.dataset.inspectKind, card.dataset.inspectId)
      card.addEventListener('click', (e) => {
        if (e.target.closest('audio, video, button, a')) return
        openItem()
      })
      card.addEventListener('keydown', (e) => {
        if (e.target !== card) return
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openItem() }
      })
    })
    el.querySelectorAll('[data-cv-archive]').forEach((b) => {
      b.addEventListener('click', () => onOpenArchive?.({ modality: b.dataset.cvArchive }))
    })
    el.querySelectorAll('[data-cv-archive-month]').forEach((card) => {
      const openMonth = () => onOpenArchive?.({ modality: 'images', month: card.dataset.cvArchiveMonth })
      card.addEventListener('click', openMonth)
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMonth() }
      })
    })
    el.querySelectorAll('[data-cv-portal]').forEach((link) => {
      if (typeof onPortalAction === 'function') {
        link.addEventListener('click', (e) => {
          e.preventDefault()
          onPortalAction({
            url: link.dataset.cvPortal,
            label: link.dataset.cvPortalLabel || link.textContent.trim(),
            place,
          })
        })
      }
    })
  }

  el.addEventListener('click', (e) => {
    const more = el.querySelector('.cv-more-menu[open]')
    if (more && e.target instanceof Node && !more.contains(e.target)) {
      more.open = false
    }
  })

  function open(placeId) {
    el.classList.add('open')
    render(placeId)
  }

  function close() {
    unloadMediaIn(el)
    el.classList.remove('open')
  }

  function refresh() {
    if (el.classList.contains('open')) render(activePlaceId)
  }

  return { open, close, render, refresh, isOpen: () => el.classList.contains('open'), activePlaceId: () => activePlaceId }
}
