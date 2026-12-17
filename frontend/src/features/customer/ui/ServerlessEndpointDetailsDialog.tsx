/**
 * Serverless Endpoint Details Dialog — structured infrastructure inspection modal covering:
 * 1. Endpoint Overview, 2. API Access, 3. Worker Configuration, 4. Container Configuration,
 * 5. Usage Summary, 6. Recent Jobs, and 7. Activity History.
 *
 * Strictly hides secret env values and never fabricates unavailable telemetry.
 */
import { useState } from 'react'
import { Check, Clock, Copy, ExternalLink, Pause, Play, Send, Settings2, Terminal, Trash2, Zap } from 'lucide-react'
import { formatDeploymentTimestamp, formatInteger, humaniseCode } from '../data/selectors'
import {
  formatDurationSeconds,
  type ServerlessEndpoint,
  type ServerlessEndpointUsageRow,
  type ServerlessJob,
} from '../data/serverless'
import { getSection, sectionHref } from '../navigation'
import { Dialog } from './Dialog'
import { mapEndpointStatusLabel } from './ServerlessEndpointsSection'
import { Button, ButtonLink, StatusPill, type PillTone } from './primitives'

function endpointStatusTone(status: string): PillTone {
  const s = status.toLowerCase()
  if (s === 'active') return 'success'
  if (s === 'queued' || s === 'deploying' || s === 'scaling' || s === 'degraded') return 'warning'
  if (s === 'failed' || s === 'deleted') return 'danger'
  return 'neutral'
}

function buildKnownExampleCurl(endpoint: ServerlessEndpoint): string | null {
  if (!endpoint.endpoint_url || endpoint.provider_id.toLowerCase() !== 'runpod') return null
  return [
    `curl -X POST "${endpoint.endpoint_url}" \\`,
    `  -H "Authorization: Bearer <RUNPOD_API_KEY>" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"input": {"prompt": "Hello from Inferxe"}}'`,
  ].join('\n')
}

export function ServerlessEndpointDetailsDialog({
  open,
  endpoint,
  gpuVramGb = null,
  jobs,
  usageRow,
  busyAction = false,
  onClose,
  onEdit,
  onTest,
  onSubmitJob,
  onPauseResume,
  onDelete,
  onInspectLogs,
}: {
  open: boolean
  endpoint: ServerlessEndpoint | null
  gpuVramGb?: number | null
  jobs: ServerlessJob[]
  usageRow: ServerlessEndpointUsageRow | null
  busyAction?: boolean
  onClose: () => void
  onEdit: (endpoint: ServerlessEndpoint) => void
  onTest: (endpoint: ServerlessEndpoint) => void
  onSubmitJob?: (endpoint: ServerlessEndpoint) => void
  onPauseResume: (endpoint: ServerlessEndpoint, nextAction: 'pause' | 'resume') => void
  onDelete: (endpoint: ServerlessEndpoint) => void
  onInspectLogs?: (job: ServerlessJob) => void
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  if (!endpoint) return null

  const copyValue = async (val: string, key: string) => {
    try {
      await navigator.clipboard.writeText(val)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      // clipboard unavailable
    }
  }

  const supports = (action: string) => endpoint.supported_actions.includes(action)
  const associatedJobs = jobs
    .filter((job) => job.endpoint_id === endpoint.id)
    .sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at))
  const orderedEvents = [...endpoint.recent_events].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const isPaused = endpoint.status === 'paused'
  const knownExampleCurl = buildKnownExampleCurl(endpoint)

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="wide"
      title={endpoint.name}
      description="Serverless endpoint overview, API access, worker & container settings, usage telemetry, recent jobs, and activity history."
      footer={
        <div className="cx-serverless-details-foot">
          <div className="cx-serverless-details-foot__actions">
            {supports('submit_job') && onSubmitJob ? (
              <Button variant="primary" size="sm" disabled={busyAction} onClick={() => onSubmitJob(endpoint)}>
                <Send size={14} aria-hidden="true" /> Run Job
              </Button>
            ) : null}
            {supports('test') ? (
              <Button variant="secondary" size="sm" disabled={busyAction} onClick={() => onTest(endpoint)}>
                <Zap size={14} aria-hidden="true" /> Test Endpoint
              </Button>
            ) : null}
            {supports('update') ? (
              <Button variant="secondary" size="sm" disabled={busyAction} onClick={() => onEdit(endpoint)}>
                <Settings2 size={14} aria-hidden="true" /> Edit Config
              </Button>
            ) : null}
            {supports(isPaused ? 'resume' : 'pause') ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busyAction}
                onClick={() => onPauseResume(endpoint, isPaused ? 'resume' : 'pause')}
              >
                {isPaused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
                {isPaused ? 'Resume' : 'Pause'}
              </Button>
            ) : null}
            {supports('delete') ? (
              <Button variant="danger" size="sm" disabled={busyAction} onClick={() => onDelete(endpoint)}>
                <Trash2 size={14} aria-hidden="true" /> Delete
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
        {/* 1. Endpoint Overview */}
        <section className="cx-serverless-detail-box" aria-label="Endpoint Overview">
          <h3>Endpoint Overview</h3>
          <dl className="cx-deploy-details-dl">
            <div>
              <dt>ENDPOINT NAME</dt>
              <dd>{endpoint.name}</dd>
            </div>
            <div>
              <dt>CURRENT STATUS</dt>
              <dd>
                <StatusPill tone={endpointStatusTone(endpoint.status)} dot>
                  {mapEndpointStatusLabel(endpoint.status)}
                </StatusPill>
              </dd>
            </div>
            <div>
              <dt>INFERXE ENDPOINT ID</dt>
              <dd className="cx-deploy-details-copy-row">
                <span className="cx-mono">{endpoint.id}</span>
                <button
                  type="button"
                  className="cx-iconbtn-sm"
                  onClick={() => void copyValue(endpoint.id, 'id')}
                  aria-label="Copy endpoint ID"
                >
                  {copiedKey === 'id' ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </dd>
            </div>
            <div>
              <dt>PROVIDER ENDPOINT ID</dt>
              <dd className="cx-deploy-details-copy-row">
                {endpoint.provider_endpoint_id ? (
                  <>
                    <span className="cx-mono">{endpoint.provider_endpoint_id}</span>
                    <button
                      type="button"
                      className="cx-iconbtn-sm"
                      onClick={() => void copyValue(endpoint.provider_endpoint_id!, 'provider-id')}
                      aria-label="Copy provider endpoint ID"
                    >
                      {copiedKey === 'provider-id' ? <Check size={13} /> : <Copy size={13} />}
                    </button>
                  </>
                ) : (
                  <span className="cx-muted">Pending assignment</span>
                )}
              </dd>
            </div>
            <div>
              <dt>PROVIDER &amp; REGION</dt>
              <dd>
                {endpoint.provider_name} · <span className="cx-mono">{endpoint.region}</span>
              </dd>
            </div>
            <div>
              <dt>GPU MODEL</dt>
              <dd>
                {endpoint.gpu_model}
                {typeof gpuVramGb === 'number' && gpuVramGb > 0 ? ` (${gpuVramGb} GB VRAM)` : ''}
              </dd>
            </div>
            <div>
              <dt>CREATED</dt>
              <dd className="cx-mono">{formatDeploymentTimestamp(endpoint.created_at)}</dd>
            </div>
          </dl>
        </section>

        {/* 2. API Access */}
        <section className="cx-serverless-detail-box" aria-label="API Access">
          <div className="cx-serverless-form-section__head cx-serverless-form-section__head--between">
            <h3>API Access</h3>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void copyValue(endpoint.id, 'api-id')}
                aria-label="Copy endpoint ID button"
              >
                {copiedKey === 'api-id' ? <Check size={13} /> : <Copy size={13} />}{' '}
                {copiedKey === 'api-id' ? 'Copied ID' : 'Copy Endpoint ID'}
              </Button>
              {endpoint.endpoint_url ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void copyValue(endpoint.endpoint_url!, 'url')}
                  aria-label="Copy endpoint URL"
                >
                  {copiedKey === 'url' ? <Check size={13} /> : <Copy size={13} />}{' '}
                  {copiedKey === 'url' ? 'Copied URL' : 'Copy URL'}
                </Button>
              ) : null}
            </div>
          </div>

          <dl className="cx-kv">
            <dt>Endpoint URL</dt>
            <dd className="cx-mono">
              {endpoint.endpoint_url ? endpoint.endpoint_url : 'Not assigned yet'}
            </dd>
          </dl>

          <p className="cx-hint">
            Submit workloads directly from Inferxe using <strong>Run Job</strong> (routed securely through{' '}
            <span className="cx-mono">/api/v1/serverless/jobs</span> with your customer session) without exposing provider
            API secrets in the browser.
          </p>

          {knownExampleCurl ? (
            <pre className="cx-deploy-curl-code">{knownExampleCurl}</pre>
          ) : null}
        </section>

        {/* 3. Worker Configuration & 4. Container Configuration */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="Worker Configuration">
            <h3>Worker Configuration</h3>
            <dl className="cx-kv">
              <dt>Minimum workers</dt>
              <dd className="cx-mono">{endpoint.min_workers}</dd>
              <dt>Maximum workers</dt>
              <dd className="cx-mono">{endpoint.max_workers}</dd>
              <dt>Current active workers</dt>
              <dd className="cx-mono">{endpoint.active_workers}</dd>
              <dt>Scaling policy</dt>
              <dd className="cx-mono">
                {endpoint.autoscaling.metric} (target {endpoint.autoscaling.target}, idle {endpoint.autoscaling.idle_timeout_seconds}s)
              </dd>
              <dt>Execution timeout</dt>
              <dd className="cx-mono">{endpoint.execution_timeout_seconds}s</dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Container Configuration">
            <h3>Container Configuration</h3>
            <dl className="cx-kv">
              <dt>Container image</dt>
              <dd className="cx-mono">{endpoint.container_image}</dd>
              <dt>Environment variables</dt>
              <dd className="cx-mono">
                {endpoint.env_var_keys.length > 0 ? endpoint.env_var_keys.join(', ') : 'None configured'}
              </dd>
            </dl>
            {endpoint.env_var_keys.length > 0 ? (
              <p className="cx-hint">Variable names only — stored secret values are masked and never returned.</p>
            ) : null}
            {endpoint.workload_config ? (
              <div>
                <p className="cx-hint" style={{ marginBottom: 4 }}>Workload configuration</p>
                <pre className="cx-deploy-curl-code">{endpoint.workload_config}</pre>
              </div>
            ) : (
              <p className="cx-hint">No additional workload configuration specified.</p>
            )}
          </section>
        </div>

        {/* 5. Usage Summary */}
        <section className="cx-serverless-detail-box" aria-label="Usage Summary">
          <h3>Usage Summary</h3>
          <dl className="cx-kv">
            <dt>Recorded requests</dt>
            <dd className="cx-mono">
              {typeof endpoint.request_count === 'number' ? formatInteger(endpoint.request_count) : 'Not reported'}
            </dd>
            <dt>Provider-reported GPU consumption</dt>
            <dd className="cx-mono">
              {usageRow ? formatDurationSeconds(usageRow.gpu_consumption_seconds) : 'Telemetry unavailable'}
            </dd>
            <dt>Provider-reported worker-hours</dt>
            <dd className="cx-mono">
              {usageRow ? `${usageRow.worker_hours.toFixed(3)} hrs` : 'Telemetry unavailable'}
            </dd>
            <dt>Provider-billed cost</dt>
            <dd className="cx-mono">
              {usageRow && usageRow.cost !== null && usageRow.currency
                ? `${usageRow.currency} ${usageRow.cost.toFixed(2)}`
                : 'Not reported'}
            </dd>
          </dl>
        </section>

        {/* 6. Recent Jobs */}
        <section className="cx-serverless-detail-box" aria-label="Recent Jobs">
          <div className="cx-serverless-form-section__head cx-serverless-form-section__head--between">
            <h3>Recent Jobs ({associatedJobs.length})</h3>
            <ButtonLink to={sectionHref(getSection('serverless-jobs'))} variant="ghost" size="sm">
              <ExternalLink size={13} aria-hidden="true" /> Open Jobs Tab
            </ButtonLink>
          </div>
          {associatedJobs.length === 0 ? (
            <p className="cx-hint">No execution jobs recorded for this endpoint yet.</p>
          ) : (
            <ul className="cx-deploy-history-list">
              {associatedJobs.slice(0, 6).map((job) => (
                <li key={job.job_id} className="cx-deploy-history-item">
                  <div className="cx-deploy-history-body">
                    <div className="cx-deploy-history-badges">
                      <span className="cx-mono">{job.job_id}</span>
                      <StatusPill
                        tone={
                          job.status === 'Completed'
                            ? 'success'
                            : job.status === 'Running' || job.status === 'Starting' || job.status === 'Queued'
                              ? 'warning'
                              : job.status === 'Failed' || job.status === 'Timed Out'
                                ? 'danger'
                                : 'neutral'
                        }
                        dot
                      >
                        {job.status}
                      </StatusPill>
                      <span className="cx-mono cx-muted">{formatDurationSeconds(job.duration_seconds)}</span>
                    </div>
                    <div className="cx-mono cx-deploy-history-timestamp">
                      <Clock size={12} aria-hidden="true" />
                      <span>{formatDeploymentTimestamp(job.submitted_at)}</span>
                    </div>
                    {job.logs_supported && onInspectLogs ? (
                      <Button variant="ghost" size="sm" onClick={() => onInspectLogs(job)}>
                        <Terminal size={13} aria-hidden="true" /> Logs
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 7. Activity History */}
        <section className="cx-deploy-history" aria-label="Activity History">
          <div className="cx-deploy-history-head">
            <div>
              <h3 className="cx-deploy-history-title">Activity History</h3>
              <p className="cx-hint">Chronological creation, configuration, scaling, pause/resume, and failure events</p>
            </div>
          </div>
          {orderedEvents.length === 0 ? (
            <p className="cx-hint">No lifecycle events recorded yet.</p>
          ) : (
            <ol className="cx-deploy-history-list">
              {orderedEvents.map((ev) => (
                <li key={ev.id} className="cx-deploy-history-item">
                  <div className="cx-deploy-history-body">
                    <div className="cx-deploy-history-badges">
                      <span className="cx-deploy-history-event-label">{humaniseCode(ev.event_type)}</span>
                    </div>
                    <div className="cx-mono cx-deploy-history-timestamp">
                      <Clock size={12} aria-hidden="true" />
                      <span>{formatDeploymentTimestamp(ev.created_at)}</span>
                    </div>
                    <p className="cx-deploy-history-msg">{ev.message}</p>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </Dialog>
  )
}
