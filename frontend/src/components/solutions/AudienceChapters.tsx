/**
 * "The Inferxe ecosystem" — four audience chapters on a horizontal track.
 * On desktop/landscape viewports, the section pins cleanly via CSS sticky while vertical scrolling drives
 * smooth horizontal transitions across the four chapters (and back up in reverse). On mobile/touch viewports,
 * natural vertical page scrolling is preserved alongside native horizontal swipe, arrows, and chapter markers.
 */
import { useInView, useReducedMotion } from 'framer-motion'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Link } from 'react-router-dom'
import { PERSONAS } from '../../data/content'
import { CHAPTER_VISUALS } from './ChapterVisuals'
import { mapStageRunway, useStickyScrollRunway, type RunwayPlateau } from './useStickyScrollRunway'
import './AudienceChapters.css'

/** Splits a trailing status such as "(planned)" off a capability so it renders as a badge. */
const STATUS_SUFFIX = /^(.*\S)\s+\(([^)]+)\)$/
const DRAG_THRESHOLD = 6

const AUDIENCE_PLATEAUS: readonly RunwayPlateau[] = [
  [0.0, 0.1],
  [0.34, 0.44],
  [0.68, 0.78],
  [0.94, 1.0],
]
const CHAPTER_ANCHOR_U = [0.04, 0.39, 0.73, 0.97] as const

const pad = (n: number) => String(n).padStart(2, '0')

export function mapRunwayProgressToStage(u: number, instant = false): number {
  return mapStageRunway(u, AUDIENCE_PLATEAUS, instant)
}

export function AudienceChapters() {
  const sectionRef = useRef<HTMLElement>(null)
  const pinRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const targetRef = useRef<number | null>(null)
  const targetTimer = useRef<number | undefined>(undefined)
  const drag = useRef<{ x: number; left: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const [active, setActive] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [atEnd, setAtEnd] = useState(false)

  const inView = useInView(sectionRef, { once: true, amount: 0.25 })
  const reduceMotion = useReducedMotion()
  const total = PERSONAS.length

  const slides = () => Array.from(trackRef.current?.children ?? []) as HTMLElement[]

  const nearestTo = (left: number) => {
    const els = slides()
    if (els.length === 0) return 0
    let best = 0
    els.forEach((el, i) => {
      if (Math.abs(el.offsetLeft - left) < Math.abs(els[best].offsetLeft - left)) best = i
    })
    return best
  }

  /** Chapter whose left edge is closest to the scroll position; the last one once the track hits its end. */
  const nearestAt = useCallback(
    (left: number) => {
      const track = trackRef.current
      if (!track) return 0
      if (track.scrollWidth > track.clientWidth && left >= track.scrollWidth - track.clientWidth - 2) {
        return total - 1
      }
      return nearestTo(left)
    },
    [total],
  )

  const syncActiveAtLeft = useCallback(
    (left: number) => {
      const track = trackRef.current
      if (track && track.scrollWidth > track.clientWidth) {
        setAtEnd(left >= track.scrollWidth - track.clientWidth - 2)
      } else {
        setAtEnd(false)
      }
      const i = nearestAt(left)
      // Ignore intermediate chapters while an arrow/marker scroll is travelling to its target.
      if (targetRef.current !== null && i !== targetRef.current) return
      targetRef.current = null
      setActive(i)
    },
    [nearestAt],
  )

  const { pinCapable, getRunwayMetrics, scrollToRunwayStage } = useStickyScrollRunway({
    sectionRef,
    pinRef,
    trackRef,
    plateaus: AUDIENCE_PLATEAUS,
    anchors: CHAPTER_ANCHOR_U,
    reduceMotion: Boolean(reduceMotion),
    onSyncAtLeft: syncActiveAtLeft,
  })

  const goTo = useCallback(
    (index: number) => {
      const i = Math.max(0, Math.min(total - 1, index))
      const el = slides()[i]
      setActive(i)
      targetRef.current = i
      window.clearTimeout(targetTimer.current)
      targetTimer.current = window.setTimeout(() => (targetRef.current = null), 900)

      if (scrollToRunwayStage(i)) return

      trackRef.current?.scrollTo?.({
        left: el ? el.offsetLeft : 0,
        behavior: reduceMotion ? 'auto' : 'smooth',
      })
    },
    [reduceMotion, scrollToRunwayStage, total],
  )

  useEffect(() => () => window.clearTimeout(targetTimer.current), [])

  const onScroll = () => {
    syncActiveAtLeft(trackRef.current?.scrollLeft ?? 0)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      goTo(active + 1)
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      goTo(active - 1)
    }
  }

  // Mouse drag for non-pinned mobile/fallback viewports (pinned viewports scroll via vertical wheel/trackpad).
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || !trackRef.current || getRunwayMetrics()) return
    drag.current = {
      x: e.clientX,
      left: trackRef.current.scrollLeft,
      moved: false,
    }
    const move = (ev: globalThis.PointerEvent) => {
      const d = drag.current
      const track = trackRef.current
      if (!d || !track) return
      const dx = ev.clientX - d.x
      if (!d.moved && Math.abs(dx) < DRAG_THRESHOLD) return
      if (!d.moved) {
        d.moved = true
        setDragging(true)
      }
      track.scrollLeft = d.left - dx
    }
    const up = (ev: globalThis.PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const d = drag.current
      drag.current = null
      if (!d?.moved) return
      suppressClick.current = true
      setDragging(false)
      const dx = ev.clientX - d.x
      const start = nearestTo(d.left)
      goTo(dx < -60 ? start + 1 : dx > 60 ? start - 1 : nearestAt(trackRef.current?.scrollLeft ?? 0))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <section
      id="solutions-overview"
      ref={sectionRef}
      className="section eco"
      aria-labelledby="eco-title"
      data-in-view={inView}
      data-scroll-pinned={pinCapable}
    >
      <div ref={pinRef} className="eco__pin">
        <div className="container eco__layout">
          <header className="eco__head">
            <span className="eco__eyebrow">The Inferxe ecosystem</span>
            <h2 id="eco-title" className="eco__title">
              <span>One platform.</span> <span>Four possibilities.</span>
            </h2>
            <p className="eco__lead">
              From discovering AI models and accessing LLM inference to comparing GPU infrastructure and scaling compute, Inferxe brings everything
              together for every kind of AI workload.
            </p>
          </header>

          <div className="eco__stage">
            <div
              ref={trackRef}
              className="eco__track"
              data-dragging={dragging}
              data-at-end={atEnd}
              data-scroll-pinned={pinCapable}
              tabIndex={0}
              role="region"
              aria-roledescription="carousel"
              aria-label="Audience chapters. Scroll vertically or use the left and right arrow keys to move between chapters."
              onScroll={onScroll}
              onKeyDown={onKeyDown}
              onPointerDown={onPointerDown}
              onDragStart={(e) => e.preventDefault()}
              onClickCapture={(e) => {
                if (suppressClick.current) {
                  e.preventDefault()
                  e.stopPropagation()
                  suppressClick.current = false
                }
              }}
            >
              {PERSONAS.map((p, i) => {
                const Visual = CHAPTER_VISUALS[i]
                const isActive = i === active
                return (
                  <article
                    key={p.title}
                    className="chapter"
                    data-active={isActive && inView}
                    data-current={isActive}
                    role="group"
                    aria-roledescription="chapter"
                    aria-label={`${pad(i + 1)} of ${pad(total)}: ${p.title}`}
                  >
                    <div className="chapter__copy">
                      <div className="chapter__meta reveal" style={{ ['--i' as string]: 0 }}>
                        <span className="chapter__num">{pad(i + 1)}</span>
                        <span className="chapter__sep" aria-hidden="true" />
                        <span>{p.sub}</span>
                      </div>
                      <p className="chapter__headline reveal" style={{ ['--i' as string]: 1 }}>
                        {p.headline}
                      </p>
                      <h3 className="chapter__title reveal" style={{ ['--i' as string]: 2 }}>
                        {p.title}
                      </h3>
                      <p className="chapter__desc reveal" style={{ ['--i' as string]: 3 }}>
                        {p.body}
                      </p>
                      <ul className="chapter__points">
                        {p.points.map((pt, k) => {
                          const status = pt.match(STATUS_SUFFIX)
                          return (
                            <li key={pt} className="reveal" style={{ ['--i' as string]: 4 + k }}>
                              {status ? (
                                <>
                                  {status[1]} <span className="chapter__status">{status[2]}</span>
                                </>
                              ) : (
                                pt
                              )}
                            </li>
                          )
                        })}
                      </ul>
                      <Link to={p.href} className="chapter__cta reveal" style={{ ['--i' as string]: 7 }} draggable={false}>
                        {p.cta}
                        <ArrowRight aria-hidden="true" />
                      </Link>
                    </div>
                    <div className="chapter__visual">
                      <Visual />
                    </div>
                  </article>
                )
              })}
            </div>

            <div className="eco__nav">
              <div className="eco__progress">
                <span className="eco__count" aria-live="polite">
                  <strong>{pad(active + 1)}</strong> / {pad(total)}
                </span>
                <div className="eco__bar" aria-hidden="true">
                  <span style={{ width: `${((active + 1) / total) * 100}%` }} />
                </div>
                <div className="eco__markers">
                  {PERSONAS.map((p, i) => (
                    <button
                      key={p.title}
                      type="button"
                      className="eco__marker"
                      aria-label={`Go to chapter ${pad(i + 1)}: ${p.title}`}
                      aria-current={i === active ? 'true' : undefined}
                      onClick={() => goTo(i)}
                    >
                      <span>{p.title}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="eco__arrows">
                <button
                  type="button"
                  className="eco__arrow"
                  aria-label="Previous chapter"
                  onClick={() => goTo(active - 1)}
                  disabled={active === 0}
                >
                  <ArrowLeft aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="eco__arrow"
                  aria-label="Next chapter"
                  onClick={() => goTo(active + 1)}
                  disabled={active === total - 1}
                >
                  <ArrowRight aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
