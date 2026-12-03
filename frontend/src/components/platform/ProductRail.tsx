import { useEffect, useRef, useState, type ReactNode } from 'react'
import { motion, useScroll, useTransform } from 'framer-motion'
import { Link } from 'react-router-dom'
import { ArrowRight, Code2, Cpu, KeyRound, NotebookPen, type LucideIcon } from 'lucide-react'
import { Reveal } from '../ui/Reveal'
import { Tilt } from './Tilt'

interface Product {
  id: string
  icon: LucideIcon
  nav: string
  eyebrow: string
  title: string
  body: string
  points: string[]
  cta: { label: string; to: string }
  status: string
  live?: boolean
  shot: string
  url: string
}

const PRODUCTS: Product[] = [
  {
    id: 'p-gpus',
    icon: Cpu,
    nav: 'GPU Marketplace',
    eyebrow: 'Find a GPU',
    title: 'Compare GPUs before you rent one.',
    body: 'Browse GPU listings by memory, architecture, provider, region and price. Until providers publish live capacity, the marketplace shows a clearly labelled sample dataset. Deploying straight from a listing is coming next.',
    points: ['filter by provider, region and price', 'memory and architecture side by side', 'one-click deployment: coming soon'],
    cta: { label: 'Browse the GPU catalogue', to: '/gpus' },
    status: 'Preview · sample listings',
    shot: '/docs/gpus.webp',
    url: '/dashboard/app/gpus',
  },
  {
    id: 'p-api',
    icon: Code2,
    nav: 'Model API',
    eyebrow: 'Call a model',
    title: 'Prompt in, answer out. No GPU to manage.',
    body: 'Create an API key and call the Inferxe inference endpoint from any language, or try prompts in the Inference Playground first. Requests run when the inference service has a model provider configured, and the console tells you when it does not.',
    points: ['simple REST request, text and token usage back', 'the service picks the model and reports which one ran', 'playground built into the console'],
    cta: { label: 'Read the API guide', to: '/docs/inference-api' },
    status: 'Live · when a provider is configured',
    live: true,
    shot: '/docs/playground.webp',
    url: '/dashboard/app/playground',
  },
  {
    id: 'p-nb',
    icon: NotebookPen,
    nav: 'Notebooks & SSH',
    eyebrow: 'Experiment',
    title: 'Notebook sessions and SSH keys.',
    body: 'Create notebook sessions and register the SSH keys you will use with GPUs. Today the session records are real but their runtime is simulated, so no GPU or Jupyter server is started yet.',
    points: ['create, start and stop session records', 'register public SSH keys', 'real GPU runtimes arrive with deployments'],
    cta: { label: 'Set up SSH keys', to: '/docs/ssh-keys' },
    status: 'Preview · runtime simulated',
    shot: '/docs/ssh-keys.webp',
    url: '/dashboard/app/ssh-keys',
  },
  {
    id: 'p-keys',
    icon: KeyRound,
    nav: 'Keys & usage',
    eyebrow: 'Operate',
    title: 'Keys, usage and billing in one place.',
    body: 'Create an API key and revoke it in one click; the full key is shown only once. Usage, billing and the wallet sit alongside, with demo data until pricing is configured.',
    points: ['create and revoke API keys', 'usage views (sample metrics for now)', 'wallet and billing (demo, no real payments)'],
    cta: { label: 'Manage API keys', to: '/docs/api-keys' },
    status: 'API keys live · usage and billing demo',
    shot: '/docs/api-keys.webp',
    url: '/dashboard/app/api-keys',
  },
]

/** Screenshot that drifts a little slower than the page while it scrolls past. */
function Parallax({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end start'] })
  const y = useTransform(scrollYProgress, [0, 1], [36, -36])
  return (
    <motion.div ref={ref} style={{ y }}>
      {children}
    </motion.div>
  )
}

/** gpu.ai-style product walk-through: sticky rail on the left, one block per product with a real console screenshot. */
export function ProductRail() {
  const [active, setActive] = useState(PRODUCTS[0].id)

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.find((e) => e.isIntersecting)
        if (hit) setActive(hit.target.id)
      },
      { rootMargin: '-45% 0px -50% 0px' },
    )
    PRODUCTS.forEach((p) => {
      const el = document.getElementById(p.id)
      if (el) io.observe(el)
    })
    return () => io.disconnect()
  }, [])

  return (
    <div className="pf-rail">
      <nav className="pf-rail__nav" aria-label="Products">
        <ul>
          {PRODUCTS.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className={p.id === active ? 'is-active' : ''}
                aria-current={p.id === active ? 'true' : undefined}
                onClick={() => document.getElementById(p.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
              >
                {p.nav}
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <div className="pf-rail__blocks">
        {PRODUCTS.map((p) => (
          <article key={p.id} id={p.id} className={`pf-prod${p.id === active ? ' is-active' : ''}`}>
            <Reveal className="pf-prod__copy">
              <span className="pf-prod__eyebrow">
                <span className="pf-prod__badge">
                  <p.icon size={18} aria-hidden />
                </span>
                {p.eyebrow}
              </span>
              <span className={`pf-prod__status${p.live ? ' is-live' : ''}`}>{p.status}</span>
              <h3 className="pf-prod__title">{p.title}</h3>
              <p className="pf-prod__body">{p.body}</p>
              <ul className="pf-prod__points">
                {p.points.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
              <Link to={p.cta.to} className="pf-link">
                {p.cta.label} <ArrowRight size={15} aria-hidden />
              </Link>
            </Reveal>
            <Reveal x={30} className="pf-prod__shot">
              <Parallax>
                <Tilt strength={0.3}>
                  <figure className="pf-window">
                    <i className="pf-window__scan" aria-hidden />
                    <div className="pf-window__bar">
                      <span className="pf-dots" aria-hidden>
                        <i /> <i /> <i />
                      </span>
                      <span className="pf-window__url">inferxe{p.url}</span>
                    </div>
                    <img src={p.shot} alt={`Inferxe console: ${p.nav}`} loading="lazy" width={1280} height={800} />
                  </figure>
                </Tilt>
              </Parallax>
            </Reveal>
          </article>
        ))}
      </div>
    </div>
  )
}
