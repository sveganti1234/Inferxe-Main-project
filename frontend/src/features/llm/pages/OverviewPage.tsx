import { useEffect, useState, type ReactNode } from 'react'
import { ChartColumn, FlaskConical, KeyRound, ListOrdered, Loader2, ScrollText, Wallet } from 'lucide-react'
import { Link } from 'react-router-dom'
import { LinkButton } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { fetchWalletBalance } from '../../customer/data/serviceClients'
import type { WalletBalance } from '../../customer/data/types'
import { fetchDetailedUsage, formatPrice, type DetailedUsageSummary } from '../data/chatClient'
import { LLM_PATHS } from '../paths'

const ADD_CREDITS_PATH = `${LLM_PATHS.billing}?add=money`
const NO_USAGE_YET = 'No usage recorded yet.'

export function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(amount)
}

type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error' }

/**
 * Account summary. Only the wallet balance is real today; spend, tokens, requests, the daily chart,
 * top models and recent requests show empty states, never sample numbers.
 * shortcut: no LLM usage records yet; fill the tiles, chart and tables from the usage API once it exists.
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
    fetchDetailedUsage(controller.signal)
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

  return (
    <div className="llm-page llm-overview-page">
      <header className="llm-page-header llm-overview-page__head">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Overview</h1>
          <p className="llm-page-header__sub">Your inference activity and account summary.</p>
        </div>
        <div className="ov-actions">
          <LinkButton to={LLM_PATHS.apiKeys} size="sm" variant="glass" icon={<KeyRound aria-hidden />}>
            Create API key
          </LinkButton>
          <LinkButton to={LLM_PATHS.playground} size="sm" icon={<FlaskConical aria-hidden />}>
            Open Playground
          </LinkButton>
        </div>
      </header>

      <section className="ov-stats" aria-label="This month">
        <div className="glass ov-stat">
          <span className="ov-stat__label">
            <Wallet aria-hidden /> Credit balance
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
              <strong className="ov-stat__value">{formatInr(wallet.value.balance)}</strong>
              {wallet.value.lowBalanceAlertLevel && <span className="tag tag--warn">Low balance</span>}
              <Link className="ov-stat__link" to={ADD_CREDITS_PATH}>
                Add credits
              </Link>
            </>
          )}
        </div>
        <UsageStat
          label="Recorded spend"
          usage={usage}
          renderValue={(u) => (u.requests > 0 ? formatPrice(u.cost, u.currency) : null)}
          renderHint={(u) => (u.unbilledInr > 0 ? `${formatPrice(u.unbilledInr, u.currency)} pending` : `${u.successful} successful`)}
        />
        <UsageStat
          label="Tokens used"
          usage={usage}
          renderValue={(u) => (u.requests > 0 ? u.tokens.toLocaleString('en-IN') : null)}
          renderHint={(u) => `${u.inputTokens.toLocaleString('en-IN')} in · ${u.outputTokens.toLocaleString('en-IN')} out`}
        />
        <UsageStat
          label="Requests"
          usage={usage}
          renderValue={(u) => (u.requests > 0 ? u.requests.toLocaleString('en-IN') : null)}
          renderHint={(u) => (u.avgLatencyMs !== null ? `Avg ${u.avgLatencyMs} ms` : `${u.successful} ok · ${u.failed} failed`)}
        />
      </section>

      <section className="glass ov-card llm-page-card" aria-labelledby="ov-chart">
        <h2 id="ov-chart" className="ov-card__title">Spend and tokens per day</h2>
        <Empty icon={<ChartColumn aria-hidden />} text="No usage yet. Your daily spend and tokens will appear here." />
      </section>

      <div className="ov-split">
        <section className="glass ov-card llm-page-card" aria-labelledby="ov-models">
          <div className="ov-card__head">
            <h2 id="ov-models" className="ov-card__title">Top models</h2>
            <Link to={LLM_PATHS.billing}>Billing →</Link>
          </div>
          {usage.state === 'ready' && usage.value.byModel.length > 0 ? (
            <ul className="ov-model-list">
              {usage.value.byModel.slice(0, 5).map((m) => (
                <li key={m.model} className="ov-model-list__row">
                  <span className="ov-model-list__name">{m.model}</span>
                  <span className="dim">
                    {m.requests} reqs · {(m.inputTokens + m.outputTokens).toLocaleString('en-IN')} tok · {formatPrice(m.cost, usage.value.currency)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <Empty icon={<ListOrdered aria-hidden />} text="No requests yet. Your most-used models, with tokens, cost and latency, will appear here." />
          )}
        </section>

        <section className="glass ov-card llm-page-card" aria-labelledby="ov-recent">
          <div className="ov-card__head">
            <h2 id="ov-recent" className="ov-card__title">Recent requests</h2>
          </div>
          <Empty icon={<ScrollText aria-hidden />} text="No requests yet. Each API call will be listed with its model, provider, tokens, cost and status." />
        </section>
      </div>
    </div>
  )
}

function UsageStat({
  label,
  usage,
  renderValue,
  renderHint,
}: {
  label: string
  usage: Load<DetailedUsageSummary>
  renderValue: (u: DetailedUsageSummary) => string | null
  renderHint: (u: DetailedUsageSummary) => string
}) {
  const val = usage.state === 'ready' ? renderValue(usage.value) : null
  return (
    <div className="glass ov-stat">
      <span className="ov-stat__label">{label}</span>
      {usage.state === 'loading' ? (
        <strong className="ov-stat__value">
          <Loader2 className="spin" aria-label={`Loading ${label}`} />
        </strong>
      ) : val !== null && usage.state === 'ready' ? (
        <>
          <strong className="ov-stat__value">{val}</strong>
          <small className="dim">{renderHint(usage.value)}</small>
        </>
      ) : (
        <>
          <strong className="ov-stat__value">—</strong>
          <small className="dim">{usage.state === 'error' ? 'Usage unavailable right now.' : NO_USAGE_YET}</small>
        </>
      )}
    </div>
  )
}

function Empty({ icon, text }: { icon: ReactNode; text: string }) {
  return (
    <div className="ov-empty">
      {icon}
      <p className="dim">{text}</p>
    </div>
  )
}
