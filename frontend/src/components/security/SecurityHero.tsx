/**
 * Security & trust hero: a glass shield floating above a lit platform, three orbital rings carrying particles, three
 * verified facts pinned to the orbits, and a drifting particle field with a wave along the bottom.
 * SVG and CSS for the shield and rings, one small canvas for the background, framer-motion for the reveals.
 * Every loop pauses off-screen and in hidden tabs; with reduced motion everything renders as one still frame.
 */
import { motion, useInView, useReducedMotion, useScroll, useTransform } from 'framer-motion'
import { ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import { BlurText } from '../reactbits/BlurText'
import { Magnet } from '../reactbits/Magnet'
import { LinkButton } from '../ui/Button'

/** Runs frame(t) every animation frame while the target is on screen and the tab is visible; once if motion is reduced. */
function useFrameLoop(target: RefObject<Element | null>, frame: (t: number) => void) {
  const reduced = useReducedMotion()
  useEffect(() => {
    const el = target.current
    if (!el) return
    frame(0)
    if (reduced || typeof requestAnimationFrame === 'undefined') return
    let raf = 0
    let visible = true
    const start = performance.now()
    const tick = (now: number) => {
      frame((now - start) / 1000)
      raf = requestAnimationFrame(tick)
    }
    const run = () => {
      cancelAnimationFrame(raf)
      if (visible && !document.hidden) raf = requestAnimationFrame(tick)
    }
    const io =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(([e]) => {
            visible = e.isIntersecting
            run()
          })
    io?.observe(el)
    document.addEventListener('visibilitychange', run)
    run()
    return () => {
      cancelAnimationFrame(raf)
      io?.disconnect()
      document.removeEventListener('visibilitychange', run)
    }
  }, [target, frame, reduced])
}

// ── background: drifting particles and a particle wave along the bottom ──
interface Dot {
  x: number
  y: number
  r: number
  v: number
  p: number
  a: number
  mint: boolean
}

function ParticleField() {
  const ref = useRef<HTMLCanvasElement>(null)
  const scene = useRef<{
    ctx: CanvasRenderingContext2D
    w: number
    h: number
    dots: Dot[]
    last: number
  } | null>(null)

  const setup = useCallback(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d') // null in test environments without canvas
    if (!canvas || !ctx) return
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const count = Math.max(16, Math.min(44, Math.round((w * h) / 26000)))
    const dots = Array.from({ length: count }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: 0.6 + Math.random() * 1.6,
      v: 4 + Math.random() * 10,
      p: Math.random() * Math.PI * 2,
      a: 0.25 + Math.random() * 0.5,
      mint: Math.random() > 0.6,
    }))
    scene.current = { ctx, w, h, dots, last: -1 }
  }, [])

  const frame = useCallback(
    (t: number) => {
      if (!scene.current) setup()
      const s = scene.current
      if (!s) return
      // the field drifts slowly, so 30 fps looks the same and halves the canvas uploads
      if (t > 0 && t - s.last < 1 / 30) return
      s.last = t
      const { ctx, w, h, dots } = s
      ctx.clearRect(0, 0, w, h)
      for (const d of dots) {
        const y = ((((d.y - t * d.v) % (h + 20)) + h + 20) % (h + 20)) - 10
        const x = d.x + Math.sin(t * 0.3 + d.p) * 10
        ctx.globalAlpha = d.a * (0.6 + 0.4 * Math.sin(t * 0.8 + d.p))
        ctx.fillStyle = d.mint ? '#8ceab6' : '#50e396'
        ctx.beginPath()
        ctx.arc(x, y, d.r, 0, Math.PI * 2)
        ctx.fill()
      }
      // wave: three rows of dots riding offset sine curves, brighter toward the right where the shield sits
      const cols = Math.min(90, Math.round(w / 16))
      ctx.fillStyle = '#6ee0a1'
      for (let row = 0; row < 3; row++) {
        for (let i = 0; i <= cols; i++) {
          const x = (i / cols) * w
          const phase = i * 0.21 + t * 0.7 + row * 0.9
          const y = h - 46 - row * 16 + Math.sin(phase) * (10 + row * 4) + Math.sin(i * 0.07 - t * 0.4) * 8
          ctx.globalAlpha = (0.12 + (0.3 * (Math.sin(phase) + 1)) / 2) * (0.35 + 0.65 * (i / cols)) * (1 - row * 0.22)
          ctx.beginPath()
          ctx.arc(x, y, 1.3 - row * 0.25, 0, Math.PI * 2)
          ctx.fill()
        }
      }
      ctx.globalAlpha = 1
    },
    [setup],
  )

  useEffect(() => {
    const onResize = () => {
      setup()
      frame(0)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [setup, frame])
  useFrameLoop(ref, frame)

  return <canvas ref={ref} className="sec-hero__particles" aria-hidden />
}

// ── shield, platform and orbits, drawn in one 460 × 400 coordinate space ──
const VW = 460
const VH = 400
const CX = 230
const CY = 248
const RINGS = [
  { rx: 212, ry: 54, tilt: -6, speed: 0.2, dots: 5 },
  { rx: 172, ry: 44, tilt: 7, speed: -0.3, dots: 4 },
  { rx: 134, ry: 33, tilt: -2, speed: 0.42, dots: 3 },
]
type Ring = (typeof RINGS)[number]
const PARTICLES = RINGS.flatMap((ring, ri) =>
  Array.from({ length: ring.dots }, (_, i) => ({
    ring,
    phase: (i / ring.dots) * Math.PI * 2 + ri,
    size: 1.6 + ((i + ri) % 3) * 0.7,
  })),
)

/** A point on a tilted ellipse; local sin(theta) > 0 is the half nearer the viewer. */
function onRing(ring: Ring, theta: number): [number, number] {
  const a = (ring.tilt * Math.PI) / 180
  const lx = ring.rx * Math.cos(theta)
  const ly = ring.ry * Math.sin(theta)
  return [CX + lx * Math.cos(a) - ly * Math.sin(a), CY + lx * Math.sin(a) + ly * Math.cos(a)]
}
function halfRing(ring: Ring, front: boolean) {
  const pts = Array.from({ length: 41 }, (_, i) => onRing(ring, (front ? 0 : Math.PI) + (i / 40) * Math.PI))
  return 'M' + pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(' L')
}

const FACTS = [
  {
    key: 'a',
    tag: 'auth',
    text: 'Cognito · RS256',
    ring: 0,
    theta: Math.PI + 0.9,
    end: [80, 52],
  },
  {
    key: 'b',
    tag: 'limit',
    text: '20 sign-ins/min',
    ring: 1,
    theta: 0.35,
    end: [418, 316],
  },
  {
    key: 'c',
    tag: 'db',
    text: 'row-level security',
    ring: 2,
    theta: Math.PI - 0.55,
    end: [64, 376],
  },
] as const

/** Static platform under the shield; its glow pulses on a separate composited layer. */
function Platform() {
  return (
    <>
      <span className="sec-hero__plat-glow" aria-hidden />
      <svg className="sec-hero__layer sec-hero__platform" viewBox={`0 0 ${VW} ${VH}`} aria-hidden>
        <defs>
          <linearGradient id="sec-beam" x1="0" y1="1" x2="0" y2="0">
            <stop offset="0" stopColor="#50e396" stopOpacity="0.22" />
            <stop offset="1" stopColor="#50e396" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d="M150 340 L196 150 L264 150 L310 340 Z" fill="url(#sec-beam)" />
        <ellipse cx={CX} cy="340" rx="118" ry="20" fill="none" stroke="rgba(80,227,150,.38)" />
        <ellipse cx={CX} cy="340" rx="84" ry="13" fill="rgba(18,61,43,.5)" stroke="rgba(140,234,182,.55)" />
        <ellipse cx={CX} cy="340" rx="46" ry="6" fill="rgba(140,234,182,.35)" />
      </svg>
    </>
  )
}

/** One half of the three rings: the far half sits behind the shield, the near half in front of it. */
function Orbits({ front }: { front: boolean }) {
  return (
    <svg className={`sec-hero__layer sec-hero__orbits--${front ? 'front' : 'back'}`} viewBox={`0 0 ${VW} ${VH}`} aria-hidden>
      {RINGS.map((ring, i) => (
        <path key={i} className={`sec-hero__ring sec-hero__ring--${i}`} d={halfRing(ring, front)} />
      ))}
      {front &&
        FACTS.map((f) => {
          const [x, y] = onRing(RINGS[f.ring], f.theta)
          return <line key={f.key} className="sec-hero__leader" x1={x} y1={y} x2={f.end[0]} y2={f.end[1]} />
        })}
    </svg>
  )
}

/** Connection points where each fact meets its orbit. */
function Nodes() {
  return (
    <>
      {FACTS.map((f) => {
        const [x, y] = onRing(RINGS[f.ring], f.theta)
        return <span key={f.key} className="sec-hero__node" style={{ left: `${(x / VW) * 100}%`, top: `${(y / VH) * 100}%` }} aria-hidden />
      })}
    </>
  )
}

function ShieldGlass() {
  return (
    <svg viewBox="0 0 200 240" aria-hidden>
      <defs>
        <linearGradient id="sec-glass" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8ceab6" stopOpacity="0.3" />
          <stop offset="0.5" stopColor="#123d2b" stopOpacity="0.62" />
          <stop offset="1" stopColor="#08120d" stopOpacity="0.85" />
        </linearGradient>
        <linearGradient id="sec-edge" x1="0" y1="0" x2="0.6" y2="1">
          <stop offset="0" stopColor="#8ceab6" />
          <stop offset="0.55" stopColor="#50e396" />
          <stop offset="1" stopColor="#50e396" stopOpacity="0.25" />
        </linearGradient>
        <radialGradient id="sec-core" cx="0.5" cy="0.45" r="0.5">
          <stop offset="0" stopColor="#50e396" stopOpacity="0.4" />
          <stop offset="1" stopColor="#50e396" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="sec-sheen" x1="0" y1="0" x2="1" y2="0.4">
          <stop offset="0" stopColor="#eef4ee" stopOpacity="0.32" />
          <stop offset="1" stopColor="#eef4ee" stopOpacity="0" />
        </linearGradient>
        <clipPath id="sec-shape">
          <path d="M100 8 L182 38 C184 110 162 182 100 230 C38 182 16 110 18 38 Z" />
        </clipPath>
        <filter id="sec-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="4" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <path d="M100 8 L182 38 C184 110 162 182 100 230 C38 182 16 110 18 38 Z" fill="url(#sec-glass)" />
      <path d="M100 8 L182 38 C184 110 162 182 100 230 C38 182 16 110 18 38 Z" fill="url(#sec-core)" />
      <g clipPath="url(#sec-shape)">
        <path d="M0 0 L120 0 L30 200 L0 200 Z" fill="url(#sec-sheen)" />
      </g>
      <path
        d="M100 26 L166 50 C167 112 150 170 100 210 C50 170 33 112 34 50 Z"
        fill="none"
        stroke="rgba(140,234,182,.28)"
        strokeWidth="1.2"
      />
      <path
        d="M100 8 L182 38 C184 110 162 182 100 230 C38 182 16 110 18 38 Z"
        fill="none"
        stroke="url(#sec-edge)"
        strokeWidth="2.6"
        filter="url(#sec-glow)"
      />
      <path
        d="M68 118 L92 142 L136 96"
        fill="none"
        stroke="#8ceab6"
        strokeWidth="10"
        strokeLinecap="round"
        strokeLinejoin="round"
        filter="url(#sec-glow)"
      />
    </svg>
  )
}

function Dots({ layer, side }: { layer: RefObject<HTMLDivElement | null>; side: 'back' | 'front' }) {
  return (
    <div ref={layer} className={`sec-hero__dots sec-hero__dots--${side}`} aria-hidden>
      {PARTICLES.map((_, i) => (
        <i key={i} />
      ))}
    </div>
  )
}

function ShieldVisual() {
  const ref = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLDivElement>(null)
  const front = useRef<HTMLDivElement>(null)
  const shown = useInView(ref, { once: true, amount: 0.3 })
  const reduced = useReducedMotion()

  // particles are HTML dots moved only by transform and opacity, so the orbit SVGs never repaint
  const frame = useCallback((t: number) => {
    const b = back.current?.children
    const f = front.current?.children
    if (!b || !f || !back.current) return
    const k = back.current.clientWidth / VW
    PARTICLES.forEach((p, i) => {
      const theta = p.phase + p.ring.speed * t
      const [x, y] = onRing(p.ring, theta)
      const depth = (Math.sin(theta) + 1) / 2 // 0 far, 1 near
      const near = Math.sin(theta) > 0
      const on = (near ? f[i] : b[i]) as HTMLElement
      const off = (near ? b[i] : f[i]) as HTMLElement
      on.style.transform = `translate3d(${(x * k).toFixed(1)}px, ${(y * k).toFixed(1)}px, 0) scale(${((p.size / 3) * (0.6 + 0.6 * depth)).toFixed(3)})`
      on.style.opacity = (0.35 + 0.65 * depth).toFixed(2)
      off.style.opacity = '0'
    })
  }, [])
  useFrameLoop(ref, frame)

  return (
    <div
      ref={ref}
      className="sec-hero__visual"
      role="img"
      aria-label="Sign-in verified by Cognito with RS256 tokens, sign-in attempts limited to 20 a minute, and row-level security in the database"
    >
      <div className="sec-hero__stage">
        <Platform />
        <Orbits front={false} />
        <Dots layer={back} side="back" />
        <div className="sec-hero__shield">
          <ShieldGlass />
        </div>
        <Orbits front />
        <Dots layer={front} side="front" />
        <Nodes />
        {FACTS.map((f, i) => (
          <motion.span
            key={f.key}
            className={`sec-hero__chip sec-hero__chip--${f.key}`}
            initial={reduced ? false : { opacity: 0, scale: 0.92 }}
            animate={shown ? { opacity: 1, scale: 1 } : undefined}
            transition={{
              duration: 0.6,
              delay: 0.9 + i * 0.35,
              ease: [0.22, 1, 0.36, 1],
            }}
          >
            <span className="chip sec-hero__chip-in">
              <b>{f.tag}</b> {f.text}
            </span>
          </motion.span>
        ))}
      </div>
    </div>
  )
}

const LEAD = [
  'Prompts, responses, credentials and usage data pass through the Inferxe control plane.',
  'Every layer is built for least privilege, controlled exposure and traceability, and we say plainly what is still on the roadmap.',
]

export function SecurityHero() {
  const ref = useRef<HTMLElement>(null)
  const reduced = useReducedMotion()
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ['start start', 'end start'],
  })
  const y = useTransform(scrollYProgress, [0, 1], ['0%', '22%'])
  const scale = useTransform(scrollYProgress, [0, 1], [1.05, 1.18])
  const fade = useTransform(scrollYProgress, [0, 0.8], [1, 0.2])

  // gentle pointer parallax, written to CSS variables at most once a frame; mouse only
  useEffect(() => {
    const el = ref.current
    if (!el || reduced) return
    let raf = 0
    const set = (px: number, py: number) => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        el.style.setProperty('--px', px.toFixed(3))
        el.style.setProperty('--py', py.toFixed(3))
      })
    }
    const move = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      const r = el.getBoundingClientRect()
      set(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1)
    }
    const leave = () => set(0, 0)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerleave', leave)
    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerleave', leave)
    }
  }, [reduced])

  const line1 = 'Trust is designed in,'
  return (
    <section ref={ref} className="page-hero sec-hero">
      <motion.div className="page-hero__bg" style={{ y, scale, opacity: fade }}>
        <img className="sec-hero__img" src="/images/security.webp" alt="" style={{ objectPosition: 'center 45%' }} fetchPriority="high" />
      </motion.div>
      <div className="sec-hero__wash" aria-hidden />
      <div className="page-hero__grid" aria-hidden />
      <ParticleField />

      <div className="container page-hero__inner">
        <div className="page-hero__copy">
          <motion.nav
            className="crumbs"
            aria-label="Breadcrumb"
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6 }}
          >
            <Link to="/">Home</Link>
            <ChevronRight aria-hidden />
            <span aria-current="page">Security &amp; trust</span>
          </motion.nav>
          <motion.span
            className="eyebrow"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.05 }}
          >
            Security &amp; trust
          </motion.span>
          <h1 className="h1 page-hero__title sec-hero__title">
            <span className="sr-only">Trust is designed in, not bolted on.</span>
            <BlurText className="sec-hero__line" text={line1} startDelay={0.15} />
            <BlurText
              className="sec-hero__line"
              wordClassName="grad-text"
              text="not bolted on."
              startDelay={0.15 + line1.split(' ').length * 0.11}
            />
          </h1>
          <motion.p
            className="lead"
            initial="hidden"
            animate="shown"
            variants={{
              shown: {
                transition: { staggerChildren: 0.28, delayChildren: 0.75 },
              },
            }}
          >
            {LEAD.map((s, i) => (
              <motion.span
                key={i}
                variants={{
                  hidden: { opacity: 0 },
                  shown: { opacity: 1, transition: { duration: 0.8 } },
                }}
              >
                {s}
                {i < LEAD.length - 1 && ' '}
              </motion.span>
            ))}
          </motion.p>
          <motion.div
            className="row row--wrap page-hero__actions"
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.8, delay: 1.15 }}
          >
            <Magnet className="sec-hero__magnet">
              <LinkButton href="#layers" size="lg" arrow className="sec-hero__cta">
                Explore security
              </LinkButton>
            </Magnet>
            <Magnet className="sec-hero__magnet">
              <LinkButton to="/contact" variant="glass" size="lg" className="sec-hero__cta">
                Request access
              </LinkButton>
            </Magnet>
          </motion.div>
        </div>
        <motion.div
          className="page-hero__aside"
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 1.1, delay: 0.3, ease: [0.22, 1, 0.36, 1] }}
        >
          <ShieldVisual />
        </motion.div>
      </div>
    </section>
  )
}
