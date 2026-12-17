/**
 * Serverless GPU — Usage & Billing Workspace Section
 *
 * Presents provider-reported GPU consumption, verified spending trends,
 * endpoint/GPU-profile/provider breakdowns, filterable usage records with
 * 8-section inspection, and honest billing & wallet separation.
 *
 * Never fabricates usage metrics, daily GPU time-series, invoices, or billed prices.
 */
import { useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  BarChart3,
  Clock,
  Cpu,
  Eye,
  FilterX,
  Info,
  Layers,
  Search,
  Server,
  Wallet,
} from 'lucide-react'
import { formatDeploymentTimestamp, formatInteger } from '../data/selectors'
import {
  formatDurationSeconds,
  type ServerlessBillingRecord,
  type ServerlessCapabilitiesSummary,
  type ServerlessEndpoint,
  type ServerlessEndpointUsageRow,
  type ServerlessJob,
  type ServerlessProfile,
  type ServerlessUsageSummary,
} from '../data/serverless'
import type { ResourceState } from '../data/useAsyncResource'
import { AreaTrendChart, type TrendDatum } from './AreaTrendChart'
import { Select, TextInput } from './controls'
import { Button, ButtonLink, Card, CardHeader, DataTable, Notice, StatusPill, type Column } from './primitives'
import type { ServerlessUsageInspectTarget } from './ServerlessUsageDetailsDialog'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from './states'

export type UsageSortOrder = 'date-desc' | 'date-asc' | 'compute-desc' | 'cost-desc'
type SpendRange = '7d' | '30d' | '90d'

interface EnrichedUsageRecord {
  row: ServerlessEndpointUsageRow
  endpoint: ServerlessEndpoint | null
  profile: ServerlessProfile | null
  recordId: string | null
  jobId: string | null
  gpuProfileId: string | null
  gpuModel: string | null
  providerId: string | null
  providerName: string | null
  usagePeriod: string | null
  recordedAt: string | null
}

function toUtcDayKey(value: string): string | null {
  const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec((value || '').trim())
  if (isoMatch) return isoMatch[1]
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  return new Date(parsed).toISOString().slice(0, 10)
}

function formatDayShort(dayKey: string): { short: string; full: string } {
  const dt = new Date(`${dayKey}T00:00:00Z`)
  if (Number.isNaN(dt.getTime())) return { short: dayKey, full: dayKey }
  return {
    short: dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
    full: dt.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }),
  }
}

function formatCurrencyAmount(amount: number | null, currency: string | null): string {
  if (amount === null || !Number.isFinite(amount)) return 'Not reported'
  return currency ? `${currency} ${amount.toFixed(2)}` : amount.toFixed(2)
}

function isTerminalJobStatus(status: string): boolean {
  return status === 'Completed' || status === 'Failed' || status === 'Timed Out' || status === 'Cancelled'
}

export function ServerlessUsageSection({
  usageState,
  capabilities,
  endpoints,
  jobs,
  usageSummary,
  backendIntegrated,
  onRetryUsage,
  onInspectRecord,
}: {
  usageState: ResourceState<ServerlessUsageSummary>
  capabilities: ServerlessCapabilitiesSummary
  endpoints: ServerlessEndpoint[]
  jobs: ServerlessJob[]
  usageSummary: ServerlessUsageSummary | null
  backendIntegrated: boolean
  onRetryUsage: () => void
  onInspectRecord: (target: ServerlessUsageInspectTarget) => void
}) {
  const [spendRange, setSpendRange] = useState<SpendRange>('30d')
  const [query, setQuery] = useState('')
  const [profileFilter, setProfileFilter] = useState<string>('all')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [periodFilter, setPeriodFilter] = useState<string>('all')
  const [sortOrder, setSortOrder] = useState<UsageSortOrder>('compute-desc')

  const initialLoading = usageState.status === 'loading' && !usageSummary
  const usageStats = usageSummary?.usage ?? null
  const endpointUsage = usageSummary?.endpoint_usage ?? []
  const billingHistory = usageSummary?.billing_history ?? []

  const endpointById = useMemo(
    () => new Map(endpoints.map((ep) => [ep.id, ep])),
    [endpoints],
  )
  const endpointByName = useMemo(
    () => new Map(endpoints.map((ep) => [ep.name, ep])),
    [endpoints],
  )
  const profileById = useMemo(
    () => new Map(capabilities.profiles.map((p) => [p.profile_id, p])),
    [capabilities.profiles],
  )

  // Period metadata map only when billing_history unambiguously links a single period to an endpoint name
  const singlePeriodByEndpointName = useMemo(() => {
    const grouped = new Map<string, ServerlessBillingRecord[]>()
    for (const rec of billingHistory) {
      if (!rec.endpoint_name) continue
      const list = grouped.get(rec.endpoint_name) ?? []
      list.push(rec)
      grouped.set(rec.endpoint_name, list)
    }
    const result = new Map<string, { period: string; recordedAt: string }>()
    for (const [epName, items] of grouped.entries()) {
      if (items.length === 1) {
        result.set(epName, { period: items[0].period_label, recordedAt: items[0].recorded_at })
      }
    }
    return result
  }, [billingHistory])

  const enrichedRecords = useMemo<EnrichedUsageRecord[]>(
    () =>
      endpointUsage.map((row) => {
        const endpoint = endpointById.get(row.endpoint_id) ?? endpointByName.get(row.endpoint_name) ?? null
        const gpuProfileId = row.gpu_profile_id?.trim() || endpoint?.gpu_profile_id || null
        const profile = gpuProfileId ? profileById.get(gpuProfileId) ?? null : null
        const singlePeriod = singlePeriodByEndpointName.get(row.endpoint_name) ?? null
        return {
          row,
          endpoint,
          profile,
          recordId: row.record_id?.trim() || null,
          jobId: row.job_id?.trim() || null,
          gpuProfileId,
          gpuModel: row.gpu_model?.trim() || profile?.gpu_model || endpoint?.gpu_model || null,
          providerId: row.provider_id?.trim() || endpoint?.provider_id || null,
          providerName: row.provider_name?.trim() || endpoint?.provider_name || null,
          usagePeriod: row.usage_period?.trim() || singlePeriod?.period || null,
          recordedAt: row.recorded_at?.trim() || singlePeriod?.recordedAt || null,
        }
      }),
    [endpointUsage, endpointById, endpointByName, profileById, singlePeriodByEndpointName],
  )

  // Summary metrics derived strictly from backend responses
  const processedJobsCount = useMemo(
    () => jobs.filter((j) => isTerminalJobStatus(j.status)).length,
    [jobs],
  )
  const totalRequests = useMemo(
    () => endpointUsage.reduce((sum, r) => sum + (Number.isFinite(r.requests) ? r.requests : 0), 0),
    [endpointUsage],
  )

  const ancillaryCharge = useMemo(() => {
    if (!usageStats || (usageStats.storage_charge === null && usageStats.network_charge === null)) {
      return null
    }
    return (usageStats.storage_charge ?? 0) + (usageStats.network_charge ?? 0)
  }, [usageStats])

  const spendSummary = useMemo(() => {
    if (billingHistory.length > 0) {
      const currencies = new Set(billingHistory.map((b) => b.currency).filter(Boolean))
      if (currencies.size === 1) {
        const currency = [...currencies][0]
        const total = billingHistory.reduce((sum, b) => sum + (Number.isFinite(b.amount) ? b.amount : 0), 0)
        return { amount: total, currency, label: 'Provider-reported charges' }
      }
    }
    const costRows = endpointUsage.filter((r) => r.cost !== null && Number.isFinite(r.cost))
    if (costRows.length > 0) {
      const currencies = new Set(costRows.map((r) => r.currency || usageStats?.currency || '').filter(Boolean))
      if (currencies.size <= 1) {
        const currency = [...currencies][0] || usageStats?.currency || null
        const total = costRows.reduce((sum, r) => sum + (r.cost ?? 0), 0)
        return { amount: total, currency, label: 'Provider-reported endpoint spend' }
      }
    }
    if (ancillaryCharge !== null && usageStats?.currency) {
      return { amount: ancillaryCharge, currency: usageStats.currency, label: 'Storage & network charges' }
    }
    return null
  }, [billingHistory, endpointUsage, ancillaryCharge, usageStats?.currency])

  const resolvedCurrency = spendSummary?.currency ?? usageStats?.currency ?? null

  // Spending trend daily series from genuine billing_history timestamps
  const { dailySpendAll, supportedRanges, seriesCurrency } = useMemo(() => {
    const byDay = new Map<string, number>()
    let currency: string | null = usageStats?.currency ?? null
    for (const item of billingHistory) {
      if (!Number.isFinite(item.amount)) continue
      const dayKey = toUtcDayKey(item.recorded_at || item.period_label)
      if (!dayKey) continue
      if (!currency && item.currency) currency = item.currency
      byDay.set(dayKey, Number(((byDay.get(dayKey) ?? 0) + item.amount).toFixed(6)))
    }
    const sortedKeys = [...byDay.keys()].sort()
    if (sortedKeys.length === 0) {
      return {
        dailySpendAll: [] as Array<{ dayKey: string; value: number }>,
        supportedRanges: [] as SpendRange[],
        seriesCurrency: currency || 'USD',
      }
    }
    const firstMs = Date.parse(`${sortedKeys[0]}T00:00:00Z`)
    const lastMs = Date.parse(`${sortedKeys[sortedKeys.length - 1]}T00:00:00Z`)
    const spanDays = Number.isFinite(firstMs) && Number.isFinite(lastMs) ? Math.round((lastMs - firstMs) / 86_400_000) + 1 : 1
    const ranges: SpendRange[] = spanDays > 30 ? ['7d', '30d', '90d'] : ['7d', '30d']
    return {
      dailySpendAll: sortedKeys.map((dayKey) => ({ dayKey, value: byDay.get(dayKey) ?? 0 })),
      supportedRanges: ranges,
      seriesCurrency: currency || 'USD',
    }
  }, [billingHistory, usageStats?.currency])

  const effectiveRange: SpendRange = supportedRanges.includes(spendRange)
    ? spendRange
    : (supportedRanges[supportedRanges.length - 1] ?? '30d')

  const filteredDailySpendSeries = useMemo<TrendDatum[]>(() => {
    if (dailySpendAll.length === 0) return []
    const limitDays = effectiveRange === '7d' ? 7 : effectiveRange === '90d' ? 90 : 30
    const latestMs = Date.parse(`${dailySpendAll[dailySpendAll.length - 1].dayKey}T00:00:00Z`)
    const cutoffMs = latestMs - (limitDays - 1) * 86_400_000
    const inWindow = dailySpendAll.filter((d) => Date.parse(`${d.dayKey}T00:00:00Z`) >= cutoffMs)
    if (inWindow.length === 0) return []
    const map = new Map(inWindow.map((d) => [d.dayKey, d.value]))
    const startMs = Math.max(Date.parse(`${inWindow[0].dayKey}T00:00:00Z`), cutoffMs)
    const out: TrendDatum[] = []
    for (let cursor = startMs; cursor <= latestMs; cursor += 86_400_000) {
      const key = new Date(cursor).toISOString().slice(0, 10)
      const fmt = formatDayShort(key)
      out.push({
        key,
        label: fmt.full,
        axisLabel: fmt.short,
        value: map.get(key) ?? 0,
      })
    }
    return out
  }, [dailySpendAll, effectiveRange])

  // Breakdown aggregations (GPU Profile & Provider) when supported by resolved records
  const totalGpuSeconds = useMemo(
    () =>
      usageStats?.gpu_consumption_seconds ??
      enrichedRecords.reduce((sum, r) => sum + r.row.gpu_consumption_seconds, 0),
    [usageStats?.gpu_consumption_seconds, enrichedRecords],
  )

  const profileBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; gpuSec: number; workerHours: number }>()
    for (const r of enrichedRecords) {
      if (!r.gpuModel) continue
      const key = r.gpuProfileId || r.gpuModel
      const entry = map.get(key) ?? { label: r.gpuModel, gpuSec: 0, workerHours: 0 }
      entry.gpuSec += r.row.gpu_consumption_seconds
      entry.workerHours += r.row.worker_hours
      map.set(key, entry)
    }
    return [...map.values()].sort((a, b) => b.gpuSec - a.gpuSec)
  }, [enrichedRecords])

  const providerBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; gpuSec: number; workerHours: number }>()
    for (const r of enrichedRecords) {
      if (!r.providerName) continue
      const key = r.providerId || r.providerName
      const entry = map.get(key) ?? { label: r.providerName, gpuSec: 0, workerHours: 0 }
      entry.gpuSec += r.row.gpu_consumption_seconds
      entry.workerHours += r.row.worker_hours
      map.set(key, entry)
    }
    return [...map.values()].sort((a, b) => b.gpuSec - a.gpuSec)
  }, [enrichedRecords])

  // Dynamic filter options supported by current records
  const gpuProfileFilterOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of enrichedRecords) {
      if (r.gpuProfileId && r.gpuModel) map.set(r.gpuProfileId, r.gpuModel)
    }
    return [...map.entries()]
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [enrichedRecords])

  const providerFilterOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of enrichedRecords) {
      if (r.providerId && r.providerName) map.set(r.providerId, r.providerName)
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [enrichedRecords])

  const periodFilterOptions = useMemo(() => {
    const set = new Set<string>()
    for (const r of enrichedRecords) {
      if (r.usagePeriod) set.add(r.usagePeriod)
    }
    return [...set].sort()
  }, [enrichedRecords])

  const hasTimestampsOnRecords = useMemo(
    () => enrichedRecords.some((r) => Boolean(r.recordedAt)),
    [enrichedRecords],
  )

  const hasActiveFilters =
    query.trim().length > 0 ||
    profileFilter !== 'all' ||
    providerFilter !== 'all' ||
    periodFilter !== 'all'

  const clearFilters = () => {
    setQuery('')
    setProfileFilter('all')
    setProviderFilter('all')
    setPeriodFilter('all')
  }

  const filteredRecords = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matches = enrichedRecords.filter((rec) => {
      if (profileFilter !== 'all' && rec.gpuProfileId !== profileFilter) return false
      if (providerFilter !== 'all' && rec.providerId !== providerFilter) return false
      if (periodFilter !== 'all' && rec.usagePeriod !== periodFilter) return false
      if (!q) return true
      return [
        rec.recordId ?? '',
        rec.row.endpoint_name,
        rec.row.endpoint_id,
        rec.jobId ?? '',
        rec.gpuModel ?? '',
        rec.providerName ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })

    return [...matches].sort((a, b) => {
      if (sortOrder === 'date-desc' || sortOrder === 'date-asc') {
        const da = a.recordedAt ? Date.parse(a.recordedAt) || 0 : 0
        const db = b.recordedAt ? Date.parse(b.recordedAt) || 0 : 0
        if (da !== db) return sortOrder === 'date-asc' ? da - db : db - da
      }
      if (sortOrder === 'cost-desc') {
        return (b.row.cost ?? -1) - (a.row.cost ?? -1)
      }
      return b.row.gpu_consumption_seconds - a.row.gpu_consumption_seconds
    })
  }, [enrichedRecords, query, profileFilter, providerFilter, periodFilter, sortOrder])

  const usageColumns: Column<EnrichedUsageRecord>[] = [
    {
      key: 'recordId',
      header: 'Usage Record ID',
      render: (r) =>
        r.recordId ? <span className="cx-mono">{r.recordId}</span> : <span className="cx-muted">Not reported</span>,
    },
    {
      key: 'endpoint',
      header: 'Endpoint',
      render: (r) => (
        <div className="cx-srv-ep-cell">
          <span className="cx-keycell__name">{r.row.endpoint_name}</span>
          <span className="cx-mono cx-muted cx-srv-ep-cell__sub">{r.row.endpoint_id}</span>
        </div>
      ),
    },
    {
      key: 'jobId',
      header: 'Job ID',
      render: (r) =>
        r.jobId ? <span className="cx-mono">{r.jobId}</span> : <span className="cx-muted">Not reported</span>,
    },
    {
      key: 'gpuProfile',
      header: 'GPU Profile',
      render: (r) =>
        r.gpuModel ? (
          <span>
            {r.gpuModel}
            {r.profile && r.profile.vram_gb > 0 ? (
              <small className="cx-mono cx-muted"> · {r.profile.vram_gb} GB</small>
            ) : null}
          </span>
        ) : (
          <span className="cx-muted">Not reported</span>
        ),
    },
    {
      key: 'provider',
      header: 'Provider',
      render: (r) => (r.providerName ? <span>{r.providerName}</span> : <span className="cx-muted">Not reported</span>),
    },
    {
      key: 'gpuCompute',
      header: 'GPU Compute Time',
      numeric: true,
      render: (r) => <span className="cx-mono">{formatDurationSeconds(r.row.gpu_consumption_seconds)}</span>,
    },
    {
      key: 'workerHours',
      header: 'Worker Hours',
      numeric: true,
      render: (r) => <span className="cx-mono">{r.row.worker_hours.toFixed(3)} hrs</span>,
    },
    {
      key: 'cost',
      header: 'Reported Cost',
      numeric: true,
      render: (r) =>
        r.row.cost !== null && Number.isFinite(r.row.cost) ? (
          <span className="cx-mono">{formatCurrencyAmount(r.row.cost, r.row.currency)}</span>
        ) : (
          <span className="cx-muted">Not reported</span>
        ),
    },
    {
      key: 'period',
      header: 'Usage Period',
      render: (r) =>
        r.usagePeriod ? <span className="cx-mono">{r.usagePeriod}</span> : <span className="cx-muted">Not reported</span>,
    },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      render: (r) => (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            onInspectRecord({
              kind: 'usage',
              row: r.row,
              endpoint: r.endpoint,
              profile: r.profile,
              inferredPeriod: r.usagePeriod,
              inferredRecordedAt: r.recordedAt,
            })
          }
          aria-label={`View usage details for ${r.row.endpoint_name}`}
          title="View Usage Details"
        >
          <Eye size={13} /> Details
        </Button>
      ),
    },
  ]

  const billingColumns: Column<ServerlessBillingRecord>[] = [
    { key: 'period', header: 'Billing Period', render: (b) => <span className="cx-mono">{b.period_label}</span> },
    {
      key: 'ep',
      header: 'Endpoint',
      render: (b) => b.endpoint_name ?? <span className="cx-muted">All endpoints</span>,
    },
    { key: 'desc', header: 'Description', render: (b) => b.description },
    {
      key: 'amt',
      header: 'Reported Charge',
      numeric: true,
      render: (b) => <span className="cx-mono">{formatCurrencyAmount(b.amount, b.currency)}</span>,
    },
    {
      key: 'date',
      header: 'Recorded',
      render: (b) => <span className="cx-mono">{formatDeploymentTimestamp(b.recorded_at)}</span>,
    },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      render: (b) => {
        const ep = b.endpoint_name ? endpointByName.get(b.endpoint_name) ?? null : null
        const prof = ep ? profileById.get(ep.gpu_profile_id) ?? null : null
        return (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              onInspectRecord({
                kind: 'billing',
                record: b,
                endpoint: ep,
                profile: prof,
              })
            }
            aria-label={`View billing details for ${b.id}`}
            title="View Billing Record Details"
          >
            <Eye size={13} />
          </Button>
        )
      },
    },
  ]

  return (
    <div className="cx-srv-use-wrap">
      {/* ── Section 3: 4 Real Summary Cards ── */}
      <div className="cx-grid cx-grid--4" role="list" aria-label="Provider-reported serverless usage">
        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total GPU Compute Time</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Clock size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="55%" height={28} />
            ) : (
              <div className="cx-stat-card__val">
                {usageStats ? formatDurationSeconds(usageStats.gpu_consumption_seconds) : 'Not reported'}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {usageStats
                ? `Exec duration: ${formatDurationSeconds(usageStats.execution_duration_seconds)}`
                : 'No provider compute telemetry reported'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total Worker Hours</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Activity size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="55%" height={28} />
            ) : (
              <div className="cx-stat-card__val">
                {usageStats ? `${usageStats.worker_hours.toFixed(3)} hrs` : 'Not reported'}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {usageStats ? 'Active serverless worker-hours' : 'Worker telemetry unavailable'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total Jobs Processed</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Layers size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="45%" height={28} />
            ) : (
              <div className="cx-stat-card__val">
                {jobs.length > 0
                  ? formatInteger(processedJobsCount)
                  : usageStats && totalRequests > 0
                    ? formatInteger(totalRequests)
                    : usageStats
                      ? formatInteger(0)
                      : 'Not reported'}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {jobs.length > 0
                ? `${formatInteger(jobs.length)} total recorded${totalRequests > 0 ? ` · ${formatInteger(totalRequests)} requests` : ''}`
                : usageStats
                  ? totalRequests > 0
                    ? 'Provider-metered endpoint requests'
                    : '0 completed jobs recorded'
                  : 'Job count unavailable'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total Reported Spend</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Wallet size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="55%" height={28} />
            ) : (
              <div className={`cx-stat-card__val${spendSummary ? ' cx-stat-card__val--green' : ''}`}>
                {spendSummary ? formatCurrencyAmount(spendSummary.amount, spendSummary.currency) : 'Not reported'}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {ancillaryCharge !== null && usageStats?.currency
                ? `Storage & network: ${usageStats.currency} ${ancillaryCharge.toFixed(2)}`
                : spendSummary
                  ? `${spendSummary.label} (not planning rates)`
                  : 'No provider spend reported'}
            </div>
          </div>
        </Card>
      </div>

      {/* ── Refresh error warning if stale data displayed ── */}
      {usageState.status === 'error' && usageSummary ? (
        <Notice icon={<AlertTriangle size={16} />} tone="warning">
          Unable to refresh serverless usage telemetry right now. Showing last loaded provider records.
        </Notice>
      ) : null}

      {/* ── Section 4A & 4B: Usage Analytics (GPU Usage Trend + Spending Trend) ── */}
      <div className="cx-grid cx-grid--2">
        <Card aria-labelledby="cx-srv-use-gpu-trend-title">
          <CardHeader
            id="cx-srv-use-gpu-trend-title"
            title="GPU Usage Trend"
            description="Provider-reported GPU compute seconds, minutes, and worker hours over time."
            action={
              usageStats ? (
                <StatusPill tone="neutral">
                  {(usageStats.gpu_consumption_seconds / 60).toFixed(1)} GPU mins total
                </StatusPill>
              ) : undefined
            }
          />
          {initialLoading ? (
            <LoadingBlock lines={4} label="Loading GPU usage trend" />
          ) : usageState.status === 'error' && !usageSummary ? (
            <ErrorState compact error={usageState.error} onRetry={onRetryUsage} what="GPU usage telemetry" />
          ) : (
            <div className="cx-stack">
              {usageStats ? (
                <div className="cx-srv-ov-chart-meta">
                  <span className="cx-mono">
                    Total: {formatDurationSeconds(usageStats.gpu_consumption_seconds)} ({usageStats.worker_hours.toFixed(3)} worker-hrs)
                  </span>
                </div>
              ) : null}
              <EmptyState
                compact
                icon={<BarChart3 size={22} />}
                title={
                  usageStats
                    ? 'Historical GPU time-series buckets unavailable'
                    : 'No GPU usage time-series reported'
                }
                body="The backend usage endpoint reports aggregate compute totals without timestamped daily or monthly GPU-second intervals."
              />
            </div>
          )}
        </Card>

        <Card aria-labelledby="cx-srv-use-spend-trend-title">
          <CardHeader
            id="cx-srv-use-spend-trend-title"
            title="Spending Trend"
            description="Provider-reported daily spend across serverless billing records (not planning rate estimates)."
            action={
              supportedRanges.length > 0 ? (
                <div className="cx-srv-ov-ranges" role="group" aria-label="Spending trend range">
                  {supportedRanges.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={`cx-srv-ov-range-btn${effectiveRange === r ? ' is-active' : ''}`}
                      aria-pressed={effectiveRange === r}
                      onClick={() => setSpendRange(r)}
                    >
                      {r === '7d' ? '7 days' : r === '30d' ? '30 days' : '90 days'}
                    </button>
                  ))}
                </div>
              ) : undefined
            }
          />
          {initialLoading ? (
            <LoadingBlock lines={4} label="Loading spending trend" />
          ) : usageState.status === 'error' && !usageSummary ? (
            <ErrorState compact error={usageState.error} onRetry={onRetryUsage} what="spending trend" />
          ) : filteredDailySpendSeries.length > 0 ? (
            <div className="cx-srv-ov-chart-body">
              <div className="cx-srv-ov-chart-meta">
                <span>
                  Currency: <strong>{seriesCurrency}/day</strong> (provider-reported)
                </span>
              </div>
              <AreaTrendChart
                data={filteredDailySpendSeries}
                seriesLabel={`Provider-reported spend (${seriesCurrency})`}
                valueLabel={(v) => `${seriesCurrency} ${v.toFixed(2)}`}
                tickLabel={(v) => (v === 0 ? '0' : `${v.toFixed(v < 10 ? 2 : 0)}`)}
                ariaLabel={`Provider-reported daily serverless spend (${seriesCurrency})`}
                height={185}
              />
            </div>
          ) : (
            <EmptyState
              compact
              icon={<Wallet size={22} />}
              title="No provider spending trend available"
              body="Daily spend charts render automatically when timestamped provider-reported charges are returned."
            />
          )}
        </Card>
      </div>

      {/* ── Section 4C: Real Breakdown (Endpoint, GPU Profile, Provider) ── */}
      {enrichedRecords.length > 0 ? (
        <Card aria-labelledby="cx-srv-use-breakdown-title">
          <CardHeader
            id="cx-srv-use-breakdown-title"
            title="Usage Breakdown"
            description="Verified compute distribution across endpoints, resolved GPU profiles, and providers."
          />
          <div className="cx-grid cx-grid--3">
            <div className="cx-serverless-detail-box" aria-label="Breakdown by Endpoint">
              <div className="cx-serverless-form-section__head">
                <Server size={15} aria-hidden="true" />
                <h3>By Endpoint</h3>
              </div>
              <ul className="cx-srv-use-breakdown-list">
                {enrichedRecords.map((rec) => {
                  const pct =
                    totalGpuSeconds > 0
                      ? Math.round((rec.row.gpu_consumption_seconds / totalGpuSeconds) * 100)
                      : 0
                  return (
                    <li key={rec.row.endpoint_id} className="cx-srv-use-breakdown-item">
                      <div className="cx-srv-use-breakdown-item__top">
                        <span>{rec.row.endpoint_name}</span>
                        <span className="cx-mono">
                          {formatDurationSeconds(rec.row.gpu_consumption_seconds)} ({pct}%)
                        </span>
                      </div>
                      <div className="cx-srv-use-bar-track" aria-hidden="true">
                        <div className="cx-srv-use-bar-fill" style={{ width: `${Math.min(100, pct)}%` }} />
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>

            <div className="cx-serverless-detail-box" aria-label="Breakdown by GPU Profile">
              <div className="cx-serverless-form-section__head">
                <Cpu size={15} aria-hidden="true" />
                <h3>By GPU Profile</h3>
              </div>
              {profileBreakdown.length > 0 ? (
                <ul className="cx-srv-use-breakdown-list">
                  {profileBreakdown.map((item) => {
                    const pct = totalGpuSeconds > 0 ? Math.round((item.gpuSec / totalGpuSeconds) * 100) : 0
                    return (
                      <li key={item.label} className="cx-srv-use-breakdown-item">
                        <div className="cx-srv-use-breakdown-item__top">
                          <span>{item.label}</span>
                          <span className="cx-mono">
                            {formatDurationSeconds(item.gpuSec)} · {item.workerHours.toFixed(3)} hrs
                          </span>
                        </div>
                        <div className="cx-srv-use-bar-track" aria-hidden="true">
                          <div className="cx-srv-use-bar-fill" style={{ width: `${Math.min(100, pct)}%` }} />
                        </div>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className="cx-hint">GPU profile metadata unavailable for reported usage rows.</p>
              )}
            </div>

            <div className="cx-serverless-detail-box" aria-label="Breakdown by Provider">
              <div className="cx-serverless-form-section__head">
                <Layers size={15} aria-hidden="true" />
                <h3>By Provider &amp; Job Attribution</h3>
              </div>
              {providerBreakdown.length > 0 ? (
                <ul className="cx-srv-use-breakdown-list">
                  {providerBreakdown.map((item) => (
                    <li key={item.label} className="cx-srv-use-breakdown-item">
                      <div className="cx-srv-use-breakdown-item__top">
                        <span>{item.label}</span>
                        <span className="cx-mono">{formatDurationSeconds(item.gpuSec)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="cx-hint">Provider attribution unavailable for current endpoint rows.</p>
              )}
              <p className="cx-hint" style={{ marginTop: 8 }}>
                Per-job compute attribution is not reported separately by the backend.
              </p>
            </div>
          </div>
        </Card>
      ) : null}

      {/* ── Section 5 & 6: Filterable, Scrollable Usage Records Table ── */}
      <Card aria-labelledby="cx-serverless-endpoint-usage">
        <CardHeader
          id="cx-serverless-endpoint-usage"
          title="Usage Records"
          description="Verified provider-reported compute usage and spend records across your serverless endpoints."
          action={
            enrichedRecords.length > 0 ? (
              <StatusPill tone="neutral">
                {hasActiveFilters
                  ? `${formatInteger(filteredRecords.length)} of ${formatInteger(enrichedRecords.length)} shown`
                  : `${formatInteger(enrichedRecords.length)} records`}
              </StatusPill>
            ) : undefined
          }
        />

        {initialLoading ? (
          <LoadingBlock lines={5} label="Loading usage records" />
        ) : usageState.status === 'error' && !usageSummary ? (
          <ErrorState error={usageState.error} onRetry={onRetryUsage} what="usage records" />
        ) : enrichedRecords.length === 0 ? (
          <EmptyState
            compact
            icon={<Activity size={24} />}
            title="No endpoint usage reported yet"
            body={
              backendIntegrated
                ? 'Frontend estimates are never substituted for real provider usage. Usage records appear once an integrated serverless provider reports execution metering.'
                : 'Usage data is unavailable until a compatible serverless GPU provider is integrated.'
            }
          />
        ) : (
          <>
            <div className="cx-srv-ep-toolbar" role="search" aria-label="Filter usage records">
              <div className="cx-searchbox cx-srv-ep-toolbar__search">
                <Search size={16} aria-hidden="true" />
                <TextInput
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search by endpoint, job ID, or record ID…"
                  aria-label="Search usage records by endpoint or job ID"
                />
              </div>

              {gpuProfileFilterOptions.length > 0 ? (
                <Select
                  value={profileFilter}
                  onChange={(e) => setProfileFilter(e.target.value)}
                  aria-label="Filter usage records by GPU profile"
                  className="cx-filterbar__select"
                >
                  <option value="all">All GPU profiles</option>
                  {gpuProfileFilterOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              ) : null}

              {providerFilterOptions.length > 0 ? (
                <Select
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  aria-label="Filter usage records by provider"
                  className="cx-filterbar__select"
                >
                  <option value="all">All providers</option>
                  {providerFilterOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                    </option>
                  ))}
                </Select>
              ) : null}

              {periodFilterOptions.length > 0 ? (
                <Select
                  value={periodFilter}
                  onChange={(e) => setPeriodFilter(e.target.value)}
                  aria-label="Filter usage records by period"
                  className="cx-filterbar__select"
                >
                  <option value="all">All usage periods</option>
                  {periodFilterOptions.map((period) => (
                    <option key={period} value={period}>
                      {period}
                    </option>
                  ))}
                </Select>
              ) : null}

              <div className="cx-srv-ep-toolbar__sort">
                <ArrowUpDown size={14} aria-hidden="true" className="cx-muted" />
                <Select
                  value={sortOrder}
                  onChange={(e) => setSortOrder(e.target.value as UsageSortOrder)}
                  aria-label="Sort usage records"
                  className="cx-filterbar__select"
                >
                  <option value="compute-desc">Compute Time: High to Low</option>
                  <option value="cost-desc">Reported Cost: High to Low</option>
                  {hasTimestampsOnRecords ? <option value="date-desc">Date: Newest First</option> : null}
                  {hasTimestampsOnRecords ? <option value="date-asc">Date: Oldest First</option> : null}
                </Select>
              </div>

              {hasActiveFilters ? (
                <Button variant="ghost" size="sm" onClick={clearFilters} aria-label="Clear usage filters">
                  <FilterX size={14} aria-hidden="true" /> Clear Filters
                </Button>
              ) : null}
            </div>

            <DataTable
              caption="Endpoint-wise serverless usage"
              columns={usageColumns}
              rows={filteredRecords}
              rowKey={(r) => r.recordId || r.row.endpoint_id}
              empty={
                <EmptyState
                  compact
                  icon={<FilterX size={24} />}
                  title="No matching usage records"
                  body="No usage records match your active search or filter criteria. Clear filters to view all reported usage."
                  actions={
                    <Button variant="secondary" size="sm" onClick={clearFilters} aria-label="Clear usage filters">
                      Clear Filters
                    </Button>
                  }
                />
              }
            />
          </>
        )}
      </Card>

      {/* ── Section 7: Billing Information & Provider Billing History ── */}
      <Card aria-labelledby="cx-serverless-billing-history">
        <CardHeader
          id="cx-serverless-billing-history"
          title="Billing Information"
          description="Provider-reported serverless charges and workspace billing linkage."
          action={
            <ButtonLink to="/dashboard/app/billing" variant="secondary" size="sm">
              <Wallet size={14} aria-hidden="true" /> Billing &amp; Wallet
            </ButtonLink>
          }
        />

        <div className="cx-stack">
          <div className="cx-serverless-detail-box" aria-label="Billing telemetry overview">
            <dl className="cx-deploy-details-dl">
              <div>
                <dt>BILLING CURRENCY</dt>
                <dd className="cx-mono">{resolvedCurrency || 'Not reported'}</dd>
              </div>
              <div>
                <dt>REPORTED PROVIDER CHARGES</dt>
                <dd className="cx-mono">
                  {spendSummary ? formatCurrencyAmount(spendSummary.amount, spendSummary.currency) : 'Not reported'}
                </dd>
              </div>
              <div>
                <dt>STORAGE &amp; NETWORK CHARGES</dt>
                <dd className="cx-mono">
                  {ancillaryCharge !== null && usageStats?.currency
                    ? `${usageStats.currency} ${ancillaryCharge.toFixed(2)}`
                    : 'Not reported'}
                </dd>
              </div>
              <div>
                <dt>INVOICES &amp; PAYMENT STATUS</dt>
                <dd>Managed in Billing &amp; Wallet (not returned per serverless usage call)</dd>
              </div>
            </dl>
          </div>

          <Notice icon={<Info size={16} />} tone="info">
            GPU consumption, provider-reported spend, and customer wallet billing are tracked separately and do not always reflect the same amount. Workspace wallet balances, payment status, and invoices remain in Billing &amp; Wallet.
          </Notice>

          {initialLoading ? (
            <LoadingBlock lines={4} label="Loading billing records" />
          ) : usageState.status === 'error' && !usageSummary ? (
            <ErrorState error={usageState.error} onRetry={onRetryUsage} what="billing records" />
          ) : (
            <DataTable
              caption="Serverless billing history"
              columns={billingColumns}
              rows={billingHistory}
              rowKey={(b) => b.id}
              stackOnMobile
              empty={
                <EmptyState
                  compact
                  icon={<Wallet size={22} />}
                  title="No serverless billing records yet"
                  body="Billing information is not yet available from an integrated serverless provider. Provider-billed serverless charges will appear here alongside your workspace wallet ledger."
                />
              }
            />
          )}
        </div>
      </Card>
    </div>
  )
}
