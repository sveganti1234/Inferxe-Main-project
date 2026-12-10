import { useEffect, useState } from 'react'
import { ArrowLeft, Waypoints } from 'lucide-react'
import { Link } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { INFERENCE_API_BASE } from '../../../lib/apiConfig'
import { ChatError, fetchEndpoints, formatPrice, modelName, type Endpoint } from '../data/chatClient'
import { LLM_PATHS, LLM_PORTAL_PATH } from '../paths'
import '../../customer/styles/customer.css'

const ms = (v: number | null) => (v === null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v} ms`)

/**
 * How the gateway picks a provider, and the live numbers it picks from: every provider's offer of every model with its
 * price, median latency and success rate over the last 24 hours (all customers' traffic, no customer data).
 */
export default function RoutingPage() {
  usePageMeta('Routing · LLM Portal', 'How Inferxe picks a provider for each request, with live provider stats.')
  const [endpoints, setEndpoints] = useState<Endpoint[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchEndpoints(controller.signal)
      .then(setEndpoints)
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof ChatError ? err.message : 'Provider stats are unavailable.')
      })
    return () => controller.abort()
  }, [])

  const rows = [...(endpoints ?? [])].sort((a, b) => a.model.localeCompare(b.model) || a.inputPer1m + a.outputPer1m - (b.inputPer1m + b.outputPer1m))
  const example = `from openai import OpenAI

client = OpenAI(base_url="${INFERENCE_API_BASE || 'https://<inferxe-api>'}/api/v1", api_key="<your Inferxe API key>")
reply = client.chat.completions.create(
    model="openai/gpt-oss-20b",          # any provider serving it; "groq/openai/gpt-oss-20b" pins Groq
    messages=[{"role": "user", "content": "Hello"}],
    extra_body={"route": "fastest"},      # or "cheapest" (default)
)`

  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Routing</h1>
          <p className="llm-page-header__sub">
            Name a model and Inferxe picks the provider: the cheapest or the fastest one serving it, and the next one if
            it fails or is rate limited. Pin a provider to skip routing. <Link to={LLM_PATHS.playground}>Try it in the Playground</Link>.
          </p>
        </div>
        <Link to={LLM_PORTAL_PATH} className="llm-backlink">
          <ArrowLeft size={15} aria-hidden /> Back to overview
        </Link>
      </header>

      <section className="llm-panel llm-page-card" aria-labelledby="llm-routing-how">
        <header className="llm-page-card__head">
          <h2 id="llm-routing-how" className="llm-page-card__title">
            <Waypoints size={17} aria-hidden /> Three ways to name a model
          </h2>
        </header>
        <div className="cx-table-wrap">
          <table className="cx-table">
            <thead>
              <tr><th scope="col"><code>model</code></th><th scope="col">Who answers</th><th scope="col">If it fails</th></tr>
            </thead>
            <tbody>
              <tr><td><code>groq/openai/gpt-oss-20b</code></td><td>That provider only</td><td>The error is returned</td></tr>
              <tr><td><code>openai/gpt-oss-20b</code></td><td>The cheapest (or fastest) provider serving it</td><td>The next provider, up to 3</td></tr>
              <tr><td><code>auto</code></td><td>The cheapest (or fastest) model on any provider</td><td>The next one, up to 3</td></tr>
            </tbody>
          </table>
        </div>
        <pre className="cx-code"><code>{example}</code></pre>
      </section>

      <section className="llm-panel llm-page-card" aria-labelledby="llm-routing-stats">
        <header className="llm-page-card__head">
          <div>
            <h2 id="llm-routing-stats" className="llm-page-card__title">Providers, last 24 hours</h2>
            <p className="llm-page-card__sub">Measured on Inferxe traffic, end to end. "Fastest" routing uses the median latency.</p>
          </div>
        </header>
        {error ? (
          <p className="chat-notice chat-notice--bad" role="alert">{error}</p>
        ) : !endpoints ? (
          <p className="dim">Loading provider stats…</p>
        ) : (
          <div className="cx-table-wrap">
            <table className="cx-table">
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Price per 1M tokens (in / out)</th>
                  <th scope="col">Median latency</th>
                  <th scope="col">Output tokens/s</th>
                  <th scope="col">Success</th>
                  <th scope="col">Requests</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => (
                  <tr key={e.id} className={e.enabled ? undefined : 'dim'}>
                    <td><code>{e.model}</code></td>
                    <td>{e.provider}{e.enabled ? '' : ' (not enabled)'} <span className="dim">· {modelName(e)}</span></td>
                    <td>{formatPrice(e.inputPer1m)} / {formatPrice(e.outputPer1m)}</td>
                    <td>{ms(e.stats?.p50LatencyMs ?? null)}</td>
                    <td>{e.stats?.outputTokensPerSec ?? '—'}</td>
                    <td>{e.stats ? `${Math.round(e.stats.successRate * 100)}%` : '—'}</td>
                    <td>{e.stats?.requests ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
