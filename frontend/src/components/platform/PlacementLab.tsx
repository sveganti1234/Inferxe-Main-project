import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, LayoutGroup, animate, motion, useMotionValue, useTransform } from 'framer-motion'
import { Coins, Zap } from 'lucide-react'
import { MODELS, QUANTS, type Quant } from '../../data/gpus'
import { BUDGET_MAX, fmtGB, inr, recommend, type Candidate, type Priority } from '../../lib/calc'
import { Tilt } from './Tilt'

const CONTEXTS = [2048, 4096, 8192, 16384, 32768, 65536, 131072]
const STREAMS = [1, 2, 4, 8, 16, 32, 64]
const k = (n: number) => (n >= 1024 ? `${n / 1024}K` : String(n))

const ORDER: Record<Candidate['state'], number> = {
  recommended: 0,
  fits: 1,
  'no-price': 2,
  'over-budget': 3,
  'too-slow': 4,
  'too-small': 5,
}
const STATE_LABEL: Record<Candidate['state'], string> = {
  recommended: 'Best match',
  fits: 'Fits',
  'no-price': 'Fits · rate on request',
  'over-budget': 'Over budget',
  'too-slow': 'Too slow',
  'too-small': 'Not enough memory',
}

/** GB figure that counts from its previous value to the new one. */
function CountGB({ value }: { value: number }) {
  const mv = useMotionValue(value)
  const text = useTransform(mv, (v) => fmtGB(v))
  useEffect(() => {
    const c = animate(mv, value, { duration: 0.5, ease: [0.22, 1, 0.36, 1] })
    return () => c.stop()
  }, [mv, value])
  return <motion.b>{text}</motion.b>
}

/** Interactive fit check + ranking, driven by the same estimator as the GPU catalogue. */
export function PlacementLab() {
  const [modelId, setModelId] = useState('llama-3.1-8b')
  const [quant, setQuant] = useState<Quant>('fp16')
  const [ctx, setCtx] = useState(2) // index into CONTEXTS
  const [streams, setStreams] = useState(2) // index into STREAMS
  const [priority, setPriority] = useState<Priority>('cost')

  const { memory, candidates, pick, note } = useMemo(
    () =>
      recommend({
        modelId,
        quant,
        context: CONTEXTS[ctx],
        concurrency: STREAMS[streams],
        priority,
        budget: BUDGET_MAX,
        minTps: 0,
      }),
    [modelId, quant, ctx, streams, priority],
  )
  const sorted = [...candidates].sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.total - b.total)
  const parts = [
    { k: 'Weights', v: memory.weights, c: 'w' },
    { k: 'KV cache', v: memory.kv, c: 'kv' },
    { k: 'Overhead', v: memory.overhead, c: 'o' },
  ]

  return (
    <div className="pf-lab">
      <div className="pf-lab__controls">
        <label className="pf-field">
          <span>Model</span>
          <select value={modelId} onChange={(e) => setModelId(e.target.value)}>
            {MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>

        <div className="pf-field">
          <span>Precision</span>
          <div className="pf-seg" role="radiogroup" aria-label="Precision">
            {QUANTS.map((q) => (
              <button key={q.id} type="button" role="radio" aria-checked={quant === q.id} className={quant === q.id ? 'is-active' : ''} onClick={() => setQuant(q.id)}>
                {q.label.split(' ')[0]}
              </button>
            ))}
          </div>
        </div>

        <label className="pf-field">
          <span>
            Context length <b>{k(CONTEXTS[ctx])} tokens</b>
          </span>
          <input type="range" min={0} max={CONTEXTS.length - 1} value={ctx} onChange={(e) => setCtx(+e.target.value)} />
        </label>

        <label className="pf-field">
          <span>
            Requests at once <b>{STREAMS[streams]}</b>
          </span>
          <input type="range" min={0} max={STREAMS.length - 1} value={streams} onChange={(e) => setStreams(+e.target.value)} />
        </label>

        <div className="pf-field">
          <span>Priority</span>
          <div className="pf-seg" role="radiogroup" aria-label="Priority">
            {(
              [
                ['cost', 'Lowest cost', Coins],
                ['speed', 'Fastest', Zap],
              ] as const
            ).map(([id, label, Icon]) => (
              <button key={id} type="button" role="radio" aria-checked={priority === id} className={priority === id ? 'is-active' : ''} onClick={() => setPriority(id)}>
                <Icon size={14} aria-hidden /> {label}
              </button>
            ))}
          </div>
        </div>

        <div className="pf-lab__mem">
          <div className="pf-lab__memhead">
            <span>GPU memory needed</span>
            <CountGB value={memory.need} />
          </div>
          <div className="pf-lab__membar pf-shimmer">
            {parts.map((p) => (
              <motion.i key={p.c} className={`pf-mem--${p.c}`} animate={{ flexGrow: Math.max(p.v, 0.01) }} transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }} />
            ))}
          </div>
          <div className="pf-lab__legend">
            {parts.map((p) => (
              <span key={p.c}>
                <i className={`pf-mem--${p.c}`} /> {p.k} {fmtGB(p.v)}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="pf-lab__results">
        <LayoutGroup>
          <ul className="pf-gpus">
            {sorted.map((c) => (
              <motion.li layout key={c.key} transition={{ type: 'spring', stiffness: 420, damping: 36 }}>
                <Tilt>
                  <div className={`pf-gpu pf-gpu--${c.state}`}>
                    <div className="pf-gpu__top">
                      <b>{c.label}</b>
                      <span className="pf-gpu__vram">{fmtGB(c.total)}</span>
                    </div>
                    <span className="pf-gpu__state">{STATE_LABEL[c.state]}</span>
                    <div className="pf-gpu__fill" aria-hidden>
                      <motion.i
                        animate={{
                          width: `${Math.min(100, (memory.need / c.usable) * 100)}%`,
                        }}
                        transition={{ duration: 0.5 }}
                      />
                    </div>
                    <div className="pf-gpu__foot">
                      <span>{c.rate == null ? 'Rate on request' : `${inr(c.rate)}/hr`}</span>
                      <span>{c.headroom >= 0 ? `${Math.round(c.headroom * 100)}% spare` : 'Does not fit'}</span>
                    </div>
                  </div>
                </Tilt>
              </motion.li>
            ))}
          </ul>
        </LayoutGroup>
        <AnimatePresence>
          {!pick && note && (
            <motion.p className="pf-lab__note" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
              {note}
            </motion.p>
          )}
        </AnimatePresence>
        <p className="pf-lab__foot">
          Memory uses the same formula as the platform. Rates are planning figures from the GPU catalogue, not a live quote. “Fastest” ranks by memory bandwidth, which
          sets the upper limit on generation speed.
        </p>
      </div>
    </div>
  )
}
