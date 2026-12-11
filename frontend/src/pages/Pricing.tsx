import {
  AlertCircle,
  ArrowDownUp,
  ChevronDown,
  Cpu,
  Search,
  X,
} from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { CurrencySelector } from '../components/widgets/CurrencySelector'
import { getSession, isAdminPortalRole } from '../lib/authStore'
import {
  convertFromInr,
  formatInrAs,
  formatMoney,
  usePreferredCurrency,
  type CurrencyCode,
} from '../lib/currency'
import { usePageMeta } from '../lib/hooks'
import {
  fetchPricingCatalog,
  filterPricingRows,
  formatHourlyInr,
  sortPricingRows,
  type PricingGpuRow,
  type PricingSort,
} from '../lib/pricingCatalog'

function formatHourlyRate(amountInr: number | null, currency: CurrencyCode): string {
  if (amountInr === null || !Number.isFinite(amountInr)) return '—'
  if (currency === 'INR') return formatHourlyInr(amountInr)
  return `${formatMoney(convertFromInr(amountInr, currency), currency)}/hr`
}

function splitHourlyPrice(amountInr: number | null, currency: CurrencyCode): { main: string; unit: string } {
  const formatted = formatHourlyRate(amountInr, currency)
  if (formatted === '—') return { main: '—', unit: '' }
  return { main: formatted.slice(0, -3), unit: '/hr' }
}

export default function Pricing() {
  usePageMeta(
    'GPU Pricing',
    'Explore high-performance GPUs, compare provider rates, and find the right compute for your AI workloads — all in one marketplace.',
  )

  const navigate = useNavigate()
  const [currency] = usePreferredCurrency()

  const [rows, setRows] = useState<PricingGpuRow[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<PricingSort>('price-asc')
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})

  const loadCatalog = useCallback(async (signal?: AbortSignal) => {
    setStatus('loading')
    setErrorMsg(null)
    try {
      const data = await fetchPricingCatalog(signal)
      setRows(data)
      setStatus('ready')
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load GPU pricing.')
      setStatus('error')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadCatalog(controller.signal)
    return () => controller.abort()
  }, [loadCatalog])

  const filteredRows = useMemo(
    () =>
      sortPricingRows(
        filterPricingRows(rows, {
          query,
          manufacturer: 'all',
          vram: 'all',
          provider: 'all',
          availability: 'all',
        }),
        sort,
      ),
    [rows, query, sort],
  )

  const availableCount = useMemo(
    () => rows.filter((r) => r.availabilityStatus !== 'unavailable').length,
    [rows],
  )

  const hasSearchQuery = Boolean(query.trim())

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))
  }

  const togglePriceSort = () => {
    setSort((prev) => (prev === 'price-asc' ? 'price-desc' : 'price-asc'))
  }

  const handleDeploy = (row: PricingGpuRow) => {
    if (row.availabilityStatus === 'unavailable') return
    const session = getSession()
    if (session && !isAdminPortalRole(session.user.role)) {
      navigate(`/dashboard/app/deployments?gpu=${encodeURIComponent(row.deployGpuId)}`)
      return
    }
    navigate('/login')
  }

  const handleLaunch = () => {
    const session = getSession()
    if (session && !isAdminPortalRole(session.user.role)) {
      navigate('/dashboard/app/deployments')
      return
    }
    navigate('/login')
  }

  return (
    <div className="prx-page">
      {/* Compact Centered Pricing Hero */}
      <section className="prx-hero">
        <div className="container prx-hero__inner">
          <span className="prx-hero__label">GPU PRICING</span>
          <h1 className="prx-hero__title">Find Your GPU. Know Your Price.</h1>
          <p className="prx-hero__lead">
            Explore high-performance GPUs, compare provider rates, and find the right compute for
            your AI workloads — all in one marketplace.
          </p>
          <div className="prx-hero__actions">
            <button
              type="button"
              className="prx-hero__btn prx-hero__btn--primary"
              onClick={handleLaunch}
            >
              <span className="prx-hero__btn-dot" aria-hidden="true" />
              <span>Launch a GPU</span>
            </button>
            <a href="#rates" className="prx-hero__btn prx-hero__btn--ghost">
              See live rates
            </a>
          </div>
        </div>
      </section>

      {/* Live GPU Pricing Catalog */}
      <section className="prx-catalog" id="rates" aria-label="GPU pricing catalog">
        <div className="container prx-catalog__container">
          {/* Clean GPU.ai-style header row: Title + live count on left, search on right */}
          <div className="prx-head">
            <div className="prx-head__left">
              <h2 className="prx-head__title">Live platform rates</h2>
              <div className="prx-count" aria-live="polite">
                <span className="prx-count__dot" aria-hidden="true" />
                {status === 'loading' ? (
                  <span>Loading configurations…</span>
                ) : status === 'error' ? (
                  <span>Catalog unavailable</span>
                ) : (
                  <span>
                    {availableCount}{' '}
                    {availableCount === 1 ? 'GPU configuration' : 'GPU configurations'} available
                    {hasSearchQuery ? ` (${filteredRows.length} shown)` : ''}
                  </span>
                )}
              </div>
            </div>

            <div className="prx-head__right" style={{ flexWrap: 'wrap' }}>
              <CurrencySelector compact label="Pricing currency" />
              <div className="prx-search">
                <Search size={14} className="prx-search__icon" aria-hidden="true" />
                <input
                  type="search"
                  className="prx-search__input"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="search: h100, l40s, a100..."
                  aria-label="Search GPUs by model name"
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

          {/* Table Frame */}
          <div className="prx-table-shell">
            {status === 'loading' ? (
              <div className="prx-state" role="status" aria-label="Loading GPU pricing">
                <div className="prx-skeleton-list">
                  {Array.from({ length: 6 }, (_, idx) => (
                    <div className="prx-skeleton-row" key={idx}>
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                      <span className="prx-skel" />
                      <span className="prx-skel prx-skel--btn" />
                    </div>
                  ))}
                </div>
              </div>
            ) : status === 'error' ? (
              <div className="prx-state prx-state--message" role="alert">
                <span className="prx-state__icon prx-state__icon--err">
                  <AlertCircle size={20} aria-hidden="true" />
                </span>
                <h2>Unable to load live GPU pricing</h2>
                <p>{errorMsg || 'The pricing catalog service did not respond.'}</p>
                <button type="button" className="prx-deploy-btn" onClick={() => void loadCatalog()}>
                  Try again
                </button>
              </div>
            ) : rows.length === 0 ? (
              <div className="prx-state prx-state--message">
                <span className="prx-state__icon">
                  <Cpu size={20} aria-hidden="true" />
                </span>
                <h2>No GPU configurations listed</h2>
                <p>Providers have not published active GPU pricing configurations right now.</p>
                <button type="button" className="prx-clear-btn" onClick={() => void loadCatalog()}>
                  Refresh catalog
                </button>
              </div>
            ) : filteredRows.length === 0 ? (
              <div className="prx-state prx-state--message">
                <span className="prx-state__icon">
                  <Search size={20} aria-hidden="true" />
                </span>
                <h2>No matching GPU configurations</h2>
                <p>No configurations match &ldquo;{query.trim()}&rdquo;.</p>
                <button type="button" className="prx-deploy-btn" onClick={() => setQuery('')}>
                  Clear search
                </button>
              </div>
            ) : (
              <div className="prx-table-scroll">
                <table className="prx-table">
                  <thead>
                    <tr>
                      <th scope="col">GPU</th>
                      <th scope="col">VRAM</th>
                      <th scope="col">Region</th>
                      <th scope="col">Availability</th>
                      <th scope="col" className="prx-th--price">
                        <button
                          type="button"
                          className="prx-sort-header"
                          onClick={togglePriceSort}
                          aria-label={`Sort by hourly price (${sort === 'price-asc' ? 'lowest first' : 'highest first'})`}
                        >
                          <span>Price / GPU</span>
                          <ArrowDownUp size={11} aria-hidden="true" />
                        </button>
                      </th>
                      <th scope="col" className="prx-th--action">
                        <span className="sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((row) => {
                      const isExpanded = Boolean(expandedIds[row.id])
                      const isUnavailable = row.availabilityStatus === 'unavailable'
                      const priceParts = splitHourlyPrice(row.hourlyPriceInr, currency)

                      return (
                        <Fragment key={row.id}>
                          <tr
                            className={`prx-row ${isExpanded ? 'is-expanded' : ''}`}
                            onClick={() => toggleExpand(row.id)}
                          >
                            <td data-label="GPU" className="prx-cell-gpu">
                              <button
                                type="button"
                                className="prx-expand-trigger"
                                aria-expanded={isExpanded}
                                aria-controls={`gpu-details-${row.id}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleExpand(row.id)
                                }}
                              >
                                <span
                                  className={`prx-gpu-dot prx-gpu-dot--${row.availabilityStatus}`}
                                  aria-hidden="true"
                                />
                                <strong className="prx-gpu-name">{row.gpuName}</strong>
                                <ChevronDown
                                  size={14}
                                  className={`prx-chevron ${isExpanded ? 'is-open' : ''}`}
                                  aria-hidden="true"
                                />
                              </button>
                            </td>

                            <td data-label="VRAM" className="prx-cell-muted">
                              <span className="prx-mono-val">
                                {row.vramGb !== null ? `${row.vramGb} GB` : '—'}
                              </span>
                            </td>

                            <td data-label="Region" className="prx-cell-muted">
                              <span>{row.region || '—'}</span>
                            </td>

                            <td data-label="Availability">
                              <span className={`prx-avail prx-avail--${row.availabilityStatus}`}>
                                {row.availabilityLabel}
                              </span>
                            </td>

                            <td data-label="Price / GPU" className="prx-cell-price">
                              <span className="prx-price">
                                {priceParts.main}
                                {priceParts.unit && <small>{priceParts.unit}</small>}
                              </span>
                            </td>

                            <td data-label="Action" className="prx-cell-action">
                              <button
                                type="button"
                                className="prx-deploy-btn"
                                disabled={isUnavailable}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleDeploy(row)
                                }}
                                aria-label={`Deploy ${row.gpuName} on ${row.providerName}`}
                              >
                                {isUnavailable ? 'Unavailable' : 'Deploy'}
                              </button>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="prx-detail-row" id={`gpu-details-${row.id}`}>
                              <td colSpan={6}>
                                <div className="prx-detail-panel">
                                  <div className="prx-detail-grid">
                                    <div className="prx-detail-block">
                                      <h3 className="prx-detail-heading">Hardware Specifications</h3>
                                      <dl className="prx-kv">
                                        {row.manufacturer && (
                                          <div>
                                            <dt>Manufacturer</dt>
                                            <dd>{row.manufacturer}</dd>
                                          </div>
                                        )}
                                        {row.architecture && (
                                          <div>
                                            <dt>Architecture</dt>
                                            <dd>{row.architecture}</dd>
                                          </div>
                                        )}
                                        {row.vramGb !== null && (
                                          <div>
                                            <dt>VRAM Capacity</dt>
                                            <dd>{row.vramGb} GB</dd>
                                          </div>
                                        )}
                                        {row.memoryType && (
                                          <div>
                                            <dt>Memory Type</dt>
                                            <dd>{row.memoryType}</dd>
                                          </div>
                                        )}
                                        {row.memoryBandwidthGbps !== null && (
                                          <div>
                                            <dt>Memory Bandwidth</dt>
                                            <dd>{row.memoryBandwidthGbps.toLocaleString('en-IN')} GB/s</dd>
                                          </div>
                                        )}
                                        {row.fp16Tflops !== null && (
                                          <div>
                                            <dt>FP16 Tensor</dt>
                                            <dd>{row.fp16Tflops.toLocaleString('en-IN')} TFLOPS</dd>
                                          </div>
                                        )}
                                        {row.fp8Tflops !== null && (
                                          <div>
                                            <dt>FP8 Tensor</dt>
                                            <dd>{row.fp8Tflops.toLocaleString('en-IN')} TFLOPS</dd>
                                          </div>
                                        )}
                                        {row.formFactor && (
                                          <div>
                                            <dt>Form Factor</dt>
                                            <dd>{row.formFactor}</dd>
                                          </div>
                                        )}
                                        {row.vcpu !== null && (
                                          <div>
                                            <dt>Host vCPU</dt>
                                            <dd>{row.vcpu} vCPUs</dd>
                                          </div>
                                        )}
                                        {row.systemRamGb !== null && (
                                          <div>
                                            <dt>System RAM</dt>
                                            <dd>{row.systemRamGb} GB</dd>
                                          </div>
                                        )}
                                      </dl>
                                    </div>

                                    <div className="prx-detail-block">
                                      <h3 className="prx-detail-heading">Pricing & Provisioning</h3>
                                      <dl className="prx-kv">
                                        <div>
                                          <dt>Provider</dt>
                                          <dd>{row.providerName}</dd>
                                        </div>
                                        <div>
                                          <dt>On-Demand Rate</dt>
                                          <dd className="prx-kv__mint">{formatHourlyRate(row.hourlyPriceInr, currency)}</dd>
                                        </div>
                                        {row.spotHourlyInr !== null && (
                                          <div>
                                            <dt>Spot Rate</dt>
                                            <dd>{formatHourlyRate(row.spotHourlyInr, currency)}</dd>
                                          </div>
                                        )}
                                        {row.hourlyPriceUsd !== null && (
                                          <div>
                                            <dt>USD Equivalent</dt>
                                            <dd>${row.hourlyPriceUsd.toFixed(2)}/hr</dd>
                                          </div>
                                        )}
                                        {row.listRateInrHr !== null && (
                                          <div>
                                            <dt>Marketplace Reference</dt>
                                            <dd>{formatHourlyRate(row.listRateInrHr, currency)}</dd>
                                          </div>
                                        )}
                                        {row.billingUnit && (
                                          <div>
                                            <dt>Billing Granularity</dt>
                                            <dd>{row.billingUnit}</dd>
                                          </div>
                                        )}
                                        {row.storageInrPerGbMonth !== null && (
                                          <div>
                                            <dt>Storage Rate</dt>
                                            <dd>{formatInrAs(row.storageInrPerGbMonth, currency)}/GB-mo</dd>
                                          </div>
                                        )}
                                        {row.sovereignIndiaHosted !== null && (
                                          <div>
                                            <dt>Hosting</dt>
                                            <dd>{row.sovereignIndiaHosted ? 'Sovereign India' : 'Regional'}</dd>
                                          </div>
                                        )}
                                        {row.supportsNotebooks !== null && (
                                          <div>
                                            <dt>Notebooks</dt>
                                            <dd>{row.supportsNotebooks ? 'Supported' : 'Model serving'}</dd>
                                          </div>
                                        )}
                                        {row.priceSource && (
                                          <div>
                                            <dt>Rate Source</dt>
                                            <dd>{row.priceSource}</dd>
                                          </div>
                                        )}
                                      </dl>
                                    </div>
                                  </div>

                                  {row.recommendedWorkloads && (
                                    <div className="prx-detail-workloads">
                                      <span className="prx-detail-heading">Recommended Workloads</span>
                                      <p>{row.recommendedWorkloads}</p>
                                    </div>
                                  )}

                                  {row.benchmarks.length > 0 && (
                                    <div className="prx-detail-bench">
                                      <span className="prx-detail-heading">Measured Inference Benchmarks</span>
                                      <div className="prx-bench-list">
                                        {row.benchmarks.slice(0, 3).map((bm, i) => (
                                          <div className="prx-bench-item" key={`${bm.modelId}-${i}`}>
                                            <strong>{bm.modelId}</strong>
                                            <span>
                                              {[
                                                bm.servingEngine,
                                                bm.throughputTokensPerSec !== null
                                                  ? `${bm.throughputTokensPerSec.toFixed(0)} tok/s`
                                                  : null,
                                                bm.ttftMs !== null ? `${bm.ttftMs.toFixed(0)}ms TTFT` : null,
                                                bm.costPer1mTokensInr !== null
                                                  ? `${formatInrAs(bm.costPer1mTokensInr, currency)}/1M tok`
                                                  : null,
                                              ]
                                                .filter(Boolean)
                                                .join(' · ')}
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  )}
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
        </div>
      </section>
    </div>
  )
}
