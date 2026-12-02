import { AnimatePresence, motion, useMotionValueEvent, useScroll } from 'framer-motion'
import { Activity, Check, Gauge, Layers, ShieldCheck, X, type LucideIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import { INDIA_PROVIDERS } from '../../data/content'

const PILLARS: { n: string; title: string; body: string; icon: LucideIcon }[] = [
  {
    n: '01',
    title: 'Hard constraints first',
    body: 'VRAM, precision and runtime are checked before any price is compared, so incompatible GPUs never get ranked.',
    icon: ShieldCheck,
  },
  {
    n: '02',
    title: 'Scored, not guessed',
    body: 'Price, latency, throughput and availability are weighted by your priority: cost, speed or policy.',
    icon: Gauge,
  },
  {
    n: '03',
    title: 'Adapters, not lock-in',
    body: 'Every provider sits behind one contract for catalogue, capacity, lifecycle and errors.',
    icon: Layers,
  },
  {
    n: '04',
    title: 'Measured, then routed again',
    body: 'Telemetry from real runs feeds back into the next placement decision.',
    icon: Activity,
  },
]

const CHECKS = ['VRAM covers weights + KV cache', 'Precision supported', 'Runtime compatible', 'Region & residency allowed']
const SCORES = [
  { gpu: 'L40S', score: 94, winner: true },
  { gpu: 'H100', score: 81, winner: false },
  { gpu: 'H200', score: 74, winner: false },
]
const RUNS = [72, 64, 58, 50, 46, 42]

function PillarVisual({ index }: { index: number }) {
  const badge = <span className="pillars__badge">Illustrative</span>

  if (index === 0) {
    return (
      <div className="pillars__visual-inner">
        {badge}
        <span className="pv__title">L40S · candidate check</span>
        {CHECKS.map((c) => (
          <div key={c} className="pv__row">
            <span>{c}</span>
            <span className="pv__mark" aria-label="Pass">
              <Check size={13} strokeWidth={2.75} />
            </span>
          </div>
        ))}
        <div className="pv__row is-fail">
          <span>L4 · VRAM too small for the workload</span>
          <span className="pv__mark" aria-label="Removed">
            <X size={13} strokeWidth={2.75} />
          </span>
        </div>
      </div>
    )
  }

  if (index === 1) {
    return (
      <div className="pillars__visual-inner">
        {badge}
        <span className="pv__title">Weighted score · speed-first</span>
        {SCORES.map((s) => (
          <div key={s.gpu} className={`pv__bar-row ${s.winner ? 'is-winner' : ''}`}>
            <div className="pv__bar-meta">
              <strong>{s.gpu}</strong>
              <span>{s.score}/100</span>
            </div>
            <div className="pv__bar">
              <motion.i
                initial={{ width: 0 }}
                animate={{ width: `${s.score}%` }}
                transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
              />
            </div>
          </div>
        ))}
      </div>
    )
  }

  if (index === 2) {
    return (
      <div className="pillars__visual-inner">
        {badge}
        <span className="pv__title">One request · many providers</span>
        <div className="pv__hub">
          <span className="pv__title">Inferxe API</span>
          <strong>create(workload)</strong>
        </div>
        <div className="pv__providers">
          {INDIA_PROVIDERS.slice(0, 4).map((p) => (
            <span key={p.name} className="pv__provider">
              {p.name}
            </span>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="pillars__visual-inner">
      {badge}
      <span className="pv__title">Measured latency across placements</span>
      <div className="pv__chart" aria-hidden>
        {RUNS.map((h, i) => (
          <motion.i
            key={i}
            initial={{ height: 0 }}
            animate={{ height: `${(h / 80) * 100}%` }}
            transition={{ duration: 0.6, delay: i * 0.05, ease: [0.22, 1, 0.36, 1] }}
          />
        ))}
      </div>
      <div className="pv__chart-cap">
        <span>run 1</span>
        <span>run 6</span>
      </div>
    </div>
  )
}

/** Sticky panel: the visual on the right changes as the visitor scrolls through the four pillars. */
export function StickyPillars() {
  const ref = useRef<HTMLElement>(null)
  const [active, setActive] = useState(0)
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end end'] })

  useMotionValueEvent(scrollYProgress, 'change', (v) => {
    setActive(Math.min(PILLARS.length - 1, Math.floor(v * PILLARS.length)))
  })

  const current = PILLARS[active]

  return (
    <section ref={ref} className="pillars" style={{ height: `${PILLARS.length * 80}vh` }} aria-label="Placement principles">
      <div className="pillars__sticky">
        <div className="container pillars__grid">
          <div>
            <div className="pillars__head">
              <span className="eyebrow">Under the hood</span>
              <h2 className="h2">Four rules behind every placement</h2>
            </div>
            <ol className="pillars__steps">
              {PILLARS.map((p, i) => (
                <li key={p.n} className={`pillars__step ${i === active ? 'is-on' : ''}`} aria-current={i === active ? 'step' : undefined}>
                  <span className="pillars__n">{p.n}</span>
                  <h3 className="h3">{p.title}</h3>
                  <p>{p.body}</p>
                </li>
              ))}
            </ol>
          </div>

          <div className="pillars__visual glass glass--m">
            <AnimatePresence mode="wait">
              <motion.div
                key={current.n}
                style={{ width: '100%' }}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
              >
                <PillarVisual index={active} />
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </div>
    </section>
  )
}
