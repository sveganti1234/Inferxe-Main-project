import { useEffect, useState } from 'react'
import { ArrowLeft, Box, Loader2, MessageSquare, Search, ShoppingBag, TriangleAlert } from 'lucide-react'
import { Link } from 'react-router-dom'
import { LinkButton } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { ChatError, fetchChatAvailability, type ChatAvailability, type ChatRoute } from '../data/chatClient'
import { LLM_PATHS } from '../paths'

const ROUTE_LABELS: Record<ChatRoute, string> = { fast: 'Quick answers', code: 'Code', reasoning: 'Reasoning' }

/** The models this portal offers (the operator's allow-list), each one a click away from a pinned chat. */
export default function MarketplacePage() {
  usePageMeta('Marketplace · LLM Portal', 'Browse the models available on Inferxe and chat with any of them.')
  const [data, setData] = useState<ChatAvailability | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    fetchChatAvailability(controller.signal)
      .then(setData)
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof ChatError ? err.message : 'The model list is unavailable.')
      })
    return () => controller.abort()
  }, [])

  const q = query.trim().toLowerCase()
  const models = (data?.models ?? []).filter((m) => m.toLowerCase().includes(q))

  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Marketplace</h1>
          <p className="llm-page-header__sub">
            Every model available on this portal. Pick one to chat with it directly, or let the Playground route each
            message for you.
          </p>
        </div>
        <Link to={LLM_PATHS.playground} className="llm-backlink">
          <ArrowLeft size={15} aria-hidden /> Open playground
        </Link>
      </header>

      <section className="llm-panel llm-page-card" aria-labelledby="llm-market-title">
        <header className="llm-page-card__head">
          <div>
            <h2 id="llm-market-title" className="llm-page-card__title">
              <ShoppingBag size={17} aria-hidden /> Available models
            </h2>
            <p className="llm-page-card__sub">Search the allow-list and open any model in the Playground</p>
          </div>
          {data ? <span className="llm-pill">{models.length} model{models.length === 1 ? '' : 's'}</span> : null}
        </header>

        <label className="market-search">
          <Search aria-hidden />
          <span className="sr-only">Search models</span>
          <input
            className="input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search models or publishers"
          />
        </label>

        {error && (
          <p className="chat-notice chat-notice--bad" role="alert">
            <TriangleAlert aria-hidden /> {error}
          </p>
        )}
        {data?.demo && (
          <p className="chat-notice" role="status">
            <TriangleAlert aria-hidden /> Demo mode: the server has no model key, so replies are simulated and no model
            is called.
          </p>
        )}
        {!data && !error && (
          <p className="dim" role="status">
            <Loader2 className="spin" aria-hidden /> Loading models…
          </p>
        )}
        {data && !models.length && (
          <p className="dim">{q ? 'No model matches your search.' : 'No models are configured on this server.'}</p>
        )}

        <ul className="market-grid" aria-label="Models">
          {models.map((id) => {
            const slash = id.indexOf('/')
            const publisher = slash > 0 ? id.slice(0, slash) : null
            const name = slash > 0 ? id.slice(slash + 1) : id
            const routes = (Object.keys(ROUTE_LABELS) as ChatRoute[]).filter((r) => data?.routes?.[r] === id)
            return (
              <li key={id} className="glass market-card">
                <div className="market-card__head">
                  <Box aria-hidden />
                  <span>
                    <strong>{name}</strong>
                    {publisher && <small>{publisher}</small>}
                  </span>
                </div>
                <code className="market-card__id">{id}</code>
                <p className="market-card__tags">
                  {id === data?.defaultModel && <span className="tag">Default</span>}
                  {routes.map((r) => (
                    <span key={r} className="tag">
                      {ROUTE_LABELS[r]}
                    </span>
                  ))}
                </p>
                <LinkButton
                  to={`${LLM_PATHS.playground}?model=${encodeURIComponent(id)}`}
                  size="sm"
                  variant="glass"
                  icon={<MessageSquare aria-hidden />}
                >
                  Try in Playground
                </LinkButton>
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}
