import { useRef, useState, type ComponentType } from 'react'
import { motion, useMotionValueEvent, useScroll, useTransform, type Variants } from 'framer-motion'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  BarChart3,
  Bell,
  Check,
  HardDrive,
  HeartPulse,
  KeyRound,
  ListChecks,
  MemoryStick,
  Route,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react'
import { CtaBand } from '../components/CtaBand'
import { DotGlobe, type GlobeMarker } from '../components/platform/DotGlobe'
import { HeroTiles, useTick } from '../components/platform/HeroTiles'
import { EASE, PfAmbient, PfHero } from '../components/platform/PfHero'
import { PlacementLab } from '../components/platform/PlacementLab'
import { ProductRail } from '../components/platform/ProductRail'
import { Tilt } from '../components/platform/Tilt'
import { LinkButton } from '../components/ui/Button'
import { Glass } from '../components/ui/Glass'
import { Counter } from '../components/ui/Counter'
import { Reveal, Stagger, StaggerItem } from '../components/ui/Reveal'
import { SectionHead } from '../components/ui/SectionHead'
import { GPUS, MODELS } from '../data/gpus'
import { usePageMeta } from '../lib/hooks'
import { GpuOrLlm, KeyTile } from '../components/platform/LlmParts'
import '../styles/platform.css'

/* ── Before / after ─────────────────────────────────────────── */
const COMPARE = [
  {
    q: 'Will my model fit?',
    before: 'Add up weights, KV cache and runtime overhead by hand.',
    after: 'Memory is estimated from the model, precision, context and traffic. GPUs that cannot hold it are ruled out.',
  },
  {
    q: 'Which option is cheapest?',
    before: 'Compare hourly, per-minute and reserved prices across provider tabs.',
    after: 'GPU options side by side in ₹ per hour, with a cost estimate before you commit.',
  },
  {
    q: 'Will it be fast enough?',
    before: 'Read datasheets and hope.',
    after: 'Rank the options by speed, or set a minimum tokens per second and drop anything slower.',
  },
  {
    q: 'Where will it run?',
    before: 'Check each provider’s regions one by one.',
    after: 'Limit recommendations to a region, a provider, or sovereign capacity only.',
  },
  {
    q: 'How do I launch it?',
    before: 'Learn a new console and API for every provider.',
    after: 'One console and one API, whichever provider runs the GPU. GPU deployments are coming soon.',
  },
]

/* ── How a GPU is chosen ────────────────────────────────────── */
const PIPE: { icon: LucideIcon; title: string; body: string }[] = [
  {
    icon: ListChecks,
    title: 'Describe',
    body: 'The model, its precision, how much context you need and how many requests run at once. Add a budget, a speed floor or a region if they matter.',
  },
  {
    icon: MemoryStick,
    title: 'Check the fit',
    body: 'Memory needed = model weights + KV cache + runtime overhead. A GPU without enough memory is ruled out, whatever it costs.',
  },
  {
    icon: SlidersHorizontal,
    title: 'Filter',
    body: 'Offers over your budget, below your speed floor or outside your region or provider list are dropped.',
  },
  {
    icon: Route,
    title: 'Rank',
    body: 'What remains is ordered by your priority, cost, speed or policy, so you get a shortlist with the reasons, not a guess.',
  },
]

/** Four steps that light up one by one as the section scrolls past. */
function Pipeline() {
  const ref = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ['start 80%', 'end 45%'],
  })
  const [lit, setLit] = useState(0)
  useMotionValueEvent(scrollYProgress, 'change', (v) => setLit(Math.min(PIPE.length, Math.floor(v * PIPE.length + 0.35))))
  const head = useTransform(scrollYProgress, (v) => `${Math.min(1, Math.max(0, v)) * 100}%`)
  return (
    <div className="pf-pipe" ref={ref}>
      <div className="pf-pipe__rail" aria-hidden>
        <motion.i style={{ scaleX: scrollYProgress }} />
        <motion.b className="pf-pipe__head" style={{ left: head }} />
      </div>
      {PIPE.map((p, i) => (
        <div key={p.title} className={`pf-pipe__step${i < lit ? ' is-lit' : ''}`}>
          <span className="pf-pipe__icon">
            <p.icon size={20} aria-hidden />
          </span>
          <span className="pf-pipe__n">Step {i + 1}</span>
          <h3 className="h3">{p.title}</h3>
          <p>{p.body}</p>
        </div>
      ))}
    </div>
  )
}

/* ── Everything around the GPU: each card has a small live screen. Values are illustrative. ── */
const SSH_LINE = 'ssh-ed25519 AAAAC3NzaC1lZDI1 you@laptop'
function SshScreen() {
  const t = useTick(70) % (SSH_LINE.length + 30)
  return (
    <div className="pf-tile__api">
      <p className="pf-tile__mono">
        <b>add key</b> · public key only
      </p>
      <p className="pf-tile__reply" style={{ fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
        {SSH_LINE.slice(0, t)}
        {t < SSH_LINE.length && <i className="pf-caret" />}
      </p>
      <p className={`pf-c-str pf-tile__out${t >= SSH_LINE.length ? ' is-on' : ''}`}>registered ✓</p>
    </div>
  )
}

function StorageScreen() {
  const fill = 20 + ((useTick(500) * 3) % 60)
  return (
    <div className="pf-tile__fit">
      <p className="pf-tile__mono">
        workspace · <b>your files</b>
      </p>
      <div className="pf-tile__gauge">
        <motion.i animate={{ width: `${fill}%` }} transition={{ duration: 0.5 }} />
      </div>
      <p className="pf-tile__big">
        {fill} <small>GB of datasets and checkpoints</small>
      </p>
    </div>
  )
}

const BARS = [38, 62, 45, 80, 55, 70, 92, 60]
function UsageScreen() {
  const t = useTick(900)
  return (
    <div className="pf-tile__fit">
      <p className="pf-tile__mono">
        requests per hour · <b>your traffic</b>
      </p>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 90 }}>
        {BARS.map((_, i) => (
          <motion.i
            key={i}
            style={{ flex: 1, borderRadius: 4, background: 'linear-gradient(180deg, var(--brand-hi), var(--brand))', opacity: 0.85 }}
            animate={{ height: `${BARS[(i + t) % BARS.length]}%` }}
            transition={{ duration: 0.6, ease: EASE }}
          />
        ))}
      </div>
    </div>
  )
}

const EVENTS = ['Wallet topped up', 'API key created', 'Low balance warning', 'Deployment update']
function NotifyScreen() {
  const t = useTick(1500)
  return (
    <div className="pf-tile__rank">
      <p className="pf-tile__mono">
        notifications · <b>{(t % 9) + 1} new</b>
      </p>
      <ul>
        {[0, 1, 2].map((k) => {
          const e = EVENTS[(t + k) % EVENTS.length]
          return (
            <motion.li layout key={`${t}-${e}`} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} className={k === 0 ? 'is-top' : ''}>
              <span>{e}</span>
              <Bell size={12} aria-hidden />
            </motion.li>
          )
        })}
      </ul>
    </div>
  )
}

function HealthScreen() {
  const t = useTick(1200)
  const temp = 58 + ((t * 7) % 14)
  const mem = 40 + ((t * 11) % 35)
  return (
    <div className="pf-tile__rank">
      <p className="pf-tile__mono">
        gpu-0 · <b>healthy</b>
      </p>
      <ul>
        <li className="is-top">
          <span>temperature</span>
          <span>{temp} °C</span>
        </li>
        <li>
          <span>memory used</span>
          <span>{mem}%</span>
        </li>
        <li>
          <span>ECC errors</span>
          <span>0</span>
        </li>
      </ul>
    </div>
  )
}

const ESSENTIALS: { icon: LucideIcon; title: string; body: string; Screen: ComponentType }[] = [
  { icon: KeyRound, title: 'API keys', body: 'Create and revoke keys. The full key is shown only once.', Screen: KeyTile },
  { icon: Terminal, title: 'SSH keys', body: 'Register your public SSH keys once. They are saved to your account for your GPUs.', Screen: SshScreen },
  { icon: HardDrive, title: 'Workspace storage', body: 'Upload, organise, download and delete files for datasets and checkpoints.', Screen: StorageScreen },
  { icon: BarChart3, title: 'Usage & analytics', body: 'Request, token, latency and cost views built from your recorded requests.', Screen: UsageScreen },
  { icon: Bell, title: 'Notifications', body: 'Account and system events in the console.', Screen: NotifyScreen },
  { icon: HeartPulse, title: 'GPU health checks', body: 'Operators check GPU temperature, memory and errors from real telemetry, never estimates.', Screen: HealthScreen },
]

/* ── Where capacity runs ────────────────────────────────────── */
// The JarvisLabs adapter targets in-south-1 (backend/providers/jarvislabs/adapter.py); provisioning is not live yet.
const MARKERS: GlobeMarker[] = [{ lon: 77.6, lat: 13, label: 'INDIA SOUTH · FIRST REGION' }]
const REGIONS = [
  {
    name: 'India South',
    note: 'first region · JarvisLabs adapter',
    live: false,
  },
  { name: 'More regions', note: 'with each new provider adapter', live: false },
]

/* ── Live vs next ───────────────────────────────────────────── */
const STAGES = [
  {
    tag: 'Available now',
    tone: 'now',
    items: [
      'GPU fit check and recommendations',
      'GPU catalogue with planning rates',
      'Cost estimator',
      'API keys',
      'Model API and Inference Playground, when a model provider is configured',
    ],
  },
  {
    tag: 'Preview',
    tone: 'preview',
    items: [
      'GPU Marketplace with a labelled sample dataset',
      'Notebook sessions, runtime simulated',
      'Usage, billing and wallet with demo data',
      'SSH keys stored in your browser session',
    ],
  },
  {
    tag: 'Next',
    tone: 'next',
    items: [
      'GPU deployments through the JarvisLabs adapter',
      'Workspace storage for datasets and checkpoints',
      'More GPU providers through new adapters',
      'Live price comparison across providers',
    ],
  },
  {
    tag: 'Later',
    tone: 'later',
    items: [
      'Routing that learns from measured latency, errors and cost',
      'Automatic failover between providers',
      'Model quality benchmarks alongside speed and cost',
      'Multi-region and enterprise control plane',
    ],
  },
]

// Architecture diagram: tiers drop in one after another, their nodes pop in after them.
const ARCH: Variants = { hidden: {}, show: { transition: { staggerChildren: 0.22 } } }
const TIER: Variants = {
  hidden: { opacity: 0, y: 24, scale: 0.97 },
  show: { opacity: 1, y: 0, scale: 1, transition: { duration: 0.6, ease: EASE, staggerChildren: 0.07, delayChildren: 0.2 } },
}
const NODE: Variants = { hidden: { opacity: 0, scale: 0.8 }, show: { opacity: 1, scale: 1, transition: { type: 'spring', stiffness: 420, damping: 24 } } }
const LINK: Variants = { hidden: { scaleY: 0 }, show: { scaleY: 1, transition: { duration: 0.4, ease: EASE } } }
const STAGE_ITEM: Variants = {
  hidden: { opacity: 0, x: -12 },
  show: (i: number) => ({ opacity: 1, x: 0, transition: { delay: 0.25 + i * 0.07, duration: 0.45, ease: EASE } }),
}

export default function Platform() {
  usePageMeta(
    'Platform',
    'Inferxe is an LLM inference marketplace: check which GPUs can run your model, rank the options on cost and speed, or call hosted LLMs through one API and pay per token from the same wallet.',
  )
  return (
    <div className="pf-page">
      <PfAmbient />
      <PfHero
        pill="LLM inference marketplace"
        lines={['The right GPU', 'or the right LLM.', 'No guesswork.']}
        lead="Two ways to run AI on one account and one wallet. Rent a GPU: tell Inferxe your model and what matters most, and it checks which GPUs can hold it and ranks them by cost or speed. Or skip the GPU: call hosted LLMs through one API in the LLM Portal and pay per token."
        actions={
          <>
            <LinkButton to="/signup" size="lg" arrow>
              Get started
            </LinkButton>
            <LinkButton href="#try" variant="glass" size="lg">
              Try the fit check
            </LinkButton>
          </>
        }
        visual={<HeroTiles />}
      />

      {/* Try it */}
      <section className="section" id="try">
        <div className="container">
          <SectionHead
            eyebrow="Try it now"
            title={
              <>
                Describe a workload. <span className="grad-text">Watch the shortlist change.</span>
              </>
            }
            lead="Pick a model and drag the sliders. Inferxe works out the GPU memory it needs, rules out cards that are too small, and orders what is left by your priority."
          />
          <Reveal>
            <PlacementLab />
          </Reveal>
        </div>
      </section>

      {/* Why */}
      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Why Inferxe"
            title={
              <>
                GPU capacity is everywhere. <span className="grad-text">Clarity isn’t.</span>
              </>
            }
            lead="Every provider lists different GPUs, prices them differently and has its own API. Picking one usually means a spreadsheet, a few trial deployments and a lot of guessing."
          />
          <Reveal>
            <div className="pf-compare" role="table" aria-label="Without and with Inferxe">
              <div className="pf-compare__row pf-compare__head" role="row">
                <span role="columnheader">The question</span>
                <span role="columnheader">On your own</span>
                <span role="columnheader">With Inferxe</span>
              </div>
              {COMPARE.map((c, i) => (
                <motion.div
                  className="pf-compare__row"
                  role="row"
                  key={c.q}
                  initial={{ opacity: 0, x: -28 }}
                  whileInView={{ opacity: 1, x: 0 }}
                  viewport={{ once: true, amount: 0.6 }}
                  transition={{ duration: 0.55, delay: i * 0.08, ease: EASE }}
                >
                  <b role="cell">{c.q}</b>
                  <span role="cell" className="pf-compare__before">
                    <X size={15} aria-hidden /> {c.before}
                  </span>
                  <span role="cell" className="pf-compare__after">
                    <Check size={15} aria-hidden /> {c.after}
                  </span>
                </motion.div>
              ))}
            </div>
          </Reveal>
        </div>
      </section>

      {/* Products */}
      <section className="section" id="products">
        <div className="container">
          <SectionHead
            eyebrow="What you can do"
            title={
              <>
                Four tools. <span className="grad-text">One account.</span>
              </>
            }
            lead="What is in the console today, with its real status. Some tools are live, some are previews with sample data, and each one is labelled."
          />
          <ProductRail />
        </div>
      </section>

      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="GPU or LLM"
            title={
              <>
                Rent a GPU, or <span className="grad-text">just call a model.</span>
              </>
            }
            lead="Not every project needs its own GPU. Pick the way that fits; both use the same account and wallet."
          />
          <Reveal>
            <GpuOrLlm />
          </Reveal>
        </div>
      </section>

      {/* How a GPU is chosen */}
      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="How a GPU is chosen"
            title={
              <>
                From a model name to a <span className="grad-text">shortlist you can trust</span>.
              </>
            }
            lead="Every recommendation follows the same four steps. Hard limits like memory are never traded away for price."
          />
          <Pipeline />
        </div>
      </section>

      {/* Globe */}
      <section className="section pf-globe">
        <div className="container pf-globe__inner">
          <div className="pf-globe__copy">
            <SectionHead
              eyebrow="Where it runs"
              title={
                <>
                  One API, <span className="grad-text">wherever the GPUs are.</span>
                </>
              }
              lead="Call Inferxe from anywhere. India South is the first GPU region, through the JarvisLabs adapter that is being connected now. Each provider adapter we add brings its regions with it, without changing your code."
            />
            <Reveal>
              <dl className="pf-stats">
                <div>
                  <dt>
                    <Counter to={GPUS.length} duration={1.2} />
                  </dt>
                  <dd>GPU classes in the catalogue</dd>
                </div>
                <div>
                  <dt>
                    <Counter to={MODELS.length} duration={1.2} />
                  </dt>
                  <dd>open models in the fit check</dd>
                </div>
              </dl>
              <ul className="pf-regions">
                {REGIONS.map((r) => (
                  <li key={r.name} className={r.live ? 'is-live' : ''}>
                    <i /> {r.name} <small>{r.note}</small>
                  </li>
                ))}
              </ul>
            </Reveal>
          </div>
          <Reveal className="pf-globe__stage" scale={0.94}>
            <DotGlobe markers={MARKERS} arcsTo={MARKERS[0]} />
            <span className="pf-globe__hint">Drag to rotate · arcs illustrate API calls from anywhere</span>
          </Reveal>
        </div>
      </section>

      {/* Providers */}
      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="One layer over many providers"
            title={
              <>
                Providers change. <span className="grad-text">Your code doesn’t.</span>
              </>
            }
            lead="Each provider is connected through an adapter that translates its catalogue, capacity, lifecycle and errors into one format. When a provider is added, your requests, keys and workflows stay the same."
          />
          <motion.div className="pf-arch" aria-label="Inferxe architecture" variants={ARCH} initial="hidden" whileInView="show" viewport={{ once: true, amount: 0.3 }}>
            <motion.div variants={TIER} className="pf-arch__tier">
              <span className="pf-arch__label">You</span>
              <div className="pf-arch__nodes">
                <motion.span variants={NODE} className="pf-node">
                  Web console
                </motion.span>
                <motion.span variants={NODE} className="pf-node">
                  Inferxe API
                </motion.span>
              </div>
            </motion.div>
            <motion.span variants={LINK} className="pf-arch__link" aria-hidden />
            <motion.div variants={TIER} className="pf-arch__tier pf-arch__tier--core">
              <span className="pf-arch__label">Inferxe</span>
              <div className="pf-arch__nodes">
                <motion.span variants={NODE} className="pf-node pf-node--core">
                  Fit check
                </motion.span>
                <motion.span variants={NODE} className="pf-node pf-node--core">
                  Recommendation
                </motion.span>
                <motion.span variants={NODE} className="pf-node pf-node--core">
                  Deployments
                </motion.span>
                <motion.span variants={NODE} className="pf-node pf-node--core">
                  Usage &amp; cost
                </motion.span>
              </div>
            </motion.div>
            <motion.span variants={LINK} className="pf-arch__link" aria-hidden />
            <motion.div variants={TIER} className="pf-arch__tier">
              <span className="pf-arch__label">Adapters</span>
              <div className="pf-arch__nodes">
                <motion.span variants={NODE} className="pf-node">
                  JarvisLabs GPUs <small className="pf-st pf-st--next">Being connected</small>
                </motion.span>
                <motion.span variants={NODE} className="pf-node">
                  Hosted models <small className="pf-st pf-st--now">Live</small>
                </motion.span>
                <motion.span variants={NODE} className="pf-node">
                  Test adapter <small className="pf-st">For testing</small>
                </motion.span>
                <motion.span variants={NODE} className="pf-node pf-node--ghost">
                  More providers <small className="pf-st pf-st--next">Planned</small>
                </motion.span>
              </div>
            </motion.div>
          </motion.div>
        </div>
      </section>

      {/* Cost */}
      <section className="section">
        <div className="container split split--wide-left">
          <div>
            <SectionHead
              eyebrow="Cost, up front"
              title={
                <>
                  See the price <span className="grad-text">before</span> you commit.
                </>
              }
              lead="Providers bill by the hour, the minute, the request or the reserved block. Inferxe puts GPUs on one comparable rate so you can estimate a workload’s monthly cost before you commit."
            />
            <ul className="pf-checks">
              <li>
                <Check size={16} aria-hidden /> Estimate by GPU, number of GPUs, hours per day and days per month
              </li>
              <li>
                <Check size={16} aria-hidden /> Your price is the provider’s cost plus a clear platform fee
              </li>
              <li>
                <Check size={16} aria-hidden /> Rates are planning figures, checked against live provider rate cards before any commitment
              </li>
            </ul>
            <LinkButton to="/pricing#estimator" arrow>
              Open the cost estimator
            </LinkButton>
          </div>
          <Reveal x={24}>
            <Tilt strength={0.35}>
              <Glass variant="deep" className="pf-receipt">
                <span className="pf-tag">How an estimate is built</span>
                {[
                  ['GPU rate (₹ / hour)', '×'],
                  ['Number of GPUs', '×'],
                  ['Hours per day', '×'],
                  ['Days per month', '='],
                ].map(([k, op], i) => (
                  <motion.div
                    key={k}
                    className="pf-receipt__line"
                    initial={{ opacity: 0, x: -12 }}
                    whileInView={{ opacity: 1, x: 0 }}
                    viewport={{ once: true }}
                    transition={{
                      delay: 0.15 + i * 0.12,
                      duration: 0.5,
                      ease: EASE,
                    }}
                  >
                    <span>{k}</span>
                    <b>{op}</b>
                  </motion.div>
                ))}
                <div className="pf-receipt__total pf-shimmer">
                  <span>Estimated monthly cost</span>
                  <b>before you commit</b>
                </div>
              </Glass>
            </Tilt>
          </Reveal>
        </div>
      </section>

      {/* Essentials */}
      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Everything around the GPU"
            title="The parts you would otherwise build yourself."
            lead="Running a model takes more than a GPU. Here is what surrounds it, and how far along each piece is."
          />
          <Stagger className="pf-tiles pf-tiles--3" stagger={0.08}>
            {ESSENTIALS.map((e) => (
              <StaggerItem key={e.title} className="pf-tile">
                <Tilt>
                  <div className="pf-tile__screen">
                    <e.Screen />
                  </div>
                </Tilt>
                <span className="pf-tile__label">
                  <e.icon size={14} aria-hidden /> {e.title}
                </span>
                <p className="pf-tile__body">{e.body}</p>
              </StaggerItem>
            ))}
          </Stagger>
        </div>
      </section>

      {/* Honest status */}
      <section className="section">
        <div className="container">
          <SectionHead
            eyebrow="Where we are"
            title={
              <>
                What works today, <span className="grad-text">and what comes next.</span>
              </>
            }
            lead="Inferxe is in its MVP. We would rather show you the line than blur it."
          />
          <Stagger className="pf-stages" stagger={0.1}>
            {STAGES.map((s) => (
              <StaggerItem key={s.tag}>
                <Tilt strength={0.4}>
                  <div className={`pf-stage pf-stage--${s.tone}`}>
                    <span className="pf-stage__tag">
                      {s.tone === 'now' && <ShieldCheck size={14} aria-hidden />} {s.tag}
                    </span>
                    <ul>
                      {s.items.map((x, i) => (
                        <motion.li key={x} custom={i} variants={STAGE_ITEM}>
                          {x}
                        </motion.li>
                      ))}
                    </ul>
                  </div>
                </Tilt>
              </StaggerItem>
            ))}
          </Stagger>
          <p className="mt-3">
            <Link to="/roadmap" className="pf-link">
              See the full roadmap <ArrowRight size={15} aria-hidden />
            </Link>
          </p>
        </div>
      </section>

      <CtaBand
        title="Stop guessing which GPU to rent."
        lead="Describe your model and what matters to you. Inferxe checks the fit, ranks the GPUs that can run it and shows the cost before you commit."
      />
    </div>
  )
}
