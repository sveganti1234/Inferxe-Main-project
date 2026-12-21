/**
 * Serverless GPU Overview Section — executive infrastructure dashboard view sharing the
 * same underlying `/api/v1/serverless/*` queries used across all five workspace tabs.
 *
 * Strictly zero fabricated data: distinguishes 0 from unavailable (`null`), omits range
 * filters when timestamped provider history does not cover them, and handles loading/error/empty states.
 */
import { useMemo, useState } from 'react'
import {
  Activity,
  AlertCircle,
  BarChart3,
  Clock,
  Cpu,
  ExternalLink,
  Eye,
  Layers,
  PauseCircle,
  Plus,
  Send,
  Wallet,
  Zap,
} from 'lucide-react'
import { formatDeploymentTimestamp, formatInteger, humaniseCode } from '../data/selectors'
import {
  formatDurationSeconds,
  type ServerlessEndpoint,
  type ServerlessJob,
  type ServerlessJobStatus,
  type ServerlessUsageSummary,
} from '../data/serverless'
import type { ResourceState } from '../data/useAsyncResource'
import { getSection, sectionHref } from '../navigation'
import { AreaTrendChart, type TrendDatum } from './AreaTrendChart'
import { Dialog } from './Dialog'
import { Button, ButtonLink, Card, CardHeader, StatusPill, type PillTone } from './primitives'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from './states'

type UsageRange = '7d' | '30d' | '90d'

interface StatusBucket {
  key: 'ready' | 'deploying' | 'paused' | 'failed'
  label: string
  count: number
  color: string
}

function endpointStatusTone(status: string): PillTone {
  const s = status.toLowerCase()
  if (s === 'active') return 'success'
  if (s === 'queued' || s === 'deploying' || s === 'scaling' || s === 'degraded') return 'warning'
  if (s === 'failed' || s === 'deleted') return 'danger'
  return 'neutral'
}

function jobStatusTone(status: ServerlessJobStatus): PillTone {
  if (status === 'Completed') return 'success'
  if (status === 'Queued' || status === 'Starting' || status === 'Running') return 'warning'
  if (status === 'Failed' || status === 'Timed Out') return 'danger'
  return 'neutral'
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
    full: dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }),
  }
}

export function ServerlessOverviewSection({
  endpointsState,
  jobsState,
  usageState,
  endpoints,
  jobs,
  usageSummary,
  onRetryEndpoints,
  onRetryJobs,
  onRetryUsage,
  onCreateEndpoint,
  onSubmitJob,
  onViewEndpoint,
}: {
  endpointsState: ResourceState<{ backendIntegrated: boolean; supportedProviders: string[]; endpoints: ServerlessEndpoint[] }>
  jobsState: ResourceState<{ backendIntegrated: boolean; jobs: ServerlessJob[] }>
  usageState: ResourceState<ServerlessUsageSummary>
  endpoints: ServerlessEndpoint[]
  jobs: ServerlessJob[]
  usageSummary: ServerlessUsageSummary | null
  onRetryEndpoints: () => void
  onRetryJobs: () => void
  onRetryUsage: () => void
  onCreateEndpoint: () => void
  onSubmitJob: () => void
  onViewEndpoint: (endpoint: ServerlessEndpoint) => void
}) {
  const [hoveredBucket, setHoveredBucket] = useState<StatusBucket['key'] | null>(null)
  const [usageRange, setUsageRange] = useState<UsageRange>('30d')
  const [inspectedJob, setInspectedJob] = useState<ServerlessJob | null>(null)

  const usageStats = usageSummary?.usage ?? null

  // 1. Summary Card Calculations (strictly real backend counts)
  const readyEndpoints = useMemo(() => endpoints.filter((ep) => ep.status === 'active'), [endpoints])
  const deployingCount = useMemo(
    () => endpoints.filter((ep) => ep.status === 'queued' || ep.status === 'deploying' || ep.status === 'scaling').length,
    [endpoints],
  )
  const pausedCount = useMemo(() => endpoints.filter((ep) => ep.status === 'paused').length, [endpoints])
  const failedCount = useMemo(
    () => endpoints.filter((ep) => ep.status === 'failed' || ep.status === 'degraded').length,
    [endpoints],
  )
  const activeWorkersCount = useMemo(
    () => endpoints.reduce((sum, ep) => sum + ep.active_workers, 0),
    [endpoints],
  )
  const readinessPct = endpoints.length > 0 ? Math.round((readyEndpoints.length / endpoints.length) * 100) : null

  const runningJobsCount = useMemo(
    () => jobs.filter((job) => job.status === 'Running' || job.status === 'Starting').length,
    [jobs],
  )
  const queuedJobsCount = useMemo(() => jobs.filter((job) => job.status === 'Queued').length, [jobs])

  const eligibleJobEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.supported_actions.includes('submit_job') && ep.status !== 'paused' && ep.status !== 'deleted'),
    [endpoints],
  )

  // 2. Endpoint Status Distribution Donut Buckets
  const statusBuckets = useMemo<StatusBucket[]>(
    () => [
      { key: 'ready', label: 'Ready', count: readyEndpoints.length, color: 'var(--cx-accent-3)' },
      { key: 'deploying', label: 'Initializing / Deploying', count: deployingCount, color: 'var(--cx-warn)' },
      { key: 'paused', label: 'Paused', count: pausedCount, color: 'var(--cx-text-3)' },
      { key: 'failed', label: 'Failed', count: failedCount, color: 'var(--cx-danger)' },
    ],
    [readyEndpoints.length, deployingCount, pausedCount, failedCount],
  )

  const donutGeometry = useMemo(() => {
    const total = endpoints.length
    if (total === 0) return []
    const radius = 44
    const circumference = 2 * Math.PI * radius
    let offset = 0
    return statusBuckets
      .filter((b) => b.count > 0)
      .map((bucket) => {
        const dash = (bucket.count / total) * circumference
        const slice = {
          ...bucket,
          pct: Math.round((bucket.count / total) * 100),
          dashArray: `${dash} ${circumference - dash}`,
          dashOffset: -offset,
        }
        offset += dash
        return slice
      })
  }, [endpoints.length, statusBuckets])

  // 3. Time-Series Analytics from real provider-reported billing_history
  const { dailyAll, supportedRanges, seriesCurrency } = useMemo(() => {
    const history = usageSummary?.billing_history ?? []
    const byDay = new Map<string, number>()
    let currency: string | null = usageStats?.currency ?? null

    for (const item of history) {
      if (!Number.isFinite(item.amount)) continue
      const dayKey = toUtcDayKey(item.recorded_at || item.period_label)
      if (!dayKey) continue
      if (!currency && item.currency) currency = item.currency
      byDay.set(dayKey, Number(((byDay.get(dayKey) ?? 0) + item.amount).toFixed(6)))
    }

    const sortedKeys = [...byDay.keys()].sort()
    if (sortedKeys.length === 0) {
      return { dailyAll: [] as Array<{ dayKey: string; value: number }>, supportedRanges: [] as UsageRange[], seriesCurrency: currency }
    }

    const firstMs = Date.parse(`${sortedKeys[0]}T00:00:00Z`)
    const lastMs = Date.parse(`${sortedKeys[sortedKeys.length - 1]}T00:00:00Z`)
    const spanDays = Number.isFinite(firstMs) && Number.isFinite(lastMs) ? Math.round((lastMs - firstMs) / 86_400_000) + 1 : 1
    const ranges: UsageRange[] = spanDays > 30 ? ['7d', '30d', '90d'] : ['7d', '30d']

    return {
      dailyAll: sortedKeys.map((dayKey) => ({ dayKey, value: byDay.get(dayKey) ?? 0 })),
      supportedRanges: ranges,
      seriesCurrency: currency || 'USD',
    }
  }, [usageSummary, usageStats?.currency])

  const effectiveRange: UsageRange = supportedRanges.includes(usageRange)
    ? usageRange
    : (supportedRanges[supportedRanges.length - 1] ?? '30d')

  const filteredDailySeries = useMemo<TrendDatum[]>(() => {
    if (dailyAll.length === 0) return []
    const limitDays = effectiveRange === '7d' ? 7 : effectiveRange === '90d' ? 90 : 30
    const latestMs = Date.parse(`${dailyAll[dailyAll.length - 1].dayKey}T00:00:00Z`)
    const cutoffMs = latestMs - (limitDays - 1) * 86_400_000
    const inWindow = dailyAll.filter((d) => Date.parse(`${d.dayKey}T00:00:00Z`) >= cutoffMs)
    const map = new Map(inWindow.map((d) => [d.dayKey, d.value]))

    // Build continuous UTC date series across the filtered span (up to window length or first record inside window)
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
  }, [dailyAll, effectiveRange])

  // 4. Recent Activity & Recent Jobs
  const endpointById = useMemo(() => new Map(endpoints.map((ep) => [ep.id, ep])), [endpoints])

  const recentEvents = useMemo(
    () =>
      endpoints
        .flatMap((ep) =>
          ep.recent_events.map((ev) => ({
            ...ev,
            endpoint: ep,
          })),
        )
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .slice(0, 6),
    [endpoints],
  )

  const recentJobs = useMemo(
    () => [...jobs].sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at)).slice(0, 5),
    [jobs],
  )

  const endpointsInitialLoading = endpointsState.status === 'loading' && !endpointsState.data
  const jobsInitialLoading = jobsState.status === 'loading' && !jobsState.data
  const usageInitialLoading = usageState.status === 'loading' && !usageSummary

  const endpointBreakdownSummary = useMemo(() => {
    if (endpoints.length === 0) return 'No endpoints deployed yet'
    const parts: string[] = [`${readyEndpoints.length} ready`]
    if (deployingCount > 0) parts.push(`${deployingCount} deploying`)
    if (pausedCount > 0) parts.push(`${pausedCount} paused`)
    if (failedCount > 0) parts.push(`${failedCount} failed`)
    return parts.join(' · ')
  }, [endpoints.length, readyEndpoints.length, deployingCount, pausedCount, failedCount])

  return (
    <div className="cx-srv-ov">
      {/* ── Summary Statistic Cards (4 columns -> 2 -> 1) ── */}
      <div className="cx-grid cx-grid--4" role="list" aria-label="Serverless GPU overview">
        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total Endpoints</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Layers size={16} />
              </span>
            </div>
            {endpointsInitialLoading ? (
              <Skeleton width="55%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(endpoints.length)}</div>
            )}
            <div className="cx-stat-card__hint">{endpointBreakdownSummary}</div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Ready Endpoints</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Zap size={16} />
              </span>
            </div>
            {endpointsInitialLoading ? (
              <Skeleton width="55%" height={28} />
            ) : (
              <div className="cx-srv-ov-stat__row">
                <span className="cx-stat-card__val cx-stat-card__val--green">{formatInteger(readyEndpoints.length)}</span>
                {readinessPct !== null ? <StatusPill tone="success">{readinessPct}% ready</StatusPill> : null}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {activeWorkersCount} active worker{activeWorkersCount === 1 ? '' : 's'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Running Jobs</span>
              <span className="cx-stat-icon-wrap cx-srv-ov-stat__icon--amber" aria-hidden="true">
                <Activity size={16} />
              </span>
            </div>
            {jobsInitialLoading ? (
              <Skeleton width="55%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(runningJobsCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {queuedJobsCount} queued · {formatInteger(jobs.length)} total recorded
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">GPU Consumption</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Cpu size={16} />
              </span>
            </div>
            {usageInitialLoading ? (
              <Skeleton width="65%" height={28} />
            ) : usageStats ? (
              <div className="cx-stat-card__val">{formatDurationSeconds(usageStats.gpu_consumption_seconds)}</div>
            ) : (
              <div className="cx-stat__value cx-stat__value--empty cx-stat__value--sm">Not reported</div>
            )}
            <div className="cx-stat-card__hint">
              {usageStats
                ? `GPU compute time · ${usageStats.worker_hours.toFixed(2)} worker-hrs`
                : 'Provider telemetry unavailable'}
            </div>
          </div>
        </Card>
      </div>

      {/* ── Contextual Quick Actions ── */}
      <nav className="cx-srv-ov-actions" aria-label="Serverless quick actions">
        <span className="cx-srv-ov-actions__label">Quick actions</span>
        <div className="cx-srv-ov-actions__group">
          <Button variant="secondary" size="sm" onClick={onCreateEndpoint}>
            <Plus size={14} aria-hidden="true" /> Create Endpoint
          </Button>
          {eligibleJobEndpoints.length > 0 ? (
            <Button variant="primary" size="sm" onClick={onSubmitJob}>
              <Send size={14} aria-hidden="true" /> Submit Job
            </Button>
          ) : null}
          <ButtonLink to={sectionHref(getSection('serverless-endpoints'))} variant="ghost" size="sm">
            View All Endpoints
          </ButtonLink>
          <ButtonLink to={sectionHref(getSection('serverless-jobs'))} variant="ghost" size="sm">
            View All Jobs
          </ButtonLink>
        </div>
      </nav>

      {/* ── Visualization Row: Status Distribution Donut + GPU Usage Analytics ── */}
      <div className="cx-srv-ov-analytics">
        <Card aria-labelledby="cx-srv-ov-dist-title">
          <CardHeader
            id="cx-srv-ov-dist-title"
            title="Endpoint Status Distribution"
            description="Current lifecycle breakdown across deployed endpoints."
            action={
              endpoints.length > 0 ? <StatusPill tone="neutral">{formatInteger(endpoints.length)} total</StatusPill> : undefined
            }
          />
          {endpointsInitialLoading ? (
            <LoadingBlock lines={4} label="Loading endpoint status distribution" />
          ) : endpointsState.status === 'error' && !endpointsState.data ? (
            <ErrorState compact error={endpointsState.error} onRetry={onRetryEndpoints} what="endpoint distribution" />
          ) : endpoints.length === 0 ? (
            <EmptyState
              compact
              icon={<Layers size={22} />}
              title="No endpoints to visualize"
              body="Deploy a serverless endpoint to track Ready, Deploying, Paused, and Failed states."
            />
          ) : (
            <div className="cx-srv-ov-donut-wrap">
              <div className="cx-srv-ov-donut">
                <svg
                  viewBox="0 0 120 120"
                  role="img"
                  aria-label={`Endpoint status distribution: ${statusBuckets.map((b) => `${b.count} ${b.label}`).join(', ')}`}
                >
                  <circle cx="60" cy="60" r="44" fill="none" className="cx-srv-ov-donut__track" strokeWidth="14" />
                  {donutGeometry.map((slice) => (
                    <circle
                      key={slice.key}
                      cx="60"
                      cy="60"
                      r="44"
                      fill="none"
                      stroke={slice.color}
                      strokeWidth={hoveredBucket === slice.key ? '16' : '14'}
                      strokeDasharray={slice.dashArray}
                      strokeDashoffset={slice.dashOffset}
                      transform="rotate(-90 60 60)"
                      className="cx-srv-ov-donut__seg"
                      onPointerEnter={() => setHoveredBucket(slice.key)}
                      onPointerLeave={() => setHoveredBucket(null)}
                    />
                  ))}
                </svg>
                <div className="cx-srv-ov-donut__center">
                  <strong>{formatInteger(endpoints.length)}</strong>
                  <span>{endpoints.length === 1 ? 'Endpoint' : 'Endpoints'}</span>
                </div>
              </div>

              <ul className="cx-srv-ov-legend" aria-label="Endpoint status counts">
                {statusBuckets.map((bucket) => {
                  const pct = endpoints.length > 0 ? Math.round((bucket.count / endpoints.length) * 100) : 0
                  return (
                    <li
                      key={bucket.key}
                      className={`cx-srv-ov-legend__item${hoveredBucket === bucket.key ? ' is-highlighted' : ''}`}
                      onPointerEnter={() => setHoveredBucket(bucket.key)}
                      onPointerLeave={() => setHoveredBucket(null)}
                    >
                      <span className="cx-srv-ov-legend__dot" style={{ background: bucket.color }} aria-hidden="true" />
                      <span className="cx-srv-ov-legend__label">{bucket.label}</span>
                      <span className="cx-srv-ov-legend__count cx-mono">
                        {formatInteger(bucket.count)}
                        <small> ({pct}%)</small>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </Card>

        <Card aria-labelledby="cx-srv-ov-usage-title">
          <CardHeader
            id="cx-srv-ov-usage-title"
            title="GPU Usage Analytics"
            description="Actual provider-reported daily serverless consumption and compute duration."
            action={
              supportedRanges.length > 0 ? (
                <div className="cx-srv-ov-ranges" role="group" aria-label="Usage time range">
                  {supportedRanges.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={`cx-srv-ov-range-btn${effectiveRange === r ? ' is-active' : ''}`}
                      aria-pressed={effectiveRange === r}
                      onClick={() => setUsageRange(r)}
                    >
                      {r === '7d' ? '7 days' : r === '30d' ? '30 days' : '90 days'}
                    </button>
                  ))}
                </div>
              ) : undefined
            }
          />
          {usageInitialLoading ? (
            <LoadingBlock lines={5} label="Loading GPU usage analytics" />
          ) : usageState.status === 'error' && !usageSummary ? (
            <ErrorState compact error={usageState.error} onRetry={onRetryUsage} what="GPU usage telemetry" />
          ) : filteredDailySeries.length > 0 ? (
            <div className="cx-srv-ov-chart-body">
              <div className="cx-srv-ov-chart-meta">
                <span>
                  Unit: <strong>{seriesCurrency}/day</strong>
                </span>
                {usageStats ? (
                  <span className="cx-mono">
                    Total GPU: {formatDurationSeconds(usageStats.gpu_consumption_seconds)} · {usageStats.worker_hours.toFixed(3)} worker-hrs
                  </span>
                ) : null}
              </div>
              <AreaTrendChart
                data={filteredDailySeries}
                seriesLabel={`Provider-reported spend (${seriesCurrency})`}
                valueLabel={(v) => `${seriesCurrency} ${v.toFixed(2)}`}
                tickLabel={(v) => (v === 0 ? '0' : `${v.toFixed(v < 10 ? 2 : 0)}`)}
                ariaLabel={`Provider-reported daily serverless usage over the last ${effectiveRange === '7d' ? '7 days' : effectiveRange === '90d' ? '90 days' : '30 days'}`}
                height={185}
              />
            </div>
          ) : usageStats && (usageStats.gpu_consumption_seconds > 0 || (usageSummary?.endpoint_usage.length ?? 0) > 0) ? (
            <div className="cx-stack">
              <div className="cx-srv-ov-chart-meta">
                <span className="cx-mono">
                  Reported GPU time: {formatDurationSeconds(usageStats.gpu_consumption_seconds)} ({usageStats.worker_hours.toFixed(3)} worker-hrs)
                </span>
              </div>
              <EmptyState
                compact
                icon={<BarChart3 size={22} />}
                title="Daily time-series buckets unavailable"
                body="The connected provider reported total consumption without timestamped daily intervals."
              />
            </div>
          ) : (
            <EmptyState
              compact
              icon={<Wallet size={22} />}
              title="No provider usage telemetry reported"
              body="Daily GPU consumption analytics appear once a connected serverless provider records usage."
            />
          )}
        </Card>
      </div>

      {/* ── Activity & Recent Jobs Panels ── */}
      <div className="cx-grid cx-grid--2 cx-section">
        <Card aria-labelledby="cx-srv-overview-activity">
          <CardHeader
            id="cx-srv-overview-activity"
            title="Recent Endpoint Activity"
            description="Chronological lifecycle updates across your serverless endpoints."
            action={
              <ButtonLink to={sectionHref(getSection('serverless-endpoints'))} variant="ghost" size="sm">
                View all
              </ButtonLink>
            }
          />
          {endpointsInitialLoading ? (
            <LoadingBlock lines={4} label="Loading endpoint activity" />
          ) : endpointsState.status === 'error' && !endpointsState.data ? (
            <ErrorState compact error={endpointsState.error} onRetry={onRetryEndpoints} what="endpoint activity" />
          ) : recentEvents.length === 0 ? (
            <EmptyState
              compact
              icon={<Zap size={22} />}
              title="No endpoint activity yet"
              body="Endpoint creation, scaling, pause, and failure updates will appear here in chronological order."
            />
          ) : (
            <ul className="cx-activity">
              {recentEvents.map((ev) => {
                const tone = endpointStatusTone(ev.endpoint.status)
                return (
                  <li key={ev.id} className="cx-activity__row">
                    <span className="cx-activity__icon" aria-hidden="true">
                      {ev.endpoint.status === 'paused' ? (
                        <PauseCircle size={15} />
                      ) : ev.endpoint.status === 'failed' || ev.endpoint.status === 'degraded' ? (
                        <AlertCircle size={15} />
                      ) : (
                        <Zap size={15} />
                      )}
                    </span>
                    <div className="cx-activity__text">
                      <div className="cx-activity__title cx-srv-ov-item-head">
                        <span>{ev.endpoint.name}</span>
                        <StatusPill tone={tone} dot>
                          {humaniseCode(ev.endpoint.status)}
                        </StatusPill>
                      </div>
                      <div className="cx-activity__detail">{ev.message}</div>
                      <div className="cx-activity__detail cx-mono">{formatDeploymentTimestamp(ev.created_at)}</div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onViewEndpoint(ev.endpoint)}
                      aria-label={`View endpoint ${ev.endpoint.name}`}
                    >
                      <ExternalLink size={13} aria-hidden="true" /> View
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </Card>

        <Card aria-labelledby="cx-srv-overview-jobs">
          <CardHeader
            id="cx-srv-overview-jobs"
            title="Recent Jobs"
            description="Latest workload executions across your serverless endpoints."
            action={
              <ButtonLink to={sectionHref(getSection('serverless-jobs'))} variant="ghost" size="sm">
                View All
              </ButtonLink>
            }
          />
          {jobsInitialLoading ? (
            <LoadingBlock lines={4} label="Loading recent jobs" />
          ) : jobsState.status === 'error' && !jobsState.data ? (
            <ErrorState compact error={jobsState.error} onRetry={onRetryJobs} what="recent jobs" />
          ) : recentJobs.length === 0 ? (
            <EmptyState
              compact
              icon={<Clock size={22} />}
              title="No recent jobs"
              body="Individual job executions, durations, and statuses will appear here once workloads are submitted."
            />
          ) : (
            <ul className="cx-activity">
              {recentJobs.map((job) => (
                <li key={job.job_id} className="cx-activity__row">
                  <span className="cx-activity__icon" aria-hidden="true">
                    <Activity size={15} />
                  </span>
                  <div className="cx-activity__text">
                    <div className="cx-activity__title cx-srv-ov-item-head">
                      <span className="cx-mono">{job.job_id}</span>
                      <StatusPill tone={jobStatusTone(job.status)} dot>
                        {job.status}
                      </StatusPill>
                    </div>
                    <div className="cx-activity__detail">
                      {job.endpoint_name} · {formatDurationSeconds(job.duration_seconds)}
                    </div>
                    <div className="cx-activity__detail cx-mono">{formatDeploymentTimestamp(job.submitted_at)}</div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setInspectedJob(job)}
                    aria-label={`View details for job ${job.job_id}`}
                  >
                    <Eye size={13} aria-hidden="true" /> Details
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {/* ── Job Quick-Inspection Dialog ── */}
      <Dialog
        open={inspectedJob !== null}
        onClose={() => setInspectedJob(null)}
        size="wide"
        title={`Job · ${inspectedJob?.job_id ?? ''}`}
        description={inspectedJob ? `${inspectedJob.endpoint_name} · ${inspectedJob.status}` : undefined}
        footer={
          <div className="cx-serverless-details-foot">
            <div className="cx-serverless-details-foot__actions">
              {inspectedJob && endpointById.has(inspectedJob.endpoint_id) ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const ep = endpointById.get(inspectedJob.endpoint_id)
                    setInspectedJob(null)
                    if (ep) onViewEndpoint(ep)
                  }}
                >
                  Open Endpoint Details
                </Button>
              ) : null}
              <ButtonLink to={sectionHref(getSection('serverless-jobs'))} variant="ghost" size="sm">
                Go to Jobs
              </ButtonLink>
            </div>
            <Button variant="secondary" onClick={() => setInspectedJob(null)}>
              Close
            </Button>
          </div>
        }
      >
        {inspectedJob ? (
          <div className="cx-deploy-details-content">
            <dl className="cx-deploy-details-dl">
              <div>
                <dt>JOB ID</dt>
                <dd className="cx-mono">{inspectedJob.job_id}</dd>
              </div>
              <div>
                <dt>ENDPOINT</dt>
                <dd>{inspectedJob.endpoint_name}</dd>
              </div>
              <div>
                <dt>STATUS</dt>
                <dd>
                  <StatusPill tone={jobStatusTone(inspectedJob.status)} dot>
                    {inspectedJob.status}
                  </StatusPill>
                </dd>
              </div>
              <div>
                <dt>DURATION &amp; SUBMITTED</dt>
                <dd className="cx-mono">
                  {formatDurationSeconds(inspectedJob.duration_seconds)} · {formatDeploymentTimestamp(inspectedJob.submitted_at)}
                </dd>
              </div>
            </dl>
            {inspectedJob.error ? (
              <section className="cx-serverless-detail-box" aria-label="Job error">
                <h3>Error</h3>
                <pre className="cx-deploy-curl-code">{inspectedJob.error}</pre>
              </section>
            ) : inspectedJob.result !== null && inspectedJob.result !== undefined ? (
              <section className="cx-serverless-detail-box" aria-label="Job output">
                <h3>Output</h3>
                <pre className="cx-deploy-curl-code">
                  {typeof inspectedJob.result === 'string'
                    ? inspectedJob.result
                    : JSON.stringify(inspectedJob.result, null, 2)}
                </pre>
              </section>
            ) : (
              <p className="cx-hint">No output payload recorded for this job.</p>
            )}
          </div>
        ) : null}
      </Dialog>
    </div>
  )
}
