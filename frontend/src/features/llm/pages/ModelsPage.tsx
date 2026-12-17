/**
 * LLM catalog — a REFERENCE catalogue (same page that lived in the GPU console).
 * Specifications come from the static catalogue (`src/data/gpus.ts`) and the existing memory
 * calculator (`lib/calc.ts`). Prices come live from the gateway (GET /models, commission included) for the models it
 * serves (SERVED_MODELS); the rest say they are not served.
 */
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useOutletContext } from 'react-router-dom'
import { BrainCircuit, Check, GitCompareArrows, Info, Search, TriangleAlert, X } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { fmtGB } from '../../../lib/calc'
import { Segmented, TextInput } from '../../customer/ui/controls'
import { Button, ButtonLink, Card, CardHeader, Notice, PageHeader, StatusPill } from '../../customer/ui/primitives'
import { EmptyState } from '../../customer/ui/states'
import { useTilt } from '../../customer/ui/useTilt'
import type { ConsoleTheme } from '../../customer/shell/useConsoleTheme'
import '../../customer/styles/customer.css'
import {
  DEFAULT_SCENARIO,
  MAX_COMPARE,
  MODEL_FAMILIES,
  QUANTS,
  SERVED_MODELS,
  filterModels,
  formatKib,
  formatParams,
  selectModelRows,
  type ModelFamily,
  type ModelRow,
  type Quant,
} from '../data/models'
import { LLM_PATHS } from '../paths'
import { fetchEndpoints, formatPrice, type Endpoint } from '../data/chatClient'
import { useLlmWishlist } from '../data/LlmWishlistContext'
import { ModelWishlistButton } from '../components/ModelWishlistButton'

type Offer = Endpoint | null | undefined | 'unavailable'

/** The cheapest enabled provider offer of a catalogue model: null when not served, undefined while prices load. */
function cheapestOffer(modelId: string, endpoints: Endpoint[] | null | undefined): Offer {
  const name = SERVED_MODELS[modelId]
  if (!name) return null
  if (endpoints === undefined) return undefined
  if (endpoints === null) return 'unavailable'
  const offers = endpoints.filter((e) => e.enabled && e.model === name)
  return offers.sort((a, b) => a.inputPer1m + a.outputPer1m - (b.inputPer1m + b.outputPer1m))[0] ?? null
}

const quantLabel = (q: Quant) => QUANTS.find((x) => x.id === q)?.label ?? q

const totalPrice = (e: Endpoint) => e.inputPer1m + e.outputPer1m

/** Models the gateway serves that the static catalogue has no card for: one entry per model, its cheapest enabled offer. */
function gatewayOnlyModels(endpoints: Endpoint[] | null | undefined): Endpoint[] {
  const catalogued = new Set(Object.values(SERVED_MODELS))
  const best = new Map<string, Endpoint>()
  for (const e of endpoints ?? []) {
    if (!e.enabled || catalogued.has(e.model)) continue
    const cur = best.get(e.model)
    if (!cur || totalPrice(e) < totalPrice(cur)) best.set(e.model, e)
  }
  return [...best.values()].sort((a, b) => a.model.localeCompare(b.model))
}

const NOT_PUBLISHED = 'Not published'

/**
 * A served model with no static specifications, in the same layout as ModelCard: every slot is kept, and the
 * figures the catalogue does not have say "Not published" rather than a guess.
 */
function GatewayModelCard({ offer }: { offer: Endpoint }) {
  const tilt = useTilt()
  const slash = offer.model.indexOf('/')
  const developer = slash > 0 ? offer.model.slice(0, slash) : offer.provider
  const name = slash > 0 ? offer.model.slice(slash + 1) : offer.model
  return (
    <div className="cx-tilt" {...tilt}>
      <Card as="article" className="cx-listing cx-model" aria-label={offer.model}>
        <div className="cx-listing__top-row">
          <span className="cx-listing__icon-badge" aria-hidden="true">
            <BrainCircuit size={19} />
          </span>
          <StatusPill tone="info">{developer}</StatusPill>
          <span className="cx-model__params" style={{ marginLeft: 'auto' }}>
            {offer.free ? 'Free · dev & testing' : `via ${offer.provider}`}
          </span>
        </div>

        <div className="cx-listing__titles">
          <h3 className="cx-listing__model">{name}</h3>
          <p className="cx-listing__subtitle">{offer.tags.length ? offer.tags.join(' · ') : 'General purpose'}</p>
        </div>

        <dl className="cx-kv cx-listing__specs">
          <div className="cx-listing__spec">
            <dt>Parameters</dt>
            <dd>{NOT_PUBLISHED}</dd>
          </div>
          <div className="cx-listing__spec">
            <dt>Family</dt>
            <dd>{developer}</dd>
          </div>
        </dl>

        <div className="cx-listing__metrics">
          <div>
            <span className="cx-listing__metric-label">WEIGHTS</span>
            <strong className="cx-listing__metric-val cx-listing__metric-val--price">{NOT_PUBLISHED}</strong>
          </div>
          <div>
            <span className="cx-listing__metric-label">KV CACHE / TOKEN</span>
            <strong className="cx-listing__metric-val">{NOT_PUBLISHED}</strong>
          </div>
        </div>

        <p className="cx-small cx-model__price">
          <strong>{formatPrice(offer.inputPer1m)}</strong> input · <strong>{formatPrice(offer.outputPer1m)}</strong> output
          per 1M tokens
        </p>

        <div className="cx-listing__actions-bar">
          <ButtonLink variant="primary" size="sm" to={`${LLM_PATHS.playground}?model=${encodeURIComponent(offer.id)}`}>
            Try in Playground
          </ButtonLink>
          <ModelWishlistButton
            item={{ modelId: offer.model, modelName: name, provider: offer.provider, playgroundModelId: offer.id }}
          />
          {/* the comparison table is built from reference specifications, which this model has none of */}
          <Button variant="secondary" size="sm" disabled aria-label={`${name} has no reference specifications to compare`}>
            <GitCompareArrows size={14} /> Compare
          </Button>
        </div>
      </Card>
    </div>
  )
}

function ModelCard({
  model,
  quant,
  offer,
  compared,
  compareFull,
  onToggleCompare,
}: {
  model: ModelRow
  quant: Quant
  offer: Offer
  compared: boolean
  compareFull: boolean
  onToggleCompare: () => void
}) {
  const tilt = useTilt()
  const navigate = useNavigate()
  const detailsPath = `${LLM_PATHS.models}/${model.id}`

  return (
    <div
      className="cx-tilt llm-model-card--clickable"
      {...tilt}
      // the whole card opens the details page; its own buttons and links keep their actions
      onClick={(e) => {
        if (!(e.target as HTMLElement).closest('button, a')) navigate(detailsPath)
      }}
    >
      {/* Same building blocks (cx-listing__*) as the GPU marketplace cards, so both share one look */}
      <Card as="article" className="cx-listing cx-model" aria-label={model.name}>
        <div className="cx-listing__top-row">
          <span className="cx-listing__icon-badge" aria-hidden="true">
            <BrainCircuit size={19} />
          </span>
          <StatusPill tone="info">{model.family}</StatusPill>
          <span className="cx-model__params" style={{ marginLeft: 'auto' }}>
            {formatParams(model.params)} parameters
          </span>
        </div>

        <div className="cx-listing__titles">
          <h3 className="cx-listing__model">
            <Link to={detailsPath} className="llm-model-card__title">
              {model.name}
            </Link>
          </h3>
          <p className="cx-listing__subtitle">{model.architecture}</p>
        </div>

        <dl className="cx-kv cx-listing__specs">
          <div className="cx-listing__spec">
            <dt>Parameters</dt>
            <dd>{formatParams(model.params)}</dd>
          </div>
          <div className="cx-listing__spec">
            <dt>Family</dt>
            <dd>{model.family}</dd>
          </div>
        </dl>

        <div className="cx-listing__metrics">
          <div>
            <span className="cx-listing__metric-label">WEIGHTS · {quantLabel(quant)}</span>
            <strong className="cx-listing__metric-val cx-listing__metric-val--price">{fmtGB(model.weightsGb[quant])}</strong>
          </div>
          <div>
            <span className="cx-listing__metric-label">KV CACHE / TOKEN</span>
            <strong className="cx-listing__metric-val">{formatKib(model.kvKibPerToken)}</strong>
          </div>
        </div>

        <p className="cx-small cx-model__price">
          {offer === undefined ? (
            <span className="cx-muted">Loading price…</span>
          ) : offer === 'unavailable' ? (
            <span className="cx-muted">Price unavailable right now</span>
          ) : offer ? (
            <>
              <strong>{formatPrice(offer.inputPer1m)}</strong> input · <strong>{formatPrice(offer.outputPer1m)}</strong> output
              per 1M tokens
            </>
          ) : (
            <span className="cx-muted">Not served on Inferxe yet</span>
          )}
        </p>

        <div className="cx-listing__actions-bar">
          {offer && offer !== 'unavailable' ? (
            <ButtonLink variant="primary" size="sm" to={`${LLM_PATHS.playground}?model=${encodeURIComponent(offer.id)}`}>
              Try in Playground
            </ButtonLink>
          ) : null}
          <ModelWishlistButton
            item={{
              modelId: model.id,
              modelName: model.name,
              provider: model.family,
              playgroundModelId: offer && offer !== 'unavailable' ? offer.id : null,
            }}
          />
          <Button
            variant={compared ? 'primary' : 'secondary'}
            size="sm"
            onClick={onToggleCompare}
            aria-pressed={compared}
            disabled={!compared && compareFull}
            aria-label={`${compared ? 'Remove' : 'Add'} ${model.name} ${compared ? 'from' : 'to'} comparison`}
          >
            {compared ? <Check size={14} /> : <GitCompareArrows size={14} />} {compared ? 'Comparing' : 'Compare'}
          </Button>
        </div>
      </Card>
    </div>
  )
}

function ComparePanel({
  models,
  onRemove,
  onClear,
}: {
  models: ModelRow[]
  onRemove: (id: string) => void
  onClear: () => void
}) {
  const detail = models.map((m) => ({ model: m }))
  const rows: Array<{ label: string; cell: (d: (typeof detail)[number]) => string }> = [
    { label: 'Family', cell: (d) => d.model.family },
    { label: 'Parameters', cell: (d) => formatParams(d.model.params) },
    { label: 'Architecture', cell: (d) => d.model.architecture },
    { label: 'KV cache per token', cell: (d) => formatKib(d.model.kvKibPerToken) },
    ...QUANTS.map((q) => ({ label: `Weights · ${q.label}`, cell: (d: (typeof detail)[number]) => fmtGB(d.model.weightsGb[q.id]) })),
  ]
  return (
    <Card aria-labelledby="cx-compare-title">
      <CardHeader
        id="cx-compare-title"
        title={
          <span className="cx-title-icon">
            <GitCompareArrows size={17} aria-hidden="true" /> Compare models
          </span>
        }
        description="Reference specifications side by side."
        action={
          <Button variant="ghost" size="sm" onClick={onClear}>
            Clear comparison
          </Button>
        }
      />
      {models.length < 2 ? (
        <p className="cx-muted cx-small">
          Select at least one more model to compare. You can compare up to {MAX_COMPARE}.
        </p>
      ) : (
        <div className="cx-table-wrap">
          <table className="cx-table cx-compare">
            <caption className="cx-sr-only">Model comparison</caption>
            <thead>
              <tr>
                <th scope="col">
                  <span className="cx-sr-only">Specification</span>
                </th>
                {models.map((m) => (
                  <th key={m.id} scope="col">
                    <span className="cx-compare__head">
                      {m.name}
                      <button
                        type="button"
                        className="cx-compare__remove"
                        onClick={() => onRemove(m.id)}
                        aria-label={`Remove ${m.name} from comparison`}
                      >
                        <X size={13} />
                      </button>
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label}>
                  <th scope="row">{r.label}</th>
                  {detail.map((d) => (
                    <td key={d.model.id}>{r.cell(d)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

export default function ModelsPage() {
  usePageMeta('LLM Catalog · LLM Portal', 'Browse open-weight models and compare their specifications.')
  // the shell's theme, so the page follows the topbar toggle
  const theme = useOutletContext<ConsoleTheme | undefined>() ?? 'forest'
  const rows = useMemo(selectModelRows, [])
  const { error: wishlistError, refresh: refreshWishlist } = useLlmWishlist()
  const [query, setQuery] = useState('')
  const [family, setFamily] = useState<ModelFamily | 'all'>('all')
  const [compare, setCompare] = useState<string[]>([])
  const quant = DEFAULT_SCENARIO.quant
  // undefined: loading; null: the price list failed (served cards say so rather than guess)
  const [endpoints, setEndpoints] = useState<Endpoint[] | null | undefined>(undefined)

  useEffect(() => {
    const controller = new AbortController()
    fetchEndpoints(controller.signal)
      .then(setEndpoints)
      .catch(() => {
        if (!controller.signal.aborted) setEndpoints(null)
      })
    return () => controller.abort()
  }, [])

  const filtered = filterModels(rows, { query, family })
  const allServed = useMemo(() => gatewayOnlyModels(endpoints), [endpoints])
  const q = query.trim().toLowerCase()
  // they belong to none of the catalogue families, so a family filter hides them
  const served = family === 'all' ? allServed.filter((e) => [e.model, ...e.tags].some((v) => v.toLowerCase().includes(q))) : []
  const shown = filtered.length + served.length
  const comparedModels = compare.map((id) => rows.find((m) => m.id === id)).filter((m): m is ModelRow => Boolean(m))
  const toggleCompare = (id: string) =>
    setCompare((cur) => (cur.includes(id) ? cur.filter((c) => c !== id) : cur.length >= MAX_COMPARE ? cur : [...cur, id]))

  return (
    <div className="llm-page">
      {/*
        Full customer catalog chrome: .cx-app tokens + .cx-content card polish.
        Hosted inside the LLM portal shell; backdrop/chrome come from .llm-app.
      */}
      <div className="cx-app llm-models-host" data-cx-theme={theme}>
        <div className="cx-content llm-models-content">
          <PageHeader
            title="LLM catalog"
            description="Browse open-weight models and compare their specifications."
          />

          <Notice icon={<Info size={17} />}>
            <strong>Model sizes are static reference figures.</strong> Prices are live from the gateway, per 1M tokens,
            for the models Inferxe serves. The <Link to={LLM_PATHS.playground}>Playground</Link> lists every model on
            offer.
          </Notice>
          {wishlistError ? (
            <Notice icon={<TriangleAlert size={17} />}>
              <span>Your wishlist could not be loaded or updated: {wishlistError}</span>{' '}
              <Button variant="secondary" size="sm" onClick={refreshWishlist}>Retry</Button>
            </Notice>
          ) : null}

          <div className="cx-filterbar">
            <div className="cx-searchbox">
              <Search size={16} aria-hidden="true" />
              <TextInput
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search models, families or architectures"
                aria-label="Search models"
                autoComplete="off"
              />
            </div>
            <Segmented<ModelFamily | 'all'>
              label="Filter by family"
              value={family}
              onChange={setFamily}
              options={[{ value: 'all', label: 'All' }, ...MODEL_FAMILIES.map((f) => ({ value: f, label: f }))]}
            />
            <span className="cx-muted cx-small" aria-live="polite">
              {shown} of {rows.length + allServed.length} models
            </span>
          </div>

          {shown === 0 ? (
            <Card>
              <EmptyState
                icon={<BrainCircuit size={24} />}
                title="No models match your search"
                body="Try a different name or family."
                actions={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setQuery('')
                      setFamily('all')
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            </Card>
          ) : (
            <div className="cx-grid cx-grid--3 cx-listings" role="list" aria-label="Models">
              {filtered.map((m) => (
                <div role="listitem" key={m.id} className="cx-grid__item">
                  <ModelCard
                    model={m}
                    quant={quant}
                    offer={cheapestOffer(m.id, endpoints)}
                    compared={compare.includes(m.id)}
                    compareFull={compare.length >= MAX_COMPARE}
                    onToggleCompare={() => toggleCompare(m.id)}
                  />
                </div>
              ))}
              {served.map((e) => (
                <div role="listitem" key={e.model} className="cx-grid__item">
                  <GatewayModelCard offer={e} />
                </div>
              ))}
            </div>
          )}

          {comparedModels.length > 0 ? (
            <section className="cx-section">
              <ComparePanel
                models={comparedModels}
                onRemove={toggleCompare}
                onClear={() => setCompare([])}
              />
            </section>
          ) : null}

        </div>
      </div>
    </div>
  )
}
