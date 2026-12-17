/**
 * Serverless GPU workspace — consolidated Overview, My Endpoints, GPU Profiles, Jobs,
 * and Usage & Billing tabs sharing one underlying API data source (`/api/v1/serverless/*`).
 *
 * Keeps Dedicated GPU separate (`GpusPage` / `DeploymentsPage`), gates endpoint actions by
 * verified provider capabilities, and never fabricates endpoints, profiles, jobs, or usage.
 */
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  Info,
  Plus,
  RefreshCw,
  Server,
} from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import { humaniseCode } from '../data/selectors'
import {
  cancelServerlessJob,
  deleteServerlessEndpoint,
  fetchServerlessCapabilities,
  fetchServerlessEndpointDetail,
  fetchServerlessEndpoints,
  fetchServerlessJobDetail,
  fetchServerlessJobLogs,
  fetchServerlessJobs,
  fetchServerlessUsage,
  providerSupportsCapability,
  runServerlessEndpointAction,
  type ServerlessCapabilitiesSummary,
  type ServerlessEndpoint,
  type ServerlessJob,
  type ServerlessProfile,
} from '../data/serverless'
import { useAsyncResource } from '../data/useAsyncResource'
import { getSection, sectionHref } from '../navigation'
import { CreateServerlessEndpointDialog } from '../ui/CreateServerlessEndpointDialog'
import { ConfirmDialog, Dialog } from '../ui/Dialog'
import { ServerlessEndpointDetailsDialog } from '../ui/ServerlessEndpointDetailsDialog'
import { ServerlessEndpointsSection } from '../ui/ServerlessEndpointsSection'
import { ServerlessJobDetailsDialog } from '../ui/ServerlessJobDetailsDialog'
import { ServerlessJobsSection } from '../ui/ServerlessJobsSection'
import { ServerlessOverviewSection } from '../ui/ServerlessOverviewSection'
import { ServerlessProfileDetailsDialog } from '../ui/ServerlessProfileDetailsDialog'
import { ServerlessProfilesSection } from '../ui/ServerlessProfilesSection'
import { ServerlessSectionNav } from '../ui/ServerlessSectionNav'
import {
  ServerlessUsageDetailsDialog,
  type ServerlessUsageInspectTarget,
} from '../ui/ServerlessUsageDetailsDialog'
import { ServerlessUsageSection } from '../ui/ServerlessUsageSection'
import { SubmitServerlessJobDialog } from '../ui/SubmitServerlessJobDialog'
import { InlineStatus } from '../ui/controls'
import {
  Button,
  ButtonLink,
  Notice,
  PageHeader,
} from '../ui/primitives'

export type ServerlessWorkspaceTab = 'overview' | 'endpoints' | 'profiles' | 'jobs' | 'usage'

const EMPTY_CAPABILITIES: ServerlessCapabilitiesSummary = {
  backend_integrated: false,
  supported_providers: [],
  providers: [],
  profiles: [],
}

const TAB_HEADER_META: Record<
  ServerlessWorkspaceTab,
  {
    title: string
    description: string
    sectionId: 'serverless-gpus' | 'serverless-endpoints' | 'serverless-profiles' | 'serverless-jobs' | 'serverless-usage'
  }
> = {
  overview: {
    title: 'Serverless GPU',
    description: 'Monitor your serverless endpoints, workload executions, GPU consumption and infrastructure activity.',
    sectionId: 'serverless-gpus',
  },
  endpoints: {
    title: 'My Endpoints',
    description: 'Deploy, monitor and manage your serverless GPU endpoints from one workspace.',
    sectionId: 'serverless-endpoints',
  },
  profiles: {
    title: 'GPU Profiles',
    description: 'Explore GPU configurations and hardware specifications available for serverless workloads.',
    sectionId: 'serverless-profiles',
  },
  jobs: {
    title: 'Jobs',
    description: 'Submit and monitor serverless GPU workloads from one workspace.',
    sectionId: 'serverless-jobs',
  },
  usage: {
    title: 'Usage & Billing',
    description: 'Monitor serverless GPU consumption, track workload costs, and review your usage records.',
    sectionId: 'serverless-usage',
  },
}

export default function ServerlessGpusPage({ activeTab = 'overview' }: { activeTab?: ServerlessWorkspaceTab } = {}) {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const requestedTab = (searchParams.get('tab') || '').trim().toLowerCase()

  useEffect(() => {
    if (activeTab !== 'overview' || !requestedTab) return
    const tabMap: Record<string, string> = {
      endpoints: sectionHref(getSection('serverless-endpoints')),
      profiles: sectionHref(getSection('serverless-profiles')),
      jobs: sectionHref(getSection('serverless-jobs')),
      usage: sectionHref(getSection('serverless-usage')),
      billing: sectionHref(getSection('serverless-usage')),
    }
    const target = tabMap[requestedTab]
    if (target) navigate(target, { replace: true })
  }, [activeTab, requestedTab, navigate])

  const headerMeta = TAB_HEADER_META[activeTab]
  const section = getSection(headerMeta.sectionId)
  usePageMeta(`${headerMeta.title} · Serverless GPU`, section.description)

  // Shared underlying Serverless GPU data sources across all 5 sections
  const capabilitiesRes = useAsyncResource(fetchServerlessCapabilities, { cacheKey: 'serverless-capabilities' })
  const endpointsRes = useAsyncResource(fetchServerlessEndpoints, { cacheKey: 'serverless-endpoints' })
  const jobsRes = useAsyncResource(() => fetchServerlessJobs(), { cacheKey: 'serverless-jobs' })
  const usageRes = useAsyncResource(fetchServerlessUsage, { cacheKey: 'serverless-usage' })

  const capabilities = capabilitiesRes.state.data ?? EMPTY_CAPABILITIES
  const endpoints = useMemo(() => endpointsRes.state.data?.endpoints ?? [], [endpointsRes.state.data])
  const jobs = useMemo(() => jobsRes.state.data?.jobs ?? [], [jobsRes.state.data])
  const usageSummary = usageRes.state.data ?? null

  const backendIntegrated = Boolean(
    capabilities.backend_integrated ||
      endpointsRes.state.data?.backendIntegrated ||
      jobsRes.state.data?.backendIntegrated ||
      usageSummary?.backend_integrated,
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [selectedProfile, setSelectedProfile] = useState<ServerlessProfile | null>(null)
  const [editingEndpoint, setEditingEndpoint] = useState<ServerlessEndpoint | null>(null)
  const [detailsEndpoint, setDetailsEndpoint] = useState<ServerlessEndpoint | null>(null)
  const [detailsProfile, setDetailsProfile] = useState<ServerlessProfile | null>(null)
  const [detailsJob, setDetailsJob] = useState<ServerlessJob | null>(null)
  const [usageInspectTarget, setUsageInspectTarget] = useState<ServerlessUsageInspectTarget | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ServerlessEndpoint | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [cancelTargetJob, setCancelTargetJob] = useState<ServerlessJob | null>(null)
  const [cancelJobError, setCancelJobError] = useState<string | null>(null)
  const [submitJobOpen, setSubmitJobOpen] = useState(false)
  const [submitJobEndpointId, setSubmitJobEndpointId] = useState<string | null>(null)

  const [logsTargetJob, setLogsTargetJob] = useState<ServerlessJob | null>(null)
  const [logsLines, setLogsLines] = useState<string[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  const [logsError, setLogsError] = useState<string | null>(null)

  const [busyEndpointId, setBusyEndpointId] = useState<string | null>(null)
  const [busyJobId, setBusyJobId] = useState<string | null>(null)
  const [actionBanner, setActionBanner] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  const refreshAll = () => {
    capabilitiesRes.refresh()
    endpointsRes.refresh()
    jobsRes.refresh()
    usageRes.refresh()
  }

  const openCreateDialog = (profile: ServerlessProfile | null = null) => {
    setEditingEndpoint(null)
    setSelectedProfile(profile)
    setCreateOpen(true)
  }

  const openEditDialog = (endpoint: ServerlessEndpoint) => {
    setSelectedProfile(null)
    setEditingEndpoint(endpoint)
    setCreateOpen(true)
  }

  const openSubmitJobDialog = (endpoint: ServerlessEndpoint | null = null) => {
    setSubmitJobEndpointId(endpoint?.id ?? null)
    setSubmitJobOpen(true)
  }

  const openEndpointDetails = (endpoint: ServerlessEndpoint) => {
    setDetailsEndpoint(endpoint)
    void fetchServerlessEndpointDetail(endpoint.id)
      .then((fresh) => {
        setDetailsEndpoint((curr) => (curr?.id === fresh.id ? fresh : curr))
      })
      .catch(() => {
        // Keep cached row if detail sync fails or endpoint is mocked without /endpoints/:id
      })
  }

  const handleJobSubmitted = (job: ServerlessJob) => {
    setActionBanner({
      tone: 'success',
      text: `Job ${job.job_id} submitted (${job.status}).`,
    })
    jobsRes.refresh()
    endpointsRes.refresh()
  }

  const handleRefreshJob = async (job: ServerlessJob) => {
    setBusyJobId(job.job_id)
    setActionBanner(null)
    try {
      const updated = await fetchServerlessJobDetail(job.job_id)
      setDetailsJob((curr) => (curr?.job_id === updated.job_id ? updated : curr))
      setActionBanner({
        tone: 'success',
        text: `Job ${updated.job_id} is ${updated.status}.`,
      })
      jobsRes.refresh()
    } catch (err) {
      setActionBanner({
        tone: 'error',
        text: err instanceof CustomerApiError ? err.message : 'Could not refresh job status.',
      })
    } finally {
      setBusyJobId(null)
    }
  }

  const openJobDetails = (job: ServerlessJob) => {
    setDetailsJob(job)
    void fetchServerlessJobDetail(job.job_id)
      .then((fresh) => {
        setDetailsJob((curr) => (curr?.job_id === fresh.job_id ? fresh : curr))
      })
      .catch(() => {
        // Keep cached row if detail sync fails or endpoint is mocked without /jobs/:id
      })
  }

  const handleEndpointSuccess = (saved: ServerlessEndpoint, mode: 'create' | 'edit') => {
    setActionBanner({
      tone: 'success',
      text:
        mode === 'create'
          ? `Serverless endpoint "${saved.name}" deployed (${humaniseCode(saved.status)}).`
          : `Updated configuration for "${saved.name}".`,
    })
    refreshAll()
  }

  const handleEndpointAction = async (endpoint: ServerlessEndpoint, action: 'pause' | 'resume' | 'test') => {
    setBusyEndpointId(endpoint.id)
    setActionBanner(null)
    try {
      await runServerlessEndpointAction(endpoint.id, endpoint.provider_id, action)
      setActionBanner({
        tone: 'success',
        text:
          action === 'test'
            ? `Test probe succeeded for "${endpoint.name}".`
            : `Endpoint "${endpoint.name}" ${action === 'pause' ? 'paused' : 'resumed'}.`,
      })
      refreshAll()
    } catch (err) {
      setActionBanner({
        tone: 'error',
        text: err instanceof CustomerApiError ? err.message : `Could not ${action} endpoint "${endpoint.name}".`,
      })
    } finally {
      setBusyEndpointId(null)
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setBusyEndpointId(deleteTarget.id)
    setDeleteError(null)
    try {
      await deleteServerlessEndpoint(deleteTarget.id, deleteTarget.provider_id)
      setActionBanner({ tone: 'success', text: `Deleted serverless endpoint "${deleteTarget.name}".` })
      if (detailsEndpoint?.id === deleteTarget.id) setDetailsEndpoint(null)
      setDeleteTarget(null)
      refreshAll()
    } catch (err) {
      setDeleteError(err instanceof CustomerApiError ? err.message : 'Could not delete serverless endpoint.')
    } finally {
      setBusyEndpointId(null)
    }
  }

  const openJobLogs = async (job: ServerlessJob) => {
    setLogsTargetJob(job)
    setLogsLines([])
    setLogsError(null)
    if (!job.logs_supported || !job.provider_id) {
      setLogsError('Execution logs are not supported for this provider or job.')
      return
    }
    setLogsLoading(true)
    try {
      const lines = await fetchServerlessJobLogs(job.job_id, job.provider_id)
      setLogsLines(lines)
    } catch (err) {
      setLogsError(err instanceof CustomerApiError ? err.message : 'Unable to retrieve job logs.')
    } finally {
      setLogsLoading(false)
    }
  }

  const confirmCancelJob = async () => {
    if (!cancelTargetJob) return
    if (!cancelTargetJob.provider_id) {
      setCancelJobError('Provider identifier missing; job cancellation unavailable.')
      return
    }
    setBusyJobId(cancelTargetJob.job_id)
    setCancelJobError(null)
    try {
      await cancelServerlessJob(cancelTargetJob.job_id, cancelTargetJob.provider_id)
      setActionBanner({ tone: 'success', text: `Cancellation requested for job ${cancelTargetJob.job_id}.` })
      if (detailsJob?.job_id === cancelTargetJob.job_id) {
        setDetailsJob((curr) => (curr ? { ...curr, status: 'Cancelled' } : null))
      }
      setCancelTargetJob(null)
      jobsRes.refresh()
    } catch (err) {
      setCancelJobError(err instanceof CustomerApiError ? err.message : 'Could not cancel job.')
    } finally {
      setBusyJobId(null)
    }
  }

  const detailsUsageRow = detailsEndpoint
    ? usageSummary?.endpoint_usage.find((r) => r.endpoint_id === detailsEndpoint.id) ?? null
    : null

  const canCreateEndpoint = useMemo(
    () =>
      [...capabilities.providers, ...capabilities.supported_providers].some((provider) =>
        providerSupportsCapability(provider, 'serverless_create_endpoint'),
      ),
    [capabilities.providers, capabilities.supported_providers],
  )
  const canSubmitJob = useMemo(
    () =>
      endpoints.some(
        (ep) => ep.supported_actions.includes('submit_job') && ep.status !== 'paused' && ep.status !== 'deleted',
      ),
    [endpoints],
  )
  const detailsJobEndpoint = detailsJob ? endpoints.find((ep) => ep.id === detailsJob.endpoint_id) ?? null : null
  const detailsJobProfile = detailsJobEndpoint
    ? capabilities.profiles.find((p) => p.profile_id === detailsJobEndpoint.gpu_profile_id) ?? null
    : null
  const detailsJobProvider = detailsJob?.provider_id
    ? capabilities.providers.find((p) => p.provider_id === detailsJob.provider_id) ??
      capabilities.supported_providers.find((p) => p.provider_id === detailsJob.provider_id)
    : undefined

  return (
    <>
      <PageHeader
        title={headerMeta.title}
        description={headerMeta.description}
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <ButtonLink to="/dashboard/app/gpus" variant="secondary" size="sm">
              <Server size={14} aria-hidden="true" /> Dedicated GPU
            </ButtonLink>
            <Button
              variant="primary"
              size="sm"
              disabled={!canCreateEndpoint}
              aria-disabled={!canCreateEndpoint}
              title={
                !canCreateEndpoint
                  ? 'Endpoint creation is unavailable until a serverless GPU provider is integrated.'
                  : undefined
              }
              onClick={() => openCreateDialog()}
            >
              <Plus size={15} aria-hidden="true" /> Create Endpoint
            </Button>
            <Button variant="secondary" size="sm" onClick={refreshAll} aria-label="Refresh serverless workspace">
              <RefreshCw size={14} />
            </Button>
          </div>
        }
      />

      <ServerlessSectionNav />

      {!backendIntegrated ? (
        <Notice icon={<Info size={17} />} tone="warning">
          <strong>Serverless provider integration pending:</strong> No registered provider currently supports
          serverless endpoints, jobs, or usage. GPU profile availability cannot be verified until a compatible provider
          is integrated. Dedicated GPU remains separately available in{' '}
          <ButtonLink to="/dashboard/app/gpus" variant="ghost" size="sm">
            Dedicated GPU
          </ButtonLink>
          .
        </Notice>
      ) : null}

      {actionBanner ? <InlineStatus tone={actionBanner.tone}>{actionBanner.text}</InlineStatus> : null}

      {/* ── 1. OVERVIEW TAB ── */}
      {activeTab === 'overview' ? (
        <ServerlessOverviewSection
          endpointsState={endpointsRes.state}
          jobsState={jobsRes.state}
          usageState={usageRes.state}
          endpoints={endpoints}
          jobs={jobs}
          usageSummary={usageSummary}
          onRetryEndpoints={endpointsRes.refresh}
          onRetryJobs={jobsRes.refresh}
          onRetryUsage={usageRes.refresh}
          onCreateEndpoint={() => openCreateDialog()}
          onSubmitJob={() => openSubmitJobDialog()}
          onViewEndpoint={openEndpointDetails}
        />
      ) : null}

      {/* ── 2. MY ENDPOINTS TAB ── */}
      {activeTab === 'endpoints' ? (
        <ServerlessEndpointsSection
          endpointsState={endpointsRes.state}
          capabilitiesState={capabilitiesRes.state}
          capabilities={capabilities}
          endpoints={endpoints}
          backendIntegrated={backendIntegrated}
          busyEndpointId={busyEndpointId}
          onRetryEndpoints={endpointsRes.refresh}
          onCreateEndpoint={() => openCreateDialog()}
          onViewDetails={openEndpointDetails}
          onSubmitJob={openSubmitJobDialog}
          onRunAction={(ep, action) => void handleEndpointAction(ep, action)}
          onEditEndpoint={openEditDialog}
          onDeleteEndpoint={(ep) => {
            setDeleteError(null)
            setDeleteTarget(ep)
          }}
        />
      ) : null}

      {/* ── 3. GPU PROFILES TAB ── */}
      {activeTab === 'profiles' ? (
        <ServerlessProfilesSection
          capabilitiesState={capabilitiesRes.state}
          capabilities={capabilities}
          backendIntegrated={backendIntegrated}
          canCreateEndpoint={canCreateEndpoint}
          onRetryCapabilities={capabilitiesRes.refresh}
          onViewDetails={(profile) => setDetailsProfile(profile)}
          onUseProfile={(profile) => openCreateDialog(profile)}
          onCreateEndpoint={() => openCreateDialog()}
        />
      ) : null}

      {/* ── 4. JOBS TAB ── */}
      {activeTab === 'jobs' ? (
        <ServerlessJobsSection
          jobsState={jobsRes.state}
          capabilitiesState={capabilitiesRes.state}
          capabilities={capabilities}
          endpoints={endpoints}
          jobs={jobs}
          backendIntegrated={backendIntegrated}
          canSubmitJob={canSubmitJob}
          busyJobId={busyJobId}
          onRetryJobs={jobsRes.refresh}
          onSubmitJob={() => openSubmitJobDialog()}
          onViewDetails={openJobDetails}
          onOpenLogs={(job) => void openJobLogs(job)}
          onRefreshJob={(job) => void handleRefreshJob(job)}
          onRequestCancelJob={(job) => {
            setCancelJobError(null)
            setCancelTargetJob(job)
          }}
        />
      ) : null}

      {/* ── 5. USAGE & BILLING TAB ── */}
      {activeTab === 'usage' ? (
        <ServerlessUsageSection
          usageState={usageRes.state}
          capabilities={capabilities}
          endpoints={endpoints}
          jobs={jobs}
          usageSummary={usageSummary}
          backendIntegrated={backendIntegrated}
          onRetryUsage={usageRes.refresh}
          onInspectRecord={(target) => setUsageInspectTarget(target)}
        />
      ) : null}

      <CreateServerlessEndpointDialog
        open={createOpen}
        initialProfile={selectedProfile}
        editingEndpoint={editingEndpoint}
        capabilities={capabilities}
        capabilitiesLoading={capabilitiesRes.state.status === 'loading'}
        onClose={() => {
          setCreateOpen(false)
          setSelectedProfile(null)
          setEditingEndpoint(null)
        }}
        onSuccess={handleEndpointSuccess}
      />

      <ServerlessEndpointDetailsDialog
        open={Boolean(detailsEndpoint)}
        endpoint={detailsEndpoint}
        gpuVramGb={
          detailsEndpoint
            ? capabilities.profiles.find((p) => p.profile_id === detailsEndpoint.gpu_profile_id)?.vram_gb ?? null
            : null
        }
        jobs={jobs}
        usageRow={detailsUsageRow}
        busyAction={Boolean(detailsEndpoint && busyEndpointId === detailsEndpoint.id)}
        onClose={() => setDetailsEndpoint(null)}
        onEdit={(ep) => {
          setDetailsEndpoint(null)
          openEditDialog(ep)
        }}
        onTest={(ep) => void handleEndpointAction(ep, 'test')}
        onSubmitJob={(ep) => {
          setDetailsEndpoint(null)
          openSubmitJobDialog(ep)
        }}
        onPauseResume={(ep, nextAction) => void handleEndpointAction(ep, nextAction)}
        onDelete={(ep) => {
          setDeleteError(null)
          setDeleteTarget(ep)
        }}
        onInspectLogs={(job) => void openJobLogs(job)}
      />

      <ServerlessProfileDetailsDialog
        open={Boolean(detailsProfile)}
        profile={detailsProfile}
        capabilities={capabilities}
        onClose={() => setDetailsProfile(null)}
        onUseProfile={(profile) => openCreateDialog(profile)}
      />

      <ServerlessUsageDetailsDialog
        open={Boolean(usageInspectTarget)}
        target={usageInspectTarget}
        onClose={() => setUsageInspectTarget(null)}
      />

      <ServerlessJobDetailsDialog
        open={Boolean(detailsJob)}
        job={detailsJob}
        endpoint={detailsJobEndpoint}
        profile={detailsJobProfile}
        canRefreshStatus={!detailsJobProvider || providerSupportsCapability(detailsJobProvider, 'serverless_job_status')}
        canCancelJob={Boolean(
          detailsJob?.provider_id &&
            (!detailsJobProvider || providerSupportsCapability(detailsJobProvider, 'serverless_cancel_job')),
        )}
        busyAction={Boolean(detailsJob && busyJobId === detailsJob.job_id)}
        onClose={() => setDetailsJob(null)}
        onRefreshStatus={(job) => void handleRefreshJob(job)}
        onCancelJob={(job) => {
          setCancelJobError(null)
          setCancelTargetJob(job)
        }}
      />

      <ConfirmDialog
        open={cancelTargetJob !== null}
        title={`Cancel serverless job "${cancelTargetJob?.job_id ?? ''}"?`}
        description="Cancelling a queued or running workload stops execution at the provider and cannot be undone."
        confirmLabel="Cancel job"
        onConfirm={() => void confirmCancelJob()}
        onCancel={() => {
          setCancelTargetJob(null)
          setCancelJobError(null)
        }}
        busy={Boolean(cancelTargetJob && busyJobId === cancelTargetJob.job_id)}
        error={cancelJobError}
      />

      <SubmitServerlessJobDialog
        open={submitJobOpen}
        endpoints={endpoints}
        initialEndpointId={submitJobEndpointId}
        onClose={() => {
          setSubmitJobOpen(false)
          setSubmitJobEndpointId(null)
        }}
        onSuccess={handleJobSubmitted}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={`Delete serverless endpoint "${deleteTarget?.name ?? ''}"?`}
        description="This removes the endpoint and stops autoscaling workers at the provider."
        confirmLabel="Delete endpoint"
        onConfirm={() => void confirmDelete()}
        onCancel={() => {
          setDeleteTarget(null)
          setDeleteError(null)
        }}
        busy={Boolean(deleteTarget && busyEndpointId === deleteTarget.id)}
        error={deleteError}
      />

      <Dialog
        open={logsTargetJob !== null}
        onClose={() => setLogsTargetJob(null)}
        size="wide"
        title={`Job Logs · ${logsTargetJob?.job_id ?? ''}`}
        description={logsTargetJob ? `${logsTargetJob.endpoint_name} (${logsTargetJob.status})` : undefined}
        footer={
          <Button variant="secondary" onClick={() => setLogsTargetJob(null)}>
            Close
          </Button>
        }
      >
        {logsLoading ? (
          <p className="cx-hint">Fetching execution logs…</p>
        ) : logsError ? (
          <InlineStatus tone="error">{logsError}</InlineStatus>
        ) : logsLines.length === 0 ? (
          <p className="cx-hint">No log output returned for this job.</p>
        ) : (
          <pre className="cx-deploy-curl-code">{logsLines.join('\n')}</pre>
        )}
      </Dialog>
    </>
  )
}
