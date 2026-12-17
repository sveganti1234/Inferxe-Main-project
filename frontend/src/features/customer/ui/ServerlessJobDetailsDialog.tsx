/**
 * Serverless Job Details Dialog — structured workload inspector covering 8 sections
 * derived strictly from reported job, linked endpoint, and GPU profile metadata:
 * 1. Job Overview, 2. Job Configuration, 3. Endpoint Information, 4. GPU Profile,
 * 5. Execution Details, 6. Logs (if supported), 7. Results / Output (if supported),
 * 8. Job Timeline.
 */
import { useEffect, useState } from 'react'
import {
  Activity,
  Check,
  Clock,
  Copy,
  Cpu,
  FileText,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  Square,
  Terminal,
} from 'lucide-react'
import { CustomerApiError } from '../data/http'
import { formatDeploymentTimestamp, humaniseCode } from '../data/selectors'
import {
  fetchServerlessJobLogs,
  formatDurationSeconds,
  formatServerlessRate,
  type ServerlessEndpoint,
  type ServerlessJob,
  type ServerlessJobStatus,
  type ServerlessProfile,
} from '../data/serverless'
import { InlineStatus } from './controls'
import { Dialog } from './Dialog'
import { Button, StatusPill, type PillTone } from './primitives'

function jobStatusTone(status: ServerlessJobStatus): PillTone {
  if (status === 'Completed') return 'success'
  if (status === 'Queued' || status === 'Starting' || status === 'Running') return 'warning'
  if (status === 'Failed' || status === 'Timed Out') return 'danger'
  return 'neutral'
}

export function isActiveJobStatus(status: ServerlessJobStatus): boolean {
  return status === 'Queued' || status === 'Starting' || status === 'Running'
}

function formatResultText(result: unknown): string {
  if (typeof result === 'string') return result
  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

export function ServerlessJobDetailsDialog({
  open,
  job,
  endpoint,
  profile,
  canRefreshStatus = true,
  canCancelJob = false,
  busyAction = false,
  onClose,
  onRefreshStatus,
  onCancelJob,
}: {
  open: boolean
  job: ServerlessJob | null
  endpoint: ServerlessEndpoint | null
  profile: ServerlessProfile | null
  canRefreshStatus?: boolean
  canCancelJob?: boolean
  busyAction?: boolean
  onClose: () => void
  onRefreshStatus?: (job: ServerlessJob) => void
  onCancelJob?: (job: ServerlessJob) => void
}) {
  const [copiedKey, setCopiedKey] = useState<'id' | 'providerId' | 'output' | null>(null)
  const [logsLines, setLogsLines] = useState<string[] | null>(null)
  const [logsLoading, setLogsLoading] = useState(false)
  const [logsError, setLogsError] = useState<string | null>(null)

  useEffect(() => {
    setLogsLines(null)
    setLogsLoading(false)
    setLogsError(null)
    setCopiedKey(null)
  }, [job?.job_id, open])

  if (!job) return null

  const active = isActiveJobStatus(job.status)
  const hasResult = job.result !== null && job.result !== undefined
  const resultText = hasResult ? formatResultText(job.result) : ''

  const copyValue = async (val: string, key: 'id' | 'providerId' | 'output') => {
    try {
      await navigator.clipboard.writeText(val)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      // clipboard unavailable
    }
  }

  const loadLogs = async () => {
    if (!job.logs_supported || !job.provider_id) {
      setLogsError('Execution logs are not supported for this provider or job.')
      return
    }
    setLogsLoading(true)
    setLogsError(null)
    try {
      const lines = await fetchServerlessJobLogs(job.job_id, job.provider_id)
      setLogsLines(lines)
    } catch (err) {
      setLogsError(err instanceof CustomerApiError ? err.message : 'Unable to retrieve job logs.')
    } finally {
      setLogsLoading(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="wide"
      title={`Job ${job.job_id}`}
      description={`${job.endpoint_name} · Submitted ${formatDeploymentTimestamp(job.submitted_at)}`}
      footer={
        <div className="cx-serverless-details-foot">
          <div className="cx-serverless-details-foot__actions">
            {onRefreshStatus && canRefreshStatus ? (
              <Button variant="secondary" size="sm" disabled={busyAction} onClick={() => onRefreshStatus(job)}>
                <RefreshCw size={14} aria-hidden="true" /> Refresh Status
              </Button>
            ) : null}
            {active && onCancelJob && canCancelJob ? (
              <Button
                variant="ghost"
                size="sm"
                className="cx-btn--danger-ghost"
                disabled={busyAction}
                onClick={() => onCancelJob(job)}
              >
                <Square size={14} aria-hidden="true" /> Cancel Job
              </Button>
            ) : null}
          </div>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="cx-deploy-details-content">
        {/* 1. Job Overview */}
        <section className="cx-serverless-detail-box" aria-label="Job Overview">
          <h3>Job Overview</h3>
          <dl className="cx-deploy-details-dl">
            <div>
              <dt>JOB ID</dt>
              <dd className="cx-deploy-details-copy-row">
                <span className="cx-mono">{job.job_id}</span>
                <button
                  type="button"
                  className="cx-iconbtn-sm"
                  onClick={() => void copyValue(job.job_id, 'id')}
                  aria-label="Copy job identifier"
                >
                  {copiedKey === 'id' ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </dd>
            </div>
            <div>
              <dt>STATUS</dt>
              <dd>
                <StatusPill tone={jobStatusTone(job.status)} dot>
                  {job.status}
                </StatusPill>
              </dd>
            </div>
            <div>
              <dt>JOB NAME</dt>
              <dd>{job.job_name?.trim() || 'Not reported'}</dd>
            </div>
            <div>
              <dt>PROVIDER JOB ID</dt>
              <dd className="cx-deploy-details-copy-row">
                <span className="cx-mono">{job.provider_job_id || 'Not reported'}</span>
                {job.provider_job_id ? (
                  <button
                    type="button"
                    className="cx-iconbtn-sm"
                    onClick={() => void copyValue(job.provider_job_id!, 'providerId')}
                    aria-label="Copy provider job identifier"
                  >
                    {copiedKey === 'providerId' ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                ) : null}
              </dd>
            </div>
          </dl>
        </section>

        {/* 2. Job Configuration & 3. Endpoint Information */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="Job Configuration">
            <div className="cx-serverless-form-section__head">
              <Settings2 size={15} aria-hidden="true" />
              <h3>Job Configuration</h3>
            </div>
            <dl className="cx-kv">
              <dt>Container image</dt>
              <dd className="cx-mono">{endpoint?.container_image || 'Not reported'}</dd>
              <dt>Execution timeout</dt>
              <dd className="cx-mono">
                {endpoint ? `${endpoint.execution_timeout_seconds}s` : 'Not reported'}
              </dd>
              <dt>Workload configuration</dt>
              <dd>{endpoint?.workload_config?.trim() ? endpoint.workload_config : 'Not reported'}</dd>
              <dt>Environment variables</dt>
              <dd>
                {endpoint && endpoint.env_var_keys.length > 0
                  ? `${endpoint.env_var_keys.length} configured (${endpoint.env_var_keys.join(', ')}; values hidden)`
                  : 'None configured (values hidden)'}
              </dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Endpoint Information">
            <div className="cx-serverless-form-section__head">
              <Server size={15} aria-hidden="true" />
              <h3>Endpoint Information</h3>
            </div>
            <dl className="cx-kv">
              <dt>Endpoint name</dt>
              <dd>{job.endpoint_name}</dd>
              <dt>Endpoint ID</dt>
              <dd className="cx-mono">{job.endpoint_id}</dd>
              <dt>Provider</dt>
              <dd>{endpoint?.provider_name || job.provider_id || 'Not reported'}</dd>
              <dt>Region</dt>
              <dd className="cx-mono">{endpoint?.region || 'Not reported'}</dd>
              <dt>Endpoint status</dt>
              <dd>{endpoint ? humaniseCode(endpoint.status) : 'Not reported'}</dd>
            </dl>
          </section>
        </div>

        {/* 4. GPU Profile & 5. Execution Details */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="GPU Profile">
            <div className="cx-serverless-form-section__head">
              <Cpu size={15} aria-hidden="true" />
              <h3>GPU Profile</h3>
            </div>
            <dl className="cx-kv">
              <dt>GPU model</dt>
              <dd>{profile?.gpu_model || endpoint?.gpu_model || 'Not reported'}</dd>
              <dt>Profile ID</dt>
              <dd className="cx-mono">{endpoint?.gpu_profile_id || profile?.profile_id || 'Not reported'}</dd>
              <dt>VRAM</dt>
              <dd className="cx-mono">
                {profile && profile.vram_gb > 0 ? `${profile.vram_gb} GB` : 'Not reported'}
              </dd>
              <dt>Architecture</dt>
              <dd>{profile?.architecture?.trim() || 'Not reported'}</dd>
              <dt>Pricing rate</dt>
              <dd className="cx-mono">
                {profile
                  ? formatServerlessRate(profile.price_per_second, profile.price_per_hour_equiv, profile.currency)
                  : 'Not reported'}
              </dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Execution Details">
            <div className="cx-serverless-form-section__head">
              <Activity size={15} aria-hidden="true" />
              <h3>Execution Details</h3>
            </div>
            <dl className="cx-kv">
              <dt>Submitted at</dt>
              <dd className="cx-mono">{formatDeploymentTimestamp(job.submitted_at)}</dd>
              <dt>Execution duration</dt>
              <dd className="cx-mono">
                {job.duration_seconds !== null ? formatDurationSeconds(job.duration_seconds) : 'Not reported'}
              </dd>
              <dt>Provider error</dt>
              <dd>{job.error ? <InlineStatus tone="error">{job.error}</InlineStatus> : 'No error reported'}</dd>
            </dl>
          </section>
        </div>

        {/* 6. Logs (if supported) */}
        <section className="cx-serverless-detail-box" aria-label="Logs">
          <div className="cx-serverless-form-section__head cx-serverless-form-section__head--between">
            <div className="cx-serverless-form-section__title">
              <Terminal size={15} aria-hidden="true" />
              <h3>Execution Logs</h3>
            </div>
            {job.logs_supported && job.provider_id ? (
              <Button variant="secondary" size="sm" disabled={logsLoading} onClick={() => void loadLogs()}>
                <RefreshCw size={13} aria-hidden="true" /> {logsLines === null ? 'Fetch Logs' : 'Refresh Logs'}
              </Button>
            ) : null}
          </div>

          {!job.logs_supported ? (
            <p className="cx-hint">Execution logs are not supported for this provider or job.</p>
          ) : logsLoading ? (
            <p className="cx-hint">Fetching execution logs…</p>
          ) : logsError ? (
            <InlineStatus tone="error">{logsError}</InlineStatus>
          ) : logsLines === null ? (
            <p className="cx-hint">Click Fetch Logs to request recent execution logs from the provider.</p>
          ) : logsLines.length === 0 ? (
            <p className="cx-hint">No log output returned for this job.</p>
          ) : (
            <pre className="cx-deploy-curl-code">{logsLines.join('\n')}</pre>
          )}
        </section>

        {/* 7. Results / Output (if supported / reported) */}
        <section className="cx-serverless-detail-box" aria-label="Results / Output">
          <div className="cx-serverless-form-section__head cx-serverless-form-section__head--between">
            <div className="cx-serverless-form-section__title">
              <FileText size={15} aria-hidden="true" />
              <h3>Results &amp; Output</h3>
            </div>
            {hasResult ? (
              <Button variant="ghost" size="sm" onClick={() => void copyValue(resultText, 'output')}>
                {copiedKey === 'output' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}{' '}
                {copiedKey === 'output' ? 'Copied' : 'Copy Output'}
              </Button>
            ) : null}
          </div>
          {hasResult ? (
            <pre className="cx-deploy-curl-code">{resultText}</pre>
          ) : (
            <p className="cx-hint">
              {active ? 'Job has not produced output yet.' : 'No structured output was returned by the provider.'}
            </p>
          )}
        </section>

        {/* 8. Job Timeline */}
        <section className="cx-serverless-detail-box" aria-label="Job Timeline">
          <div className="cx-serverless-form-section__head">
            <Clock size={15} aria-hidden="true" />
            <h3>Job Timeline</h3>
          </div>
          <ul className="cx-serverless-events">
            <li className="cx-serverless-event">
              <div className="cx-serverless-event__head">
                <ShieldCheck size={14} aria-hidden="true" />
                <span className="cx-serverless-event__type">Submitted</span>
                <span className="cx-mono cx-muted">{formatDeploymentTimestamp(job.submitted_at)}</span>
              </div>
              <p className="cx-serverless-event__msg">
                Workload accepted for endpoint {job.endpoint_name}.
              </p>
            </li>
            <li className="cx-serverless-event">
              <div className="cx-serverless-event__head">
                <span className="cx-serverless-event__type">Current state: {job.status}</span>
                {job.duration_seconds !== null ? (
                  <span className="cx-mono cx-muted">Duration: {formatDurationSeconds(job.duration_seconds)}</span>
                ) : null}
              </div>
              <p className="cx-serverless-event__msg">
                Granular intermediate step timestamps are not reported by the backend.
              </p>
            </li>
          </ul>
        </section>
      </div>
    </Dialog>
  )
}
