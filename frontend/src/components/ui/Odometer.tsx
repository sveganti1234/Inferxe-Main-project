import { useInView, useReducedMotion } from 'framer-motion'
import { useRef } from 'react'

interface OdometerProps {
  value: number
  suffix?: string
  duration?: number
  className?: string
}

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]

/**
 * Slot-machine style counter: each digit is a column that rolls to its final value
 * once the element scrolls into view. Renders instantly when reduced motion is preferred.
 */
export function Odometer({ value, suffix = '', duration = 1.6, className }: OdometerProps) {
  const ref = useRef<HTMLSpanElement>(null)
  const inView = useInView(ref, { once: true, margin: '-40px' })
  const reduce = useReducedMotion()
  const on = inView || Boolean(reduce)

  const str = String(Math.trunc(value))

  return (
    <span ref={ref} className={`odo ${className ?? ''}`}>
      <span className="odo__sr">{`${str}${suffix}`}</span>
      {str.split('').map((ch, i) => {
        if (!/\d/.test(ch)) {
          return (
            <span key={i} className="odo__sep" aria-hidden>
              {ch}
            </span>
          )
        }
        const target = on ? Number(ch) : 0
        return (
          <span key={i} className="odo__col" aria-hidden>
            <span
              className="odo__strip"
              style={{
                transform: `translateY(${-target}em)`,
                transitionDuration: reduce ? '0s' : `${duration}s`,
                transitionDelay: reduce ? '0s' : `${i * 0.06}s`,
              }}
            >
              {DIGITS.map((d) => (
                <span key={d}>{d}</span>
              ))}
            </span>
          </span>
        )
      })}
      {suffix && (
        <span className="odo__suffix" aria-hidden>
          {suffix}
        </span>
      )}
    </span>
  )
}
