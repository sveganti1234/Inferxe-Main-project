/**
 * Serverless GPU — Jobs Workspace Section
 *
 * Manages serverless workload execution tracking, filtering, inspection,
 * logs/results viewing, cancellation confirmation, and capability-gated submission
 * reusing live `/api/v1/serverless/*` state from ServerlessGpusPage.
 */
import { useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Eye,
  FileText,
  FilterX,
  Layers,
  RefreshCw,
  Search,
  Send,
  Server,
  Square,
  Terminal,
} from 'lucide-react'
import { formatDeploymentTimestamp, formatInteger } from '../data/selectors'
import {
  formatDurationSeconds,
  providerSupportsCapability,
  type ServerlessCapabilitiesSummary,
  type ServerlessEndpoint,
  type ServerlessJob,
  type ServerlessJobStatus,
} from '../data/serverless'
import type { ResourceState } from '../data/useAsyncResource'
import { getSection, sectionHref } from '../navigation'
import { Select, TextInput } from './controls'
import { Button, ButtonLink, Card, CardHeader, DataTable, Notice, StatusPill, type Column, type PillTone } from './primitives'
import { isActiveJobStatus } from './ServerlessJobDetailsDialog'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from './states'

export type JobSortOrder = 'newest' | 'oldest'

// Strictly matches backend ServerlessJobStatus values
const BACKEND_JOB_STATUSES: Array<'all' | ServerlessJobStatus> = [
  'all',
  'Queued',
  'Starting',
  'Running',
  'Completed',
  'Failed',
  'Timed Out',
  'Cancelled',
]

function jobStatusTone(status: ServerlessJobStatus): PillTone {
  if (status === 'Completed') return 'success'
  if (status === 'Queued' || status === 'Starting' || status === 'Running') return 'warning'
  if (status === 'Failed' || status === 'Timed Out') return 'danger'
  return 'neutral'
}

export function ServerlessJobsSection({
  jobsState,
  capabilitiesState,
  capabilities,
  endpoints,
  jobs,
  backendIntegrated,
  canSubmitJob,
  busyJobId,
  onRetryJobs,
  onSubmitJob,
  onViewDetails,
  onOpenLogs,
  onRefreshJob,
  onRequestCancelJob,
}: {
  jobsState: ResourceState<{ backendIntegrated: boolean; jobs: ServerlessJob[] }>
  capabilitiesState: ResourceState<ServerlessCapabilitiesSummary>
  capabilities: ServerlessCapabilitiesSummary
  endpoints: ServerlessEndpoint[]
  jobs: ServerlessJob[]
  backendIntegrated: boolean
  canSubmitJob: boolean
  busyJobId: string | null
  onRetryJobs: () => void
  onSubmitJob: () => void
  onViewDetails: (job: ServerlessJob) => void
  onOpenLogs: (job: ServerlessJob) => void
  onRefreshJob: (job: ServerlessJob) => void
  onRequestCancelJob: (job: ServerlessJob) => void
}) {
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | ServerlessJobStatus>('all')
  const [endpointFilter, setEndpointFilter] = useState<string>('all')
  const [profileFilter, setProfileFilter] = useState<string>('all')
  const [sortOrder, setSortOrder] = useState<JobSortOrder>('newest')
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const initialLoading = jobsState.status === 'loading' && !jobsState.data

  const endpointById = useMemo(
    () => new Map(endpoints.map((ep) => [ep.id, ep])),
    [endpoints],
  )

  const profileById = useMemo(
    () => new Map(capabilities.profiles.map((p) => [p.profile_id, p])),
    [capabilities.profiles],
  )

  const providerById = useMemo(() => {
    const map = new Map(capabilities.providers.map((p) => [p.provider_id, p]))
    for (const p of capabilities.supported_providers) {
      if (!map.has(p.provider_id)) map.set(p.provider_id, p)
    }
    return map
  }, [capabilities.providers, capabilities.supported_providers])

  // Real summary card counts derived strictly from reported jobs
  const runningCount = useMemo(
    () => jobs.filter((j) => j.status === 'Running' || j.status === 'Starting').length,
    [jobs],
  )
  const queuedCount = useMemo(
    () => jobs.filter((j) => j.status === 'Queued').length,
    [jobs],
  )
  const completedCount = useMemo(
    () => jobs.filter((j) => j.status === 'Completed').length,
    [jobs],
  )
  const failedOnlyCount = useMemo(
    () => jobs.filter((j) => j.status === 'Failed').length,
    [jobs],
  )
  const timedOutCount = useMemo(
    () => jobs.filter((j) => j.status === 'Timed Out').length,
    [jobs],
  )
  const failedCount = failedOnlyCount + timedOutCount

  const endpointOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const ep of endpoints) {
      map.set(ep.id, ep.name)
    }
    for (const j of jobs) {
      if (j.endpoint_id && !map.has(j.endpoint_id)) {
        map.set(j.endpoint_id, j.endpoint_name || j.endpoint_id)
      }
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [endpoints, jobs])

  const gpuProfileOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const j of jobs) {
      const ep = endpointById.get(j.endpoint_id)
      if (ep?.gpu_profile_id && !map.has(ep.gpu_profile_id)) {
        map.set(ep.gpu_profile_id, ep.gpu_model || ep.gpu_profile_id)
      }
    }
    return [...map.entries()]
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [jobs, endpointById])

  const hasActiveFilters =
    query.trim().length > 0 ||
    statusFilter !== 'all' ||
    endpointFilter !== 'all' ||
    profileFilter !== 'all'

  const clearFilters = () => {
    setQuery('')
    setStatusFilter('all')
    setEndpointFilter('all')
    setProfileFilter('all')
  }

  const filteredJobs = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matches = jobs.filter((job) => {
      if (statusFilter !== 'all' && job.status !== statusFilter) return false
      if (endpointFilter !== 'all' && job.endpoint_id !== endpointFilter) return false
      if (profileFilter !== 'all') {
        const ep = endpointById.get(job.endpoint_id)
        if (!ep || ep.gpu_profile_id !== profileFilter) return false
      }
      if (!q) return true
      const ep = endpointById.get(job.endpoint_id)
      return [
        job.job_id,
        job.provider_job_id ?? '',
        job.job_name ?? '',
        job.endpoint_name,
        job.status,
        ep?.gpu_model ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })

    return [...matches].sort((a, b) => {
      const da = Date.parse(a.submitted_at) || 0
      const db = Date.parse(b.submitted_at) || 0
      return sortOrder === 'oldest' ? da - db : db - da
    })
  }, [jobs, query, statusFilter, endpointFilter, profileFilter, sortOrder, endpointById])

  const copyJobId = async (jobId: string) => {
    try {
      await navigator.clipboard.writeText(jobId)
      setCopiedId(jobId)
      window.setTimeout(() => setCopiedId(null), 1800)
    } catch {
      // clipboard unavailable
    }
  }

  const columns: Column<ServerlessJob>[] = [
    {
      key: 'jobId',
      header: 'Job ID',
      render: (j) => (
        <div className="cx-srv-ep-cell">
          <div className="cx-srv-ep-cell__idrow">
            <span className="cx-mono" title={j.job_id}>
              {j.job_id}
            </span>
            <button
              type="button"
              className="cx-iconbtn-sm"
              onClick={() => void copyJobId(j.job_id)}
              aria-label={`Copy job ID ${j.job_id}`}
              title="Copy Job ID"
            >
              {copiedId === j.job_id ? <Check size={12} /> : <Copy size={12} />}
            </button>
          </div>
          {j.provider_job_id && j.provider_job_id !== j.job_id ? (
            <span className="cx-mono cx-muted cx-srv-ep-cell__sub" title={`Provider Job ID: ${j.provider_job_id}`}>
              Provider ID: {j.provider_job_id}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'jobName',
      header: 'Job Name',
      render: (j) =>
        j.job_name?.trim() ? (
          <span>{j.job_name.trim()}</span>
        ) : (
          <span className="cx-muted">Not reported</span>
        ),
    },
    {
      key: 'endpoint',
      header: 'Endpoint',
      render: (j) => {
        const ep = endpointById.get(j.endpoint_id)
        return (
          <div className="cx-srv-ep-iconrow">
            <Server size={14} className="cx-srv-ep-iconrow__ico" aria-hidden="true" />
            <div>
              <div>{j.endpoint_name}</div>
              <small className="cx-mono cx-muted">
                {ep ? `${ep.provider_name} · ${ep.region}` : j.provider_id || j.endpoint_id}
              </small>
            </div>
          </div>
        )
      },
    },
    {
      key: 'gpuProfile',
      header: 'GPU Profile',
      render: (j) => {
        const ep = endpointById.get(j.endpoint_id)
        const profile = ep ? profileById.get(ep.gpu_profile_id) : undefined
        const gpuLabel = profile?.gpu_model || ep?.gpu_model
        return gpuLabel ? (
          <div className="cx-srv-ep-iconrow">
            <Cpu size={14} className="cx-srv-ep-iconrow__ico" aria-hidden="true" />
            <div>
              <div>{gpuLabel}</div>
              {profile && profile.vram_gb > 0 ? (
                <small className="cx-mono cx-muted">{profile.vram_gb} GB VRAM</small>
              ) : ep?.gpu_profile_id ? (
                <small className="cx-mono cx-muted">{ep.gpu_profile_id}</small>
              ) : null}
            </div>
          </div>
        ) : (
          <span className="cx-muted">Not reported</span>
        )
      },
    },
    {
      key: 'status',
      header: 'Status',
      render: (j) => (
        <StatusPill tone={jobStatusTone(j.status)} dot>
          {j.status}
        </StatusPill>
      ),
    },
    {
      key: 'submitted',
      header: 'Submitted',
      render: (j) => <span className="cx-mono">{formatDeploymentTimestamp(j.submitted_at)}</span>,
    },
    {
      key: 'duration',
      header: 'Execution Duration',
      numeric: true,
      render: (j) =>
        j.duration_seconds !== null ? (
          <span className="cx-mono">{formatDurationSeconds(j.duration_seconds)}</span>
        ) : (
          <span className="cx-muted">Not reported</span>
        ),
    },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      render: (j) => {
        const active = isActiveJobStatus(j.status)
        const isBusy = busyJobId === j.job_id
        const provider = j.provider_id ? providerById.get(j.provider_id) : undefined
        const canCheckStatus = !provider || providerSupportsCapability(provider, 'serverless_job_status')
        const canCancel = Boolean(
          active &&
            j.provider_id &&
            (!provider || providerSupportsCapability(provider, 'serverless_cancel_job')),
        )
        const hasResult = j.result !== null && j.result !== undefined

        return (
          <div className="cx-srv-ep-row-actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={() => onViewDetails(j)}
              aria-label={`View details for job ${j.job_id}`}
              title="View Details"
            >
              <Eye size={13} />
            </Button>
            {hasResult ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => onViewDetails(j)}
                aria-label={`View results for job ${j.job_id}`}
                title="View Results"
              >
                <FileText size={13} />
              </Button>
            ) : null}
            {j.logs_supported ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => onOpenLogs(j)}
                aria-label={`Logs for ${j.job_id}`}
                title="View Logs"
              >
                <Terminal size={13} />
              </Button>
            ) : null}
            {active && canCheckStatus ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => onRefreshJob(j)}
                aria-label={`Refresh status for ${j.job_id}`}
                title="Refresh Job Status"
              >
                <RefreshCw size={13} />
              </Button>
            ) : null}
            {canCancel ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => onRequestCancelJob(j)}
                aria-label={`Cancel job ${j.job_id}`}
                title="Cancel Job"
                className="cx-btn--danger-ghost"
              >
                <Square size={13} />
              </Button>
            ) : null}
          </div>
        )
      },
    },
  ]

  const submitDisabledReason = !backendIntegrated
    ? 'Job submission is unavailable until a serverless GPU provider is integrated.'
    : 'Job submission requires at least one active, unpaused endpoint that supports workload submission.'

  return (
    <div className="cx-srv-job-wrap">
      {/* ── Four Real Summary Cards ── */}
      <div className="cx-grid cx-grid--4" role="list" aria-label="Jobs summary">
        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total Jobs</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Layers size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(jobs.length)}</div>
            )}
            <div className="cx-stat-card__hint">
              {jobs.length === 0
                ? 'No jobs submitted yet'
                : `${runningCount + queuedCount} active or queued`}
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
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(runningCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {queuedCount > 0 ? `${formatInteger(queuedCount)} queued for execution` : 'Starting or actively running'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Completed Jobs</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <CheckCircle2 size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className={`cx-stat-card__val${completedCount > 0 ? ' cx-stat-card__val--green' : ''}`}>
                {formatInteger(completedCount)}
              </div>
            )}
            <div className="cx-stat-card__hint">
              {jobs.length > 0
                ? `${Math.round((completedCount / jobs.length) * 100)}% completion rate`
                : 'No completed workloads yet'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Failed Jobs</span>
              <span
                className={`cx-stat-icon-wrap${failedCount > 0 ? ' cx-srv-ep-icon--danger' : ''}`}
                aria-hidden="true"
              >
                <AlertTriangle size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(failedCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {failedOnlyCount} failed · {timedOutCount} timed out
            </div>
          </div>
        </Card>
      </div>

      {/* ── Contextual Notices (no duplicate of top-level pending banner) ── */}
      {capabilitiesState.status === 'error' && !capabilitiesState.data ? (
        <Notice icon={<AlertTriangle size={16} />} tone="warning">
          Provider capabilities could not be verified right now; job submission and cancellation controls may be limited.
        </Notice>
      ) : null}

      {backendIntegrated && !initialLoading && !canSubmitJob ? (
        <Notice icon={<AlertTriangle size={16} />} tone="info">
          Job submission is unavailable until you have at least one active, unpaused serverless endpoint supporting workload execution.
        </Notice>
      ) : null}

      {/* ── Jobs Table Card ── */}
      <section aria-labelledby="cx-serverless-jobs-title">
        <Card>
          <CardHeader
            id="cx-serverless-jobs-title"
            title="Jobs"
            description="Individual serverless executions with live status tracking, GPU profile mapping, results, logs, and cancellation."
            action={
              <div className="cx-srv-job-head-actions">
                <StatusPill tone="neutral">
                  {jobs.length > 0 && hasActiveFilters
                    ? `${formatInteger(filteredJobs.length)} of ${formatInteger(jobs.length)} shown`
                    : `${formatInteger(jobs.length)} jobs`}
                </StatusPill>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!canSubmitJob}
                  aria-disabled={!canSubmitJob}
                  title={!canSubmitJob ? submitDisabledReason : undefined}
                  onClick={onSubmitJob}
                >
                  <Send size={13} aria-hidden="true" /> Submit Job
                </Button>
              </div>
            }
          />

          {initialLoading ? (
            <LoadingBlock lines={5} label="Loading serverless jobs" />
          ) : jobsState.status === 'error' && !jobsState.data ? (
            <ErrorState
              error={jobsState.error}
              onRetry={onRetryJobs}
              what="serverless jobs"
            />
          ) : jobs.length === 0 ? (
            <div className="cx-srv-prof-empty">
              <EmptyState
                icon={<Clock size={26} />}
                title="No serverless jobs recorded"
                body={
                  <>
                    <span>
                      Workload executions queued, starting, running, completed, failed, timed out, or cancelled across your endpoints will appear here.
                    </span>
                    {!canSubmitJob ? (
                      <span className="cx-hint cx-srv-prof-empty__note"> {submitDisabledReason}</span>
                    ) : null}
                  </>
                }
                actions={
                  <>
                    <Button variant="secondary" size="sm" onClick={onRetryJobs}>
                      Retry
                    </Button>
                    {canSubmitJob ? (
                      <Button variant="primary" size="sm" onClick={onSubmitJob}>
                        <Send size={14} aria-hidden="true" /> Submit Job
                      </Button>
                    ) : backendIntegrated ? (
                      <ButtonLink to={sectionHref(getSection('serverless-endpoints'))} variant="primary" size="sm">
                        Go to My Endpoints
                      </ButtonLink>
                    ) : (
                      <ButtonLink to={sectionHref(getSection('gpus'))} variant="primary" size="sm">
                        Browse Dedicated GPU
                      </ButtonLink>
                    )}
                  </>
                }
              />
            </div>
          ) : (
            <>
              {/* ── Responsive Search, Filters & Sort Toolbar ── */}
              <div className="cx-srv-ep-toolbar" role="search" aria-label="Filter jobs">
                <div className="cx-searchbox cx-srv-ep-toolbar__search">
                  <Search size={16} aria-hidden="true" />
                  <TextInput
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search jobs by ID, name, endpoint, or status…"
                    aria-label="Search jobs by ID or name"
                  />
                </div>

                <Select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as 'all' | ServerlessJobStatus)}
                  aria-label="Filter jobs by status"
                  className="cx-filterbar__select"
                >
                  {BACKEND_JOB_STATUSES.map((statusOption) => (
                    <option key={statusOption} value={statusOption}>
                      {statusOption === 'all' ? 'All statuses' : statusOption}
                    </option>
                  ))}
                </Select>

                <Select
                  value={endpointFilter}
                  onChange={(e) => setEndpointFilter(e.target.value)}
                  aria-label="Filter jobs by endpoint"
                  className="cx-filterbar__select"
                >
                  <option value="all">All endpoints</option>
                  {endpointOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                    </option>
                  ))}
                </Select>

                {gpuProfileOptions.length > 0 ? (
                  <Select
                    value={profileFilter}
                    onChange={(e) => setProfileFilter(e.target.value)}
                    aria-label="Filter jobs by GPU profile"
                    className="cx-filterbar__select"
                  >
                    <option value="all">All GPU profiles</option>
                    {gpuProfileOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                ) : null}

                <div className="cx-srv-ep-toolbar__sort">
                  <ArrowUpDown size={14} aria-hidden="true" className="cx-muted" />
                  <Select
                    value={sortOrder}
                    onChange={(e) => setSortOrder(e.target.value as JobSortOrder)}
                    aria-label="Sort jobs by creation date"
                    className="cx-filterbar__select"
                  >
                    <option value="newest">Newest first</option>
                    <option value="oldest">Oldest first</option>
                  </Select>
                </div>

                {hasActiveFilters ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={clearFilters}
                    aria-label="Clear job filters"
                  >
                    <FilterX size={14} aria-hidden="true" /> Clear Filters
                  </Button>
                ) : null}
              </div>

              <DataTable
                caption="Serverless workload jobs"
                columns={columns}
                rows={filteredJobs}
                rowKey={(j) => j.job_id}
                stackOnMobile
                empty={
                  <EmptyState
                    compact
                    icon={<FilterX size={24} />}
                    title="No matching jobs found"
                    body="No recorded serverless jobs match the active search or filter criteria. Clear filters to view all jobs."
                    actions={
                      <Button variant="secondary" size="sm" onClick={clearFilters} aria-label="Clear job filters">
                        Clear Filters
                      </Button>
                    }
                  />
                }
              />
            </>
          )}
        </Card>
      </section>
    </div>
  )
}
