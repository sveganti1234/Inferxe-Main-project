/**
 * Risk framework: the NIST CSF 2.0 wheel, with Govern at the centre as the framework draws it. The ring and spokes draw in,
 * the functions appear in turn, and selecting one shows what we do under it plus example risks from our register.
 */
import { AnimatePresence, motion, useInView } from 'framer-motion'
import { useRef, useState } from 'react'
import { CSF_FUNCTIONS, RISKS } from '../../data/content'

const R = 150 // ring radius in the 400 × 400 drawing
const OUTER = CSF_FUNCTIONS.filter((f) => f.name !== 'Govern')
const spot = (k: number) => {
  const a = (-90 + k * (360 / OUTER.length)) * (Math.PI / 180)
  return { x: 200 + R * Math.cos(a), y: 200 + R * Math.sin(a) }
}

export function CsfWheel() {
  const ref = useRef<HTMLDivElement>(null)
  const shown = useInView(ref, { once: true, amount: 0.35 })
  const [active, setActive] = useState('Govern')
  const fn = CSF_FUNCTIONS.find((f) => f.name === active)!
  const draw = (delay: number) => ({
    initial: { pathLength: 0, opacity: 0 },
    animate: shown ? { pathLength: 1, opacity: 1 } : undefined,
    transition: { duration: 1.1, delay, ease: [0.22, 1, 0.36, 1] as const },
  })

  return (
    <div ref={ref} className="sec-csfw">
      <div className="sec-csfw__wheel">
        <svg viewBox="0 0 400 400" aria-hidden>
          <motion.circle cx="200" cy="200" r={R} className="sec-csfw__ring" {...draw(0)} />
          {OUTER.map((f, k) => {
            const p = spot(k)
            return (
              <motion.line
                key={f.name}
                x1="200"
                y1="200"
                x2={p.x}
                y2={p.y}
                className={`sec-csfw__spoke${active === f.name ? ' is-on' : ''}`}
                {...draw(0.3 + k * 0.08)}
              />
            )
          })}
        </svg>
        {CSF_FUNCTIONS.map((f) => {
          const k = OUTER.indexOf(f)
          const p = k < 0 ? { x: 200, y: 200 } : spot(k)
          return (
            <motion.button
              key={f.name}
              type="button"
              aria-pressed={active === f.name}
              className={`sec-csfw__fn${k < 0 ? ' sec-csfw__fn--core' : ''}`}
              style={{ left: `${p.x / 4}%`, top: `${p.y / 4}%` }}
              initial={{ opacity: 0, scale: 0.6 }}
              animate={shown ? { opacity: 1, scale: 1 } : undefined}
              transition={{ duration: 0.5, delay: k < 0 ? 0.1 : 0.55 + k * 0.12, ease: [0.22, 1, 0.36, 1] }}
              onClick={() => setActive(f.name)}
            >
              <f.icon aria-hidden />
              <span>{f.name}</span>
            </motion.button>
          )
        })}
      </div>

      <div className="sec-csfw__panel" aria-live="polite">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={fn.name}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.28 }}
          >
            <span className="sec-csfw__kicker">{fn.name === 'Govern' ? 'At the centre' : 'Function'}</span>
            <h3 className="h3 sec-csfw__name">{fn.name}</h3>
            <p>{fn.body}</p>
            <span className="sec-csfw__evidence">{fn.evidence}</span>
            <span className="sec-csfw__kicker">Example risks from our register</span>
            <ul className="sec-csfw__risks">
              {fn.risks.map((id) => {
                const r = RISKS.find((x) => x.id === id)!
                return (
                  <li key={id}>
                    <code>{r.id}</code>
                    <span>{r.title}</span>
                    <b title="Likelihood × impact">
                      <span className="sr-only">score </span>
                      {r.l * r.i}
                    </b>
                  </li>
                )
              })}
            </ul>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  )
}
