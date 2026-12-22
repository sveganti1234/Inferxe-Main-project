import {
  AlertCircle,
  ArrowDownUp,
  ChevronDown,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { LLM_PORTAL_LOGIN_PATH } from '../features/llm/paths'
import { usePageMeta } from '../lib/hooks'
import {
  fetchLlmPricingCatalog,
  filterLlmPricingRows,
  formatLlmPriceInr,
  getTokenPrice,
  sortLlmPricingRows,
  type LlmPricingRow,
  type LlmPricingSort,
  type LlmTokenType,
} from '../lib/llmPricingCatalog'
import '../styles/llm-pricing.css'

export default function LlmPricing() {
  usePageMeta(
    'LLM Pricing',
    'Transparent, token-based pricing in INR per 1 million input and output tokens across Inferxe supported LLM providers.',
  )

  const [rows, setRows] = useState<LlmPricingRow[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [tokenType, setTokenType] = useState<LlmTokenType>('input')
  const [query, setQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState('all')
  const [sort, setSort] = useState<LlmPricingSort>('price-asc')
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})

  const loadCatalog = useCallback(async (signal?: AbortSignal) => {
    setStatus('loading')
    setErrorMsg(null)
    try {
      const data = await fetchLlmPricingCatalog(signal)
      setRows(data.models)
      setStatus('ready')
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load LLM pricing.')
      setStatus('error')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadCatalog(controller.signal)
    return () => controller.abort()
  }, [loadCatalog])

  const providerOptions = useMemo(() => {
    const seen = new Map<string, string>()
    for (const row of rows) {
      if (!seen.has(row.providerId)) seen.set(row.providerId, row.providerLabel)
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [rows])

  const filteredRows = useMemo(
    () =>
      sortLlmPricingRows(
        filterLlmPricingRows(rows, { query, provider: providerFilter }),
        tokenType,
        sort,
      ),
    [rows, query, providerFilter, tokenType, sort],
  )

  const pricedCount = useMemo(() => rows.filter((r) => r.priced).length, [rows])
  const hasFilters = Boolean(query.trim()) || providerFilter !== 'all'

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const togglePriceSort = () => {
    setSort((prev) => (prev === 'price-asc' ? 'price-desc' : 'price-asc'))
  }

  const clearFilters = () => {
    setQuery('')
    setProviderFilter('all')
  }

  const activeLabel = tokenType === 'input' ? '1M Input' : '1M Output'
  const oppositeType: LlmTokenType = tokenType === 'input' ? 'output' : 'input'
  const oppositeLabel = oppositeType === 'input' ? 'Input' : 'Output'

  const navigate = useNavigate()

  const handleLaunchModel = () => {
    navigate(LLM_PORTAL_LOGIN_PATH)
  }

  return (
    <div className="prx-page">
      {/* Compact Centered Hero matching GPU Pricing */}
      <section className="prx-hero">
        <div className="container prx-hero__inner">
          <span className="prx-hero__label">LLM PRICING</span>
          <h1 className="prx-hero__title">Find Your Model. Know Your Price.</h1>
          <p className="prx-hero__lead">
            Explore available AI models, compare input and output token rates, and choose the right
            model for your workload.
          </p>
          <div className="prx-hero__actions">
            <button
              type="button"
              className="prx-hero__btn prx-hero__btn--primary"
              onClick={handleLaunchModel}
            >
              <span className="prx-hero__btn-dot" aria-hidden="true" />
              <span>Launch Model</span>
            </button>
            <a href="#rates" className="prx-hero__btn prx-hero__btn--ghost">
              See model rates
            </a>
          </div>
        </div>
      </section>

      {/* Live LLM Pricing Catalog */}
      <section className="prx-catalog" id="rates" aria-label="LLM pricing catalog">
        <div className="container prx-catalog__container">
          <div className="prx-head">
            <div className="prx-head__left">
              <h2 className="prx-head__title">Live token rates</h2>
              <div className="prx-count" aria-live="polite">
                <span className="prx-count__dot" aria-hidden="true" />
                {status === 'loading' ? (
                  <span>Loading model rates…</span>
                ) : status === 'error' ? (
                  <span>Catalog unavailable</span>
                ) : (
                  <span>
                    {pricedCount} priced {pricedCount === 1 ? 'model' : 'models'}
                    {rows.length > pricedCount ? ` · ${rows.length} total` : ''}
                    {hasFilters ? ` (${filteredRows.length} shown)` : ''}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Token Type Selector & Filters */}
          <div className="lpr-controls">
            <div className="lpr-toggle" role="tablist" aria-label="Token pricing type">
              <button
                type="button"
                role="tab"
                aria-selected={tokenType === 'input'}
                className={`lpr-toggle__btn ${tokenType === 'input' ? 'is-active' : ''}`}
                onClick={() => setTokenType('input')}
              >
                1M Input Tokens
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tokenType === 'output'}
                className={`lpr-toggle__btn ${tokenType === 'output' ? 'is-active' : ''}`}
                onClick={() => setTokenType('output')}
              >
                1M Output Tokens
              </button>
            </div>

            <div className="lpr-filters">
              {providerOptions.length > 0 && (
                <select
                  className="lpr-select"
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  aria-label="Filter by provider"
                >
                  <option value="all">All providers</option>
                  {providerOptions.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              )}

              <div className="prx-search">
                <Search size={14} className="prx-search__icon" aria-hidden="true" />
                <input
                  type="search"
                  className="prx-search__input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="search: llama, mistral, gpt-oss..."
                  aria-label="Search LLM models"
                  autoComplete="off"
                />
                {query && (
                  <button
                    type="button"
                    className="prx-search__clear"
                    onClick={() => setQuery('')}
                    aria-label="Clear search"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Pricing Table Shell */}
          <div className="prx-table-shell">
            {status === 'loading' ? (
              <div className="prx-state" role="status" aria-label="Loading LLM pricing">
                <div className="prx-skeleton-list">
                  {Array.from({ length: 6 }, (_, idx) => (
                    <div className="prx-skeleton-row lpr-skeleton-row" key={idx}>
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                    </div>
                  ))}
                </div>
              </div>
            ) : status === 'error' ? (
              <div className="prx-state prx-state--message" role="alert">
                <span className="prx-state__icon prx-state__icon--err">
                  <AlertCircle size={20} aria-hidden="true" />
                </span>
                <h2>Unable to load live LLM pricing</h2>
                <p>{errorMsg || 'The pricing catalog service did not respond.'}</p>
                <button type="button" className="prx-deploy-btn" onClick={() => void loadCatalog()}>
                  Try again
                </button>
              </div>
            ) : rows.length === 0 ? (
              <div className="prx-state prx-state--message">
                <span className="prx-state__icon">
                  <Sparkles size={20} aria-hidden="true" />
                </span>
                <h2>No LLM models listed</h2>
                <p>No LLM pricing entries are currently published in the catalog.</p>
                <button type="button" className="prx-clear-btn" onClick={() => void loadCatalog()}>
                  Refresh catalog
                </button>
              </div>
            ) : filteredRows.length === 0 ? (
              <div className="prx-state prx-state--message">
                <span className="prx-state__icon">
                  <Search size={20} aria-hidden="true" />
                </span>
                <h2>No matching models</h2>
                <p>No LLM pricing entries match your current search or provider filter.</p>
                <button type="button" className="prx-deploy-btn" onClick={clearFilters}>
                  Clear filters
                </button>
              </div>
            ) : (
              <div className="prx-table-scroll">
                <table className="prx-table lpr-table">
                  <thead>
                    <tr>
                      <th scope="col">Model Name</th>
                      <th scope="col">Description</th>
                      <th scope="col">Provider</th>
                      <th scope="col" className="prx-th--price">
                        <button
                          type="button"
                          className="prx-sort-header"
                          onClick={togglePriceSort}
                          aria-label={`Sort by ${activeLabel} price (${sort === 'price-asc' ? 'lowest first' : 'highest first'})`}
                        >
                          <span>Price / {activeLabel}</span>
                          <ArrowDownUp size={11} aria-hidden="true" />
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((row) => {
                      const isExpanded = Boolean(expandedIds[row.id])
                      const activePrice = getTokenPrice(row, tokenType)
                      const oppositePrice = getTokenPrice(row, oppositeType)
                      const dotTone = !row.priced
                        ? 'unavailable'
                        : row.enabled
                          ? 'available'
                          : 'catalog'

                      return (
                        <Fragment key={row.id}>
                          <tr
                            className={`prx-row lpr-row ${isExpanded ? 'is-expanded' : ''}`}
                            onClick={() => toggleExpand(row.id)}
                          >
                            <td data-label="Model Name" className="lpr-col-model">
                              <button
                                type="button"
                                className="prx-expand-trigger lpr-model-head"
                                aria-expanded={isExpanded}
                                aria-controls={`llm-details-${encodeURIComponent(row.id)}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleExpand(row.id)
                                }}
                              >
                                <span
                                  className={`prx-gpu-dot prx-gpu-dot--${dotTone}`}
                                  aria-hidden="true"
                                />
                                <span className="lpr-model-info">
                                  <span className="lpr-model-name">
                                    <span>{row.displayName}</span>
                                    {row.free && row.priced && (
                                      <span className="lpr-free-badge">Free</span>
                                    )}
                                  </span>
                                  <span className="lpr-model-id">{row.canonicalModel}</span>
                                </span>
                                <ChevronDown
                                  size={14}
                                  className={`prx-chevron ${isExpanded ? 'is-open' : ''}`}
                                  aria-hidden="true"
                                />
                              </button>
                            </td>

                            <td data-label="Description" className="lpr-col-desc">
                              <span className="lpr-desc-text">{row.description}</span>
                            </td>

                            <td data-label="Provider" className="lpr-col-provider">
                              <span className="lpr-provider-pill">{row.providerLabel}</span>
                            </td>

                            <td data-label={`Price / ${activeLabel}`} className="lpr-col-price">
                              {activePrice !== null ? (
                                <div className="lpr-price-stack">
                                  <span className="prx-price">
                                    {formatLlmPriceInr(activePrice)}
                                    <small>/1M</small>
                                  </span>
                                  <span className="lpr-price-sub">
                                    {oppositeLabel}: {oppositePrice !== null ? `${formatLlmPriceInr(oppositePrice)}/1M` : 'Unavailable'}
                                  </span>
                                </div>
                              ) : (
                                <span className="lpr-price-unavail">Unavailable</span>
                              )}
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr
                              className="prx-detail-row"
                              id={`llm-details-${encodeURIComponent(row.id)}`}
                            >
                              <td colSpan={4}>
                                <div className="prx-detail-panel">
                                  <div className="prx-detail-grid">
                                    <div className="prx-detail-block">
                                      <h3 className="prx-detail-heading">Token Pricing (INR / 1M Tokens)</h3>
                                      <dl className="prx-kv">
                                        <div>
                                          <dt>Input Tokens (1M)</dt>
                                          <dd className={row.inputInrPer1m !== null ? 'prx-kv__mint' : ''}>
                                            {formatLlmPriceInr(row.inputInrPer1m)}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>Output Tokens (1M)</dt>
                                          <dd className={row.outputInrPer1m !== null ? 'prx-kv__mint' : ''}>
                                            {formatLlmPriceInr(row.outputInrPer1m)}
                                          </dd>
                                        </div>
                                        <div>
                                          <dt>Billing Tier</dt>
                                          <dd>
                                            {!row.priced
                                              ? 'Unpriced'
                                              : row.free
                                                ? 'Free (dev & testing)'
                                                : 'Pay-as-you-go'}
                                          </dd>
                                        </div>
                                      </dl>
                                    </div>

                                    <div className="prx-detail-block">
                                      <h3 className="prx-detail-heading">Model Details</h3>
                                      <dl className="prx-kv">
                                        <div>
                                          <dt>Provider</dt>
                                          <dd>{row.providerLabel}</dd>
                                        </div>
                                        <div>
                                          <dt>Endpoint ID</dt>
                                          <dd>{row.id}</dd>
                                        </div>
                                        <div>
                                          <dt>Gateway Status</dt>
                                          <dd>{row.enabled ? 'Active' : 'Provider not configured'}</dd>
                                        </div>
                                        {row.tags.length > 0 && (
                                          <div>
                                            <dt>Capabilities</dt>
                                            <dd>{row.tags.join(', ')}</dd>
                                          </div>
                                        )}
                                      </dl>
                                    </div>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <p className="lpr-note">
            Rates are customer prices in INR per 1 million tokens (commission included) served
            directly from Inferxe&apos;s pricing catalog. Models marked Free use shared,
            rate-limited capacity intended for development and testing. Models without a configured
            rate are shown as Unavailable.
          </p>
        </div>
      </section>
    </div>
  )
}
