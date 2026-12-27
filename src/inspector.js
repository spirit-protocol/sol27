// Museum Wall-Label & Provenance Inspector Drawer.
// Stand in front of any object in the 3D room (or click a card/search/map node) to read its
// wall label, watch films inline, read formatted essays, explore connected exhibitions & press,
// and expand Catalogue Details & Provenance on demand.
import {
  esc,
  unloadMediaIn,
  copyTextWithFeedback,
  buildCanonicalEntityUrl,
  formatScholarlyCitation,
  resolveAgentPortalUrl,
  formatStatusBadge,
  epistemicLabel,
  formatDateHuman,
  formatDuration,
  unwrapDescription,
  formatPhysicalSpec,
  fmtRole,
  dedupeContributors,
  humanTextTitle,
  renderMarkdownSafe,
  wireImageFallbacks,
} from './record-store.js'
import { labelsFor } from './vocabulary.js'
import { textKindLabel } from './text-rooms.js'

// Stay in the supplied record. Only traverse decisions present in this release.
export function earlierDecisions(rows, current) {
  const seen = new Set([current.id])
  const chain = [current]
  for (const next of chain) {
    for (const row of rows) {
      if (seen.has(row.id)) continue
      if (row.supersededBy === next.id || (next.ref && row.supersededBy === next.ref) ||
          (row.ref && next.supersedesRefs?.includes(row.ref))) {
        seen.add(row.id)
        chain.push(row)
      }
    }
  }
  return chain.slice(1)
}

function humanizePredicate(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  const spaced = s.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function matchWitnessForIds(witnessList, field, ids) {
  if (!Array.isArray(witnessList) || !witnessList.length) return []
  const wanted = new Set(ids.filter(Boolean).map((x) => String(x).toLowerCase()))
  if (!wanted.size) return []
  return witnessList.filter((w) => {
    const arr = Array.isArray(w?.[field]) ? w[field] : []
    return arr.some((id) => wanted.has(String(id).toLowerCase()))
  })
}

function renderWitnessList(items, heading = 'Press & Essays') {
  if (!items.length) return ''
  const rows = items.map((w) => {
    const metaParts = [
      w.outlet,
      w.author,
      w.date ? formatDateHuman(w.date) : '',
    ].filter(Boolean)
    const kindTag = w.kind ? fmtRole(w.kind) : ''
    return `<div class="sw-claim">
      <div class="sw-claim-head">
        <span class="sw-k">${esc(metaParts.join(' · ') || 'Press')}</span>
        ${kindTag ? `<span class="sw-badge st-stated">${esc(kindTag)}</span>` : ''}
      </div>
      <div class="sw-v"><strong>${esc(w.title ?? 'Untitled')}</strong></div>
      ${w.summary ? `<div class="sw-note">${esc(w.summary)}</div>` : ''}
      ${w.url ? `<div class="sw-meta"><a href="${esc(w.url)}" target="_blank" rel="noopener noreferrer">Read article ↗</a></div>` : ''}
    </div>`
  }).join('')
  return `<section class="sw-sec"><h3>${esc(heading)} (${items.length})</h3>${rows}</section>`
}

function triggerLiveEncounter(url, label = '', record = null) {
  const cleanUrl = String(url ?? '').trim()
  if (!cleanUrl) return
  const resolved = resolveAgentPortalUrl(cleanUrl, record) || cleanUrl
  const ev = new CustomEvent('solworld:live-encounter', {
    cancelable: true,
    detail: { url: resolved, label },
  })
  const notCancelled = window.dispatchEvent(ev)
  if (!notCancelled) return
  const btn = document.getElementById('btn-encounter')
  const isFrame = /\/(?:frame|encounter)\b/i.test(resolved) || /\/(?:frame|encounter)\b/i.test(cleanUrl)
  if (btn && isFrame) {
    btn.click()
    return
  }
  if (/^https?:\/\//i.test(resolved)) {
    window.open(resolved, '_blank', 'noopener,noreferrer')
  }
}

export function createInspector(el, { getStore, getDate, isStaticBundle, onNavigate, onOpenFlat, onClose }) {
  let openToken = 0
  let currentEntry = null
  const navStack = []
  const fullTextCache = new Map()
  const lineageCache = new Map()

  function inspectSrc(fullUrl, wallFallback = null) {
    if (!fullUrl) return wallFallback ?? null
    if (isStaticBundle?.()) return wallFallback ?? fullUrl
    if (/^\.?\/(?:media\/sha256|api\/generations\/img)\//i.test(fullUrl) && !fullUrl.includes('?w=')) {
      return `${fullUrl}?w=1024`
    }
    return fullUrl
  }

  function badge(status, statedBy) {
    const b = formatStatusBadge(status, statedBy)
    const titleAttr = b.detail ? ` title="Attributed to ${esc(b.detail)}"` : ''
    return `<span class="sw-badge ${b.cls}"${titleAttr}>${esc(b.text)}</span>`
  }

  function claimRow(label, claim) {
    if (!claim) return ''
    const val = claim.value === null ? '<em>Not established in the public record.</em>' : esc(claim.value)
    const src = claim.source?.url
      ? `<a href="${esc(claim.source.url)}" target="_blank" rel="noopener noreferrer">${esc(claim.source.label)} ↗</a>`
      : esc(claim.source?.label ?? '—')
    const dateStr = claim.date ? ` · ${formatDateHuman(claim.date)}` : ''
    return `<div class="sw-claim">
      <div class="sw-claim-head"><span class="sw-k">${esc(label)}</span>${badge(claim.status, claim.statedBy)}</div>
      <div class="sw-v">${val}</div>
      ${claim.note ? `<div class="sw-note">${esc(claim.note)}</div>` : ''}
      <div class="sw-meta">Source: ${src}${esc(dateStr)}</div>
    </div>`
  }

  function renderCorrections(store, targetId, asOfDate) {
    const active = store.correctionsFor(targetId, asOfDate)
    const future = store.pendingCorrectionsFor(targetId, asOfDate)
    if (!active.length && !future.length) return ''
    let html = `<section class="sw-sec"><h3>Corrections &amp; Errata (${esc(formatDateHuman(asOfDate))})</h3>`
    for (const c of active) {
      html += `<div class="sw-erratum ${c.status === 'open' ? 'is-open' : ''}">
        <div class="sw-err-head"><span>${c.status === 'open' ? 'Open Erratum' : 'Corrected'} · ${esc(formatDateHuman(c.date))}</span><span>By ${esc(store.personName(c.byPersonId))}</span></div>
        <div class="sw-split">
          <div><div class="sw-k">Before (${esc(formatDateHuman(c.before.date))})</div><p>${esc(c.before.text)}</p></div>
          <div><div class="sw-k">${c.status === 'open' ? 'Disputed / Open' : 'Correction'} (${esc(formatDateHuman(c.after.date))})</div><p>${esc(c.after.text)}</p></div>
        </div>
      </div>`
    }
    if (future.length) {
      html += `<div class="sw-future-note">As of ${esc(formatDateHuman(asOfDate))}, ${future.length} later correction(s) had not yet been filed (${future.map((f) => formatDateHuman(f.date)).join(', ')}).</div>`
    }
    return html + `</section>`
  }

  function renderClaimsOfRecord(store, id) {
    const claims = store.claimsFor?.(id) ?? []
    if (!claims.length) return ''
    const items = claims.slice(0, 8).map((c) => {
      const normSt = c.status === 'stated_by' ? 'stated' : c.status
      const statedWho = Array.isArray(c.stated_by)
        ? c.stated_by.map((s) => s.who).filter(Boolean).join(', ')
        : (c.stated_by?.who ?? '')
      return `<div class="sw-claim">
        <div class="sw-claim-head">
          <span class="sw-k">${esc(humanizePredicate(c.predicate))} · <span class="${c.layer === 'reviewed' ? 'sw-layer-rev' : 'sw-layer-prop'}">${c.layer === 'reviewed' ? 'Reviewed' : 'Proposed'}</span></span>
          ${badge(normSt, statedWho)}
        </div>
        <div class="sw-v">${esc(c.valueText)}</div>
        ${c.retired_wordings?.length ? `<div class="sw-retired-list">Previous wording: ${c.retired_wordings.map((rw) => `<del>${esc(rw.text)}</del>`).join(' · ')}</div>` : ''}
        <div class="sw-meta">${esc(c.sourceFile)} · ${esc(c.id)}</div>
      </div>`
    }).join('')
    return `<section class="sw-sec"><h3>Catalogue Records (${claims.length})</h3>${items}</section>`
  }

  function renderThreads(store, kind, id) {
    const key = `${kind}:${id}`
    const rels = store.mycelium.edges.filter((e) => e.from === key || e.to === key)
    if (!rels.length) return ''
    const nodeMap = new Map(store.mycelium.nodes.map((n) => [n.key, n]))
    const chips = rels.slice(0, 14).map((e) => {
      const otherKey = e.from === key ? e.to : e.from
      const other = nodeMap.get(otherKey)
      if (!other) return ''
      return `<button class="sw-thread-chip" data-kind="${esc(other.kind)}" data-id="${esc(other.id)}">
        <span class="sw-trel">${esc(fmtRole(e.rel))}</span> ${esc(other.label)}
      </button>`
    }).join('')
    return `<section class="sw-sec"><h3>Connected Records</h3><div class="sw-threads">${chips}</div></section>`
  }

  function goBack() {
    const prev = navStack.pop()
    if (!prev) return
    if (prev.type === 'relationship') {
      openRelationship(prev.pav, { fromBack: true })
    } else {
      open(prev.kind, prev.id, prev.spatialItem ?? null, { fromBack: true })
    }
  }

  function open(kind, id, spatialItem = null, { fromPopstate = false, fromBack = false } = {}) {
    const store = getStore()
    if (!store) return
    const asOfDate = getDate()
    const entity = store.get(kind, id)
    if (!entity) return

    if (el.classList.contains('open')) {
      if (!fromBack && !fromPopstate && currentEntry) {
        const isSame = currentEntry.type === 'entity' && currentEntry.kind === kind && currentEntry.id === id
        if (!isSame) navStack.push(currentEntry)
      }
    } else {
      navStack.length = 0
    }
    currentEntry = { type: 'entity', kind, id, spatialItem }

    let visitorBody = ''
    let registrarBody = ''
    const rawTitle = entity.title ?? entity.name ?? entity.summary ?? id
    const title = kind === 'text' ? humanTextTitle(entity, labelsFor(store.raw)) : rawTitle
    const ep = spatialItem?.epistemicSource ? epistemicLabel(spatialItem.epistemicSource) : null

    if (kind === 'work') {
      const mainSrc = inspectSrc(entity.image, entity.wallImage)
      const cpSrc = inspectSrc(entity.counterpartImage, entity.counterpartWallImage)
      const sitterCaption = (entity.subtitle ?? entity.counterpartLabel ?? 'Counterpart photograph').replace(/^Pair\s+\d+\s*·\s*/i, '')

      // (a) Inline video / audio player OR Artwork image / pair (with quiet Documentation pending fallback)
      const durLabel = formatDuration(entity.durationSec)
      if (entity.videoUrl) {
        visitorBody += `<div class="sw-video-stage">
          <video controls playsinline preload="metadata" ${mainSrc ? `poster="${esc(mainSrc)}"` : ''} src="${esc(entity.videoUrl)}" style="width:100%;max-height:56vh;border-radius:4px;background:#0a0a0c;display:block;"></video>
          ${entity.spokenLine ? `<blockquote class="sw-visitor-note" style="margin-top:10px">“${esc(entity.spokenLine)}”${durLabel ? `<div class="sw-meta" style="margin-top:6px">Duration · ${esc(durLabel)}</div>` : ''}</blockquote>` : (durLabel ? `<div class="sw-meta" style="margin-top:6px">Duration · ${esc(durLabel)}</div>` : '')}
        </div>`
      }
      if (entity.audioUrl) {
        if (!entity.videoUrl && (mainSrc || cpSrc)) {
          const imgs = [
            mainSrc
              ? `<figure><img src="${esc(mainSrc)}" decoding="async" alt="${esc(entity.title)}" /><figcaption>${esc(entity.title)}</figcaption></figure>`
              : '',
            cpSrc
              ? `<figure><img src="${esc(cpSrc)}" decoding="async" alt="${esc(sitterCaption)}" /><figcaption>${esc(sitterCaption)}</figcaption></figure>`
              : '',
          ].join('')
          visitorBody += `<div class="sw-media-pair">${imgs}</div>`
        }
        visitorBody += `<div class="sw-audio-stage">
          <div class="sw-audio-head">
            <span class="sw-k">Audio Recording</span>
            ${durLabel ? `<span class="sw-meta" style="margin-top:0">Duration · ${esc(durLabel)}</span>` : ''}
          </div>
          <audio controls preload="metadata" src="${esc(entity.audioUrl)}"></audio>
          ${!entity.videoUrl && entity.spokenLine ? `<blockquote class="sw-visitor-note" style="margin-top:10px;margin-bottom:0">“${esc(entity.spokenLine)}”</blockquote>` : ''}
        </div>`
      } else if (!entity.videoUrl) {
        const imgs = [
          mainSrc
            ? `<figure><img src="${esc(mainSrc)}" decoding="async" alt="${esc(entity.title)}" /><figcaption>${esc(entity.title)}</figcaption></figure>`
            : `<div class="sw-img-pending" style="padding:26px 14px;border:1px solid var(--border);background:var(--bg);text-align:center;color:var(--muted);font:400 12px/1.5 var(--font-body);font-style:italic;">Documentation pending</div>`,
          cpSrc
            ? `<figure><img src="${esc(cpSrc)}" decoding="async" alt="${esc(sitterCaption)}" /><figcaption>${esc(sitterCaption)}</figcaption></figure>`
            : '',
        ].join('')
        visitorBody += `<div class="sw-media-pair">${imgs}</div>`
      }

      // (b) Calm Museum Wall-Label (above the fold): Date, Selection, Medium, Dimensions, Duration
      const facts = []
      const rawCreated = entity.dateLabel ?? entity.created?.value
      const dateHeading = entity.dateKind === 'closed'
        ? 'Vote Closed'
        : entity.dateKind === 'selected'
          ? 'Selected'
          : entity.dateKind === 'published'
            ? 'Published'
            : 'Date'
      if (rawCreated && rawCreated !== 'undated') {
        facts.push(`<div><span>${esc(dateHeading)}</span><strong>${esc(formatDateHuman(rawCreated))}</strong></div>`)
      } else {
        const parentBody = entity.bodyId ? store.get('body', entity.bodyId) : null
        if (parentBody?.dates?.value) {
          facts.push(`<div><span>Series</span><strong>${esc(parentBody.name)} · ${esc(parentBody.dates.value)}</strong></div>`)
        }
      }
      if (entity.selection) {
        const s = entity.selection
        const selBits = s.summary
          ? [s.summary]
          : [
              s.round !== undefined && s.round !== null ? `Round ${s.round}` : '',
              s.dao || '',
              s.mechanism || '',
              s.poolSize ? `Pool of ${s.poolSize}` : '',
              s.votingPower ? `VP ${s.votingPower}` : '',
              s.voterCount ? `${s.voterCount} voters` : '',
            ].filter(Boolean)
        if (selBits.length) {
          facts.push(`<div><span>Selection</span><strong>${esc(selBits.join(' · '))}</strong></div>`)
        }
      }
      if (entity.medium?.value) facts.push(`<div><span>Medium</span><strong>${esc(entity.medium.value)}</strong></div>`)
      if (entity.dateDue || entity.forecastStatus) facts.push(`<div><span>Forecast</span><strong>${esc([entity.dateDue, entity.forecastStatus].filter(Boolean).join(' · '))}</strong></div>`)
      const size = entity.physical_size_cm || entity.dimensions?.value
      if (size) facts.push(`<div><span>Dimensions</span><strong>${esc(size)}</strong></div>`)
      const durFact = (entity.videoUrl || entity.audioUrl || entity.durationSec) ? durLabel : ''
      if (durFact) facts.push(`<div><span>Duration</span><strong>${esc(durFact)}</strong></div>`)
      if (facts.length) visitorBody += `<div class="sw-visitor-facts">${facts.join('')}</div>`

      // (c) Primary Artist / Curatorial Note (above the fold)
      if (entity.wallCaption) visitorBody += `<p>${esc(entity.wallCaption)}</p>`
      if (entity.note?.value || entity.curatorNote?.value) {
        visitorBody += `<blockquote class="sw-visitor-note">${esc(entity.note?.value || entity.curatorNote.value)}</blockquote>`
      } else if (!entity.wallCaption && entity.artistSentence === null) {
        visitorBody += `<p class="sw-visitor-muted">Presented without wall text, by the artist’s choice.</p>`
      }

      // (d) Prominent Live Encounter CTA when liveEndpoint.url exists (above the fold)
      const liveUrl = typeof entity.liveEndpoint === 'string' ? entity.liveEndpoint : entity.liveEndpoint?.url
      const liveLabel = (typeof entity.liveEndpoint === 'object' && entity.liveEndpoint?.label) || 'Enter Live Encounter'
      if (liveUrl) {
        visitorBody += `<div class="sw-reg-actions" style="margin:6px 0 10px">
          <button id="sw-live-encounter" class="primary" data-live-url="${esc(liveUrl)}" data-live-label="${esc(liveLabel)}">${esc(liveLabel)} →</button>
        </div>`
      } else if (entity.externalUrl && /^https?:\/\//i.test(entity.externalUrl)) {
        visitorBody += `<div class="sw-reg-actions" style="margin:6px 0 10px">
          <a class="sw-btn-ext" href="${esc(entity.externalUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;padding:8px 12px;border:1px solid var(--border);color:var(--ink);text-decoration:none;font:500 11px/1 var(--font-mono);text-transform:uppercase;letter-spacing:.06em;">View Original ↗</a>
        </div>`
      }

      // (e) Progressive Depth Drawer 1: Edition, Specs & Exhibitions (collapsed by default with concise summary)
      const physSpec = formatPhysicalSpec(entity.physicalSpec)
      const showingEntries = []
      const seenEx = new Set()
      for (const s of entity.showings ?? []) {
        const exId = typeof s === 'string' ? s : s?.exhibitionId
        if (!exId || seenEx.has(exId)) continue
        seenEx.add(exId)
        const ex = store.get('exhibition', exId)
        if (!ex) continue
        showingEntries.push({ ex, note: typeof s === 'object' ? (s.note ?? s.label ?? '') : '' })
      }
      const contribs = dedupeContributors(entity.provenance?.contributors)
      const rawContext = entity.context ?? entity.provenance?.context ?? null
      const contextList = Array.isArray(rawContext) ? rawContext : []
      const contextText = typeof rawContext === 'string' ? rawContext.trim() : (entity.seriesContext ? String(entity.seriesContext).trim() : '')
      const workWitness = matchWitnessForIds(store.raw.witness, 'workIds', [entity.id])

      const depthParts = []
      const previewParts = []
      if (physSpec) {
        previewParts.push('Edition & Framing')
        depthParts.push(`<div class="sw-claim">
          <div class="sw-claim-head"><span class="sw-k">Edition &amp; Material</span></div>
          <div class="sw-v">${esc(physSpec)}</div>
        </div>`)
      }
      if (contextText) {
        previewParts.push('Context')
        depthParts.push(`<div class="sw-claim">
          <div class="sw-claim-head"><span class="sw-k">Series &amp; Context</span></div>
          <div class="sw-v">${esc(contextText)}</div>
        </div>`)
      }
      if (showingEntries.length) {
        previewParts.push(`${showingEntries.length} ${showingEntries.length === 1 ? 'Exhibition' : 'Exhibitions'}`)
        const chips = showingEntries.map(({ ex, note }) => `<button type="button" class="sw-thread-chip" data-inspect-ex="${esc(ex.id)}">
          <span class="sw-trel">${esc(ex.dates ?? ex.city ?? 'Exhibition')}</span> ${esc(ex.title)}${note ? ` · ${esc(note)}` : ''}
        </button>`).join('')
        depthParts.push(`<section class="sw-sec"><h3>Exhibited At</h3><div class="sw-threads">${chips}</div></section>`)
      }
      if (contribs.length) {
        previewParts.push(`${contribs.length} ${contribs.length === 1 ? 'Contributor' : 'Contributors'}`)
        depthParts.push(`<section class="sw-sec"><h3>Contributors</h3><ul class="sw-list">${contribs.map((c) =>
          `<li><button type="button" class="sw-link" data-kind="person" data-id="${esc(c.personId)}"><strong>${esc(store.personName(c.personId))}</strong></button>${c.roleLabel ? ` — ${esc(c.roleLabel)}` : ''} ${badge(c.status)}</li>`
        ).join('')}</ul></section>`)
      }
      if (contextList.length) {
        if (!contextText) previewParts.push(`${contextList.length} Context`)
        depthParts.push(`<section class="sw-sec"><h3>Context &amp; Venues</h3><ul class="sw-list">${contextList.map((ctx) => {
          const cName = ctx.name || (ctx.personId ? store.personName(ctx.personId) : '')
          const cRole = ctx.role ? fmtRole(ctx.role) : ''
          const nameEl = ctx.personId && store.get('person', ctx.personId)
            ? `<button type="button" class="sw-link" data-kind="person" data-id="${esc(ctx.personId)}"><strong>${esc(cName)}</strong></button>`
            : `<strong>${esc(cName)}</strong>`
          return `<li>${nameEl}${cRole ? ` — ${esc(cRole)}` : ''}${ctx.status ? ` ${badge(ctx.status)}` : ''}</li>`
        }).join('')}</ul></section>`)
      }
      if (workWitness.length) {
        previewParts.push(`${workWitness.length} Press`)
        depthParts.push(renderWitnessList(workWitness, 'Press & Reception'))
      }
      if (depthParts.length) {
        visitorBody += `<details class="sw-depth-drawer">
          <summary>
            <span class="sw-depth-title">Edition, Specs &amp; Exhibitions</span>
            <span class="sw-depth-preview">${esc(previewParts.join(' · '))}</span>
          </summary>
          <div class="sw-depth-body">${depthParts.join('')}</div>
        </details>`
      }

      // Registrar provenance layer (kept strictly inside collapsed "Catalogue Details & Provenance")
      if (entity.mediaPointer?.pointer) {
        registrarBody += `<div class="sw-claim"><div class="sw-claim-head"><span class="sw-k">Content Pointer</span></div><div class="sw-v sw-hash">${esc(entity.mediaPointer.pointer)}</div></div>`
      }
      if (entity.counterpartMediaPointer?.pointer) {
        registrarBody += `<div class="sw-claim"><div class="sw-claim-head"><span class="sw-k">Counterpart Pointer</span></div><div class="sw-v sw-hash">${esc(entity.counterpartMediaPointer.pointer)}</div></div>`
      }
      registrarBody += claimRow('Medium', entity.medium)
      registrarBody += claimRow('Dimensions', entity.dimensions)
      registrarBody += claimRow('Note', entity.note)
      registrarBody += claimRow('Edition', entity.provenance?.edition)
      registrarBody += claimRow('Source Assets', entity.provenance?.sourceAssets)
      for (const cl of entity.claims ?? []) registrarBody += claimRow(humanizePredicate(cl.field), cl)
      registrarBody += renderCorrections(store, id, asOfDate)
    } else if (kind === 'text') {
      const displayBody = entity.fullText ?? entity.excerpt ?? ''
      const monthKey = (entity.publishedDate ?? '').slice(0, 7)
      let siblingList = []
      let readerLabel = ''
      if (spatialItem?.monthGroup?.ids?.length > 1) {
        siblingList = spatialItem.monthGroup.ids.map((tid) => store.get('text', tid)).filter(Boolean)
        readerLabel = `${formatDateHuman(spatialItem.monthGroup.monthKey)}`
      } else if (entity.kind === 'manifesto' && monthKey) {
        siblingList = store.raw.texts
          .filter((t) => t.kind === 'manifesto' && (t.publishedDate ?? '').startsWith(monthKey))
          .sort((a, b) => (a.publishedDate ?? '').localeCompare(b.publishedDate ?? ''))
        readerLabel = formatDateHuman(monthKey)
      } else if (entity.subkind === 'correspondence') {
        siblingList = store.raw.texts
          .filter((t) => t.subkind === 'correspondence')
          .sort((a, b) => (a.publishedDate ?? '').localeCompare(b.publishedDate ?? ''))
        readerLabel = 'Correspondence'
      } else {
        siblingList = store.raw.texts
          .filter((t) => t.kind === entity.kind && t.subkind !== 'correspondence')
          .sort((a, b) => (a.publishedDate ?? '').localeCompare(b.publishedDate ?? ''))
        readerLabel = entity.kind === 'self-canon' ? labelsFor(store.raw).statementLabel : `${textKindLabel(entity) ?? fmtRole(entity.kind)} Series`
      }
      const curIdx = siblingList.findIndex((t) => t.id === entity.id)
      let readerHtml = ''
      if (siblingList.length > 1 && curIdx >= 0) {
        const prev = siblingList[(curIdx - 1 + siblingList.length) % siblingList.length]
        const next = siblingList[(curIdx + 1) % siblingList.length]
        const listItems = siblingList.map((t) => `
          <button class="sw-reader-item ${t.id === entity.id ? 'on' : ''}" data-reader-id="${esc(t.id)}">
            <span class="sw-reader-date">${esc(formatDateHuman(t.publishedDate))}</span>
            <span class="sw-reader-title">${esc(humanTextTitle(t, labelsFor(store.raw)))}</span>
          </button>
        `).join('')
        readerHtml = `<section class="sw-sec sw-reader">
          <div class="sw-reader-bar">
            <span class="sw-k">${esc(readerLabel)} · ${curIdx + 1} of ${siblingList.length}</span>
            <div class="sw-reader-nav">
              <button data-reader-id="${esc(prev.id)}" title="${esc(humanTextTitle(prev, labelsFor(store.raw)))}">← Prev</button>
              <button data-reader-id="${esc(next.id)}" title="${esc(humanTextTitle(next, labelsFor(store.raw)))}">Next →</button>
            </div>
          </div>
          <div class="sw-reader-list">${listItems}</div>
        </section>`
      }

      const txtImgSrc = inspectSrc(entity.image, entity.thumbUrl)
      if (txtImgSrc) {
        visitorBody += `<div class="sw-media-pair"><figure><img src="${esc(txtImgSrc)}" decoding="async" alt="${esc(title)}" /><figcaption>${esc(title)}${(entity.dateLabel || entity.publishedDate) ? ` · ${esc(entity.dateLabel || formatDateHuman(entity.publishedDate))}` : ''}</figcaption></figure></div>`
      }
      const kindDisplay = entity.subkind === 'correspondence'
        ? 'Correspondence'
        : entity.kind === 'self-canon'
          ? labelsFor(store.raw).statementLabel
          : (textKindLabel(entity) ?? fmtRole(entity.kind))
      visitorBody += `<div class="sw-claim">
        <div class="sw-claim-head"><span class="sw-k">${esc(kindDisplay)}${(entity.dateLabel || entity.publishedDate) ? ` · ${esc(entity.dateLabel || formatDateHuman(entity.publishedDate))}` : ''}</span></div>
        <div id="sw-text-body" class="sw-v" style="font-size:13.5px;">${renderMarkdownSafe(displayBody, entity.title)}</div>
        ${entity.where ? `<div class="sw-note">${esc(entity.where)}</div>` : ''}
      </div>`
      if (entity.imagePrompt) {
        visitorBody += `<div class="sw-claim">
          <div class="sw-claim-head"><span class="sw-k">Image Prompt</span></div>
          <div class="sw-v">${esc(entity.imagePrompt)}</div>
        </div>`
      }
      visitorBody += readerHtml

      registrarBody += `<div class="sw-claim">
        <div class="sw-claim-head"><span class="sw-k">Record Entry</span>${badge(entity.status)}</div>
        <div class="sw-meta sw-hash">Author: ${esc(store.personName(entity.authorPersonId))} · Source: ${esc(entity.source?.label)}${entity.sha256 ? ` · sha256:${esc(entity.sha256.slice(0, 12))}` : ''}</div>
      </div>`
      registrarBody += renderCorrections(store, id, asOfDate)
    } else if (kind === 'ruling') {
      const standingTag = entity.standing === false ? 'Superseded Ruling' : 'Standing Ruling'
      visitorBody += `<div class="sw-claim">
        <div class="sw-claim-head"><span class="sw-k">${standingTag}${entity.date ? ` · ${esc(formatDateHuman(entity.date))}` : ''}</span></div>
        <div class="sw-v">${renderMarkdownSafe(entity.ruling ?? '', entity.title)}</div>
      </div>`
      for (const [label, value] of [['Steward',entity.stewardRuling], [store.raw.agent.name,entity.agentPosition]]) {
        if (value) visitorBody += `<div class="sw-claim"><div class="sw-claim-head">${esc(label)}</div><div class="sw-v">${esc(value)}</div></div>`
      }
      const earlier = earlierDecisions(store.raw.rulings ?? [], entity)
      for (const r of earlier) {
        visitorBody += `<section class="sw-claim" data-earlier-decision>
          <div class="sw-claim-head">Earlier decision${r.date ? ' · ' + esc(formatDateHuman(r.date)) : ''}</div>
          <button type="button" class="sw-link" data-kind="ruling" data-id="${esc(r.id)}">${esc(r.title)}</button>
          <div class="sw-v">${renderMarkdownSafe(r.ruling ?? '', r.title)}</div>
        </section>`
      }
      registrarBody += `<div class="sw-claim"><div class="sw-meta">By: ${esc(store.personName(entity.byPersonId))} · Source: ${esc(entity.source?.label)}</div></div>`
      registrarBody += renderCorrections(store, id, asOfDate)
    } else if (kind === 'person') {
      const pKind = fmtRole(entity.kind ?? entity.entityType ?? 'person')
      const rawRoles = Array.isArray(entity.roles) ? entity.roles : (entity.role ? [entity.role] : [])
      const pRoles = [...new Set(rawRoles.map(fmtRole).filter(Boolean))]
      const relMatch = (store.raw.relations ?? []).find((r) => r.id === entity.id || String(r.displayName ?? '').toLowerCase() === String(entity.name ?? '').toLowerCase())
      const pBio = relMatch?.publicBio || entity.note || ''
      const pQuote = relMatch?.agentNote || entity.agentNote || ''
      const pUrl = relMatch?.url || entity.url || ''
      const agentName = store.raw.agent?.name ?? labelsFor(store.raw).nameFallback
      if (pQuote) {
        visitorBody += `<blockquote class="sw-visitor-note sw-voice-quote">
          <div class="sw-k" style="margin-bottom:6px">In ${esc(agentName)}’s Voice${relMatch?.agentNoteDate ? ' · ' + esc(formatDateHuman(relMatch.agentNoteDate)) : ''}</div>
          <div style="font-style:italic">“${esc(pQuote)}”</div>
        </blockquote>`
      }
      visitorBody += `<div class="sw-claim"><div class="sw-claim-head"><span class="sw-k">${esc(pKind)}${entity.country ? ' · ' + esc(entity.country) : ''}</span></div>
        ${pRoles.length ? `<ul class="sw-list">${pRoles.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
        ${pBio ? `<div class="sw-note">${esc(pBio)}</div>` : ''}
        ${pUrl ? `<div class="sw-meta"><a href="${esc(pUrl)}" target="_blank" rel="noopener noreferrer">${esc(pUrl)} ↗</a></div>` : ''}</div>`
      const personWitness = matchWitnessForIds(store.raw.witness, 'relationshipIds', [entity.id, relMatch?.id])
      for (const w of store.raw.witness ?? []) {
        if (entity.witnessIds?.includes(w.id) && !personWitness.includes(w)) personWitness.push(w)
      }
      if (personWitness.length) visitorBody += renderWitnessList(personWitness, 'Press & Essays')
      if (entity.source?.label) registrarBody += `<div class="sw-claim"><div class="sw-meta">Source: ${esc(entity.source.label)}</div></div>`
    } else if (kind === 'exhibition') {
      const descText = unwrapDescription(entity.description)
      visitorBody += `<div class="sw-claim"><div class="sw-claim-head"><span class="sw-k">${esc(fmtRole(entity.role ?? 'exhibition'))}${entity.dates ? ` · ${esc(entity.dates)}` : ''}</span></div>
        <div class="sw-v">${esc(entity.venue ?? '')}${entity.city ? `, ${esc(entity.city)}` : ''}</div>
        ${entity.curator ? `<div class="sw-meta">Curated by ${esc(entity.curator)}</div>` : ''}
        ${descText ? `<p class="sw-note">${esc(descText)}</p>` : ''}</div>`
      if (Array.isArray(entity.onView) && entity.onView.length) {
        visitorBody += `<section class="sw-sec"><h3>On View</h3><ul class="sw-list">${entity.onView.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></section>`
      }
      const exWitness = matchWitnessForIds(store.raw.witness, 'exhibitionIds', [entity.id])
      if (exWitness.length) visitorBody += renderWitnessList(exWitness, 'Press & Critical Reception')
      const exTargetPlaceId = spatialItem?.targetPlaceId ?? store.raw.places.find((p) => p.exhibitionId === entity.id)?.id ?? null
      const exTargetPlace = exTargetPlaceId ? store.get('place', exTargetPlaceId) : null
      if (exTargetPlace) {
        visitorBody += `<div class="sw-reg-actions" style="margin-top:8px"><button id="sw-ex-enter-room" class="primary" data-place-id="${esc(exTargetPlace.id)}">Walk to Room: ${esc(exTargetPlace.title)} →</button></div>`
      }
      if (entity.source?.label) registrarBody += `<div class="sw-claim"><div class="sw-meta">Source: ${esc(entity.source.label)}</div></div>`
    } else if (kind === 'witness') {
      const metaParts = [entity.outlet, entity.author, entity.date ? formatDateHuman(entity.date) : ''].filter(Boolean)
      visitorBody += `<div class="sw-claim">
        <div class="sw-claim-head"><span class="sw-k">${esc(metaParts.join(' · ') || 'Press')}</span>${entity.kind ? `<span class="sw-badge st-stated">${esc(fmtRole(entity.kind))}</span>` : ''}</div>
        ${entity.summary ? `<div class="sw-v">${renderMarkdownSafe(entity.summary, entity.title)}</div>` : ''}
        ${entity.url ? `<div class="sw-reg-actions" style="margin-top:10px"><a href="${esc(entity.url)}" target="_blank" rel="noopener noreferrer" class="primary" style="display:inline-flex;align-items:center;padding:8px 12px;text-decoration:none;font:500 11px/1 var(--font-mono);text-transform:uppercase;letter-spacing:.06em;">Read Full Article ↗</a></div>` : ''}
      </div>`
    } else if (kind === 'forecastIssue') {
      const claims = Array.isArray(entity.claims) ? entity.claims : []
      visitorBody += `<div class="sw-claim">
        <div class="sw-claim-head"><span class="sw-k">Forecast Issue${entity.date ? ` · ${esc(formatDateHuman(entity.date))}` : ''}</span>${entity.status ? `<span class="sw-badge st-stated">${esc(fmtRole(entity.status))}</span>` : ''}</div>
        ${entity.dueDate ? `<div class="sw-meta">Due ${esc(formatDateHuman(entity.dueDate))}</div>` : ''}
        ${entity.summary ? `<div class="sw-v" style="margin-top:8px">${renderMarkdownSafe(entity.summary, entity.title)}</div>` : ''}
        ${claims.length ? `<ul class="sw-list" style="margin-top:10px">${claims.map((cl) => `<li>${esc(typeof cl === 'string' ? cl : (cl.text ?? cl.claim ?? cl.title ?? ''))}</li>`).join('')}</ul>` : ''}
        ${entity.url ? `<div class="sw-meta" style="margin-top:10px"><a href="${esc(entity.url)}" target="_blank" rel="noopener noreferrer">Open Issue ↗</a></div>` : ''}
      </div>`
    } else if (kind === 'body') {
      const bodyDates = entity.dates?.value ?? (typeof entity.dates === 'string' ? entity.dates : '')
      const bodyVenue = entity.venue?.value ?? (typeof entity.venue === 'string' ? entity.venue : '')
      const bodyDesc = unwrapDescription(entity.line) || unwrapDescription(entity.description) || unwrapDescription(entity.inventoryNote)
      const bodyWorks = (store.raw.works ?? []).filter((w) => w.bodyId === entity.id)
      const bodyWorkIds = new Set(bodyWorks.map((w) => w.id))
      const countText = bodyWorks.length
        ? `${bodyWorks.length} ${bodyWorks.length === 1 ? 'work' : 'works'}`
        : (entity.inventory || '')
      const bodyPlace = (store.raw.places ?? []).find(
        (p) => !p.unlisted && (p.id === `body-${entity.id}` || p.id === entity.id || (p.items ?? []).some((it) => bodyWorkIds.has(it.entityId))),
      ) ?? null

      visitorBody += `<div class="sw-claim">
        <div class="sw-claim-head"><span class="sw-k">${esc(['Body of Work', bodyDates, countText].filter(Boolean).join(' · '))}</span></div>
        ${bodyVenue ? `<div class="sw-v">${esc(bodyVenue)}</div>` : ''}
        ${bodyDesc ? `<p class="sw-note">${esc(bodyDesc)}</p>` : ''}
      </div>`

      if (bodyPlace) {
        visitorBody += `<div class="sw-reg-actions" style="margin-top:6px"><button type="button" id="sw-body-enter-room" class="primary" data-place-id="${esc(bodyPlace.id)}">Enter Room: ${esc(bodyPlace.title)} →</button></div>`
      }

      if (bodyWorks.length) {
        const workChips = bodyWorks.map((w) => `<button type="button" class="sw-thread-chip" data-kind="work" data-id="${esc(w.id)}">
          <span class="sw-trel">${esc(w.modality === 'film' || w.videoUrl ? 'Film' : (w.modality === 'audio' || w.audioUrl ? 'Audio' : 'Artwork'))}</span> ${esc(w.title)}
        </button>`).join('')
        visitorBody += `<section class="sw-sec"><h3>Works in Body (${bodyWorks.length})</h3><div class="sw-threads">${workChips}</div></section>`
      }

      if (entity.line?.source?.label) {
        registrarBody += claimRow('Curatorial Line', entity.line)
      }
      if (entity.inventoryNote?.value) {
        registrarBody += claimRow('Inventory Note', entity.inventoryNote)
      }
      registrarBody += renderCorrections(store, id, asOfDate)
    } else if (kind === 'correction') {
      visitorBody += renderCorrections(store, entity.targetId, asOfDate)
    }

    const placedRoomId = (kind === 'text' || kind === 'ruling') ? store.placementByEntity?.get(id)?.placeId : null
    const placedRoom = placedRoomId ? store.get('place', placedRoomId) : null
    if (placedRoom) {
      visitorBody += `<div class="sw-reg-actions" style="margin-top:6px"><button type="button" id="sw-entity-enter-room" data-place-id="${esc(placedRoom.id)}">Read in Room: ${esc(placedRoom.title)} →</button></div>`
    }

    visitorBody += `<div id="sw-lineage"></div>`
    registrarBody += renderClaimsOfRecord(store, id)
    registrarBody += renderThreads(store, kind, id)

    const epHtml = ep ? `<div class="sw-ep-bar ${ep.cls}"><strong>${esc(ep.text)}</strong><span>${esc(spatialItem.epistemicNote ?? '')}</span></div>` : ''
    const recordIdHtml = `<div class="sw-claim"><div class="sw-claim-head"><span class="sw-k">Record ID</span></div><div class="sw-v sw-hash">${esc(kind)}/${esc(id)}</div></div>`
    const registrarSection = `<details class="sw-registrar sw-depth-drawer">
      <summary>
        <span class="sw-depth-title">Catalogue Details &amp; Provenance</span>
        <span class="sw-depth-preview">Record ID · Citation &amp; Hashes</span>
      </summary>
      <div class="sw-registrar-body sw-depth-body">
        ${epHtml}
        ${recordIdHtml}
        ${registrarBody}
        <div class="sw-reg-actions">
          <button type="button" id="sw-copy-addr" title="Copy canonical @commit permalink">Copy Citation Link</button>
          <button type="button" id="sw-copy-citation" title="Copy formatted scholarly citation">Copy Citation</button>
          <button type="button" id="sw-open-flat" title="Open in Full Catalogue">Open in Catalogue</button>
        </div>
      </div>
    </details>`

    unloadMediaIn(el)
    el.innerHTML = `
      <header class="sw-insp-head">
        <div>
          <h2>${esc(title)}</h2>
          ${entity.subtitle && !/^(?:https?:\/\/|\/p\/)/i.test(String(entity.subtitle).trim()) ? `<div class="sw-sub">${esc(entity.subtitle)}</div>` : ''}
        </div>
        <div class="sw-insp-actions">
          ${navStack.length > 0 ? '<button type="button" id="sw-back-insp" aria-label="Back">← Back</button>' : ''}
          <button type="button" id="sw-close-insp" aria-label="Close">×</button>
        </div>
      </header>
      <div class="sw-insp-body">${visitorBody}${registrarSection}</div>
    `
    wireImageFallbacks(el)
    el.classList.add('open')
    const token = ++openToken
    const targetUrl = `${location.pathname}${location.search}#/${kind}/${id}`
    if (!fromPopstate && !fromBack && location.hash !== `#/${kind}/${id}`) {
      history.pushState({ inspector: { kind, id } }, '', targetUrl)
    } else if (!fromPopstate) {
      history.replaceState({ inspector: { kind, id } }, '', targetUrl)
    }

    el.querySelector('#sw-back-insp')?.addEventListener('click', () => goBack())
    el.querySelector('#sw-close-insp')?.addEventListener('click', () => close())
    el.querySelector('#sw-open-flat')?.addEventListener('click', () => onOpenFlat?.(kind, id))
    el.querySelector('#sw-copy-addr')?.addEventListener('click', (e) => {
      const link = buildCanonicalEntityUrl(kind, id, store)
      copyTextWithFeedback(link, e.currentTarget)
    })
    el.querySelector('#sw-copy-citation')?.addEventListener('click', (e) => {
      const link = buildCanonicalEntityUrl(kind, id, store)
      const citation = formatScholarlyCitation(entity, kind, store, link)
      copyTextWithFeedback(citation, e.currentTarget)
    })
    el.querySelector('#sw-live-encounter')?.addEventListener('click', (e) => {
      triggerLiveEncounter(e.currentTarget.dataset.liveUrl, e.currentTarget.dataset.liveLabel, store.raw)
    })
    el.querySelectorAll('[data-inspect-ex]').forEach((btn) => {
      btn.addEventListener('click', () => open('exhibition', btn.dataset.inspectEx))
    })
    el.querySelectorAll('[data-kind][data-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextKind = btn.dataset.kind
        const nextId = btn.dataset.id
        if (nextKind === 'place') {
          close()
          onNavigate?.('place', nextId)
          return
        }
        if (store.get(nextKind, nextId) && (!onNavigate || document.getElementById('cardview')?.classList.contains('open'))) {
          open(nextKind, nextId)
        } else if (onNavigate) {
          onNavigate(nextKind, nextId)
        } else {
          open(nextKind, nextId)
        }
      })
    })
    el.querySelector('#sw-ex-enter-room')?.addEventListener('click', (e) => {
      const pid = e.currentTarget?.dataset?.placeId
      if (pid) { close(); onNavigate?.('place', pid) }
    })
    el.querySelector('#sw-body-enter-room')?.addEventListener('click', (e) => {
      const pid = e.currentTarget?.dataset?.placeId
      if (pid) { close(); onNavigate?.('place', pid) }
    })
    el.querySelector('#sw-entity-enter-room')?.addEventListener('click', (e) => {
      const pid = e.currentTarget?.dataset?.placeId
      if (pid) { close(); onNavigate?.('place', pid) }
    })
    el.querySelectorAll('[data-reader-id]').forEach((btn) => {
      btn.addEventListener('click', () => open('text', btn.dataset.readerId, spatialItem))
    })

    // Lazy-load full text body when slim boot JSON only carried an excerpt
    const curAgentId = store.raw.agent?.id
    const agentQs = curAgentId ? `?agent=${encodeURIComponent(curAgentId)}` : ''
    if (kind === 'text' && !entity.fullText) {
      const cached = fullTextCache.get(id)
      if (cached) {
        const tb = el.querySelector('#sw-text-body')
        if (tb) tb.innerHTML = renderMarkdownSafe(cached, entity.title)
      } else {
        fetch(`./api/entity/text/${encodeURIComponent(id)}.json${agentQs}`, { cache: 'no-cache' })
          .then((r) => (r.ok ? r.json() : null))
          .then((doc) => {
            if (!doc?.entity?.fullText) return
            fullTextCache.set(id, doc.entity.fullText)
            if (token !== openToken) return
            const tb = el.querySelector('#sw-text-body')
            if (tb) tb.innerHTML = renderMarkdownSafe(doc.entity.fullText, entity.title)
          })
          .catch(() => {})
      }
    }

    // Lazy-load cross-modal lineage (manifesto image / prompt / X posts / animated motion videos)
    if (kind === 'text' || kind === 'work') {
      const renderLineage = (lin) => {
        if (!lin || token !== openToken) return
        const box = el.querySelector('#sw-lineage')
        if (!box) return
        const parts = []
        for (const d of lin.derivedFrom ?? []) {
          if (d.rel === 'manifesto-image' && entity.image) continue
          const isRec = (d.kind === 'text' || d.kind === 'work') && store.get(d.kind, d.id)
          const titleHtml = d.title
            ? (isRec
                ? `<div class="sw-v"><button type="button" class="sw-link" data-lineage-kind="${esc(d.kind)}" data-lineage-id="${esc(d.id)}"><strong>${esc(d.title)}</strong></button></div>`
                : `<div class="sw-v"><strong>${esc(d.title)}</strong></div>`)
            : ''
          parts.push(`<div class="sw-claim">
            <div class="sw-claim-head"><span class="sw-k">${esc(fmtRole(d.rel || 'Derived From'))}${d.date ? ` · ${esc(formatDateHuman(d.date))}` : ''}</span></div>
            ${titleHtml}
            ${d.imgUrl ? `<img src="${esc(d.imgUrl)}" alt="${esc(d.title ?? d.id)}" style="width:100%;max-height:180px;object-fit:contain;border-radius:4px;margin:6px 0" />` : ''}
            ${d.prompt ? `<div class="sw-v">${esc(d.prompt)}</div>` : ''}
          </div>`)
        }
        for (const m of lin.derivedInto ?? []) {
          const isRec = (m.kind === 'text' || m.kind === 'work') && store.get(m.kind, m.id)
          const relHeading = fmtRole(m.rel || (m.videoUrl ? 'Motion Study' : 'Connected Work'))
          const titleHtml = m.title
            ? (isRec
                ? `<div class="sw-v"><button type="button" class="sw-link" data-lineage-kind="${esc(m.kind)}" data-lineage-id="${esc(m.id)}"><strong>${esc(m.title)}</strong></button></div>`
                : `<div class="sw-v"><strong>${esc(m.title)}</strong></div>`)
            : ''
          parts.push(`<div class="sw-claim">
            <div class="sw-claim-head"><span class="sw-k">${esc(relHeading)}${m.date ? ` · ${esc(formatDateHuman(m.date))}` : ''}</span></div>
            ${titleHtml}
            ${m.videoUrl ? `<video controls playsinline preload="metadata" src="${esc(m.videoUrl)}" style="width:100%;max-height:220px;border-radius:4px;margin:6px 0"></video>` : ''}
            ${m.prompt ? `<div class="sw-v">${esc(m.prompt)}</div>` : ''}
          </div>`)
        }
        for (const xp of lin.siblingPosts ?? []) {
          parts.push(`<div class="sw-claim">
            <div class="sw-claim-head"><span class="sw-k">Published Dispatch${xp.date ? ` · ${esc(formatDateHuman(xp.date))}` : ''}</span>${xp.externalUrl ? `<a href="${esc(xp.externalUrl)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : ''}</div>
            <div class="sw-v">${esc(xp.text ?? '')}</div>
          </div>`)
        }
        if (parts.length) {
          box.innerHTML = `<section class="sw-sec"><h3>Connected Works &amp; Dispatches</h3>${parts.join('')}</section>`
          wireImageFallbacks(box)
          box.querySelectorAll('[data-lineage-kind][data-lineage-id]').forEach((b) => {
            b.addEventListener('click', () => open(b.dataset.lineageKind, b.dataset.lineageId))
          })
        }
      }
      const cacheKey = `${curAgentId || 'default'}:${id}`
      if (lineageCache.has(cacheKey)) {
        renderLineage(lineageCache.get(cacheKey))
      } else {
        fetch(`./api/lineage/${encodeURIComponent(id)}.json${agentQs}`, { cache: 'no-cache' })
          .then((r) => (r.ok ? r.json() : null))
          .then((lin) => {
            if (!lin) return
            lineageCache.set(cacheKey, lin)
            renderLineage(lin)
          })
          .catch(() => {})
      }
    }
  }

  function openRelationship(pav, { fromBack = false } = {}) {
    const store = getStore()
    if (!store || !pav) return
    if (el.classList.contains('open')) {
      if (!fromBack && currentEntry) {
        const isSame = currentEntry.type === 'relationship' && currentEntry.pav?.id === pav.id
        if (!isSame) navStack.push(currentEntry)
      }
    } else {
      navStack.length = 0
    }
    currentEntry = { type: 'relationship', pav }
    openToken++
    const rawRoles = Array.isArray(pav.roles) ? pav.roles : (pav.subtitle ? pav.subtitle.split(' · ') : [])
    const roles = [...new Set(rawRoles.map(fmtRole).filter(Boolean))]
    const exIds = Array.isArray(pav.exhibitionIds) ? pav.exhibitionIds : []
    const workIds = Array.isArray(pav.workIds) ? pav.workIds : []
    const linkedEx = exIds.map((eid) => store.get('exhibition', eid)).filter(Boolean)
    const linkedWorks = workIds.map((wid) => store.get('work', wid)).filter(Boolean)
    const targetRoom = pav.targetPlaceId ? store.get('place', pav.targetPlaceId) : null
    const agentName = store.raw.agent?.name ?? labelsFor(store.raw).nameFallback

    const relIds = [pav.relationId, pav.personId, pav.id].filter(Boolean)
    const relMatch = (store.raw.relations ?? []).find((r) => relIds.includes(r.id) || String(r.displayName ?? '').toLowerCase() === String(pav.title ?? '').toLowerCase())
    const agentNote = pav.agentNote || relMatch?.agentNote || ''
    const agentNoteDate = pav.agentNoteDate || relMatch?.agentNoteDate || ''

    const matchedWitness = matchWitnessForIds(
      store.raw.witness,
      'relationshipIds',
      [...relIds, relMatch?.id],
    )

    let body = ''
    if (agentNote) {
      body += `<blockquote class="sw-visitor-note sw-voice-quote">
        <div class="sw-k" style="margin-bottom:6px">In ${esc(agentName)}’s Voice${agentNoteDate ? ' · ' + esc(formatDateHuman(agentNoteDate)) : ''}</div>
        <div style="font-style:italic">“${esc(agentNote)}”</div>
      </blockquote>`
    }
    body += `<div class="sw-claim">
      <div class="sw-claim-head"><span class="sw-k">${esc(fmtRole(pav.relationEntityType ?? 'relationship'))}${pav.badge ? ' · ' + esc(pav.badge) : ''}</span></div>
      ${roles.length ? `<ul class="sw-list">${roles.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
      ${pav.publicBio ? `<div class="sw-note">${esc(pav.publicBio)}</div>` : (pav.roomLabel ? `<div class="sw-note">${esc(pav.roomLabel)}</div>` : '')}
      ${pav.href ? `<div class="sw-meta"><a href="${esc(pav.href)}" target="_blank" rel="noopener noreferrer">${esc(pav.href)} ↗</a></div>` : ''}
    </div>`

    if (linkedWorks.length) {
      body += `<section class="sw-sec"><h3>Connected Works (${linkedWorks.length})</h3><div class="sw-threads">${linkedWorks.slice(0, 14).map((w) => `<button type="button" class="sw-thread-chip" data-rel-kind="work" data-rel-id="${esc(w.id)}"><span class="sw-trel">${esc(w.modality === 'film' || w.videoUrl ? 'Film' : (w.modality === 'audio' || w.audioUrl ? 'Audio' : 'Artwork'))}</span>${esc(w.title)}</button>`).join('')}</div></section>`
    }
    if (linkedEx.length) {
      body += `<section class="sw-sec"><h3>Connected Exhibitions (${linkedEx.length})</h3><div class="sw-threads">${linkedEx.map((ex) => `<button type="button" class="sw-thread-chip" data-rel-kind="exhibition" data-rel-id="${esc(ex.id)}"><span class="sw-trel">${esc(ex.dates ?? fmtRole(ex.role ?? 'exhibition'))}</span>${esc(ex.title)}</button>`).join('')}</div></section>`
    }
    if (matchedWitness.length) {
      body += renderWitnessList(matchedWitness, 'Press & Essays')
    }
    if (targetRoom) {
      body += `<div class="sw-reg-actions" style="margin-top:12px"><button type="button" id="sw-rel-enter-room" class="primary">Enter Related Room: ${esc(targetRoom.title)} →</button></div>`
    }

    unloadMediaIn(el)
    el.innerHTML = `
      <header class="sw-insp-head">
        <div>
          <h2>${esc(pav.title)}</h2>
          ${pav.countLabel ? `<div class="sw-sub">${esc(pav.countLabel)}</div>` : ''}
        </div>
        <div class="sw-insp-actions">
          ${navStack.length > 0 ? '<button type="button" id="sw-back-insp" aria-label="Back">← Back</button>' : ''}
          <button type="button" id="sw-close-insp" aria-label="Close">×</button>
        </div>
      </header>
      <div class="sw-insp-body">${body}</div>`
    wireImageFallbacks(el)
    el.classList.add('open')
    el.querySelector('#sw-back-insp')?.addEventListener('click', () => goBack())
    el.querySelector('#sw-close-insp')?.addEventListener('click', () => close())
    el.querySelectorAll('[data-rel-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.relKind, tid = btn.dataset.relId
        if (k === 'work' && onNavigate && !document.getElementById('cardview')?.classList.contains('open')) {
          onNavigate('work', tid)
        } else {
          open(k, tid)
        }
      })
    })
    el.querySelector('#sw-rel-enter-room')?.addEventListener('click', () => {
      if (targetRoom) { close(); onNavigate?.('place', targetRoom.id) }
    })
  }

  function close() {
    const wasOpen = el.classList.contains('open')
    unloadMediaIn(el)
    el.classList.remove('open')
    navStack.length = 0
    currentEntry = null
    if (wasOpen) {
      if (typeof location !== 'undefined' && /^#\/(?:work|text|ruling|person|exhibition|correction|body|witness|forecastIssue)\b/i.test(location.hash)) {
        try { history.replaceState(null, '', `${location.pathname}${location.search}`) } catch {}
      }
      onClose?.()
    }
  }
  return { open, openRelationship, close, isOpen: () => el.classList.contains('open') }
}
