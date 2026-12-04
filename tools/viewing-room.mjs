// Local-Preview Viewing Room Registry for sol27 Layer 3 Spatial Pack.
//
// HARD RELEASE GATE (NON-NEGOTIABLE):
//   Viewing Room is OFF by default and strictly restricted to local loopback preview
//   (127.0.0.1 / localhost). It MUST NOT be included in any public static bundle,
//   CloudFront export, S3 bucket, cloud snapshot, or deployed URL until all required
//   parties in `consent.requiredApprovals` have explicitly ratified public release.
//
// Keep VIEWING_ROOM_PUBLIC_RELEASE_APPROVED = false unless multi-party consent is ratified.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const VIEWING_ROOM_PUBLIC_RELEASE_APPROVED = false
export const VALID_AUTHORSHIP_TIERS = new Set(['primary-agent', 'hybrid-derivative', 'witness-external'])
export const VALID_VISIBILITY_SCOPES = new Set(['local-only', 'local-preview-only', 'stewards-review', 'public'])
export const DEFAULT_LOCAL_VIEWING_ROOM_CONFIG = ''

/**
 * Carbon Ruling #2 — Protocol-wide declarative multi-party consent gate.
 * Fail-closed:
 *   - visibility "local-only" / "local-preview-only": loopback preview only; never public/stewards.
 *   - visibility "stewards-review": requires includeStewards=true; never public/static/cloud.
 *   - visibility "public": requires EVERY party in consent.requiredApprovals to have an active
 *     approval (status === "approved", not "withdrawn"). For any "agent:*" party, the approval
 *     MUST cite a committed rulingRef in rulings/register.jsonl with ratified === true.
 */
export function evaluateFilmConsent(film, { rulings = [], isLoopbackOnly = false, includeStewards = false } = {}) {
  const rawVis = String(film?.visibility ?? 'local-only').trim().toLowerCase()
  const visibility = rawVis === 'local-preview-only' ? 'local-only' : rawVis
  const required = Array.isArray(film?.consent?.requiredApprovals) ? film.consent.requiredApprovals : []
  const approvals = Array.isArray(film?.consent?.approvals) ? film.consent.approvals : []

  const rulingIndex = new Map()
  for (const r of rulings ?? []) {
    if (!r || typeof r !== 'object') continue
    const key = String(r.ref ?? r.id ?? r.rulingRef ?? '').trim()
    if (key) rulingIndex.set(key, r)
  }

  const missingApprovals = []
  const withdrawnApprovals = []
  const verifiedApprovals = []

  for (const party of required) {
    const match = approvals.find((a) => a && a.party === party)
    if (!match) {
      missingApprovals.push(party)
      continue
    }
    const status = String(match.status ?? '').toLowerCase()
    if (status === 'withdrawn' || status === 'revoked' || status === 'denied') {
      withdrawnApprovals.push(party)
      continue
    }
    if (status !== 'approved' && status !== 'ratified') {
      missingApprovals.push(party)
      continue
    }
    if (party.startsWith('agent:')) {
      const ref = String(match.rulingRef ?? '').trim()
      const ruling = ref ? rulingIndex.get(ref) : null
      const rulingOk = Boolean(
        ruling &&
        ruling.ratified === true &&
        ruling.status !== 'withdrawn' &&
        (ruling.written_by === undefined || ruling.written_by === 'self'),
      )
      if (!rulingOk) {
        missingApprovals.push(`${party} (missing ratified rulingRef)`)
        continue
      }
    }
    verifiedApprovals.push(party)
  }

  const allConsentSatisfied = required.length > 0 && missingApprovals.length === 0 && withdrawnApprovals.length === 0

  if (visibility === 'local-only') {
    return {
      visibleInPublic: false,
      visibleInStewards: false,
      visibleInLocal: Boolean(isLoopbackOnly),
      visibility,
      allConsentSatisfied,
      missingApprovals,
      withdrawnApprovals,
      verifiedApprovals,
    }
  }
  if (visibility === 'stewards-review') {
    return {
      visibleInPublic: false,
      visibleInStewards: Boolean(includeStewards),
      visibleInLocal: Boolean(isLoopbackOnly),
      visibility,
      allConsentSatisfied,
      missingApprovals,
      withdrawnApprovals,
      verifiedApprovals,
    }
  }
  if (visibility === 'public') {
    const publicAllowed = allConsentSatisfied && withdrawnApprovals.length === 0
    return {
      visibleInPublic: publicAllowed,
      visibleInStewards: publicAllowed || Boolean(includeStewards),
      visibleInLocal: Boolean(isLoopbackOnly) || publicAllowed,
      visibility,
      allConsentSatisfied,
      missingApprovals,
      withdrawnApprovals,
      verifiedApprovals,
    }
  }
  return {
    visibleInPublic: false,
    visibleInStewards: false,
    visibleInLocal: false,
    visibility: 'local-only',
    allConsentSatisfied: false,
    missingApprovals: required,
    withdrawnApprovals,
    verifiedApprovals,
  }
}

function parseVttTime(raw) {
  const clean = String(raw ?? '').trim().replace(',', '.')
  const parts = clean.split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return parts[0] ?? 0
}

export function formatRuntime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

export function parseChaptersVtt(vttText) {
  const cues = []
  const blocks = String(vttText ?? '').replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
    if (!lines.length || /^WEBVTT\b/i.test(lines[0]) || /^NOTE\b/i.test(lines[0])) continue
    const timeIdx = lines.findIndex((l) => l.includes('-->'))
    if (timeIdx < 0) continue
    const [rawStart, rawEnd] = lines[timeIdx].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const title = lines.slice(timeIdx + 1).join(' ').trim()
    if (!title) continue
    cues.push({
      index: cues.length + 1,
      title,
      start: parseVttTime(rawStart),
      end: parseVttTime(rawEnd),
      startLabel: formatRuntime(parseVttTime(rawStart)),
    })
  }
  return cues
}

function resolveRefPath(rawPath, baseDir) {
  if (!rawPath || typeof rawPath !== 'string') return ''
  const expanded = rawPath.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded)
}

function readJsonReadOnly(p) {
  if (!p || !existsSync(p)) return null
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

function readTextReadOnly(p) {
  if (!p || !existsSync(p)) return null
  try { return readFileSync(p, 'utf8') } catch { return null }
}

function buildWallLabelFromManifest(manifest) {
  const parts = []
  if (manifest?.status) parts.push(String(manifest.status).trim())
  const sourceWork = manifest?.source?.work
  const words = manifest?.credits?.words
  if (sourceWork && words) {
    parts.push(`Made from the ${sourceWork}, with words by ${words}.`)
  } else if (sourceWork) {
    parts.push(`Made from the ${sourceWork}.`)
  }
  if (manifest?.credits?.film_by) {
    parts.push(`Film by ${manifest.credits.film_by}.`)
  }
  if (manifest?.credits?.family_photographs) {
    parts.push(`Family photographs: ${manifest.credits.family_photographs}.`)
  }
  return parts.join(' ').trim()
}

export function createViewingRoomRegistry({
  enabled = false,
  isLoopbackOnly = false,
  allowCloudWip = false,
  configPath = '',
  films: inlineFilms = null,
  roomId = 'viewing-room',
  roomTitle = 'Viewing Room',
} = {}) {
  // Hard safety gate: disabled by default, and refused outside loopback unless explicitly approved or cloud-WIP enabled.
  if (!enabled || (!isLoopbackOnly && !VIEWING_ROOM_PUBLIC_RELEASE_APPROVED && !allowCloudWip)) {
    return {
      available: false,
      localPreviewOnly: true,
      publicReleaseApproved: VIEWING_ROOM_PUBLIC_RELEASE_APPROVED,
      roomId,
      roomTitle,
      wallLabel: '',
      listFilms: () => [],
      getFilm: () => null,
      getFilmManifest: () => null,
      getFilmJsonLd: () => null,
      getFilmTranscript: () => null,
      getFilmFile: () => null,
      readFilmShots: () => null,
      searchFilms: () => [],
    }
  }

  let cfg = null
  let baseDir = process.cwd()
  if (Array.isArray(inlineFilms)) {
    cfg = { roomId, roomTitle, films: inlineFilms }
  } else {
    const resolvedConfig = configPath || process.env.SOLWORLD_VIEWING_ROOM_CONFIG || DEFAULT_LOCAL_VIEWING_ROOM_CONFIG
    if (resolvedConfig && existsSync(resolvedConfig)) {
      cfg = readJsonReadOnly(resolvedConfig)
      baseDir = dirname(resolvedConfig)
    }
  }

  const rawList = Array.isArray(cfg?.films) ? cfg.films : []
  const resolvedRoomId = String(cfg?.roomId || roomId || 'viewing-room').trim()
  const resolvedRoomTitle = String(cfg?.roomTitle || roomTitle || 'Viewing Room').trim()
  const filmRecords = []
  const filmById = new Map()

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue
    const id = String(entry.id ?? '').trim()
    if (!id || !/^[a-z0-9][a-z0-9-_]*$/i.test(id)) continue

    const manifestPath = resolveRefPath(entry.manifestPath, baseDir)
    const videoPath = resolveRefPath(entry.videoPath, baseDir)
    const lightVideoPath = resolveRefPath(entry.lightVideoPath, baseDir)
    const externalVideoUrl = typeof entry.videoUrl === 'string' && entry.videoUrl.trim() ? entry.videoUrl.trim() : ''
    const externalLightVideoUrl = typeof entry.lightVideoUrl === 'string' && entry.lightVideoUrl.trim() ? entry.lightVideoUrl.trim() : ''
    const captionsPath = resolveRefPath(entry.captionsPath, baseDir)
    const chaptersPath = resolveRefPath(entry.chaptersPath, baseDir)
    const jsonldPath = resolveRefPath(entry.jsonldPath, baseDir)
    const transcriptPath = resolveRefPath(entry.transcriptPath, baseDir)

    if (!manifestPath || !existsSync(manifestPath)) continue
    const hasLocalVideo = Boolean(videoPath && existsSync(videoPath))
    if (!hasLocalVideo && !externalVideoUrl) continue

    const manifest = readJsonReadOnly(manifestPath)
    if (!manifest) continue

    const chaptersVttText = chaptersPath ? readTextReadOnly(chaptersPath) : null
    const vttChapters = chaptersVttText ? parseChaptersVtt(chaptersVttText) : []
    const fallbackChapters = Array.isArray(manifest.chapters)
      ? manifest.chapters.map((c, idx) => ({
          index: idx + 1,
          title: c.title,
          start: Number(c.start) || 0,
          end: Number(c.end) || 0,
          startLabel: formatRuntime(c.start),
        }))
      : []
    const chapters = vttChapters.length > 0 ? vttChapters : fallbackChapters

    const runtimeSeconds = Number(manifest.runtime_seconds) || 0
    const videoBytes = hasLocalVideo ? statSync(videoPath).size : (Number(entry.videoBytes) || 0)
    const hasLightVideo = Boolean((lightVideoPath && existsSync(lightVideoPath)) || externalLightVideoUrl)
    const lightVideoBytes = lightVideoPath && existsSync(lightVideoPath)
      ? statSync(lightVideoPath).size
      : (Number(entry.lightVideoBytes) || 0)
    const hasCaptions = Boolean(captionsPath && existsSync(captionsPath))
    const hasChapters = Boolean(chaptersPath && existsSync(chaptersPath))
    const hasJsonLd = Boolean(jsonldPath && existsSync(jsonldPath))
    const hasTranscript = Boolean(transcriptPath && existsSync(transcriptPath))

    const enc = encodeURIComponent(id)
    const rawTier = String(entry.authorshipTier ?? 'hybrid-derivative').trim()
    const authorshipTier = VALID_AUTHORSHIP_TIERS.has(rawTier) ? rawTier : 'hybrid-derivative'
    const writtenBy = entry.written_by ?? (
      authorshipTier === 'primary-agent'
        ? 'self'
        : authorshipTier === 'witness-external'
          ? 'person'
          : 'second_writer'
    )
    const catalogSpine = authorshipTier === 'witness-external' ? 'witness/witness.jsonl' : 'works/works.jsonl'
    const consentEval = evaluateFilmConsent(entry, { isLoopbackOnly })
    const primaryVideoUrl = externalVideoUrl || `./api/viewing-room/films/${enc}/video.mp4`
    const secondaryVideoUrl = externalLightVideoUrl || (hasLightVideo ? `./api/viewing-room/films/${enc}/video-light.mp4` : '')

    const assets = [
      {
        role: externalVideoUrl ? 'web-720p' : 'master-1080p',
        mime: 'video/mp4',
        bytes: videoBytes,
        url: primaryVideoUrl,
      },
      ...(hasLightVideo ? [{
        role: 'web-540p',
        mime: 'video/mp4',
        bytes: lightVideoBytes,
        url: secondaryVideoUrl,
      }] : []),
    ]

    const isLocalOnly = !allowCloudWip && consentEval.visibility === 'local-only'
    const summary = {
      id,
      kind: 'film',
      address: `#/film/${id}`,
      authorshipTier,
      written_by: writtenBy,
      catalogSpine,
      visibility: allowCloudWip ? 'work-in-progress' : consentEval.visibility,
      workInProgress: Boolean(entry.workInProgress || allowCloudWip || !consentEval.visibleInPublic),
      consent: {
        requiredApprovals: Array.isArray(entry.consent?.requiredApprovals) ? entry.consent.requiredApprovals : [],
        allConsentSatisfied: consentEval.allConsentSatisfied,
        missingApprovals: consentEval.missingApprovals,
        withdrawnApprovals: consentEval.withdrawnApprovals,
      },
      title: String(manifest.title ?? id),
      status: String(entry.statusLabel ?? manifest.status ?? 'Work in progress.'),
      runtimeSeconds,
      runtimeLabel: formatRuntime(runtimeSeconds),
      language: String(manifest.language ?? 'en'),
      picture: manifest.picture ?? null,
      source: manifest.source ?? null,
      credits: manifest.credits ?? null,
      rulesKept: Array.isArray(manifest.rules_kept) ? manifest.rules_kept : [],
      madeWith: manifest.made_with ?? null,
      wallLabel: buildWallLabelFromManifest(manifest),
      chapters,
      chapterCount: chapters.length,
      shotCount: Array.isArray(manifest.shots) ? manifest.shots.length : 0,
      localPreviewOnly: isLocalOnly,
      publicReleaseApproved: Boolean(consentEval.visibleInPublic && VIEWING_ROOM_PUBLIC_RELEASE_APPROVED),
      videoBytes,
      lightVideoBytes,
      assets,
      urls: {
        video: primaryVideoUrl,
        ...(hasLightVideo ? { lightVideo: secondaryVideoUrl } : {}),
        ...(hasCaptions ? { captions: `./api/viewing-room/films/${enc}/captions.vtt` } : {}),
        ...(hasChapters ? { chapters: `./api/viewing-room/films/${enc}/chapters.vtt` } : {}),
        manifest: `./api/viewing-room/films/${enc}/manifest.json`,
        ...(hasJsonLd ? { jsonld: `./api/viewing-room/films/${enc}/film.jsonld` } : {}),
        ...(hasTranscript ? { transcript: `./api/viewing-room/films/${enc}/transcript.md` } : {}),
      },
    }

    const internal = {
      id,
      summary,
      redirects: {
        video: externalVideoUrl,
        'light-video': externalLightVideoUrl,
      },
      paths: {
        manifest: manifestPath,
        video: hasLocalVideo ? videoPath : '',
        'light-video': lightVideoPath && existsSync(lightVideoPath) ? lightVideoPath : '',
        captions: hasCaptions ? captionsPath : '',
        chapters: hasChapters ? chaptersPath : '',
        jsonld: hasJsonLd ? jsonldPath : '',
        transcript: hasTranscript ? transcriptPath : '',
      },
    }
    filmRecords.push(internal)
    filmById.set(id, internal)
  }

  const available = filmRecords.length > 0
  const lead = filmRecords[0]?.summary ?? null
  const roomWallLabel = lead
    ? `${lead.title} (${lead.runtimeLabel}) — ${lead.wallLabel}`
    : ''

  function getFilm(id) {
    return filmById.get(String(id ?? '').trim())?.summary ?? null
  }

  function getFilmManifest(id) {
    const rec = filmById.get(String(id ?? '').trim())
    if (!rec) return null
    return readJsonReadOnly(rec.paths.manifest)
  }

  function getFilmJsonLd(id) {
    const rec = filmById.get(String(id ?? '').trim())
    if (!rec) return null
    return rec.paths.jsonld ? readJsonReadOnly(rec.paths.jsonld) : null
  }

  function getFilmTranscript(id) {
    const rec = filmById.get(String(id ?? '').trim())
    if (!rec) return null
    return rec.paths.transcript ? readTextReadOnly(rec.paths.transcript) : null
  }

  function getFilmFile(id, kind) {
    const rec = filmById.get(String(id ?? '').trim())
    if (!rec) return null
    const MIME = {
      video: 'video/mp4',
      'light-video': 'video/mp4',
      captions: 'text/vtt; charset=utf-8',
      chapters: 'text/vtt; charset=utf-8',
      manifest: 'application/json; charset=utf-8',
      jsonld: 'application/ld+json; charset=utf-8',
      transcript: 'text/markdown; charset=utf-8',
    }
    const p = rec.paths[kind]
    if (p && MIME[kind] && existsSync(p)) return { path: p, mime: MIME[kind] }
    const redir = rec.redirects?.[kind]
    if (redir && MIME[kind]) return { redirectUrl: redir, mime: MIME[kind] }
    return null
  }

  function parseTimeRangeFilter(timeRange) {
    if (!timeRange) return null
    if (typeof timeRange === 'object') {
      const start = Number(timeRange.start)
      const end = Number(timeRange.end)
      if (Number.isFinite(start) && Number.isFinite(end)) return { start, end }
      return null
    }
    const m = /^\s*([0-9:.]+)\s*[-–]\s*([0-9:.]+)\s*$/.exec(String(timeRange))
    if (!m) return null
    return { start: parseVttTime(m[1]), end: parseVttTime(m[2]) }
  }

  function readFilmShots(id, { chapter = null, timeRange = null, includeTranscript = false, includeJsonLd = false } = {}) {
    const rec = filmById.get(String(id ?? '').trim())
    if (!rec) return null
    const manifest = readJsonReadOnly(rec.paths.manifest)
    if (!manifest) return null
    const allShots = Array.isArray(manifest.shots) ? manifest.shots : []
    const chNum = chapter !== null && chapter !== undefined && chapter !== '' ? Number(chapter) : null
    const tr = parseTimeRangeFilter(timeRange)
    let shots = Number.isFinite(chNum) ? allShots.filter((s) => Number(s.chapter) === chNum) : allShots
    if (tr) {
      shots = shots.filter((s) => Number(s.end ?? s.start ?? 0) >= tr.start && Number(s.start ?? 0) <= tr.end)
    }
    return {
      id: rec.id,
      address: `#/film/${rec.id}`,
      room: resolvedRoomId,
      authorshipTier: rec.summary.authorshipTier,
      written_by: rec.summary.written_by,
      catalogSpine: rec.summary.catalogSpine,
      visibility: rec.summary.visibility,
      localPreviewOnly: rec.summary.localPreviewOnly,
      publicReleaseApproved: rec.summary.publicReleaseApproved,
      title: manifest.title,
      status: manifest.status,
      runtimeSeconds: manifest.runtime_seconds,
      runtimeLabel: rec.summary.runtimeLabel,
      picture: manifest.picture ?? null,
      source: manifest.source ?? null,
      credits: manifest.credits ?? null,
      rulesKept: manifest.rules_kept ?? [],
      madeWith: manifest.made_with ?? null,
      chapters: rec.summary.chapters,
      filterChapter: Number.isFinite(chNum) ? chNum : null,
      filterTimeRange: tr,
      shotCount: shots.length,
      totalShots: allShots.length,
      shots,
      assets: rec.summary.assets,
      urls: rec.summary.urls,
      ...(includeTranscript ? { transcript: getFilmTranscript(rec.id) } : {}),
      ...(includeJsonLd ? { jsonld: getFilmJsonLd(rec.id) } : {}),
    }
  }

  function searchFilms(query, limit = 10) {
    const tokens = String(query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!tokens.length) return []
    const hits = []
    for (const rec of filmRecords) {
      const manifest = readJsonReadOnly(rec.paths.manifest)
      const haystack = [
        rec.summary.title,
        rec.summary.status,
        rec.summary.wallLabel,
        rec.summary.credits?.film_by,
        rec.summary.credits?.words,
        ...(rec.summary.chapters ?? []).map((c) => c.title),
        ...((manifest?.shots ?? []).flatMap((s) => s.sentences ?? [])),
      ].filter(Boolean).join('\n').toLowerCase()
      if (!tokens.every((t) => haystack.includes(t))) continue
      const matchingShot = (manifest?.shots ?? []).find((s) =>
        (s.sentences ?? []).some((line) => tokens.some((t) => line.toLowerCase().includes(t))),
      )
      hits.push({
        kind: 'film',
        id: rec.id,
        address: `#/film/${rec.id}`,
        title: rec.summary.title,
        subtitle: `${rec.summary.runtimeLabel} · ${rec.summary.status}`,
        excerpt: matchingShot?.sentences?.[0] ?? rec.summary.wallLabel,
        placeId: resolvedRoomId,
        localPreviewOnly: !allowCloudWip,
        score: 85,
      })
      if (hits.length >= limit) break
    }
    return hits
  }

  return {
    available,
    localPreviewOnly: !allowCloudWip,
    workInProgress: Boolean(allowCloudWip),
    unlisted: Boolean(cfg?.unlisted ?? allowCloudWip),
    publicReleaseApproved: VIEWING_ROOM_PUBLIC_RELEASE_APPROVED,
    roomId: resolvedRoomId,
    roomTitle: resolvedRoomTitle,
    wallLabel: roomWallLabel,
    listFilms: () => filmRecords.map((r) => r.summary),
    getFilm,
    getFilmManifest,
    getFilmJsonLd,
    getFilmTranscript,
    getFilmFile,
    readFilmShots,
    searchFilms,
  }
}
