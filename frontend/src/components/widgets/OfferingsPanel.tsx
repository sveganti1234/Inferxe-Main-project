import { AnimatePresence, motion, useMotionValueEvent, useScroll } from 'framer-motion'
import { ArrowRight, BarChart3, Cpu, MessageSquareCode, ShieldCheck, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ConsolePreview, type ConsolePreviewTab } from './ConsolePreview'

type OfferingId = 'gpus' | 'inference' | 'deployments' | 'billing'

interface Offering {
  id: OfferingId
  rail: string
  kicker: string
  icon: LucideIcon
  title: string
  body: string
  bullets: string[]
  cta: { label: string; to: string }
  consoleTab: ConsolePreviewTab
}

const OFFERINGS: Offering[] = [
  {
    id: 'gpus',
    rail: 'GPU marketplace',
    kicker: 'on-demand compute',
    icon: Cpu,
    title: "Every provider's GPUs. One placement.",
    body: 'Browse listed NVIDIA capacity across India and global clouds. Inferxe filters by VRAM and runtime, then scores price, latency and availability before you launch.',
    bullets: ['L4 · L40S · H100 · H200 first', 'compatibility before price', 'SSH-ready deployments in minutes'],
    cta: { label: 'Open GPU marketplace', to: '/gpus' },
    consoleTab: 'gpus',
  },
  {
    id: 'inference',
    rail: 'LLM Portal',
    kicker: 'pay per token',
    icon: MessageSquareCode,
    title: 'Many models. One API key.',
    body: 'Call hosted LLMs from Groq, OpenRouter, Gemini and Cerebras through one OpenAI-compatible API. Try any model in the Playground first; every request is charged per token from the same wallet as your GPUs.',
    bullets: ['model catalogue with ₹ per 1M tokens', 'Playground with file attachments', 'request history and per-token billing'],
    cta: { label: 'Explore the LLM Portal', to: '/llm-portal' },
    consoleTab: 'overview',
  },
  {
    id: 'deployments',
    rail: 'Deployments',
    kicker: 'ops & lifecycle',
    icon: BarChart3,
    title: 'Launch, observe, iterate from one console.',
    body: 'Track running and provisioning workloads, TTFT and spend, then feed measured performance back into the next routing decision.',
    bullets: ['live deployment status', 'TTFT · tokens/sec · ₹/hr', 'audit trail on every lifecycle action'],
    cta: { label: 'How it works', to: '/how-it-works' },
    consoleTab: 'deployments',
  },
  {
    id: 'billing',
    rail: 'Billing & wallet',
    kicker: 'transparent spend',
    icon: ShieldCheck,
    title: 'Spend you can explain.',
    body: 'Wallet balance, verified month spend and estimated burn sit next to every placement. Policy-aware routing can also pin region and residency for India-first workloads.',
    bullets: ['one wallet for GPU hours and LLM tokens', 'est. burn and runway', 'region & residency as constraints'],
    cta: { label: 'View pricing', to: '/pricing' },
    consoleTab: 'billing',
  },
]

/**
 * Scroll-driven offerings: the panel stays sticky while the visitor scrolls through
 * each frame (GPU marketplace → LLM Portal → Deployments → Billing & wallet).
 * Clicking a rail item also jumps to that frame.
 */
export function OfferingsPanel() {
  const sectionRef = useRef<HTMLElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)
  const [ledTop, setLedTop] = useState(17)
  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start start', 'end end'],
  })

  useMotionValueEvent(scrollYProgress, 'change', (v) => {
    setActive(Math.min(OFFERINGS.length - 1, Math.floor(v * OFFERINGS.length)))
  })

  const current = OFFERINGS[active]
  const Icon = current.icon

  useEffect(() => {
    const root = railRef.current
    if (!root) return
    const btn = root.querySelectorAll<HTMLButtonElement>('.br-off-railbtn')[active]
    if (!btn) return
    setLedTop(btn.offsetTop + btn.offsetHeight / 2 - 4)
  }, [active])

  return (
    <section
      ref={sectionRef}
      className="console-sec br-off-sec"
      id="console"
      style={{ height: `${OFFERINGS.length * 55 + 20}vh` }}
      aria-label="Console offerings"
    >
      <div className="br-off-sticky">
        <div className="container br-off-grid">
          <div className="br-off-railcol" ref={railRef}>
            <i className="br-rail-led" style={{ top: ledTop }} aria-hidden />
            <nav className="br-off-rail" aria-label="Offerings">
              {OFFERINGS.map((o, i) => (
                <button
                  key={o.id}
                  type="button"
                  className={`br-off-railbtn ${i === active ? 'is-on' : ''}`}
                  aria-current={i === active ? 'true' : undefined}
                  onClick={() => setActive(i)}
                >
                  {o.rail}
                </button>
              ))}
            </nav>
          </div>

          <div className="br-off-panels">
            <AnimatePresence mode="wait">
              <motion.article
                key={current.id}
                className="br-off-panel"
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
              >
                <div className="br-off-copy">
                  <div className="br-off-kickrow">
                    <span className="br-off-icon">
                      <Icon size={16} aria-hidden />
                    </span>
                    <p className="br-off-kicker">{current.kicker}</p>
                  </div>
                  <h3>{current.title}</h3>
                  <p className="br-off-body">{current.body}</p>
                  <ul className="br-off-bullets">
                    {current.bullets.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                  <Link to={current.cta.to} className="br-off-cta">
                    {current.cta.label} <ArrowRight size={14} aria-hidden />
                  </Link>
                </div>

                <div className="br-off-frame">
                  <ConsolePreview
                    tab={current.consoleTab}
                    onTabChange={(tab) => {
                      const idx = OFFERINGS.findIndex((o) => o.consoleTab === tab)
                      if (idx >= 0) setActive(idx)
                    }}
                  />
                </div>
              </motion.article>
            </AnimatePresence>
          </div>
        </div>
      </div>
    </section>
  )
}
