import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { motion, useScroll, useTransform } from 'framer-motion'
import { SplitHeading } from '../ui/Reveal'

export const EASE = [0.22, 1, 0.36, 1] as const

/** Product-page hero: pill, split heading, lead, actions, and a parallax visual on the right. */
export function PfHero({ pill, lines, lead, actions, visual }: { pill: string; lines: string[]; lead: ReactNode; actions: ReactNode; visual: ReactNode }) {
  const ref = useRef<HTMLElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end start'] })
  const y = useTransform(scrollYProgress, [0, 1], [0, 90])
  const fade = useTransform(scrollYProgress, [0, 0.9], [1, 0.25])
  // cursor spotlight: CSS reads --mx/--my
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`)
    e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`)
  }
  return (
    <section className="pf-hero" ref={ref} onPointerMove={onPointerMove}>
      <div className="pf-hero__spot" aria-hidden />
      <div className="pf-hero__grid" aria-hidden />
      <div className="pf-hero__glow" aria-hidden />
      <div className="container pf-hero__inner">
        <div className="pf-hero__copy">
          <motion.span className="pf-hero__pill" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: EASE }}>
            <i /> {pill}
          </motion.span>
          <SplitHeading lines={lines} accentLast className="pf-hero__title" delay={0.08} />
          <motion.p className="pf-hero__lead" initial={{ opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.8, delay: 0.55, ease: EASE }}>
            {lead}
          </motion.p>
          <motion.div className="pf-hero__actions" initial={{ opacity: 0, y: 18 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.8, delay: 0.68, ease: EASE }}>
            {actions}
          </motion.div>
        </div>
        <motion.div style={{ y, opacity: fade }}>{visual}</motion.div>
      </div>
    </section>
  )
}

/** Soft drifting orbs behind a product page. */
export function PfAmbient() {
  return (
    <div className="pf-ambient" aria-hidden>
      <i />
      <i />
      <i />
    </div>
  )
}
