// Shared 3D Museum Room Kit (Three.js).
// Lazy-loaded ONLY when entering 3D mode (never imported by 2D surfaces).
import * as THREE from 'three'

export function createRoomScope() {
  let disposed = false
  const textures = new Set()
  const loaders = new Set()
  const cleanups = new Set()
  return {
    isDisposed: () => disposed,
    trackTexture(tex) {
      if (!tex) return tex
      if (disposed) { tex.dispose?.(); return tex }
      textures.add(tex)
      return tex
    },
    untrackTexture(tex) { if (tex) textures.delete(tex) },
    trackImage(img) { if (img && !disposed) loaders.add(img); return img },
    untrackImage(img) { if (img) loaders.delete(img) },
    onDispose(fn) { if (typeof fn === 'function' && !disposed) cleanups.add(fn) },
    dispose() {
      if (disposed) return
      disposed = true
      for (const img of loaders) { img.onload = null; img.onerror = null; img.src = '' }
      loaders.clear()
      for (const tex of textures) tex?.dispose?.()
      textures.clear()
      for (const fn of cleanups) { try { fn() } catch { /* noop */ } }
      cleanups.clear()
    },
  }
}

export function makeCanvasTexture(w, h, drawFn, scope = null) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  drawFn(c.getContext('2d'), w, h)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.anisotropy = 8
  scope?.trackTexture?.(tex)
  return tex
}

export function fitCanvasLine(ctx, text, maxW) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean || maxW <= 0) return ''
  if (ctx.measureText(clean).width <= maxW) return clean
  const ell = '…'
  if (ctx.measureText(ell).width > maxW) return ''
  let lo = 0
  let hi = clean.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (ctx.measureText(`${clean.slice(0, mid).trimEnd()}${ell}`).width <= maxW) lo = mid
    else hi = mid - 1
  }
  return lo > 0 ? `${clean.slice(0, lo).trimEnd()}${ell}` : ell
}

function splitLongToken(ctx, token, maxW) {
  if (ctx.measureText(token).width <= maxW) return [token]
  const chunks = []
  let rest = token
  while (rest.length > 0) {
    if (ctx.measureText(rest).width <= maxW) { chunks.push(rest); break }
    let lo = 1
    let hi = rest.length - 1
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (ctx.measureText(rest.slice(0, mid)).width <= maxW) lo = mid
      else hi = mid - 1
    }
    chunks.push(rest.slice(0, lo))
    rest = rest.slice(lo)
  }
  return chunks
}

export function wrapCanvasText(ctx, text, x, y, maxW, lineH, maxLines = 12) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw || maxW <= 0 || maxLines <= 0) return 0
  const tokens = []
  for (const word of raw.split(' ')) {
    if (word) tokens.push(...splitLongToken(ctx, word, maxW))
  }
  if (!tokens.length) return 0

  const lines = []
  let cur = ''
  let truncated = false
  for (const tok of tokens) {
    const test = cur ? `${cur} ${tok}` : tok
    if (cur && ctx.measureText(test).width > maxW) {
      if (lines.length === maxLines - 1) {
        lines.push(fitCanvasLine(ctx, `${cur} ${tok}`, maxW))
        truncated = true
        cur = ''
        break
      }
      lines.push(cur)
      cur = tok
    } else {
      cur = test
    }
  }
  if (!truncated && cur) {
    if (lines.length < maxLines) lines.push(cur)
    else if (lines.length > 0) lines[lines.length - 1] = fitCanvasLine(ctx, `${lines.at(-1)} ${cur}`, maxW)
  }
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, y + i * lineH)
  return lines.length
}

export function applyCoverFraming(tex, frameW = 1, frameH = 1) {
  const imgW = tex?.image?.naturalWidth || tex?.image?.width || 0
  const imgH = tex?.image?.naturalHeight || tex?.image?.height || 0
  if (!imgW || !imgH || !frameW || !frameH) return
  const imgAspect = imgW / imgH
  const frameAspect = frameW / frameH
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping
  if (Math.abs(imgAspect - frameAspect) < 0.01) {
    tex.repeat.set(1, 1); tex.offset.set(0, 0); return
  }
  if (imgAspect > frameAspect) {
    const repeatX = frameAspect / imgAspect
    tex.repeat.set(repeatX, 1)
    tex.offset.set((1 - repeatX) / 2, 0)
  } else {
    const repeatY = imgAspect / frameAspect
    const topWeight = imgAspect < 0.85 ? 0.86 : 0.76
    tex.repeat.set(1, repeatY)
    tex.offset.set(0, (1 - repeatY) * topWeight)
  }
}

export function renderMonochromeCanvas(img, { maxDim = 1024, contrast = 1.06 } = {}) {
  if (!img || typeof document === 'undefined') return img
  const natW = img.naturalWidth || img.width || 512
  const natH = img.naturalHeight || img.height || 512
  const scale = Math.min(1, maxDim / Math.max(natW, natH))
  const w = Math.max(1, Math.round(natW * scale))
  const h = Math.max(1, Math.round(natH * scale))
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')
  if (!ctx) return img
  try {
    ctx.filter = `grayscale(100%) contrast(${contrast})`
    ctx.drawImage(img, 0, 0, w, h)
    ctx.filter = 'none'
    // Fallback check: if runtime/browser ignores ctx.filter, desaturate pixel data directly
    const probe = ctx.getImageData(Math.floor(w / 2), Math.floor(h / 2), 1, 1).data
    if (Math.abs(probe[0] - probe[1]) > 4 || Math.abs(probe[1] - probe[2]) > 4) {
      const id = ctx.getImageData(0, 0, w, h)
      const d = id.data
      for (let i = 0; i < d.length; i += 4) {
        const lum = Math.min(
          255,
          Math.max(0, Math.round((0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] - 128) * contrast + 128)),
        )
        d[i] = d[i + 1] = d[i + 2] = lum
      }
      ctx.putImageData(id, 0, 0)
    }
    return c
  } catch {
    return img
  }
}

export function loadFramedImageMaterial(url, fallbackTex, frameW = 1, frameH = 1, scope = null, opts = null) {
  if (fallbackTex && scope) scope.trackTexture(fallbackTex)
  const mat = new THREE.MeshBasicMaterial({ map: fallbackTex ?? null, toneMapped: false })
  if (!url || scope?.isDisposed?.()) return mat
  const img = new Image()
  img.crossOrigin = 'anonymous'
  scope?.trackImage?.(img)
  img.onload = () => {
    scope?.untrackImage?.(img)
    if (scope?.isDisposed?.()) return
    if (mat.map) { scope?.untrackTexture?.(mat.map); mat.map.dispose?.() }
    const source = opts?.monochrome ? renderMonochromeCanvas(img) : img
    const tex = new THREE.Texture(source)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.magFilter = THREE.LinearFilter
    tex.anisotropy = 8
    if (frameW && frameH) applyCoverFraming(tex, frameW, frameH)
    tex.needsUpdate = true
    scope?.trackTexture?.(tex)
    mat.map = tex
    mat.needsUpdate = true
  }
  img.onerror = () => scope?.untrackImage?.(img)
  if (opts?.defer) {
    // A nearby bay may still be behind the visitor. Wait for its first draw.
    opts.defer(() => {
      mat.onBeforeRender = () => {
        delete mat.onBeforeRender
        if (!scope?.isDisposed?.()) img.src = url
      }
    })
  } else img.src = url
  return mat
}

export function makePlasterTexture(baseHex = '#e2e1dc', scope = null) {
  return makeCanvasTexture(512, 512, (ctx, w, h) => {
    ctx.fillStyle = baseHex; ctx.fillRect(0, 0, w, h)
    let s = 41
    const r = () => { s = (s * 48271) % 2147483647; return s / 2147483647 }
    for (let i = 0; i < 3800; i++) {
      ctx.fillStyle = r() > 0.5 ? 'rgba(255,255,255,0.036)' : 'rgba(0,0,0,0.028)'
      ctx.fillRect(r() * w, r() * h, 2 + r() * 6, 2 + r() * 6)
    }
    const grad = ctx.createLinearGradient(0, 0, 0, h)
    grad.addColorStop(0, 'rgba(255,255,255,0.075)')
    grad.addColorStop(0.55, 'rgba(255,255,255,0.018)')
    grad.addColorStop(1, 'rgba(0,0,0,0.10)')
    ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = 'rgba(0,0,0,0.045)'; ctx.lineWidth = 1
    ctx.beginPath(); ctx.moveTo(w - 1, 0); ctx.lineTo(w - 1, h); ctx.stroke()
  }, scope)
}

export function makeTiledFloorTexture(floorColor, strokeColor = 'rgba(255,255,255,0.06)', repeatX = 6, repeatY = 12, scope = null) {
  const tex = makeCanvasTexture(512, 512, (ctx, w, h) => {
    ctx.fillStyle = floorColor; ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = strokeColor; ctx.lineWidth = 2; ctx.strokeRect(0, 0, w, h)
  }, scope)
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.repeat.set(Math.max(1, Math.round(repeatX)), Math.max(1, Math.round(repeatY)))
  return tex
}

export function makeWireBorder(w, h, d, color, opacity = 1) {
  return new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
    new THREE.LineBasicMaterial({ color, ...(opacity < 1 ? { transparent: true, opacity } : {}) }),
  )
}

const LIGHTBOX_SURFACE_SET = new Set([
  'lightbox',
  'light-box',
  'light_box',
  'backlit',
  'backlit-lightbox',
  'duratrans',
])

const NON_LIGHTBOX_SURFACE_SET = new Set([
  'print',
  'matte-print',
  'photograph',
  'drawing',
  'paper',
  'screen',
  'video',
  'monitor',
  'projection',
  'display',
  'plinth-box',
  'plinth_box',
  'plinth',
  'box',
  'vitrine',
  'plaque',
  'text',
  'ruling',
])

const LIGHTBOX_META_RE =
  /\b(?:light\s*-?\s*box(?:es)?|back\s*-?\s*lit|duratrans|translite|illuminated\s+(?:transparency|plate|panel|frame|box|photograph|print)|translucent\s+acrylic|led\s+panel|quartz\s+diffuser)\b/i

function claimValText(v) {
  if (typeof v === 'string') return v.trim()
  if (v && typeof v === 'object') {
    if (typeof v.value === 'string') return v.value.trim()
    return Object.values(v).filter((x) => typeof x === 'string').join(' ').trim()
  }
  return ''
}

const MONOCHROME_TONE_SET = new Set([
  'black-and-white',
  'b&w',
  'bw',
  'monochrome',
  'grayscale',
  'greyscale',
])

export function isMonochromeWork(work, item = null, { isCounterpart = false } = {}) {
  if (!work && !item) return false
  const cpObj =
    (item?.counterpart && typeof item.counterpart === 'object' ? item.counterpart : null) ??
    (work?.counterpart && typeof work.counterpart === 'object' ? work.counterpart : null)
  const rawTone = isCounterpart
    ? (cpObj?.tone ?? item?.presentation?.tone ?? item?.tone ?? work?.presentation?.tone ?? work?.tone)
    : (item?.presentation?.tone ?? item?.tone ?? work?.presentation?.tone ?? work?.tone)
  if (typeof rawTone === 'string' && rawTone.trim()) {
    const key = rawTone.trim().toLowerCase().replace(/\s+/g, '-')
    if (MONOCHROME_TONE_SET.has(key)) return true
    if (key === 'color' || key === 'colour' || key === 'full-color' || key === 'full-colour') return false
  }
  const explicitMono = [
    isCounterpart ? cpObj?.monochrome : undefined,
    item?.presentation?.monochrome,
    item?.monochrome,
    work?.presentation?.monochrome,
    work?.monochrome,
  ].find((v) => typeof v === 'boolean')
  return explicitMono === true
}

export function isBacklitLightboxWork(work, item = null) {
  if (!work && !item) return false
  const explicitRaw =
    item?.presentation?.surface ??
    item?.displaySurface ??
    item?.surface ??
    work?.presentation?.surface ??
    work?.displaySurface ??
    work?.surface
  if (typeof explicitRaw === 'string' && explicitRaw.trim()) {
    const key = explicitRaw.trim().toLowerCase().replace(/\s+/g, '-')
    if (LIGHTBOX_SURFACE_SET.has(key)) return true
    if (NON_LIGHTBOX_SURFACE_SET.has(key)) return false
  }
  const modality = String(work?.modality ?? '').trim().toLowerCase()
  if (work?.videoUrl || modality === 'film' || modality === 'video' || modality === 'motion') {
    return false
  }
  const meta = [
    claimValText(work?.medium),
    claimValText(work?.format ?? item?.format),
    claimValText(work?.physicalSpec),
  ]
    .filter(Boolean)
    .join(' ')
  if (LIGHTBOX_META_RE.test(meta)) return true
  const explicitLit =
    typeof item?.presentation?.lit === 'boolean'
      ? item.presentation.lit
      : typeof item?.lit === 'boolean'
        ? item.lit
        : typeof work?.presentation?.lit === 'boolean'
          ? work.presentation.lit
          : typeof work?.lit === 'boolean'
            ? work.lit
            : null
  if (explicitLit === true && !work?.liveEndpoint) return true
  return false
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100
}

function blendHexColor(fromHex, toHex, t) {
  const f = /^#?([a-f0-9]{6})$/i.exec(String(fromHex ?? '').trim())
  const b = /^#?([a-f0-9]{6})$/i.exec(String(toHex ?? '').trim())
  if (!f || !b) return fromHex
  const ratio = Math.max(0, Math.min(1, Number(t) || 0))
  const n1 = parseInt(f[1], 16)
  const n2 = parseInt(b[1], 16)
  const r = Math.round(((n1 >> 16) & 255) * (1 - ratio) + ((n2 >> 16) & 255) * ratio)
  const g = Math.round(((n1 >> 8) & 255) * (1 - ratio) + ((n2 >> 8) & 255) * ratio)
  const bl = Math.round((n1 & 255) * (1 - ratio) + (n2 & 255) * ratio)
  return `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`
}

export function computeLightboxRoomLighting({
  totalWallWorks = 0,
  lightboxCount = 0,
  hasPairedLightboxes = false,
  baseCeilingColor = '#f4f4f2',
} = {}) {
  const total = Math.max(0, Number(totalWallWorks) || 0)
  const lb = Math.max(0, Number(lightboxCount) || 0)
  const ratio = total > 0 ? Math.min(1, lb / total) : 0
  const dimFactor =
    lb > 0
      ? Math.min(0.92, hasPairedLightboxes ? Math.max(0.68, ratio) : ratio * 0.85)
      : 0

  return {
    lightboxCount: lb,
    hasPairedLightboxes: Boolean(hasPairedLightboxes),
    isLightboxGallery: lb > 0 && (Boolean(hasPairedLightboxes) || ratio >= 0.5),
    dimFactor: round2(dimFactor),
    ambientIntensity: round2(0.72 - 0.5 * dimFactor),
    keyIntensity: round2(0.62 - 0.44 * dimFactor),
    fillIntensity: round2(0.38 - 0.24 * dimFactor),
    warmAccentIntensity: round2(1.4 - 1.08 * dimFactor),
    ceilingColor: dimFactor > 0 ? blendHexColor(baseCeilingColor, '#1c1e24', dimFactor * 0.85) : baseCeilingColor,
    skylightColor: dimFactor > 0 ? blendHexColor('#fdfcf8', '#2a2d34', dimFactor * 0.9) : '#fdfcf8',
    skylightOpacity: round2(1.0 - 0.72 * dimFactor),
    lightboxPointIntensity: round2(0.55 + 0.55 * dimFactor),
    lightboxPointDistance: round2(3.0 + 1.4 * dimFactor),
  }
}

export function makeLightboxGlowTexture(scope = null) {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([255, 248, 236, 180])
    const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat)
    tex.needsUpdate = true
    scope?.trackTexture?.(tex)
    return tex
  }
  return makeCanvasTexture(128, 128, (ctx, w, h) => {
    const grad = ctx.createRadialGradient(w / 2, h / 2, w * 0.08, w / 2, h / 2, w * 0.5)
    grad.addColorStop(0, 'rgba(255, 251, 242, 0.85)')
    grad.addColorStop(0.55, 'rgba(255, 248, 235, 0.28)')
    grad.addColorStop(1, 'rgba(255, 248, 235, 0)')
    ctx.clearRect(0, 0, w, h)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)
  }, scope)
}

export function buildBacklitLightboxAssembly({
  width,
  height,
  depth = 0.095,
  faceMat,
  glowTex = null,
  addPointLight = true,
  lightIntensity = 0.85,
  lightDistance = 3.8,
  scope = null,
} = {}) {
  const group = new THREE.Group()
  group.name = 'backlit-lightbox'
  group.userData = {
    backlitLightbox: true,
    hasUnlitWhiteBorder: false,
    lightIntensity,
    lightDistance,
  }

  const housing = new THREE.Mesh(
    new THREE.BoxGeometry(width + 0.06, height + 0.06, depth),
    new THREE.MeshStandardMaterial({ color: 0x16171b, roughness: 0.44, metalness: 0.34 }),
  )
  housing.name = 'lightbox-housing'
  group.add(housing)

  const diffuser = new THREE.Mesh(
    new THREE.PlaneGeometry(width + 0.022, height + 0.022),
    new THREE.MeshBasicMaterial({
      color: 0xf7f5ee,
      transparent: true,
      opacity: 0.32,
      toneMapped: false,
    }),
  )
  diffuser.name = 'lightbox-diffuser'
  diffuser.position.z = depth / 2 + 0.002
  group.add(diffuser)

  if (faceMat) faceMat.toneMapped = false
  const face = new THREE.Mesh(new THREE.PlaneGeometry(width, height), faceMat)
  face.name = 'lightbox-face'
  face.position.z = depth / 2 + 0.008
  group.add(face)

  const resolvedGlowTex = glowTex ?? makeLightboxGlowTexture(scope)
  const halo = new THREE.Mesh(
    new THREE.PlaneGeometry(width + 0.38, height + 0.38),
    new THREE.MeshBasicMaterial({
      map: resolvedGlowTex,
      color: 0xfff8eb,
      transparent: true,
      opacity: 0.44,
      depthWrite: false,
      toneMapped: false,
    }),
  )
  halo.name = 'lightbox-halo'
  halo.position.z = -depth / 2 + 0.004
  group.add(halo)

  let light = null
  if (addPointLight) {
    light = new THREE.PointLight(0xfff8ec, lightIntensity, lightDistance, 2.0)
    light.name = 'lightbox-point-light'
    light.position.set(0, 0, depth / 2 + 0.32)
    group.add(light)
  }

  return { group, face, light, housing, diffuser, halo }
}

export function buildRoomShell(root, { width, depth, height, wallMat, endWallMat = null, floorMat, ceilingColor = '#f4f4f2', ceilingRoughness = 0.95 }) {
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), floorMat)
  floor.rotation.x = -Math.PI / 2; floor.position.set(0, 0, -depth / 2); root.add(floor)
  const eMat = endWallMat ?? wallMat
  const addWall = (w, h, x, y, z, ry, mat) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat)
    m.position.set(x, y, z); m.rotation.y = ry; root.add(m)
  }
  addWall(depth, height, -width / 2, height / 2, -depth / 2, Math.PI / 2, wallMat)
  addWall(depth, height, width / 2, height / 2, -depth / 2, -Math.PI / 2, wallMat)
  addWall(width, height, 0, height / 2, -depth, 0, eMat)
  addWall(width, height, 0, height / 2, 0, Math.PI, eMat)
  const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), new THREE.MeshStandardMaterial({ color: ceilingColor, roughness: ceilingRoughness }))
  ceiling.rotation.x = Math.PI / 2; ceiling.position.set(0, height, -depth / 2); root.add(ceiling)
}
