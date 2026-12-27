// Cross-Modal Search Overlay ([/] or [Cmd/Ctrl+K]).
// Searches artworks, writings, films, exhibitions, people, rulings, press, forecast issues, studio outputs, and posts.
import {
  esc,
  copyTextWithFeedback,
  buildCanonicalEntityUrl,
  fmtRole,
  formatDateHuman,
  humanTextTitle,
  stripMarkdown,
  unwrapDescription,
  wireImageFallbacks,
} from './record-store.js'
import { labelsFor } from './vocabulary.js'
import { TEXT_ROOMS, TEXT_ROOM_MODALITIES, textKindLabel, textRoomModality } from './text-rooms.js'

const BASE_KIND_TABS = [
  ['all', 'All'],
  ['work', 'Artworks'],
  ['text', 'Essays & Writing'],
  ...TEXT_ROOM_MODALITIES.map((m) => [`text:${m}`, TEXT_ROOMS[m].title]),
  ['film,motion', 'Films'],
  ['exhibition', 'Exhibitions'],
  ['person', 'People'],
  ['ruling', 'Rulings'],
  ['witness', 'Press'],
  ['forecastIssue', 'Forecasts'],
  ['generation', 'Studio Outputs'],
  ['x-post', 'X Posts'],
  ['ig-post', 'Instagram'],
]

export function textSearchBucket(t) {
  const m = textRoomModality(t)
  return m ? `text:${m}` : 'text'
}

export function visibleTextModalityTabs(rec, counts = {}) {
  return TEXT_ROOM_MODALITIES.filter(
    (m) => (counts[`text:${m}`] ?? 0) > 0 || (rec?.texts ?? []).some((t) => textRoomModality(t) === m),
  ).map((m) => [`text:${m}`, TEXT_ROOMS[m].title])
}

function humanKindPill(kind, item = null, store = null) {
  if (kind === 'work') {
    const recWork = store?.get?.('work', item?.id)
    if (item?.videoUrl || recWork?.videoUrl || recWork?.modality === 'film') return 'Film'
    if (item?.audioUrl || recWork?.audioUrl || recWork?.modality === 'audio') return 'Audio'
    return 'Artwork'
  }
  if (kind === 'text') {
    const recText = store?.get?.('text', item?.id)
    if (recText?.subkind === 'correspondence') return 'Correspondence'
    if (recText?.kind === 'manifesto') return 'Manifesto'
    if (recText?.kind === 'self-canon') return labelsFor(store?.raw).statementLabel
    return textKindLabel(recText) ?? 'Essay'
  }
  if (kind === 'motion' || kind === 'film') return 'Film'
  if (kind === 'generation') return 'Studio Output'
  if (kind === 'x-post') return 'X Post'
  if (kind === 'ig-post') return 'Instagram'
  if (kind === 'exhibition') return 'Exhibition'
  if (kind === 'witness') return 'Press'
  if (kind === 'forecastIssue') return 'Forecast'
  if (kind === 'person') return 'Person'
  if (kind === 'ruling') return 'Ruling'
  return 'Entry'
}

export function createSearchOverlay(el, { getStore, isStaticBundle, hasGenerations: hasGenerationsOpt, getGenSummary, onSelectRecordEntity, onWalkToEntity, onSelectArchiveEntity, onClose }) {
  let q = ''
  let activeKind = 'all'
  let lastData = null
  let lastAllSnapshot = { key: '', counts: null, total: 0 }
  let timer = null
  let reqToken = 0
  let genSummaryKnown = false
  let genSummaryAvailable = false
  let genSummaryPromise = null

  function ensureGenSummary() {
    if (genSummaryKnown || typeof hasGenerationsOpt === 'function' || typeof getGenSummary === 'function') {
      genSummaryKnown = true
      return
    }
    if (isStaticBundle?.()) {
      genSummaryKnown = true
      genSummaryAvailable = false
      return
    }
    if (genSummaryPromise) return
    genSummaryPromise = fetch('./api/generations/summary.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : { available: false }))
      .then((d) => {
        genSummaryKnown = true
        genSummaryAvailable = Boolean(d?.available)
        if (el.classList.contains('open')) renderResults()
      })
      .catch(() => {
        genSummaryKnown = true
        genSummaryAvailable = false
      })
  }

  function hasLegacyGenerations(store, counts) {
    if (typeof hasGenerationsOpt === 'function') return Boolean(hasGenerationsOpt())
    if (typeof getGenSummary === 'function') return Boolean(getGenSummary()?.available)
    if (typeof lastData?.hasGenerations === 'boolean') return lastData.hasGenerations
    if (genSummaryKnown) return genSummaryAvailable
    if ((store?.raw?.places ?? []).some((p) => p.kind === 'archive-vault')) return true
    if (typeof document !== 'undefined') {
      const archiveBtn = document.getElementById('btn-archive')
      if (archiveBtn && archiveBtn.style.display !== 'none') return true
    }
    if ((counts?.generation ?? 0) > 0 || (counts?.['x-post'] ?? 0) > 0 || (counts?.['ig-post'] ?? 0) > 0) return true
    return false
  }

  function countMatchingFilmWorks(store) {
    if (!store?.raw?.works?.length) return 0
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const match = (s) => !terms.length || terms.every((t) => String(s ?? '').toLowerCase().includes(t))
    let n = 0
    for (const w of store.raw.works) {
      if (w.modality !== 'film' && !w.videoUrl) continue
      const hay = [w.id, w.title, w.subtitle, w.bodyId, w.medium?.value, w.note?.value, w.spokenLine].join(' ')
      if (match(hay)) n++
    }
    return n
  }

  function searchLocalWitnessAndForecasts(store) {
    if (!store?.raw) return { witness: [], forecastIssue: [] }
    const rec = store.raw
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const match = (s) => !terms.length || terms.every((t) => String(s ?? '').toLowerCase().includes(t))
    const rawHead = String(rec.syncMeta?.gitHead ?? '').trim()
    const shortCommit = /^[a-f0-9]{7,40}$/i.test(rawHead) ? rawHead.slice(0, 7).toLowerCase() : ''
    const suffix = shortCommit ? `@${shortCommit}` : ''

    const witness = []
    for (let i = 0; i < (rec.witness ?? []).length; i++) {
      const w = rec.witness[i]
      const wid = w.id ?? `witness-${i}`
      const hay = [wid, w.title, w.outlet, w.author, w.date, w.kind, w.summary].join(' ')
      if (!match(hay)) continue
      witness.push({
        kind: 'witness',
        id: wid,
        address: `#/witness/${wid}`,
        permalink: `#/witness/${wid}${suffix}`,
        title: w.title ?? 'Press Article',
        date: w.date ?? '',
        snippet: [w.outlet, w.author, w.summary].filter(Boolean).join(' · '),
        thumbUrl: null,
        url: w.url ?? null,
      })
    }

    const forecastIssue = []
    for (let i = 0; i < (rec.forecastIssues ?? []).length; i++) {
      const fi = rec.forecastIssues[i]
      const fid = fi.id ?? `forecast-${i}`
      const claimsStr = Array.isArray(fi.claims) ? fi.claims.map((c) => (typeof c === 'string' ? c : (c?.text ?? c?.claim ?? ''))).join(' ') : ''
      const hay = [fid, fi.title, fi.date, fi.dueDate, fi.status, fi.summary, claimsStr].join(' ')
      if (!match(hay)) continue
      forecastIssue.push({
        kind: 'forecastIssue',
        id: fid,
        address: `#/forecastIssue/${fid}`,
        permalink: `#/forecastIssue/${fid}${suffix}`,
        title: fi.title ?? 'Forecast Issue',
        date: fi.date ?? fi.dueDate ?? '',
        snippet: fi.summary ?? claimsStr,
        thumbUrl: null,
        url: fi.url ?? null,
      })
    }

    return { witness, forecastIssue }
  }

  function runClientSearch() {
    const store = getStore?.()
    if (!store) return { total: 0, counts: {}, items: [] }
    const rec = store.raw
    const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const match = (s) => !terms.length || terms.every((t) => String(s ?? '').toLowerCase().includes(t))
    const rawHead = String(rec.syncMeta?.gitHead ?? '').trim()
    const shortCommit = /^[a-f0-9]{7,40}$/i.test(rawHead) ? rawHead.slice(0, 7).toLowerCase() : ''
    const suffix = shortCommit ? `@${shortCommit}` : ''
    const counts = {
      work: 0, text: 0, exhibition: 0, witness: 0, forecastIssue: 0,
      ruling: 0, person: 0, film: 0, generation: 0, motion: 0, 'x-post': 0, 'ig-post': 0,
    }
    for (const m of TEXT_ROOM_MODALITIES) counts[`text:${m}`] = 0
    const items = []
    const activeKinds = new Set(activeKind.split(','))
    const want = (k) => activeKind === 'all' || activeKinds.has(k)

    for (const p of rec.places ?? []) {
      if (p.kind !== 'viewing-room' || p.unlisted) continue
      for (const f of p.films ?? []) {
        const hay = [f.id, f.title, f.wallLabel, f.status, ...(f.chapters ?? []).map((c) => c.title)].join(' ')
        if (!match(hay)) continue
        counts.film++
        if (want('film')) {
          items.push({
            kind: 'film',
            id: f.id,
            address: `#/film/${f.id}`,
            permalink: `#/film/${f.id}${suffix}`,
            title: f.title,
            date: '',
            snippet: f.wallLabel ?? f.status ?? '',
            thumbUrl: null,
            placeId: p.id,
          })
        }
      }
    }

    let filmWorkHits = 0
    for (const w of rec.works ?? []) {
      const hay = [w.id, w.title, w.subtitle, w.bodyId, w.medium?.value, w.note?.value, w.spokenLine].join(' ')
      if (!match(hay)) continue
      const isFilmWork = w.modality === 'film' || Boolean(w.videoUrl)
      counts.work++
      if (isFilmWork) {
        filmWorkHits++
        counts.film++
      }
      if (want('work') || (isFilmWork && (want('film') || want('motion')))) {
        const pl = store.placementByEntity?.get(w.id)
        items.push({
          kind: 'work',
          id: w.id,
          address: `#/work/${w.id}`,
          permalink: `#/work/${w.id}${suffix}`,
          title: w.title,
          date: w.created?.value && w.created.value !== 'undated' ? w.created.value : '',
          snippet: w.spokenLine ?? w.note?.value ?? w.medium?.value ?? '',
          thumbUrl: w.wallImage ?? w.image ?? null,
          videoUrl: w.videoUrl ?? null,
          audioUrl: w.audioUrl ?? null,
          placeId: pl?.placeId ?? null,
        })
      }
    }
    for (const t of rec.texts ?? []) {
      const cleanTitle = humanTextTitle(t, labelsFor(rec))
      const hay = [t.id, cleanTitle, t.title, t.kind, t.subkind, t.modality, t.publishedDate, t.excerpt, t.imagePrompt].join(' ')
      if (!match(hay)) continue
      const bucket = textSearchBucket(t)
      counts[bucket] = (counts[bucket] ?? 0) + 1
      if (want(bucket)) {
        const pl = store.placementByEntity?.get(t.id)
        items.push({
          kind: 'text',
          id: t.id,
          address: `#/text/${t.id}`,
          permalink: `#/text/${t.id}${suffix}`,
          title: cleanTitle,
          date: t.dateLabel || t.publishedDate || '',
          snippet: stripMarkdown(t.excerpt ?? '', cleanTitle),
          thumbUrl: t.thumbUrl ?? t.image ?? null,
          placeId: pl?.placeId ?? null,
        })
      }
    }
    for (const ex of rec.exhibitions ?? []) {
      const desc = unwrapDescription(ex.description)
      const hay = [ex.id, ex.title, ex.venue, ex.city, ex.dates, desc].join(' ')
      if (!match(hay)) continue
      counts.exhibition++
      if (want('exhibition')) {
        const directPl = (rec.places ?? []).find((p) => !p.unlisted && p.exhibitionId === ex.id)
        items.push({
          kind: 'exhibition',
          id: ex.id,
          address: `#/exhibition/${ex.id}`,
          permalink: `#/exhibition/${ex.id}${suffix}`,
          title: ex.title,
          date: ex.dates ?? '',
          snippet: [ex.venue, ex.city, desc].filter(Boolean).join(' · '),
          thumbUrl: null,
          placeId: directPl?.id ?? null,
        })
      }
    }
    for (const p of rec.people ?? []) {
      const rolesText = (p.roles ?? []).map(fmtRole).filter(Boolean).join(' · ')
      const hay = [p.id, p.name, rolesText, p.publicBio, p.agentNote, p.note, p.country].filter(Boolean).join(' ')
      if (!match(hay)) continue
      counts.person++
      if (want('person')) {
        items.push({
          kind: 'person',
          id: p.id,
          address: `#/person/${p.id}`,
          permalink: `#/person/${p.id}${suffix}`,
          title: p.name,
          date: '',
          snippet: [rolesText, p.publicBio ?? p.agentNote ?? p.note ?? ''].filter(Boolean).join(' — '),
          thumbUrl: null,
          placeId: null,
        })
      }
    }
    for (const r of rec.rulings ?? []) {
      const hay = [r.id, r.title, r.ruling, r.date, r.scope].filter(Boolean).join(' ')
      if (!match(hay)) continue
      counts.ruling++
      if (want('ruling')) {
        const pl = store.placementByEntity?.get(r.id)
        items.push({
          kind: 'ruling',
          id: r.id,
          address: `#/ruling/${r.id}`,
          permalink: `#/ruling/${r.id}${suffix}`,
          title: r.title,
          date: r.date ?? '',
          snippet: r.ruling ?? '',
          thumbUrl: null,
          placeId: pl?.placeId ?? null,
        })
      }
    }

    const extra = searchLocalWitnessAndForecasts(store)
    counts.witness = extra.witness.length
    counts.forecastIssue = extra.forecastIssue.length
    if (want('witness')) items.push(...extra.witness)
    if (want('forecastIssue')) items.push(...extra.forecastIssue)

    const nonVisualTextCount = TEXT_ROOM_MODALITIES.reduce((sum, m) => sum + (counts[`text:${m}`] ?? 0), 0)
    // Avoid double-counting film works in `total` (counted under both `work` and `film` in client mode)
    const total =
      counts.work +
      counts.text +
      nonVisualTextCount +
      counts.exhibition +
      counts.person +
      counts.ruling +
      Math.max(0, counts.film - filmWorkHits) +
      counts.witness +
      counts.forecastIssue
    return { total, counts, items: items.slice(0, 48), _clientMode: true }
  }

  async function runSearch() {
    const token = ++reqToken
    const store = getStore?.()
    const curAgentId = store?.raw?.agent?.id
    const snapKey = `${curAgentId || 'default'}::${q.trim().toLowerCase()}`
    const hasSplitTextModalities = visibleTextModalityTabs(store?.raw).length > 0
    const isClientOnlyTab =
      activeKind === 'witness' ||
      activeKind === 'forecastIssue' ||
      activeKind.startsWith('text:') ||
      (activeKind === 'text' && hasSplitTextModalities)

    if (isStaticBundle?.() || isClientOnlyTab) {
      const localRes = runClientSearch()
      const preservedCounts = !isStaticBundle?.() && lastAllSnapshot.key === snapKey && lastAllSnapshot.counts
        ? {
            ...lastAllSnapshot.counts,
            witness: localRes.counts.witness,
            forecastIssue: localRes.counts.forecastIssue,
            text: localRes.counts.text,
            ...Object.fromEntries(TEXT_ROOM_MODALITIES.map((m) => [`text:${m}`, localRes.counts[`text:${m}`] ?? 0])),
          }
        : !isStaticBundle?.() && lastData?.counts
          ? {
              ...lastData.counts,
              witness: localRes.counts.witness,
              forecastIssue: localRes.counts.forecastIssue,
              text: localRes.counts.text,
              ...Object.fromEntries(TEXT_ROOM_MODALITIES.map((m) => [`text:${m}`, localRes.counts[`text:${m}`] ?? 0])),
            }
          : localRes.counts
      const preservedTotal = !isStaticBundle?.() && lastAllSnapshot.key === snapKey && lastAllSnapshot.total
        ? lastAllSnapshot.total
        : !isStaticBundle?.() && lastData?.total
          ? lastData.total
          : localRes.total
      lastData = {
        ...localRes,
        counts: preservedCounts,
        total: preservedTotal,
      }
      renderResults()
      return
    }
    const params = new URLSearchParams({ limit: '48' })
    if (q.trim()) params.set('q', q.trim())
    if (activeKind !== 'all') params.set('kinds', activeKind)
    if (curAgentId) params.set('agent', curAgentId)

    const listEl = el.querySelector('#so-results')
    if (listEl && !lastData) listEl.innerHTML = `<div class="so-empty">Searching…</div>`

    try {
      const res = await fetch(`./api/search.json?${params.toString()}`, { cache: 'no-cache' })
      if (token !== reqToken) return
      if (res.ok) {
        const data = await res.json()
        const extra = searchLocalWitnessAndForecasts(store)
        const baseCounts = activeKind !== 'all' && lastAllSnapshot.key === snapKey && lastAllSnapshot.counts
          ? { ...lastAllSnapshot.counts }
          : { ...(data.counts ?? {}) }
        if (hasSplitTextModalities) {
          const localCounts = runClientSearch().counts
          baseCounts.text = localCounts.text
          for (const m of TEXT_ROOM_MODALITIES) {
            baseCounts[`text:${m}`] = localCounts[`text:${m}`] ?? 0
          }
        }
        if (activeKind !== 'all' && data.counts) {
          for (const k of activeKind.split(',')) {
            if (data.counts[k] != null) baseCounts[k] = data.counts[k]
          }
        }
        let addedTotal = 0
        if (baseCounts.witness == null && extra.witness.length) {
          baseCounts.witness = extra.witness.length
          addedTotal += extra.witness.length
        }
        if (baseCounts.forecastIssue == null && extra.forecastIssue.length) {
          baseCounts.forecastIssue = extra.forecastIssue.length
          addedTotal += extra.forecastIssue.length
        }
        let items = Array.isArray(data.items) ? [...data.items] : []
        if (activeKind === 'all' && q.trim()) {
          const existingKeys = new Set(items.map((x) => `${x.kind}:${x.id}`))
          for (const extraItem of [...extra.witness, ...extra.forecastIssue]) {
            if (!existingKeys.has(`${extraItem.kind}:${extraItem.id}`)) {
              items.push(extraItem)
            }
          }
          items = items.slice(0, 48)
        } else if (activeKind === 'film,motion' || activeKind === 'film') {
          // Also include catalogued film works matching the query alongside archive motion/viewing-room films
          const seenIds = new Set(items.map((x) => String(x.id).replace(/^film[_-]/, '')))
          const localFilms = runClientSearch().items.filter((x) => x.kind === 'work' && (x.videoUrl || store?.get?.('work', x.id)?.modality === 'film'))
          for (const fw of localFilms) {
            const norm = String(fw.id).replace(/^film[_-]/, '')
            if (!seenIds.has(norm)) {
              seenIds.add(norm)
              items.push(fw)
            }
          }
          items = items.slice(0, 48)
        }
        const computedTotal = activeKind === 'all'
          ? (data.total ?? 0) + addedTotal
          : (lastAllSnapshot.key === snapKey && lastAllSnapshot.total ? lastAllSnapshot.total : (data.total ?? 0))
        if (activeKind === 'all') {
          lastAllSnapshot = { key: snapKey, counts: { ...baseCounts }, total: computedTotal }
        }
        lastData = {
          ...data,
          total: computedTotal,
          counts: baseCounts,
          items,
        }
      } else {
        lastData = runClientSearch()
      }
    } catch {
      if (token !== reqToken) return
      lastData = runClientSearch()
    }
    renderResults()
  }

  function renderResults() {
    const tabsEl = el.querySelector('#so-tabs')
    const metaEl = el.querySelector('#so-meta')
    const listEl = el.querySelector('#so-results')
    if (!tabsEl || !listEl) return

    const store = getStore?.()
    const counts = lastData?.counts ?? {}
    const allTotal = lastData?.total ?? 0
    const hasGen = hasLegacyGenerations(store, counts)
    const hasCatalogFilmWorks = (store?.raw?.works ?? []).some((w) => w.modality === 'film' || Boolean(w.videoUrl))
    const hasViewingRoomFilms = (store?.raw?.places ?? []).some(
      (p) => p.kind === 'viewing-room' && !p.unlisted && (p.films?.length ?? 0) > 0,
    )
    const hasFilms = hasGen || hasCatalogFilmWorks || hasViewingRoomFilms || (counts.film ?? 0) > 0

    const visibleTabs = BASE_KIND_TABS
      .map(([k, label]) => (k === 'film,motion' && !hasGen ? ['film', label] : [k, label]))
      .filter(([k]) => {
        if (k.startsWith('text:')) {
          const mod = k.slice('text:'.length)
          return (counts[k] ?? 0) > 0 || (store?.raw?.texts ?? []).some((t) => textRoomModality(t) === mod)
        }
        if (k === 'generation' || k === 'x-post' || k === 'ig-post') return hasGen
        if (k === 'film' || k === 'film,motion') return hasFilms
        if (k === 'witness') return (store?.raw?.witness?.length ?? 0) > 0 || (counts.witness ?? 0) > 0
        if (k === 'forecastIssue') return (store?.raw?.forecastIssues?.length ?? 0) > 0 || (counts.forecastIssue ?? 0) > 0
        if (k === 'ruling') return (store?.raw?.rulings?.length ?? 0) > 0 || (counts.ruling ?? 0) > 0
        return true
      })

    if (!visibleTabs.some(([k]) => k === activeKind)) {
      activeKind = 'all'
    }

    const filmWorkMatches = !hasGen && !lastData?._clientMode ? countMatchingFilmWorks(store) : 0
    tabsEl.innerHTML = visibleTabs.map(([k, label]) => {
      const n = k === 'all'
        ? allTotal
        : k === 'film,motion'
          ? (counts.film ?? 0) + (counts.motion ?? 0)
          : k === 'film'
            ? (counts.film ?? 0) + filmWorkMatches
            : (counts[k] ?? 0)
      const isOn = activeKind === k
      return `<button type="button" role="tab" aria-selected="${isOn ? 'true' : 'false'}" class="${isOn ? 'on' : ''}" data-so-kind="${k}">${esc(label)} <span>${n.toLocaleString()}</span></button>`
    }).join('')
    tabsEl.querySelectorAll('[data-so-kind]').forEach((b) => {
      b.addEventListener('click', () => {
        activeKind = b.dataset.soKind
        runSearch()
      })
    })

    const inp = el.querySelector('#so-input')
    const searchScopeLabel = hasGen
      ? 'Search works, essays, films, people, and Studio Archive'
      : 'Search works, writings, exhibitions, people, and rulings'
    if (inp) {
      inp.placeholder = `${searchScopeLabel}…`
      inp.setAttribute('aria-label', searchScopeLabel)
    }
    if (metaEl) {
      metaEl.textContent = q.trim()
        ? `${allTotal.toLocaleString()} matches`
        : `${allTotal.toLocaleString()} items · ${searchScopeLabel}`
    }

    const items = lastData?.items ?? []
    if (!items.length) {
      listEl.innerHTML = `<div class="so-empty">No matches for “${esc(q)}”.</div>`
      return
    }

    listEl.innerHTML = items.map((it) => {
      const isRecord = ['work', 'text', 'exhibition', 'ruling', 'person', 'witness', 'forecastIssue', 'film'].includes(it.kind)
      const resolvedPlaceId = it.placeId ?? (isRecord ? store?.placementByEntity?.get(it.id)?.placeId ?? null : null)
      const pill = humanKindPill(it.kind, it, store)
      const cleanTitle = it.kind === 'text' ? humanTextTitle(it, labelsFor(store?.raw)) : it.title
      const cleanSnippet = it.snippet ? stripMarkdown(it.snippet, cleanTitle) : ''
      const dateStr = it.date && it.date !== 'undated' ? formatDateHuman(it.date) : ''

      return `<article class="so-row" data-so-kind="${esc(it.kind)}" data-so-id="${esc(it.id)}" tabindex="0" role="button">
        <div class="so-thumb">
          ${it.thumbUrl
            ? `<img src="${esc(it.thumbUrl)}" loading="lazy" decoding="async" alt="" />`
            : `<span class="so-kind-badge">${esc(pill)}</span>`}
        </div>
        <div class="so-body">
          <div class="so-top">
            <span class="so-pill">${esc(pill)}</span>
            ${dateStr ? `<span class="so-date">${esc(dateStr)}</span>` : ''}
          </div>
          <h3>${esc(cleanTitle)}</h3>
          ${cleanSnippet ? `<p>${esc(cleanSnippet.slice(0, 180))}</p>` : ''}
        </div>
        <div class="so-actions">
          ${isRecord && resolvedPlaceId ? `<button type="button" class="so-btn" data-so-walk="${esc(it.kind)}:${esc(it.id)}">Room →</button>` : ''}
          <button type="button" class="so-btn" data-so-copy-kind="${esc(it.kind)}" data-so-copy-id="${esc(it.id)}">Copy</button>
        </div>
      </article>`
    }).join('')

    wireImageFallbacks(listEl, '')

    listEl.querySelectorAll('.so-row').forEach((row) => {
      const activate = async () => {
        const k = row.dataset.soKind
        const id = row.dataset.soId
        close()
        if (['work', 'text', 'exhibition', 'ruling', 'person', 'witness', 'forecastIssue', 'film'].includes(k)) {
          onSelectRecordEntity?.(k, id)
        } else {
          onSelectArchiveEntity?.(k, id)
        }
      }
      row.addEventListener('click', (e) => {
        if (e.target.closest('button')) return
        activate()
      })
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate() }
      })
    })

    listEl.querySelectorAll('[data-so-walk]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation()
        const [k, ...rest] = b.dataset.soWalk.split(':')
        close()
        onWalkToEntity?.(k, rest.join(':'))
      })
    })

    listEl.querySelectorAll('[data-so-copy-kind][data-so-copy-id]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation()
        const link = buildCanonicalEntityUrl(b.dataset.soCopyKind, b.dataset.soCopyId, store)
        copyTextWithFeedback(link, b)
      })
    })
  }

  function ensureShell() {
    if (el.querySelector('#so-input')) return
    el.innerHTML = `
      <div class="so-panel">
        <header class="so-head">
          <input id="so-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search works, essays, films, people, and Studio Archive…" aria-label="Search works, essays, films, people, and Studio Archive" />
          <button type="button" id="so-close" aria-label="Close search">Close [Esc]</button>
        </header>
        <div id="so-tabs" class="so-tabs" role="tablist" aria-label="Filter search results by kind"></div>
        <div id="so-meta" class="so-meta"></div>
        <div id="so-results" class="so-results"></div>
      </div>
    `
    el.querySelector('#so-close')?.addEventListener('click', close)
    el.addEventListener('click', (e) => { if (e.target === el) close() })
    el.querySelector('#so-input')?.addEventListener('input', (e) => {
      q = e.target.value
      clearTimeout(timer)
      timer = setTimeout(runSearch, 150)
    })
  }

  function open(initialQuery = null) {
    ensureShell()
    ensureGenSummary()
    if (initialQuery !== null) q = String(initialQuery)
    const inp = el.querySelector('#so-input')
    if (inp) inp.value = q
    el.classList.add('open')
    inp?.focus()
    inp?.select()
    runSearch()
  }

  function close() {
    el.classList.remove('open')
    const listEl = el.querySelector('#so-results')
    if (listEl) listEl.innerHTML = ''
    onClose?.()
  }

  return { open, close, isOpen: () => el.classList.contains('open') }
}
