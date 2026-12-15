/**
 * Privacy: where a request's data goes. The gateway sits at the centre; each link carries a pulse in the direction data moves.
 * Pulses animate only transform and opacity, and start when the diagram scrolls into view.
 */
import { useInView } from 'framer-motion'
import { Cpu, Database, MonitorSmartphone, Receipt, ShieldCheck, type LucideIcon } from 'lucide-react'
import { useRef } from 'react'

const NODES: { id: string; icon: LucideIcon; title: string; sub: string }[] = [
  { id: 'you', icon: MonitorSmartphone, title: 'You', sub: 'Browser, SDK or app' },
  { id: 'gw', icon: ShieldCheck, title: 'Inferxe gateway', sub: 'Identity verified, input checked, rate limited' },
  { id: 'llm', icon: Cpu, title: 'Inference provider', sub: 'Receives the prompt and settings, server to server' },
  { id: 'db', icon: Database, title: 'Your data', sub: 'Scoped to your sign-in, with row-level security' },
  { id: 'usage', icon: Receipt, title: 'Usage record', sub: 'Model, tokens, latency and cost. No prompt text.' },
]
// link id, label, and which way the pulse runs on wide screens (on narrow screens every link runs downward)
const LINKS: { id: string; label: string; dir: 'right' | 'up' | 'down' }[] = [
  { id: 'l-you', label: 'HTTPS', dir: 'right' },
  { id: 'l-llm', label: 'server-side key', dir: 'right' },
  { id: 'l-db', label: 'TLS', dir: 'down' },
  { id: 'l-usage', label: 'metadata only', dir: 'up' },
]

function Node({ n }: { n: (typeof NODES)[number] }) {
  return (
    <div className={`sec-dflow__node sec-dflow__node--${n.id}`}>
      <span className="sec-dflow__icon">
        <n.icon aria-hidden />
      </span>
      <b>{n.title}</b>
      <span>{n.sub}</span>
    </div>
  )
}

function Link({ l, i }: { l: (typeof LINKS)[number]; i: number }) {
  return (
    <div
      className={`sec-dflow__link sec-dflow__link--${l.dir} sec-dflow__${l.id}`}
      style={{ ['--d' as string]: `${i * 0.45}s` }}
      aria-hidden
    >
      <span className="sec-dflow__run">
        <i />
      </span>
      <em>{l.label}</em>
    </div>
  )
}

export function DataFlow() {
  const ref = useRef<HTMLDivElement>(null)
  const live = useInView(ref, { once: true, amount: 0.35 })
  const [you, gw, llm, db, usage] = NODES
  const [lYou, lLlm, lDb, lUsage] = LINKS
  return (
    <figure ref={ref} className={`sec-dflow${live ? ' is-live' : ''}`}>
      {/* DOM order is the narrow-screen reading order; wide screens place items by grid area */}
      <Node n={you} />
      <Link l={lYou} i={0} />
      <Node n={gw} />
      <Link l={lLlm} i={1} />
      <Node n={llm} />
      <Link l={lDb} i={2} />
      <Node n={db} />
      <Link l={lUsage} i={3} />
      <Node n={usage} />
      <figcaption className="sr-only">
        Your request reaches the Inferxe gateway over HTTPS. The gateway verifies identity, checks the input and applies rate limits. It
        sends the prompt and settings to the inference provider server to server, reads and writes your data over TLS with row-level
        security, and records usage as model, tokens, latency and cost, without the prompt text.
      </figcaption>
    </figure>
  )
}
