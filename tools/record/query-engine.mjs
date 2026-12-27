import { readRelease } from './release.mjs'
// Spatial Record Query Engine & Git-HEAD Cache Facade for Layer 3 Spatial Pack.
// Exposes `createSpatialRecordSource`, JSON-LD `getEntity`, `getLineage`, `search`,
// `getWalkManifest`, `getDiff`, `validateLayoutProposal`, and reusable monograph helpers.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { keptFor } from '../../record/telling.mjs'
import { validateRecord } from '../../record/validate.mjs'
import { createMediaResolver } from '../media-resolver.mjs'
import { createGenerationsIndex } from '../generations-index.mjs'
import { readJsonlSafe, readJsonSafe, slugify } from './normalizers.mjs'
import * as privacyFence from './privacy-fence.mjs'
import {
  buildEmbargoedVenuePatterns,
  hasValidHybridConsent,
  isCrossingOrExcludedWork,
  isEmbargoedExhibition,
  loadPrivacyPatterns,
  PRIVATE_SCOPE_RE,
  scrubPublishedText,
  scrubStreetAddress,
  scrubText,
  stripPrices,
} from './privacy-fence.mjs'
import { loadGitAgentRecord, readGitHead } from './universal-compiler.mjs'
import { buildLlmsTxt, buildRoomView, ROOM_VIEW_SCHEMA_VERSION } from '../room-view.mjs'
import { practicePlaceForText, textsForPlace } from '../../src/text-rooms.js'

const SAFE_GIT_REF_RE = /^(?:HEAD(?:~\d{1,3})?|[a-f0-9]{4,40})$/i
const HEX_SHA_RE = /^[a-f0-9]{7,40}$/i
const SHA256_EXTRACT_RE = /\/media\/(?:sha256|cas)\/([a-f0-9]{64})/i
const PUBLIC_DIFF_PATHS = ['agent.json', 'practice.json', 'self/page.md', 'works/works.jsonl', 'spatial']
export const SPATIAL_PACK_VERSION = '1.4.0'

const SEARCH_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'by', 'can', 'could', 'did', 'do', 'does',
  'find', 'for', 'from', 'give', 'had', 'has', 'have', 'her', 'his', 'how', 'i', 'if', 'in',
  'into', 'is', 'it', 'its', 'list', 'me', 'my', 'of', 'on', 'onto', 'or', 'our', 'say', 'says',
  'she', 'show', 'so', 'tell', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
  'they', 'this', 'those', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'whether',
  'which', 'who', 'whom', 'whose', 'why', 'will', 'with', 'would', 'you', 'your',
])

export function stemSearchToken(raw) {
  let w = String(raw ?? '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (w.length < 4 || !/^[a-z]+$/.test(w)) return w
  if (w.endsWith('ies') && w.length >= 5) return w.slice(0, -3)
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) {
    w = w.slice(0, -1)
  }
  if (w.length < 4) return w
  if (w.endsWith('ing') && w.length >= 6) return w.slice(0, -3)
  if ((w.endsWith('ire') || w.endsWith('iry')) && w.length >= 6) return w.slice(0, -1)
  if (w.endsWith('ed') && w.length >= 5) return w.slice(0, -2)
  if (w.endsWith('es') && w.length >= 5 && /(?:ches|shes|xes|zes|ses)$/.test(w)) return w.slice(0, -2)
  if (w.endsWith('y') && w.length >= 6) return w.slice(0, -1)
  return w
}

export function tokenizeNaturalQuery(rawQuery) {
  const phrase = String(rawQuery ?? '').trim().toLowerCase()
  if (!phrase) return { phrase: '', tokens: [], snippetAnchor: '' }
  const rawParts = phrase
    .split(/[\s/?!;()"'[\]{}<>]+/)
    .map((p) => p.replace(/^[.,:]+|[.,:]+$/g, '').trim())
    .filter(Boolean)
  const buildEntry = (tok) => {
    const noPrefix = tok.replace(/^[$€£¥#]+/, '')
    const digitsNorm = noPrefix.replace(/(\d),(\d)/g, '$1$2')
    const alphaCore = digitsNorm.replace(/[^a-z0-9]/g, '')
    const stem = stemSearchToken(noPrefix)
    return {
      raw: tok,
      clean: digitsNorm || tok,
      alpha: alphaCore,
      stem: stem && stem.length >= 3 ? stem : '',
    }
  }
  const allTokens = rawParts.map(buildEntry).filter((e) => e.raw.length > 0)
  const contentTokens = allTokens.filter((e) => {
    const check = e.alpha || e.clean
    return !SEARCH_STOPWORDS.has(check)
  })
  const tokens = contentTokens.length > 0 ? contentTokens : allTokens
  return {
    phrase,
    tokens,
    snippetAnchor: tokens[0]?.stem || tokens[0]?.clean || tokens[0]?.raw || '',
  }
}

export function matchNaturalQuery(title, hay, parsed) {
  const tokens = parsed?.tokens ?? []
  if (!tokens.length) return { matched: true, score: 1, snippetNeedle: '' }
  const lowTitle = String(title ?? '').toLowerCase()
  const lowHay = `${lowTitle} ${String(hay ?? '').toLowerCase()}`
  const normHay = lowHay.replace(/(\d),(\d)/g, '$1$2')
  const normTitle = lowTitle.replace(/(\d),(\d)/g, '$1$2')

  let exactHits = 0
  let stemHits = 0
  let score = 1
  let firstMatchedNeedle = ''

  for (const tok of tokens) {
    const exactInTitle = lowTitle.includes(tok.raw) || (tok.clean && normTitle.includes(tok.clean))
    const exactInHay = exactInTitle || lowHay.includes(tok.raw) || (tok.clean && normHay.includes(tok.clean))
    if (exactInHay) {
      exactHits++
      score += exactInTitle ? 6 : 2.2
      if (lowTitle.startsWith(tok.raw) || (tok.clean && normTitle.startsWith(tok.clean))) score += 3
      if (!firstMatchedNeedle) firstMatchedNeedle = lowHay.includes(tok.raw) ? tok.raw : tok.clean
      continue
    }
    const stemInTitle = Boolean(tok.stem && lowTitle.includes(tok.stem))
    const stemInHay = stemInTitle || Boolean(tok.stem && lowHay.includes(tok.stem))
    if (stemInHay) {
      stemHits++
      score += stemInTitle ? 4 : 1.4
      if (!firstMatchedNeedle) firstMatchedNeedle = tok.stem
    }
  }

  const totalMatched = exactHits + stemHits
  const minRequired = tokens.length <= 2
    ? tokens.length
    : Math.max(2, Math.ceil(tokens.length * 0.6))
  if (totalMatched < minRequired) {
    return { matched: false, score: 0, snippetNeedle: '' }
  }
  if (totalMatched === tokens.length) score += 8
  if (exactHits === tokens.length) score += 6
  if (parsed.phrase && lowTitle === parsed.phrase) score += 12
  else if (parsed.phrase && tokens.length >= 2 && lowHay.includes(parsed.phrase)) score += 8

  return {
    matched: true,
    score: score + (lowHay.length > 0 ? 0.5 : 0),
    snippetNeedle: firstMatchedNeedle || parsed.snippetAnchor,
  }
}

function formatCommitPin(commit) {
  const s = String(commit ?? '').trim()
  if (HEX_SHA_RE.test(s)) return s.slice(0, 7)
  return s || 'uncommitted'
}

function siteOriginFor(rec, publicOrigin = '') {
  const explicit = typeof publicOrigin === 'string' ? publicOrigin.trim() : ''
  if (/^https?:\/\//i.test(explicit)) return explicit.replace(/\/+$/, '')
  if (rec?.agent && Object.prototype.hasOwnProperty.call(rec.agent, 'citationBaseUrl')) {
    const cit = typeof rec.agent.citationBaseUrl === 'string' ? rec.agent.citationBaseUrl.trim() : ''
    return /^https?:\/\//i.test(cit) ? cit.replace(/\/+$/, '') : ''
  }
  const raw = typeof rec?.agent?.site === 'string' ? rec.agent.site.trim() : ''
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : ''
}

function agentSchemaType(rec) {
  const raw = typeof rec?.agent?.entityType === 'string' ? rec.agent.entityType.trim() : ''
  if (!raw) return 'Person'
  const low = raw.toLowerCase()
  if (low === 'autonomousagent' || low === 'autonomous-agent' || low === 'agent') return 'AutonomousAgent'
  if (low === 'softwareagent' || low === 'software-agent') return 'SoftwareAgent'
  if (low === 'collective') return 'Collective'
  if (low === 'organization' || low === 'institution') return 'Organization'
  if (low === 'person') return 'Person'
  return raw
}

function isoDurationFromSec(sec) {
  const n = Number(sec)
  if (!Number.isFinite(n) || n <= 0) return null
  const rounded = Math.round(n)
  const h = Math.floor(rounded / 3600)
  const m = Math.floor((rounded % 3600) / 60)
  const s = rounded % 60
  let out = 'PT'
  if (h > 0) out += `${h}H`
  if (m > 0) out += `${m}M`
  if (s > 0 || out === 'PT') out += `${s}S`
  return out
}

function normalizeForEmbargoFallback(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
}

function matchesEmbargo(text, patterns) {
  if (!patterns || patterns.length === 0 || typeof text !== 'string' || !text) return false
  if (typeof privacyFence.matchesEmbargoPatterns === 'function') {
    return privacyFence.matchesEmbargoPatterns(text, patterns)
  }
  const norm = normalizeForEmbargoFallback(text)
  const asciiFolded = norm.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  for (const re of patterns) {
    if (!(re instanceof RegExp)) continue
    re.lastIndex = 0
    if (re.test(norm)) return true
    re.lastIndex = 0
    if (asciiFolded !== norm && re.test(asciiFolded)) return true
  }
  return false
}

function objectMatchesEmbargo(obj, patterns) {
  if (!patterns || patterns.length === 0 || !obj) return false
  if (typeof privacyFence.objectMatchesEmbargoPatterns === 'function') {
    return privacyFence.objectMatchesEmbargoPatterns(obj, patterns)
  }
  const visit = (val) => {
    if (typeof val === 'string') return matchesEmbargo(val, patterns)
    if (Array.isArray(val)) return val.some(visit)
    if (val && typeof val === 'object') return Object.values(val).some(visit)
    return false
  }
  return visit(obj)
}

function findRulingByIdOrRef(rulings, rawId) {
  const q = String(rawId ?? '').trim()
  if (!q) return null
  const qLow = q.toLowerCase()
  const qSlug = slugify(q, '')
  const qStripped = qSlug.replace(/^ruling-/, '')
  return (rulings ?? []).find((r) => {
    const rId = String(r.id ?? '').trim()
    const rRef = String(r.ref ?? '').trim()
    const rIdSlug = slugify(rId, '')
    const rRefSlug = slugify(rRef, '')
    const rRulingRefSlug = rRefSlug ? `ruling-${rRefSlug}` : ''
    return (
      rId === q ||
      rId.toLowerCase() === qLow ||
      rIdSlug === qSlug ||
      (rRef && (rRef.toLowerCase() === qLow || rRefSlug === qSlug)) ||
      (rRulingRefSlug && rRulingRefSlug === qSlug) ||
      (qStripped && (rIdSlug === `ruling-${qStripped}` || rRefSlug === qStripped))
    )
  }) ?? null
}

function findPersonByIdOrRel(people, rawId) {
  const q = String(rawId ?? '').trim()
  if (!q) return null
  const qSlug = slugify(q, '')
  const qStripped = slugify(q.replace(/^rel-/i, ''), '')
  return (people ?? []).find((p) => {
    const pId = String(p.id ?? '').trim()
    const pRel = String(p.relationId ?? '').trim()
    return (
      pId === q ||
      pRel === q ||
      pId === qSlug ||
      pRel === qSlug ||
      (qStripped && (pId === qStripped || slugify(pRel.replace(/^rel-/i, ''), '') === qStripped))
    )
  }) ?? null
}

function findRelationByIdOrPerson(relations, rawId) {
  const q = String(rawId ?? '').trim()
  if (!q) return null
  const qSlug = slugify(q, '')
  const qStripped = slugify(q.replace(/^rel-/i, ''), '')
  return (relations ?? []).find((r) => {
    const rId = String(r.id ?? '').trim()
    const rPerson = String(r.personId ?? '').trim()
    return (
      rId === q ||
      rPerson === q ||
      rId === qSlug ||
      rPerson === qSlug ||
      (qStripped && (slugify(rId.replace(/^rel-/i, ''), '') === qStripped || rPerson === qStripped))
    )
  }) ?? null
}

export function findPlacement(rec, kind, id) {
  for (const p of rec?.places ?? []) {
    if ((p.items ?? []).some((it) => it.entityKind === kind && it.entityId === id)) {
      return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
    if (kind === 'text' && p.kind === 'practice-hall') {
      const t = (rec.texts ?? []).find((x) => x.id === id)
      if (t && t.kind !== 'self-canon' && practicePlaceForText(rec, t)?.id === p.id) {
        return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
      }
    }
    if (kind === 'text' && p.kind === 'reading-room') {
      const t = (rec.texts ?? []).find((x) => x.id === id)
      if (t && t.kind === 'self-canon') return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
    if (kind === 'ruling' && p.kind === 'reading-room') {
      const r = (rec.rulings ?? []).find((x) => x.id === id)
      if (r) return { placeId: p.id, roomSlug: slugify(p.title, p.id), roomTitle: p.title }
    }
  }
  return null
}

function findClaimById(claims, rawId) {
  const q = String(rawId ?? '').trim()
  if (!q) return null
  const qLow = q.toLowerCase()
  const qSlug = slugify(q, '')
  const qStripped = qSlug.replace(/^claim-/, '')
  return (claims ?? []).find((c) => {
    const cId = String(c.id ?? '').trim()
    const cSlug = slugify(cId, '')
    return (
      cId === q ||
      cId.toLowerCase() === qLow ||
      (cSlug && cSlug === qSlug) ||
      (qStripped && (cSlug === qStripped || cSlug === `claim-${qStripped}`))
    )
  }) ?? null
}

export function buildRecordEntityJsonLd(built, kind, id, { publicOrigin = '' } = {}) {
  const rec = built?.rec
  if (!rec) return null
  const commit = built?.sourceInfo?.gitHead ?? 'local'
  const shortCommit = formatCommitPin(commit)
  const siteBase = siteOriginFor(rec, publicOrigin)
  const allClaims = rec.claimsGraph?.claims ?? []
  const tableMap = {
    work: rec.works ?? [],
    text: rec.texts ?? [],
    ruling: rec.rulings ?? [],
    claim: allClaims,
    person: rec.people ?? [],
    relation: rec.relations ?? [],
    witness: rec.witness ?? [],
    'forecast-issue': rec.forecastIssues ?? [],
    exhibition: rec.exhibitions ?? [],
    place: rec.places ?? [],
    body: rec.bodies ?? [],
    correction: rec.corrections ?? [],
  }
  let found = null
  if (kind === 'ruling') {
    found = findRulingByIdOrRef(rec.rulings, id)
  } else if (kind === 'claim') {
    found = findClaimById(allClaims, id)
  } else if (kind === 'person') {
    found = findPersonByIdOrRel(rec.people, id)
  } else if (kind === 'relation') {
    found = findRelationByIdOrPerson(rec.relations, id)
  } else {
    found = tableMap[kind]?.find((x) => x.id === id) ?? null
  }
  if (!found) return null

  const canonicalId = found.id
  const rawFullText = kind === 'text' ? (built.fullTextById?.get(canonicalId) ?? found.excerpt) : undefined
  const fullText = rawFullText !== undefined ? scrubStreetAddress(String(rawFullText)) : undefined
  const placement = findPlacement(rec, kind, canonicalId)

  const schemaType = kind === 'work'
    ? ((found.modality === 'film' || found.videoUrl)
        ? 'VideoObject'
        : (found.modality === 'audio' || found.audioUrl)
          ? 'AudioObject'
          : 'VisualArtwork')
    : kind === 'text'
      ? 'Article'
      : kind === 'person'
        ? (found.id === rec.agent?.id
            ? agentSchemaType(rec)
            : (found.entityType === 'institution' ? 'Organization' : 'Person'))
        : kind === 'relation'
          ? (found.entityType === 'institution' ? 'Organization' : 'Person')
          : kind === 'exhibition'
            ? 'ExhibitionEvent'
            : kind === 'ruling'
              ? 'DigitalDocument'
              : kind === 'claim'
                ? 'Claim'
                : kind === 'correction'
                  ? 'CorrectionComment'
                  : kind === 'place'
                    ? 'Room'
                    : kind === 'body'
                      ? 'Collection'
                      : 'Thing'

  const fragmentId = `#/${kind}/${canonicalId}`
  const atId = siteBase ? `${siteBase}/${fragmentId}` : fragmentId
  const permalink = `${fragmentId}@${shortCommit}`
  const absoluteUrl = siteBase ? `${siteBase}/${permalink}` : undefined
  const resolveAssetUrl = (u) => {
    if (!u || typeof u !== 'string') return undefined
    if (/^https?:\/\//i.test(u)) return u
    if (siteBase) return `${siteBase}/${u.replace(/^\.?\//, '')}`
    return u
  }

  const topLevelProps = {
    name: kind === 'claim'
      ? `${found.entity ?? rec.agent?.id ?? 'record'} · ${found.predicate ?? 'claim'}`
      : (found.title ?? found.name ?? found.displayName ?? canonicalId),
  }
  if (kind === 'work') {
    const agentCreator = rec.agent?.name
      ? {
          '@type': agentSchemaType(rec),
          name: rec.agent.name,
          ...(siteBase && rec.agent.id ? { '@id': `${siteBase}/#/person/${rec.agent.id}` } : {}),
        }
      : null
    const coCreators = []
    const contributorNodes = []
    for (const c of found.provenance?.contributors ?? []) {
      if (!c?.personId || c.personId === rec.agent?.id) continue
      const p = findPersonByIdOrRel(rec.people, c.personId)
      const pType = p?.entityType === 'institution' ? 'Organization' : 'Person'
      const pName = p?.name ?? c.personId
      const pId = p?.id ?? c.personId
      const pAtId = siteBase ? `${siteBase}/#/person/${pId}` : undefined
      contributorNodes.push({
        '@type': pType,
        name: pName,
        ...(c.role ? { roleName: c.role } : {}),
        ...(pAtId ? { '@id': pAtId } : {}),
      })
      if (c.coCreator === true || /\bco-creator\b/i.test(String(c.role ?? ''))) {
        coCreators.push({
          '@type': pType,
          name: pName,
          ...(pAtId ? { '@id': pAtId } : {}),
        })
      }
    }
    if (agentCreator) {
      topLevelProps.creator = coCreators.length > 0 ? [agentCreator, ...coCreators] : agentCreator
    }
    if (contributorNodes.length > 0) {
      topLevelProps.contributor = contributorNodes
    }
    if (found.creditText) {
      topLevelProps.creditText = found.creditText
    }
    if (found.created?.status === 'checked' && found.created.date) {
      topLevelProps.dateCreated = found.created.date
      if (found.dateKind === 'selected' || found.dateKind === 'closed' || found.selection?.closedAt) {
        topLevelProps.datePublished = found.selection?.closedAt ?? found.created.date
      }
    }
    if (found.selection) {
      topLevelProps.selection = found.selection
    }
    if (schemaType === 'VisualArtwork' && found.medium?.value) topLevelProps.artMedium = found.medium.value
    if (found.note?.value ?? found.subtitle) topLevelProps.description = found.note?.value ?? found.subtitle
    if (found.image) topLevelProps.image = resolveAssetUrl(found.image)
    if (found.wallImage ?? found.image) topLevelProps.thumbnailUrl = resolveAssetUrl(found.wallImage ?? found.image)
    if (found.videoUrl ?? found.audioUrl) topLevelProps.contentUrl = resolveAssetUrl(found.videoUrl ?? found.audioUrl)
    const isoDur = isoDurationFromSec(found.durationSec)
    if (isoDur) topLevelProps.duration = isoDur
    if (found.transcript ?? found.spokenLine) topLevelProps.transcript = found.transcript ?? found.spokenLine
    if (found.mediaPointer?.pointer) topLevelProps.identifier = found.mediaPointer.pointer
  } else if (kind === 'text') {
    topLevelProps.headline = found.title
    if (rec.agent?.name) topLevelProps.author = { '@type': agentSchemaType(rec), name: rec.agent.name }
    if (found.publishedDate) topLevelProps.datePublished = found.publishedDate
    if (fullText !== undefined) topLevelProps.articleBody = fullText
    if (found.image) topLevelProps.image = resolveAssetUrl(found.image)
  } else if (kind === 'exhibition') {
    if (found.opens) topLevelProps.startDate = found.opens
    if (found.closes) topLevelProps.endDate = found.closes
    if (found.venue) {
      topLevelProps.location = {
        '@type': 'Place',
        name: found.venue,
        ...(found.city
          ? {
              address: {
                '@type': 'PostalAddress',
                addressLocality: found.city,
                ...(found.country ? { addressCountry: found.country } : {}),
              },
            }
          : {}),
      }
    }
    if (found.description) topLevelProps.description = found.description
  } else if (kind === 'person' || kind === 'relation') {
    if (found.publicBio ?? found.agentNote) topLevelProps.description = found.publicBio ?? found.agentNote
    if (found.role ?? found.roles?.[0]) topLevelProps.jobTitle = found.role ?? found.roles[0]
    if (found.url) topLevelProps.sameAs = found.url
  } else if (kind === 'ruling') {
    topLevelProps.additionalType = 'https://spiritprotocol.io/schema/Ruling'
    if (found.date) topLevelProps.datePublished = found.date
    if (found.ruling) topLevelProps.text = found.ruling
    if (found.ref ?? found.id) topLevelProps.identifier = found.ref ?? found.id
    if (found.byPersonId || found.decidedBy) {
      const decider = findPersonByIdOrRel(rec.people, found.byPersonId ?? found.decidedBy)
      topLevelProps.author = {
        '@type': 'Person',
        name: decider?.name ?? found.overruledBy ?? found.decidedBy ?? rec.agent?.name ?? canonicalId,
      }
    }
  } else if (kind === 'claim') {
    if (found.recorded_at) topLevelProps.datePublished = found.recorded_at
    if (found.valueText) {
      topLevelProps.text = found.valueText
      topLevelProps.claimReviewed = found.valueText
    }
    topLevelProps.identifier = canonicalId
    if (found.status) topLevelProps.creativeWorkStatus = found.status
    if (found.sources?.[0]) topLevelProps.isBasedOn = found.sources[0]
    if (found.stated_by) {
      topLevelProps.author = {
        '@type': 'Person',
        name: found.stated_by === 'self' ? (rec.agent?.name ?? 'self') : found.stated_by,
      }
    }
  }

  const sanitizedEntity = kind === 'text'
    ? {
        ...found,
        ...(typeof found.excerpt === 'string' ? { excerpt: scrubStreetAddress(found.excerpt) } : {}),
        ...(fullText !== undefined ? { fullText } : {}),
      }
    : found

  return {
    '@context': 'https://schema.org',
    '@type': schemaType,
    '@id': atId,
    ...topLevelProps,
    commit,
    permalink,
    ...(absoluteUrl ? { url: absoluteUrl } : {}),
    kind,
    ...(placement ? { placement } : {}),
    entity: sanitizedEntity,
  }
}

export function buildRecordLineage(rec, id, baseLineage = null, { publicOrigin = '' } = {}) {
  const base = baseLineage ?? { id, derivedFrom: [], derivedInto: [], siblingPosts: [] }
  const siteBase = siteOriginFor(rec, publicOrigin)
  const resolveMediaUrl = (rawUrl, sha) => {
    const fallback = `./media/sha256/${sha}`
    const u = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : fallback
    if (/^https?:\/\//i.test(u)) return u
    if (siteBase) return `${siteBase}/${u.replace(/^\.?\//, '')}`
    return u
  }
  const recordLinks = []
  const seenLink = new Set()
  const pushLink = (link) => {
    if (!link?.kind || !link?.id) return
    const key = `${link.kind}:${link.id}:${link.rel ?? ''}`
    if (seenLink.has(key)) return
    seenLink.add(key)
    recordLinks.push(link)
  }

  const addMediaLinksFromObj = (obj) => {
    const pointers = [
      ...(Array.isArray(obj?.assets) ? obj.assets : []),
      ...(obj?.mediaPointer ? [obj.mediaPointer] : []),
      ...(obj?.counterpartMediaPointer ? [obj.counterpartMediaPointer] : []),
      ...(obj?.videoMediaPointer ? [obj.videoMediaPointer] : []),
      ...(obj?.audioMediaPointer ? [obj.audioMediaPointer] : []),
      ...(Array.isArray(obj?.media) ? obj.media : []),
    ]
    const seenSha = new Set()
    for (const a of pointers) {
      const sha = String(a?.sha256 ?? '').trim().toLowerCase()
      if (!sha || seenSha.has(sha)) continue
      seenSha.add(sha)
      pushLink({
        kind: 'media',
        id: `sha256:${sha}`,
        sha256: sha,
        pointer: `sha256:${sha}`,
        rel: a.role ? `media-${a.role}` : 'media-asset',
        ...(a.role ? { role: a.role } : {}),
        ...(a.mime ? { mime: a.mime } : {}),
        url: resolveMediaUrl(a.url, sha),
      })
    }
    if (typeof obj?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(obj.sha256) && !seenSha.has(obj.sha256.toLowerCase())) {
      const sha = obj.sha256.toLowerCase()
      pushLink({
        kind: 'media',
        id: `sha256:${sha}`,
        sha256: sha,
        pointer: `sha256:${sha}`,
        rel: 'content-digest',
        url: resolveMediaUrl('', sha),
      })
    }
  }

  if (rec) {
    const work = (rec.works ?? []).find((w) => w.id === id)
    if (work) {
      const body = (rec.bodies ?? []).find((b) => b.id === work.bodyId)
      if (body) pushLink({ kind: 'body', id: body.id, rel: 'part-of-body', title: body.name })
      const pl = findPlacement(rec, 'work', work.id)
      if (pl) pushLink({ kind: 'place', id: pl.placeId, rel: 'hung-in-room', title: pl.roomTitle, roomSlug: pl.roomSlug })
      for (const s of work.showings ?? []) {
        const ex = (rec.exhibitions ?? []).find((e) => e.id === s.exhibitionId)
        if (ex) pushLink({ kind: 'exhibition', id: ex.id, rel: 'shown-at', title: ex.title, date: ex.dates })
      }
      for (const exId of work.exhibitions ?? []) {
        const ex = (rec.exhibitions ?? []).find((e) => e.id === exId)
        if (ex) pushLink({ kind: 'exhibition', id: ex.id, rel: 'shown-at', title: ex.title, date: ex.dates })
      }
      // Collaborators / people from provenance.contributors, work.relations, and rec.relations[].works
      for (const c of work.provenance?.contributors ?? []) {
        if (!c?.personId || c.personId === rec.agent?.id) continue
        const p = findPersonByIdOrRel(rec.people, c.personId)
        if (p) {
          pushLink({
            kind: 'person',
            id: p.id,
            ...(p.relationId ? { relationId: p.relationId } : {}),
            rel: 'collaborator',
            role: c.role ?? p.roles?.[0] ?? 'Collaborator',
            title: p.name,
          })
        }
      }
      for (const relRef of work.relations ?? []) {
        const p = findPersonByIdOrRel(rec.people, relRef)
        if (p && p.id !== rec.agent?.id) {
          pushLink({
            kind: 'person',
            id: p.id,
            ...(p.relationId ? { relationId: p.relationId } : {}),
            rel: 'collaborator',
            role: p.roles?.[0] ?? 'Collaborator',
            title: p.name,
          })
        }
      }
      for (const rel of rec.relations ?? []) {
        if (!Array.isArray(rel.works) || !rel.works.includes(work.id)) continue
        const p = findPersonByIdOrRel(rec.people, rel.personId ?? rel.id)
        if (p && p.id !== rec.agent?.id) {
          pushLink({
            kind: 'person',
            id: p.id,
            ...(p.relationId ? { relationId: p.relationId } : {}),
            rel: 'collaborator',
            role: rel.role ?? p.roles?.[0] ?? 'Collaborator',
            title: p.name,
          })
        }
      }
      // Consent rulings
      const consentRefs = new Set()
      if (work.consent?.rulingId) consentRefs.add(work.consent.rulingId)
      if (work.consent?.rulingRef) consentRefs.add(work.consent.rulingRef)
      for (const ap of work.consent?.approvals ?? []) {
        if (ap?.rulingId) consentRefs.add(ap.rulingId)
        if (ap?.rulingRef) consentRefs.add(ap.rulingRef)
      }
      for (const rRef of consentRefs) {
        const r = findRulingByIdOrRef(rec.rulings, rRef)
        if (r) {
          pushLink({
            kind: 'ruling',
            id: r.id,
            ...(r.ref ? { ref: r.ref } : {}),
            rel: 'governed-by-ruling',
            title: r.title,
            date: r.date,
          })
        }
      }
      // SHA-256 media pointers
      addMediaLinksFromObj(work)
      // Corrections / errata targeting this work
      for (const corr of rec.corrections ?? []) {
        if (corr.targetId !== work.id) continue
        pushLink({
          kind: 'correction',
          id: corr.id,
          rel: 'has-erratum',
          date: corr.date,
          ...(corr.claimId ? { claimId: corr.claimId } : {}),
          ...(corr.supersedesClaimId ? { supersedesClaimId: corr.supersedesClaimId } : {}),
        })
      }
      for (const cl of rec.claimsGraph?.claims ?? []) {
        const clSubj = slugify(cl.entity ?? '', '')
        if (cl.entity === work.id || clSubj === work.id || (work.bodyId && clSubj === work.bodyId)) {
          pushLink({
            kind: 'claim',
            id: cl.id,
            rel: 'has-claim',
            predicate: cl.predicate,
            title: `${cl.entity} · ${cl.predicate}`,
            ...(cl.recorded_at ? { date: cl.recorded_at } : {}),
          })
        }
      }
    }

    const txt = (rec.texts ?? []).find((t) => t.id === id)
    if (txt) {
      const pl = findPlacement(rec, 'text', txt.id)
      if (pl) pushLink({ kind: 'place', id: pl.placeId, rel: 'housed-in-room', title: pl.roomTitle, roomSlug: pl.roomSlug })
      for (const exId of txt.exhibitions ?? []) {
        const ex = (rec.exhibitions ?? []).find((e) => e.id === exId)
        if (ex) pushLink({ kind: 'exhibition', id: ex.id, rel: 'associated-exhibition', title: ex.title, date: ex.dates })
      }
      for (const relRef of txt.relations ?? []) {
        const p = findPersonByIdOrRel(rec.people, relRef)
        if (p && p.id !== rec.agent?.id) {
          pushLink({ kind: 'person', id: p.id, ...(p.relationId ? { relationId: p.relationId } : {}), rel: 'collaborator', title: p.name })
        }
      }
      addMediaLinksFromObj(txt)
      for (const corr of rec.corrections ?? []) {
        if (corr.targetId === txt.id) {
          pushLink({ kind: 'correction', id: corr.id, rel: 'has-erratum', date: corr.date })
        }
      }
    }

    // Claims & Errata supersession chains (e.g. lineage("claim-005") or lineage("claim-004"))
    const allClaims = rec.claimsGraph?.claims ?? []
    const matchedClaim = findClaimById(allClaims, id)
    const claimLookupId = matchedClaim?.id ?? id
    const matchedCorrections = (rec.corrections ?? []).filter(
      (c) =>
        c.id === id ||
        c.id === claimLookupId ||
        c.claimId === id ||
        c.claimId === claimLookupId ||
        c.supersedesClaimId === id ||
        c.supersedesClaimId === claimLookupId,
    )
    if (matchedClaim) {
      if (matchedClaim.supersedes) {
        pushLink({ kind: 'claim', id: matchedClaim.supersedes, rel: 'supersedes' })
      }
      for (const other of allClaims) {
        if (other.supersedes === matchedClaim.id) {
          pushLink({ kind: 'claim', id: other.id, rel: 'superseded-by' })
        }
      }
      if (matchedClaim.entity) {
        const entId = matchedClaim.entity
        const entSlug = slugify(entId, '')
        const entKind = (rec.works ?? []).some((w) => w.id === entId || w.id === entSlug)
          ? 'work'
          : (rec.exhibitions ?? []).some((e) => e.id === entId || e.id === entSlug)
            ? 'exhibition'
            : (rec.bodies ?? []).some((b) => b.id === entId || b.id === entSlug)
              ? 'body'
              : (rec.texts ?? []).some((t) => t.id === entId || t.id === entSlug)
                ? 'text'
                : findRulingByIdOrRef(rec.rulings, entId)
                  ? 'ruling'
                  : 'person'
        pushLink({ kind: entKind, id: entId, rel: 'claim-about' })
      }
    }
    for (const corr of matchedCorrections) {
      if (corr.id !== id) {
        pushLink({
          kind: 'correction',
          id: corr.id,
          rel: 'erratum-record',
          date: corr.date,
          before: corr.before?.text,
          after: corr.after?.text,
        })
      }
      if (corr.supersedesClaimId && corr.supersedesClaimId !== id && corr.supersedesClaimId !== claimLookupId) {
        pushLink({ kind: 'claim', id: corr.supersedesClaimId, rel: 'supersedes' })
      }
      if (corr.claimId && corr.claimId !== id && corr.claimId !== claimLookupId) {
        pushLink({ kind: 'claim', id: corr.claimId, rel: 'superseded-by' })
      }
      if (corr.targetKind && corr.targetId) {
        pushLink({ kind: corr.targetKind, id: corr.targetId, rel: 'corrects-entity' })
      }
    }

    // Ruling lineage (supports R-002 / ruling-002 / ruling-r-002, steward overrides, and supersedes chains)
    const ruling = findRulingByIdOrRef(rec.rulings, id)
    if (ruling) {
      const pl = findPlacement(rec, 'ruling', ruling.id)
      if (pl) pushLink({ kind: 'place', id: pl.placeId, rel: 'housed-in-room', title: pl.roomTitle, roomSlug: pl.roomSlug })
      if (ruling.byPersonId || ruling.decidedBy) {
        const decider = findPersonByIdOrRel(rec.people, ruling.byPersonId ?? ruling.decidedBy)
        if (decider) {
          pushLink({
            kind: 'person',
            id: decider.id,
            ...(decider.relationId ? { relationId: decider.relationId } : {}),
            rel: ruling.overruled ? 'overruled-by' : 'decided-by',
            title: decider.name,
          })
        }
      }
      if (ruling.overruled && rec.agent?.id && ruling.byPersonId !== rec.agent.id) {
        const selfPerson = findPersonByIdOrRel(rec.people, rec.agent.id)
        pushLink({
          kind: 'person',
          id: selfPerson?.id ?? rec.agent.id,
          rel: 'dissent-recorded-by',
          title: selfPerson?.name ?? rec.agent.name ?? rec.agent.id,
        })
      }
      const priorRefs = [
        ...(ruling.supersedes ? [ruling.supersedes] : []),
        ...(Array.isArray(ruling.supersedesRefs) ? ruling.supersedesRefs : []),
      ]
      for (const pRef of priorRefs) {
        const priorRuling = findRulingByIdOrRef(rec.rulings, pRef)
        if (priorRuling && priorRuling.id !== ruling.id) {
          pushLink({
            kind: 'ruling',
            id: priorRuling.id,
            ...(priorRuling.ref ? { ref: priorRuling.ref } : {}),
            rel: 'supersedes',
            title: priorRuling.title,
            date: priorRuling.date,
          })
        }
      }
      if (ruling.supersededBy) {
        const nextRuling = findRulingByIdOrRef(rec.rulings, ruling.supersededBy)
        if (nextRuling && nextRuling.id !== ruling.id) {
          pushLink({
            kind: 'ruling',
            id: nextRuling.id,
            ...(nextRuling.ref ? { ref: nextRuling.ref } : {}),
            rel: 'superseded-by',
            title: nextRuling.title,
            date: nextRuling.date,
          })
        }
      }
      for (const other of rec.rulings ?? []) {
        if (other.id === ruling.id) continue
        if (other.supersededBy && findRulingByIdOrRef([ruling], other.supersededBy)) {
          pushLink({
            kind: 'ruling',
            id: other.id,
            ...(other.ref ? { ref: other.ref } : {}),
            rel: 'supersedes',
            title: other.title,
            date: other.date,
          })
        }
        const otherPriorRefs = [
          ...(other.supersedes ? [other.supersedes] : []),
          ...(Array.isArray(other.supersedesRefs) ? other.supersedesRefs : []),
        ]
        if (otherPriorRefs.some((ref) => findRulingByIdOrRef([ruling], ref))) {
          pushLink({
            kind: 'ruling',
            id: other.id,
            ...(other.ref ? { ref: other.ref } : {}),
            rel: 'superseded-by',
            title: other.title,
            date: other.date,
          })
        }
      }
      for (const w of rec.works ?? []) {
        const refs = [
          w.consent?.rulingId,
          w.consent?.rulingRef,
          ...(w.consent?.approvals ?? []).flatMap((a) => [a?.rulingId, a?.rulingRef]),
        ].filter(Boolean)
        if (refs.some((ref) => findRulingByIdOrRef([ruling], ref))) {
          pushLink({ kind: 'work', id: w.id, rel: 'governs-consent', title: w.title })
        }
      }
      for (const corr of rec.corrections ?? []) {
        if (corr.targetKind === 'ruling' && corr.targetId === ruling.id) {
          pushLink({ kind: 'correction', id: corr.id, rel: 'superseded-by-erratum', date: corr.date })
        }
      }
      for (const cl of allClaims) {
        const srcText = (cl.sources ?? []).join(' ')
        if (
          cl.entity === ruling.id ||
          (ruling.ref && (cl.entity === ruling.ref || srcText.includes(ruling.ref)))
        ) {
          pushLink({
            kind: 'claim',
            id: cl.id,
            rel: 'referenced-by-claim',
            predicate: cl.predicate,
            title: `${cl.entity} · ${cl.predicate}`,
          })
        }
      }
    }

    // Person / Relation lineage (supports both jonas-lindqvist and rel-jonas-lindqvist)
    const person = findPersonByIdOrRel(rec.people, id)
    const relObj = findRelationByIdOrPerson(rec.relations, id)
    if (person || relObj) {
      const pWorks = new Set([...(person?.works ?? []), ...(relObj?.works ?? [])])
      for (const wId of pWorks) {
        const w = (rec.works ?? []).find((x) => x.id === wId)
        if (w) pushLink({ kind: 'work', id: w.id, rel: 'collaborated-on', title: w.title })
      }
      const pExhs = new Set([...(person?.exhibitions ?? []), ...(relObj?.exhibitions ?? [])])
      for (const exId of pExhs) {
        const ex = (rec.exhibitions ?? []).find((e) => e.id === exId)
        if (ex) pushLink({ kind: 'exhibition', id: ex.id, rel: 'associated-exhibition', title: ex.title, date: ex.dates })
      }
    }

    // Exhibition lineage
    const ex = (rec.exhibitions ?? []).find((e) => e.id === id)
    if (ex) {
      for (const w of rec.works ?? []) {
        if ((w.exhibitions ?? []).includes(ex.id) || (w.showings ?? []).some((s) => s.exhibitionId === ex.id)) {
          pushLink({ kind: 'work', id: w.id, rel: 'exhibited-work', title: w.title })
        }
      }
      addMediaLinksFromObj(ex)
    }
  }
  return { ...base, recordLinks }
}

export function buildWalkManifestFromRecord(rec, commit = 'local', { room = '', walk = '', genSum = null } = {}) {
  if (!rec) return null
  const shortCommit = formatCommitPin(commit)

  const allRooms = (rec.places ?? []).map((p, idx) => {
    const slug = slugify(p.title, p.id)
    const roomWorks = (p.items ?? [])
      .filter((it) => it.entityKind === 'work')
      .map((it) => (rec.works ?? []).find((w) => w.id === it.entityId))
      .filter(Boolean)
      .map((w) => ({
        id: w.id,
        address: `#/work/${w.id}`,
        permalink: `#/work/${w.id}@${shortCommit}`,
        title: w.title,
        subtitle: w.subtitle ?? null,
        date: w.created?.value ?? 'undated',
        hasCounterpart: Boolean(w.counterpartImage),
        image: w.wallImage ?? w.image ?? null,
      }))

    return {
      index: idx + 1,
      id: p.id,
      slug,
      title: p.title,
      ...(p.shortRailTitle ? { shortRailTitle: p.shortRailTitle } : {}),
      ...(p.railHidden ? { railHidden: true } : {}),
      ...(p.unlisted ? { unlisted: true } : {}),
      roomLabel: p.roomLabel ?? null,
      kind: p.kind,
      authorshipLayer: p.authorshipLayer ?? 'primary-agent',
      namedByArtist: Boolean(p.namedByArtist),
      hasDatedItems: Boolean(p.hasDatedItems),
      itemCount: p.kind === 'practice-hall'
        ? textsForPlace(rec, p).length
        : p.kind === 'archive-vault'
          ? (genSum?.total ?? 0)
          : p.kind === 'reading-room'
            ? (p.readingLayers?.length ?? 0)
            : p.kind === 'viewing-room'
              ? (p.films?.length ?? 0)
              : p.kind === 'encounter-pavilion'
                ? Math.max(1, (p.onView?.length ?? 0) + (p.publicFacts?.length ?? 0))
                : roomWorks.length,
      deepLink: `./?room=${slug}`,
      cardLink: `./?room=${slug}&view=card`,
      ...(p.localPreviewOnly ? { localPreviewOnly: true } : {}),
      ...(p.kind === 'viewing-room' && Array.isArray(p.films) ? { films: p.films } : {}),
      ...(p.kind === 'encounter-pavilion' ? {
        exhibitionId: p.exhibitionId ?? p.id,
        role: p.role ?? p.exhibitionRole ?? 'exhibition',
        venue: p.venue ?? '',
        dates: p.dates ?? '',
        ...(p.href ? { href: p.href } : {}),
        ...(p.liveEndpoint ? { liveEndpoint: p.liveEndpoint } : {}),
        ...(Array.isArray(p.onView) ? { onView: p.onView } : {}),
        ...(Array.isArray(p.publicFacts) ? { publicFacts: p.publicFacts } : {}),
      } : {}),
      ...(roomWorks.length ? { works: roomWorks } : {}),
      ...(p.kind === 'practice-hall' && !p.textModality ? {
        textCounts: {
          manifestos: textsForPlace(rec, p).filter((t) => t.kind === 'manifesto').length,
          essays: textsForPlace(rec, p).filter((t) => t.kind === 'essay').length,
          publications: textsForPlace(rec, p).filter((t) => t.kind === 'publication').length,
        },
      } : {}),
      ...(p.kind === 'practice-hall' && p.textModality ? { textModality: p.textModality } : {}),
      ...(p.kind === 'archive-vault' && genSum ? {
        archiveSummary: {
          images: genSum.total,
          withPrompt: genSum.withPrompt,
          motion: genSum.modalities?.motionTotal ?? 0,
          xPosts: genSum.modalities?.xPosts ?? 0,
          igPosts: genSum.modalities?.igPosts ?? 0,
        },
      } : {}),
    }
  })

  const needle = String(room ?? '').trim().toLowerCase()
  const filteredRooms = needle
    ? allRooms.filter((r) =>
        r.id.toLowerCase() === needle ||
        r.slug === slugify(needle) ||
        r.id === `body-${slugify(needle)}` ||
        r.id === `exh-${slugify(needle)}`,
      )
    : allRooms.filter((r) => !r.unlisted)

  const allWalks = (rec.walks ?? []).map((w) => ({
    ...w,
    stopCount: (w.stops ?? []).length,
    walkLink: `./?walk=${w.slug}`,
  }))
  const walkNeedle = slugify(walk, '')
  const filteredWalks = walkNeedle ? allWalks.filter((w) => w.slug === walkNeedle) : allWalks

  return {
    schemaVersion: 'cultural-agent.walk-manifest/v1',
    commit,
    generatedAt: rec.generatedAt,
    agent: rec.agent,
    roomCount: allRooms.filter((r) => !r.unlisted).length,
    rooms: filteredRooms,
    walks: filteredWalks,
  }
}

function makeSnippet(text, needle, maxLen = 180) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  if (!needle) return clean.slice(0, maxLen)
  const idx = clean.toLowerCase().indexOf(needle.toLowerCase())
  if (idx < 0) return clean.slice(0, maxLen)
  const start = Math.max(0, idx - 50)
  const end = Math.min(clean.length, start + maxLen)
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`
}

/**
 * Unified Layer 3 SpatialRecordSource facade (Git HEAD-keyed cache, zero module singletons).
 */
export function createSpatialRecordSource({
  recordDir = process.env.SOL27_RECORD_DIR ?? resolve(import.meta.dirname, '../../example-record'),
  casDir = process.env.SOLWORLD_MEDIA_CAS ?? '',
  spatialLayoutPath = process.env.SOLWORLD_SPATIAL_LAYOUT ?? '',
  legacyPackDir = '',
  staticRecordDir = '',
  allowHosts = [],
  viewingRoom = null,
  publicOnly = false,
  publicOrigin = process.env.SOLWORLD_PUBLIC_ORIGIN ?? process.env.SOL27_PUBLIC_ORIGIN ?? '',
} = {}) {
  const hasGitRecord = Boolean(recordDir && existsSync(recordDir))
  const effectiveCasDir = casDir || (hasGitRecord && existsSync(join(recordDir, 'cas', 'sha256')) ? join(recordDir, 'cas', 'sha256') : '')
  const gitCache = new Map()
  const release = readRelease(recordDir)

  async function ensureLegacyLoaded() {
    return null
  }

  const sharedMedia = createMediaResolver({
    recordDir: hasGitRecord ? recordDir : '',
    casDir: effectiveCasDir,
    legacyPackDir,
    allowHosts,
  })

  const generations = createGenerationsIndex({
    release,
    recordDir: hasGitRecord ? recordDir : '',
    legacyPackDir,
    casDir: effectiveCasDir,
    allowHosts,
    publicOnly,
  })

  function loadGitCached(includeStewards = false, exhibitionSlug = '') {
    const head = readGitHead(recordDir)
    const extMtime = spatialLayoutPath && existsSync(spatialLayoutPath) ? String(statSync(spatialLayoutPath).mtimeMs) : '0'
    const key = `${head}:${includeStewards ? 'stewards' : 'public'}:${exhibitionSlug || 'standing'}:${extMtime}`
    if (gitCache.has(key)) return gitCache.get(key)
    for (const k of gitCache.keys()) {
      if (!k.startsWith(`${head}:`)) gitCache.delete(k)
    }
    const built = loadGitAgentRecord({
      release,
      recordDir,
      casDir: effectiveCasDir,
      legacyPackDir,
      allowHosts,
      includeStewards,
      exhibitionSlug,
      spatialLayoutPath,
      generationsIndex: generations,
      viewingRoom,
    })
    gitCache.set(key, built)
    return built
  }

  function listRecords() {
    const list = []
    if (hasGitRecord) {
      const id = loadGitCached(false).sourceInfo.agentId
      if (id) list.push(id)
    }
    return list
  }

  function getRecord(id, { includeStewards = false, source = 'auto', exhibitionSlug = '' } = {}) {
    if (source === 'git-record') {
      if (!hasGitRecord) return null
      return loadGitCached(includeStewards, exhibitionSlug)
    }
    if (hasGitRecord) {
      const gitBuilt = loadGitCached(includeStewards, exhibitionSlug)
      if (!id || id === gitBuilt.sourceInfo.agentId || id === `${gitBuilt.sourceInfo.agentId}-git`) return gitBuilt
    }
    if (staticRecordDir && id && /^[a-z0-9-]+$/i.test(id)) {
      const p = join(staticRecordDir, `${id}.json`)
      if (existsSync(p)) {
        const rec = JSON.parse(readFileSync(p, 'utf8'))
        return { rec, validation: validateRecord(rec, id) }
      }
    }
    return null
  }

  function getClaimsGraph({ includeStewards = false } = {}) {
    if (hasGitRecord) return loadGitCached(includeStewards).rec.claimsGraph
    return { mode: includeStewards ? 'stewards' : 'public', counts: { total: 0 }, entities: [], sources: [], claims: [] }
  }

  async function openMediaStream(hash, opts = {}) {
    if (!opts?.includeStewards && !isPublicMediaHash(hash)) {
      return { ok: false, status: 404, error: 'sha256 pointer not found' }
    }
    if (hasGitRecord) {
      const built = loadGitCached(Boolean(opts?.includeStewards))
      const res = await built.media.openStreamByHash(hash, opts)
      if (res.ok || res.status !== 404) return res
    }
    return sharedMedia.openStreamByHash(hash, opts)
  }

  async function readMediaByHash(hash, opts = {}) {
    if (!opts?.includeStewards && !isPublicMediaHash(hash)) {
      return { ok: false, status: 404, error: 'sha256 pointer not found' }
    }
    if (hasGitRecord) {
      const built = loadGitCached(Boolean(opts?.includeStewards))
      const res = await built.media.readByHash(hash, opts)
      if (res.ok || res.status !== 404) return res
    }
    return sharedMedia.readByHash(hash, opts)
  }

  function getEntity(kind, id, { includeStewards = false, chapter = null, timeRange = null, includeTranscript = true } = {}) {
    if (hasGitRecord) {
      const built = loadGitCached(includeStewards)
      const entityDoc = buildRecordEntityJsonLd(built, kind, id, { publicOrigin })
      if (entityDoc) return entityDoc
    }
    if (kind === 'film' && viewingRoom?.available) {
      const film = viewingRoom.getFilm(id)
      if (film) {
        const head = hasGitRecord ? readGitHead(recordDir) : 'local'
        const jsonld = viewingRoom.getFilmJsonLd(id)
        const shotSlice = (chapter !== null || timeRange !== null)
          ? viewingRoom.readFilmShots(id, { chapter, timeRange, includeTranscript: false, includeJsonLd: false })
          : null
        const manifest = shotSlice ? null : viewingRoom.getFilmManifest(id)
        const transcript = includeTranscript !== false ? viewingRoom.getFilmTranscript(id) : undefined
        return {
          ...(jsonld ?? {
            '@context': 'https://schema.org',
            '@type': 'VideoObject',
            name: film.title,
          }),
          '@id': `#/film/${film.id}`,
          commit: head,
          permalink: `#/film/${film.id}@${String(head).slice(0, 7)}`,
          kind: 'film',
          authorshipTier: film.authorshipTier,
          visibility: film.visibility,
          localPreviewOnly: film.localPreviewOnly,
          placement: {
            placeId: viewingRoom.roomId,
            roomTitle: viewingRoom.roomTitle,
            roomSlug: slugify(viewingRoom.roomTitle, viewingRoom.roomId),
          },
          entity: film,
          ...(shotSlice ? { shots: shotSlice.shots, filterChapter: shotSlice.filterChapter, filterTimeRange: shotSlice.filterTimeRange } : { manifest }),
          ...(transcript !== undefined ? { transcript } : {}),
        }
      }
    }
    if (generations.available) {
      const gen = generations.getEntityById(id)
      if (gen) {
        const head = hasGitRecord ? readGitHead(recordDir) : 'local'
        return {
          '@context': 'https://schema.org',
          '@type': gen.kind === 'motion' ? 'VideoObject' : gen.kind === 'generation' ? 'ImageObject' : 'SocialMediaPosting',
          '@id': `#/${gen.kind}/${id}`,
          commit: head,
          permalink: `#/${gen.kind}/${id}@${String(head).slice(0, 7)}`,
          kind: gen.kind,
          entity: gen,
        }
      }
    }
    return null
  }

  function getLineage(id) {
    const base = generations.available
      ? generations.getLineage({ id })
      : { id, derivedFrom: [], derivedInto: [], siblingPosts: [] }
    const rec = hasGitRecord ? loadGitCached(false).rec : null
    if (release?.rows) {
      const available = new Set(rec.texts.map(t => t.id))
      // An edition number alone must not act as a back door to a withdrawn text.
      if (/^manifesto-\d+$/i.test(id) && !available.has(id) && !generations.getEntityById(id))
        return {id, derivedFrom: [], derivedInto: [], siblingPosts: [], recordLinks: []}
      const included = ref => ref.kind !== 'text' || available.has(ref.id)
      base.derivedFrom = base.derivedFrom.filter(included)
      base.derivedInto = base.derivedInto.filter(included)
    }
    return buildRecordLineage(rec, id, base, { publicOrigin })
  }

  function search({ q = '', kinds = null, month = '', limit = 40, includeStewards = false } = {}) {
    const needle = String(q ?? '').trim()
    const parsedQuery = tokenizeNaturalQuery(needle)
    const terms = parsedQuery.tokens.map((t) => t.clean || t.raw)
    const allowedKinds = Array.isArray(kinds) && kinds.length
      ? new Set(kinds.map((k) => String(k).toLowerCase()))
      : null
    const wantKind = (k) => !allowedKinds || allowedKinds.has(k)
    const maxItems = Math.min(Math.max(1, Number(limit) || 40), 100)
    const monthPrefix = String(month ?? '').trim()

    const built = hasGitRecord ? loadGitCached(includeStewards) : null
    const rec = built?.rec ?? null
    const commit = built?.sourceInfo?.gitHead ?? 'local'
    const shortCommit = formatCommitPin(commit)
    const siteBase = siteOriginFor(rec, publicOrigin)
    const makeUrl = (kind, id) => {
      const permalink = `#/${kind}/${id}@${shortCommit}`
      return {
        address: `#/${kind}/${id}`,
        permalink,
        url: siteBase ? `${siteBase}/${permalink}` : `./${permalink}`,
      }
    }

    const counts = {
      work: 0,
      text: 0,
      exhibition: 0,
      ruling: 0,
      claim: 0,
      person: 0,
      ...(generations.available
        ? {
            generation: 0,
            motion: 0,
            'x-post': 0,
            'ig-post': 0,
          }
        : {}),
    }
    const items = []

    const evalMatch = (title, hay) => matchNaturalQuery(title, hay, parsedQuery)
    const scoreText = (title, hay) => evalMatch(title, hay).score

    if (rec) {
      if (wantKind('work')) {
        for (const w of rec.works) {
          const wDate = w.created?.status === 'checked' ? w.created.date : ''
          if (monthPrefix && !wDate.startsWith(monthPrefix)) continue
          const hay = [w.id, w.title, w.subtitle, w.bodyId, w.medium?.value, w.note?.value, w.creditText].filter(Boolean).join(' ')
          const m = evalMatch(w.title, hay)
          if (!m.matched) continue
          counts.work++
          if (items.filter((x) => x.kind === 'work').length < maxItems) {
            const pl = findPlacement(rec, 'work', w.id)
            items.push({
              kind: 'work',
              id: w.id,
              ...makeUrl('work', w.id),
              title: w.title,
              subtitle: w.subtitle ?? w.bodyId,
              date: wDate || 'undated',
              snippet: makeSnippet(w.note?.value ?? w.creditText ?? w.medium?.value ?? '', m.snippetNeedle),
              thumbUrl: w.wallImage ?? w.image ?? null,
              imgUrl: w.image ?? null,
              ...(w.videoUrl ? { videoUrl: w.videoUrl } : {}),
              ...(w.audioUrl ? { audioUrl: w.audioUrl } : {}),
              placeId: pl?.placeId ?? null,
              roomSlug: pl?.roomSlug ?? null,
              score: m.score + 3,
            })
          }
        }
      }

      if (wantKind('text')) {
        for (const t of rec.texts) {
          if (monthPrefix && !(t.publishedDate ?? '').startsWith(monthPrefix)) continue
          const full = built.fullTextById?.get(t.id) ?? t.excerpt ?? ''
          const hay = [t.id, t.title, t.subtitle, t.kind, t.publishedDate, full, t.imagePrompt].filter(Boolean).join(' ')
          const m = evalMatch(t.title, hay)
          if (!m.matched) continue
          counts.text++
          if (items.filter((x) => x.kind === 'text').length < maxItems) {
            const pl = findPlacement(rec, 'text', t.id)
            items.push({
              kind: 'text',
              id: t.id,
              ...makeUrl('text', t.id),
              title: t.title,
              subtitle: `${t.kind} · ${t.dateLabel || t.publishedDate}`,
              date: t.dateVerified === false ? '' : t.publishedDate ?? '',
              snippet: makeSnippet(full || t.imagePrompt || t.excerpt, m.snippetNeedle),
              thumbUrl: t.thumbUrl ?? t.image ?? null,
              imgUrl: t.image ?? null,
              placeId: pl?.placeId ?? null,
              roomSlug: pl?.roomSlug ?? null,
              score: m.score + (t.kind === 'essay' || t.kind === 'publication' ? 2.5 : 2),
            })
          }
        }
      }

      if (wantKind('exhibition')) {
        for (const ex of rec.exhibitions) {
          if (monthPrefix && !(ex.opens ?? '').startsWith(monthPrefix)) continue
          const desc = typeof ex.description === 'string' ? ex.description : ex.description?.value
          const hay = [ex.id, ex.title, ex.venue, ex.city, ex.dates, desc, ...(ex.onView ?? [])].filter(Boolean).join(' ')
          const m = evalMatch(ex.title, hay)
          if (!m.matched) continue
          counts.exhibition++
          if (items.filter((x) => x.kind === 'exhibition').length < 16) {
            items.push({
              kind: 'exhibition',
              id: ex.id,
              ...makeUrl('exhibition', ex.id),
              title: ex.title,
              subtitle: `${ex.venue}${ex.city ? `, ${ex.city}` : ''}`,
              date: ex.dates ?? ex.opens ?? '',
              snippet: makeSnippet(desc ?? `${ex.venue} · ${ex.dates}`, m.snippetNeedle),
              thumbUrl: null,
              score: m.score + 1.5,
            })
          }
        }
      }

      if (wantKind('ruling')) {
        for (const r of rec.rulings) {
          if (monthPrefix && !(r.date ?? '').startsWith(monthPrefix)) continue
          const hay = [r.id, r.ref, r.title, r.ruling, r.date].filter(Boolean).join(' ')
          const m = evalMatch(r.title, hay)
          if (!m.matched) continue
          counts.ruling++
          if (items.filter((x) => x.kind === 'ruling').length < 16) {
            items.push({
              kind: 'ruling',
              id: r.id,
              ...makeUrl('ruling', r.id),
              title: r.title,
              subtitle: `ruling · ${r.date}`,
              date: r.date ?? '',
              snippet: makeSnippet(r.ruling, m.snippetNeedle),
              thumbUrl: null,
              score: m.score + 2,
            })
          }
        }
      }

      if (wantKind('claim')) {
        const claimCap = allowedKinds?.has('claim') && allowedKinds.size === 1 ? maxItems : 20
        for (const c of rec.claimsGraph?.claims ?? []) {
          if (monthPrefix && !(c.recorded_at ?? '').startsWith(monthPrefix)) continue
          const claimTitle = `${c.entity ?? rec.agent?.id ?? 'record'} · ${c.predicate ?? 'claim'}`
          const hay = [c.id, c.entity, c.predicate, c.valueText, ...(c.sources ?? [])].filter(Boolean).join(' ')
          const m = evalMatch(claimTitle, hay)
          if (!m.matched) continue
          counts.claim++
          if (items.filter((x) => x.kind === 'claim').length < claimCap) {
            items.push({
              kind: 'claim',
              id: c.id,
              ...makeUrl('claim', c.id),
              title: claimTitle,
              subtitle: `claim · ${c.status ?? 'checked'}${c.recorded_at ? ` · ${c.recorded_at}` : ''}`,
              date: c.recorded_at ?? '',
              snippet: makeSnippet(c.valueText, m.snippetNeedle),
              thumbUrl: null,
              score: m.score + 2,
            })
          }
        }
      }

      if (wantKind('person')) {
        for (const p of rec.people) {
          const hay = [p.id, p.relationId, p.name, ...(p.roles ?? []), p.publicBio, p.agentNote, p.note].filter(Boolean).join(' ')
          const m = evalMatch(p.name, hay)
          if (!m.matched) continue
          counts.person++
          if (items.filter((x) => x.kind === 'person').length < 16) {
            items.push({
              kind: 'person',
              id: p.id,
              ...makeUrl('person', p.id),
              title: p.name,
              subtitle: (p.roles ?? []).join(' · '),
              date: '',
              snippet: makeSnippet(p.publicBio ?? p.agentNote ?? p.note ?? (p.roles ?? []).join('; '), m.snippetNeedle),
              thumbUrl: null,
              score: m.score + 1,
            })
          }
        }
      }
    }

    if (viewingRoom?.available && wantKind('film')) {
      const filmHits = viewingRoom.searchFilms(needle, maxItems)
      if (filmHits.length) {
        counts.film = filmHits.length
        for (const h of filmHits) {
          items.push({
            ...h,
            ...makeUrl('film', h.id),
            snippet: h.excerpt,
          })
        }
      }
    }
    if (generations.available) {
      const perModLimit = allowedKinds?.size === 1 ? maxItems : Math.min(18, maxItems)
      if (wantKind('generation')) {
        const r = generations.query({ modality: 'images', q: needle, month: monthPrefix, limit: perModLimit })
        counts.generation = r.total
        for (const it of r.items) {
          items.push({
            kind: 'generation',
            id: it.id,
            ...makeUrl('generation', it.id),
            title: it.manifesto?.headline ?? `${it.date} · ${(it.era ?? 'image').toUpperCase()}`,
            subtitle: [it.era, it.engine, it.style].filter(Boolean).join(' · '),
            date: it.date ?? '',
            snippet: makeSnippet(it.prompt || it.description || 'Generated image', terms[0]),
            thumbUrl: it.thumbUrl ?? it.imgUrl ?? null,
            imgUrl: it.imgUrl ?? null,
            score: (it.prompt ? 2.2 : 1.2) + scoreText(it.manifesto?.headline ?? '', it.prompt ?? ''),
          })
        }
      }
      if (wantKind('motion')) {
        const r = generations.query({ modality: 'motion', q: needle, month: monthPrefix, limit: perModLimit })
        counts.motion = r.total
        for (const it of r.items) {
          items.push({
            kind: 'motion',
            id: it.id,
            ...makeUrl('motion', it.id),
            title: it.title || `${it.date} · ${(it.era ?? 'motion').toUpperCase()}`,
            subtitle: `${it.era}${it.durationSec ? ` · ${it.durationSec}s` : ''}`,
            date: it.date ?? '',
            snippet: makeSnippet(it.prompt || it.description || it.title || 'Motion work', terms[0]),
            thumbUrl: it.thumbUrl ?? it.imgUrl ?? null,
            imgUrl: it.imgUrl ?? null,
            videoUrl: it.videoUrl ?? null,
            score: 2.3 + scoreText(it.title ?? '', it.prompt ?? ''),
          })
        }
      }
      if (wantKind('x-post')) {
        const r = generations.query({ modality: 'x', q: needle, month: monthPrefix, limit: perModLimit })
        counts['x-post'] = r.total
        for (const it of r.items) {
          items.push({
            kind: 'x-post',
            id: it.id,
            ...makeUrl('x-post', it.id),
            title: `X Dispatch · ${it.date}${it.editionNumber ? ` (#${it.editionNumber})` : ''}`,
            subtitle: it.postType ?? 'x-post',
            date: it.date ?? '',
            snippet: makeSnippet(it.text, terms[0]),
            thumbUrl: null,
            externalUrl: it.externalUrl ?? null,
            score: 1.8 + scoreText('', it.text ?? ''),
          })
        }
      }
      if (wantKind('ig-post')) {
        const r = generations.query({ modality: 'instagram', q: needle, month: monthPrefix, limit: perModLimit })
        counts['ig-post'] = r.total
        for (const it of r.items) {
          items.push({
            kind: 'ig-post',
            id: it.id,
            ...makeUrl('ig-post', it.id),
            title: `Instagram · ${it.date}`,
            subtitle: 'instagram',
            date: it.date ?? '',
            snippet: makeSnippet(it.text, terms[0]),
            thumbUrl: it.thumbUrl ?? it.imgUrl ?? null,
            imgUrl: it.imgUrl ?? null,
            externalUrl: it.externalUrl ?? null,
            score: 1.6 + scoreText('', it.text ?? ''),
          })
        }
      }
    }

    items.sort((a, b) => (b.score - a.score) || String(b.date ?? '').localeCompare(String(a.date ?? '')))
    const total = Object.values(counts).reduce((a, b) => a + b, 0)
    return {
      query: needle,
      month: monthPrefix || null,
      commit,
      total,
      counts,
      items: items.slice(0, maxItems),
    }
  }

  function getWalkManifest({ includeStewards = false, exhibitionSlug = '', room = '', walk = '' } = {}) {
    if (!hasGitRecord) return null
    const built = loadGitCached(includeStewards, exhibitionSlug)
    const genSum = generations.available ? generations.getSummary() : null
    return buildWalkManifestFromRecord(built.rec, built.sourceInfo.gitHead, { room, walk, genSum })
  }

  function resolveAudioGuideUrl(rec, placeId) {
    const agentId = rec?.agent?.id
    if (!agentId || !placeId || !/^[a-z0-9_-]+$/i.test(agentId) || !/^[a-z0-9_-]+$/i.test(placeId)) return null
    const palaceRoot = resolve(import.meta.dirname, '../..')
    const candidates = [
      ...(recordDir ? [join(recordDir, 'audio-guide', agentId, `${placeId}.mp3`), join(recordDir, 'audio-guide', `${placeId}.mp3`)] : []),
      join(palaceRoot, 'audio-guide', agentId, `${placeId}.mp3`),
    ]
    for (const p of candidates) {
      if (existsSync(p)) return `./audio-guide/${encodeURIComponent(agentId)}/${encodeURIComponent(placeId)}.mp3`
    }
    return null
  }

  function getRoomView(placeOrSlug, { includeStewards = false, exhibitionSlug = '' } = {}) {
    if (!hasGitRecord) return null
    const built = loadGitCached(includeStewards, exhibitionSlug)
    const provisional = buildRoomView(built.rec, placeOrSlug, {
      commit: built.sourceInfo.gitHead,
      fullTextById: built.fullTextById,
    })
    if (!provisional) return null
    const audioGuideUrl = resolveAudioGuideUrl(built.rec, provisional.room.id)
    if (!audioGuideUrl || provisional.room.atmosphere?.audio_commentary) return provisional
    return buildRoomView(built.rec, placeOrSlug, {
      commit: built.sourceInfo.gitHead,
      fullTextById: built.fullTextById,
      audioGuideUrl,
    })
  }

  function getLlmsTxt({ origin = '', exhibitionSlug = '' } = {}) {
    if (!hasGitRecord) return ''
    const built = loadGitCached(false, exhibitionSlug)
    return buildLlmsTxt(built.rec, {
      origin,
      commit: built.sourceInfo.gitHead,
    })
  }

  const hasGitRepo = Boolean(hasGitRecord && existsSync(join(recordDir, '.git')))

  function getDiff({ from = 'HEAD~1', to = 'HEAD' } = {}) {
    if (release || !hasGitRecord || !existsSync(join(recordDir, '.git'))) {
      return {
        ok: false,
        supported: false,
        mode: 'snapshot',
        commit: hasGitRecord ? readGitHead(recordDir) : null,
        error: 'Diff requires a synthesized public Git mirror; this deployment is running in snapshot-only mode.',
      }
    }
    const refA = String(from ?? 'HEAD~1').trim()
    const refB = String(to ?? 'HEAD').trim()
    if (!SAFE_GIT_REF_RE.test(refA) || !SAFE_GIT_REF_RE.test(refB)) {
      return { ok: false, error: 'invalid git ref format' }
    }

    const absRecordDir = resolve(recordDir)
    const patterns = loadPrivacyPatterns(absRecordDir)
    const headMemExh = readJsonSafe(join(absRecordDir, 'memory', 'exhibitions.json'))
    const headRawExhList = Array.isArray(headMemExh?.EXHIBITIONS)
      ? headMemExh.EXHIBITIONS
      : Array.isArray(headMemExh?.exhibitions)
        ? headMemExh.exhibitions
        : Array.isArray(headMemExh)
          ? headMemExh
          : []
    const headHeldExhSlugs = new Set()
    for (const ex of headRawExhList) {
      const sl = slugify(ex?.slug ?? ex?.id ?? ex?.title, '')
      if (sl && isEmbargoedExhibition(ex, sl, null)) headHeldExhSlugs.add(sl)
    }
    const embargoedVenuePatterns = buildEmbargoedVenuePatterns(headRawExhList, headHeldExhSlugs)
    const scrub = (s) => scrubPublishedText(s, patterns, embargoedVenuePatterns)

    // Build retroactive HEAD privacy/embargo/consent withdrawal fence:
    // any work currently withheld/private/excluded/unconsented at HEAD MUST NOT leak from historical commits.
    const headRawRulings = readJsonlSafe(join(absRecordDir, 'rulings', 'register.jsonl'))
    const headRawWorks = readJsonlSafe(join(absRecordDir, 'works', 'works.jsonl'))
    const headWithheldWorkIds = new Set()
    for (const row of headRawWorks) {
      if (!row || typeof row !== 'object') continue
      const id = slugify(row.id ?? row.title, '')
      if (!id) continue
      const t = String(row.telling ?? '').trim()
      const isPublic =
        t === 'public' &&
        !PRIVATE_SCOPE_RE.test(t) &&
        row.visibility !== 'stewards' &&
        row.visibility !== 'stewards-review' &&
        !isCrossingOrExcludedWork(row) &&
        hasValidHybridConsent(row, headRawRulings) &&
        !objectMatchesEmbargo(
          { title: row.title, subtitle: row.subtitle, note: row.note, text: row.text, exhibitions: row.exhibitions },
          embargoedVenuePatterns,
        )
      if (!isPublic) headWithheldWorkIds.add(id)
    }

    let fromSha, toSha
    try {
      fromSha = execFileSync('git', ['-C', absRecordDir, 'rev-parse', '--verify', `${refA}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      toSha = execFileSync('git', ['-C', absRecordDir, 'rev-parse', '--verify', `${refB}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return { ok: false, error: 'unable to resolve commit range (single-commit repo or unknown SHA)' }
    }

    let rawFiles = ''
    try {
      rawFiles = execFileSync('git', ['-C', absRecordDir, 'diff', '--name-status', fromSha, toSha, '--', ...PUBLIC_DIFF_PATHS], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return { ok: false, error: 'git diff failed' }
    }
    const filesChanged = rawFiles
      ? rawFiles.split('\n').filter(Boolean).map((line) => {
          const [status, ...rest] = line.split('\t')
          return { status, path: rest.join('\t') }
        })
      : []

    const readRulingsAt = (sha) => {
      try {
        const raw = execFileSync('git', ['-C', absRecordDir, 'show', `${sha}:rulings/register.jsonl`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
        return raw
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => { try { return keptFor(JSON.parse(l)) } catch { return null } })
          .filter(Boolean)
      } catch {
        return []
      }
    }

    const readWorksAt = (sha) => {
      try {
        const raw = execFileSync('git', ['-C', absRecordDir, 'show', `${sha}:works/works.jsonl`], { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
        const rulingsAtSha = readRulingsAt(sha)
        const map = new Map()
        for (const line of raw.split('\n')) {
          const s = line.trim()
          if (!s) continue
          try {
            const row = keptFor(JSON.parse(s))
            const t = String(row.telling ?? '').trim()
            if (PRIVATE_SCOPE_RE.test(t) || t !== 'public') continue
            if (row.visibility === 'stewards' || row.visibility === 'stewards-review') continue
            if (isCrossingOrExcludedWork(row)) continue
            if (!hasValidHybridConsent(row, rulingsAtSha)) continue
            const id = slugify(row.id ?? row.title, '')
            if (!id) continue
            // Retroactive HEAD withdrawal & embargo fence
            if (headWithheldWorkIds.has(id)) continue
            if (
              objectMatchesEmbargo(
                { title: row.title, subtitle: row.subtitle, note: row.note, text: row.text, exhibitions: row.exhibitions },
                embargoedVenuePatterns,
              )
            ) {
              continue
            }
            const entryKind = row.kind === 'artwork' || !row.kind ? 'work' : 'text'
            map.set(id, {
              id,
              kind: entryKind,
              title: entryKind === 'work' ? scrub(stripPrices(row.title ?? id)) : scrub(row.title ?? id),
              date: row.date ?? null,
              hash: createHash('sha256').update(s).digest('hex').slice(0, 12),
            })
          } catch { /* skip malformed line */ }
        }
        return map
      } catch {
        return new Map()
      }
    }

    const beforeMap = readWorksAt(fromSha)
    const afterMap = readWorksAt(toSha)
    const added = []
    const removed = []
    const modified = []
    for (const [id, cur] of afterMap) {
      const prev = beforeMap.get(id)
      if (!prev) added.push({ address: `#/${cur.kind}/${id}`, id, kind: cur.kind, title: cur.title, date: cur.date })
      else if (prev.hash !== cur.hash) modified.push({ address: `#/${cur.kind}/${id}`, id, kind: cur.kind, title: cur.title, date: cur.date })
    }
    for (const [id, prev] of beforeMap) {
      if (!afterMap.has(id)) removed.push({ address: `#/${prev.kind}/${id}`, id, kind: prev.kind, title: prev.title, date: prev.date })
    }

    return {
      ok: true,
      from: fromSha,
      to: toSha,
      publicPathsScoped: PUBLIC_DIFF_PATHS,
      filesChanged,
      worksDiff: {
        addedCount: added.length,
        removedCount: removed.length,
        modifiedCount: modified.length,
        added: added.slice(0, 50),
        removed: removed.slice(0, 50),
        modified: modified.slice(0, 50),
      },
    }
  }

  function validateLayoutProposal(proposal) {
    const errors = []
    const warnings = []
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
      return { ok: false, errors: ['proposal must be a JSON object'], warnings }
    }
    const disallowed3DKeys = ['places', 'items', 'pos', 'rotY', 'geometry', 'coordinates', 'x', 'y', 'z']
    for (const k of disallowed3DKeys) {
      if (k in proposal) errors.push(`disallowed raw 3D coordinate field "${k}" — cultural-agent.spatial/v1 is strictly declarative`)
    }
    const ALLOWED_CAMPUS_ZONES = new Set(['exhibitions', 'practice', 'archive', 'screening'])
    if (proposal.campusZones !== undefined) {
      if (!proposal.campusZones || typeof proposal.campusZones !== 'object' || Array.isArray(proposal.campusZones)) {
        errors.push('campusZones must be an object mapping wingId -> semantic zone (exhibitions, practice, archive, screening)')
      } else {
        for (const [wid, zone] of Object.entries(proposal.campusZones)) {
          if (!ALLOWED_CAMPUS_ZONES.has(zone)) {
            errors.push(`campusZones["${wid}"] has unknown zone "${zone}" (allowed: exhibitions, practice, archive, screening)`)
          }
        }
      }
    }
    const built = hasGitRecord ? loadGitCached(false) : null
    const validWingIds = new Set((built?.rec?.places ?? []).map((p) => p.id))
    const validWorkIds = new Set((built?.rec?.works ?? []).map((w) => w.id))
    const validTextIds = new Set((built?.rec?.texts ?? []).map((t) => t.id))

    if (proposal.schemaVersion && proposal.schemaVersion !== 'cultural-agent.spatial/v1') {
      errors.push(`schemaVersion must be "cultural-agent.spatial/v1", got "${proposal.schemaVersion}"`)
    }
    if (proposal.skin && !['obsidian', 'monochrome', 'linen', 'slate', 'vitrine', 'monolith', 'atelier', 'salon'].includes(proposal.skin)) {
      errors.push(`unknown skin "${proposal.skin}" (allowed: vitrine, monolith, atelier, salon, obsidian, monochrome, linen, slate)`)
    }
    if (Array.isArray(proposal.roomOrder)) {
      for (const wid of proposal.roomOrder) {
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`roomOrder references unknown room "${wid}"`)
      }
    }
    if (Array.isArray(proposal.wingOrder)) {
      for (const wid of proposal.wingOrder) {
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`wingOrder references unknown wing "${wid}"`)
      }
    }
    if (proposal.roomTitles && typeof proposal.roomTitles === 'object') {
      for (const [wid, title] of Object.entries(proposal.roomTitles)) {
        if (typeof title !== 'string' || !title.trim()) errors.push(`roomTitles["${wid}"] must be a non-empty string`)
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`roomTitles references unknown wing "${wid}"`)
      }
    }
    if (proposal.roomLabels && typeof proposal.roomLabels === 'object') {
      for (const [wid, label] of Object.entries(proposal.roomLabels)) {
        if (typeof label !== 'string') errors.push(`roomLabels["${wid}"] must be a string`)
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`roomLabels references unknown wing "${wid}"`)
      }
    }
    if (proposal.wallPlaques && typeof proposal.wallPlaques === 'object') {
      for (const [wid, plaque] of Object.entries(proposal.wallPlaques)) {
        if (typeof plaque !== 'string' || !plaque.trim()) errors.push(`wallPlaques["${wid}"] must be a non-empty string`)
        if (validWingIds.size && !validWingIds.has(wid)) warnings.push(`wallPlaques references unknown room "${wid}"`)
      }
    }
    if (Array.isArray(proposal.featuredWorkIds)) {
      for (const wid of proposal.featuredWorkIds) {
        if (validWorkIds.size && !validWorkIds.has(wid)) warnings.push(`featuredWorkIds references unknown work "${wid}"`)
      }
    }
    if (Array.isArray(proposal.featuredTextIds)) {
      for (const tid of proposal.featuredTextIds) {
        if (validTextIds.size && !validTextIds.has(tid)) warnings.push(`featuredTextIds references unknown text "${tid}"`)
      }
    }
    if (!proposal.ratifiedBy) warnings.push('missing Right 6 ratification field "ratifiedBy" (required before writing spatial/layout.json)')

    const normalized = {
      schemaVersion: 'cultural-agent.spatial/v1',
      ...(proposal.skin ? { skin: proposal.skin } : {}),
      ...(Array.isArray(proposal.roomOrder) ? { roomOrder: proposal.roomOrder } : {}),
      ...(Array.isArray(proposal.wingOrder) ? { wingOrder: proposal.wingOrder } : {}),
      ...(proposal.campusZones ? { campusZones: proposal.campusZones } : {}),
      ...(Array.isArray(proposal.hiddenWings) ? { hiddenWings: proposal.hiddenWings } : {}),
      ...(proposal.roomTitles ? { roomTitles: proposal.roomTitles } : {}),
      ...(proposal.roomLabels ? { roomLabels: proposal.roomLabels } : {}),
      ...(proposal.wallPlaques ? { wallPlaques: proposal.wallPlaques } : {}),
      ...(proposal.guideNotes && typeof proposal.guideNotes === 'object' ? { guideNotes: proposal.guideNotes } : {}),
      ...(typeof proposal.welcomeIntro === 'string' && proposal.welcomeIntro.trim() ? { welcomeIntro: proposal.welcomeIntro.trim() } : {}),
      ...(Array.isArray(proposal.featuredWorkIds) ? { featuredWorkIds: proposal.featuredWorkIds } : {}),
      ...(Array.isArray(proposal.featuredTextIds) ? { featuredTextIds: proposal.featuredTextIds } : {}),
      ...(Array.isArray(proposal.pinnedRulingRefs) ? { pinnedRulingRefs: proposal.pinnedRulingRefs } : {}),
      ...(proposal.ratifiedBy ? { ratifiedBy: proposal.ratifiedBy } : {}),
      ...(proposal.ratifiedAt ? { ratifiedAt: proposal.ratifiedAt } : {}),
      ...(proposal.supersedesCommit ? { supersedesCommit: proposal.supersedesCommit } : {}),
    }

    const activeTitles = Object.fromEntries((built?.rec?.places ?? []).map((p) => [p.id, p.title]))
    return {
      ok: errors.length === 0,
      dryRun: true,
      note: 'Read-only validation complete. No repository files were modified.',
      errors,
      warnings,
      activeWings: [...validWingIds],
      activeTitles,
      normalizedProposal: normalized,
    }
  }

  function getPackInfo() {
    const gitBuilt = hasGitRecord ? loadGitCached(false) : null
    return {
      pack: 'spatial-palace',
      layer: 3,
      version: SPATIAL_PACK_VERSION,
      frameworkUrl: process.env.SOL27_FRAMEWORK_URL || 'https://github.com/spirit-protocol/sol27',
      frameworkLabel: 'Made with sol27. Raise your own.',
      studioPreviewMode: false,
      schemas: {
        spatialLayout: 'cultural-agent.spatial/v1',
        spatialScene: 'cultural-agent.spatial-scene/v1',
        mediaPointer: 'cultural-agent.media-pointer.v1',
        roomView: ROOM_VIEW_SCHEMA_VERSION,
      },
      drivers: {
        gitRecord: {
          available: hasGitRecord,
          gitHead: gitBuilt?.sourceInfo?.gitHead ?? null,
          agentId: gitBuilt?.sourceInfo?.agentId ?? null,
          valid: gitBuilt?.validation?.ok ?? false,
          counts: gitBuilt?.validation?.counts ?? null,
          spatialExhibitions: gitBuilt?.rec?.syncMeta?.spatialExhibitions ?? [],
        },
        legacyPack: {
          available: Boolean(legacyPackDir && existsSync(legacyPackDir)),
        },
      },
      media: gitBuilt ? gitBuilt.mediaStats : sharedMedia.stats(),
    }
  }

  function collectPublicMediaHashes(rec) {
    const set = new Set()
    const addSha = (v) => {
      if (typeof v !== 'string') return
      const clean = v.trim().replace(/^sha256:/i, '').toLowerCase()
      if (/^[a-f0-9]{64}$/.test(clean)) set.add(clean)
    }
    const addUrl = (u) => {
      if (typeof u !== 'string') return
      const m = SHA256_EXTRACT_RE.exec(u)
      if (m) set.add(m[1].toLowerCase())
    }
    for (const w of rec?.works ?? []) {
      addSha(w.mediaPointer?.sha256)
      addSha(w.counterpartMediaPointer?.sha256)
      addSha(w.videoMediaPointer?.sha256)
      addSha(w.audioMediaPointer?.sha256)
      addUrl(w.image)
      addUrl(w.wallImage)
      addUrl(w.videoUrl)
      addUrl(w.audioUrl)
      addUrl(w.counterpartImage)
      for (const a of w.assets ?? []) addSha(a?.sha256)
    }
    for (const t of rec?.texts ?? []) {
      addSha(t.mediaPointer?.sha256)
      addUrl(t.image)
      addUrl(t.thumbUrl)
      for (const a of t.assets ?? []) addSha(a?.sha256)
    }
    for (const ex of rec?.exhibitions ?? []) {
      for (const m of ex.media ?? []) {
        addSha(m?.sha256)
        addUrl(m?.url)
      }
    }
    for (const p of rec?.places ?? []) {
      addUrl(p.frameImage)
    }
    return set
  }

  function isCuratedWorkMediaHash(hash) {
    const h = String(hash ?? '').trim().replace(/^sha256:/i, '').toLowerCase()
    if (!h || !hasGitRecord) return false
    const built = loadGitCached(false)
    if (!built._publicMediaHashes) {
      built._publicMediaHashes = collectPublicMediaHashes(built.rec)
    }
    return built._publicMediaHashes.has(h)
  }

  function isPublicMediaHash(hash) {
    const h = String(hash ?? '').trim().replace(/^sha256:/i, '').toLowerCase()
    if (!h) return false
    if (generations.isKnownCasHash(h)) return true
    return isCuratedWorkMediaHash(h)
  }

  return {
    listRecords,
    getRecord,
    getEntity,
    getLineage,
    search,
    getWalkManifest,
    getRoomView,
    getLlmsTxt,
    getDiff,
    validateLayoutProposal,
    getClaimsGraph,
    ensureLegacyLoaded,
    openMediaStream,
    readMediaByHash,
    isPublicMediaHash,
    isCuratedWorkMediaHash,
    hasGitRepo,
    generations,
    viewingRoom: viewingRoom?.available ? viewingRoom : null,
    getPackInfo,
    clearCache: () => gitCache.clear(),
  }
}
