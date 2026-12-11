import { useEffect, useState, type ReactNode } from 'react'
import { ChartColumn, CircleCheck, Circle, FlaskConical, KeyRound, ListOrdered, Loader2, ScrollText, Wallet } from 'lucide-react'
import { Link } from 'react-router-dom'
import { LinkButton } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { fetchWalletBalance } from '../../customer/data/serviceClients'
import type { WalletBalance } from '../../customer/data/types'
import { CONSOLE_BASE } from '../../customer/navigation'
import { fetchChatAvailability } from '../data/chatClient'
import { LLM_PATHS } from '../paths'

/** The wallet is shared with the customer console, which owns top-ups. */
const ADD_CREDITS_PATH = `${CONSOLE_BASE}/billing`
const NOT_TRACKED = 'Shown once LLM usage tracking is live.'

export function formatInr(amount: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(amount)
}

type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error' }

/**
 * Account summary. Only the wallet balance and model count are real today; spend, tokens, requests, the daily chart,
 * top models and recent requests show empty states, never sample numbers.
 * shortcut: no LLM usage records yet; fill the tiles, chart and tables from the usage API once it exists.
 */
export default function OverviewPage() {
  usePageMeta('Overview · LLM Portal', 'Your inference activity and account summary.')
  const [wallet, setWallet] = useState<Load<WalletBalance>>({ state: 'loading' })
  const [modelCount, setModelCount] = useState<number | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchWalletBalance(controller.signal)
      .then((value) => setWallet({ state: 'ready', value }))
      .catch(() => !controller.signal.aborted && setWallet({ state: 'error' }))
    fetchChatAvailability(controller.signal)
      .then((a) => setModelCount(a.models.filter((m) => m.enabled).length))
      .catch(() => undefined)
    return () => controller.abort()
  }, [])

  const hasCredits = wallet.state === 'ready' && wallet.value.balance > 0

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

      <section className="glass ov-card llm-page-card" aria-labelledby="ov-start">
        <h2 id="ov-start" className="ov-card__title">Get started</h2>
        <ol className="ov-steps">
          <Step done={hasCredits} title="Add credits" text="Requests are paid from your prepaid ₹ wallet.">
            <LinkButton href={ADD_CREDITS_PATH} size="sm" variant="glass">
              Add credits
            </LinkButton>
          </Step>
          <Step done={false} title="Create an API key" text="One key for every model and provider on Inferxe. API keys are coming soon.">
            <LinkButton to={LLM_PATHS.apiKeys} size="sm" variant="glass">
              API keys
            </LinkButton>
          </Step>
          <Step
            done={false}
            title="Try a model"
            text={modelCount === null ? 'Chat with any model in the Playground.' : `${modelCount} model${modelCount === 1 ? '' : 's'} available in the Playground.`}
          >
            <LinkButton to={LLM_PATHS.models} size="sm" variant="glass">
              Browse models
            </LinkButton>
          </Step>
        </ol>
      </section>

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
              <a className="ov-stat__link" href={ADD_CREDITS_PATH}>
                Add credits
              </a>
            </>
          )}
        </div>
        <EmptyStat label="Spend this month" />
        <EmptyStat label="Tokens this month" />
        <EmptyStat label="Requests this month" />
      </section>

      <section className="glass ov-card llm-page-card" aria-labelledby="ov-chart">
        <h2 id="ov-chart" className="ov-card__title">Spend and tokens per day</h2>
        <Empty icon={<ChartColumn aria-hidden />} text="No usage yet. Your daily spend and tokens will appear here." />
      </section>

      <div className="ov-split">
        <section className="glass ov-card llm-page-card" aria-labelledby="ov-models">
          <h2 id="ov-models" className="ov-card__title">Top models</h2>
          <Empty icon={<ListOrdered aria-hidden />} text="No requests yet. Your most-used models, with tokens, cost and latency, will appear here." />
        </section>

        <section className="glass ov-card llm-page-card" aria-labelledby="ov-recent">
          <div className="ov-card__head">
            <h2 id="ov-recent" className="ov-card__title">Recent requests</h2>
            <Link to={LLM_PATHS.usage}>View all →</Link>
          </div>
          <Empty icon={<ScrollText aria-hidden />} text="No requests yet. Each API call will be listed with its model, provider, tokens, cost and status." />
        </section>
      </div>
    </div>
  )
}

function Step({ done, title, text, children }: { done: boolean; title: string; text: string; children: ReactNode }) {
  return (
    <li className={`ov-step${done ? ' is-done' : ''}`}>
      {done ? <CircleCheck aria-label="Done" /> : <Circle aria-label="To do" />}
      <span className="ov-step__text">
        <strong>{title}</strong>
        <small className="dim">{text}</small>
      </span>
      {children}
    </li>
  )
}

function EmptyStat({ label }: { label: string }) {
  return (
    <div className="glass ov-stat">
      <span className="ov-stat__label">{label}</span>
      <strong className="ov-stat__value">—</strong>
      <small className="dim">{NOT_TRACKED}</small>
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
