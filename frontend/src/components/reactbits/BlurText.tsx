/**
 * BlurText: words resolve from a blur into focus, one after another.
 * Adapted from React Bits (reactbits.dev) by David Haz, MIT + Commons Clause. Ported to TypeScript and framer-motion,
 * reduced to the 'blur' effect by words, with a short travel and no spring bounce.
 */
import { motion, useInView, useReducedMotion } from 'framer-motion'
import { useRef } from 'react'

interface BlurTextProps {
  text: string
  className?: string
  wordClassName?: string
  /** seconds before the first word starts */
  startDelay?: number
  /** seconds between words */
  stagger?: number
  /** px of upward travel; React Bits uses 50, a hero headline reads better with less */
  distance?: number
  blur?: number
  stepDuration?: number
}

export function BlurText({
  text,
  className,
  wordClassName,
  startDelay = 0,
  stagger = 0.11,
  distance = 12,
  blur = 10,
  stepDuration = 0.35,
}: BlurTextProps) {
  const ref = useRef<HTMLSpanElement>(null)
  const inView = useInView(ref, { once: true, amount: 0.1 })
  const reduced = useReducedMotion()
  const words = text.split(' ')
  return (
    // the parent heading carries the readable text; these pieces are visual only
    <span ref={ref} className={className} aria-hidden>
      {words.map((word, i) => (
        <span key={i}>
          <motion.span
            className={wordClassName}
            style={{
              display: 'inline-block',
              willChange: 'transform, filter, opacity',
            }}
            initial={reduced ? false : { filter: `blur(${blur}px)`, opacity: 0, y: distance }}
            animate={
              inView && !reduced
                ? {
                    filter: ['blur(' + blur + 'px)', `blur(${blur / 2}px)`, 'blur(0px)'],
                    opacity: [0, 0.5, 1],
                    y: [distance, -distance / 10, 0],
                  }
                : undefined
            }
            transition={{
              duration: stepDuration * 2,
              times: [0, 0.5, 1],
              delay: startDelay + i * stagger,
              ease: 'easeOut',
            }}
          >
            {word}
          </motion.span>
          {i < words.length - 1 && ' '}
        </span>
      ))}
    </span>
  )
}
