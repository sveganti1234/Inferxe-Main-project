import { AnimatePresence, motion, useMotionValueEvent, useScroll } from 'framer-motion'
import { ArrowRight, RotateCcw } from 'lucide-react'
import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'

const USE_CASES = [
  {
    id: 'chat',
    label: 'Chatbots',
    windowTitle: 'Inferxe: Interactive Chat',
    body: 'Streaming replies depend on a fast first token. Placement keeps only GPUs that hold your model and KV cache, then ranks by TTFT within budget. No GPU needed? Call a hosted chat model and pay per token.',
    link: '/llm-portal',
  },
  {
    id: 'rag',
    label: 'RAG',
    windowTitle: 'Inferxe: Long-Context RAG',
    body: 'Retrieval pipelines send large prompts. Inferxe sizes the KV cache from your context and concurrency so the chosen GPU has real headroom.',
    link: '/gpus',
  },
  {
    id: 'agents',
    label: 'Agents',
    windowTitle: 'Inferxe: Agentic Loops',
    body: 'Agents make many short, sequential tool calls. Speed-priority placement favours memory bandwidth and steady throughput per request.',
    link: '/platform',
  },
  {
    id: 'batch',
    label: 'Batch',
    windowTitle: 'Inferxe: Batch Inference',
    body: 'Offline generation and evaluation can tolerate latency. Cost-priority placement picks the cheapest compatible GPU across providers.',
    link: '/pricing',
  },
  {
    id: 'embed',
    label: 'Embeddings',
    windowTitle: 'Inferxe: Vector Embeddings',
    body: 'Embedding models are compact. Placement selects smaller GPUs when they meet your throughput target, keeping spend low.',
    link: '/gpus',
  },
]

function WorkloadDemo({ id, replayKey }: { id: string; replayKey: number }) {
  if (id === 'chat') {
    const tokens = ['Routed', 'to', 'L40S', '(48 GB)', 'in', 'ap-south', '·', 'TTFT', '118 ms', '·', 'Streaming', 'at', '86 tok/s.']
    return (
      <div className="uc-demo" key={`chat-${replayKey}`}>
        <div className="uc-demo__bar">
          <span className="uc-demo__pill is-live">L40S · 48 GB</span>
          <span className="uc-demo__stat">TTFT <b>118 ms</b></span>
          <span className="uc-demo__stat"><b>86</b> tok/s</span>
        </div>
        <div className="uc-demo__chat-prompt">
          <span>USER</span>
          <p>Summarize Q3 GPU spend across Mumbai &amp; Singapore regions.</p>
        </div>
        <div className="uc-demo__chat-reply">
          <span>INFERXE</span>
          <p>
            {tokens.map((t, i) => (
              <motion.span
                key={i}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.08, duration: 0.25 }}
                style={{ display: 'inline-block', marginRight: '0.32em' }}
              >
                {t}
              </motion.span>
            ))}
            <motion.span
              className="uc-demo__cursor"
              animate={{ opacity: [1, 0, 1] }}
              transition={{ repeat: Infinity, duration: 0.9 }}
            />
          </p>
        </div>
      </div>
    )
  }

  if (id === 'rag') {
    const bars = [
      { label: 'Model weights (14B FP8)', pct: 42, val: '16.2 GB' },
      { label: 'KV cache (32K ctx × 8)', pct: 34, val: '12.8 GB' },
      { label: 'Runtime headroom', pct: 14, val: '5.4 GB' },
    ]
    return (
      <div className="uc-demo" key={`rag-${replayKey}`}>
        <div className="uc-demo__bar">
          <span className="uc-demo__pill is-live">32K Context</span>
          <span className="uc-demo__stat">34.4 / <b>48 GB</b> VRAM</span>
        </div>
        <div className="uc-demo__bars">
          {bars.map((b, i) => (
            <div key={b.label} className="uc-demo__bar-row">
              <div className="uc-demo__bar-meta">
                <span>{b.label}</span>
                <b>{b.val}</b>
              </div>
              <div className="uc-demo__track">
                <motion.i
                  initial={{ width: 0 }}
                  animate={{ width: `${b.pct}%` }}
                  transition={{ duration: 0.7, delay: i * 0.14, ease: [0.22, 1, 0.36, 1] }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  if (id === 'agents') {
    const nodes = ['Plan', 'SQL Tool', 'Verify', 'Reply']
    return (
      <div className="uc-demo" key={`agents-${replayKey}`}>
        <div className="uc-demo__bar">
          <span className="uc-demo__pill is-live">Speed Mode</span>
          <span className="uc-demo__stat">4 steps · <b>620 ms</b></span>
        </div>
        <div className="uc-demo__nodes">
          {nodes.map((n, i) => (
            <motion.div
              key={n}
              className="uc-demo__node"
              initial={{ opacity: 0.25, scale: 0.94 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: i * 0.22, duration: 0.35 }}
            >
              <span className="uc-demo__node-dot" />
              <strong>{n}</strong>
              <small>{120 + i * 35} ms</small>
            </motion.div>
          ))}
        </div>
      </div>
    )
  }

  if (id === 'batch') {
    const jobs = [
      { name: 'eval-suite-01', pct: 100, gpu: 'L40S · ₹100/hr' },
      { name: 'doc-extract-02', pct: 82, gpu: 'L40S · ₹100/hr' },
      { name: 'synth-data-03', pct: 58, gpu: 'L4 · ₹60/hr' },
    ]
    return (
      <div className="uc-demo" key={`batch-${replayKey}`}>
        <div className="uc-demo__bar">
          <span className="uc-demo__pill is-live">Cost Mode</span>
          <span className="uc-demo__stat"><b>-38%</b> vs static H100</span>
        </div>
        <div className="uc-demo__bars">
          {jobs.map((j, i) => (
            <div key={j.name} className="uc-demo__bar-row">
              <div className="uc-demo__bar-meta">
                <span>{j.name}</span>
                <b>{j.gpu}</b>
              </div>
              <div className="uc-demo__track">
                <motion.i
                  initial={{ width: 0 }}
                  animate={{ width: `${j.pct}%` }}
                  transition={{ duration: 0.85, delay: i * 0.15, ease: [0.22, 1, 0.36, 1] }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  const heights = [48, 66, 78, 92, 84, 96, 88, 94]
  return (
    <div className="uc-demo" key={`embed-${replayKey}`}>
      <div className="uc-demo__bar">
        <span className="uc-demo__pill is-live">NVIDIA L4 · 24 GB</span>
        <span className="uc-demo__stat"><b>12,400</b> vec/s</span>
      </div>
      <div className="uc-demo__chart">
        {heights.map((h, i) => (
          <motion.i
            key={i}
            initial={{ height: 0 }}
            animate={{ height: `${h}%` }}
            transition={{ duration: 0.55, delay: i * 0.06, ease: [0.22, 1, 0.36, 1] }}
          />
        ))}
      </div>
      <div className="uc-demo__bar-meta">
        <span>bge-large-en-v1.5</span>
        <b>₹60/hr</b>
      </div>
    </div>
  )
}

/**
 * Two-column scroll-driven workload showcase (matches the reference split layout):
 * Left: vertical list where the active item expands with description + link.
 * Right: framed live animated app window with replay button.
 */
export function UseCaseSwitcher() {
  const ref = useRef<HTMLElement>(null)
  const [active, setActive] = useState(0)
  const [replayKey, setReplayKey] = useState(0)
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end end'] })

  useMotionValueEvent(scrollYProgress, 'change', (v) => {
    setActive(Math.min(USE_CASES.length - 1, Math.floor(v * USE_CASES.length)))
  })

  const current = USE_CASES[active]

  return (
    <section ref={ref} className="uc-sec" style={{ height: `${USE_CASES.length * 45 + 65}vh` }} aria-label="Use cases">
      <div className="uc-sec__sticky">
        <div className="container uc-split">
          <div className="uc-split__left">
            <p className="uc__intro">
              Inferxe runs every kind of AI workload: on a GPU placed across your clouds, or through hosted LLMs in the LLM Portal.
            </p>
            <div className="uc-list" role="tablist" aria-label="Workloads">
              {USE_CASES.map((u, i) => {
                const isOn = i === active
                return (
                  <div key={u.id} className={`uc-list__item ${isOn ? 'is-on' : ''}`}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isOn}
                      className="uc-list__btn"
                      onClick={() => setActive(i)}
                    >
                      {u.label}
                    </button>
                    <AnimatePresence initial={false}>
                      {isOn && (
                        <motion.div
                          className="uc-list__body"
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
                          style={{ overflow: 'hidden' }}
                        >
                          <p>{u.body}</p>
                          <Link to={u.link} className="link-arrow uc-list__more">
                            See more <ArrowRight size={14} aria-hidden />
                          </Link>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="uc-split__right">
            <div className="uc-frame">
              <div className="uc-window">
                <div className="uc-window__chrome">
                  <span className="uc-window__dots" aria-hidden>
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="uc-window__title">{current.windowTitle}</span>
                </div>
                <div className="uc-window__body">
                  <AnimatePresence mode="wait">
                    <motion.div
                      key={`${current.id}-${replayKey}`}
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -8 }}
                      transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                    >
                      <WorkloadDemo id={current.id} replayKey={replayKey} />
                    </motion.div>
                  </AnimatePresence>
                </div>
              </div>
              <button
                type="button"
                className="uc-frame__replay"
                aria-label="Replay preview"
                onClick={() => setReplayKey((k) => k + 1)}
              >
                <RotateCcw size={15} aria-hidden />
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
