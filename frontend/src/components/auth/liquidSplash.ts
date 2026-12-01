/**
 * Emerald liquid-particle splash for the sign-in popup (canvas 2D, no dependencies).
 *
 * open:  a cluster at `origin` bursts into curved ribbon-like streams that flow to the card, slow down,
 *        and dissolve into its edges; a few droplets scatter off the streams.
 * close: particles lift off the card edges, stream back toward `origin` and scatter away.
 *
 * Each particle follows a cubic Bézier from origin to a point on the card's perimeter. Particles of one stream
 * share its bends, so together they read as a ribbon; per-particle offsets, delays and speeds plus a little
 * turbulence give the irregular, liquid look. Trails come from fading the canvas a bit every frame instead of
 * clearing it. The loop runs only while a play() is in progress and stops (and clears) when it ends.
 */

export interface SplashPoint { x: number; y: number }
export interface SplashRect { left: number; top: number; width: number; height: number }

interface Particle {
  // Bézier control points
  x0: number; y0: number; x1: number; y1: number; x2: number; y2: number; x3: number; y3: number
  nx: number; ny: number // unit normal to the overall direction, for turbulence
  delay: number; dur: number
  size: number; sprite: number; alpha: number
  wobble: number; phase: number; droplet: boolean
}

const COLOURS = ['#57E6A0', '#72E5AA', '#36CFA0', '#D9FFF0', '#176B4A']
// Share of particles per colour (mint-heavy, a few white highlights, some deep emerald for depth).
const COLOUR_WEIGHTS = [0.34, 0.26, 0.18, 0.08, 0.14]
const SPRITE = 24 // px, glow sprite size before scaling

function makeSprites(): HTMLCanvasElement[] {
  return COLOURS.map((c) => {
    const s = document.createElement('canvas')
    s.width = s.height = SPRITE
    const g = s.getContext('2d')
    if (!g) return s
    const grad = g.createRadialGradient(SPRITE / 2, SPRITE / 2, 0, SPRITE / 2, SPRITE / 2, SPRITE / 2)
    grad.addColorStop(0, c)
    grad.addColorStop(0.25, c)
    grad.addColorStop(1, 'rgba(0,0,0,0)')
    g.fillStyle = grad
    g.fillRect(0, 0, SPRITE, SPRITE)
    return s
  })
}

const rand = (a: number, b: number) => a + Math.random() * (b - a)
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5 // ~[-1,1], centre-weighted
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3)
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
function pickColour() {
  let r = Math.random()
  for (let i = 0; i < COLOUR_WEIGHTS.length; i++) {
    r -= COLOUR_WEIGHTS[i]
    if (r <= 0) return i
  }
  return 0
}

/** Point at fraction p (0..1) along the rectangle's perimeter, clockwise from the top-left corner. */
function perimeterPoint(r: SplashRect, p: number): SplashPoint {
  const len = 2 * (r.width + r.height)
  let d = (((p % 1) + 1) % 1) * len
  if (d < r.width) return { x: r.left + d, y: r.top }
  d -= r.width
  if (d < r.height) return { x: r.left + r.width, y: r.top + d }
  d -= r.height
  if (d < r.width) return { x: r.left + r.width - d, y: r.top + r.height }
  d -= r.width
  return { x: r.left, y: r.top + r.height - d }
}

/** Particle budget from screen size and CPU cores: fewer on phones and modest machines. */
function particleBudget(): number {
  const area = window.innerWidth * window.innerHeight
  const cores = navigator.hardwareConcurrency || 4
  let n = Math.min(2800, Math.max(700, area / 650))
  if (cores <= 4) n *= 0.6
  if (window.innerWidth < 640) n = Math.min(n, 750)
  return Math.round(n)
}

function buildParticles(origin: SplashPoint, rect: SplashRect, count: number): Particle[] {
  const cx = rect.left + rect.width / 2
  const cy = rect.top + rect.height / 2
  const streams = Math.round(rand(14, 19))
  const offset = Math.random()
  const list: Particle[] = []

  for (let s = 0; s < streams; s++) {
    // Where this stream lands on the card, spread evenly around it so the card ends up wrapped.
    const anchor = offset + s / streams + rand(-0.02, 0.02)
    const endMid = perimeterPoint(rect, anchor)
    const dx = endMid.x - origin.x
    const dy = endMid.y - origin.y
    const dist = Math.hypot(dx, dy) || 1
    const nx = -dy / dist
    const ny = dx / dist
    // Stream shape: two bends (often opposite signs → S-curves).
    const bend1 = rand(-0.55, 0.55) * dist
    const bend2 = (Math.random() < 0.5 ? -1 : 1) * rand(0.05, 0.35) * dist
    const width = rand(6, 26) // ribbon thickness mid-way
    const streamDelay = rand(0, 0.12)
    const perStream = Math.round((count / streams) * rand(0.6, 1.4))

    for (let i = 0; i < perStream; i++) {
      const droplet = Math.random() < 0.1
      const across = gauss() * width
      const along = gauss() * 0.035 // spread along the card edge around the stream's anchor
      const end = perimeterPoint(rect, anchor + along)
      // Droplets overshoot past the edge, outward from the card centre.
      let ex = end.x
      let ey = end.y
      if (droplet) {
        const ox = end.x - cx
        const oy = end.y - cy
        const ol = Math.hypot(ox, oy) || 1
        const fly = rand(30, 170)
        ex += (ox / ol) * fly
        ey += (oy / ol) * fly
      }
      const sx = origin.x + gauss() * 10
      const sy = origin.y + gauss() * 10
      list.push({
        x0: sx,
        y0: sy,
        x1: sx + dx * 0.3 + nx * (bend1 + across * 0.6),
        y1: sy + dy * 0.3 + ny * (bend1 + across * 0.6),
        x2: sx + dx * 0.7 + nx * (bend2 + across),
        y2: sy + dy * 0.7 + ny * (bend2 + across),
        x3: ex,
        y3: ey,
        nx,
        ny,
        delay: streamDelay + Math.pow(Math.random(), 1.6) * 0.28, // leading particles bunch up, a tail follows
        dur: rand(0.6, 0.9) * (droplet ? 0.85 : 1), // some faster than others
        size: Math.pow(Math.random(), 2.2) * 0.9 + 0.18,
        sprite: pickColour(),
        alpha: rand(0.35, 1),
        wobble: rand(4, 22),
        phase: rand(0, Math.PI * 2),
        droplet,
      })
    }
  }
  return list
}

export class LiquidSplash {
  private ctx: CanvasRenderingContext2D | null
  private sprites: HTMLCanvasElement[] = []
  private raf = 0
  private finish: (() => void) | null = null

  constructor(private canvas: HTMLCanvasElement) {
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d')
      if (ctx) this.sprites = makeSprites()
    } catch {
      ctx = null // no canvas support: play() resolves at once and the popup still opens and closes
    }
    this.ctx = ctx
  }

  private resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5) // capped: more pixels cost more than they show
    this.canvas.width = Math.round(window.innerWidth * dpr)
    this.canvas.height = Math.round(window.innerHeight * dpr)
    this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  /** Runs one splash; resolves when every particle has finished (immediately if canvas is unavailable). */
  play(direction: 'open' | 'close', origin: SplashPoint, rect: SplashRect): Promise<void> {
    this.stop()
    const ctx = this.ctx
    if (!ctx) return Promise.resolve()
    this.resize()
    window.addEventListener('resize', this.resize)

    const particles = buildParticles(origin, rect, particleBudget())
    const tail = 0.32 // seconds a particle lingers (dissolving) after arriving
    const end = particles.reduce((m, p) => Math.max(m, p.delay + p.dur), 0) + tail
    const start = performance.now()
    let slowFrames = 0
    let stride = 1 // draw every particle, or every 2nd when frames are slow
    let last = start

    return new Promise<void>((resolve) => {
      this.finish = resolve
      const frame = (now: number) => {
        const dt = now - last
        last = now
        // Adapt to the device: if frames keep taking > 26 ms, halve the particles drawn.
        if (dt > 26 && ++slowFrames > 6) stride = 2
        const t = (now - start) / 1000

        // Fade what was drawn instead of clearing it: leaves short glowing trails.
        ctx.globalCompositeOperation = 'destination-out'
        ctx.fillStyle = 'rgba(0,0,0,0.32)'
        ctx.fillRect(0, 0, window.innerWidth, window.innerHeight)
        ctx.globalCompositeOperation = 'lighter'

        for (let i = 0; i < particles.length; i += stride) {
          const p = particles[i]
          const local = (t - p.delay) / p.dur
          if (local <= 0) continue
          const k = Math.min(1, local)
          let u: number
          let a: number
          if (direction === 'open') {
            u = easeOut(k) // fast burst, slowing down as it reaches the card
            a = k < 0.08 ? k / 0.08 : local <= 1 ? 1 : Math.max(0, 1 - ((local - 1) * p.dur) / tail)
            if (p.droplet && k > 0.55) a *= Math.max(0, 1 - (k - 0.55) / 0.45)
          } else {
            u = 1 - easeInOut(k) // lift off the card, accelerate back toward the origin
            a = k < 0.1 ? k / 0.1 : k > 0.7 ? Math.max(0, 1 - (k - 0.7) / 0.3) : 1
            if (local > 1) a = 0
          }
          if (a <= 0.01) continue

          const v = 1 - u
          const b0 = v * v * v
          const b1 = 3 * v * v * u
          const b2 = 3 * v * u * u
          const b3 = u * u * u
          // Turbulence: strongest mid-flight, settles to nothing at both ends.
          const swirl = Math.sin(u * Math.PI) * (Math.sin(t * 5 + p.phase) * p.wobble + Math.sin(u * 9 + p.phase) * p.wobble * 0.5)
          const x = b0 * p.x0 + b1 * p.x1 + b2 * p.x2 + b3 * p.x3 + p.nx * swirl
          const y = b0 * p.y0 + b1 * p.y1 + b2 * p.y2 + b3 * p.y3 + p.ny * swirl

          const s = SPRITE * p.size
          ctx.globalAlpha = a * p.alpha
          ctx.drawImage(this.sprites[p.sprite], x - s / 2, y - s / 2, s, s)
        }
        ctx.globalAlpha = 1

        if (t < end) {
          this.raf = requestAnimationFrame(frame)
        } else {
          this.stop()
        }
      }
      this.raf = requestAnimationFrame(frame)
    })
  }

  /** Stops the loop, clears the canvas and settles any pending play(). */
  stop() {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    window.removeEventListener('resize', this.resize)
    this.ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height)
    const done = this.finish
    this.finish = null
    done?.()
  }
}
