import { motion } from 'framer-motion'
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { USE_CASES } from '../../data/content'
import { mapStageRunway, useStickyScrollRunway, type RunwayPlateau } from './useStickyScrollRunway'
import './GpuMissionMap.css'

interface StageCapability {
  code: string
  useCaseIdx: number
  status: string | null
  detail: string
}

interface JourneyStage {
  id: 'choose' | 'launch' | 'operate'
  num: string
  label: string
  subtitle: string
  nodeX: number
  capabilities: readonly [StageCapability, StageCapability]
}

const JOURNEY_STAGES: readonly JourneyStage[] = [
  {
    id: 'choose',
    num: '01',
    label: 'CHOOSE',
    subtitle: 'Find the right models and compute.',
    nodeX: 160,
    capabilities: [
      {
        code: '01',
        useCaseIdx: 0, // Model discovery
        status: null,
        detail: 'Model capabilities & comparison',
      },
      {
        code: '02',
        useCaseIdx: 3, // GPU selection & cost estimation
        status: null,
        detail: 'Pre-commit estimate',
      },
    ],
  },
  {
    id: 'launch',
    num: '02',
    label: 'LAUNCH',
    subtitle: 'Bring your AI workloads to life.',
    nodeX: 480,
    capabilities: [
      {
        code: '03',
        useCaseIdx: 1, // Managed deployment
        status: 'Planned',
        detail: 'Docker + vLLM automation',
      },
      {
        code: '04',
        useCaseIdx: 2, // LLM inference
        status: 'Planned',
        detail: 'Console & OpenAI API',
      },
    ],
  },
  {
    id: 'operate',
    num: '03',
    label: 'OPERATE',
    subtitle: 'Manage and scale with confidence.',
    nodeX: 800,
    capabilities: [
      {
        code: '05',
        useCaseIdx: 4, // Deployment lifecycle
        status: null,
        detail: 'Explicit stop states',
      },
      {
        code: '06',
        useCaseIdx: 5, // Provider comparison
        status: 'Phase 2',
        detail: 'Unified adapter layer',
      },
    ],
  },
] as const

const JOURNEY_PLATEAUS: readonly RunwayPlateau[] = [
  [0.0, 0.12],
  [0.42, 0.56],
  [0.86, 1.0],
]
const JOURNEY_ANCHORS = [0.05, 0.49, 0.94] as const

export function mapJourneyProgressToStage(u: number, instant = false): number {
  return mapStageRunway(u, JOURNEY_PLATEAUS, instant)
}

export function GpuMissionMap() {
  const sectionRef = useRef<HTMLElement>(null)
  const pinRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const targetRef = useRef<number | null>(null)
  const targetTimer = useRef<number | undefined>(undefined)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])

  const [activeIndex, setActiveIndex] = useState(0)
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  )

  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const activeStage = JOURNEY_STAGES[activeIndex]
  const headingId = `${baseId}-heading`
  const total = JOURNEY_STAGES.length

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setPrefersReducedMotion(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setPrefersReducedMotion(event.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const panes = () => Array.from(trackRef.current?.children ?? []) as HTMLElement[]

  const nearestStageAt = useCallback(
    (left: number) => {
      const track = trackRef.current
      const els = panes()
      if (!track || els.length === 0) return 0
      if (track.scrollWidth > track.clientWidth && left >= track.scrollWidth - track.clientWidth - 2) {
        return total - 1
      }
      let best = 0
      els.forEach((el, i) => {
        if (Math.abs(el.offsetLeft - left) < Math.abs(els[best].offsetLeft - left)) best = i
      })
      return best
    },
    [total],
  )

  const syncStageAtLeft = useCallback(
    (left: number) => {
      const i = nearestStageAt(left)
      if (targetRef.current !== null && i !== targetRef.current) return
      targetRef.current = null
      setActiveIndex(i)
    },
    [nearestStageAt],
  )

  const { pinCapable, scrollToRunwayStage } = useStickyScrollRunway({
    sectionRef,
    pinRef,
    trackRef,
    plateaus: JOURNEY_PLATEAUS,
    anchors: JOURNEY_ANCHORS,
    reduceMotion: prefersReducedMotion,
    onSyncAtLeft: syncStageAtLeft,
  })

  useEffect(() => () => window.clearTimeout(targetTimer.current), [])

  const goTo = useCallback(
    (index: number) => {
      const i = Math.max(0, Math.min(total - 1, index))
      const el = panes()[i]
      setActiveIndex(i)
      targetRef.current = i
      window.clearTimeout(targetTimer.current)
      targetTimer.current = window.setTimeout(() => (targetRef.current = null), 900)

      if (scrollToRunwayStage(i)) return

      trackRef.current?.scrollTo?.({
        left: el ? el.offsetLeft : 0,
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
      })
    },
    [prefersReducedMotion, scrollToRunwayStage, total],
  )

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    let next: number | null = null

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      next = (index + 1) % total
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      next = (index - 1 + total) % total
    } else if (event.key === 'Home') {
      next = 0
    } else if (event.key === 'End') {
      next = total - 1
    }

    if (next !== null) {
      event.preventDefault()
      goTo(next)
      tabRefs.current[next]?.focus()
    }
  }

  return (
    <section
      ref={sectionRef}
      className="section gj"
      aria-labelledby={headingId}
      data-stage={activeStage.id}
      data-scroll-pinned={pinCapable}
    >
      <div className="gj__backdrop" aria-hidden="true" />

      <div ref={pinRef} className="gj__pin">
        <div className="container gj__container">
          {/* 1. Asymmetric Editorial Header */}
          <motion.header
            className="gj__header"
            initial={prefersReducedMotion ? false : { opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.3 }}
            transition={{ duration: prefersReducedMotion ? 0 : 0.55, ease: [0.22, 1, 0.36, 1] }}
          >
            <span className="gj__eyebrow">The Inferxe workflow</span>
            <div className="gj__header-body">
              <h2 id={headingId} className="gj__title">
                Everything your AI workflow needs.
              </h2>
              <p className="gj__lead">
                From discovering AI models and selecting the right compute to deploying inference workloads and managing infrastructure, bring your entire AI workflow together with Inferxe.
              </p>
            </div>
          </motion.header>

          {/* 2. Connected Three-Stage Journey Navigation */}
          <div className="gj-nav-wrap">
            <svg
              className="gj-rail"
              viewBox="0 0 960 32"
              preserveAspectRatio="none"
              fill="none"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={`${baseId}-rail-grad`} x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0%" stopColor="#50e396" stopOpacity="0.22" />
                  <stop offset="50%" stopColor="#8ceab6" stopOpacity="0.88" />
                  <stop offset="100%" stopColor="#50e396" stopOpacity="0.3" />
                </linearGradient>
              </defs>

              {/* Base muted track spanning 01 -> 03 */}
              <motion.line
                x1="160"
                y1="16"
                x2="800"
                y2="16"
                stroke="rgba(80, 227, 150, 0.18)"
                strokeWidth="1.5"
                initial={prefersReducedMotion ? false : { pathLength: 0 }}
                whileInView={{ pathLength: 1 }}
                viewport={{ once: true, amount: 0.4 }}
                transition={{ duration: prefersReducedMotion ? 0 : 0.85, ease: [0.22, 1, 0.36, 1] }}
              />

              {/* Smoothly animated emerald progress line reaching active stage node */}
              <motion.line
                x1="160"
                y1="16"
                x2={160}
                y2="16"
                initial={{ x2: 160 }}
                animate={{ x2: activeStage.nodeX }}
                transition={{ duration: prefersReducedMotion ? 0 : 0.38, ease: [0.22, 1, 0.36, 1] }}
                stroke={`url(#${baseId}-rail-grad)`}
                strokeWidth="2.2"
                className="gj-rail__active"
              />

              {/* Stage nodes on the connected rail */}
              {JOURNEY_STAGES.map((stage, idx) => {
                const isSelected = idx === activeIndex
                const isReached = idx <= activeIndex
                return (
                  <g key={stage.id} className={`gj-rail__node ${isSelected ? 'is-active' : ''}`}>
                    <circle
                      cx={stage.nodeX}
                      cy="16"
                      r={isSelected ? 10 : 6}
                      fill="#50e396"
                      fillOpacity={isSelected ? 0.22 : isReached ? 0.1 : 0.04}
                      className="gj-rail__halo"
                    />
                    <circle
                      cx={stage.nodeX}
                      cy="16"
                      r={isSelected ? 4.2 : 3}
                      fill={isReached ? '#a7f3d0' : 'rgba(140, 234, 182, 0.35)'}
                    />
                  </g>
                )
              })}
            </svg>

            <div
              className="gj-stages"
              role="tablist"
              aria-label="Inferxe GPU workflow journey stages"
            >
              {JOURNEY_STAGES.map((stage, idx) => {
                const isSelected = idx === activeIndex
                const stagePanelId = `${baseId}-stage-panel-${stage.id}`
                return (
                  <button
                    key={stage.id}
                    ref={(el) => {
                      tabRefs.current[idx] = el
                    }}
                    id={`${baseId}-stage-${stage.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-controls={stagePanelId}
                    tabIndex={isSelected ? 0 : -1}
                    className={`gj-stage ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => goTo(idx)}
                    onKeyDown={(event) => handleKeyDown(idx, event)}
                  >
                    <span className="gj-stage__dot" aria-hidden="true" />
                    <span className="gj-stage__head">
                      <span className="gj-stage__num">{stage.num}</span>
                      <span className="gj-stage__dash" aria-hidden="true">—</span>
                      <span className="gj-stage__label">{stage.label}</span>
                    </span>
                    <span className="gj-stage__sub">{stage.subtitle}</span>
                    {isSelected && (
                      <motion.span
                        layoutId={prefersReducedMotion ? undefined : `${baseId}-stage-bar`}
                        className="gj-stage__bar"
                        aria-hidden="true"
                        transition={{ duration: prefersReducedMotion ? 0 : 0.3, ease: [0.22, 1, 0.36, 1] }}
                      />
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {/* 3. Horizontal Stage Track (CHOOSE -> LAUNCH -> OPERATE) */}
          <div className="gj-panel">
            <div
              ref={trackRef}
              className="gj-track"
              data-scroll-pinned={pinCapable}
              onScroll={() => syncStageAtLeft(trackRef.current?.scrollLeft ?? 0)}
            >
              {JOURNEY_STAGES.map((stage, stageIdx) => {
                const isCurrent = stageIdx === activeIndex
                return (
                  <div
                    key={stage.id}
                    id={`${baseId}-stage-panel-${stage.id}`}
                    role="tabpanel"
                    aria-labelledby={`${baseId}-stage-${stage.id}`}
                    aria-hidden={!isCurrent}
                    data-current={isCurrent}
                    className="gj-stage-pane"
                  >
                    <div className="gj-cards">
                      {stage.capabilities.map((cap) => {
                        const useCase = USE_CASES[cap.useCaseIdx]
                        const Icon = useCase.icon
                        return (
                          <article key={cap.code} className="gj-card">
                            <span className="gj-card__border-glow" aria-hidden="true" />
                            <span className="gj-card__edge" aria-hidden="true" />

                            <div className="gj-card__inner">
                              <header className="gj-card__head">
                                <span className="gj-card__icon" aria-hidden="true">
                                  <Icon />
                                </span>
                                <span className="gj-card__num">{cap.code}</span>
                                {cap.status && (
                                  <span className="gj-card__status">{cap.status}</span>
                                )}
                              </header>

                              <div className="gj-card__body">
                                <h3 className="gj-card__title">{useCase.title}</h3>
                                <p className="gj-card__desc">{useCase.body}</p>
                              </div>

                              <footer className="gj-card__footer">
                                <span className="gj-card__footer-dot" aria-hidden="true" />
                                <span className="gj-card__detail">{cap.detail}</span>
                              </footer>
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
