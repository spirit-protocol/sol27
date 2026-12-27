// Full Catalogue [F]: Works, Exhibitions & CV, Writings, Press, Forecast Issues,
// People & Collaborators, Corrections, Rulings & Events (plus Claims Graph behind ?stewards=1).
import {
  esc,
  unloadMediaIn,
  copyTextWithFeedback,
  buildCanonicalEntityUrl,
  resolveAgentPortalUrl,
  formatStatusBadge,
  formatDateHuman,
  formatDuration,
  unwrapDescription,
  formatPhysicalSpec,
  fmtRole,
  dedupeContributors,
  humanTextTitle,
  stripMarkdown,
  wireImageFallbacks,
} from './record-store.js'
import { labelsFor } from './vocabulary.js'
import { TEXT_ROOMS, TEXT_ROOM_MODALITIES, textKindLabel, textRoomModality } from './text-rooms.js'

function triggerLiveEncounter(url, record = null) {
  const cleanUrl = String(url ?? '').trim()
  if (!cleanUrl) return
  const resolved = resolveAgentPortalUrl(cleanUrl, record) || cleanUrl
  const ev = new CustomEvent('solworld:live-encounter', {
    cancelable: true,
    detail: { url: resolved },
  })
  if (!window.dispatchEvent(ev)) return
  const btn = document.getElementById('btn-encounter')
  if (btn && (/\/(?:frame|encounter)\b/i.test(resolved) || /\/(?:frame|encounter)\b/i.test(cleanUrl))) {
    btn.click()
    return
  }
  if (/^https?:\/\//i.test(resolved)) {
    window.open(resolved, '_blank', 'noopener,noreferrer')
  }
}

function matchPublicFields(obj, q) {
  if (!q) return true
  if (!obj || typeof obj !== 'object') return false
  const fields = [
    obj.id,
    obj.title,
    obj.name,
    obj.subtitle,
    obj.summary,
    obj.detail,
    obj.venue,
    obj.city,
    obj.country,
    obj.dates,
    obj.opens,
    obj.curator,
    obj.outlet,
    obj.author,
    obj.kind,
    obj.subkind,
    obj.where,
    obj.ruling,
    obj.scope,
    obj.spokenLine,
    obj.excerpt,
    obj.entityName,
    obj.predicate,
    obj.valueText,
    obj.sourceFile,
    typeof obj.note === 'string' ? obj.note : obj.note?.value,
    obj.medium?.value,
    obj.dimensions?.value,
    obj.created?.value,
    unwrapDescription(obj.description),
    obj.before?.text,
    obj.after?.text,
    ...(Array.isArray(obj.roles) ? obj.roles : []),
    ...(Array.isArray(obj.onView) ? obj.onView : []),
  ]
  for (const val of fields) {
    if (val && String(val).toLowerCase().includes(q)) return true
  }
  return false
}

export function createFlatView(el, { getStore, getDate, onWalkTo, onInspect, onSwitchAgent, onToggleStewards, onClose }) {
  let tab = 'portfolio'
  let search = ''
  let statusFilter = 'all'
  let sortMode = 'order'
  let claimsLayer = 'all'
  let highlightId = null
  let pendingScrollHi = false

  function inspectEntity(kind, id) {
    if (!kind || !id) return
    close()
    if (typeof onInspect === 'function') {
      onInspect(kind, id)
      return
    }
    if (typeof window !== 'undefined' && typeof window.__palace?.inspect === 'function') {
      window.__palace.inspect(kind, id)
      return
    }
    onWalkTo?.(kind, id)
  }

  function isStewardsEnabled() {
    return new URLSearchParams(location.search).get('stewards') === '1'
  }

  function badge(status, statedBy = '') {
    const b = formatStatusBadge(status, statedBy)
    const titleAttr = b.detail ? ` title="Attributed to ${esc(b.detail)}"` : ''
    return `<span class="sw-badge ${b.cls}"${titleAttr}>${esc(b.text)}</span>`
  }

  function render() {
    const store = getStore()
    if (!store) return
    const rec = store.raw
    const asOfDate = getDate()
    const q = search.trim().toLowerCase()
    const matchText = (obj) => matchPublicFields(obj, q)
    const stewardsOn = isStewardsEnabled()

    const cg = stewardsOn ? (rec.claimsGraph ?? null) : null
    const witnessList = Array.isArray(rec.witness) ? rec.witness : []
    const forecastIssues = Array.isArray(rec.forecastIssues) ? rec.forecastIssues : []

    const tabs = [
      ['portfolio', `Works (${(rec.works ?? []).length})`],
      ['cv', `Exhibitions & CV (${(rec.exhibitions ?? []).length})`],
      // Datasets, specifications and audio logs get their own sections; Writings keeps the rest.
      ['accounts', `Writings (${(rec.texts ?? []).filter((t) => !textRoomModality(t)).length})`],
      ...TEXT_ROOM_MODALITIES
        .map((m) => [m, (rec.texts ?? []).filter((t) => textRoomModality(t) === m).length])
        .filter(([, n]) => n > 0)
        .map(([m, n]) => [`texts-${m}`, `${TEXT_ROOMS[m].title} (${n})`]),
      ...(witnessList.length ? [['press', `Press & Critical Reception (${witnessList.length})`]] : []),
      ...(forecastIssues.length ? [['forecasts', `Forecast Issues (${forecastIssues.length})`]] : []),
      ['people', `People & Collaborators (${(rec.people ?? []).length})`],
      ['corrections', `Errata (${(rec.corrections ?? []).length})`],
      ['rulings', `Rulings & Timeline (${(rec.rulings ?? []).length + (rec.events ?? []).length})`],
      ...(cg ? [['claims', `Claims Graph (${cg.counts.total})`]] : []),
    ]
    if (!tabs.some(([id]) => id === tab)) tab = 'portfolio'

    let content = ''

    if (tab === 'portfolio') {
      const orderedBodies = [...(rec.bodies ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      content = orderedBodies.map((body) => {
        let works = (rec.works ?? []).filter((w) => w.bodyId === body.id && matchText(w))
        if (statusFilter !== 'all') {
          works = works.filter((w) => w.medium?.status === statusFilter || (w.claims ?? []).some((c) => c.status === statusFilter))
        }
        if (sortMode === 'title') works = [...works].sort((a, b) => a.title.localeCompare(b.title))
        else if (sortMode === 'date-desc') works = [...works].sort((a, b) => String(b.created?.value ?? '').localeCompare(String(a.created?.value ?? '')))
        if (!works.length && q) return ''
        const bodyMeta = [
          body.order != null ? String(body.order).padStart(2, '0') : '',
          body.dates?.value,
          body.venue?.value,
        ].filter(Boolean).join(' · ')
        return `<section class="fv-body-sec ${highlightId === body.id ? 'is-hi' : ''}">
          <div class="fv-body-head">
            <div>
              ${bodyMeta ? `<span class="mono">${esc(bodyMeta)}</span>` : ''}
              <h2><button type="button" class="sw-link" style="text-decoration:none;font:inherit;" data-inspect-kind="body" data-inspect-id="${esc(body.id)}">${esc(body.name)}</button></h2>
              ${body.line?.value ? `<div class="fv-meta">${esc(body.line.value)}</div>` : ''}
            </div>
          </div>
          ${body.inventoryNote?.value ? `<div class="fv-inv-note">${esc(body.inventoryNote.value)}</div>` : ''}
          <div class="fv-grid">${works.map((w) => {
            const corrs = store.correctionsFor(w.id, asOfDate)
            const place = store.placementByEntity.get(w.id)
            const isHi = highlightId === w.id ? 'is-hi' : ''
            const primarySrc = w.wallImage ?? w.image
            const isVideo = Boolean(w.videoUrl)
            const isAudio = Boolean(w.audioUrl)
            const isFilm = w.modality === 'film' || isVideo
            const durLabel = formatDuration(w.durationSec)
            const rawDate = w.dateLabel ?? w.created?.value
            const dateDisplay = rawDate && rawDate !== 'undated'
              ? formatDateHuman(rawDate)
              : (body.dates?.value ?? '')
            const physSpec = formatPhysicalSpec(w.physicalSpec)
            const contribs = dedupeContributors(w.provenance?.contributors)
            const showings = []
            const seenEx = new Set()
            for (const s of w.showings ?? []) {
              const exId = typeof s === 'string' ? s : s?.exhibitionId
              if (!exId || seenEx.has(exId)) continue
              seenEx.add(exId)
              const ex = store.get('exhibition', exId)
              if (ex) showings.push(ex)
            }
            const liveUrl = typeof w.liveEndpoint === 'string' ? w.liveEndpoint : w.liveEndpoint?.url
            const liveLabel = (typeof w.liveEndpoint === 'object' && w.liveEndpoint?.label) || 'Enter Live Encounter'

            let mediaStageHtml = ''
            if (isVideo) {
              mediaStageHtml += `<div class="fv-thumb-row fv-video-stage" style="position:relative;">
                <video controls playsinline preload="metadata" ${primarySrc ? `poster="${esc(primarySrc)}"` : ''} src="${esc(w.videoUrl)}"></video>
              </div>`
            } else if (primarySrc || w.counterpartImage || !isAudio) {
              mediaStageHtml += `<div class="fv-thumb-row" style="position:relative;">
                ${primarySrc
                  ? `<img src="${esc(primarySrc)}" loading="lazy" decoding="async" alt="${esc(w.title)}">`
                  : `<div class="fv-noimg" style="color:var(--muted);font-style:italic;font-family:var(--font-body);">Documentation pending</div>`}
                ${w.counterpartImage ? `<img src="${esc(w.counterpartWallImage ?? w.counterpartImage)}" loading="lazy" decoding="async" alt="${esc(w.counterpartLabel ?? 'Counterpart')}" class="fv-subimg">` : ''}
              </div>`
            }
            if (isAudio) {
              const standaloneCls = !isVideo && !primarySrc && !w.counterpartImage ? ' fv-audio-standalone' : ''
              mediaStageHtml += `<div class="fv-audio-stage${standaloneCls}">
                <div class="fv-audio-label">Audio Recording${durLabel ? ` · ${esc(durLabel)}` : ''}</div>
                <audio controls preload="metadata" src="${esc(w.audioUrl)}"></audio>
              </div>`
            }

            const selParts = []
            if (w.selection) {
              if (w.selection.summary) selParts.push(w.selection.summary)
              else {
                if (w.selection.round !== undefined && w.selection.round !== null) selParts.push(`Round ${w.selection.round}`)
                if (w.selection.dao) selParts.push(w.selection.dao)
                if (w.selection.poolSize) selParts.push(`Pool of ${w.selection.poolSize}`)
                if (w.selection.votingPower) selParts.push(`VP ${w.selection.votingPower}`)
                if (w.selection.voterCount) selParts.push(`${w.selection.voterCount} voters`)
              }
            }
            const selectionLine = selParts.join(' · ')
            return `<article class="fv-card ${isFilm ? 'is-film' : ''} ${isAudio ? 'is-audio' : ''} ${isHi}" id="fv-work-${esc(w.id)}" data-inspect-card="work" data-inspect-card-id="${esc(w.id)}" tabindex="0" role="button" style="cursor:pointer;">
              ${mediaStageHtml}
              <div class="fv-card-body">
                <div class="sw-eyebrow">${esc(body.name)}${dateDisplay ? ` · ${esc(dateDisplay)}` : ''}</div>
                <h3>${esc(w.title)}</h3>
                ${w.subtitle && !/^(?:https?:\/\/|\/p\/)/i.test(String(w.subtitle).trim()) ? `<div class="fv-sub">${esc(w.subtitle)}</div>` : ''}
                ${selectionLine ? `<div class="fv-meta">${esc(selectionLine)}</div>` : ''}
                ${w.medium?.value ? `<p class="fv-p">${esc(w.medium.value)}</p>` : ''}
                ${durLabel && (isVideo || isAudio || w.durationSec) ? `<div class="fv-meta">Duration · ${esc(durLabel)}</div>` : ''}
                ${w.dimensions?.value ? `<div class="fv-meta">${esc(w.dimensions.value)}</div>` : ''}
                ${physSpec ? `<div class="fv-meta">${esc(physSpec)}</div>` : ''}
                ${w.note?.value ? `<p class="fv-note">“${esc(w.note.value)}”</p>` : (w.artistSentence === null ? `<p class="fv-note">Presented without wall text, by the artist’s choice.</p>` : '')}
                ${showings.length ? `<div class="sw-threads" style="margin-top:4px">${showings.map((ex) => `<button type="button" class="sw-thread-chip" data-jump-ex="${esc(ex.id)}"><span class="sw-trel">Exhibited</span> ${esc(ex.title)}</button>`).join('')}</div>` : ''}
                ${contribs.length ? `<div class="fv-meta">Contributors: ${contribs.map((c) => `<button type="button" class="sw-link" data-inspect-kind="person" data-inspect-id="${esc(c.personId)}">${esc(store.personName(c.personId))}</button>${c.roleLabel ? ` (${esc(c.roleLabel)})` : ''}`).join(' · ')}</div>` : ''}
                <div class="fv-badges">
                  ${w.medium?.status ? badge(w.medium.status) : ''}
                  ${(w.claims ?? []).some((c) => c.status === 'unverified') ? badge('unverified') : ''}
                  ${corrs.length ? `<span class="sw-badge st-corr">${corrs.length} Erratum</span>` : ''}
                </div>
                <div class="fv-actions">
                  ${liveUrl ? `<button type="button" class="primary" data-live-url="${esc(liveUrl)}">${esc(liveLabel)} →</button>` : ''}
                  ${place ? `<button type="button" data-walk-kind="work" data-walk-id="${esc(w.id)}">View in Room →</button>` : ''}
                  <button type="button" data-copy-kind="work" data-copy-id="${esc(w.id)}">Copy Citation Link</button>
                </div>
              </div>
            </article>`
          }).join('')}</div>
        </section>`
      }).join('')
    } else if (tab === 'cv') {
      let exs = (rec.exhibitions ?? []).filter((e) => matchText(e) && (statusFilter === 'all' || e.status === statusFilter))
      if (sortMode === 'title') exs = [...exs].sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? '')))
      else if (sortMode === 'date-desc') exs = [...exs].sort((a, b) => String(b.opens ?? '').localeCompare(String(a.opens ?? '')))
      else exs = [...exs].sort((a, b) => String(a.opens ?? '').localeCompare(String(b.opens ?? '')))
      content = `<div class="fv-table-wrap" style="overflow-x:auto"><table class="fv-table">
        <thead><tr><th>Dates</th><th>Exhibition</th><th>Format</th><th>Venue &amp; City</th><th>Status</th><th></th></tr></thead>
        <tbody>${exs.map((e) => {
          const descText = unwrapDescription(e.description)
          const matchingPlace = (rec.places ?? []).find((p) => !p.unlisted && p.exhibitionId === e.id)
          return `<tr class="${highlightId === e.id ? 'is-hi' : ''}" data-inspect-card="exhibition" data-inspect-card-id="${esc(e.id)}" tabindex="0" role="button" style="cursor:pointer;">
            <td class="mono">${esc(e.dates)}</td>
            <td><strong>${esc(e.title)}</strong>${descText ? `<div class="fv-meta" style="margin-top:4px;font-family:var(--font-body);font-size:12.5px;line-height:1.45;">${esc(descText)}</div>` : ''}</td>
            <td class="mono">${esc(fmtRole(e.role ?? 'exhibition'))}</td>
            <td>${esc(e.venue ?? '')}${e.city ? `, ${esc(e.city)}` : ''}</td>
            <td>${badge(e.status)}${e.source?.label ? `<div class="fv-meta">${esc(e.source.label)}</div>` : ''}</td>
            <td class="fv-actions" style="margin:0;white-space:nowrap;">${matchingPlace ? `<button type="button" data-walk-place="${esc(matchingPlace.id)}">Enter Room →</button>` : `<button type="button" data-inspect-kind="exhibition" data-inspect-id="${esc(e.id)}">Details →</button>`}</td>
          </tr>`
        }).join('')}</tbody>
      </table></div>`
    } else if (tab === 'accounts' || tab.startsWith('texts-')) {
      const tabModality = tab.startsWith('texts-') ? tab.slice('texts-'.length) : null
      let texts = (rec.texts ?? []).filter((t) => (textRoomModality(t) ?? null) === tabModality && matchText(t) && (statusFilter === 'all' || t.status === statusFilter))
      if (sortMode === 'title') texts = [...texts].sort((a, b) => humanTextTitle(a, labelsFor(rec)).localeCompare(humanTextTitle(b, labelsFor(rec))))
      else if (sortMode === 'date-desc') texts = [...texts].sort((a, b) => String(b.publishedDate ?? '').localeCompare(String(a.publishedDate ?? '')))
      else texts = [...texts].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      content = `<div class="fv-stack">${texts.map((t) => {
        const corrs = store.correctionsFor(t.id, asOfDate)
        const place = store.placementByEntity.get(t.id)
        const cleanTitle = humanTextTitle(t, labelsFor(rec))
        const cleanExcerpt = stripMarkdown(t.excerpt ?? '', cleanTitle)
        const kindLabel = t.subkind === 'correspondence'
          ? 'Correspondence'
          : t.kind === 'self-canon'
            ? labelsFor(rec).statementLabel
            : (textKindLabel(t) ?? fmtRole(t.kind))
        return `<article class="fv-row ${highlightId === t.id ? 'is-hi' : ''}" data-inspect-card="text" data-inspect-card-id="${esc(t.id)}" tabindex="0" role="button" style="cursor:pointer;">
          <div class="fv-row-head">
            <div><span class="mono">${t.order != null ? String(t.order).padStart(2, '0') : '—'}</span> · <strong>${esc(cleanTitle)}</strong> <span class="fv-meta">(${esc(kindLabel)}${(t.dateLabel || t.publishedDate) ? ` · ${esc(t.dateLabel || formatDateHuman(t.publishedDate))}` : ''} · <button type="button" class="sw-link" data-inspect-kind="person" data-inspect-id="${esc(t.authorPersonId)}">${esc(store.personName(t.authorPersonId))}</button>)</span></div>
            <div>${badge(t.status)}</div>
          </div>
          ${cleanExcerpt ? `<p class="fv-p">${esc(cleanExcerpt)}</p>` : ''}
          ${t.where ? `<div class="fv-meta">${esc(t.where)}</div>` : ''}
          ${corrs.map((c) => `<div class="sw-erratum ${c.status === 'open' ? 'is-open' : ''}">
            <div class="sw-err-head"><span>${c.status === 'open' ? 'Open Erratum' : 'Corrected'} · ${esc(formatDateHuman(c.date))} · ${esc(store.personName(c.byPersonId))}</span></div>
            <div class="sw-split">
              <div><div class="sw-k">Before (${esc(formatDateHuman(c.before.date))})</div><p>${esc(c.before.text)}</p></div>
              <div><div class="sw-k">After (${esc(formatDateHuman(c.after.date))})</div><p>${esc(c.after.text)}</p></div>
            </div>
          </div>`).join('')}
          <div class="fv-actions">
            <button type="button" data-inspect-kind="text" data-inspect-id="${esc(t.id)}">Read Text</button>
            ${place ? `<button type="button" data-walk-kind="text" data-walk-id="${esc(t.id)}">Read in Room →</button>` : ''}
            ${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">Source ↗</a>` : ''}
          </div>
        </article>`
      }).join('')}</div>`
    } else if (tab === 'press') {
      let items = witnessList.filter((w) => matchText(w))
      if (sortMode === 'title') items = [...items].sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? '')))
      else items = [...items].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
      content = `<div class="fv-stack">${items.map((w, idx) => {
        const wid = w.id ?? `witness-${idx}`
        const meta = [w.outlet, w.author, w.date ? formatDateHuman(w.date) : ''].filter(Boolean).join(' · ')
        const kindTag = w.kind ? fmtRole(w.kind) : 'Press'
        return `<article class="fv-row ${highlightId === wid ? 'is-hi' : ''}" data-inspect-card="witness" data-inspect-card-id="${esc(wid)}" tabindex="0" role="button" style="cursor:pointer;">
          <div class="fv-row-head">
            <div><strong>${esc(w.title ?? 'Untitled')}</strong>${meta ? ` <span class="fv-meta">· ${esc(meta)}</span>` : ''}</div>
            <div><span class="sw-badge st-stated">${esc(kindTag)}</span></div>
          </div>
          ${w.summary ? `<p class="fv-p">${esc(stripMarkdown(w.summary, w.title ?? ''))}</p>` : ''}
          ${w.url ? `<div class="fv-actions"><a href="${esc(w.url)}" target="_blank" rel="noopener noreferrer">Read Article ↗</a></div>` : ''}
        </article>`
      }).join('')}</div>`
    } else if (tab === 'forecasts') {
      let items = forecastIssues.filter((fi) => matchText(fi))
      if (sortMode === 'title') items = [...items].sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? '')))
      else if (sortMode === 'date-desc') items = [...items].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
      content = `<div class="fv-stack">${items.map((fi, idx) => {
        const fid = fi.id ?? `forecast-${idx}`
        const claims = Array.isArray(fi.claims) ? fi.claims : []
        const meta = [fi.date ? formatDateHuman(fi.date) : '', fi.dueDate ? `Due ${formatDateHuman(fi.dueDate)}` : ''].filter(Boolean).join(' · ')
        return `<article class="fv-row ${highlightId === fid ? 'is-hi' : ''}" data-inspect-card="forecastIssue" data-inspect-card-id="${esc(fid)}" tabindex="0" role="button" style="cursor:pointer;">
          <div class="fv-row-head">
            <div><strong>${esc(fi.title ?? 'Forecast Issue')}</strong>${meta ? ` <span class="fv-meta">· ${esc(meta)}</span>` : ''}</div>
            ${fi.status ? `<div><span class="sw-badge st-stated">${esc(fmtRole(fi.status))}</span></div>` : ''}
          </div>
          ${fi.summary ? `<p class="fv-p">${esc(stripMarkdown(fi.summary, fi.title ?? ''))}</p>` : ''}
          ${claims.length ? `<ul class="sw-list">${claims.map((cl) => `<li>${esc(typeof cl === 'string' ? cl : (cl.text ?? cl.claim ?? cl.title ?? ''))}</li>`).join('')}</ul>` : ''}
          ${fi.url ? `<div class="fv-actions"><a href="${esc(fi.url)}" target="_blank" rel="noopener noreferrer">Open Issue ↗</a></div>` : ''}
        </article>`
      }).join('')}</div>`
    } else if (tab === 'people') {
      let people = (rec.people ?? []).filter((p) => matchText(p) && (statusFilter === 'all' || p.status === statusFilter))
      if (sortMode === 'title') people = [...people].sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')))
      content = `<div class="fv-table-wrap" style="overflow-x:auto"><table class="fv-table">
        <thead><tr><th>Name</th><th>Type</th><th>Role</th><th>Status</th></tr></thead>
        <tbody>${people.map((p) => {
          const cleanRoles = [...new Set((p.roles ?? []).map(fmtRole).filter(Boolean))]
          return `<tr class="${highlightId === p.id ? 'is-hi' : ''}" data-inspect-card="person" data-inspect-card-id="${esc(p.id)}" tabindex="0" role="button" style="cursor:pointer;">
            <td><strong>${esc(p.name)}</strong>${p.country ? `<div class="fv-meta">${esc(p.country)}</div>` : ''}</td>
            <td class="mono">${esc(fmtRole(p.kind ?? p.entityType ?? 'person'))}</td>
            <td>${cleanRoles.map((r) => `<div>· ${esc(r)}</div>`).join('')}${p.note ? `<div class="fv-meta">${esc(p.note)}</div>` : ''}</td>
            <td>${badge(p.status)}${p.source?.label ? `<div class="fv-meta">${esc(p.source.label)}</div>` : ''}</td>
          </tr>`
        }).join('')}</tbody>
      </table></div>`
    } else if (tab === 'corrections') {
      const corrs = (rec.corrections ?? []).filter((c) => matchText(c))
      content = `<div class="fv-stack">${corrs.map((c) => {
        const activeAtDate = c.date <= asOfDate
        return `<article class="fv-row ${highlightId === c.id ? 'is-hi' : ''}">
          <div class="fv-row-head">
            <div><span class="mono">${esc(formatDateHuman(c.date))}</span> · <strong>${esc(c.summary)}</strong></div>
            <div><span class="sw-badge ${c.status === 'open' ? 'st-unverified' : 'st-corr'}">${c.status === 'open' ? 'Open' : 'Corrected'}</span> ${!activeAtDate ? '<span class="sw-badge st-stated">Later Entry</span>' : ''}</div>
          </div>
          <div class="sw-split">
            <div><div class="sw-k">Before (${esc(formatDateHuman(c.before.date))})</div><p>${esc(c.before.text)}</p></div>
            <div><div class="sw-k">${c.status === 'open' ? 'Open Note' : 'Corrected'} (${esc(formatDateHuman(c.after.date))} · ${esc(store.personName(c.byPersonId))})</div><p>${esc(c.after.text)}</p></div>
          </div>
          <div class="fv-actions">
            <button type="button" data-inspect-kind="${esc(c.targetKind)}" data-inspect-id="${esc(c.targetId)}">View Entry →</button>
          </div>
        </article>`
      }).join('')}</div>`
    } else if (tab === 'rulings') {
      content = `<h3 class="fv-h3">${esc(labelsFor(rec).rulingsLabel)} (${(rec.rulings ?? []).length})</h3>
        <div class="fv-stack">${(rec.rulings ?? []).filter(matchText).map((r) => {
          const place = store.placementByEntity.get(r.id)
          return `<article class="fv-row ${highlightId === r.id ? 'is-hi' : ''}" data-inspect-card="ruling" data-inspect-card-id="${esc(r.id)}" tabindex="0" role="button" style="cursor:pointer;">
            <div class="fv-row-head"><div><span class="mono">${esc(formatDateHuman(r.date))}</span> · <strong>${esc(r.title)}</strong></div>${badge(r.status)}</div>
            <p class="fv-p">${esc(stripMarkdown(r.ruling ?? '', r.title))}</p>
            ${r.scope ? `<div class="fv-meta">Scope: ${esc(r.scope)}</div>` : ''}
            ${place ? `<div class="fv-actions"><button type="button" data-walk-kind="ruling" data-walk-id="${esc(r.id)}">Read in Room →</button></div>` : ''}
          </article>`
        }).join('')}</div>
        <h3 class="fv-h3">Chronological Timeline (${(rec.events ?? []).length})</h3>
        <div class="fv-stack">${(rec.events ?? []).filter(matchText).map((ev) => `<article class="fv-row">
          <div class="fv-row-head"><div><span class="mono">${esc(formatDateHuman(ev.date))}${ev.endDate ? ' → ' + esc(formatDateHuman(ev.endDate)) : ''}</span> · <strong>${esc(ev.title)}</strong></div>${badge(ev.status)}</div>
          <p class="fv-p">${esc(ev.detail)}</p>
        </article>`).join('')}</div>`
    } else if (tab === 'claims' && cg && stewardsOn) {
      let rows = cg.claims.filter((c) => {
        if (!matchText(c)) return false
        if (claimsLayer === 'reviewed' && c.layer !== 'reviewed') return false
        if (claimsLayer === 'proposed' && c.layer !== 'proposed') return false
        if (claimsLayer === 'conflicts' && !c.conflict_group) return false
        if (statusFilter !== 'all') {
          const normSt = c.status === 'stated_by' ? 'stated' : c.status
          if (normSt !== statusFilter) return false
        }
        return true
      })
      content = `
        <div class="fv-cg-pills">
          ${[
            ['all', `All Claims (${cg.counts.total})`],
            ['reviewed', `Reviewed · content/record (${cg.counts.reviewed})`],
            ['proposed', `Proposed · var/proposals (${cg.counts.proposed})`],
            ['conflicts', `Conflict Groups (${cg.counts.conflicts})`],
          ].map(([id, label]) => `<button class="${claimsLayer === id ? 'on' : ''}" data-cg-layer="${id}">${label}</button>`).join('')}
        </div>
        <div class="fv-stack">${rows.map((c) => {
          const normSt = c.status === 'stated_by' ? 'stated' : c.status
          const statedWho = Array.isArray(c.stated_by)
            ? c.stated_by.map((s) => s.who).filter(Boolean).join(', ')
            : (c.stated_by?.who ?? '')
          return `<article class="fv-row ${highlightId === c.id ? 'is-hi' : ''}">
            <div class="fv-row-head">
              <div>
                <span class="sw-badge ${c.layer === 'reviewed' ? 'sw-layer-rev' : 'sw-layer-prop'}">${c.layer === 'reviewed' ? 'Reviewed' : 'Proposed'}</span>
                <span class="sw-badge sw-tier-pill">${esc(c.tier)}</span>
                ${c.visibility !== 'public' ? `<span class="sw-badge sw-vis-steward">${esc(c.visibility)}</span>` : ''}
                ${c.conflict_group ? `<span class="sw-badge st-corr">Conflict: ${esc(c.conflict_group)}</span>` : ''}
                <strong style="margin-left:6px">${esc(c.entityName)}</strong> <span class="fv-meta">· ${esc(c.predicate)} · ${esc(c.id)}</span>
              </div>
              <div>${badge(normSt, statedWho)}</div>
            </div>
            <p class="fv-p">${esc(c.valueText)}</p>
            ${c.note ? `<div class="fv-meta">${esc(c.note)}</div>` : ''}
            ${c.retired_wordings?.length ? `<div class="sw-retired-list"><span class="sw-k">RETIRED WORDINGS (DRIFT CHECK):</span> ${c.retired_wordings.map((rw) => `<del>${esc(rw.text)}</del>`).join(' · ')}</div>` : ''}
            <div class="fv-meta">File: ${esc(c.sourceFile)} · Recorded ${esc(c.recorded_at || '—')} · Sources: ${c.sourceDetails.map((s) => esc(s.id)).join(', ') || '—'}</div>
          </article>`
        }).join('')}</div>`
    }

    const isLegacy = !rec.syncMeta?.driver
    const showStewardsBtn = stewardsOn && cg && (cg.mode === 'stewards' || (cg.counts.hiddenStewards ?? 0) > 0)
    const agentName = rec.agent?.name ?? 'Archive'
    const agentTagline = rec.agent?.tagline ?? ''

    // Preserve #fv-search focus across live typing by updating only #fv-tabs and #fv-main when shell already exists
    let mainEl = el.querySelector('#fv-main')
    let tabsEl = el.querySelector('#fv-tabs')
    if (!mainEl || el.dataset.agentId !== rec.agent?.id || el.dataset.asOf !== asOfDate) {
      el.dataset.agentId = rec.agent?.id ?? ''
      el.dataset.asOf = asOfDate ?? ''
      el.innerHTML = `
        <div class="fv-shell">
          <header class="fv-head">
            <div>
              <div class="sw-eyebrow">Full Catalogue${asOfDate ? ` · Updated ${esc(formatDateHuman(asOfDate))}` : ''}</div>
              <h1>${esc(agentName)} · Full Catalogue</h1>
              ${agentTagline ? `<p class="fv-tag">${esc(agentTagline)}</p>` : ''}
            </div>
            <div class="fv-head-actions">
              ${showStewardsBtn ? `<button type="button" id="fv-toggle-stewards">${cg.mode === 'stewards' ? 'Public View' : `Stewards View (+${cg.counts.hiddenStewards})`}</button>` : ''}
              <a href="${esc(window.__sol27FrameworkUrl || 'https://github.com/spirit-protocol/sol27')}" target="_blank" rel="noopener noreferrer">${esc(window.__sol27FrameworkLabel || 'Made with sol27. Raise your own.')} →</a>
              <button type="button" id="fv-print">Print / PDF</button>
              <button type="button" id="fv-close" class="primary">Return to Gallery [F]</button>
            </div>
          </header>
          <div class="fv-bar">
            <nav id="fv-tabs" class="fv-tabs" role="tablist" aria-label="Full Catalogue sections"></nav>
            <div class="fv-controls">
              <input id="fv-search" type="search" aria-label="Filter catalogue entries" placeholder="Filter works, exhibitions, writings, press…" value="${esc(search)}" />
              <select id="fv-status" aria-label="Filter by verification status">
                <option value="all" ${statusFilter === 'all' ? 'selected' : ''}>All statuses</option>
                <option value="checked" ${statusFilter === 'checked' ? 'selected' : ''}>Verified</option>
                <option value="stated" ${statusFilter === 'stated' ? 'selected' : ''}>Attributed</option>
                <option value="unverified" ${statusFilter === 'unverified' ? 'selected' : ''}>Unconfirmed</option>
              </select>
              <select id="fv-sort" aria-label="Sort catalogue entries">
                <option value="order" ${sortMode === 'order' ? 'selected' : ''}>Catalogue order</option>
                <option value="date-desc" ${sortMode === 'date-desc' ? 'selected' : ''}>Date (newest)</option>
                <option value="title" ${sortMode === 'title' ? 'selected' : ''}>Title A–Z</option>
              </select>
            </div>
          </div>
          <main id="fv-main" class="fv-main"></main>
        </div>
      `
      el.querySelector('#fv-close')?.addEventListener('click', () => close())
      el.querySelector('#fv-print')?.addEventListener('click', () => window.print())
      el.querySelector('#fv-switch-agent')?.addEventListener('click', () => onSwitchAgent?.())
      el.querySelector('#fv-toggle-stewards')?.addEventListener('click', () => onToggleStewards?.())
      el.querySelector('#fv-search')?.addEventListener('input', (e) => { search = e.target.value; render() })
      el.querySelector('#fv-status')?.addEventListener('change', (e) => { statusFilter = e.target.value; render() })
      el.querySelector('#fv-sort')?.addEventListener('change', (e) => { sortMode = e.target.value; render() })
      mainEl = el.querySelector('#fv-main')
      tabsEl = el.querySelector('#fv-tabs')
    }

    unloadMediaIn(mainEl)
    tabsEl.innerHTML = tabs.map(([id, label]) => `<button type="button" role="tab" aria-selected="${tab === id ? 'true' : 'false'}" class="${tab === id ? 'on' : ''}" data-tab="${id}">${esc(label)}</button>`).join('')
    mainEl.innerHTML = content
    wireImageFallbacks(mainEl)

    if (pendingScrollHi && highlightId) {
      pendingScrollHi = false
      const hiEl = mainEl.querySelector('.is-hi')
      hiEl?.scrollIntoView?.({ block: 'center' })
    }

    tabsEl.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; render() }))
    mainEl.querySelectorAll('[data-cg-layer]').forEach((b) => b.addEventListener('click', () => { claimsLayer = b.dataset.cgLayer; render() }))
    mainEl.querySelectorAll('[data-walk-kind]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); close(); onWalkTo?.(b.dataset.walkKind, b.dataset.walkId) }))
    mainEl.querySelectorAll('[data-walk-place]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); close(); onWalkTo?.('place', b.dataset.walkPlace) }))
    mainEl.querySelectorAll('[data-inspect-kind][data-inspect-id]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation()
      inspectEntity(b.dataset.inspectKind, b.dataset.inspectId)
    }))
    mainEl.querySelectorAll('[data-inspect-card][data-inspect-card-id]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, a, audio, video')) return
        inspectEntity(card.dataset.inspectCard, card.dataset.inspectCardId)
      })
      card.addEventListener('keydown', (e) => {
        if (e.target !== card) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          inspectEntity(card.dataset.inspectCard, card.dataset.inspectCardId)
        }
      })
    })
    mainEl.querySelectorAll('[data-jump-ex]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation()
      tab = 'cv'
      highlightId = b.dataset.jumpEx
      pendingScrollHi = true
      render()
    }))
    mainEl.querySelectorAll('[data-live-url]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation()
      triggerLiveEncounter(b.dataset.liveUrl, rec)
    }))
    mainEl.querySelectorAll('[data-copy-kind][data-copy-id]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation()
      const fullUrl = buildCanonicalEntityUrl(b.dataset.copyKind, b.dataset.copyId, store)
      copyTextWithFeedback(fullUrl, b)
    }))
  }

  function open(focusKind = null, focusId = null) {
    if (focusKind === 'work' || focusKind === 'body') tab = 'portfolio'
    else if (focusKind === 'exhibition') tab = 'cv'
    else if (focusKind === 'text') {
      // A dataset, specification or audio log opens in its own section.
      const m = textRoomModality(getStore()?.get?.('text', focusId))
      tab = m ? `texts-${m}` : 'accounts'
    }
    else if (focusKind === 'witness') tab = 'press'
    else if (focusKind === 'forecastIssue') tab = 'forecasts'
    else if (focusKind === 'person') tab = 'people'
    else if (focusKind === 'correction') tab = 'corrections'
    else if (focusKind === 'ruling') tab = 'rulings'
    else if (focusKind === 'claims' && isStewardsEnabled()) tab = 'claims'
    highlightId = focusId
    pendingScrollHi = Boolean(focusId)
    el.classList.add('open')
    render()
  }

  function close() { unloadMediaIn(el); el.classList.remove('open'); onClose?.() }
  return { open, close, render, isOpen: () => el.classList.contains('open') }
}
