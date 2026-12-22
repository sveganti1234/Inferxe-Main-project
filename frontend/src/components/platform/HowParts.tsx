import { useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import { Activity, Gauge, ListChecks, Plug, RefreshCw, ScanSearch, ServerCog, type LucideIcon } from 'lucide-react'
import { modelById } from '../../data/gpus'
import { BUDGET_MAX, fmtGB, inr, recommend, type Workload } from '../../lib/calc'
import { useTick } from './HeroTiles'
import { EASE } from './PfHero'
import { Tilt } from './Tilt'

const k = (n: number) => `${n / 1024}K`

/* ── Hero: a placement trace that types itself out, workload after workload ── */
const TRACE: Workload[] = [
  { modelId: 'qwen2.5-7b', quant: 'fp16', context: 8192, concurrency: 8, priority: 'cost', budget: BUDGET_MAX, minTps: 0 },
  { modelId: 'qwen2.5-14b', quant: 'fp16', context: 32768, concurrency: 4, priority: 'speed', budget: BUDGET_MAX, minTps: 0 },
  { modelId: 'mistral-small-24b', quant: 'fp8', context: 8192, concurrency: 4, priority: 'cost', budget: BUDGET_MAX, minTps: 0 },
  { modelId: 'llama-3.1-70b', quant: 'fp16', context: 131072, concurrency: 32, priority: 'cost', budget: BUDGET_MAX, minTps: 0 },
]
const BEAT = 7 // ticks per workload: four lines, then a pause

export function TraceCard() {
  const still = useReducedMotion()
  const t = useTick(850)
  const w = TRACE[Math.floor(t / BEAT) % TRACE.length]
  const shown = still ? 4 : Math.min(4, t % BEAT)
  const r = useMemo(() => recommend(w), [w])
  const fit = r.candidates.filter((c) => c.headroom >= 0).length
  const m = modelById(w.modelId)
  const lines: [string, string, boolean?][] = [
    ['describe', `${m.name.replace(' Instruct', '')} · ${w.quant.toUpperCase()} · ${k(w.context)} × ${w.concurrency}`],
    ['fit', `needs ${fmtGB(r.memory.need)} of GPU memory`],
    ['filter', `${fit} of ${r.candidates.length} configurations can hold it`, fit === 0],
    [
      'rank',
      r.pick
        ? `${w.priority === 'speed' ? 'fastest' : 'cheapest'}: ${r.pick.label}${r.pick.rate != null ? ` · ${inr(r.pick.rate)}/hr` : ''}`
        : 'nothing fits, so nothing is placed',
      !r.pick,
    ],
  ]
  return (
    <Tilt strength={0.4}>
      <div className="hw-trace">
        <div className="hw-trace__bar">
          <span className="code__dots" aria-hidden>
            <i />
            <i />
            <i />
          </span>
          <span>placement trace</span>
          <span className="hw-trace__live">
            <i /> runs in your browser
          </span>
        </div>
        <ol className="hw-trace__log" aria-live="off">
          {lines.map(([tag, text, bad], i) => (
            <li key={tag} className={i < shown ? (bad ? 'is-bad' : 'is-on') : ''}>
              <span className="hw-trace__tag">{tag}</span>
              <span className="hw-trace__text">
                <AnimatePresence mode="wait">
                  {i < shown && (
                    <motion.span
                      key={`${t - (t % BEAT)}-${tag}`}
                      initial={{ opacity: 0, x: -8 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.35 }}
                    >
                      {text}
                    </motion.span>
                  )}
                </AnimatePresence>
                {i === shown && !still && <i className="hw-trace__caret" aria-hidden />}
              </span>
            </li>
          ))}
        </ol>
        <div className="hw-trace__gpus" aria-hidden>
          {r.candidates.map((c) => (
            <span key={c.key} className={shown >= 3 ? (c.state === 'recommended' ? 'is-pick' : c.headroom >= 0 ? 'is-fit' : 'is-out') : ''}>
              {c.label}
            </span>
          ))}
        </div>
      </div>
    </Tilt>
  )
}

/* ── Five stages, told as a scroll story with a sticky visual ── */
export type Status = 'live' | 'next' | 'later'
const STATUS_LABEL: Record<Status, string> = { live: 'Live today', next: 'Coming next', later: 'Later' }

export type Stage = { icon: LucideIcon; title: string; body: string; status: Status }
export const STAGES: Stage[] = [
  {
    icon: ListChecks,
    title: 'Describe the workload',
    body: 'Pick a model, its precision, how much context it needs and how many requests run at once. Add a budget, a minimum speed, a region or a provider list if they matter.',
    status: 'live',
  },
  {
    icon: ScanSearch,
    title: 'Filter by compatibility',
    body: 'Memory needed = model weights + KV cache + runtime overhead. A GPU is ruled out when that will not fit in 90% of its memory, or when it breaks your budget, speed or region rules.',
    status: 'live',
  },
  {
    icon: Gauge,
    title: 'Score and select',
    body: 'What is left is ranked by your priority: lowest cost, fastest (by memory bandwidth), or your policy. You see the shortlist and the reason each GPU made it or did not.',
    status: 'live',
  },
  {
    icon: ServerCog,
    title: 'Provision through an adapter',
    body: 'Each provider sits behind one adapter contract: catalogue, capacity, lifecycle and errors. The first adapter, JarvisLabs, is being connected. Until it is, nothing is provisioned.',
    status: 'next',
  },
  {
    icon: RefreshCw,
    title: 'Run, observe, learn',
    body: 'Once deployments run, measured latency, errors and cost will feed back into routing, so the next decision is based on what happened, not on datasheets.',
    status: 'later',
  },
]

const STORY_W: Workload = { modelId: 'qwen2.5-14b', quant: 'fp16', context: 32768, concurrency: 4, priority: 'cost', budget: BUDGET_MAX, minTps: 0 }

function DescribeVisual() {
  const chips = ['Qwen2.5 14B', 'FP16', '32K context', '4 requests at once', 'Lowest cost', 'Region: any']
  return (
    <div className="hw-vis hw-vis--describe">
      {chips.map((c, i) => (
        <motion.span
          key={c}
          initial={{ opacity: 0, scale: 0.8, y: 8 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ delay: 0.08 * i, type: 'spring', stiffness: 380, damping: 22 }}
        >
          {c}
        </motion.span>
      ))}
    </div>
  )
}

function FilterVisual() {
  const r = useMemo(() => recommend(STORY_W), [])
  // single GPUs plus 2× H100 keep the bars readable; bigger multi-GPU sets add nothing to the story
  const rows = r.candidates.filter((c) => c.count <= 2)
  const max = Math.max(...rows.map((c) => c.usable))
  return (
    <div className="hw-vis hw-vis--filter">
      <p className="hw-vis__cap">Needs {fmtGB(r.memory.need)}</p>
      {rows.map((c, i) => (
        <motion.div
          key={c.key}
          className={`hw-fbar ${c.headroom >= 0 ? 'is-fit' : 'is-out'}`}
          initial={{ opacity: 0, x: -10 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ delay: 0.06 * i }}
        >
          <span>{c.label}</span>
          <div>
            <motion.i initial={{ width: 0 }} animate={{ width: `${(c.usable / max) * 100}%` }} transition={{ delay: 0.2 + 0.06 * i, duration: 0.7, ease: EASE }} />
            <b style={{ left: `${(r.memory.need / max) * 100}%` }} />
          </div>
          <em>{c.headroom >= 0 ? 'fits' : 'too small'}</em>
        </motion.div>
      ))}
    </div>
  )
}

function ScoreVisual() {
  const [prio, setPrio] = useState<'cost' | 'speed'>('cost')
  const still = useReducedMotion()
  useEffect(() => {
    if (still) return
    const id = window.setInterval(() => setPrio((p) => (p === 'cost' ? 'speed' : 'cost')), 2600)
    return () => window.clearInterval(id)
  }, [still])
  const r = useMemo(() => recommend({ ...STORY_W, priority: prio }), [prio])
  const fit = r.candidates.filter((c) => c.headroom >= 0)
  const sorted = [...fit].sort((a, b) => (prio === 'cost' ? (a.rate ?? Infinity) - (b.rate ?? Infinity) : b.ceiling - a.ceiling))
  return (
    <div className="hw-vis hw-vis--score">
      <p className="hw-vis__cap">
        Ranked by <b>{prio === 'cost' ? 'lowest cost' : 'speed'}</b>
      </p>
      <LayoutGroup>
        <ol>
          {sorted.map((c, i) => (
            <motion.li layout key={c.key} className={i === 0 ? 'is-pick' : ''} transition={{ type: 'spring', stiffness: 400, damping: 34 }}>
              <span>{i + 1}</span>
              <b>{c.label}</b>
              <em>{prio === 'cost' ? (c.rate == null ? 'rate on request' : `${inr(c.rate)}/hr`) : `${(c.ceiling / 1000).toFixed(2)}K tok/s ceiling`}</em>
            </motion.li>
          ))}
        </ol>
      </LayoutGroup>
    </div>
  )
}

function AdapterVisual() {
  const rows: [string, string, Status][] = [
    ['JarvisLabs', 'Being connected', 'next'],
    ['More providers', 'Planned', 'later'],
  ]
  return (
    <div className="hw-vis hw-vis--adapter">
      <span className="hw-node hw-node--core">Inferxe</span>
      <motion.span className="hw-wire" initial={{ scaleY: 0 }} animate={{ scaleY: 1 }} transition={{ duration: 0.5, ease: EASE }} />
      <span className="hw-node">
        <Plug size={14} aria-hidden /> Adapter contract
      </span>
      <div className="hw-adapter__fan">
        {rows.map(([n, s, st], i) => (
          <motion.span
            key={n}
            className={`hw-node hw-node--${st}`}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.35 + i * 0.12 }}
          >
            {n}
            <small>{s}</small>
          </motion.span>
        ))}
      </div>
    </div>
  )
}

function LearnVisual() {
  const nodes = ['Run', 'Measure', 'Learn', 'Route']
  return (
    <div className="hw-vis hw-vis--learn">
      <div className="hw-loop">
        <i className="hw-loop__orbit" aria-hidden />
        {nodes.map((n, i) => (
          <span key={n} style={{ ['--a' as string]: `${i * 90}deg` }}>
            {i === 1 && <Activity size={13} aria-hidden />} {n}
          </span>
        ))}
      </div>
      <p className="hw-vis__cap">Planned once deployments run</p>
    </div>
  )
}

const VISUALS = [DescribeVisual, FilterVisual, ScoreVisual, AdapterVisual, LearnVisual]

/** Scroll story; other pages pass their own stages with one visual per stage. */
export function StageStory({ stages = STAGES, visuals = VISUALS }: { stages?: Stage[]; visuals?: ComponentType[] } = {}) {
  const [active, setActive] = useState(0)
  const refs = useRef<(HTMLElement | null)[]>([])
  useEffect(() => {
    const io = new IntersectionObserver((entries) => entries.forEach((e) => e.isIntersecting && setActive(Number((e.target as HTMLElement).dataset.i))), {
      rootMargin: '-45% 0px -50% 0px',
    })
    refs.current.forEach((el) => el && io.observe(el))
    return () => io.disconnect()
  }, [])
  const Visual = visuals[active]
  return (
    <div className="hw-story">
      <div className="hw-story__stick">
        <Tilt strength={0.3}>
          <div className="hw-stage">
            <div className="hw-stage__head">
              <span>Step {active + 1} of {stages.length}</span>
              <span className={`hw-pill hw-pill--${stages[active].status}`}>{STATUS_LABEL[stages[active].status]}</span>
            </div>
            <AnimatePresence mode="wait">
              <motion.div
                key={active}
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -14 }}
                transition={{ duration: 0.35, ease: EASE }}
              >
                <Visual />
              </motion.div>
            </AnimatePresence>
            <div className="hw-stage__dots" aria-hidden>
              {stages.map((_, i) => (
                <i key={i} className={i === active ? 'is-on' : i < active ? 'is-past' : ''} />
              ))}
            </div>
          </div>
        </Tilt>
      </div>
      <ol className="hw-story__steps">
        {stages.map((s, i) => {
          const V = visuals[i]
          return (
            <li key={s.title} ref={(el) => void (refs.current[i] = el)} data-i={i} className={i === active ? 'is-active' : ''}>
              <span className="hw-step__icon">
                <s.icon size={20} aria-hidden />
              </span>
              <div>
                <span className="hw-step__n">
                  Step {i + 1} <span className={`hw-pill hw-pill--${s.status}`}>{STATUS_LABEL[s.status]}</span>
                </span>
                <h3 className="h3">{s.title}</h3>
                <p>{s.body}</p>
                <div className="hw-step__inline">
                  <V />
                </div>
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

/* ── Deployment lifecycle: a token walks the state machine ── */
const LIFE = ['Requested', 'Validating', 'Provisioning', 'Deploying', 'Running', 'Stopping', 'Terminated']

export function Lifecycle() {
  const still = useReducedMotion()
  const t = useTick(1100)
  // happy path, then a failure run that drops to cleanup from Provisioning
  const seq = [0, 1, 2, 3, 4, 4, 5, 6, 6, 0, 1, 2, -1, -2, 6, 6]
  const s = still ? 4 : seq[t % seq.length]
  const failing = !still && t % seq.length >= 12 && t % seq.length <= 14
  return (
    <div className="hw-life">
      <ol className="hw-life__track">
        {LIFE.map((name, i) => (
          <li key={name} className={s === i ? 'is-on' : s >= 0 && i < s ? 'is-past' : ''}>
            <span className={`hw-life__state${name === 'Running' ? ' is-run' : ''}`}>
              {s === i && <motion.i layoutId="hw-token" className="hw-life__token" transition={{ type: 'spring', stiffness: 300, damping: 30 }} />}
              {name}
            </span>
            {i < LIFE.length - 1 && <span className="hw-life__link" aria-hidden />}
          </li>
        ))}
      </ol>
      <div className={`hw-life__fail${failing ? ' is-on' : ''}`}>
        <span className={`hw-life__state hw-life__state--fail${s === -1 ? ' is-hot' : ''}`}>Failed</span>
        <span className="hw-life__arrow" aria-hidden>
          →
        </span>
        <span className={`hw-life__state hw-life__state--fail${s === -2 ? ' is-hot' : ''}`}>Cleanup</span>
        <span className="hw-life__arrow" aria-hidden>
          →
        </span>
        <span className="hw-life__state">Terminated</span>
        <p>Provider errors, timeouts and partial deployments move to Failed, release what was created and return a clear error. Nothing is left running unseen.</p>
      </div>
    </div>
  )
}
