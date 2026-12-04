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

export function loadFramedImageMaterial(url, fallbackTex, frameW = 1, frameH = 1, scope = null) {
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
    const tex = new THREE.Texture(img)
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
  img.src = url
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
