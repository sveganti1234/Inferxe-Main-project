import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  Eye,
  Gauge,
  Layers,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  X,
} from 'lucide-react'
import {
  type LlmConsoleData,
  type LlmModelRow,
  type LlmProviderPerformanceRow,
} from '../../lib/adminConsoleService'
import { getSession } from '../../lib/authStore'
import { sessionAuthHeaders } from '../../lib/sessionAuth'
import {
  fetchLlmHealthSummary,
  fetchLlmProviderHealth,
  runLlmHealthCheck,
  type LlmProviderHealthSummary,
  type LlmSystemHealthSummaryResponse,
} from '../../lib/llmHealthApi'

export const LLM_TIME_RANGES = ['24H', '7D', '30D'] as const
export type LlmTimeRange = (typeof LLM_TIME_RANGES)[number]
const LLM_RANGE_STORAGE_KEY = 'inferxe_admin_llm_range_v1'

export function readStoredLlmRange(): LlmTimeRange {
  try {
    const raw = (sessionStorage.getItem(LLM_RANGE_STORAGE_KEY) || '').toUpperCase()
    if (raw === '7D' || raw === '30D' || raw === '24H') return raw
  } catch {
    /* ignore storage errors */
  }
  return '24H'
}

function writeStoredLlmRange(range: LlmTimeRange) {
  try {
    sessionStorage.setItem(LLM_RANGE_STORAGE_KEY, range)
  } catch {
    /* ignore storage errors */
  }
}

export function LlmTimeRangeSelector({
  value,
  onChange,
  disabled = false,
}: {
  value: LlmTimeRange
  onChange: (next: LlmTimeRange) => void
  disabled?: boolean
}) {
  return (
    <div className="dash-range-pills" role="group" aria-label="LLM time window">
      {LLM_TIME_RANGES.map((r) => (
        <button
          key={r}
          type="button"
          className={`dash-metric-pill ${value === r ? 'is-active' : ''}`}
          aria-pressed={value === r}
          disabled={disabled}
          onClick={() => onChange(r)}
        >
          {r}
        </button>
      ))}
    </div>
  )
}

export type LlmProviderOperationalState =
  | 'healthy'
  | 'configured'
  | 'failed'
  | 'disabled'
  | 'unconfigured'
  | 'mock'
export type LlmProviderFilterKey = 'all' | LlmProviderOperationalState
export type LlmModelFilterKey = 'all' | 'enabled' | 'disabled'

function isMockProviderId(providerId: string): boolean {
  return providerId.trim().toLowerCase() === 'mock'
}

export interface MergedLlmProviderRow {
  providerId: string
  displayName: string
  isMock: boolean
  configured: boolean
  enabled: boolean | null
  inCatalog: boolean
  healthStatus: string | null
  operationalState: LlmProviderOperationalState
  score: number | null
  latencyMs: number | null
  p95LatencyMs: number | null
  throughputTokS: number | null
  checkedAt: string | null
  errors: string[]
  activeModels: number | null
  catalogModels: number | null
  totalModels: number | null
  requests: number | null
  successRatePct: number | null
  inputTokens: number | null
  outputTokens: number | null
  totalCost: number | null
}

export interface LlmProviderOverviewModel {
  hasTelemetry: boolean
  hasHealth: boolean
  /** Real (non-mock) provider totals only. */
  totalTracked: number | null
  configuredCount: number | null
  healthyCount: number | null
  configuredNotCheckedCount: number
  disabledCount: number
  failedHealthCount: number
  unconfiguredCount: number
  mockCount: number
  mockOnlyHealth: boolean
  availableModels: number | null
  catalogModels: number | null
  totalModels: number | null
  totalRequests: number | null
  successRequests: number | null
  failedRequests: number | null
  successRatePct: number | null
  totalTokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  avgLatencyMs: number | null
  p95LatencyMs: number | null
  avgThroughputTokS: number | null
  totalLlmCost: number | null
  apiHealthLabel: string
  apiHealthSubtext: string
  apiHealthTone: 'healthy' | 'warning' | 'danger' | 'neutral'
  providers: MergedLlmProviderRow[]
  models: LlmModelRow[]
}

function normalizeHealthStatus(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  return s || null
}

function isFailedHealthStatus(status: string | null): boolean {
  return status === 'unhealthy' || status === 'degraded' || status === 'unavailable'
}

export function formatCompactCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return Math.round(n).toLocaleString('en-IN')
}

function formatInrCost(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const digits = amount > 0 && amount < 1 ? 4 : 2
  return `₹${amount.toLocaleString('en-IN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function buildLlmProviderOverviewModel(
  consoleData: LlmConsoleData | null,
  healthSummary: LlmSystemHealthSummaryResponse | null,
): LlmProviderOverviewModel {
  const hasTelemetry = consoleData !== null
  const hasHealth = healthSummary !== null || consoleData?.health_probe.status === 'online'

  const byId = new Map<
    string,
    {
      consoleRow?: LlmProviderPerformanceRow
      healthRow?: LlmProviderHealthSummary
    }
  >()

  for (const row of consoleData?.providers ?? []) {
    const key = typeof row?.provider_id === 'string' ? row.provider_id.trim().toLowerCase() : ''
    if (!key) continue
    byId.set(key, { ...byId.get(key), consoleRow: row })
  }

  for (const row of healthSummary?.providers ?? []) {
    const key = typeof row?.provider_id === 'string' ? row.provider_id.trim().toLowerCase() : ''
    if (!key) continue
    byId.set(key, { ...byId.get(key), healthRow: row })
  }

  const modelStatsByProvider = new Map<
    string,
    { active: number; catalog: number; disabled: number; total: number }
  >()

  const models = consoleData?.models ?? []
  for (const m of models) {
    const key = (m.provider || '').trim().toLowerCase()
    if (!key) continue
    const prev = modelStatsByProvider.get(key) ?? { active: 0, catalog: 0, disabled: 0, total: 0 }
    prev.total += 1
    if (m.in_catalog) prev.catalog += 1
    if (m.enabled === true) prev.active += 1
    else if (m.in_catalog && m.enabled === false) prev.disabled += 1
    modelStatsByProvider.set(key, prev)
  }

  const providers: MergedLlmProviderRow[] = []

  for (const [providerId, entry] of byId.entries()) {
    const { consoleRow, healthRow } = entry
    const modelStats = modelStatsByProvider.get(providerId)

    const configured = Boolean(healthRow?.configured ?? consoleRow?.configured)
    const healthStatus = normalizeHealthStatus(healthRow?.status ?? consoleRow?.health_status)

    let enabled: boolean | null = null
    if (typeof healthRow?.enabled === 'boolean') {
      enabled = healthRow.enabled
    } else if (modelStats && modelStats.catalog > 0) {
      enabled = modelStats.active > 0
    } else if (configured) {
      enabled = true
    }

    const isMock = isMockProviderId(providerId)
    const failedHealth = isFailedHealthStatus(healthStatus)
    let operationalState: LlmProviderOperationalState = 'unconfigured'
    if (isMock) {
      operationalState = 'mock'
    } else if (enabled === false && (configured || healthRow?.enabled === false)) {
      operationalState = 'disabled'
    } else if (failedHealth) {
      operationalState = 'failed'
    } else if (configured && healthStatus === 'healthy') {
      operationalState = 'healthy'
    } else if (configured) {
      operationalState = 'configured'
    }

    providers.push({
      providerId,
      displayName: healthRow?.display_name || consoleRow?.display_name || providerId,
      isMock,
      configured,
      enabled,
      inCatalog: Boolean(consoleRow?.in_catalog || (modelStats && modelStats.catalog > 0)),
      healthStatus,
      operationalState,
      score: typeof healthRow?.score === 'number' ? healthRow.score : null,
      latencyMs: healthRow?.latency_ms ?? consoleRow?.avg_latency_ms ?? consoleRow?.health_latency_ms ?? null,
      p95LatencyMs: consoleRow?.p95_latency_ms ?? null,
      throughputTokS: consoleRow?.throughput_tok_s ?? null,
      checkedAt: healthRow?.checked_at ?? null,
      errors: Array.isArray(healthRow?.errors) ? healthRow.errors : [],
      activeModels: hasTelemetry ? (modelStats?.active ?? 0) : null,
      catalogModels: hasTelemetry ? (modelStats?.catalog ?? 0) : null,
      totalModels: hasTelemetry ? (modelStats?.total ?? 0) : null,
      requests: consoleRow ? consoleRow.requests : null,
      successRatePct: consoleRow ? consoleRow.success_rate_pct : null,
      inputTokens: consoleRow ? consoleRow.input_tokens : null,
      outputTokens: consoleRow ? consoleRow.output_tokens : null,
      totalCost: consoleRow ? consoleRow.total_cost : null,
    })
  }

  const stateRank: Record<LlmProviderOperationalState, number> = {
    healthy: 0,
    failed: 1,
    configured: 2,
    disabled: 3,
    unconfigured: 4,
    mock: 5,
  }

  providers.sort((a, b) => {
    const rankDiff = stateRank[a.operationalState] - stateRank[b.operationalState]
    if (rankDiff !== 0) return rankDiff
    const reqDiff = (b.requests ?? 0) - (a.requests ?? 0)
    if (reqDiff !== 0) return reqDiff
    return a.displayName.localeCompare(b.displayName)
  })

  // Strictly exclude mock providers from all real provider totals & health calculations.
  const realProviders = providers.filter((p) => !p.isMock)
  const mockProviders = providers.filter((p) => p.isMock)
  const realHealthChecked = realProviders.filter(
    (p) => p.healthStatus !== null && p.healthStatus !== 'unknown',
  )

  const anySourceLoaded = consoleData !== null || healthSummary !== null
  const configuredCount = anySourceLoaded ? realProviders.filter((p) => p.configured).length : null
  const healthyCount = anySourceLoaded ? realProviders.filter((p) => p.operationalState === 'healthy').length : null
  const configuredNotCheckedCount = realProviders.filter((p) => p.operationalState === 'configured').length
  const disabledCount = realProviders.filter((p) => p.operationalState === 'disabled').length
  const failedHealthCount = realProviders.filter((p) => p.operationalState === 'failed').length
  const unconfiguredCount = realProviders.filter((p) => p.operationalState === 'unconfigured').length
  const mockCount = mockProviders.length
  const mockOnlyHealth = realHealthChecked.length === 0 && mockProviders.length > 0

  let apiHealthLabel = 'Unavailable'
  let apiHealthTone: LlmProviderOverviewModel['apiHealthTone'] = 'neutral'
  let apiHealthSubtext = 'Health probe offline'

  if (hasHealth) {
    const realHealthyTotal = realHealthChecked.filter((p) => p.healthStatus === 'healthy').length
    const realFailedTotal = realHealthChecked.filter((p) => isFailedHealthStatus(p.healthStatus)).length
    const realCheckedTotal = realHealthyTotal + realFailedTotal

    if (mockOnlyHealth) {
      apiHealthLabel = 'Mock Only'
      apiHealthTone = 'warning'
      apiHealthSubtext = 'Only mock provider checked · No real provider health recorded'
    } else if (realFailedTotal > 0 && realHealthyTotal === 0) {
      apiHealthLabel = 'Unhealthy'
      apiHealthTone = 'danger'
      apiHealthSubtext = `${realFailedTotal} of ${realCheckedTotal} real provider${realCheckedTotal === 1 ? '' : 's'} unhealthy`
    } else if (realFailedTotal > 0) {
      apiHealthLabel = 'Degraded'
      apiHealthTone = 'warning'
      apiHealthSubtext = `${realHealthyTotal} healthy · ${realFailedTotal} unhealthy`
    } else if (realHealthyTotal > 0 && configuredNotCheckedCount > 0) {
      apiHealthLabel = 'Configured'
      apiHealthTone = 'warning'
      apiHealthSubtext = `${realHealthyTotal} healthy · ${configuredNotCheckedCount} not checked`
    } else if (realHealthyTotal > 0) {
      apiHealthLabel = 'Healthy'
      apiHealthTone = 'healthy'
      apiHealthSubtext = `${realHealthyTotal}/${realCheckedTotal} real provider${realCheckedTotal === 1 ? '' : 's'} healthy`
    } else if (configuredNotCheckedCount > 0) {
      apiHealthLabel = 'Configured (Not Checked)'
      apiHealthTone = 'warning'
      apiHealthSubtext = `${configuredNotCheckedCount} configured · Run health check`
    } else {
      apiHealthLabel = 'Not Checked'
      apiHealthTone = 'neutral'
      apiHealthSubtext = 'Probe online · Run health check'
    }
  }

  return {
    hasTelemetry,
    hasHealth,
    totalTracked: anySourceLoaded ? realProviders.length : null,
    configuredCount,
    healthyCount,
    configuredNotCheckedCount,
    disabledCount,
    failedHealthCount,
    unconfiguredCount,
    mockCount,
    mockOnlyHealth,
    availableModels: consoleData ? consoleData.kpis.active_models : null,
    catalogModels: consoleData ? consoleData.kpis.catalog_models : null,
    totalModels: consoleData ? consoleData.kpis.total_models : null,
    totalRequests: consoleData ? consoleData.kpis.total_requests : null,
    successRequests: consoleData ? consoleData.kpis.success_requests : null,
    failedRequests: consoleData ? consoleData.kpis.failed_requests : null,
    successRatePct: consoleData ? consoleData.kpis.success_rate_pct : null,
    totalTokens: consoleData ? consoleData.kpis.total_tokens : null,
    inputTokens: consoleData ? consoleData.kpis.total_input_tokens : null,
    outputTokens: consoleData ? consoleData.kpis.total_output_tokens : null,
    avgLatencyMs: consoleData ? consoleData.kpis.avg_latency_ms : null,
    p95LatencyMs: consoleData ? consoleData.kpis.p95_latency_ms : null,
    avgThroughputTokS: consoleData ? consoleData.kpis.avg_throughput_tok_s : null,
    totalLlmCost: consoleData ? consoleData.kpis.total_llm_cost : null,
    apiHealthLabel,
    apiHealthSubtext,
    apiHealthTone,
    providers,
    models,
  }
}

export function useLlmProviderOverview({ enabled = true }: { enabled?: boolean } = {}) {
  const [timeRange, setTimeRangeState] = useState<LlmTimeRange>(() => readStoredLlmRange())
  const [consoleData, setConsoleData] = useState<LlmConsoleData | null>(null)
  const [healthSummary, setHealthSummary] = useState<LlmSystemHealthSummaryResponse | null>(null)
  const [loading, setLoading] = useState<boolean>(enabled)
  const [runningCheck, setRunningCheck] = useState<boolean>(false)
  const [actionFeedback, setActionFeedback] = useState<{ tone: 'success' | 'error'; message: string } | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const setTimeRange = useCallback((next: LlmTimeRange) => {
    writeStoredLlmRange(next)
    setTimeRangeState(next)
  }, [])

  const refresh = useCallback(() => {
    setActionFeedback(null)
    setReloadNonce((n) => n + 1)
  }, [])

  const triggerHealthCheck = useCallback(async () => {
    if (runningCheck) return
    setRunningCheck(true)
    setActionFeedback(null)
    try {
      const result = await runLlmHealthCheck({
        include_disabled: false,
        include_unconfigured: true,
        persist_history: true,
      })
      setHealthSummary(result)
      const realProviders = result.providers.filter((p) => !isMockProviderId(p.provider_id))
      const realHealthy = realProviders.filter((p) => String(p.status || '').toLowerCase() === 'healthy').length
      const realDegraded = realProviders.filter((p) => String(p.status || '').toLowerCase() === 'degraded').length
      const realUnhealthy = realProviders.filter((p) => String(p.status || '').toLowerCase() === 'unhealthy').length
      setActionFeedback({
        tone: 'success',
        message:
          realProviders.length === 0 && result.providers.length > 0
            ? 'Health check complete: only mock provider checked; no real provider health recorded.'
            : `Health check complete: ${realHealthy} healthy, ${realDegraded} degraded, ${realUnhealthy} unhealthy (mock excluded).`,
      })
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to execute LLM health check.',
      })
    } finally {
      setRunningCheck(false)
    }
  }, [runningCheck])

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let active = true
    setLoading(true)

    // Single console DB request + single health summary request (avoids duplicate GET /api/v1/llm/health/).
    const token = getSession()?.token?.trim() || ''
    const consoleFetch = fetch(`/api/admin/data/console/llm?range=${encodeURIComponent(timeRange)}`, {
      signal: controller.signal,
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        ...sessionAuthHeaders(token),
      },
    }).then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as LlmConsoleData & { ok?: boolean }
      if (!json || json.ok === false) throw new Error('Invalid LLM console response')
      return {
        ...json,
        health_probe: json.health_probe ?? { status: 'unavailable', overall_status: null, error: null },
      } as LlmConsoleData
    })

    Promise.allSettled([
      consoleFetch,
      fetchLlmHealthSummary(),
    ])
      .then(([consoleRes, healthRes]) => {
        if (!active || controller.signal.aborted) return
        const rawConsole = consoleRes.status === 'fulfilled' ? consoleRes.value : null
        const validConsole =
          rawConsole &&
          typeof rawConsole === 'object' &&
          rawConsole.kpis &&
          typeof rawConsole.kpis.active_models === 'number' &&
          Array.isArray(rawConsole.providers) &&
          rawConsole.providers.every((p) => typeof p?.provider_id === 'string')
            ? rawConsole
            : null

        const rawHealth = healthRes.status === 'fulfilled' ? healthRes.value : null
        const validHealth =
          rawHealth &&
          typeof rawHealth === 'object' &&
          typeof rawHealth.overall_status === 'string' &&
          Array.isArray(rawHealth.providers)
            ? rawHealth
            : null

        setConsoleData(validConsole)
        setHealthSummary(validHealth)
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false)
      })

    return () => {
      active = false
      controller.abort()
    }
  }, [enabled, reloadNonce, timeRange])

  const model = useMemo(
    () => buildLlmProviderOverviewModel(consoleData, healthSummary),
    [consoleData, healthSummary],
  )

  return {
    model,
    timeRange,
    setTimeRange,
    loading,
    runningCheck,
    actionFeedback,
    refresh,
    triggerHealthCheck,
  }
}

function getProviderInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase()
  return name.slice(0, 2).toUpperCase() || 'AI'
}

function formatHealthStatusLabel(status: string | null): string {
  if (!status || status === 'unknown') return 'Not Checked'
  return status.charAt(0).toUpperCase() + status.slice(1)
}

function healthStatusClass(status: string | null): string {
  if (status === 'healthy') return 'mw-status--available'
  if (status === 'degraded') return 'mw-status--pending'
  if (status === 'unhealthy' || status === 'unavailable') return 'mw-status--rejected'
  return 'mw-status--stopped'
}

function operationalStateClass(state: LlmProviderOperationalState): string {
  if (state === 'healthy') return 'mw-status--available'
  if (state === 'configured') return 'mw-status--pending'
  if (state === 'failed') return 'mw-status--rejected'
  if (state === 'disabled') return 'mw-status--stopped'
  return 'mw-status--pending'
}

function operationalStateLabel(state: LlmProviderOperationalState): string {
  if (state === 'healthy') return 'Healthy'
  if (state === 'configured') return 'Configured (Not Checked)'
  if (state === 'failed') return 'Unhealthy'
  if (state === 'disabled') return 'Disabled'
  if (state === 'mock') return 'Mock Only'
  return 'Not Configured'
}

export function LlmProvidersDashboard({
  model,
  timeRange,
  onTimeRangeChange,
  loading,
  runningCheck,
  actionFeedback,
  onRefresh,
  onRunHealthCheck,
}: {
  model: LlmProviderOverviewModel
  timeRange: LlmTimeRange
  onTimeRangeChange: (next: LlmTimeRange) => void
  loading: boolean
  runningCheck: boolean
  actionFeedback: { tone: 'success' | 'error'; message: string } | null
  onRefresh: () => void
  onRunHealthCheck: () => void
}) {
  const [providerFilter, setProviderFilter] = useState<LlmProviderFilterKey>('all')
  const [providerSearch, setProviderSearch] = useState('')
  const [modelFilter, setModelFilter] = useState<LlmModelFilterKey>('all')
  const [modelSearch, setModelSearch] = useState('')
  const [selectedProvider, setSelectedProvider] = useState<MergedLlmProviderRow | null>(null)
  const [liveProviderHealth, setLiveProviderHealth] = useState<LlmProviderHealthSummary | null>(null)
  const [loadingProviderDetail, setLoadingProviderDetail] = useState(false)

  const noBackendSource = !model.hasTelemetry && !model.hasHealth

  const filteredProviders = useMemo(() => {
    const q = providerSearch.trim().toLowerCase()
    return model.providers.filter((p) => {
      if (providerFilter !== 'all' && p.operationalState !== providerFilter) return false
      if (!q) return true
      return (
        p.displayName.toLowerCase().includes(q) ||
        p.providerId.toLowerCase().includes(q)
      )
    })
  }, [model.providers, providerFilter, providerSearch])

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    return model.models.filter((m) => {
      if (modelFilter === 'enabled' && m.enabled !== true) return false
      if (modelFilter === 'disabled' && m.enabled === true) return false
      if (!q) return true
      return (
        m.id.toLowerCase().includes(q) ||
        (m.provider || '').toLowerCase().includes(q)
      )
    })
  }, [model.models, modelFilter, modelSearch])

  const openProviderDetails = async (provider: MergedLlmProviderRow) => {
    setSelectedProvider(provider)
    setLiveProviderHealth(null)
    setLoadingProviderDetail(true)
    try {
      const detail = await fetchLlmProviderHealth(provider.providerId)
      setLiveProviderHealth(detail)
    } catch {
      setLiveProviderHealth(null)
    } finally {
      setLoadingProviderDetail(false)
    }
  }

  const healthSubColor =
    model.apiHealthTone === 'healthy'
      ? 'var(--brand-hi)'
      : model.apiHealthTone === 'danger'
        ? '#f87171'
        : model.apiHealthTone === 'warning'
          ? '#fbbf24'
          : undefined

  const totalModelsEnabled = model.models.filter((m) => m.enabled === true).length
  const totalModelsDisabled = model.models.filter((m) => m.enabled !== true).length

  return (
    <div className="mw-provider-tab-panel" role="tabpanel" aria-label="LLM Providers Dashboard">
      <div className="mw-toolbar">
        <div>
          <h2>LLM Provider Workspace</h2>
          <p>
            Manage external inference integrations, monitor API health probes, inspect model availability, and review request &amp; token metrics.
          </p>
        </div>
        <div className="mw-llm-toolbar-actions">
          <LlmTimeRangeSelector value={timeRange} onChange={onTimeRangeChange} disabled={loading} />
          <button
            type="button"
            className="mw-secondary"
            disabled={loading || runningCheck}
            onClick={onRefresh}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
            <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
          </button>
          <button
            type="button"
            className="dash-btn-primary mw-primary"
            disabled={runningCheck}
            onClick={onRunHealthCheck}
            style={{ padding: '10px 16px', fontSize: '0.84rem', display: 'inline-flex', alignItems: 'center', gap: 8 }}
          >
            <Activity size={15} />
            <span>{runningCheck ? 'Checking Health...' : 'Run Health Check'}</span>
          </button>
          <Link
            className="mw-secondary mw-workspace-cta"
            to="/dashboard/health-engine?tab=llm"
          >
            <Settings2 size={15} />
            <span>Health Engine</span>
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

      {/* ── Top 4 KPI Cards (matching GPU Providers grid) ── */}
      <div className="mw-stat-grid">
        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Configured Providers</span>
            <span className="mw-icon-box"><Layers /></span>
          </div>
          <strong>{loading ? '…' : model.configuredCount !== null ? model.configuredCount : '—'}</strong>
          <small>
            {loading
              ? 'Syncing provider registry...'
              : model.totalTracked !== null
                ? `${model.totalTracked} tracked · ${model.unconfiguredCount} not configured`
                : 'Registry unavailable'}
          </small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Healthy Providers</span>
            <span className="mw-icon-box"><CheckCircle2 /></span>
          </div>
          <strong>{loading ? '…' : model.healthyCount !== null ? model.healthyCount : '—'}</strong>
          <small>
            {loading
              ? 'Evaluating operational state...'
              : model.hasTelemetry || model.hasHealth
                ? `${model.configuredNotCheckedCount} configured (not checked) · ${model.failedHealthCount} unhealthy`
                : 'Status unavailable'}
          </small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>Available Models</span>
            <span className="mw-icon-box"><Bot /></span>
          </div>
          <strong>{loading ? '…' : model.availableModels !== null ? model.availableModels : '—'}</strong>
          <small>
            {loading
              ? 'Loading model catalogue...'
              : model.catalogModels !== null
                ? `${model.catalogModels} catalog · ${model.totalModels ?? 0} observed`
                : 'Catalogue unavailable'}
          </small>
        </div>

        <div className="mw-metric">
          <div className="mw-metric-top">
            <span>API Health Status</span>
            <span className="mw-icon-box"><ShieldCheck /></span>
          </div>
          <strong>{loading ? '…' : model.apiHealthLabel}</strong>
          <small style={healthSubColor ? { color: healthSubColor } : undefined}>
            {loading ? 'Checking probe...' : model.apiHealthSubtext}
          </small>
        </div>
      </div>

      {/* ── Inference, Token Usage & Latency Strip ── */}
      <div className="mw-panel" aria-label="LLM Inference Usage and Latency">
        <div className="mw-panel-head">
          <div>
            <h3>Inference Requests, Token Usage &amp; Latency ({timeRange})</h3>
            <small className="mw-muted">
              Real-time gateway metrics from Supabase (`inference_requests`) and health probe latency
            </small>
          </div>
          <Link className="mw-link-btn" to="/dashboard?tab=llm">
            Open LLM Admin Console →
          </Link>
        </div>

        {loading ? (
          <div className="mw-provider-workspace-foot">
            <span>Loading {timeRange} inference telemetry...</span>
          </div>
        ) : !model.hasTelemetry ? (
          <div className="mw-provider-workspace-foot">
            <span>
              Inference request, token usage, and latency telemetry unavailable (Admin Console LLM endpoint offline or inaccessible).
            </span>
          </div>
        ) : (
          <div className="mw-llm-telemetry-strip">
            <div className="mw-llm-telemetry-cell">
              <span className="mw-muted">{timeRange} Requests</span>
              <strong>{model.totalRequests !== null ? model.totalRequests.toLocaleString('en-IN') : '—'}</strong>
              <small className="mw-muted">
                {model.successRequests ?? 0} succeeded · {model.failedRequests ?? 0} failed
                {model.successRatePct !== null ? ` · ${model.successRatePct}% ok` : ''}
              </small>
            </div>
            <div className="mw-llm-telemetry-cell">
              <span className="mw-muted">Token Volume ({timeRange})</span>
              <strong>{formatCompactCount(model.totalTokens)}</strong>
              <small className="mw-muted">
                {formatCompactCount(model.inputTokens)} input · {formatCompactCount(model.outputTokens)} output
              </small>
            </div>
            <div className="mw-llm-telemetry-cell">
              <span className="mw-muted">Avg / P95 Latency</span>
              <strong>
                {model.avgLatencyMs !== null ? `${model.avgLatencyMs} ms` : '—'}
              </strong>
              <small className="mw-muted">
                P95 {model.p95LatencyMs !== null ? `${model.p95LatencyMs} ms` : '—'}
              </small>
            </div>
            <div className="mw-llm-telemetry-cell">
              <span className="mw-muted">Throughput &amp; Gateway Cost</span>
              <strong>
                {model.avgThroughputTokS !== null ? `${model.avgThroughputTokS} tok/s` : '—'}
              </strong>
              <small className="mw-muted">Est. cost {formatInrCost(model.totalLlmCost)}</small>
            </div>
          </div>
        )}
      </div>

      {/* ── LLM Providers Directory ── */}
      <div className="mw-panel" aria-label="LLM Providers">
        <div className="mw-toolbar mw-provider-page-header" style={{ padding: '16px 18px 0' }}>
          <div>
            <div className="mw-provider-title-row">
              <h3 style={{ margin: 0 }}>Registered LLM Providers</h3>
              <span className="mw-provider-total-pill" aria-label="Total LLM provider count">
                {model.totalTracked ?? 0} Real Tracked
              </span>
              {model.mockCount > 0 && (
                <span className="mw-status mw-status--pending">
                  {model.mockCount} Mock Only (excluded from totals)
                </span>
              )}
            </div>
            <p style={{ margin: '4px 0 0', color: 'var(--ink-3)', fontSize: '0.78rem' }}>
              Click any provider row to inspect upstream health diagnostics, errors, request telemetry, and registered models.
            </p>
          </div>
          <div className="mw-provider-header-actions">
            <div className="mw-search mw-provider-header-search">
              <Search size={15} />
              <input
                aria-label="Search LLM providers"
                placeholder="Search providers..."
                value={providerSearch}
                onChange={(e) => setProviderSearch(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="mw-provider-filter-row mw-provider-filter-row--top">
          {(
            [
              { key: 'all', label: `All (${model.providers.length})` },
              { key: 'healthy', label: `Healthy (${model.healthyCount ?? 0})` },
              { key: 'configured', label: `Configured (Not Checked) (${model.configuredNotCheckedCount})` },
              { key: 'failed', label: `Unhealthy (${model.failedHealthCount})` },
              { key: 'disabled', label: `Disabled (${model.disabledCount})` },
              { key: 'unconfigured', label: `Not Configured (${model.unconfiguredCount})` },
              ...(model.mockCount > 0 ? [{ key: 'mock' as const, label: `Mock Only (${model.mockCount})` }] : []),
            ] as Array<{ key: LlmProviderFilterKey; label: string }>
          ).map((f) => (
            <button
              key={f.key}
              type="button"
              className={`mw-filter-pill ${providerFilter === f.key ? 'is-active' : ''}`}
              onClick={() => setProviderFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="mw-empty">
            <RefreshCw size={24} className="mw-muted" style={{ animation: 'spin 1s linear infinite' }} />
            <h3>Loading LLM providers...</h3>
            <p>Querying registered LLM adapters, model catalogue endpoints, and gateway health.</p>
          </div>
        ) : noBackendSource ? (
          <div className="mw-empty">
            <AlertCircle size={26} style={{ color: '#f87171' }} />
            <h3>LLM Provider Data Unavailable</h3>
            <p>
              Neither the LLM Admin Console API nor the LLM Health Engine endpoint responded. Verify backend services are running and retry.
            </p>
            <button type="button" className="mw-secondary" onClick={onRefresh}>
              Retry
            </button>
          </div>
        ) : filteredProviders.length === 0 ? (
          <div className="mw-empty">
            <Bot size={26} className="mw-muted" />
            <h3>
              {model.providers.length === 0 ? 'No LLM Providers Configured' : 'No Matching LLM Providers'}
            </h3>
            <p>
              {model.providers.length === 0
                ? 'No configured API keys, model catalogue records, or health probe adapters were returned by the backend.'
                : 'No tracked LLM providers match the current filter or search query.'}
            </p>
            {model.providers.length > 0 && (
              <button
                type="button"
                className="mw-secondary"
                onClick={() => {
                  setProviderFilter('all')
                  setProviderSearch('')
                }}
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="mw-provider-directory" role="list" aria-label="LLM providers list">
            <div className="mw-llm-dir-head" aria-hidden="true">
              <span>Provider</span>
              <span>Configuration &amp; State</span>
              <span>Models</span>
              <span>Health &amp; Latency</span>
              <span>{timeRange} Requests / Tokens</span>
              <span style={{ textAlign: 'right' }}>Action</span>
            </div>
            {filteredProviders.map((p) => (
              <div
                key={p.providerId}
                role="listitem"
                tabIndex={0}
                className="mw-llm-row mw-llm-row--interactive"
                onClick={() => void openProviderDetails(p)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    void openProviderDetails(p)
                  }
                }}
              >
                <div className="mw-provider-identity">
                  <span className="mw-provider-avatar" aria-hidden="true">
                    {getProviderInitials(p.displayName)}
                  </span>
                  <div className="mw-provider-identity-text">
                    <strong className="mw-provider-name">{p.displayName}</strong>
                    <small className="mw-provider-gpu-summary">{p.providerId}</small>
                  </div>
                </div>

                <div className="mw-llm-state-cell">
                  {p.isMock ? (
                    <span className="mw-status mw-status--pending">Mock Only</span>
                  ) : (
                    <>
                      <span className={`mw-status ${p.configured ? 'mw-status--available' : 'mw-status--pending'}`}>
                        {p.configured ? 'Configured' : 'Not Configured'}
                      </span>
                      <span className={`mw-status ${operationalStateClass(p.operationalState)}`}>
                        {operationalStateLabel(p.operationalState)}
                      </span>
                    </>
                  )}
                </div>

                <div className="mw-provider-cell">
                  <span className="mw-provider-truncate">
                    {p.catalogModels === null
                      ? 'Unavailable'
                      : p.catalogModels > 0
                        ? `${p.activeModels ?? 0} active / ${p.catalogModels} catalog`
                        : p.totalModels && p.totalModels > 0
                          ? `${p.totalModels} observed`
                          : '0 in catalog'}
                  </span>
                </div>

                <div className="mw-llm-state-cell" title={p.errors.join(' · ') || undefined}>
                  <span className={`mw-status ${p.isMock ? 'mw-status--pending' : healthStatusClass(p.healthStatus)}`}>
                    {p.isMock ? 'Mock Only' : formatHealthStatusLabel(p.healthStatus)}
                  </span>
                  {p.latencyMs !== null && !p.isMock && (
                    <small className="mw-muted">{Math.round(p.latencyMs)} ms</small>
                  )}
                </div>

                <div className="mw-llm-req-cell mw-llm-req-cell--left">
                  {p.requests !== null ? (
                    <>
                      <strong>{p.requests.toLocaleString('en-IN')} reqs</strong>
                      <small className="mw-muted">
                        {formatCompactCount((p.inputTokens ?? 0) + (p.outputTokens ?? 0))} toks
                        {p.successRatePct !== null ? ` · ${p.successRatePct}% ok` : ''}
                      </small>
                    </>
                  ) : (
                    <span className="mw-muted">—</span>
                  )}
                </div>

                <div className="mw-provider-row-action">
                  <button
                    type="button"
                    className="mw-secondary mw-provider-view-btn"
                    onClick={(e) => {
                      e.stopPropagation()
                      void openProviderDetails(p)
                    }}
                  >
                    <Eye size={14} />
                    <span>Inspect</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Available Model Catalogue ── */}
      <div className="mw-panel" aria-label="Available Model Catalogue">
        <div className="mw-panel-head" style={{ flexWrap: 'wrap' }}>
          <div>
            <h3>Available Model Catalogue</h3>
            <small className="mw-muted">
              Registered LLM endpoints and runtime model availability from the Inferxe gateway catalogue
            </small>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div className="mw-search" style={{ minHeight: 34 }}>
              <Search size={14} />
              <input
                aria-label="Search LLM models"
                placeholder="Search model or provider..."
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
              />
            </div>
            {(
              [
                { key: 'all', label: `All (${model.models.length})` },
                { key: 'enabled', label: `Enabled (${totalModelsEnabled})` },
                { key: 'disabled', label: `Disabled (${totalModelsDisabled})` },
              ] as Array<{ key: LlmModelFilterKey; label: string }>
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                className={`mw-filter-pill ${modelFilter === f.key ? 'is-active' : ''}`}
                onClick={() => setModelFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div className="mw-empty">
            <RefreshCw size={22} className="mw-muted" style={{ animation: 'spin 1s linear infinite' }} />
            <h3>Loading model catalogue...</h3>
          </div>
        ) : !model.hasTelemetry ? (
          <div className="mw-empty">
            <AlertCircle size={24} className="mw-muted" />
            <h3>Model Catalogue Unavailable</h3>
            <p>Unable to retrieve LLM model catalogue endpoints from the backend.</p>
          </div>
        ) : filteredModels.length === 0 ? (
          <div className="mw-empty">
            <Gauge size={24} className="mw-muted" />
            <h3>No Models Found</h3>
            <p>
              {model.models.length === 0
                ? 'No LLM model endpoints are registered in the catalogue or telemetry window.'
                : 'No models match your search or availability filter.'}
            </p>
          </div>
        ) : (
          <div className="mw-table-wrap">
            <table className="mw-table">
              <thead>
                <tr>
                  <th>Model ID</th>
                  <th>Provider</th>
                  <th>Availability</th>
                  <th>Source</th>
                  <th>{timeRange} Requests</th>
                  <th>Success %</th>
                  <th>Avg Latency</th>
                  <th style={{ textAlign: 'right' }}>Tokens</th>
                </tr>
              </thead>
              <tbody>
                {filteredModels.map((m) => (
                  <tr key={m.id}>
                    <td>
                      <strong className="dash-mono">{m.id}</strong>
                    </td>
                    <td>{m.provider}</td>
                    <td>
                      <span
                        className={`mw-status ${
                          m.enabled === true
                            ? 'mw-status--available'
                            : m.enabled === false
                              ? 'mw-status--stopped'
                              : 'mw-status--pending'
                        }`}
                      >
                        {m.enabled === true ? 'Enabled' : m.enabled === false ? 'Disabled' : 'Unregistered'}
                      </span>
                    </td>
                    <td>{m.in_catalog ? 'Catalogue' : 'Observed only'}</td>
                    <td>{m.requests.toLocaleString('en-IN')}</td>
                    <td>{m.success_rate_pct !== null ? `${m.success_rate_pct}%` : '—'}</td>
                    <td>{m.avg_latency_ms !== null ? `${m.avg_latency_ms} ms` : '—'}</td>
                    <td style={{ textAlign: 'right' }}>{formatCompactCount(m.total_tokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── LLM Provider Details Modal ── */}
      {selectedProvider && (
        <div
          className="mw-modal-backdrop mw-provider-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="LLM Provider Details"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedProvider(null)
          }}
        >
          <div className="mw-modal mw-provider-modal">
            <div className="mw-provider-modal-head">
              <div className="mw-provider-modal-identity">
                <span className="mw-provider-avatar mw-provider-avatar--lg" aria-hidden="true">
                  {getProviderInitials(selectedProvider.displayName)}
                </span>
                <div className="mw-provider-modal-titles">
                  <h3>{selectedProvider.displayName}</h3>
                  <div className="mw-provider-modal-meta">
                    <span className="mw-key-cell">Provider ID: {selectedProvider.providerId}</span>
                    <span className={`mw-status ${selectedProvider.configured ? 'mw-status--available' : 'mw-status--pending'}`}>
                      {selectedProvider.configured ? 'Configured' : 'Not Configured'}
                    </span>
                    <span className={`mw-status ${operationalStateClass(selectedProvider.operationalState)}`}>
                      {operationalStateLabel(selectedProvider.operationalState)}
                    </span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="mw-icon-btn"
                aria-label="Close provider details"
                onClick={() => setSelectedProvider(null)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="mw-provider-modal-body">
              {(liveProviderHealth?.errors?.length || selectedProvider.errors.length) > 0 && (
                <div role="alert" className="dash-pwd-alert dash-pwd-alert--error">
                  <AlertCircle size={17} />
                  <span>
                    <strong>Diagnostic Errors:</strong>{' '}
                    {(liveProviderHealth?.errors?.length ? liveProviderHealth.errors : selectedProvider.errors).join(' · ')}
                  </span>
                </div>
              )}

              <div className="mw-two-col">
                <div className="mw-panel">
                  <div className="mw-panel-head">
                    <h3>Connection &amp; API Health</h3>
                    <span className={`mw-status ${healthStatusClass(liveProviderHealth?.status ?? selectedProvider.healthStatus)}`}>
                      {formatHealthStatusLabel(liveProviderHealth?.status ?? selectedProvider.healthStatus)}
                    </span>
                  </div>
                  <div className="mw-provider-modal-kv">
                    <div>
                      <small className="mw-muted">Probe Latency</small>
                      <strong>
                        {(liveProviderHealth?.latency_ms ?? selectedProvider.latencyMs) !== null
                          ? `${Math.round((liveProviderHealth?.latency_ms ?? selectedProvider.latencyMs) as number)} ms`
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Health Score</small>
                      <strong>
                        {(liveProviderHealth?.score ?? selectedProvider.score) !== null
                          ? `${liveProviderHealth?.score ?? selectedProvider.score}/100`
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Last Checked</small>
                      <strong>{formatDateTime(liveProviderHealth?.checked_at ?? selectedProvider.checkedAt)}</strong>
                    </div>
                    <div>
                      <small className="mw-muted">Catalogue Integration</small>
                      <strong>{selectedProvider.inCatalog ? 'In Catalogue' : 'Not in Catalogue'}</strong>
                    </div>
                  </div>
                </div>

                <div className="mw-panel">
                  <div className="mw-panel-head">
                    <h3>{timeRange} Inference Telemetry</h3>
                  </div>
                  <div className="mw-provider-modal-kv">
                    <div>
                      <small className="mw-muted">{timeRange} Requests &amp; Success</small>
                      <strong>
                        {selectedProvider.requests !== null
                          ? `${selectedProvider.requests.toLocaleString('en-IN')}${
                              selectedProvider.successRatePct !== null
                                ? ` · ${selectedProvider.successRatePct}% ok`
                                : ''
                            }`
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Tokens (In / Out)</small>
                      <strong>
                        {selectedProvider.inputTokens !== null
                          ? `${formatCompactCount(selectedProvider.inputTokens)} / ${formatCompactCount(selectedProvider.outputTokens)}`
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Avg / P95 Latency</small>
                      <strong>
                        {selectedProvider.latencyMs !== null ? `${Math.round(selectedProvider.latencyMs)} ms` : '—'} /{' '}
                        {selectedProvider.p95LatencyMs !== null ? `${Math.round(selectedProvider.p95LatencyMs)} ms` : '—'}
                      </strong>
                    </div>
                    <div>
                      <small className="mw-muted">Throughput &amp; Cost</small>
                      <strong>
                        {selectedProvider.throughputTokS !== null ? `${selectedProvider.throughputTokS} tok/s` : '—'} ·{' '}
                        {formatInrCost(selectedProvider.totalCost)}
                      </strong>
                    </div>
                  </div>
                </div>
              </div>

              {loadingProviderDetail ? (
                <div className="mw-provider-workspace-foot">
                  <span>Fetching detailed health probe checks...</span>
                </div>
              ) : liveProviderHealth && liveProviderHealth.check_results.length > 0 ? (
                <div className="mw-panel">
                  <div className="mw-panel-head">
                    <h3>Health Probe Checks</h3>
                  </div>
                  <div className="mw-table-wrap">
                    <table className="mw-table">
                      <thead>
                        <tr>
                          <th>Check</th>
                          <th>Status</th>
                          <th>Latency</th>
                          <th>Details</th>
                        </tr>
                      </thead>
                      <tbody>
                        {liveProviderHealth.check_results.map((chk, idx) => (
                          <tr key={`${chk.check_name}-${idx}`}>
                            <td><strong>{chk.check_name}</strong></td>
                            <td>
                              <span className={`mw-status ${healthStatusClass(chk.status)}`}>
                                {formatHealthStatusLabel(chk.status)}
                              </span>
                            </td>
                            <td>{typeof chk.latency_ms === 'number' ? `${Math.round(chk.latency_ms)} ms` : '—'}</td>
                            <td>{chk.error || chk.message || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}

              <div className="mw-panel">
                <div className="mw-panel-head">
                  <h3>Provider Models</h3>
                </div>
                {(() => {
                  const providerModels = model.models.filter(
                    (m) => (m.provider || '').trim().toLowerCase() === selectedProvider.providerId,
                  )
                  if (providerModels.length === 0) {
                    return (
                      <div className="mw-empty" style={{ padding: '22px 18px' }}>
                        <p style={{ margin: 0 }}>
                          No registered or observed models reported for {selectedProvider.displayName}.
                        </p>
                      </div>
                    )
                  }
                  return (
                    <div className="mw-table-wrap">
                      <table className="mw-table">
                        <thead>
                          <tr>
                            <th>Model</th>
                            <th>Availability</th>
                            <th>Requests</th>
                            <th>Success %</th>
                            <th style={{ textAlign: 'right' }}>Tokens</th>
                          </tr>
                        </thead>
                        <tbody>
                          {providerModels.map((m) => (
                            <tr key={m.id}>
                              <td><strong className="dash-mono">{m.id}</strong></td>
                              <td>
                                <span className={`mw-status ${m.enabled === true ? 'mw-status--available' : 'mw-status--stopped'}`}>
                                  {m.enabled === true ? 'Enabled' : m.enabled === false ? 'Disabled' : 'Unregistered'}
                                </span>
                              </td>
                              <td>{m.requests.toLocaleString('en-IN')}</td>
                              <td>{m.success_rate_pct !== null ? `${m.success_rate_pct}%` : '—'}</td>
                              <td style={{ textAlign: 'right' }}>{formatCompactCount(m.total_tokens)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                })()}
              </div>
            </div>

            <div className="mw-modal-foot">
              <Link className="mw-secondary mw-workspace-cta" to="/dashboard/health-engine?tab=llm">
                <Settings2 size={14} />
                <span>Manage in Health Engine</span>
              </Link>
              <button
                type="button"
                className="dash-btn-primary mw-primary"
                disabled={runningCheck}
                onClick={onRunHealthCheck}
              >
                {runningCheck ? 'Checking...' : 'Run Health Check'}
              </button>
              <button
                type="button"
                className="mw-secondary"
                onClick={() => setSelectedProvider(null)}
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
