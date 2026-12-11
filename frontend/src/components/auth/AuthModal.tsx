import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnimate, usePresence, useReducedMotion } from 'framer-motion'
import { X } from 'lucide-react'

const EASE = [0.22, 1, 0.36, 1] as const

/**
 * Popup frame for sign-in / sign-up / password reset, shown over the public page the visitor was on.
 * Opens and closes with a fast, simple fade without a flying sheet or staggered fields.
 * Escape, the close button, and a click on the backdrop all call onClose.
 */
export function AuthModal({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const [scope, animate] = useAnimate<HTMLDivElement>()
  const [isPresent, safeToRemove] = usePresence()
  const reduceMotion = useReducedMotion()
  const panelRef = useRef<HTMLDivElement>(null)
  const presentRef = useRef(isPresent)
  presentRef.current = isPresent

  // Ignore a second close (Escape, backdrop) while the closing animation runs.
  const requestClose = () => {
    if (presentRef.current) onClose()
  }

  // Open and close sequences.
  useEffect(() => {
    const backdrop = '.auth-modal__backdrop'
    const content = '.auth-modal__content'

    if (isPresent) {
      if (reduceMotion) {
        void animate(`${backdrop}, ${content}`, { opacity: 1 }, { duration: 0.06 })
        return
      }
      void Promise.all([
        animate(backdrop, { opacity: [0, 1] }, { duration: 0.12, ease: 'easeOut' }),
        animate(content, { opacity: [0, 1], scale: [0.98, 1] }, { duration: 0.14, ease: EASE }),
      ])
      return
    }

    // Closing: fast fade out.
    const run = async () => {
      if (reduceMotion) {
        await animate(`${backdrop}, ${content}`, { opacity: 0 }, { duration: 0.06 })
        safeToRemove?.()
        return
      }
      await Promise.all([
        animate(content, { opacity: 0, scale: 0.98 }, { duration: 0.1, ease: 'easeIn' }),
        animate(backdrop, { opacity: 0 }, { duration: 0.1, ease: 'easeIn' }),
      ])
      safeToRemove?.()
    }
    void run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPresent])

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
