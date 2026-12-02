import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { stagger, useAnimate, usePresence, useReducedMotion } from 'framer-motion'
import { X } from 'lucide-react'

// Smooth in-out, so the panel keeps growing the whole way to the centre instead of arriving full-size early.
const EASE = [0.45, 0, 0.2, 1] as const

// Where the visitor pressed the Sign in / Sign up button: the panel grows out of that spot.
type Point = { x: number; y: number; w: number; h: number }
let lastPress: (Point & { at: number }) | null = null
const centreOf = (el: Element): Point => {
  const r = el.getBoundingClientRect()
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }
}
if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    (e) => {
      const el = e.target instanceof Element ? e.target.closest('a, button') : null
      lastPress = el ? { ...centreOf(el), at: performance.now() } : { x: e.clientX, y: e.clientY, w: 0, h: 0, at: performance.now() }
    },
    { capture: true, passive: true },
  )
}

/** The pressed button (within the last 2 s), else the focused link (keyboard), else the top-right corner. */
function openingOrigin(): Point {
  if (lastPress && performance.now() - lastPress.at < 2000) return lastPress
  const active = document.activeElement
  if (active instanceof HTMLElement && active.matches('a, button')) return centreOf(active)
  return { x: window.innerWidth - 80, y: 32, w: 0, h: 0 }
}
// The parts of the existing auth form that fade in one after another.
const REVEAL = '.auth-header, .auth-form > *, .otp-card-container > *, .auth-footer'

/**
 * Popup frame for sign-in / sign-up / password reset, shown over the public page the visitor was on.
 * Open: the page darkens and blurs, a glass sheet grows out of the button that was pressed while moving to the centre,
 * then the form fades in, staggered. Close plays it in reverse (rendered inside <AnimatePresence>).
 * Escape, the close button and a click on the backdrop all call onClose. `contentKey` changes when the visitor
 * switches between sign-in, sign-up and reset, which re-plays the form reveal inside the same popup.
 */
export function AuthModal({ onClose, contentKey, children }: { onClose: () => void; contentKey: string; children: ReactNode }) {
  const [scope, animate] = useAnimate<HTMLDivElement>()
  const [isPresent, safeToRemove] = usePresence()
  const reduceMotion = useReducedMotion()
  const panelRef = useRef<HTMLDivElement>(null)
  const opened = useRef(false)
  const origin = useRef<Point | null>(null)

  // Transform that puts the sheet (scaled down to about the button's size) over the origin point.
  const collapsedAt = (o: Point) => {
    const sheetEl = scope.current?.querySelector<HTMLElement>('.auth-modal__sheet')
    if (!sheetEl) return { x: 0, y: 0, scaleX: 0.1, scaleY: 0.1 }
    const s = centreOf(sheetEl)
    return {
      x: o.x - s.x,
      y: o.y - s.y,
      scaleX: Math.min(1, Math.max(o.w, 90) / s.w),
      scaleY: Math.min(1, Math.max(o.h, 36) / s.h),
    }
  }
  const presentRef = useRef(isPresent)
  presentRef.current = isPresent

  // Ignore a second close (Escape, backdrop) while the closing animation runs.
  const requestClose = () => {
    if (presentRef.current) onClose()
  }

  const formItems = () => Array.from(scope.current?.querySelectorAll<HTMLElement>(REVEAL) ?? [])

  // Open and close sequences.
  useEffect(() => {
    const backdrop = '.auth-modal__backdrop'
    const sheet = '.auth-modal__sheet'
    const content = '.auth-modal__content'

    if (isPresent) {
      if (reduceMotion) {
        void animate(`${backdrop}, ${content}`, { opacity: 1 }, { duration: 0.2 }).then(() => { opened.current = true })
        return
      }
      origin.current = openingOrigin()
      const from = collapsedAt(origin.current)
      const items = formItems()
      const run = async () => {
        await Promise.all([
          animate(backdrop, { opacity: [0, 1] }, { duration: 0.25, ease: 'easeOut' }),
          animate(
            sheet,
            { opacity: [0.6, 1], x: [from.x, 0], y: [from.y, 0], scaleX: [from.scaleX, 1], scaleY: [from.scaleY, 1] },
            { duration: 1, ease: EASE, delay: 0.08 },
          ),
        ])
        animate(content, { opacity: [0, 1] }, { duration: 0.3, ease: 'easeOut' })
        if (items.length) animate(items, { opacity: [0, 1], y: [10, 0] }, { duration: 0.3, ease: 'easeOut', delay: stagger(0.04) })
        // The glass sheet hands over to the form's own card.
        await animate(sheet, { opacity: 0 }, { duration: 0.35, ease: 'easeOut' })
        opened.current = true
      }
      void run()
      return
    }

    // Closing: reverse.
    const run = async () => {
      if (reduceMotion) {
        await animate(`${backdrop}, ${content}`, { opacity: 0 }, { duration: 0.15 })
        safeToRemove?.()
        return
      }
      const to = collapsedAt(origin.current ?? openingOrigin())
      await Promise.all([
        animate(content, { opacity: 0, y: 6 }, { duration: 0.2, ease: 'easeIn' }),
        animate(sheet, { opacity: 1 }, { duration: 0.18 }),
      ])
      await animate(sheet, { ...to, opacity: 0.6 }, { duration: 0.75, ease: EASE })
      await animate(backdrop, { opacity: 0 }, { duration: 0.25, ease: 'easeIn' })
      safeToRemove?.()
    }
    void run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPresent])

  // Switching sign-in ⇄ sign-up ⇄ reset inside the open popup: re-play the staggered form reveal.
  useEffect(() => {
    if (!opened.current || reduceMotion) return
    const items = formItems()
    if (items.length) void animate(items, { opacity: [0, 1], y: [8, 0] }, { duration: 0.3, ease: 'easeOut', delay: stagger(0.035) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentKey])

  // Scroll lock, Escape, and focus in/out.
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    panelRef.current?.focus({ preventScroll: true })

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
      previousFocus?.focus?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return createPortal(
    <div ref={scope} className="auth-modal-root">
      <div className="auth-modal__backdrop" style={{ opacity: 0 }} onMouseDown={requestClose} aria-hidden="true" />
      <div
        className="auth-modal"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) requestClose()
        }}
      >
        <div ref={panelRef} className="auth-modal__panel" role="dialog" aria-modal="true" aria-label="Account access" tabIndex={-1}>
          <div className="auth-modal__sheet" style={{ opacity: 0 }} aria-hidden="true" />
          <div className="auth-modal__content" style={{ opacity: 0 }}>
            <button type="button" className="auth-modal__close" onClick={requestClose} aria-label="Close">
              <X size={18} />
            </button>
            {children}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
