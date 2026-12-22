import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  Eye,
  Layers,
  Pencil,
  PlugZap,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings2,
  Tag,
  X,
} from 'lucide-react'
import type { LlmModelRow } from '../../lib/adminConsoleService'
import {
  createAdminLlmListing,
  disableAdminLlmListing,
  listAdminLlmListings,
  updateAdminLlmListing,
  type AdminLlmListing,
  type CreateLlmListingInput,
  type UpdateLlmListingInput,
} from '../../lib/adminLlmListingsService'
import {
  fetchLlmProviderHealth,
  type LlmProviderHealthSummary,
} from '../../lib/llmHealthApi'
import LlmListingFormDialog from './LlmListingFormDialog'
import {
  formatCompactCount,
  LlmTimeRangeSelector,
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
  if (state === 'healthy') return 'Healthy'
  if (state === 'configured') return 'Configured (Not Checked)'
  if (state === 'failed') return 'Unhealthy'
  if (state === 'disabled') return 'Provider Disabled'
  if (state === 'mock') return 'Mock Only'
  return 'Not Configured'
}

function providerConnectionClass(state: LlmProviderOperationalState): string {
  if (state === 'healthy') return 'mw-status--available'
  if (state === 'configured') return 'mw-status--pending'
  if (state === 'failed') return 'mw-status--rejected'
  if (state === 'mock') return 'mw-status--pending'
  if (state === 'disabled') return 'mw-status--stopped'
  return 'mw-status--pending'
}

export default function LlmListingsWorkspace() {
  const {
    model,
    timeRange,
    setTimeRange,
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
  const [catalogRows, setCatalogRows] = useState<AdminLlmListing[]>([])
  const [tagsSupported, setTagsSupported] = useState(false)
  const [catalogSyncNonce, setCatalogSyncNonce] = useState(0)
  const [crudFeedback, setCrudFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null)
  const [formDialog, setFormDialog] = useState<{ mode: 'create' | 'edit'; listing: AdminLlmListing | null } | null>(null)
  const [savingCrud, setSavingCrud] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [disableTarget, setDisableTarget] = useState<EnrichedLlmListing | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)

  const loadCatalogRows = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await listAdminLlmListings(signal)
      setCatalogRows(res.listings)
      const missingTags = res.warnings.some((w) => w.toLowerCase().includes('tags'))
      setTagsSupported(!missingTags && res.listings.some((r) => Array.isArray(r.tags)))
    } catch {
      // Leave existing catalogue fallback from /console/llm intact when endpoint is unreachable in read-only tests.
    }
  }, [])

  useEffect(() => {
    const ctrl = new AbortController()
    void loadCatalogRows(ctrl.signal)
    return () => ctrl.abort()
  }, [catalogSyncNonce, loadCatalogRows])

  // Lock background page scroll while Details or Disable Confirmation modals are open.
  useEffect(() => {
    if (!selectedListing && !disableTarget) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [selectedListing, disableTarget])

  const catalogById = useMemo(() => {
    const map = new Map<string, AdminLlmListing>()
    for (const row of catalogRows) map.set(row.id, row)
    return map
  }, [catalogRows])

  const existingCatalogIds = useMemo(() => {
    const ids = new Set<string>()
    for (const row of catalogRows) ids.add(row.id)
    for (const m of model.models) {
      if (m.in_catalog) ids.add(m.id)
    }
    return [...ids]
  }, [catalogRows, model.models])

  const toEditableListing = useCallback((item: EnrichedLlmListing): AdminLlmListing => {
    const fromApi = catalogById.get(item.modelRow.id)
    if (fromApi) return fromApi
    const m = item.modelRow
    return {
      id: m.id,
      provider: item.providerId,
      model: m.model === m.id ? null : m.model,
      input_usd_per_1m: m.input_usd_per_1m,
      output_usd_per_1m: m.output_usd_per_1m,
      commission_pct: m.commission_pct ?? null,
      is_free: m.is_free === true,
      enabled: m.enabled !== false,
      source_url: m.source_url ?? null,
      tags: tagsSupported && Array.isArray(m.tags) ? m.tags : null,
      updated_at: m.updated_at ?? null,
    }
  }, [catalogById, tagsSupported])

  const refreshAll = useCallback(() => {
    refresh()
    setCatalogSyncNonce((n) => n + 1)
  }, [refresh])

  const handleCreateListing = useCallback(async (input: CreateLlmListingInput) => {
    setSavingCrud(true)
    setFormError(null)
    setCrudFeedback(null)
    try {
      const res = await createAdminLlmListing(input)
      setFormDialog(null)
      setCrudFeedback({
        tone: 'success',
        message: `Created LLM listing "${res.listing.id}".${res.warnings.length ? ` ${res.warnings.join(' ')}` : ''}`,
      })
      refreshAll()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create LLM listing.')
    } finally {
      setSavingCrud(false)
    }
  }, [refreshAll])

  const handleUpdateListing = useCallback(async (input: UpdateLlmListingInput) => {
    setSavingCrud(true)
    setFormError(null)
    setCrudFeedback(null)
    try {
      const res = await updateAdminLlmListing(input)
      setFormDialog(null)
      setSelectedListing(null)
      setCrudFeedback({
        tone: 'success',
        message: `Updated LLM listing "${res.listing.id}".${res.warnings.length ? ` ${res.warnings.join(' ')}` : ''}`,
      })
      refreshAll()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to update LLM listing.')
    } finally {
      setSavingCrud(false)
    }
  }, [refreshAll])

  const handleEnableListing = useCallback(async (item: EnrichedLlmListing) => {
    setTogglingId(item.modelRow.id)
    setCrudFeedback(null)
    try {
      const res = await updateAdminLlmListing({ id: item.modelRow.id, enabled: true })
      setSelectedListing(null)
      setCrudFeedback({ tone: 'success', message: `Enabled LLM listing "${res.listing.id}".` })
      refreshAll()
    } catch (err) {
      setCrudFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Unable to enable LLM listing.',
      })
    } finally {
      setTogglingId(null)
    }
  }, [refreshAll])

  const handleConfirmDisable = useCallback(async () => {
    if (!disableTarget) return
    setTogglingId(disableTarget.modelRow.id)
    setCrudFeedback(null)
    try {
      const res = await disableAdminLlmListing(disableTarget.modelRow.id)
      setDisableTarget(null)
      setSelectedListing(null)
      setCrudFeedback({ tone: 'success', message: `Disabled LLM listing "${res.listing.id}".` })
      refreshAll()
    } catch (err) {
      setDisableTarget(null)
      setCrudFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Unable to disable LLM listing.',
      })
    } finally {
      setTogglingId(null)
    }
  }, [disableTarget, refreshAll])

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
      const providerConnected = providerState === 'healthy'
      const providerName = providerRow?.displayName || providerId

      const listingState: EnrichedLlmListing['listingState'] =
        m.enabled === true ? 'enabled' : m.enabled === false ? 'disabled' : 'unregistered'

      let availabilityLabel = 'Not Listed'
      let availabilityToneClass = 'mw-status--stopped'
      if (listingState === 'enabled') {
        if (providerState === 'healthy') {
          availabilityLabel = 'Available'
          availabilityToneClass = 'mw-status--available'
        } else if (providerState === 'configured') {
          availabilityLabel = 'Configured (Not Checked)'
          availabilityToneClass = 'mw-status--pending'
        } else if (providerState === 'failed') {
          availabilityLabel = 'Provider Unhealthy'
          availabilityToneClass = 'mw-status--rejected'
        } else if (providerState === 'mock') {
          availabilityLabel = 'Mock Only'
          availabilityToneClass = 'mw-status--pending'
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
          <LlmTimeRangeSelector value={timeRange} onChange={setTimeRange} disabled={loading} />
          <button
            type="button"
            className="dash-btn-primary mw-primary"
            disabled={savingCrud}
            onClick={() => {
              setFormError(null)
              setFormDialog({ mode: 'create', listing: null })
            }}
            style={{ padding: '10px 16px', fontSize: '0.84rem', display: 'inline-flex', alignItems: 'center', gap: 8 }}
          >
            <Plus size={15} />
            <span>Add LLM Listing</span>
          </button>
          <button
            type="button"
            className="mw-secondary"
            disabled={loading || runningCheck}
            onClick={refreshAll}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
            <span>{loading ? 'Refreshing...' : 'Refresh Models'}</span>
          </button>
          <button
            type="button"
            className="mw-secondary"
            disabled={runningCheck}
            onClick={() => void triggerHealthCheck()}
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

      {crudFeedback && (
        <div
          role={crudFeedback.tone === 'error' ? 'alert' : 'status'}
          className={`dash-pwd-alert ${crudFeedback.tone === 'error' ? 'dash-pwd-alert--error' : 'dash-pwd-alert--success'}`}
        >
          {crudFeedback.tone === 'error' ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
          <span>{crudFeedback.message}</span>
        </div>
      )}

      {actionFeedback && (
        <div
          role={actionFeedback.tone === 'error' ? 'alert' : 'status'}
          className={`dash-pwd-alert ${actionFeedback.tone === 'error' ? 'dash-pwd-alert--error' : 'dash-pwd-alert--success'}`}
        >
          {actionFeedback.tone === 'error' ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
          <span>{actionFeedback.message}</span>
        </div>
      )}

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
            <span>Healthy Providers</span>
            <span className="mw-icon-box"><PlugZap /></span>
          </div>
          <strong>{loading ? '…' : model.healthyCount !== null ? model.healthyCount : '—'}</strong>
          <small>
            {loading
              ? 'Checking provider status...'
              : model.configuredCount !== null
                ? `${model.configuredNotCheckedCount} configured (not checked) · ${model.failedHealthCount} unhealthy`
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
              Token-billed endpoints from <code>llm_model_endpoints</code> with live provider connectivity and {timeRange} usage.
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
                          {m.in_catalog && (
                            <>
                              <button
                                type="button"
                                aria-label={`Edit ${m.id}`}
                                disabled={savingCrud || togglingId === m.id}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setFormError(null)
                                  setFormDialog({ mode: 'edit', listing: toEditableListing(item) })
                                }}
                              >
                                <Pencil size={13} />
                                <span>Edit</span>
                              </button>
                              {item.listingState === 'enabled' ? (
                                <button
                                  type="button"
                                  aria-label={`Disable ${m.id}`}
                                  disabled={savingCrud || togglingId === m.id}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setDisableTarget(item)
                                  }}
                                >
                                  <Power size={13} />
                                  <span>{togglingId === m.id ? 'Disabling...' : 'Disable'}</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  aria-label={`Enable ${m.id}`}
                                  disabled={savingCrud || togglingId === m.id}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void handleEnableListing(item)
                                  }}
                                >
                                  <Power size={13} />
                                  <span>{togglingId === m.id ? 'Enabling...' : 'Enable'}</span>
                                </button>
                              )}
                            </>
                          )}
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
      {selectedListing && createPortal(
        <div
          className="mw-modal-backdrop mw-provider-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="LLM Model Details"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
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
                    <div>
                      <small className="mw-muted">Commission (%)</small>
                      <strong>
                        {typeof selectedListing.modelRow.commission_pct === 'number'
                          ? `${selectedListing.modelRow.commission_pct}%`
                          : 'Not set'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Source URL</small>
                      <strong>
                        {selectedListing.modelRow.source_url &&
                        /^https?:\/\//i.test(selectedListing.modelRow.source_url) ? (
                          <a
                            href={selectedListing.modelRow.source_url}
                            target="_blank"
                            rel="noreferrer"
                            className="mw-link-btn"
                          >
                            {selectedListing.modelRow.source_url}
                          </a>
                        ) : (
                          'Not provided'
                        )}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Last Updated</small>
                      <strong>
                        {selectedListing.modelRow.updated_at
                          ? new Date(selectedListing.modelRow.updated_at).toLocaleString('en-IN', {
                              day: '2-digit',
                              month: 'short',
                              year: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            })
                          : '—'}
                      </strong>
                    </div>
                  </div>
                </div>

                <div className="mw-panel">
                  <div className="mw-panel-head">
                    <h3>Provider Health &amp; {timeRange} Usage</h3>
                    {providerProbeDetail && (
                      <span className={`mw-status ${providerConnectionClass(selectedListing.providerState)}`}>
                        Probe: {providerProbeDetail.status}
                      </span>
                    )}
                  </div>
                  <div className="mw-provider-modal-kv">
                    <div>
                      <small className="mw-muted">{timeRange} Requests</small>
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
                      <small className="mw-muted">{timeRange} Tokens &amp; Billed Cost</small>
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

            </div>

            <div className="mw-modal-foot">
              <Link className="mw-secondary mw-workspace-cta" to="/dashboard/provider?tab=llm">
                <Settings2 size={14} />
                <span>Inspect Provider Overview</span>
              </Link>
              {selectedListing.modelRow.in_catalog && (
                <>
                  <button
                    type="button"
                    className="mw-secondary"
                    disabled={savingCrud || togglingId === selectedListing.modelRow.id}
                    onClick={() => {
                      const editable = toEditableListing(selectedListing)
                      setSelectedListing(null)
                      setFormError(null)
                      setFormDialog({ mode: 'edit', listing: editable })
                    }}
                  >
                    <Pencil size={14} />
                    <span>Edit Listing</span>
                  </button>
                  {selectedListing.listingState === 'enabled' ? (
                    <button
                      type="button"
                      className="mw-secondary"
                      disabled={savingCrud || togglingId === selectedListing.modelRow.id}
                      onClick={() => setDisableTarget(selectedListing)}
                    >
                      <Power size={14} />
                      <span>Disable</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="mw-secondary"
                      disabled={savingCrud || togglingId === selectedListing.modelRow.id}
                      onClick={() => void handleEnableListing(selectedListing)}
                    >
                      <Power size={14} />
                      <span>Enable</span>
                    </button>
                  )}
                </>
              )}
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
        </div>,
        document.body,
      )}

      {/* ── Create / Edit LLM Listing Dialog ── */}
      {formDialog && (
        <LlmListingFormDialog
          mode={formDialog.mode}
          initialListing={formDialog.listing}
          existingIds={existingCatalogIds}
          tagsSupported={tagsSupported}
          saving={savingCrud}
          submitError={formError}
          onClose={() => {
            if (!savingCrud) {
              setFormDialog(null)
              setFormError(null)
            }
          }}
          onCreate={handleCreateListing}
          onUpdate={handleUpdateListing}
        />
      )}

      {/* ── Confirm Disable Dialog (soft-disable only; never hard-deletes) ── */}
      {disableTarget && createPortal(
        <div
          className="mw-modal-backdrop mw-provider-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Disable LLM Listing"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1250,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !togglingId) setDisableTarget(null)
          }}
        >
          <div
            className="mw-modal mw-provider-modal"
            style={{
              width: 'min(480px, 100%)',
              maxWidth: 480,
              maxHeight: 'calc(100vh - 32px)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div className="mw-modal-head" style={{ flexShrink: 0 }}>
              <h3>Disable LLM Listing</h3>
              <button
                type="button"
                className="mw-icon-btn"
                aria-label="Cancel disable"
                disabled={Boolean(togglingId)}
                onClick={() => setDisableTarget(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="mw-modal-body" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              <p style={{ margin: 0, lineHeight: 1.5 }}>
                Disable <code className="dash-mono">{disableTarget.modelRow.id}</code> in the catalogue?
                This sets <code>enabled = false</code> so the model is hidden from routing while preserving historical inference records and billing data. It can be re-enabled anytime.
              </p>
            </div>
            <div className="mw-modal-foot" style={{ flexShrink: 0 }}>
              <button
                type="button"
                className="mw-secondary"
                disabled={Boolean(togglingId)}
                onClick={() => setDisableTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="dash-btn-primary mw-primary"
                disabled={Boolean(togglingId)}
                onClick={() => void handleConfirmDisable()}
              >
                {togglingId ? 'Disabling...' : 'Confirm Disable'}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
