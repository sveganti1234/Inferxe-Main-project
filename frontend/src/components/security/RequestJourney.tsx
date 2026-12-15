/**
 * How Inferxe protects data: a request travels the five stages. One clock (a stage index advanced every two seconds) drives
 * the packet, the rail fill and the lit station through CSS transitions, so they cannot drift apart when the window resizes.
 * The clock runs only while the diagram is on screen; with reduced motion it never starts and CSS shows the finished state.
 */
import { useInView, useReducedMotion } from 'framer-motion'
import { useEffect, useRef, useState } from 'react'
import { REQUEST_FLOW } from '../../data/content'

const DONE = REQUEST_FLOW.length // one extra beat after the last stage, while the packet fades out

export function RequestJourney() {
  const ref = useRef<HTMLDivElement>(null)
  const inView = useInView(ref, { amount: 0.3 })
  const reduced = useReducedMotion()
  const [stage, setStage] = useState(-1) // -1: not started

  useEffect(() => {
    if (!inView || reduced) return
    const tick = () => setStage((s) => (s >= DONE ? 0 : s + 1))
    tick()
    const id = setInterval(tick, 2000)
    return () => clearInterval(id)
  }, [inView, reduced])

  return (
    <div
      ref={ref}
      className="sec-journey"
      data-stage={stage}
      style={{ ['--s' as string]: Math.min(Math.max(stage, 0), DONE - 1) / (DONE - 1) }}
    >
      <div className="sec-journey__track" aria-hidden>
        <span className="sec-journey__rail" />
        <span className="sec-journey__fill" />
        <span className="sec-journey__run">
          <i className="sec-journey__packet" />
        </span>
      </div>
      <ol className="sec-journey__stops">
        {REQUEST_FLOW.map((s, i) => (
          <li key={s.title} className={`sec-journey__stop${i === stage ? ' is-on' : ''}`}>
            <span className="sec-journey__node">
              <s.icon aria-hidden />
            </span>
            <div className="sec-journey__text">
              <span className="sec-journey__n">Stage {i + 1}</span>
              <h3 className="h3">{s.title}</h3>
              <p className="sec-journey__sum">{s.summary}</p>
              <ul>
                {s.points.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}
