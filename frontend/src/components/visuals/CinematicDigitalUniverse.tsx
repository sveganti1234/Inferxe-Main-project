import { useEffect, useRef, type RefObject } from 'react'
import './CinematicDigitalUniverse.css'

interface InternalFilament {
  /** Base spherical inclination & phase of each flowing internal plasma filament. */
  tiltX: number
  tiltY: number
  tiltZ: number
  speed: number
  phase: number
  highlight: boolean
  radiusRatio: number
}

interface OrbitalRing {
  radiusRatio: number
  tiltX: number
  tiltZ: number
  spinSpeed: number
  phase: number
  pulseSpeed: number
  alpha: number
  highlight: boolean
}

interface OrbitParticle {
  radiusRatio: number
  tiltX: number
  tiltZ: number
  angle: number
  angularSpeed: number
  size: number
  alpha: number
  highlight: boolean
  drifter: boolean
  driftCycle: number
  driftProgress: number
}

interface BackgroundParticle {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  alpha: number
  phase: number
  highlight: boolean
}

/** Seven 3D spherical-geodesic plasma filaments rotating inside the volumetric energy sphere. */
const INTERNAL_FILAMENTS: readonly InternalFilament[] = [
  { tiltX: 0.42, tiltY: 0.15, tiltZ: 0.25, speed: 0.18, phase: 0.0, highlight: true, radiusRatio: 0.9 },
  { tiltX: -0.68, tiltY: 0.4, tiltZ: -0.32, speed: -0.14, phase: 1.1, highlight: true, radiusRatio: 0.84 },
  { tiltX: 1.05, tiltY: -0.35, tiltZ: 0.58, speed: 0.12, phase: 2.2, highlight: false, radiusRatio: 0.94 },
  { tiltX: -0.25, tiltY: 0.88, tiltZ: 0.12, speed: 0.16, phase: 3.4, highlight: false, radiusRatio: 0.78 },
  { tiltX: 0.78, tiltY: 0.65, tiltZ: -0.64, speed: -0.11, phase: 4.5, highlight: true, radiusRatio: 0.88 },
  { tiltX: -1.12, tiltY: -0.22, tiltZ: 0.42, speed: 0.15, phase: 5.3, highlight: false, radiusRatio: 0.72 },
  { tiltX: 0.12, tiltY: -0.96, tiltZ: -0.18, speed: -0.17, phase: 0.65, highlight: true, radiusRatio: 0.96 },
] as const

/** Three translucent 3D orbital energy rings at staggered inclinations and depths. */
const ORBITAL_RINGS: readonly OrbitalRing[] = [
  { radiusRatio: 1.32, tiltX: 1.18, tiltZ: -0.28, spinSpeed: 0.16, phase: 0.2, pulseSpeed: 0.75, alpha: 0.42, highlight: true },
  { radiusRatio: 1.54, tiltX: 0.82, tiltZ: 0.62, spinSpeed: -0.11, phase: 2.1, pulseSpeed: 0.55, alpha: 0.3, highlight: false },
  { radiusRatio: 1.76, tiltX: 1.32, tiltZ: -0.74, spinSpeed: 0.08, phase: 4.0, pulseSpeed: 0.45, alpha: 0.22, highlight: true },
] as const

/** Deterministic PRNG for repeatable initial starfield & orbital layouts (no jitter on mount). */
function makeRng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (1664525 * s + 1013904223) >>> 0
    return s / 4294967296
  }
}

/** Rotate 3D vector around X then Z, optionally preceded by Y spin. */
function projectOrbitPoint(
  r: number,
  theta: number,
  tiltX: number,
  tiltZ: number,
): { x: number; y: number; z: number } {
  const px = r * Math.cos(theta)
  const py = 0
  const pz = r * Math.sin(theta)

  // Rotate around X
  const cosX = Math.cos(tiltX)
  const sinX = Math.sin(tiltX)
  const y1 = py * cosX - pz * sinX
  const z1 = py * sinX + pz * cosX

  // Rotate around Z
  const cosZ = Math.cos(tiltZ)
  const sinZ = Math.sin(tiltZ)
  const x2 = px * cosZ - y1 * sinZ
  const y2 = px * sinZ + y1 * cosZ

  return { x: x2, y: y2, z: z1 }
}

/** Project 3D point inside sphere with Y, X, Z Euler rotation for organic multi-axis plasma curves. */
function projectSpherePoint(
  r: number,
  theta: number,
  spinY: number,
  tiltX: number,
  tiltZ: number,
): { x: number; y: number; z: number } {
  const baseX = r * Math.cos(theta)
  const baseZ = r * Math.sin(theta)

  // Spin around Y
  const cosY = Math.cos(spinY)
  const sinY = Math.sin(spinY)
  const x1 = baseX * cosY + baseZ * sinY
  const z1 = -baseX * sinY + baseZ * cosY

  // Tilt around X
  const cosX = Math.cos(tiltX)
  const sinX = Math.sin(tiltX)
  const y2 = -z1 * sinX
  const z2 = z1 * cosX

  // Tilt around Z
  const cosZ = Math.cos(tiltZ)
  const sinZ = Math.sin(tiltZ)
  return {
    x: x1 * cosZ - y2 * sinZ,
    y: x1 * sinZ + y2 * cosZ,
    z: z2,
  }
}

/**
 * Full-bleed dark emerald digital universe backdrop anchored by a large 3D volumetric
 * emerald energy sphere with layered internal energy flow, translucent orbital rings,
 * expanding waves, volumetric rays, and orbiting particles.
 */
export function CinematicDigitalUniverse({ hostRef }: { hostRef?: RefObject<HTMLElement | null> }) {
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const rootEl = rootRef.current
    const canvas = canvasRef.current
    if (!rootEl || !canvas) return

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const mq = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null
    let reducedMotion = mq?.matches ?? false

    let width = 0
    let height = 0
    let dpr = 1
    let rafId = 0
    let lastTs = 0
    const pointer = { currentX: 72, currentY: 49, targetX: 72, targetY: 49, active: false }

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      width = Math.max(1, rect.width)
      height = Math.max(1, rect.height)
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    resize()

    const rng = makeRng(20261203)
    const isSmall = width < 640
    const orbitCount = isSmall ? 34 : width < 960 ? 52 : 76
    const bgCount = isSmall ? 20 : width < 960 ? 34 : 52

    const orbitParticles: OrbitParticle[] = Array.from({ length: orbitCount }, (_, i) => {
      const baseRing = ORBITAL_RINGS[i % ORBITAL_RINGS.length]
      return {
        radiusRatio: baseRing.radiusRatio + (rng() - 0.5) * 0.42,
        tiltX: baseRing.tiltX + (rng() - 0.5) * 0.52,
        tiltZ: baseRing.tiltZ + (rng() - 0.5) * 0.58,
        angle: rng() * Math.PI * 2,
        angularSpeed: (0.14 + rng() * 0.24) * (i % 4 === 0 ? -1 : 1),
        size: 0.9 + rng() * 1.9,
        alpha: 0.34 + rng() * 0.56,
        highlight: i % 3 === 0,
        drifter: i % 6 === 0,
        driftCycle: 7 + rng() * 6,
        driftProgress: rng(),
      }
    })

    const bgParticles: BackgroundParticle[] = Array.from({ length: bgCount }, (_, i) => ({
      x: rng() * width,
      y: rng() * height,
      vx: (rng() - 0.5) * 0.16,
      vy: (rng() - 0.5) * 0.13,
      size: 0.65 + rng() * 1.35,
      alpha: 0.16 + rng() * 0.3,
      phase: rng() * Math.PI * 2,
      highlight: i % 5 === 0,
    }))

    const sphereGeometry = () => {
      if (width <= 640) {
        return { cx: width * 0.5, cy: height * 0.75, radius: Math.min(width * 0.24, 102) }
      }
      if (width <= 920) {
        return { cx: width * 0.52, cy: height * 0.72, radius: Math.min(width * 0.19, 134) }
      }
      return {
        cx: width * 0.72,
        cy: height * 0.49,
        radius: Math.max(122, Math.min(height * 0.31, width * 0.145, 190)),
      }
    }

    const drawParticleDot = (x: number, y: number, r: number, alpha: number, highlight: boolean) => {
      const leftMask = width > 920 ? Math.min(1, Math.max(0.16, (x - width * 0.08) / (width * 0.42))) : 1
      const finalAlpha = Math.max(0, Math.min(1, alpha * leftMask))
      if (finalAlpha <= 0.015) return

      if (highlight && r > 1.2) {
        ctx.fillStyle = `rgba(77, 224, 160, ${finalAlpha * 0.26})`
        ctx.beginPath()
        ctx.arc(x, y, r * 2.9, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.fillStyle = highlight
        ? `rgba(139, 245, 192, ${finalAlpha})`
        : `rgba(77, 224, 160, ${finalAlpha})`
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()
    }

    const drawRingHalf = (
      cx: number,
      cy: number,
      sphereR: number,
      ring: OrbitalRing,
      nowSec: number,
      frontHalf: boolean,
    ) => {
      const r = sphereR * ring.radiusRatio
      const steps = 80
      const pulse = 0.78 + 0.22 * Math.sin(nowSec * ring.pulseSpeed + ring.phase)
      const wobble = 0.045 * Math.sin(nowSec * 0.3 + ring.phase)
      const pulseAngle = (ring.phase + nowSec * ring.spinSpeed) % (Math.PI * 2)

      ctx.lineCap = 'round'
      for (let i = 0; i < steps; i++) {
        const t0 = (i / steps) * Math.PI * 2
        const t1 = ((i + 1) / steps) * Math.PI * 2
        const p0 = projectOrbitPoint(r, t0, ring.tiltX + wobble, ring.tiltZ)
        const p1 = projectOrbitPoint(r, t1, ring.tiltX + wobble, ring.tiltZ)
        const zMid = (p0.z + p1.z) * 0.5
        const isFront = zMid >= 0
        if (isFront !== frontHalf) continue

        // Energy surge highlight gliding along each ring
        let angDist = Math.abs(((t0 - pulseAngle + Math.PI * 3) % (Math.PI * 2)) - Math.PI)
        angDist = Math.min(angDist, Math.PI * 2 - angDist)
        const crest = Math.max(0, 1 - angDist / 0.85)
        const depthFade = frontHalf ? 0.85 + 0.15 * (zMid / r) : 0.24 + 0.16 * (1 + zMid / r)
        const strokeAlpha = Math.min(0.9, (ring.alpha * depthFade * pulse) + crest * (frontHalf ? 0.36 : 0.1))

        ctx.strokeStyle = crest > 0.35 && frontHalf
          ? `rgba(139, 245, 192, ${strokeAlpha})`
          : ring.highlight
            ? `rgba(77, 224, 160, ${strokeAlpha})`
            : `rgba(11, 143, 91, ${strokeAlpha})`
        ctx.lineWidth = (frontHalf ? 1.35 : 0.95) + crest * (frontHalf ? 1.15 : 0.35)
        ctx.beginPath()
        ctx.moveTo(cx + p0.x, cy + p0.y)
        ctx.lineTo(cx + p1.x, cy + p1.y)
        ctx.stroke()
      }
    }

    const drawEnergySphere = (cx: number, cy: number, R: number, nowSec: number) => {
      const breath = 1 + 0.022 * Math.sin(nowSec * 0.85)
      const rSphere = Math.max(1, R * breath)

      // 1. Expanding distorted energy waves rippling outward around the sphere
      for (let w = 0; w < 2; w++) {
        const waveCycle = ((nowSec * 0.14 + w * 0.5) % 1)
        const waveR = rSphere * (0.98 + waveCycle * 0.86)
        const waveAlpha = (1 - waveCycle) * 0.24 * Math.sin(waveCycle * Math.PI)
        if (waveAlpha > 0.008) {
          ctx.strokeStyle = `rgba(77, 224, 160, ${waveAlpha})`
          ctx.lineWidth = 1.25
          ctx.beginPath()
          const segs = 64
          for (let s = 0; s <= segs; s++) {
            const a = (s / segs) * Math.PI * 2
            const distort = 1 + 0.025 * Math.sin(a * 4 + nowSec * 0.9 + w * 2)
            const wx = cx + Math.cos(a) * waveR * distort
            const wy = cy + Math.sin(a) * waveR * distort
            if (s === 0) ctx.moveTo(wx, wy)
            else ctx.lineTo(wx, wy)
          }
          ctx.closePath()
          ctx.stroke()
        }
      }

      // 2. Outer translucent energy shell (subtle volumetric corona just outside rSphere)
      const outerShell = ctx.createRadialGradient(
        cx - rSphere * 0.15, cy - rSphere * 0.15, rSphere * 0.72,
        cx, cy, rSphere * 1.14,
      )
      outerShell.addColorStop(0, 'rgba(6, 61, 41, 0)')
      outerShell.addColorStop(0.7, 'rgba(11, 143, 91, 0.16)')
      outerShell.addColorStop(0.88, 'rgba(77, 224, 160, 0.2)')
      outerShell.addColorStop(1, 'rgba(3, 9, 6, 0)')
      ctx.fillStyle = outerShell
      ctx.beginPath()
      ctx.arc(cx, cy, rSphere * 1.14, 0, Math.PI * 2)
      ctx.fill()

      // 3. Spherical body with 3D volumetric shading (deep obsidian-emerald rim + mint inner depth)
      const bodyGrad = ctx.createRadialGradient(
        cx - rSphere * 0.26, cy - rSphere * 0.24, rSphere * 0.06,
        cx, cy, rSphere,
      )
      bodyGrad.addColorStop(0, 'rgba(139, 245, 192, 0.48)')
      bodyGrad.addColorStop(0.24, 'rgba(77, 224, 160, 0.34)')
      bodyGrad.addColorStop(0.55, 'rgba(11, 143, 91, 0.44)')
      bodyGrad.addColorStop(0.82, 'rgba(6, 61, 41, 0.72)')
      bodyGrad.addColorStop(1, 'rgba(3, 14, 9, 0.88)')
      ctx.fillStyle = bodyGrad
      ctx.beginPath()
      ctx.arc(cx, cy, rSphere, 0, Math.PI * 2)
      ctx.fill()

      // 4. Clipped interior: swirling plasma caustics & 3D internal flowing energy filaments
      ctx.save()
      ctx.beginPath()
      ctx.arc(cx, cy, rSphere - 1, 0, Math.PI * 2)
      ctx.clip()

      // Internal drifting luminous plasma pockets
      const swirlX = cx + Math.cos(nowSec * 0.42) * rSphere * 0.18
      const swirlY = cy + Math.sin(nowSec * 0.36) * rSphere * 0.16
      const plasmaGrad = ctx.createRadialGradient(swirlX, swirlY, 0, swirlX, swirlY, rSphere * 0.68)
      plasmaGrad.addColorStop(0, 'rgba(139, 245, 192, 0.42)')
      plasmaGrad.addColorStop(0.42, 'rgba(77, 224, 160, 0.22)')
      plasmaGrad.addColorStop(1, 'rgba(6, 61, 41, 0)')
      ctx.fillStyle = plasmaGrad
      ctx.fillRect(cx - rSphere, cy - rSphere, rSphere * 2, rSphere * 2)

      // Counter-drifting deeper emerald energy current
      const swirl2X = cx - Math.cos(nowSec * 0.31) * rSphere * 0.22
      const swirl2Y = cy + Math.sin(nowSec * 0.47) * rSphere * 0.22
      const plasma2Grad = ctx.createRadialGradient(swirl2X, swirl2Y, 0, swirl2X, swirl2Y, rSphere * 0.62)
      plasma2Grad.addColorStop(0, 'rgba(77, 224, 160, 0.32)')
      plasma2Grad.addColorStop(0.55, 'rgba(11, 143, 91, 0.16)')
      plasma2Grad.addColorStop(1, 'rgba(3, 9, 6, 0)')
      ctx.fillStyle = plasma2Grad
      ctx.fillRect(cx - rSphere, cy - rSphere, rSphere * 2, rSphere * 2)

      // 3D geodesic plasma filaments flowing across the rotating sphere interior
      const segs = 56
      for (const f of INTERNAL_FILAMENTS) {
        const spin = f.phase + nowSec * f.speed
        const rf = rSphere * f.radiusRatio
        for (let i = 0; i < segs; i++) {
          const t0 = (i / segs) * Math.PI * 2
          const t1 = ((i + 1) / segs) * Math.PI * 2
          const p0 = projectSpherePoint(rf, t0, spin, f.tiltX + nowSec * 0.05, f.tiltZ)
          const p1 = projectSpherePoint(rf, t1, spin, f.tiltX + nowSec * 0.05, f.tiltZ)
          const zMid = (p0.z + p1.z) * 0.5
          const frontFactor = (zMid / rf + 1) * 0.5 // 0 (back) -> 1 (front)
          const flowWave = 0.55 + 0.45 * Math.sin(t0 * 2 - nowSec * 1.4 + f.phase)
          const lineAlpha = (0.08 + frontFactor * 0.48) * flowWave

          ctx.strokeStyle = f.highlight && frontFactor > 0.55
            ? `rgba(139, 245, 192, ${lineAlpha})`
            : `rgba(77, 224, 160, ${lineAlpha})`
          ctx.lineWidth = 0.75 + frontFactor * 1.15
          ctx.beginPath()
          ctx.moveTo(cx + p0.x, cy + p0.y)
          ctx.lineTo(cx + p1.x, cy + p1.y)
          ctx.stroke()
        }
      }

      // Soft inner core energy nucleus
      const nucleus = ctx.createRadialGradient(cx, cy, 0, cx, cy, rSphere * 0.34)
      nucleus.addColorStop(0, 'rgba(212, 255, 234, 0.52)')
      nucleus.addColorStop(0.45, 'rgba(139, 245, 192, 0.24)')
      nucleus.addColorStop(1, 'rgba(77, 224, 160, 0)')
      ctx.fillStyle = nucleus
      ctx.beginPath()
      ctx.arc(cx, cy, rSphere * 0.34, 0, Math.PI * 2)
      ctx.fill()

      ctx.restore()

      // 5. Fresnel surface rim light (luminous thin upper-left highlight fading around shadow rim)
      const rimGrad = ctx.createLinearGradient(
        cx - rSphere, cy - rSphere,
        cx + rSphere, cy + rSphere,
      )
      rimGrad.addColorStop(0, 'rgba(139, 245, 192, 0.62)')
      rimGrad.addColorStop(0.45, 'rgba(77, 224, 160, 0.26)')
      rimGrad.addColorStop(0.8, 'rgba(11, 143, 91, 0.14)')
      rimGrad.addColorStop(1, 'rgba(6, 61, 41, 0.34)')
      ctx.strokeStyle = rimGrad
      ctx.lineWidth = 1.6
      ctx.beginPath()
      ctx.arc(cx, cy, rSphere, 0, Math.PI * 2)
      ctx.stroke()

      // Outer faint translucent containment aura ring
      ctx.strokeStyle = 'rgba(77, 224, 160, 0.16)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.arc(cx, cy, rSphere * 1.055, 0, Math.PI * 2)
      ctx.stroke()
    }

    const renderFrame = (dt: number, nowSec: number, animate: boolean) => {
      ctx.clearRect(0, 0, width, height)
      const { cx, cy, radius } = sphereGeometry()

      // Smoothly lerp gentle cursor light
      if (animate && pointer.active) {
        pointer.currentX += (pointer.targetX - pointer.currentX) * 0.06
        pointer.currentY += (pointer.targetY - pointer.currentY) * 0.06
        rootEl.style.setProperty('--cdu-mx', `${pointer.currentX.toFixed(1)}%`)
        rootEl.style.setProperty('--cdu-my', `${pointer.currentY.toFixed(1)}%`)
      }

      // Pass 1: Background ambient particles across the dark universe
      for (const b of bgParticles) {
        if (animate) {
          b.x += b.vx * (dt * 60)
          b.y += b.vy * (dt * 60)
          if (b.x < -10) b.x = width + 10
          if (b.x > width + 10) b.x = -10
          if (b.y < -10) b.y = height + 10
          if (b.y > height + 10) b.y = -10
        }
        const twinkle = 0.68 + 0.32 * Math.sin(nowSec * 0.9 + b.phase)
        drawParticleDot(b.x, b.y, b.size, b.alpha * twinkle, b.highlight)
      }

      // Compute 3D orbital particle coordinates once so back & front depth-sort around the sphere cleanly
      const projectedOrbits = orbitParticles.map((op) => {
        if (animate) {
          op.angle = (op.angle + op.angularSpeed * dt) % (Math.PI * 2)
          if (op.drifter) {
            op.driftProgress = (op.driftProgress + dt / op.driftCycle) % 1
          }
        }
        const driftOffset = op.drifter ? Math.sin(op.driftProgress * Math.PI) * 0.45 : 0
        const r = radius * (op.radiusRatio + driftOffset)
        const pt = projectOrbitPoint(r, op.angle, op.tiltX, op.tiltZ)
        const driftFade = op.drifter ? Math.max(0.15, 1 - driftOffset * 1.4) : 1
        return { op, pt, r, driftFade }
      })

      // Pass 2: Back-half orbital rings & back-hemisphere orbiting particles (behind sphere)
      for (const ring of ORBITAL_RINGS) {
        drawRingHalf(cx, cy, radius, ring, nowSec, false)
      }
      for (const { op, pt, r, driftFade } of projectedOrbits) {
        if (pt.z >= 0) continue
        const depthAlpha = op.alpha * (0.28 + 0.26 * (1 + pt.z / r)) * driftFade
        drawParticleDot(cx + pt.x, cy + pt.y, op.size * 0.85, depthAlpha, op.highlight)
      }

      // Pass 3: Central 3D Volumetric Emerald Energy Sphere
      drawEnergySphere(cx, cy, radius, nowSec)

      // Pass 4: Front-half orbital rings & foreground orbiting particles (in front of sphere)
      for (const ring of ORBITAL_RINGS) {
        drawRingHalf(cx, cy, radius, ring, nowSec, true)
      }
      for (const { op, pt, r, driftFade } of projectedOrbits) {
        if (pt.z < 0) continue
        const depthAlpha = op.alpha * (0.72 + 0.28 * (pt.z / r)) * driftFade
        drawParticleDot(cx + pt.x, cy + pt.y, op.size * (0.95 + 0.2 * (pt.z / r)), depthAlpha, op.highlight)
      }
    }

    // Initial crisp static render
    renderFrame(0, 0, false)

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const startLoop = () => {
      stopLoop()
      if (reducedMotion || document.hidden) return
      lastTs = performance.now()
      const step = (ts: number) => {
        const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000))
        lastTs = ts
        renderFrame(dt, ts / 1000, true)
        rafId = requestAnimationFrame(step)
      }
      rafId = requestAnimationFrame(step)
    }

    startLoop()

    const onVisibilityChange = () => {
      if (document.hidden) stopLoop()
      else startLoop()
    }

    const onMotionChange = () => {
      reducedMotion = mq?.matches ?? false
      if (reducedMotion) {
        stopLoop()
        renderFrame(0, 0, false)
      } else {
        startLoop()
      }
    }

    const eventTarget = hostRef?.current ?? rootEl
    const onPointerMove = (e: PointerEvent) => {
      if (reducedMotion) return
      const rect = rootEl.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      const pctX = ((e.clientX - rect.left) / rect.width) * 100
      const pctY = ((e.clientY - rect.top) / rect.height) * 100
      pointer.targetX = pctX
      pointer.targetY = pctY
      const inVisualRegion = width <= 920 || pctX >= 42
      if (inVisualRegion && !pointer.active) {
        pointer.active = true
        rootEl.style.setProperty('--cdu-pointer', '1')
      } else if (!inVisualRegion && pointer.active) {
        pointer.active = false
        rootEl.style.setProperty('--cdu-pointer', '0')
      }
    }

    const onPointerLeave = () => {
      pointer.active = false
      rootEl.style.setProperty('--cdu-pointer', '0')
    }

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(() => {
        resize()
        if (reducedMotion) renderFrame(0, 0, false)
      })
      ro.observe(canvas)
    } else {
      window.addEventListener('resize', resize)
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    mq?.addEventListener('change', onMotionChange)
    eventTarget.addEventListener('pointermove', onPointerMove, { passive: true })
    eventTarget.addEventListener('pointerleave', onPointerLeave)

    return () => {
      stopLoop()
      ro?.disconnect()
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      mq?.removeEventListener('change', onMotionChange)
      eventTarget.removeEventListener('pointermove', onPointerMove)
      eventTarget.removeEventListener('pointerleave', onPointerLeave)
    }
  }, [hostRef])

  return (
    <div ref={rootRef} className="cdu" aria-hidden="true">
      <div className="cdu__fog" />
      <div className="cdu__rays" />

      <div className="cdu__core">
        <div className="cdu__core-bloom" />
        <div className="cdu__wave" />
        <div className="cdu__wave cdu__wave--delayed" />
        <div className="cdu__core-heart" />
      </div>

      <div className="cdu__cursor-light" />
      <canvas ref={canvasRef} className="cdu__canvas" />
      <div className="cdu__scrim" />
    </div>
  )
}
