import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export const PIN_MEDIA_QUERY = '(min-width: 901px) and (min-height: 640px)'

export type RunwayPlateau = readonly [start: number, end: number]

export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
export const smoothstep = (t: number) => t * t * (3 - 2 * t)

/**
 * Maps normalized vertical runway progress u in [0, 1] across ordered dwell plateaus and smooth
 * S-curve glides into a continuous stage coordinate s in [0, plateaus.length - 1].
 */
export function mapStageRunway(u: number, plateaus: readonly RunwayPlateau[], instant = false): number {
  const p = clamp(u, 0, 1)
  const last = plateaus.length - 1
  if (last <= 0) return 0

  if (instant) {
    for (let i = 0; i < last; i += 1) {
      const midpoint = (plateaus[i][1] + plateaus[i + 1][0]) / 2
      if (p < midpoint) return i
    }
    return last
  }

  for (let i = 0; i < last; i += 1) {
    const [, holdEnd] = plateaus[i]
    const [nextStart] = plateaus[i + 1]
    if (p <= holdEnd) return i
    if (p < nextStart) {
      const span = Math.max(0.0001, nextStart - holdEnd)
      return i + smoothstep((p - holdEnd) / span)
    }
  }
  return last
}

export interface StickyRunwayMetrics {
  sectionRect: DOMRect
  pinRect: DOMRect
  scrollable: number
  navOffset: number
  u: number
}

interface UseStickyScrollRunwayOptions {
  sectionRef: RefObject<HTMLElement | null>
  pinRef: RefObject<HTMLDivElement | null>
  trackRef: RefObject<HTMLDivElement | null>
  plateaus: readonly RunwayPlateau[]
  anchors: readonly number[]
  reduceMotion: boolean
  onSyncAtLeft: (left: number) => void
}

/**
 * Shared scroll-pinned horizontal runway controller used by Solutions carousel & workflow sections.
 * Keeps each section independent using its own DOM bounds, rAF-clamped horizontal step, and mobile bypass.
 */
export function useStickyScrollRunway({
  sectionRef,
  pinRef,
  trackRef,
  plateaus,
  anchors,
  reduceMotion,
  onSyncAtLeft,
}: UseStickyScrollRunwayOptions) {
  const rafId = useRef<number | null>(null)
  const renderedLeftRef = useRef<number | null>(null)
  const [pinCapable, setPinCapable] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(PIN_MEDIA_QUERY).matches
      : false,
  )

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(PIN_MEDIA_QUERY)
    setPinCapable(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setPinCapable(event.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const getStopPositions = useCallback(() => {
    const track = trackRef.current
    if (!track) return [0]
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth)
    const items = Array.from(track.children) as HTMLElement[]
    return items.map((el) => clamp(el.offsetLeft, 0, maxScroll))
  }, [trackRef])

  const getRunwayMetrics = useCallback((): StickyRunwayMetrics | null => {
    const section = sectionRef.current
    const pin = pinRef.current
    if (!section || !pin || !pinCapable) return null
    const sectionRect = section.getBoundingClientRect()
    const pinRect = pin.getBoundingClientRect()
    const scrollable = sectionRect.height - pinRect.height
    if (scrollable <= 24) return null
    const navOffset = Number.parseFloat(getComputedStyle(pin).top) || 72
    const u = clamp((navOffset - sectionRect.top) / scrollable, 0, 1)
    return { sectionRect, pinRect, scrollable, navOffset, u }
  }, [pinCapable, pinRef, sectionRef])

  useEffect(() => {
    if (!pinCapable) {
      renderedLeftRef.current = null
      return
    }

    const step = () => {
      rafId.current = null
      const metrics = getRunwayMetrics()
      const track = trackRef.current
      if (!metrics || !track) return

      const stops = getStopPositions()
      const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth)
      if (maxScroll <= 0 || stops.length === 0) return

      const stage = mapStageRunway(metrics.u, plateaus, reduceMotion)
      const segIdx = Math.min(stops.length - 1, Math.floor(stage))
      const nextIdx = Math.min(stops.length - 1, segIdx + 1)
      const localFrac = stage - segIdx
      const startLeft = stops[segIdx] ?? 0
      const endLeft = stops[nextIdx] ?? maxScroll
      const desiredLeft = startLeft + (endLeft - startLeft) * localFrac

      if (reduceMotion) {
        renderedLeftRef.current = desiredLeft
        track.scrollLeft = desiredLeft
        onSyncAtLeft(desiredLeft)
        return
      }

      const currentLeft = renderedLeftRef.current ?? track.scrollLeft
      const diff = desiredLeft - currentLeft
      if (Math.abs(diff) <= 0.6) {
        renderedLeftRef.current = desiredLeft
        track.scrollLeft = desiredLeft
        onSyncAtLeft(desiredLeft)
      } else {
        const maxStep = Math.max(24, maxScroll * 0.065)
        const stepDelta = clamp(diff * 0.24, -maxStep, maxStep)
        const nextLeft = currentLeft + stepDelta
        renderedLeftRef.current = nextLeft
        track.scrollLeft = nextLeft
        onSyncAtLeft(nextLeft)
        rafId.current = window.requestAnimationFrame(step)
      }
    }

    const scheduleStep = () => {
      if (rafId.current === null) {
        rafId.current = window.requestAnimationFrame(step)
      }
    }

    scheduleStep()
    window.addEventListener('scroll', scheduleStep, { passive: true })
    window.addEventListener('resize', scheduleStep, { passive: true })
    return () => {
      window.removeEventListener('scroll', scheduleStep)
      window.removeEventListener('resize', scheduleStep)
      if (rafId.current !== null) {
        window.cancelAnimationFrame(rafId.current)
        rafId.current = null
      }
    }
  }, [pinCapable, reduceMotion, plateaus, getRunwayMetrics, getStopPositions, trackRef, onSyncAtLeft])

  const scrollToRunwayStage = useCallback(
    (index: number) => {
      const metrics = getRunwayMetrics()
      if (!metrics) return false
      const targetU = anchors[index] ?? 0
      const targetScrollY =
        window.scrollY + (metrics.sectionRect.top - metrics.navOffset) + targetU * metrics.scrollable
      window.scrollTo?.({
        top: Math.max(0, targetScrollY),
        behavior: reduceMotion ? 'auto' : 'smooth',
      })
      return true
    },
    [anchors, getRunwayMetrics, reduceMotion],
  )

  return { pinCapable, getRunwayMetrics, scrollToRunwayStage }
}
