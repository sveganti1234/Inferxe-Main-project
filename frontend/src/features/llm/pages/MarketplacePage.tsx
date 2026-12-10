import { useEffect, useState } from 'react'
import { ArrowLeft, Box, Loader2, MessageSquare, Search, ShoppingBag, TriangleAlert } from 'lucide-react'
import { Link } from 'react-router-dom'
import { LinkButton } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { ChatError, fetchChatAvailability, formatPrice, modelName, type ChatAvailability } from '../data/chatClient'
import { LLM_PATHS } from '../paths'

/** Every model on the inference gateway with its provider and price, each one a click away from the Playground. */
export default function MarketplacePage() {
  usePageMeta('Models · LLM Portal', 'Browse the models available on Inferxe and chat with any of them.')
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
  // Providers without a server key (e.g. Cerebras until it is configured) are listed but cannot be opened.
  const models = (data?.models ?? []).filter((m) => `${m.id} ${m.provider}`.toLowerCase().includes(q))

  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Models</h1>
          <p className="llm-page-header__sub">
            Every model on the Inferxe gateway, with its provider and price per million tokens. Pick one to chat with it
            in the Playground.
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
            <p className="llm-page-card__sub">Search by model or provider and open any model in the Playground</p>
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
            placeholder="Search models or providers"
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
          {models.map((m) => (
            <li key={m.id} className="glass market-card">
              <div className="market-card__head">
                <Box aria-hidden />
                <span>
                  <strong>{modelName(m)}</strong>
                  <small>{m.provider}</small>
                </span>
              </div>
              <code className="market-card__id">{m.id}</code>
              <p className="market-card__tags">
                {m.id === data?.defaultModel && <span className="tag">Default</span>}
                <span className="tag">
                  {formatPrice(m.inputPer1m, data?.currency)} in / {formatPrice(m.outputPer1m, data?.currency)} out per 1M
                </span>
                {!m.enabled && <span className="tag">Unavailable</span>}
              </p>
              {m.enabled ? (
                <LinkButton
                  to={`${LLM_PATHS.playground}?model=${encodeURIComponent(m.id)}`}
                  size="sm"
                  variant="glass"
                  icon={<MessageSquare aria-hidden />}
                >
                  Try in Playground
                </LinkButton>
              ) : (
                <p className="dim">This provider is not configured on the server yet.</p>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
