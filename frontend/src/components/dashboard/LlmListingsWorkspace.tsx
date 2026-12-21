import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  Eye,
  Info,
  Layers,
  PlugZap,
  RefreshCw,
  Search,
  Settings2,
  Tag,
  X,
} from 'lucide-react'
import type { LlmModelRow } from '../../lib/adminConsoleService'
import {
  fetchLlmProviderHealth,
  type LlmProviderHealthSummary,
} from '../../lib/llmHealthApi'
import {
  formatCompactCount,
  type LlmProviderOperationalState,
  type MergedLlmProviderRow,
  useLlmProviderOverview,
} from './LlmProviderOverviewWorkspace'

type LlmListingStatusFilter =
  | 'all'
  | 'enabled'
  | 'disabled'
  | 'available'
  | 'telemetry_only'

interface EnrichedLlmListing {
  modelRow: LlmModelRow
  providerRow: MergedLlmProviderRow | null
  providerId: string
  providerName: string
  providerState: LlmProviderOperationalState
  providerConnected: boolean
  listingState: 'enabled' | 'disabled' | 'unregistered'
  availabilityLabel: string
  availabilityToneClass: string
}

function formatUsdPrice(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return '—'
  if (amount === 0) return '$0.00'
  return `$${amount.toFixed(2)}`
}

function formatInrCost(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return '—'
  const digits = amount > 0 && amount < 1 ? 4 : 2
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`
}

function providerConnectionLabel(state: LlmProviderOperationalState): string {
  if (state === 'active') return 'Connected'
  if (state === 'failed') return 'Failed Health'
  if (state === 'disabled') return 'Provider Disabled'
  return 'Key Not Configured'
}

function providerConnectionClass(state: LlmProviderOperationalState): string {
  if (state === 'active') return 'mw-status--available'
  if (state === 'failed') return 'mw-status--rejected'
  if (state === 'disabled') return 'mw-status--stopped'
  return 'mw-status--pending'
}

export default function LlmListingsWorkspace() {
  const {
    model,
    loading,
    runningCheck,
    actionFeedback,
    refresh,
    triggerHealthCheck,
  } = useLlmProviderOverview({ enabled: true })

  const [searchQuery, setSearchQuery] = useState('')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<LlmListingStatusFilter>('all')
  const [selectedListing, setSelectedListing] = useState<EnrichedLlmListing | null>(null)
  const [providerProbeDetail, setProviderProbeDetail] = useState<LlmProviderHealthSummary | null>(null)
  const [loadingProbeDetail, setLoadingProbeDetail] = useState(false)

  const noBackendSource = !model.hasTelemetry && !model.hasHealth

  const providerMap = useMemo(() => {
    const map = new Map<string, MergedLlmProviderRow>()
    for (const p of model.providers) {
      map.set(p.providerId.toLowerCase(), p)
    }
    return map
  }, [model.providers])

  const enrichedListings = useMemo<EnrichedLlmListing[]>(() => {
    return model.models.map((m) => {
      const providerId = (m.provider || '').trim().toLowerCase() || 'unknown'
      const providerRow = providerMap.get(providerId) ?? null
      const providerState: LlmProviderOperationalState = providerRow?.operationalState ?? 'unconfigured'
      const providerConnected = providerState === 'active'
      const providerName = providerRow?.displayName || providerId

      const listingState: EnrichedLlmListing['listingState'] =
        m.enabled === true ? 'enabled' : m.enabled === false ? 'disabled' : 'unregistered'

      let availabilityLabel = 'Not Listed'
      let availabilityToneClass = 'mw-status--stopped'
      if (listingState === 'enabled') {
        if (providerState === 'active') {
          availabilityLabel = 'Available'
          availabilityToneClass = 'mw-status--available'
        } else if (providerState === 'failed') {
          availabilityLabel = 'Provider Unhealthy'
          availabilityToneClass = 'mw-status--rejected'
        } else if (providerState === 'disabled') {
          availabilityLabel = 'Provider Disabled'
          availabilityToneClass = 'mw-status--stopped'
        } else {
          availabilityLabel = 'Key Not Configured'
          availabilityToneClass = 'mw-status--pending'
        }
      } else if (listingState === 'disabled') {
        availabilityLabel = 'Disabled in Catalogue'
        availabilityToneClass = 'mw-status--stopped'
      }

      return {
        modelRow: m,
        providerRow,
        providerId,
        providerName,
        providerState,
        providerConnected,
        listingState,
        availabilityLabel,
        availabilityToneClass,
      }
    })
  }, [model.models, providerMap])

  const providerOptions = useMemo(() => {
    const opts = new Map<string, string>()
    for (const item of enrichedListings) {
      opts.set(item.providerId, item.providerName)
    }
    for (const p of model.providers) {
      if (!opts.has(p.providerId)) {
        opts.set(p.providerId, p.displayName)
      }
    }
    return [...opts.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [enrichedListings, model.providers])

  const counts = useMemo(() => {
    const total = enrichedListings.length
    const inCatalog = enrichedListings.filter((x) => x.modelRow.in_catalog).length
    const enabled = enrichedListings.filter((x) => x.listingState === 'enabled').length
    const disabled = enrichedListings.filter((x) => x.listingState === 'disabled').length
    const available = enrichedListings.filter((x) => x.availabilityLabel === 'Available').length
    const telemetryOnly = enrichedListings.filter((x) => !x.modelRow.in_catalog).length
    const freeCount = enrichedListings.filter((x) => x.modelRow.is_free === true).length
    const paidCount = enrichedListings.filter(
      (x) => x.modelRow.is_free === false && x.modelRow.input_usd_per_1m !== null,
    ).length
    return {
      total,
      inCatalog,
      enabled,
      disabled,
      available,
      telemetryOnly,
      freeCount,
      paidCount,
    }
  }, [enrichedListings])

  const filteredListings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return enrichedListings.filter((item) => {
      if (providerFilter !== 'all' && item.providerId !== providerFilter) return false
      if (statusFilter === 'enabled' && item.listingState !== 'enabled') return false
      if (statusFilter === 'disabled' && item.listingState !== 'disabled') return false
      if (statusFilter === 'available' && item.availabilityLabel !== 'Available') return false
      if (statusFilter === 'telemetry_only' && item.modelRow.in_catalog) return false

      if (!q) return true
      const m = item.modelRow
      return (
        m.id.toLowerCase().includes(q) ||
        (m.model || '').toLowerCase().includes(q) ||
        item.providerName.toLowerCase().includes(q) ||
        item.providerId.toLowerCase().includes(q) ||
        m.tags.some((t) => t.toLowerCase().includes(q))
      )
    })
  }, [enrichedListings, providerFilter, searchQuery, statusFilter])

  const openListingDetails = async (item: EnrichedLlmListing) => {
    setSelectedListing(item)
    setProviderProbeDetail(null)
    setLoadingProbeDetail(true)
    try {
      const detail = await fetchLlmProviderHealth(item.providerId)
      setProviderProbeDetail(detail)
    } catch {
      setProviderProbeDetail(null)
    } finally {
      setLoadingProbeDetail(false)
    }
  }

  return (
    <div className="mw-provider-tab-panel" role="tabpanel" aria-label="LLM Listings Workspace">
      <div className="mw-toolbar">
        <div>
          <h2>LLM Model Listings</h2>
          <p>
            Inspect external LLM catalogue entries, USD token pricing, capability tags, provider connectivity, and marketplace availability.
          </p>
        </div>
        <div className="mw-llm-toolbar-actions">
          <button
            type="button"
            className="mw-secondary"
            disabled={loading || runningCheck}
            onClick={refresh}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
            <span>{loading ? 'Refreshing...' : 'Refresh Models'}</span>
          </button>
          <button
            type="button"
            className="dash-btn-primary mw-primary"
            disabled={runningCheck}
            onClick={() => void triggerHealthCheck()}
            style={{ padding: '10px 16px', fontSize: '0.84rem', display: 'inline-flex', alignItems: 'center', gap: 8 }}
          >
            <Activity size={15} />
            <span>{runningCheck ? 'Checking Providers...' : 'Refresh Provider Health'}</span>
          </button>
          <Link
            className="mw-secondary mw-workspace-cta"
            to="/dashboard/provider?tab=llm"
          >
            <Settings2 size={15} />
            <span>LLM Providers</span>
          </Link>
        </div>
      </div>

      {actionFeedback && (
        <div
          role={actionFeedback.tone === 'error' ? 'alert' : 'status'}
          className={`dash-pwd-alert ${actionFeedback.tone === 'error' ? 'dash-pwd-alert--error' : 'dash-pwd-alert--success'}`}
        >
          {actionFeedback.tone === 'error' ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
          <span>{actionFeedback.message}</span>
        </div>
      )}

      <div className="mw-info-box" role="status" aria-label="LLM catalogue write support status">
        <Info size={16} />
        <span>
          <strong>Read-only backend catalogue:</strong> Creating new LLM listings, toggling <code>llm_model_endpoints.enabled</code>, or editing USD token pricing requires backend admin write endpoints (not yet implemented). Refreshing live catalogue state and inspecting provider health remain active.
        </span>
      </div>

      {/* ── Top 4 Summary KPI Cards ── */}
      <div className="mw-stat-grid">
        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Catalogue Listings</span>
            <span className="mw-icon-box"><Layers /></span>
          </div>
          <strong>{loading ? '…' : model.hasTelemetry ? counts.inCatalog : '—'}</strong>
          <small>
            {loading
              ? 'Loading catalogue...'
              : model.hasTelemetry
                ? `${counts.total} total (${counts.telemetryOnly} telemetry-only)`
                : 'Catalogue unavailable'}
          </small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Enabled for Marketplace</span>
            <span className="mw-icon-box"><Bot /></span>
          </div>
          <strong>{loading ? '…' : model.hasTelemetry ? counts.enabled : '—'}</strong>
          <small>
            {loading
              ? 'Checking enabled offers...'
              : model.hasTelemetry
                ? `${counts.available} live with connected provider · ${counts.disabled} disabled`
                : 'Status unavailable'}
          </small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Connected Providers</span>
            <span className="mw-icon-box"><PlugZap /></span>
          </div>
          <strong>{loading ? '…' : model.activeCount !== null ? model.activeCount : '—'}</strong>
          <small>
            {loading
              ? 'Checking provider status...'
              : model.configuredCount !== null
                ? `${model.configuredCount} configured · ${model.failedHealthCount} failed health`
                : 'Provider registry unavailable'}
          </small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Token Pricing Breakdown</span>
            <span className="mw-icon-box"><Tag /></span>
          </div>
          <strong>{loading ? '…' : model.hasTelemetry ? `${counts.paidCount} Paid` : '—'}</strong>
          <small>
            {loading
              ? 'Loading pricing...'
              : model.hasTelemetry
                ? `${counts.freeCount} free-tier offers (USD / 1M tokens)`
                : 'Pricing unavailable'}
          </small>
        </div>
      </div>

      {/* ── LLM Model Catalogue Table & Filters ── */}
      <div className="mw-panel" aria-label="LLM Model Catalogue">
        <div className="mw-toolbar mw-provider-page-header" style={{ padding: '16px 18px 0' }}>
          <div>
            <div className="mw-provider-title-row">
              <h3 style={{ margin: 0 }}>LLM Model Catalogue</h3>
              <span className="mw-provider-total-pill" aria-label="Filtered LLM listings count">
                {filteredListings.length} Shown
              </span>
            </div>
            <p style={{ margin: '4px 0 0', color: 'var(--ink-3)', fontSize: '0.78rem' }}>
              Token-billed endpoints from <code>llm_model_endpoints</code> with live provider connectivity and 24h usage.
            </p>
          </div>
          <div className="mw-provider-header-actions">
            <div className="mw-search mw-provider-header-search">
              <Search size={15} />
              <input
                aria-label="Search LLM listings"
                placeholder="Search model, provider, or tag..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <select
              aria-label="Filter by LLM provider"
              className="mw-select"
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value)}
            >
              <option value="all">All Providers ({providerOptions.length})</option>
              {providerOptions.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="mw-provider-filter-row mw-provider-filter-row--top">
          {(
            [
              { key: 'all', label: `All (${counts.total})` },
              { key: 'available', label: `Available (${counts.available})` },
              { key: 'enabled', label: `Enabled (${counts.enabled})` },
              { key: 'disabled', label: `Disabled (${counts.disabled})` },
              { key: 'telemetry_only', label: `Not Listed (${counts.telemetryOnly})` },
            ] as Array<{ key: LlmListingStatusFilter; label: string }>
          ).map((f) => (
            <button
              key={f.key}
              type="button"
              className={`mw-filter-pill ${statusFilter === f.key ? 'is-active' : ''}`}
              onClick={() => setStatusFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="mw-empty">
            <RefreshCw size={24} className="mw-muted" style={{ animation: 'spin 1s linear infinite' }} />
            <h3>Loading LLM model listings...</h3>
            <p>Fetching model catalogue entries, USD token prices, and provider connection status.</p>
          </div>
        ) : noBackendSource || !model.hasTelemetry ? (
          <div className="mw-empty">
            <AlertCircle size={26} style={{ color: '#f87171' }} />
            <h3>LLM Catalogue Unavailable</h3>
            <p>
              The Admin Console LLM endpoint could not be reached. Verify backend services and retry.
            </p>
            <button type="button" className="mw-secondary" onClick={refresh}>
              Retry
            </button>
          </div>
        ) : filteredListings.length === 0 ? (
          <div className="mw-empty">
            <Bot size={26} className="mw-muted" />
            <h3>{counts.total === 0 ? 'No LLM Listings Found' : 'No Matching LLM Listings'}</h3>
            <p>
              {counts.total === 0
                ? 'No models are currently registered in llm_model_endpoints or observed in recent telemetry.'
                : 'No LLM model listings match the selected provider, status, or search filter.'}
            </p>
            {counts.total > 0 && (
              <button
                type="button"
                className="mw-secondary"
                onClick={() => {
                  setSearchQuery('')
                  setProviderFilter('all')
                  setStatusFilter('all')
                }}
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="mw-table-wrap">
            <table className="mw-table">
              <thead>
                <tr>
                  <th>Model Name &amp; ID</th>
                  <th>Provider &amp; Connection</th>
                  <th>Type / Capabilities</th>
                  <th>Context</th>
                  <th>Input / Output Price (1M)</th>
                  <th>Availability</th>
                  <th>Listing Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredListings.map((item) => {
                  const m = item.modelRow
                  const priceLabel =
                    m.is_free === true
                      ? 'Free Tier ($0.00 / $0.00)'
                      : m.input_usd_per_1m !== null || m.output_usd_per_1m !== null
                        ? `${formatUsdPrice(m.input_usd_per_1m)} in / ${formatUsdPrice(m.output_usd_per_1m)} out`
                        : 'Not priced'

                  return (
                    <tr
                      key={m.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() => void openListingDetails(item)}
                    >
                      <td>
                        <strong>{m.model || m.id}</strong>
                        <small className="dash-mono">{m.id}</small>
                      </td>
                      <td>
                        <div className="mw-llm-state-cell">
                          <strong>{item.providerName}</strong>
                          <span className={`mw-status ${providerConnectionClass(item.providerState)}`}>
                            {providerConnectionLabel(item.providerState)}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div className="mw-llm-state-cell">
                          {m.tags.length > 0 ? (
                            m.tags.map((tag) => (
                              <span key={tag} className="mw-status mw-status--stopped">
                                {tag}
                              </span>
                            ))
                          ) : (
                            <span className="mw-muted">Chat / General</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <span className="mw-muted" title="Context length is not stored on llm_model_endpoints">
                          Not exposed
                        </span>
                      </td>
                      <td>
                        <strong>{priceLabel}</strong>
                        <small>{m.in_catalog ? 'USD / 1M tokens' : 'Observed only'}</small>
                      </td>
                      <td>
                        <span className={`mw-status ${item.availabilityToneClass}`}>
                          {item.availabilityLabel}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`mw-status ${
                            item.listingState === 'enabled'
                              ? 'mw-status--available'
                              : item.listingState === 'disabled'
                                ? 'mw-status--stopped'
                                : 'mw-status--pending'
                          }`}
                        >
                          {item.listingState === 'enabled'
                            ? 'Enabled'
                            : item.listingState === 'disabled'
                              ? 'Disabled'
                              : 'Not Listed'}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div className="mw-actions" style={{ justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              void openListingDetails(item)
                            }}
                          >
                            <Eye size={13} />
                            <span>View Details</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── LLM Model Details Modal ── */}
      {selectedListing && (
        <div
          className="mw-modal-backdrop mw-provider-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="LLM Model Details"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedListing(null)
          }}
        >
          <div className="mw-modal mw-provider-modal">
            <div className="mw-provider-modal-head">
              <div className="mw-provider-modal-identity">
                <span className="mw-provider-avatar mw-provider-avatar--lg" aria-hidden="true">
                  AI
                </span>
                <div className="mw-provider-modal-titles">
                  <h3>{selectedListing.modelRow.model || selectedListing.modelRow.id}</h3>
                  <div className="mw-provider-modal-meta">
                    <span className="mw-key-cell">{selectedListing.modelRow.id}</span>
                    <span className={`mw-status ${providerConnectionClass(selectedListing.providerState)}`}>
                      Provider: {providerConnectionLabel(selectedListing.providerState)}
                    </span>
                    <span className={`mw-status ${selectedListing.availabilityToneClass}`}>
                      Marketplace: {selectedListing.availabilityLabel}
                    </span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="mw-icon-btn"
                aria-label="Close model details"
                onClick={() => setSelectedListing(null)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="mw-provider-modal-body">
              <div className="mw-two-col">
                <div className="mw-panel">
                  <div className="mw-panel-head">
                    <h3>Catalogue Metadata &amp; Pricing</h3>
                    <span className="mw-status mw-status--stopped">
                      {selectedListing.modelRow.in_catalog ? 'In Catalogue' : 'Telemetry Only'}
                    </span>
                  </div>
                  <div className="mw-provider-modal-kv">
                    <div>
                      <small className="mw-muted">Provider</small>
                      <strong>{selectedListing.providerName} ({selectedListing.providerId})</strong>
                    </div>
                    <div>
                      <small className="mw-muted">Listing Status</small>
                      <strong>
                        {selectedListing.listingState === 'enabled'
                          ? 'Enabled in Catalogue'
                          : selectedListing.listingState === 'disabled'
                            ? 'Disabled in Catalogue'
                            : 'Not registered in llm_model_endpoints'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Input Price (per 1M tokens)</small>
                      <strong>
                        {selectedListing.modelRow.is_free === true
                          ? 'Free ($0.00)'
                          : formatUsdPrice(selectedListing.modelRow.input_usd_per_1m)}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Output Price (per 1M tokens)</small>
                      <strong>
                        {selectedListing.modelRow.is_free === true
                          ? 'Free ($0.00)'
                          : formatUsdPrice(selectedListing.modelRow.output_usd_per_1m)}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Capabilities / Tags</small>
                      <strong>
                        {selectedListing.modelRow.tags.length > 0
                          ? selectedListing.modelRow.tags.join(', ')
                          : 'Not specified (chat default)'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Context Window</small>
                      <strong>Not exposed by catalogue API</strong>
                    </div>
                  </div>
                </div>

                <div className="mw-panel">
                  <div className="mw-panel-head">
                    <h3>Provider Health &amp; 24h Usage</h3>
                    {providerProbeDetail && (
                      <span className={`mw-status ${providerConnectionClass(selectedListing.providerState)}`}>
                        Probe: {providerProbeDetail.status}
                      </span>
                    )}
                  </div>
                  <div className="mw-provider-modal-kv">
                    <div>
                      <small className="mw-muted">24h Requests</small>
                      <strong>{selectedListing.modelRow.requests.toLocaleString('en-IN')}</strong>
                    </div>
                    <div>
                      <small className="mw-muted">Success Rate &amp; Avg Latency</small>
                      <strong>
                        {selectedListing.modelRow.success_rate_pct !== null
                          ? `${selectedListing.modelRow.success_rate_pct}%`
                          : '—'}{' '}
                        ·{' '}
                        {selectedListing.modelRow.avg_latency_ms !== null
                          ? `${selectedListing.modelRow.avg_latency_ms} ms`
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">24h Tokens &amp; Billed Cost</small>
                      <strong>
                        {formatCompactCount(selectedListing.modelRow.total_tokens)} ·{' '}
                        {formatInrCost(selectedListing.modelRow.total_cost)}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Provider Probe Latency</small>
                      <strong>
                        {loadingProbeDetail
                          ? 'Checking...'
                          : providerProbeDetail?.latency_ms != null
                            ? `${Math.round(providerProbeDetail.latency_ms)} ms`
                            : 'Not available'}
                      </strong>
                    </div>
                  </div>
                </div>
              </div>

              <div className="mw-info-box">
                <AlertCircle size={16} />
                <span>
                  Enabling/disabling listings and editing USD pricing or tags are not yet exposed by the backend. Add admin API routes (<code>POST /api/admin/llm-listings</code>, <code>PATCH /api/admin/llm-listings/:id</code>) to enable persistent catalogue edits.
                </span>
              </div>
            </div>

            <div className="mw-modal-foot">
              <Link className="mw-secondary mw-workspace-cta" to="/dashboard/provider?tab=llm">
                <Settings2 size={14} />
                <span>Inspect Provider Overview</span>
              </Link>
              <button
                type="button"
                className="dash-btn-primary mw-primary"
                disabled={runningCheck}
                onClick={() => void triggerHealthCheck()}
              >
                {runningCheck ? 'Checking...' : 'Refresh Provider Health'}
              </button>
              <button
                type="button"
                className="mw-secondary"
                onClick={() => setSelectedListing(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
