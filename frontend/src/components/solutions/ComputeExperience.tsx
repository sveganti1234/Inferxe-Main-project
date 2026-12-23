import { motion } from 'framer-motion'
import { useEffect, useId, useState } from 'react'
import { LinkButton } from '../ui/Button'
import './ComputeExperience.css'

interface SignatureDestination {
  id: 'inference' | 'training' | 'deployment'
  indexLabel: string
  title: string
  nodeX: number
  nodeY: number
}

const DESTINATIONS: readonly SignatureDestination[] = [
  { id: 'inference', indexLabel: '01', title: 'LLM Inference', nodeX: 187, nodeY: 54 },
  { id: 'training', indexLabel: '02', title: 'AI Model Workloads', nodeX: 560, nodeY: 82 },
  { id: 'deployment', indexLabel: '03', title: 'GPU Infrastructure', nodeX: 933, nodeY: 50 },
] as const

// One continuous flowing emerald signal trail passing smoothly through all three nodes
const SIGNAL_TRAIL_PATH =
  'M 0 76 C 72 76, 120 54, 187 54 C 310 54, 430 82, 560 82 C 690 82, 810 50, 933 50 C 1005 50, 1060 68, 1120 68'

const ATMOSPHERE_SPECKS = [
  { cx: 140, cy: 62, r: 1.3, delay: '0s' },
  { cx: 380, cy: 138, r: 1.1, delay: '-3.4s' },
  { cx: 560, cy: 48, r: 1.4, delay: '-6.8s' },
  { cx: 760, cy: 152, r: 1.2, delay: '-2.1s' },
  { cx: 990, cy: 76, r: 1.3, delay: '-5.2s' },
  { cx: 260, cy: 360, r: 1.1, delay: '-4.6s' },
] as const

export function ComputeExperience() {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  )

  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const headingId = `${baseId}-heading`
  const trailPathId = `${baseId}-signal-trail`

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setPrefersReducedMotion(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  return (
    <section className="section csig" aria-labelledby={headingId}>
      {/* Deep near-black green atmospheric field + faint particles */}
      <div className="csig__backdrop" aria-hidden="true">
        <div className="csig__ambient-glow" />
        <svg className="csig__specks" viewBox="0 0 1120 420" preserveAspectRatio="none" fill="none">
          {ATMOSPHERE_SPECKS.map((s, idx) => (
            <circle
              key={idx}
              cx={s.cx}
              cy={s.cy}
              r={s.r}
              fill="#8ceab6"
              fillOpacity="0.45"
              className="csig__speck"
              style={{ animationDelay: s.delay }}
            />
          ))}
        </svg>
      </div>

      <div className="container csig__container">
        {/* 1. Editorial Signature Headline */}
        <motion.header
          className="csig__header"
          initial={prefersReducedMotion ? false : { opacity: 0, y: 18 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.3 }}
          transition={{ duration: prefersReducedMotion ? 0 : 0.65, ease: [0.22, 1, 0.36, 1] }}
        >
          <h2 id={headingId} className="csig__title">
            <span className="csig__title-line">Power every AI workload.</span>
            <span className="csig__title-line csig__title-line--accent">Make your next move.</span>
          </h2>
        </motion.header>

        {/* 2. Continuous Flowing Emerald Signal Trail + Three Minimal Destinations */}
        <div className="csig-ribbon">
          <svg
            className="csig-ribbon__svg"
            viewBox="0 0 1120 132"
            preserveAspectRatio="none"
            fill="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={`${baseId}-trail-grad`} x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="#50e396" stopOpacity="0" />
                <stop offset="12%" stopColor="#50e396" stopOpacity="0.65" />
                <stop offset="50%" stopColor="#a7f3d0" stopOpacity="0.96" />
                <stop offset="88%" stopColor="#50e396" stopOpacity="0.65" />
                <stop offset="100%" stopColor="#50e396" stopOpacity="0" />
              </linearGradient>

              <linearGradient id={`${baseId}-aura-grad`} x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="#0b8f5b" stopOpacity="0" />
                <stop offset="20%" stopColor="#50e396" stopOpacity="0.28" />
                <stop offset="50%" stopColor="#8ceab6" stopOpacity="0.4" />
                <stop offset="80%" stopColor="#50e396" stopOpacity="0.28" />
                <stop offset="100%" stopColor="#0b8f5b" stopOpacity="0" />
              </linearGradient>

              <filter id={`${baseId}-soft-blur`} x="-10%" y="-80%" width="120%" height="260%">
                <feGaussianBlur stdDeviation="5" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Soft wide luminous ribbon aura */}
            <path
              d={SIGNAL_TRAIL_PATH}
              stroke={`url(#${baseId}-aura-grad)`}
              strokeWidth="10"
              strokeLinecap="round"
              filter={`url(#${baseId}-soft-blur)`}
            />

            {/* Primary glowing emerald signal core with progressive scroll reveal */}
            <motion.path
              id={trailPathId}
              d={SIGNAL_TRAIL_PATH}
              stroke={`url(#${baseId}-trail-grad)`}
              strokeWidth="2"
              strokeLinecap="round"
              initial={prefersReducedMotion ? false : { pathLength: 0, opacity: 0.35 }}
              whileInView={{ pathLength: 1, opacity: 1 }}
              viewport={{ once: true, amount: 0.35 }}
              transition={{ duration: prefersReducedMotion ? 0 : 1.15, ease: [0.22, 1, 0.36, 1] }}
            />

            {/* Subtle continuous flowing shimmer along the ribbon */}
            <path
              d={SIGNAL_TRAIL_PATH}
              stroke="#e6fff2"
              strokeOpacity="0.48"
              strokeWidth="1.2"
              strokeLinecap="round"
              className="csig-ribbon__stream"
            />

            {/* Two tiny light particles gliding smoothly along the emerald signal trail */}
            {!prefersReducedMotion && (
              <>
                <circle r="3" fill="#e6fff2" filter={`url(#${baseId}-soft-blur)`}>
                  <animateMotion dur="6.8s" repeatCount="indefinite">
                    <mpath href={`#${trailPathId}`} />
                  </animateMotion>
                </circle>
                <circle r="2.2" fill="#8ceab6" fillOpacity="0.85">
                  <animateMotion dur="6.8s" begin="-3.4s" repeatCount="indefinite">
                    <mpath href={`#${trailPathId}`} />
                  </animateMotion>
                </circle>
              </>
            )}

            {/* Node anchor points along the horizontal ribbon */}
            {DESTINATIONS.map((dest, idx) => {
              const isHighlighted = hoveredIndex === idx
              return (
                <g key={dest.id} className="csig-ribbon__anchor">
                  <circle
                    cx={dest.nodeX}
                    cy={dest.nodeY}
                    r={isHighlighted ? 14 : 9}
                    fill="#50e396"
                    fillOpacity={isHighlighted ? 0.24 : 0.12}
                    className="csig-ribbon__halo"
                  />
                  <circle
                    cx={dest.nodeX}
                    cy={dest.nodeY}
                    r={isHighlighted ? 4.4 : 3.4}
                    fill={isHighlighted ? '#e6fff2' : '#8ceab6'}
                    className="csig-ribbon__dot"
                  />
                </g>
              )
            })}
          </svg>

          {/* Minimal Destination Waypoints anchored smoothly along the trail */}
          <ul className="csig-stops" aria-label="Orchestrated compute stages">
            {DESTINATIONS.map((dest, idx) => {
              const isHovered = hoveredIndex === idx
              return (
                <motion.li
                  key={dest.id}
                  className={`csig-stop ${isHovered ? 'is-hovered' : ''}`}
                  onMouseEnter={() => setHoveredIndex(idx)}
                  onMouseLeave={() => setHoveredIndex(null)}
                  onFocus={() => setHoveredIndex(idx)}
                  onBlur={() => setHoveredIndex(null)}
                  initial={prefersReducedMotion ? false : { opacity: 0, y: 12 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, amount: 0.35 }}
                  transition={{
                    duration: prefersReducedMotion ? 0 : 0.48,
                    delay: prefersReducedMotion ? 0 : 0.18 + idx * 0.1,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                >
                  <span className="csig-stop__node" aria-hidden="true" />
                  <span className="csig-stop__label" tabIndex={0}>
                    <span className="csig-stop__index">{dest.indexLabel}</span>
                    <span className="csig-stop__dash" aria-hidden="true">—</span>
                    <span className="csig-stop__title">{dest.title}</span>
                  </span>
                </motion.li>
              )
            })}
          </ul>
        </div>

        {/* 3. Concise Supporting Copy & Closing CTA */}
        <motion.div
          className="csig__footer"
          initial={prefersReducedMotion ? false : { opacity: 0, y: 14 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.3 }}
          transition={{ duration: prefersReducedMotion ? 0 : 0.55, delay: 0.12, ease: [0.22, 1, 0.36, 1] }}
        >
          <p className="csig__lead">
            From discovering AI models and accessing inference to finding the right GPU infrastructure, bring your AI workloads together through one intelligent platform.
          </p>

          <div className="csig__actions">
            <LinkButton to="/contact" size="lg" arrow>
              Request Access
            </LinkButton>
            <LinkButton to="/platform" variant="glass" size="lg" arrow>
              Explore the Platform
            </LinkButton>
          </div>
        </motion.div>
      </div>
    </section>
  )
}
