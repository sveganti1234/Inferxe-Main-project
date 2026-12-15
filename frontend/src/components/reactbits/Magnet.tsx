/**
 * Magnet: the child leans toward a nearby mouse pointer and springs back when it leaves.
 * Adapted from React Bits (reactbits.dev) by David Haz, MIT + Commons Clause. Ported to TypeScript, with framer-motion
 * springs in place of the hand-rolled solver, a capped offset, and no effect for touch or reduced motion.
 */
import { motion, useReducedMotion, useSpring } from 'framer-motion'
import { useEffect, useRef, type ReactNode } from 'react'

interface MagnetProps {
  children: ReactNode
  className?: string
  /** px around the element where the pull starts */
  padding?: number
  /** higher is weaker: offset = distance from centre / strength */
  magnetStrength?: number
  maxOffset?: number
}

export function Magnet({ children, className, padding = 60, magnetStrength = 6, maxOffset = 8 }: MagnetProps) {
  const ref = useRef<HTMLDivElement>(null)
  const reduced = useReducedMotion()
  const x = useSpring(0, { stiffness: 170, damping: 16, mass: 1 })
  const y = useSpring(0, { stiffness: 170, damping: 16, mass: 1 })

  useEffect(() => {
    if (reduced) return
    const clamp = (v: number) => Math.max(-maxOffset, Math.min(maxOffset, v))
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || !ref.current) return
      const r = ref.current.getBoundingClientRect()
      const inside =
        e.clientX > r.left - padding && e.clientX < r.right + padding && e.clientY > r.top - padding && e.clientY < r.bottom + padding
      x.set(inside ? clamp((e.clientX - (r.left + r.width / 2)) / magnetStrength) : 0)
      y.set(inside ? clamp((e.clientY - (r.top + r.height / 2)) / magnetStrength) : 0)
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => window.removeEventListener('pointermove', onMove)
  }, [reduced, padding, magnetStrength, maxOffset, x, y])

  return (
    <motion.div ref={ref} className={className} style={{ x, y }}>
      {children}
    </motion.div>
  )
}
