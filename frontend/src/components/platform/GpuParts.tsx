import { useMemo, useState } from 'react'
import { AnimatePresence, LayoutGroup, motion, useReducedMotion, type Variants } from 'framer-motion'
import { Search } from 'lucide-react'
import { GPUS, MODELS, QUANTS, type GpuStatus, type Quant } from '../../data/gpus'
import { UTIL, estimateMemory, fmtGB } from '../../lib/calc'
import { CURRENCIES, convertFromInr, formatCompactRateFromInr, usePreferredCurrency } from '../../lib/currency'
import { Counter } from '../ui/Counter'
import { useTick } from './HeroTiles'
import { EASE } from './PfHero'
import { Tilt } from './Tilt'

const SINGLE = GPUS.filter((g) => g.vram != null)
const MAX_VRAM = Math.max(...SINGLE.map((g) => g.vram!))
const MAX_BW = Math.max(...GPUS.map((g) => g.bandwidth ?? 0))
const short = (name: string) => name.replace(' Instruct', '').replace(' v0.3', '')

export const STATUS_LABEL: Record<GpuStatus, string> = { MVP: 'MVP target', Benchmarking: 'Benchmarking planned', Roadmap: 'Roadmap' }

/* ── Hero: memory towers with a model's need line sweeping across them ── */
const HERO_MODELS = ['qwen2.5-7b', 'mistral-small-24b', 'qwen2.5-32b', 'llama-3.1-70b']

export function VramTowers() {
  const still = useReducedMotion()
  const t = useTick(2800)
  const m = MODELS.find((x) => x.id === HERO_MODELS[(still ? 2 : t) % HERO_MODELS.length])!
  const need = estimateMemory({ modelId: m.id, quant: 'fp16', context: 8192, concurrency: 4 }).need
  const pct = (need / MAX_VRAM) * 100
  return (
    <Tilt strength={0.4}>
      <div className="gc-towers">
        <div className="gc-towers__head">
          <span>GPU memory vs. what the model needs</span>
          <AnimatePresence mode="wait">
            <motion.b key={m.id} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
              {short(m.name)} · FP16 · 8K × 4
            </motion.b>
          </AnimatePresence>
        </div>
        <div className="gc-towers__plot">
          <motion.div className="gc-towers__need" animate={{ bottom: `${pct}%` }} transition={{ duration: 0.9, ease: EASE }}>
            <span>needs {fmtGB(need)}</span>
          </motion.div>
          {SINGLE.map((g, i) => {
            const fits = need <= g.vram! * UTIL
            return (
              <div key={g.id} className={`gc-tower${fits ? ' is-fit' : ''}`}>
                <motion.i initial={{ height: 0 }} animate={{ height: `${(g.vram! / MAX_VRAM) * 100}%` }} transition={{ delay: 0.3 + i * 0.1, duration: 0.9, ease: EASE }}>
                  <small>{g.vram} GB</small>
                </motion.i>
                <span>{g.name.replace(' class', '')}</span>
              </div>
            )
          })}
        </div>
        <p className="gc-towers__foot">A GPU fits when the need is under 90% of its memory. Multi-GPU (GB200 / GB300) is not shown.</p>
      </div>
    </Tilt>
  )
}

/* ── Catalogue: search + status filter, cards with spec meters ── */
type Filter = 'All' | GpuStatus
const FILTERS: Filter[] = ['All', 'MVP', 'Benchmarking', 'Roadmap']

const SEGS = 18
const SEG_ROW: Variants = { off: {}, on: { transition: { staggerChildren: 0.035, delayChildren: 0.25 } } }
const SEG: Variants = {
  off: { opacity: 0.12, scaleY: 0.4 },
  on: (lit: boolean) => ({ opacity: lit ? 1 : 0.12, scaleY: 1, transition: { duration: 0.25 } }),
}
const TAGS: Variants = { off: {}, on: { transition: { staggerChildren: 0.06, delayChildren: 0.45 } } }
const TAG: Variants = { off: { opacity: 0, y: 8, scale: 0.9 }, on: { opacity: 1, y: 0, scale: 1, transition: { type: 'spring', stiffness: 420, damping: 26 } } }

/** Big counting figure over an LED-style meter that lights segment by segment. */
function Stat({ label, value, unit, decimals = 0, text, pct }: { label: string; value?: number; unit?: string; decimals?: number; text: string; pct: number | null }) {
  const lit = pct == null ? 0 : Math.max(1, Math.round((pct / 100) * SEGS))
  return (
    <div className="gc-stat">
      <span className="gc-stat__label">{label}</span>
      <b className="gc-stat__value">
        {value == null ? (
          <span className="gc-stat__text">{text}</span>
        ) : (
          <>
            <Counter to={value} decimals={decimals} duration={1.4} />
            <small>{unit}</small>
          </>
        )}
      </b>
      <motion.div className="gc-segs" variants={SEG_ROW} initial="off" whileInView="on" viewport={{ once: true }} aria-hidden>
        {Array.from({ length: SEGS }, (_, i) => (
          <motion.i key={i} custom={i < lit} variants={SEG} />
        ))}
      </motion.div>
    </div>
  )
}

/** Stylised GPU die: pins, a grid and a scan line. Decorative. */
function ChipDie({ arch }: { arch: string }) {
  return (
    <div className="gc-die" aria-hidden>
      <div className="gc-die__core">
        <span>
          {arch
            .split(' ')
            .map((w) => w[0])
            .join('')}
        </span>
        <i className="gc-die__scan" />
      </div>
    </div>
  )
}

const decimalsOf = (n: number) => (Number.isInteger(n) ? 0 : 2)

export function Catalogue() {
  const [currency] = usePreferredCurrency()
  const [filter, setFilter] = useState<Filter>('All')
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const list = GPUS.filter(
    (g) => (filter === 'All' || g.status === filter) && (!needle || [g.name, g.arch, g.tier, g.role, ...g.uses].join(' ').toLowerCase().includes(needle)),
  )
  return (
    <>
      <div className="gc-tools">
        <label className="gc-search">
          <Search size={16} aria-hidden />
          <input type="search" placeholder="Search by GPU, architecture or use…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search GPUs" />
        </label>
        <div className="pf-seg" role="radiogroup" aria-label="Filter by status">
          {FILTERS.map((f) => (
            <button key={f} type="button" role="radio" aria-checked={filter === f} className={filter === f ? 'is-active' : ''} onClick={() => setFilter(f)}>
              {f === 'All' ? 'All' : STATUS_LABEL[f]}
            </button>
          ))}
        </div>
      </div>
      <motion.div layout className="gc-grid">
        <AnimatePresence mode="popLayout">
          {list.map((g, i) => (
            <motion.div
              key={g.id}
              layout
              initial={{ opacity: 0, scale: 0.94, y: 24 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.5, ease: EASE, delay: i * 0.07 }}
            >
              <Tilt>
                <article className={`gc-card gc-card--${g.status.toLowerCase()}`}>
                  <span className="gc-card__beam" aria-hidden />
                  <div className="gc-card__head">
                    <ChipDie arch={g.arch} />
                    <div className="gc-card__id">
                      <h3>{g.name}</h3>
                      <span className="gc-card__arch">
                        {g.arch} · {g.tier}
                      </span>
                    </div>
                    <span className={`gc-status gc-status--${g.status.toLowerCase()}`}>
                      <i /> {STATUS_LABEL[g.status]}
                    </span>
                  </div>
                  <div className="gc-card__stats">
                    <Stat label="Memory" value={g.vram ?? undefined} unit="GB" text={g.vramLabel} pct={g.vram == null ? null : (g.vram / MAX_VRAM) * 100} />
                    <Stat
                      label="Peak bandwidth"
                      value={g.bandwidth == null ? undefined : g.bandwidth >= 1000 ? g.bandwidth / 1000 : g.bandwidth}
                      unit={g.bandwidth != null && g.bandwidth >= 1000 ? 'TB/s' : 'GB/s'}
                      decimals={g.bandwidth != null && g.bandwidth >= 1000 ? 2 : 0}
                      text={g.bandwidthLabel}
                      pct={g.bandwidth == null ? null : (g.bandwidth / MAX_BW) * 100}
                    />
                  </div>
                  <p className="gc-card__role">{g.role}</p>
                  <motion.ul className="gc-card__uses" variants={TAGS} initial="off" whileInView="on" viewport={{ once: true }}>
                    {g.uses.map((u) => (
                      <motion.li key={u} variants={TAG}>
                        {u}
                      </motion.li>
                    ))}
                  </motion.ul>
                  <div className="gc-card__price">
                    {g.providerRange ? (
                      <>
                        <span>Planning range ({currency})</span>
                        <b>
                          {currency === 'INR' ? (
                            <>
                              <Counter to={g.providerRange[0]} decimals={decimalsOf(g.providerRange[0])} prefix="₹" duration={1.2} />
                              –<Counter to={g.providerRange[1]} decimals={decimalsOf(g.providerRange[1])} prefix="₹" duration={1.4} />
                            </>
                          ) : (
                            <>
                              <Counter
                                to={convertFromInr(g.providerRange[0], currency)}
                                decimals={2}
                                prefix={currency === 'AED' ? 'AED ' : CURRENCIES[currency].symbol}
                                duration={1.2}
                              />
                              –
                              <Counter
                                to={convertFromInr(g.providerRange[1], currency)}
                                decimals={2}
                                prefix={currency === 'AED' ? 'AED ' : CURRENCIES[currency].symbol}
                                duration={1.4}
                              />
                            </>
                          )}
                          <small>/hr</small>
                        </b>
                      </>
                    ) : (
                      <>
                        <span>Pricing</span>
                        <b className="gc-card__tbd">Depends on availability</b>
                      </>
                    )}
                  </div>
                </article>
              </Tilt>
            </motion.div>
          ))}
        </AnimatePresence>
      </motion.div>
      {list.length === 0 && <p className="gc-empty">No GPU matches “{q}”.</p>}
    </>
  )
}

/* ── Spec race: one metric at a time, bars re-sort ── */
type Metric = 'vram' | 'bandwidth' | 'rate'
const METRICS: { id: Metric; label: string; hint: string }[] = [
  { id: 'vram', label: 'Memory', hint: 'Decides which models fit at all.' },
  { id: 'bandwidth', label: 'Bandwidth', hint: 'Sets the upper limit on generation speed: decoding is bound by memory bandwidth.' },
  { id: 'rate', label: 'Planning rate', hint: 'Midpoint of the planning list range, ₹ per GPU-hour. Not a live quote.' },
]

export function SpecRace() {
  const [currency] = usePreferredCurrency()
  const [metric, setMetric] = useState<Metric>('vram')
  const rows = GPUS.filter((g) => g[metric] != null).sort((a, b) => (metric === 'rate' ? a.rate! - b.rate! : b[metric]! - a[metric]!))
  const missing = GPUS.filter((g) => g[metric] == null)
  const max = Math.max(...rows.map((g) => g[metric]!))
  const fmt = (v: number) => (metric === 'vram' ? `${v} GB` : metric === 'bandwidth' ? `${v.toLocaleString('en-IN')} GB/s` : `${formatCompactRateFromInr(v, currency)}/hr`)
  const hint = METRICS.find((m) => m.id === metric)!.hint
  return (
    <div className="gc-race">
      <div className="gc-race__head">
        <div className="pf-seg" role="radiogroup" aria-label="Compare by">
          {METRICS.map((m) => (
            <button key={m.id} type="button" role="radio" aria-checked={metric === m.id} className={metric === m.id ? 'is-active' : ''} onClick={() => setMetric(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
        <AnimatePresence mode="wait">
          <motion.p key={metric} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            {hint}
          </motion.p>
        </AnimatePresence>
      </div>
      <LayoutGroup>
        <ol className="gc-race__rows">
          {rows.map((g, i) => (
            <motion.li key={g.id} layout transition={{ type: 'spring', stiffness: 380, damping: 34 }}>
              <span className="gc-race__rank">{i + 1}</span>
              <b>{g.name}</b>
              <div className="gc-race__bar">
                <motion.i className={`gc-race__fill--${metric}`} animate={{ width: `${(g[metric]! / max) * 100}%` }} transition={{ duration: 0.7, ease: EASE }} />
              </div>
              <span className="gc-race__val">{fmt(g[metric]!)}</span>
            </motion.li>
          ))}
        </ol>
      </LayoutGroup>
      {missing.length > 0 && <p className="gc-race__missing">Not published yet: {missing.map((g) => g.name).join(', ')}.</p>}
    </div>
  )
}

/* ── Fit matrix: every model against every single GPU ── */
const CTX = [4096, 8192, 32768, 131072]
const REQ = [1, 8, 32]

export function FitMatrix() {
  const [quant, setQuant] = useState<Quant>('fp16')
  const [ctx, setCtx] = useState(8192)
  const [req, setReq] = useState(1)
  const needs = useMemo(() => MODELS.map((m) => estimateMemory({ modelId: m.id, quant, context: ctx, concurrency: req }).need), [quant, ctx, req])
  const seg = <T extends string | number>(label: string, opts: T[], val: T, set: (v: T) => void, show: (v: T) => string) => (
    <div className="pf-field">
      <span>{label}</span>
      <div className="pf-seg" role="radiogroup" aria-label={label}>
        {opts.map((o) => (
          <button key={o} type="button" role="radio" aria-checked={val === o} className={val === o ? 'is-active' : ''} onClick={() => set(o)}>
            {show(o)}
          </button>
        ))}
      </div>
    </div>
  )
  return (
    <div className="gc-matrix">
      <div className="gc-matrix__controls">
        {seg(
          'Precision',
          QUANTS.map((x) => x.id),
          quant,
          setQuant,
          (v) => QUANTS.find((x) => x.id === v)!.label.split(' ')[0],
        )}
        {seg('Context', CTX, ctx, setCtx, (v) => `${v / 1024}K`)}
        {seg('Requests at once', REQ, req, setReq, String)}
      </div>
      <div className="gc-matrix__scroll">
        <table className="gc-matrix__table">
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">Needs</th>
              {SINGLE.map((g) => (
                <th key={g.id} scope="col">
                  {g.name.replace(' class', '')}
                  <small>{g.vram} GB</small>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {MODELS.map((m, r) => (
              <tr key={m.id}>
                <th scope="row">{short(m.name)}</th>
                <td className="gc-matrix__need">{fmtGB(needs[r])}</td>
                {SINGLE.map((g) => {
                  const use = needs[r] / (g.vram! * UTIL)
                  const cls = use <= 0.75 ? 'ok' : use <= 1 ? 'tight' : 'no'
                  return (
                    <td key={g.id}>
                      <motion.span
                        key={`${cls}`}
                        className={`gc-cell gc-cell--${cls}`}
                        initial={{ scale: 0.7, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        transition={{ type: 'spring', stiffness: 420, damping: 24 }}
                        title={`${short(m.name)} on ${g.name}: ${Math.round(use * 100)}% of usable memory`}
                      >
                        {cls === 'no' ? '✕' : `${Math.round(use * 100)}%`}
                      </motion.span>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="gc-matrix__legend">
        <span>
          <i className="gc-cell--ok" /> Fits with room
        </span>
        <span>
          <i className="gc-cell--tight" /> Fits, little headroom
        </span>
        <span>
          <i className="gc-cell--no" /> Does not fit
        </span>
        <span className="gc-matrix__note">Percent of usable memory (90% of the card). A planning estimate, not a guarantee.</span>
      </div>
    </div>
  )
}
