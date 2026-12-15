/** Six layers: a spine that fills as you scroll, with each layer branching off it in turn. The node style shows its status. */
import { motion, useReducedMotion, useScroll } from 'framer-motion'
import { useRef } from 'react'
import { SECURITY_CONTROLS } from '../../data/content'
import { StatusPill } from './StatusPill'

export function LayerSpine() {
  const ref = useRef<HTMLDivElement>(null)
  const reduced = useReducedMotion()
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start 70%', 'end 55%'] })
  return (
    <div ref={ref} className="sec-spine">
      <span className="sec-spine__rail" aria-hidden>
        <motion.span className="sec-spine__fill" style={{ scaleY: reduced ? 1 : scrollYProgress }} />
      </span>
      <ol>
        {SECURITY_CONTROLS.map((c, i) => (
          <motion.li
            key={c.title}
            className={`sec-spine__item sec-spine__item--${i % 2 ? 'right' : 'left'} is-${c.status}`}
            initial={reduced ? false : { opacity: 0, x: i % 2 ? 36 : -36 }}
            whileInView={{ opacity: 1, x: 0 }}
            viewport={{ once: true, amount: 0.5 }}
            transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
          >
            <span className="sec-spine__node" aria-hidden>
              <c.icon />
            </span>
            <div className="sec-spine__body">
              <span className="sec-spine__n">Layer {i + 1}</span>
              <div className="sec-spine__title">
                <h3 className="h3">{c.title}</h3>
                <StatusPill status={c.status} />
              </div>
              <p>{c.body}</p>
              <span className="sec-spine__detail">{c.detail}</span>
            </div>
          </motion.li>
        ))}
      </ol>
    </div>
  )
}
