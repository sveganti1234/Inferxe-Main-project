import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { MotionConfig, motion, type Variants } from 'framer-motion'
import { Activity, ChartColumn, Coins, FlaskConical, Hash, KeyRound, ListOrdered, Loader2, ScrollText, Wallet, type LucideIcon } from 'lucide-react'
import { Link } from 'react-router-dom'
import { LinkButton } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { fetchWalletBalance } from '../../customer/data/serviceClients'
import type { WalletBalance } from '../../customer/data/types'
import { fetchDetailedUsage, formatPrice, type DetailedUsageSummary, type InferenceUsageRecord } from '../data/chatClient'
import { LLM_PATHS } from '../paths'

const ADD_CREDITS_PATH = `${LLM_PATHS.billing}?add=money`
const NO_USAGE_YET = 'No usage recorded yet.'
const CHART_DAYS = 14
const RECENT_ROWS = 6

const EASE = [0.22, 1, 0.36, 1] as const
const group: Variants = { hidden: {}, show: { transition: { staggerChildren: 0.08 } } }
const rise: Variants = { hidden: { opacity: 0, y: 18 }, show: { opacity: 1, y: 0, transition: { duration: 0.55, ease: EASE } } }

export function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(amount)
}

type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error' }

/**
 * Account summary from real data only: wallet balance, recorded usage, a daily chart and recent requests
 * built from the customer's own /usage records. Empty states, never sample numbers.
 */
export default function OverviewPage() {
  usePageMeta('Overview · LLM Portal', 'Your inference activity and account summary.')
  const [wallet, setWallet] = useState<Load<WalletBalance>>({ state: 'loading' })
  const [usage, setUsage] = useState<Load<DetailedUsageSummary>>({ state: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    const loadWallet = () => {
      fetchWalletBalance(controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) setWallet({ state: 'ready', value })
        })
        .catch(() => !controller.signal.aborted && setWallet({ state: 'error' }))
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') loadWallet()
    }
    loadWallet()
    fetchDetailedUsage(controller.signal, 1000, true)
      .then((value) => {
        if (!controller.signal.aborted) setUsage({ state: 'ready', value })
      })
      .catch(() => !controller.signal.aborted && setUsage({ state: 'error' }))
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      controller.abort()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  const records = usage.state === 'ready' ? usage.value.records : []
  const currency = usage.state === 'ready' ? usage.value.currency : 'INR'
  const recent = useMemo(
    () => [...records].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')).slice(0, RECENT_ROWS),
    [records],
  )
  const topModels = usage.state === 'ready' ? usage.value.byModel.slice(0, 5) : []
  const topCost = Math.max(...topModels.map((m) => m.cost), 0)
  const topReqs = Math.max(...topModels.map((m) => m.requests), 0)

  return (
    <MotionConfig reducedMotion="user">
      <motion.div className="llm-page llm-overview-page" variants={group} initial="hidden" animate="show">
        <motion.header variants={rise} className="llm-page-header llm-overview-page__head">
          <div className="llm-page-header__main">
            <h1 className="llm-page-header__title">Overview</h1>
            <p className="llm-page-header__sub">
              <span className="ov-live" aria-hidden /> Your inference activity and account summary.
            </p>
          </div>
          <div className="ov-actions">
            <LinkButton to={LLM_PATHS.apiKeys} size="sm" variant="glass" icon={<KeyRound aria-hidden />}>
              Create API key
            </LinkButton>
            <LinkButton to={LLM_PATHS.playground} size="sm" icon={<FlaskConical aria-hidden />}>
              Open Playground
            </LinkButton>
          </div>
        </motion.header>

        <motion.section variants={group} className="ov-stats" aria-label="This month">
          <motion.div variants={rise} whileHover={{ y: -4 }} onMouseMove={spotlight} className="glass ov-stat ov-stat--balance">
            <CardFx />
            <span className="ov-stat__orb" aria-hidden />
            <span className="ov-stat__label">
              <StatIcon icon={Wallet} /> Credit balance
            </span>
            {wallet.state === 'loading' && (
              <strong className="ov-stat__value">
                <Loader2 className="spin" aria-label="Loading balance" />
              </strong>
            )}
            {wallet.state === 'error' && (
              <>
                <strong className="ov-stat__value">—</strong>
                <small className="dim">Balance unavailable right now.</small>
              </>
            )}
            {wallet.state === 'ready' && (
              <>
                <PopValue>{formatInr(wallet.value.balance)}</PopValue>
                {wallet.value.lowBalanceAlertLevel && wallet.value.lowBalanceAlertLevel !== 'NORMAL' && <span className="tag tag--warn">Low balance</span>}
                <Link className="ov-stat__link" to={ADD_CREDITS_PATH}>
                  Add credits
                </Link>
              </>
            )}
          </motion.div>
          <UsageStat
            label="Recorded spend"
            icon={Coins}
            usage={usage}
            renderValue={(u) => (u.requests > 0 ? formatPrice(u.cost, u.currency) : null)}
            renderHint={(u) => (u.unbilledInr > 0 ? `${formatPrice(u.unbilledInr, u.currency)} pending` : `${u.successful} successful`)}
            visual={(u) => <Sparkline days={dailyTotals(u.records)} />}
          />
          <UsageStat
            label="Tokens used"
            icon={Hash}
            usage={usage}
            renderValue={(u) => (u.requests > 0 ? u.tokens.toLocaleString('en-IN') : null)}
            renderHint={(u) => `${u.inputTokens.toLocaleString('en-IN')} in · ${u.outputTokens.toLocaleString('en-IN')} out`}
            visual={(u) => <SplitBar input={u.inputTokens} output={u.outputTokens} />}
          />
          <UsageStat
            label="Requests"
            icon={Activity}
            usage={usage}
            renderValue={(u) => (u.requests > 0 ? u.requests.toLocaleString('en-IN') : null)}
            renderHint={(u) => (u.avgLatencyMs !== null ? `Avg ${u.avgLatencyMs} ms` : `${u.successful} ok · ${u.failed} failed`)}
            visual={(u) => <SuccessRing ok={u.successful} total={u.requests} />}
          />
        </motion.section>

        <motion.section variants={rise} className="glass ov-card llm-page-card" aria-labelledby="ov-chart">
          <div className="ov-card__head">
            <h2 id="ov-chart" className="ov-card__title">Spend and tokens per day</h2>
            <span className="dim ov-card__meta">Last {CHART_DAYS} days</span>
          </div>
          {records.length > 0 ? (
            <DailyChart records={records} currency={currency} />
          ) : (
            <Empty icon={<ChartColumn aria-hidden />} text="No usage yet. Your daily spend and tokens will appear here." />
          )}
        </motion.section>

        <motion.div variants={group} className="ov-split">
          <motion.section variants={rise} className="glass ov-card llm-page-card" aria-labelledby="ov-models">
            <div className="ov-card__head">
              <h2 id="ov-models" className="ov-card__title">Top models</h2>
              <Link to={LLM_PATHS.billing}>Billing →</Link>
            </div>
            {topModels.length > 0 ? (
              <ul className="ov-model-list">
                {topModels.map((m, i) => (
                  <motion.li
                    key={m.model}
                    className="ov-model-list__row"
                    initial={{ opacity: 0, x: -12 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: 0.25 + i * 0.07, duration: 0.4, ease: EASE }}
                  >
                    <span className="ov-model-list__name">{m.model}</span>
                    <span className="dim">
                      {m.requests} reqs · {(m.inputTokens + m.outputTokens).toLocaleString('en-IN')} tok · {formatPrice(m.cost, currency)}
                    </span>
                    <span className="ov-share" aria-hidden>
                      <motion.i
                        initial={{ width: 0 }}
                        animate={{ width: `${Math.max(4, ((topCost > 0 ? m.cost / topCost : m.requests / (topReqs || 1)) * 100))}%` }}
                        transition={{ delay: 0.35 + i * 0.07, duration: 0.8, ease: EASE }}
                      />
                    </span>
                  </motion.li>
                ))}
              </ul>
            ) : (
              <Empty icon={<ListOrdered aria-hidden />} text="No requests yet. Your most-used models, with tokens, cost and latency, will appear here." />
            )}
          </motion.section>

          <motion.section variants={rise} className="glass ov-card llm-page-card" aria-labelledby="ov-recent">
            <div className="ov-card__head">
              <h2 id="ov-recent" className="ov-card__title">Recent requests</h2>
              <Link to={LLM_PATHS.ordersHistory}>All history →</Link>
            </div>
            {recent.length > 0 ? (
              <ul className="ov-recent">
                {recent.map((r, i) => (
                  <motion.li
                    key={r.id}
                    className="ov-recent__row"
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.3 + i * 0.06, duration: 0.35, ease: EASE }}
                  >
                    <span className={`ov-dot ov-dot--${r.status === 'success' ? 'ok' : 'bad'}`} title={r.status} aria-label={r.status} />
                    <span className="ov-recent__main">
                      <b className="ov-model-list__name">{r.model}</b>
                      <small className="dim">
                        {r.provider} · {r.totalTokens.toLocaleString('en-IN')} tok{r.latencyMs !== null ? ` · ${r.latencyMs} ms` : ''}
                      </small>
                    </span>
                    <span className="ov-recent__side">
                      <b>{formatPrice(r.cost, currency)}</b>
                      <small className="dim">{timeAgo(r.createdAt)}</small>
                    </span>
                  </motion.li>
                ))}
              </ul>
            ) : (
              <Empty icon={<ScrollText aria-hidden />} text="No requests yet. Each API call will be listed with its model, provider, tokens, cost and status." />
            )}
          </motion.section>
        </motion.div>
      </motion.div>
    </MotionConfig>
  )
}

/** Moves the card's glow to follow the pointer (CSS reads --mx / --my). */
function spotlight(e: MouseEvent<HTMLElement>) {
  const box = e.currentTarget.getBoundingClientRect()
  e.currentTarget.style.setProperty('--mx', `${e.clientX - box.left}px`)
  e.currentTarget.style.setProperty('--my', `${e.clientY - box.top}px`)
}

function CardFx() {
  return (
    <span className="ov-fx" aria-hidden>
      <span className="ov-fx__glow" />
      <span className="ov-fx__ring" />
      <span className="ov-fx__sweep" />
    </span>
  )
}

function Sparkline({ days }: { days: { cost: number; tokens: number }[] }) {
  const byCost = days.some((d) => d.cost > 0)
  const values = days.map((d) => (byCost ? d.cost : d.tokens))
  const max = Math.max(...values, 0)
  if (max <= 0) return null
  const w = 120
  const h = 34
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 3 - (v / max) * (h - 6)).toFixed(1)}`)
  const line = `M${pts.join(' L')}`
  return (
    <svg className="ov-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <motion.path
        d={`${line} L${w},${h} L0,${h} Z`}
        className="ov-spark__fill"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.9, duration: 0.6 }}
      />
      <motion.path d={line} className="ov-spark__line" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ delay: 0.3, duration: 1.2, ease: EASE }} />
    </svg>
  )
}

function SplitBar({ input, output }: { input: number; output: number }) {
  const total = input + output
  if (total <= 0) return null
  const inPct = (input / total) * 100
  return (
    <div className="ov-split-bar">
      <motion.i className="ov-split-bar__in" initial={{ width: 0 }} animate={{ width: `${inPct}%` }} transition={{ delay: 0.3, duration: 0.9, ease: EASE }} />
      <motion.i className="ov-split-bar__out" initial={{ width: 0 }} animate={{ width: `${100 - inPct}%` }} transition={{ delay: 0.5, duration: 0.9, ease: EASE }} />
      <span className="ov-split-bar__legend">
        <span><b className="ov-split-bar__key ov-split-bar__key--in" /> in {Math.round(inPct)}%</span>
        <span><b className="ov-split-bar__key ov-split-bar__key--out" /> out {Math.round(100 - inPct)}%</span>
      </span>
    </div>
  )
}

function SuccessRing({ ok, total }: { ok: number; total: number }) {
  if (total <= 0) return null
  const pct = ok / total
  const r = 15
  const c = 2 * Math.PI * r
  return (
    <div className="ov-ring">
      <svg viewBox="0 0 40 40">
        <circle cx="20" cy="20" r={r} className="ov-ring__track" />
        <motion.circle
          cx="20"
          cy="20"
          r={r}
          className="ov-ring__value"
          strokeDasharray={c}
          initial={{ strokeDashoffset: c }}
          animate={{ strokeDashoffset: c * (1 - pct) }}
          transition={{ delay: 0.3, duration: 1.1, ease: EASE }}
        />
      </svg>
      <span>
        <b>{Math.round(pct * 100)}%</b> success
      </span>
    </div>
  )
}

function StatIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="ov-stat__icon">
      <Icon aria-hidden />
    </span>
  )
}

function PopValue({ children }: { children: ReactNode }) {
  return (
    <motion.strong
      className="ov-stat__value"
      initial={{ opacity: 0, scale: 0.9, y: 6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ duration: 0.45, ease: EASE }}
    >
      {children}
    </motion.strong>
  )
}

function UsageStat({
  label,
  icon,
  usage,
  renderValue,
  renderHint,
  visual,
}: {
  label: string
  icon: LucideIcon
  usage: Load<DetailedUsageSummary>
  renderValue: (u: DetailedUsageSummary) => string | null
  renderHint: (u: DetailedUsageSummary) => string
  visual: (u: DetailedUsageSummary) => ReactNode
}) {
  const val = usage.state === 'ready' ? renderValue(usage.value) : null
  return (
    <motion.div variants={rise} whileHover={{ y: -4 }} onMouseMove={spotlight} className="glass ov-stat">
      <CardFx />
      <span className="ov-stat__label">
        <StatIcon icon={icon} /> {label}
      </span>
      {usage.state === 'loading' ? (
        <strong className="ov-stat__value">
          <Loader2 className="spin" aria-label={`Loading ${label}`} />
        </strong>
      ) : val !== null && usage.state === 'ready' ? (
        <>
          <PopValue>{val}</PopValue>
          <small className="dim">{renderHint(usage.value)}</small>
          <div className="ov-stat__visual" aria-hidden>
            {visual(usage.value)}
          </div>
        </>
      ) : (
        <>
          <strong className="ov-stat__value">—</strong>
          <small className="dim">{usage.state === 'error' ? 'Usage unavailable right now.' : NO_USAGE_YET}</small>
        </>
      )}
    </motion.div>
  )
}

/** Local calendar day key, so bars line up with the customer's own dates. */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function dailyTotals(records: InferenceUsageRecord[], days = CHART_DAYS, now = new Date()) {
  const out: { key: string; label: string; cost: number; tokens: number; requests: number }[] = []
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    out.push({ key: dayKey(d), label: d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }), cost: 0, tokens: 0, requests: 0 })
  }
  const byKey = new Map(out.map((d) => [d.key, d]))
  for (const r of records) {
    if (!r.createdAt) continue
    const day = byKey.get(dayKey(new Date(r.createdAt)))
    if (!day) continue
    day.cost += r.cost
    day.tokens += r.totalTokens
    day.requests += 1
  }
  return out
}

function DailyChart({ records, currency }: { records: InferenceUsageRecord[]; currency: string }) {
  const days = useMemo(() => dailyTotals(records), [records])
  const [hover, setHover] = useState<number | null>(null)
  // Free models cost ₹0, so fall back to tokens for the bar height when no spend was recorded.
  const byCost = days.some((d) => d.cost > 0)
  const max = Math.max(...days.map((d) => (byCost ? d.cost : d.tokens)), 0)
  const shown = hover ?? days.length - 1
  const pick = days[shown]

  return (
    <div className="ov-chart">
      <div className="ov-chart__readout" aria-live="polite">
        <b>{pick.label}</b>
        <span>{formatPrice(pick.cost, currency)}</span>
        <span className="dim">
          {pick.tokens.toLocaleString('en-IN')} tokens · {pick.requests} {pick.requests === 1 ? 'request' : 'requests'}
        </span>
      </div>
      <div className="ov-chart__bars" role="img" aria-label={`Daily ${byCost ? 'spend' : 'tokens'} for the last ${days.length} days`} onMouseLeave={() => setHover(null)}>
        {days.map((d, i) => {
          const value = byCost ? d.cost : d.tokens
          const pct = max > 0 ? (value / max) * 100 : 0
          return (
            <button
              type="button"
              key={d.key}
              className={`ov-chart__col${i === shown ? ' is-on' : ''}`}
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              aria-label={`${d.label}: ${formatPrice(d.cost, currency)}, ${d.tokens} tokens`}
            >
              <motion.i
                className={value > 0 ? '' : 'is-zero'}
                initial={{ height: 0 }}
                animate={{ height: `${value > 0 ? Math.max(6, pct) : 2}%` }}
                transition={{ delay: 0.2 + i * 0.035, duration: 0.7, ease: EASE }}
              />
              <small>{(days.length - 1 - i) % 2 === 0 ? d.label : ''}</small>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function timeAgo(iso: string | null): string {
  if (!iso) return ''
  const secs = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (secs < 60) return 'just now'
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`
  if (secs < 86400) return `${Math.floor(secs / 3600)} h ago`
  return `${Math.floor(secs / 86400)} d ago`
}

function Empty({ icon, text }: { icon: ReactNode; text: string }) {
  return (
    <div className="ov-empty">
      {icon}
      <p className="dim">{text}</p>
    </div>
  )
}
