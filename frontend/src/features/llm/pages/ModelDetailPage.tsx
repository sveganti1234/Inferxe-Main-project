/**
 * One catalogue model: description, how to call it, live prices per provider, and its reference details.
 * Specs come from the static catalogue, licence and context from MODEL_SOURCES (the model registry), prices live from
 * the gateway (GET /models). Nothing is guessed: unknown values say so.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, Navigate, useParams, useOutletContext } from 'react-router-dom'
import { ArrowLeft, BrainCircuit, FlaskConical, Rocket } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { INFERENCE_API_BASE } from '../../../lib/apiConfig'
import { fmtGB } from '../../../lib/calc'
import { CodePanel, CopyButton } from '../../customer/ui/controls'
import { ButtonLink, Card, Notice, StatusPill } from '../../customer/ui/primitives'
import type { ConsoleTheme } from '../../customer/shell/useConsoleTheme'
import '../../customer/styles/customer.css'
import { fetchEndpoints, formatPrice, type Endpoint } from '../data/chatClient'
import { DEFAULT_SCENARIO, FAMILY_DEVELOPER, MODEL_SOURCES, SERVED_MODELS, formatKib, formatParams, selectModelRows } from '../data/models'
import { LLM_PATHS } from '../paths'

// No configured API host means the API is served from this site (the dev proxy, or the same domain in production)
const API_BASE = `${INFERENCE_API_BASE || window.location.origin}/api/v1`
const tokens = (n: number) => `${n / 1024}K tokens`

export default function ModelDetailPage() {
  const { modelId = '' } = useParams()
  const model = useMemo(() => selectModelRows().find((m) => m.id === modelId), [modelId])
  usePageMeta(`${model?.name ?? 'Model'} · LLM Catalog`, 'Model details, API usage and live prices.')
  // the shell's theme, so the page follows the topbar toggle
  const theme = useOutletContext<ConsoleTheme | undefined>() ?? 'forest'
  const served = SERVED_MODELS[modelId]
  // undefined: loading; null: the price list failed
  const [endpoints, setEndpoints] = useState<Endpoint[] | null | undefined>(served ? undefined : [])

  useEffect(() => {
    if (!served) return
    const controller = new AbortController()
    fetchEndpoints(controller.signal)
      .then(setEndpoints)
      .catch(() => {
        if (!controller.signal.aborted) setEndpoints(null)
      })
    return () => controller.abort()
  }, [served])

  if (!model) return <Navigate to={LLM_PATHS.models} replace />

  const source = MODEL_SOURCES[model.id]
  const offers = (endpoints ?? [])
    .filter((e) => e.enabled && e.model === served)
    .sort((a, b) => a.inputPer1m + a.outputPer1m - (b.inputPer1m + b.outputPer1m))
  const developer = FAMILY_DEVELOPER[model.family]
  const quant = DEFAULT_SCENARIO.quant
  const notVerified = 'Not verified'

  const example = `from openai import OpenAI

client = OpenAI(base_url="${API_BASE}", api_key="<your Inferxe API key>")
reply = client.chat.completions.create(
    model="${served}",   # Inferxe routes to the cheapest provider serving it
    messages=[{"role": "user", "content": "Hello"}],
)
print(reply.choices[0].message.content)`

  const details: Array<[string, ReactNode]> = [
    ['Name', model.name],
    ['Developer', developer],
    ['Type', 'LLM (instruction-tuned)'],
    ['Source', source ? 'Hugging Face' : notVerified],
    ['Parameters', formatParams(model.params)],
    ['Architecture', model.architecture],
    ['Context length', source?.nativeContext ? tokens(source.nativeContext) : notVerified],
    ['Weights (BF16)', fmtGB(model.weightsGb[quant])],
    ['KV cache per token', formatKib(model.kvKibPerToken)],
    [
      'Licence',
      source?.license ? (
        <a href={source.license.url} target="_blank" rel="noreferrer">
          {source.license.name}
        </a>
      ) : (
        notVerified
      ),
    ],
    ['Download access', source?.gated == null ? notVerified : source.gated ? 'Gated: accept the licence on Hugging Face' : 'Open'],
  ]

  return (
    <div className="llm-page">
      <div className="cx-app llm-models-host" data-cx-theme={theme}>
        <div className="cx-content llm-models-content">
          <header className="llm-model-detail__head">
            <span className="cx-listing__icon-badge llm-model-detail__badge" aria-hidden="true">
              <BrainCircuit size={26} />
            </span>
            <div className="llm-model-detail__titles">
              <h1 className="llm-model-detail__title">{model.name}</h1>
              {source ? (
                <div className="llm-model-detail__source">
                  <span className="cx-muted cx-small">Source:</span> <code>{source.hfRepo}</code>
                  <CopyButton text={source.hfRepo} />
                </div>
              ) : null}
              <div className="cx-listing__chips">
                <StatusPill tone="info">{model.family}</StatusPill>
                <StatusPill>{formatParams(model.params)}</StatusPill>
                <StatusPill tone={served ? 'success' : 'neutral'}>{served ? 'Served on Inferxe' : 'Not served yet'}</StatusPill>
              </div>
            </div>
            <div className="llm-model-detail__actions">
              {offers[0] ? (
                <ButtonLink variant="primary" to={`${LLM_PATHS.playground}?model=${encodeURIComponent(offers[0].id)}`}>
                  <FlaskConical size={15} aria-hidden /> Try it out
                </ButtonLink>
              ) : null}
              {/* a dedicated endpoint on a GPU: the GPU console's new-deployment form, with this model chosen */}
              <ButtonLink variant="secondary" to={`/dashboard/app/deployments?model=${encodeURIComponent(model.name)}`}>
                <Rocket size={15} aria-hidden /> Deploy
              </ButtonLink>
              <Link to={LLM_PATHS.models} className="llm-backlink">
                <ArrowLeft size={15} aria-hidden /> Back to catalog
              </Link>
            </div>
          </header>

          <div className="llm-model-detail">
            <Card className="llm-model-detail__card" aria-labelledby="llm-model-about">
              <section className="llm-model-detail__section">
                <h2 id="llm-model-about" className="llm-model-detail__heading">Description</h2>
                <p className="llm-model-detail__text">
                  {model.name} is an open-weight, instruction-tuned language model from {developer}, with{' '}
                  {formatParams(model.params)} parameters ({model.architecture}).
                  {source?.nativeContext
                    ? ` It reads up to ${source.nativeContext.toLocaleString('en-US')} tokens of context${
                        source.maxContext && source.maxContext > source.nativeContext
                          ? `, or up to ${source.maxContext.toLocaleString('en-US')} with long-context scaling`
                          : ''
                      }.`
                    : ''}
                </p>
              </section>

              {served ? (
                <>
                  <section className="llm-model-detail__section">
                    <h2 className="llm-model-detail__heading">Endpoint</h2>
                    <div className="llm-model-detail__endpoint">
                      <code>{API_BASE}</code>
                      <CopyButton text={API_BASE} />
                    </div>
                    <p className="cx-small cx-muted">
                      OpenAI-compatible. Model name: <code className="llm-model-detail__id">{served}</code>
                    </p>
                  </section>

                  <section className="llm-model-detail__section">
                    <h2 className="llm-model-detail__heading">API usage</h2>
                    <CodePanel code={example} language="Python" />
                  </section>

                  <section className="llm-model-detail__section">
                    <h2 className="llm-model-detail__heading">Pricing per 1M tokens</h2>
                    {endpoints === undefined ? (
                      <p className="cx-muted cx-small">Loading prices…</p>
                    ) : endpoints === null ? (
                      <p className="cx-muted cx-small">Prices are unavailable right now.</p>
                    ) : offers.length === 0 ? (
                      <p className="cx-muted cx-small">No provider for this model is enabled right now.</p>
                    ) : (
                      <div className="cx-table-wrap llm-model-detail__table">
                        <table className="cx-table">
                          <thead>
                            <tr>
                              <th scope="col">Provider</th>
                              <th scope="col">Input</th>
                              <th scope="col">Output</th>
                            </tr>
                          </thead>
                          <tbody>
                            {offers.map((o, i) => (
                              <tr key={o.id} className={i === 0 ? 'llm-model-detail__best' : undefined}>
                                <td className="llm-model-detail__provider">
                                  {o.provider}
                                  {i === 0 && offers.length > 1 ? <StatusPill tone="success">Cheapest</StatusPill> : null}
                                </td>
                                <td className="llm-model-detail__price">{formatPrice(o.inputPer1m)}</td>
                                <td className="llm-model-detail__price">{formatPrice(o.outputPer1m)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </>
              ) : (
                <Notice icon={<BrainCircuit size={17} />}>
                  Inferxe does not serve this model yet, so there is no endpoint or price. The details are for planning
                  a self-hosted deployment.
                </Notice>
              )}
            </Card>

            <Card className="llm-model-detail__card llm-model-detail__card--side" aria-labelledby="llm-model-details">
              <h2 id="llm-model-details" className="llm-model-detail__heading">Details</h2>
              <dl className="llm-model-detail__list">
                {details.map(([k, v]) => (
                  <div key={k} className="cx-compare-row">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          </div>
        </div>
      </div>
    </div>
  )
}
