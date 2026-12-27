// Studio Archive Explorer ([V]).
// Leads with curated highlights (Manifestos, Forecast Films & Motion Studies) while keeping all
// 46,000+ studio images, playable videos, X dispatches, and Instagram posts one click away.
import {
  esc,
  unloadMediaIn,
  copyTextWithFeedback,
  buildCanonicalEntityUrl,
  formatDateHuman,
  formatDuration,
  formatPromptSource,
  fmtRole,
  wireImageFallbacks,
} from './record-store.js'

function isEarlyArchiveItem(item, early) {
  return item?.era === early.id || /^early/i.test(String(item?.rawClass ?? ''))
}

function eraLabel(era, early) {
  const map = {
    film: 'Film',
    motion: 'Motion Study',
    manifesto: 'Manifesto',
    studio: 'Studio',
    chat: 'Studio Chat',
    [early.id]: early.label,
    x: 'X Dispatch',
    instagram: 'Instagram',
  }
  return map[String(era ?? '').toLowerCase()] ?? fmtRole(era ?? '')
}

export function createArchiveDrawer(el, { getSummary, getStore, onInspect, onClose }) {
  const early = () => getSummary?.()?.earlyEra ?? {id:'early',label:'Early Archive'}
  let state = {
    modality: 'highlights', // 'highlights' | 'images' | 'motion' | 'x' | 'instagram'
    era: 'all',
    month: '',
    q: '',
    hasPrompt: false,
    page: 1,
    selected: null,
    lastResult: null,
    loading: false,
  }
  let savedScrollTop = 0
  let searchTimer = null

  function openRecordEntity(kind, id) {
    if (!kind || !id) return
    close()
    if (typeof onInspect === 'function') {
      onInspect(kind, id)
    } else if (typeof window !== 'undefined' && typeof window.__palace?.inspect === 'function') {
      window.__palace.inspect(kind, id)
    } else if (typeof location !== 'undefined') {
      location.hash = `#/${kind}/${encodeURIComponent(id)}`
    }
  }

  async function openLineageEntity(kind, id) {
    if (!kind || !id) return
    if (['work', 'text', 'exhibition', 'person', 'ruling', 'correction', 'witness', 'forecastIssue'].includes(kind)) {
      openRecordEntity(kind, id)
      return
    }
    try {
      const res = await fetch(`./api/entity/${encodeURIComponent(kind)}/${encodeURIComponent(id)}.json`, { cache: 'no-cache' })
      if (!res.ok) return
      const doc = await res.json()
      if (doc?.entity) {
        state.selected = doc.entity
        renderBody()
      }
    } catch {}
  }

  async function fetchQuery(paramsObj) {
    const params = new URLSearchParams(paramsObj)
    const res = await fetch(`./api/generations/query.json?${params.toString()}`, { cache: 'no-cache' })
    return res.ok ? await res.json() : { total: 0, page: 1, pages: 1, limit: 24, items: [] }
  }

  async function runQuery() {
    state.loading = true
    renderBody()
    try {
      if (state.modality === 'highlights') {
        const baseParams = { page: String(state.page) }
        if (state.month) baseParams.month = state.month
        if (state.q.trim()) baseParams.q = state.q.trim()
        if (state.hasPrompt) baseParams.hasPrompt = '1'

        if (state.era === 'manifesto') {
          state.lastResult = await fetchQuery({ ...baseParams, modality: 'images', era: 'manifesto', limit: '24' })
        } else if (state.era === 'motion') {
          state.lastResult = await fetchQuery({ ...baseParams, modality: 'motion', era: 'all', limit: '24' })
        } else {
          const [motionRes, manifestoRes] = await Promise.all([
            fetchQuery({ ...baseParams, modality: 'motion', era: 'all', limit: '12' }),
            fetchQuery({ ...baseParams, modality: 'images', era: 'manifesto', limit: '12' }),
          ])
          const combined = [...(motionRes.items ?? []), ...(manifestoRes.items ?? [])]
            .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
          const total = (motionRes.total ?? 0) + (manifestoRes.total ?? 0)
          const pages = Math.max(1, Math.max(motionRes.pages ?? 1, manifestoRes.pages ?? 1))
          state.lastResult = { total, page: state.page, pages, limit: 24, items: combined }
        }
      } else {
        const params = {
          modality: state.modality,
          era: state.era,
          page: String(state.page),
          limit: '24',
        }
        if (state.month) params.month = state.month
        if (state.q.trim()) params.q = state.q.trim()
        if (state.hasPrompt) params.hasPrompt = '1'
        state.lastResult = await fetchQuery(params)
      }
    } catch {
      state.lastResult = { total: 0, page: 1, pages: 1, limit: 24, items: [] }
    }
    state.loading = false
    renderBody()
  }

  function renderDetail(item) {
    const items = state.lastResult?.items ?? []
    const idx = items.findIndex((x) => x.id === item.id)
    const prev = idx > 0 ? items[idx - 1] : null
    const next = idx >= 0 && idx < items.length - 1 ? items[idx + 1] : null

    const mediaStage = item.videoUrl
      ? `<figure class="ar-detail-img">
          <video controls playsinline preload="metadata" ${item.imgUrl ? `poster="${esc(item.imgUrl)}"` : ''} src="${esc(item.videoUrl)}"></video>
        </figure>`
      : item.imgUrl
        ? `<figure class="ar-detail-img"><img src="${esc(item.imgUrl)}" alt="${esc(item.title ?? formatDateHuman(item.date))}" /></figure>`
        : `<div class="ar-prompt-box"><div class="ar-k">Published Dispatch · ${esc(formatDateHuman(item.date))}</div><p class="ar-prompt-text">${esc(item.text ?? '')}</p></div>`

    const promptHeading = item.promptSource
      ? formatPromptSource(item.promptSource)
      : (item.videoUrl ? 'Motion Direction' : 'Image Prompt')

    const missingPromptCopy = isEarlyArchiveItem(item, early())
      ? early().label + ' work — prompt not in public archive.'
      : 'Studio output — prompt not in public archive.'

    const promptBlock = item.prompt
      ? `<div class="ar-prompt-box">
          <div class="ar-k">${esc(promptHeading)}</div>
          <p class="ar-prompt-text">${esc(item.prompt)}</p>
        </div>`
      : item.text
        ? `<div class="ar-prompt-box"><div class="ar-k">Published Text · ${esc(eraLabel(item.era, early()))}</div><p class="ar-prompt-text">${esc(item.text)}</p></div>`
        : `<div class="ar-prompt-box missing">
            <div class="ar-k">Prompt</div>
            <p class="ar-prompt-text">${esc(missingPromptCopy)}</p>
          </div>`

    const durStr = formatDuration(item.durationSec)
    const manifestoHtml = item.manifesto?.edition != null
      ? `<button type="button" class="sw-link" data-ar-lineage="text:manifesto-${esc(item.manifesto.edition)}">#${esc(item.manifesto.edition)}${item.manifesto.headline ? ` · ${esc(item.manifesto.headline)}` : ''} →</button>`
      : null
    const primarySpecs = [
      ['Date', esc(formatDateHuman(item.date))],
      ['Collection', esc(eraLabel(item.era, early()))],
      durStr ? ['Duration', esc(durStr)] : null,
      manifestoHtml ? ['Manifesto', manifestoHtml] : null,
    ].filter(Boolean)

    const techSpecs = [
      ['Engine / Model', item.engine],
      ['Tool', item.tool],
      ['Style / LoRA', item.style ? `${item.style}${item.loraScale ? ` (scale ${item.loraScale})` : ''}` : null],
      ['Seed', item.seed != null ? String(item.seed) : null],
      ['Dimensions', item.width && item.height ? `${item.width} × ${item.height}` : null],
      ['SHA-256', item.sha256 ? `sha256:${item.sha256.slice(0, 16)}…` : null],
    ].filter(([, v]) => Boolean(v))

    return `<div class="ar-detail">
      <div class="ar-detail-top">
        <button type="button" id="ar-back">← Back to Results</button>
        <div class="ar-detail-nav">
          <button type="button" id="ar-copy-link">Copy Citation Link</button>
          ${item.externalUrl ? `<a class="ar-ext-link" href="${esc(item.externalUrl)}" target="_blank" rel="noopener noreferrer">Open Original ↗</a>` : ''}
          ${prev ? `<button type="button" data-select="${esc(prev.id)}">← Prev</button>` : ''}
          ${next ? `<button type="button" data-select="${esc(next.id)}">Next →</button>` : ''}
        </div>
      </div>
      <div class="ar-detail-grid">
        ${mediaStage}
        <div class="ar-detail-meta">
          ${item.title ? `<h3 class="ar-detail-title">${esc(item.title)}</h3>` : ''}
          ${promptBlock}
          <div id="ar-lineage"></div>
          ${item.videoUrl && item.imgUrl ? `<div class="ar-note-box"><div class="ar-k">Source Still</div><img class="ar-still-preview" src="${esc(item.imgUrl)}" alt="Source still" /></div>` : ''}
          ${(item.studioNote ?? item.herNote) ? `<div class="ar-note-box"><div class="ar-k">Studio Note</div><p>${esc(item.studioNote ?? item.herNote)}</p></div>` : ''}
          ${item.description ? `<div class="ar-desc-box"><div class="ar-k">Archive Note</div><p>${esc(item.description)}</p></div>` : ''}
          ${primarySpecs.length ? `<dl class="ar-specs">${primarySpecs.map(([k, vHtml]) => `<div><dt>${esc(k)}</dt><dd>${vHtml}</dd></div>`).join('')}</dl>` : ''}
          ${techSpecs.length ? `<details class="sw-registrar" style="margin-top:4px;">
            <summary>Technical Metadata</summary>
            <div class="sw-registrar-body" style="padding:10px 12px;">
              <dl class="ar-specs" style="border:0;padding:0;background:transparent;">${techSpecs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
            </div>
          </details>` : ''}
        </div>
      </div>
    </div>`
  }

  function renderBody() {
    const body = el.querySelector('#ar-body')
    if (!body) return
    unloadMediaIn(body)
    if (state.selected) {
      const sel = state.selected
      body.innerHTML = renderDetail(sel)
      wireImageFallbacks(body)
      body.querySelector('#ar-back')?.addEventListener('click', () => {
        state.selected = null
        renderBody()
        body.scrollTop = savedScrollTop
      })
      body.querySelector('#ar-copy-link')?.addEventListener('click', (e) => {
        const btn = e.currentTarget
        const k = sel.videoUrl ? 'motion' : state.modality === 'x' ? 'x-post' : state.modality === 'instagram' ? 'ig-post' : 'generation'
        const u = buildCanonicalEntityUrl(k, sel.id, getStore?.())
        copyTextWithFeedback(u, btn)
      })
      body.querySelectorAll('[data-select]').forEach((b) => {
        b.addEventListener('click', () => {
          const found = state.lastResult?.items?.find((x) => x.id === b.dataset.select)
          if (found) { state.selected = found; renderBody(); body.scrollTop = 0 }
        })
      })
      body.querySelectorAll('[data-ar-lineage]').forEach((b) => {
        b.addEventListener('click', () => {
          const raw = b.dataset.arLineage || ''
          const sep = raw.indexOf(':')
          if (sep > 0) openLineageEntity(raw.slice(0, sep), raw.slice(sep + 1))
        })
      })
      // Fetch cross-modal lineage (derived motion videos, manifestos, source still, sibling X posts)
      fetch(`./api/lineage/${encodeURIComponent(sel.id)}.json`, { cache: 'no-cache' })
        .then((r) => (r.ok ? r.json() : null))
        .then((lin) => {
          if (!lin || state.selected?.id !== sel.id) return
          const box = body.querySelector('#ar-lineage')
          if (!box) return
          const chunks = []
          for (const m of lin.derivedInto ?? []) {
            const label = m.title || fmtRole(m.rel || 'Motion Study')
            const linkBtn = m.kind && m.id
              ? `<button type="button" class="sw-link" data-ar-lineage="${esc(m.kind)}:${esc(m.id)}"><strong>${esc(label)} →</strong></button>`
              : `<strong>${esc(label)}</strong>`
            chunks.push(`<div class="ar-note-box"><div class="ar-k">${esc(fmtRole(m.rel || 'Motion Study'))}${m.date ? ` · ${esc(formatDateHuman(m.date))}` : ''}</div><div style="margin:4px 0">${linkBtn}</div>${m.videoUrl ? `<video controls playsinline preload="metadata" src="${esc(m.videoUrl)}" style="width:100%;max-height:200px;margin:6px 0;border-radius:4px"></video>` : ''}${m.prompt ? `<p>${esc(m.prompt)}</p>` : ''}</div>`)
          }
          for (const d of lin.derivedFrom ?? []) {
            const label = d.title || fmtRole(d.rel || 'Source')
            const linkBtn = d.kind && d.id
              ? `<button type="button" class="sw-link" data-ar-lineage="${esc(d.kind)}:${esc(d.id)}"><strong>${esc(label)} →</strong></button>`
              : `<strong>${esc(label)}</strong>`
            chunks.push(`<div class="ar-note-box"><div class="ar-k">${esc(fmtRole(d.rel || 'Derived From'))}${d.date ? ` · ${esc(formatDateHuman(d.date))}` : ''}</div><div style="margin:4px 0">${linkBtn}</div>${d.prompt ? `<p>${esc(d.prompt)}</p>` : ''}</div>`)
          }
          for (const xp of lin.siblingPosts ?? []) {
            const extLink = xp.externalUrl ? ` · <a href="${esc(xp.externalUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--c-thread)">Open ↗</a>` : ''
            const openBtn = xp.kind && xp.id
              ? `<button type="button" class="sw-link" data-ar-lineage="${esc(xp.kind)}:${esc(xp.id)}">View Dispatch</button>`
              : 'Published Dispatch'
            chunks.push(`<div class="ar-note-box"><div class="ar-k">${openBtn}${xp.date ? ` · ${esc(formatDateHuman(xp.date))}` : ''}${extLink}</div><p>${esc(xp.text ?? '')}</p></div>`)
          }
          if (chunks.length) {
            box.innerHTML = chunks.join('')
            box.querySelectorAll('[data-ar-lineage]').forEach((b) => {
              b.addEventListener('click', () => {
                const raw = b.dataset.arLineage || ''
                const sep = raw.indexOf(':')
                if (sep > 0) openLineageEntity(raw.slice(0, sep), raw.slice(sep + 1))
              })
            })
          }
        })
        .catch(() => {})
      return
    }
    if (state.loading && !state.lastResult) {
      body.innerHTML = `<div class="ar-empty">Loading Studio Archive…</div>`
      return
    }
    const res = state.lastResult ?? { total: 0, page: 1, pages: 1, items: [] }
    if (!res.items.length) {
      body.innerHTML = `<div class="ar-empty">No matching items for this filter.</div>`
      return
    }

    let contentHtml = ''
    if (state.modality === 'x') {
      contentHtml = `<div class="ar-stream">${res.items.map((it) => `
        <article class="ar-post">
          <div class="ar-post-head">
            <span>${esc(formatDateHuman(it.date))} · ${esc(fmtRole(it.postType ?? 'post'))}${it.editionNumber ? ` · <button type="button" class="sw-link" data-ar-lineage="text:manifesto-${esc(it.editionNumber)}">#${esc(it.editionNumber)}</button>` : ''}</span>
            ${it.externalUrl ? `<a href="${esc(it.externalUrl)}" target="_blank" rel="noopener noreferrer">x.com ↗</a>` : ''}
          </div>
          <p>${esc(it.text)}</p>
        </article>
      `).join('')}</div>`
    } else {
      contentHtml = `<div class="ar-grid">${res.items.map((it) => {
        const dur = formatDuration(it.durationSec)
        const fallbackCaption = isEarlyArchiveItem(it, early()) ? early().label + ' work' : 'Studio output — prompt not in public archive.'
        return `<button type="button" class="ar-card" data-open="${esc(it.id)}">
          <div class="ar-thumb">
            ${(it.thumbUrl || it.imgUrl)
              ? `<img src="${esc(it.thumbUrl ?? it.imgUrl)}" loading="lazy" decoding="async" alt="${esc(it.title ?? formatDateHuman(it.date))}" />`
              : `<div class="ar-thumb-ph">${it.videoUrl ? `▶ ${esc(eraLabel(it.era, early()))}${dur ? ` · ${dur}` : ''}` : esc(formatDateHuman(it.date))}</div>`}
            ${it.videoUrl ? `<span class="ar-play-pill">▶ ${esc(dur || 'Film')}</span>` : ''}
          </div>
          <div class="ar-card-meta">
            <span class="ar-card-head">${esc(formatDateHuman(it.date))} · <em>${esc(eraLabel(it.era, early()))}</em></span>
            <span class="ar-card-prompt">${esc((it.title || it.prompt || it.text || it.description || fallbackCaption).slice(0, 96))}</span>
          </div>
        </button>`
      }).join('')}</div>`
    }

    body.innerHTML = `
      <div class="ar-status">
        <span>Showing <strong>${res.items.length}</strong> of <strong>${res.total.toLocaleString()}</strong> items · Page ${res.page} of ${res.pages}</span>
        <div class="ar-pager">
          <button type="button" id="ar-prev" ${res.page <= 1 ? 'disabled' : ''}>← Prev Page</button>
          <button type="button" id="ar-next" ${res.page >= res.pages ? 'disabled' : ''}>Next Page →</button>
        </div>
      </div>
      ${contentHtml}
    `
    wireImageFallbacks(body)
    body.querySelector('#ar-prev')?.addEventListener('click', () => { if (state.page > 1) { savedScrollTop = 0; state.page--; runQuery() } })
    body.querySelector('#ar-next')?.addEventListener('click', () => { if (state.page < res.pages) { savedScrollTop = 0; state.page++; runQuery() } })
    body.querySelectorAll('[data-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const found = res.items.find((x) => x.id === btn.dataset.open)
        if (found) {
          savedScrollTop = body.scrollTop || 0
          state.selected = found
          renderBody()
          body.scrollTop = 0
        }
      })
    })
    body.querySelectorAll('[data-ar-lineage]').forEach((b) => {
      b.addEventListener('click', () => {
        const raw = b.dataset.arLineage || ''
        const sep = raw.indexOf(':')
        if (sep > 0) openLineageEntity(raw.slice(0, sep), raw.slice(sep + 1))
      })
    })
  }

  function renderSubFilters(sum) {
    const subEl = el.querySelector('#ar-subfilters')
    if (!subEl) return
    if (state.modality === 'highlights') {
      const m = sum.modalities ?? {}
      const manCount = sum.eraCounts?.manifesto ?? 0
      const motCount = m.motionTotal ?? 0
      const sub = [
        ['all', `All Highlights (${(manCount + motCount).toLocaleString()})`],
        ['motion', `Forecast Films & Motion (${motCount.toLocaleString()})`],
        ['manifesto', `Manifestos (${manCount.toLocaleString()})`],
      ]
      subEl.innerHTML = sub.map(([k, lbl]) => `<button class="${state.era === k ? 'on' : ''}" data-era="${k}">${esc(lbl)}</button>`).join('')
    } else if (state.modality === 'images') {
      const eras = [
        ['all', `All (${sum.total.toLocaleString()})`],
        ['manifesto', `Manifestos (${(sum.eraCounts?.manifesto ?? 0).toLocaleString()})`],
        ['studio-chat', `Studio & Chat (${((sum.eraCounts?.studio ?? 0) + (sum.eraCounts?.chat ?? 0)).toLocaleString()})`],
        ['studio', `Studio (${(sum.eraCounts?.studio ?? 0).toLocaleString()})`],
        ['chat', `Chat (${(sum.eraCounts?.chat ?? 0).toLocaleString()})`],
        [early().id, `${early().label} (${(sum.eraCounts?.[early().id] ?? 0).toLocaleString()})`],
      ]
      subEl.innerHTML = eras.map(([k, lbl]) => `<button class="${state.era === k ? 'on' : ''}" data-era="${k}">${esc(lbl)}</button>`).join('')
    } else if (state.modality === 'motion') {
      const m = sum.modalities ?? {}
      const sub = [
        ['all', `All Motion (${m.motionTotal ?? 0})`],
        ['film', `Forecast Films (${m.films ?? 0})`],
        ['motion', `Motion Studies (${m.motion ?? 0})`],
      ]
      subEl.innerHTML = sub.map(([k, lbl]) => `<button class="${state.era === k ? 'on' : ''}" data-era="${k}">${esc(lbl)}</button>`).join('')
    } else {
      subEl.innerHTML = ''
    }
    subEl.querySelectorAll('[data-era]').forEach((b) => {
      b.addEventListener('click', () => {
        state.era = b.dataset.era
        state.page = 1
        state.selected = null
        subEl.querySelectorAll('[data-era]').forEach((x) => x.classList.toggle('on', x.dataset.era === state.era))
        runQuery()
      })
    })
  }

  function renderShell() {
    const sum = getSummary?.()
    if (!sum?.available) {
      el.innerHTML = `<div class="ar-empty">The Studio Archive is currently unavailable.</div>`
      return
    }
    const mod = sum.modalities ?? {}
    const highlightsTotal = (sum.eraCounts?.manifesto ?? 0) + (mod.motionTotal ?? 0)
    const modTabs = [
      ['highlights', `Highlights (${highlightsTotal.toLocaleString()})`],
      ['images', `Studio Outputs (${sum.total.toLocaleString()})`],
      ['motion', `Films & Motion (${(mod.motionTotal ?? 0).toLocaleString()})`],
      ['x', `X Dispatches (${(mod.xPosts ?? 0).toLocaleString()})`],
      ['instagram', `Instagram (${(mod.igPosts ?? 0).toLocaleString()})`],
    ]
    const monthOpts = [`<option value="">All Months (${(sum.months ?? []).length})</option>`]
      .concat((sum.months ?? []).map((m) => `<option value="${esc(m.month)}" ${state.month === m.month ? 'selected' : ''}>${esc(formatDateHuman(m.month))} (${m.total.toLocaleString()})</option>`))
      .join('')

    el.innerHTML = `
      <header class="ar-head">
        <div>
          <div class="ar-eyebrow">Studio outputs, films &amp; motion studies, and public dispatches</div>
          <h2>Studio Archive</h2>
        </div>
        <button type="button" id="ar-close">Close [Esc]</button>
      </header>
      <div class="ar-controls">
        <div class="ar-mods" role="tablist" aria-label="Studio Archive streams">${modTabs.map(([k, lbl]) => `<button type="button" role="tab" aria-selected="${state.modality === k ? 'true' : 'false'}" class="${state.modality === k ? 'on' : ''}" data-mod="${k}">${esc(lbl)}</button>`).join('')}</div>
        <div class="ar-filters">
          <select id="ar-month" aria-label="Filter by month">${monthOpts}</select>
          <label class="ar-chk"><input id="ar-prompted" type="checkbox" ${state.hasPrompt ? 'checked' : ''} /> With Prompt Only</label>
          <input id="ar-search" type="search" aria-label="Search studio archive" placeholder="Search prompts, films, posts…" value="${esc(state.q)}" />
        </div>
      </div>
      <div id="ar-subfilters" class="ar-subcontrols"></div>
      <div id="ar-body" class="ar-body"></div>
    `

    renderSubFilters(sum)
    el.querySelector('#ar-close')?.addEventListener('click', close)
    el.querySelectorAll('[data-mod]').forEach((b) => {
      b.addEventListener('click', () => {
        state.modality = b.dataset.mod
        state.era = 'all'
        state.page = 1
        state.selected = null
        savedScrollTop = 0
        el.querySelectorAll('[data-mod]').forEach((x) => {
          const isOn = x.dataset.mod === state.modality
          x.classList.toggle('on', isOn)
          x.setAttribute('aria-selected', isOn ? 'true' : 'false')
        })
        renderSubFilters(sum)
        runQuery()
      })
    })
    el.querySelector('#ar-month')?.addEventListener('change', (e) => {
      state.month = e.target.value
      state.page = 1
      state.selected = null
      savedScrollTop = 0
      runQuery()
    })
    el.querySelector('#ar-prompted')?.addEventListener('change', (e) => {
      state.hasPrompt = e.target.checked
      state.page = 1
      state.selected = null
      savedScrollTop = 0
      runQuery()
    })
    el.querySelector('#ar-search')?.addEventListener('input', (e) => {
      state.q = e.target.value
      state.page = 1
      state.selected = null
      savedScrollTop = 0
      clearTimeout(searchTimer)
      searchTimer = setTimeout(runQuery, 180)
    })
  }

  function open({ modality = null, era = 'all', month = '', q = '', hasPrompt = false, sample = null } = {}) {
    const resolvedModality = modality ?? ((month || q || sample || (era && era !== 'all')) ? 'images' : 'highlights')
    savedScrollTop = 0
    state = { modality: resolvedModality, era, month, q, hasPrompt, page: 1, selected: sample ?? null, lastResult: null, loading: false }
    el.classList.add('open')
    renderShell()
    runQuery()
  }

  function close() {
    unloadMediaIn(el)
    el.classList.remove('open')
    onClose?.()
  }

  return { open, close, isOpen: () => el.classList.contains('open') }
}
