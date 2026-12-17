/**
 * Serverless GPU — My Endpoints Workspace Section
 *
 * Production-grade endpoint management view reusing `/api/v1/serverless/*` state
 * from ServerlessGpusPage while enforcing capability-gated actions and zero fake data.
 */
import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  Copy,
  Cpu,
  Eye,
  FilterX,
  Layers,
  Pause,
  Play,
  Plus,
  Search,
  Send,
  Server,
  Settings2,
  Trash2,
  Zap,
} from 'lucide-react'
import { formatDeploymentTimestamp, formatInteger } from '../data/selectors'
import type { ServerlessCapabilitiesSummary, ServerlessEndpoint } from '../data/serverless'
import type { ResourceState } from '../data/useAsyncResource'
import { getSection, sectionHref } from '../navigation'
import { Select, TextInput } from './controls'
import { Button, ButtonLink, Card, CardHeader, DataTable, Notice, StatusPill, type Column, type PillTone } from './primitives'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from './states'

export type EndpointStatusFilter = 'all' | 'active' | 'deploying' | 'paused' | 'failed'
export type EndpointSortOrder = 'newest' | 'oldest'

export function mapEndpointStatusLabel(status: string): string {
  const s = status.toLowerCase()
  if (s === 'active') return 'Ready'
  if (s === 'queued' || s === 'deploying' || s === 'scaling') return 'Deploying'
  if (s === 'paused') return 'Paused'
  if (s === 'failed' || s === 'degraded') return 'Failed'
  if (s === 'deleted') return 'Deleted'
  return status
}

function endpointStatusTone(status: string): PillTone {
  const s = status.toLowerCase()
  if (s === 'active') return 'success'
  if (s === 'queued' || s === 'deploying' || s === 'scaling' || s === 'degraded') return 'warning'
  if (s === 'failed' || s === 'deleted') return 'danger'
  return 'neutral'
}

export function ServerlessEndpointsSection({
  endpointsState,
  capabilitiesState,
  capabilities,
  endpoints,
  backendIntegrated,
  busyEndpointId,
  onRetryEndpoints,
  onCreateEndpoint,
  onViewDetails,
  onSubmitJob,
  onRunAction,
  onEditEndpoint,
  onDeleteEndpoint,
}: {
  endpointsState: ResourceState<{ backendIntegrated: boolean; supportedProviders: string[]; endpoints: ServerlessEndpoint[] }>
  capabilitiesState: ResourceState<ServerlessCapabilitiesSummary>
  capabilities: ServerlessCapabilitiesSummary
  endpoints: ServerlessEndpoint[]
  backendIntegrated: boolean
  busyEndpointId: string | null
  onRetryEndpoints: () => void
  onCreateEndpoint: () => void
  onViewDetails: (endpoint: ServerlessEndpoint) => void
  onSubmitJob: (endpoint: ServerlessEndpoint) => void
  onRunAction: (endpoint: ServerlessEndpoint, action: 'pause' | 'resume' | 'test') => void
  onEditEndpoint: (endpoint: ServerlessEndpoint) => void
  onDeleteEndpoint: (endpoint: ServerlessEndpoint) => void
}) {
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<EndpointStatusFilter>('all')
  const [profileFilter, setProfileFilter] = useState<string>('all')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [sortOrder, setSortOrder] = useState<EndpointSortOrder>('newest')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const initialLoading = endpointsState.status === 'loading' && !endpointsState.data

  const profileVramById = useMemo(
    () => new Map(capabilities.profiles.map((p) => [p.profile_id, p.vram_gb])),
    [capabilities.profiles],
  )

  // Summary card counts from real backend endpoints
  const readyCount = useMemo(() => endpoints.filter((ep) => ep.status === 'active').length, [endpoints])
  const deployingCount = useMemo(
    () => endpoints.filter((ep) => ep.status === 'queued' || ep.status === 'deploying' || ep.status === 'scaling').length,
    [endpoints],
  )
  const pausedCount = useMemo(() => endpoints.filter((ep) => ep.status === 'paused').length, [endpoints])
  const failedCount = useMemo(
    () => endpoints.filter((ep) => ep.status === 'failed' || ep.status === 'degraded').length,
    [endpoints],
  )
  const failedOrPausedCount = failedCount + pausedCount
  const activeWorkersCount = useMemo(() => endpoints.reduce((sum, ep) => sum + ep.active_workers, 0), [endpoints])

  // Filter options dynamically derived from actual endpoints & verified catalog
  const profileOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const ep of endpoints) map.set(ep.gpu_profile_id, ep.gpu_model)
    for (const p of capabilities.profiles) {
      if (!map.has(p.profile_id)) map.set(p.profile_id, p.gpu_model)
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }))
  }, [endpoints, capabilities.profiles])

  const providerOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const ep of endpoints) map.set(ep.provider_id, ep.provider_name)
    for (const p of capabilities.supported_providers) {
      if (!map.has(p.provider_id)) map.set(p.provider_id, p.display_name)
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }))
  }, [endpoints, capabilities.supported_providers])

  const hasActiveFilters =
    query.trim() !== '' ||
    statusFilter !== 'all' ||
    profileFilter !== 'all' ||
    providerFilter !== 'all' ||
    sortOrder !== 'newest'

  const clearFilters = () => {
    setQuery('')
    setStatusFilter('all')
    setProfileFilter('all')
    setProviderFilter('all')
    setSortOrder('newest')
  }

  const filteredEndpoints = useMemo(() => {
    const q = query.trim().toLowerCase()
    const matches = endpoints.filter((ep) => {
      if (statusFilter === 'active' && ep.status !== 'active') return false
      if (
        statusFilter === 'deploying' &&
        ep.status !== 'queued' &&
        ep.status !== 'deploying' &&
        ep.status !== 'scaling'
      ) {
        return false
      }
      if (statusFilter === 'paused' && ep.status !== 'paused') return false
      if (statusFilter === 'failed' && ep.status !== 'failed' && ep.status !== 'degraded') return false
      if (profileFilter !== 'all' && ep.gpu_profile_id !== profileFilter) return false
      if (providerFilter !== 'all' && ep.provider_id !== providerFilter) return false
      if (!q) return true
      return [ep.name, ep.id, ep.provider_endpoint_id ?? '', ep.provider_name, ep.gpu_model, ep.region]
        .join(' ')
        .toLowerCase()
        .includes(q)
    })

    return [...matches].sort((a, b) => {
      const da = Date.parse(a.created_at) || 0
      const db = Date.parse(b.created_at) || 0
      return sortOrder === 'oldest' ? da - db : db - da
    })
  }, [endpoints, query, statusFilter, profileFilter, providerFilter, sortOrder])

  const copyValue = async (val: string, key: string) => {
    try {
      await navigator.clipboard.writeText(val)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      // clipboard unavailable
    }
  }

  const columns: Column<ServerlessEndpoint>[] = [
    {
      key: 'endpoint',
      header: 'Endpoint',
      render: (ep) => (
        <div className="cx-srv-ep-cell">
          <span className="cx-keycell__name">{ep.name}</span>
          <span className="cx-mono cx-muted cx-srv-ep-cell__sub" title={ep.id}>
            {ep.id}
          </span>
          {ep.provider_endpoint_id ? (
            <span className="cx-mono cx-muted cx-srv-ep-cell__sub" title={`Provider ID: ${ep.provider_endpoint_id}`}>
              Provider ID: {ep.provider_endpoint_id}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'gpu',
      header: 'GPU Profile',
      render: (ep) => {
        const vram = profileVramById.get(ep.gpu_profile_id)
        return (
          <div className="cx-srv-ep-iconrow">
            <Cpu size={14} className="cx-srv-ep-iconrow__ico" aria-hidden="true" />
            <div>
              <div>{ep.gpu_model}</div>
              {typeof vram === 'number' && vram > 0 ? <small className="cx-mono cx-muted">{vram} GB VRAM</small> : null}
            </div>
          </div>
        )
      },
    },
    {
      key: 'provider',
      header: 'Provider',
      render: (ep) => (
        <div className="cx-srv-ep-iconrow">
          <Server size={14} className="cx-srv-ep-iconrow__ico" aria-hidden="true" />
          <div>
            <div>{ep.provider_name}</div>
            <small className="cx-mono cx-muted">{ep.region}</small>
          </div>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (ep) => (
        <StatusPill tone={endpointStatusTone(ep.status)} dot>
          {mapEndpointStatusLabel(ep.status)}
        </StatusPill>
      ),
    },
    {
      key: 'workers',
      header: 'Workers',
      numeric: true,
      render: (ep) => (
        <span className="cx-mono" title="Active / Minimum / Maximum workers">
          {ep.active_workers} / {ep.min_workers} / {ep.max_workers}
        </span>
      ),
    },
    {
      key: 'requests',
      header: 'Requests',
      numeric: true,
      render: (ep) =>
        typeof ep.request_count === 'number' && Number.isFinite(ep.request_count) ? (
          <span className="cx-mono">{formatInteger(ep.request_count)}</span>
        ) : (
          <span className="cx-muted">Not reported</span>
        ),
    },
    {
      key: 'created',
      header: 'Created',
      render: (ep) => <span className="cx-mono">{formatDeploymentTimestamp(ep.created_at)}</span>,
    },
    {
      key: 'actions',
      header: <span className="cx-sr-only">Actions</span>,
      render: (ep) => {
        const supports = (a: string) => ep.supported_actions.includes(a)
        const isPaused = ep.status === 'paused'
        const isBusy = busyEndpointId === ep.id
        const idCopyKey = `id:${ep.id}`
        const urlCopyKey = `url:${ep.id}`
        return (
          <div className="cx-deploy-actions">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => onViewDetails(ep)}
              aria-label={`View details for ${ep.name}`}
              title="View Details"
            >
              <Eye size={13} />
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void copyValue(ep.id, idCopyKey)}
              aria-label={`Copy endpoint ID for ${ep.name}`}
              title="Copy Endpoint ID"
            >
              {copiedKey === idCopyKey ? <Check size={13} /> : <Copy size={13} />}
            </Button>
            {ep.endpoint_url ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void copyValue(ep.endpoint_url!, urlCopyKey)}
                aria-label={`Copy API URL for ${ep.name}`}
                title="Copy API URL"
              >
                {copiedKey === urlCopyKey ? <Check size={13} /> : <Zap size={13} />}
              </Button>
            ) : null}
            {supports('submit_job') ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => onSubmitJob(ep)}
                aria-label={`Run job on ${ep.name}`}
                title="Submit Workload Job"
              >
                <Send size={13} />
              </Button>
            ) : null}
            {supports('test') ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => onRunAction(ep, 'test')}
                aria-label={`Test endpoint ${ep.name}`}
                title="Test Endpoint"
              >
                Test
              </Button>
            ) : null}
            {supports('update') ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => onEditEndpoint(ep)}
                aria-label={`Edit endpoint ${ep.name}`}
                title="Edit Configuration"
              >
                <Settings2 size={13} />
              </Button>
            ) : null}
            {supports(isPaused ? 'resume' : 'pause') ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={isBusy}
                onClick={() => onRunAction(ep, isPaused ? 'resume' : 'pause')}
                aria-label={`${isPaused ? 'Resume' : 'Pause'} endpoint ${ep.name}`}
                title={isPaused ? 'Resume Endpoint' : 'Pause Endpoint'}
              >
                {isPaused ? <Play size={13} /> : <Pause size={13} />}
              </Button>
            ) : null}
            {supports('delete') ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy}
                onClick={() => onDeleteEndpoint(ep)}
                aria-label={`Delete endpoint ${ep.name}`}
                title="Delete Endpoint"
                className="cx-btn--danger-ghost"
              >
                <Trash2 size={13} />
              </Button>
            ) : null}
          </div>
        )
      },
    },
  ]

  return (
    <div className="cx-srv-ep">
      {/* ── Four Compact Summary Cards ── */}
      <div className="cx-grid cx-grid--4" role="list" aria-label="My endpoints summary">
        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Total Endpoints</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Layers size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(endpoints.length)}</div>
            )}
            <div className="cx-stat-card__hint">
              {endpoints.length === 0 ? 'No deployed endpoints' : `${providerOptions.length} provider${providerOptions.length === 1 ? '' : 's'} connected`}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Ready</span>
              <span className="cx-stat-icon-wrap" aria-hidden="true">
                <Zap size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val cx-stat-card__val--green">{formatInteger(readyCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {activeWorkersCount} active worker{activeWorkersCount === 1 ? '' : 's'}
            </div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Deploying</span>
              <span className="cx-stat-icon-wrap cx-srv-ov-stat__icon--amber" aria-hidden="true">
                <Settings2 size={16} />
              </span>
            </div>
            {initialLoading ? (
              <Skeleton width="50%" height={28} />
            ) : (
              <div className="cx-stat-card__val">{formatInteger(deployingCount)}</div>
            )}
            <div className="cx-stat-card__hint">Initializing or scaling</div>
          </div>
        </Card>

        <Card as="div" className="cx-srv-ov-stat">
          <div role="listitem">
            <div className="cx-stat-card__head">
              <span className="cx-stat-card__label">Failed / Paused</span>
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
              <div className="cx-stat-card__val">{formatInteger(failedOrPausedCount)}</div>
            )}
            <div className="cx-stat-card__hint">
              {failedCount} failed · {pausedCount} paused
            </div>
          </div>
        </Card>
      </div>

      {/* ── Contextual Deployment/Provider Notice (when failing or provider missing) ── */}
      {capabilitiesState.status === 'error' && !capabilitiesState.data ? (
        <Notice icon={<AlertTriangle size={16} />} tone="danger">
          Could not verify backend serverless provider capabilities right now. Retry to refresh provider readiness.
        </Notice>
      ) : null}

      {deployingCount > 0 || failedCount > 0 ? (
        <Notice icon={<AlertTriangle size={16} />} tone={failedCount > 0 ? 'warning' : 'info'}>
          {failedCount > 0
            ? `${failedCount} endpoint${failedCount === 1 ? ' is' : 's are'} in a failed or degraded state. Open endpoint details to review errors and lifecycle events.`
            : `${deployingCount} endpoint${deployingCount === 1 ? ' is' : 's are'} currently provisioning or scaling at the provider.`}
        </Notice>
      ) : null}

      {/* ── Endpoint List Card ── */}
      <section aria-labelledby="cx-serverless-endpoints-title">
        <Card>
          <CardHeader
            id="cx-serverless-endpoints-title"
            title="Endpoint Fleet"
            description="Search, filter, inspect API URLs, scale workers, and manage live serverless deployments."
            action={
              endpoints.length > 0 ? (
                <StatusPill tone="neutral">
                  {formatInteger(filteredEndpoints.length)} of {formatInteger(endpoints.length)} shown
                </StatusPill>
              ) : undefined
            }
          />

          {initialLoading ? (
            <LoadingBlock lines={5} label="Loading serverless endpoints" />
          ) : endpointsState.status === 'error' && !endpointsState.data ? (
            <ErrorState error={endpointsState.error} onRetry={onRetryEndpoints} what="serverless endpoints" />
          ) : endpoints.length === 0 ? (
            <EmptyState
              icon={<Zap size={26} />}
              title="No Serverless GPU endpoints yet"
              body={
                backendIntegrated
                  ? 'Create your first endpoint to deploy your custom workload and start processing requests using serverless GPU infrastructure.'
                  : 'Create your first endpoint to deploy your custom workload and start processing requests using serverless GPU infrastructure. Live deployment requires an enabled serverless provider adapter.'
              }
              actions={
                <>
                  <Button variant="primary" size="sm" onClick={onCreateEndpoint}>
                    <Plus size={14} aria-hidden="true" /> Create Endpoint
                  </Button>
                  <ButtonLink to={sectionHref(getSection('serverless-profiles'))} variant="secondary" size="sm">
                    Browse GPU Profiles
                  </ButtonLink>
                </>
              }
            />
          ) : (
            <>
              {/* ── Responsive Search, Filters & Sort Toolbar ── */}
              <div className="cx-srv-ep-toolbar" role="search" aria-label="Filter endpoints">
                <div className="cx-searchbox cx-srv-ep-toolbar__search">
                  <Search size={16} aria-hidden="true" />
                  <TextInput
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search endpoints by name or ID…"
                    aria-label="Search endpoints by name or ID"
                  />
                </div>

                <Select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as EndpointStatusFilter)}
                  aria-label="Filter endpoints by status"
                  className="cx-filterbar__select"
                >
                  <option value="all">All statuses</option>
                  <option value="active">Ready</option>
                  <option value="deploying">Deploying</option>
                  <option value="paused">Paused</option>
                  <option value="failed">Failed</option>
                </Select>

                <Select
                  value={profileFilter}
                  onChange={(e) => setProfileFilter(e.target.value)}
                  aria-label="Filter endpoints by GPU profile"
                  className="cx-filterbar__select"
                >
                  <option value="all">All GPU profiles</option>
                  {profileOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>

                <Select
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                  aria-label="Filter endpoints by provider"
                  className="cx-filterbar__select"
                >
                  <option value="all">All providers</option>
                  {providerOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>

                <div className="cx-srv-ep-toolbar__sort">
                  <ArrowUpDown size={14} className="cx-muted" aria-hidden="true" />
                  <Select
                    value={sortOrder}
                    onChange={(e) => setSortOrder(e.target.value as EndpointSortOrder)}
                    aria-label="Sort endpoints by creation date"
                    className="cx-filterbar__select"
                  >
                    <option value="newest">Newest first</option>
                    <option value="oldest">Oldest first</option>
                  </Select>
                </div>

                {hasActiveFilters ? (
                  <Button variant="ghost" size="sm" onClick={clearFilters} aria-label="Clear endpoint filters">
                    <FilterX size={14} aria-hidden="true" /> Clear filters
                  </Button>
                ) : null}
              </div>

              <DataTable
                caption="Serverless endpoints"
                columns={columns}
                rows={filteredEndpoints}
                rowKey={(ep) => ep.id}
                stackOnMobile
                empty={
                  <EmptyState
                    compact
                    icon={<Search size={22} />}
                    title="No endpoints match your filters"
                    body="Try adjusting or clearing your search query, status, GPU profile, or provider filter."
                    actions={
                      <Button variant="secondary" size="sm" onClick={clearFilters}>
                        Clear filters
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
