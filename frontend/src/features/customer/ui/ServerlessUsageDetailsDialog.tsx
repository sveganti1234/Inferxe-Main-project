/**
 * Serverless Usage Record Details Dialog — structured inspector covering 8 sections
 * using strictly provider-reported usage & billing telemetry enriched with verified
 * endpoint and GPU profile metadata:
 * 1. Usage Overview, 2. Endpoint Information, 3. Job Information, 4. GPU Profile,
 * 5. Compute Consumption, 6. Provider Information, 7. Reported Cost, 8. Usage Period.
 */
import { useState } from 'react'
import {
  Activity,
  Calendar,
  Check,
  Copy,
  Cpu,
  Layers,
  Server,
  Wallet,
} from 'lucide-react'
import { formatDeploymentTimestamp, formatInteger, humaniseCode } from '../data/selectors'
import {
  formatDurationSeconds,
  type ServerlessBillingRecord,
  type ServerlessEndpoint,
  type ServerlessEndpointUsageRow,
  type ServerlessProfile,
} from '../data/serverless'
import { Dialog } from './Dialog'
import { Button } from './primitives'

export type ServerlessUsageInspectTarget =
  | {
      kind: 'usage'
      row: ServerlessEndpointUsageRow
      endpoint: ServerlessEndpoint | null
      profile: ServerlessProfile | null
      inferredPeriod: string | null
      inferredRecordedAt: string | null
    }
  | {
      kind: 'billing'
      record: ServerlessBillingRecord
      endpoint: ServerlessEndpoint | null
      profile: ServerlessProfile | null
    }

function formatMoney(amount: number | null, currency: string | null): string {
  if (amount === null || !Number.isFinite(amount)) return 'Not reported'
  return currency ? `${currency} ${amount.toFixed(2)}` : amount.toFixed(2)
}

export function ServerlessUsageDetailsDialog({
  open,
  target,
  onClose,
}: {
  open: boolean
  target: ServerlessUsageInspectTarget | null
  onClose: () => void
}) {
  const [copiedKey, setCopiedKey] = useState<'record' | 'endpoint' | 'job' | null>(null)

  if (!target) return null

  const isUsage = target.kind === 'usage'
  const endpoint = target.endpoint
  const profile = target.profile

  const recordId = isUsage ? target.row.record_id?.trim() || null : target.record.id
  const endpointName = isUsage ? target.row.endpoint_name : target.record.endpoint_name || 'All endpoints'
  const endpointId = isUsage ? target.row.endpoint_id : endpoint?.id ?? null
  const jobId = isUsage ? target.row.job_id?.trim() || null : null
  const requests = isUsage ? target.row.requests : null
  const gpuModel = isUsage
    ? target.row.gpu_model?.trim() || profile?.gpu_model || endpoint?.gpu_model || null
    : profile?.gpu_model || endpoint?.gpu_model || null
  const gpuProfileId = isUsage
    ? target.row.gpu_profile_id?.trim() || endpoint?.gpu_profile_id || profile?.profile_id || null
    : endpoint?.gpu_profile_id || profile?.profile_id || null
  const providerName = isUsage
    ? target.row.provider_name?.trim() || endpoint?.provider_name || null
    : endpoint?.provider_name || null
  const providerId = isUsage
    ? target.row.provider_id?.trim() || endpoint?.provider_id || null
    : endpoint?.provider_id || null
  const costAmount = isUsage ? target.row.cost : target.record.amount
  const currency = isUsage ? target.row.currency : target.record.currency
  const usagePeriod = isUsage ? target.row.usage_period?.trim() || target.inferredPeriod : target.record.period_label
  const recordedAt = isUsage ? target.row.recorded_at?.trim() || target.inferredRecordedAt : target.record.recorded_at

  const copyId = async (val: string, key: 'record' | 'endpoint' | 'job') => {
    try {
      await navigator.clipboard.writeText(val)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      // clipboard unavailable
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="wide"
      title={recordId ? `Usage Record · ${recordId}` : `Endpoint Usage · ${endpointName}`}
      description={
        isUsage
          ? 'Provider-reported compute consumption and associated endpoint spend.'
          : 'Provider-reported billing entry reconciled with serverless endpoint activity.'
      }
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="cx-deploy-details-content">
        {/* 1. Usage Overview */}
        <section className="cx-serverless-detail-box" aria-label="Usage Overview">
          <h3>Usage Overview</h3>
          <dl className="cx-deploy-details-dl">
            <div>
              <dt>USAGE RECORD ID</dt>
              <dd className="cx-deploy-details-copy-row">
                <span className="cx-mono">{recordId || 'Not reported'}</span>
                {recordId ? (
                  <button
                    type="button"
                    className="cx-iconbtn-sm"
                    onClick={() => void copyId(recordId, 'record')}
                    aria-label="Copy usage record ID"
                  >
                    {copiedKey === 'record' ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                ) : null}
              </dd>
            </div>
            <div>
              <dt>RECORD TYPE</dt>
              <dd>{isUsage ? 'Endpoint compute usage' : 'Provider billing record'}</dd>
            </div>
            <div>
              <dt>DESCRIPTION</dt>
              <dd>{isUsage ? `Compute consumption for ${endpointName}` : target.record.description}</dd>
            </div>
            <div>
              <dt>REPORTED COST</dt>
              <dd className="cx-mono">{formatMoney(costAmount, currency)}</dd>
            </div>
          </dl>
        </section>

        {/* 2. Endpoint Information & 3. Job Information */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="Endpoint Information">
            <div className="cx-serverless-form-section__head">
              <Server size={15} aria-hidden="true" />
              <h3>Endpoint Information</h3>
            </div>
            <dl className="cx-kv">
              <dt>Endpoint name</dt>
              <dd>{endpointName}</dd>
              <dt>Endpoint ID</dt>
              <dd className="cx-mono">{endpointId || 'Not reported'}</dd>
              <dt>Endpoint status</dt>
              <dd>{endpoint ? humaniseCode(endpoint.status) : 'Not reported'}</dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Job Information">
            <div className="cx-serverless-form-section__head">
              <Layers size={15} aria-hidden="true" />
              <h3>Job Information</h3>
            </div>
            <dl className="cx-kv">
              <dt>Job ID</dt>
              <dd className="cx-mono">{jobId || 'Not reported'}</dd>
              <dt>Metered requests</dt>
              <dd className="cx-mono">
                {requests !== null && Number.isFinite(requests) ? formatInteger(requests) : 'Not reported'}
              </dd>
              <dt>Attribution note</dt>
              <dd className="cx-hint">
                {jobId
                  ? 'Linked directly to job execution record.'
                  : 'Provider reports endpoint-aggregated usage rather than itemized per-job metering.'}
              </dd>
            </dl>
          </section>
        </div>

        {/* 4. GPU Profile & 5. Compute Consumption */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="GPU Profile">
            <div className="cx-serverless-form-section__head">
              <Cpu size={15} aria-hidden="true" />
              <h3>GPU Profile</h3>
            </div>
            <dl className="cx-kv">
              <dt>GPU model</dt>
              <dd>{gpuModel || 'Not reported'}</dd>
              <dt>Profile ID</dt>
              <dd className="cx-mono">{gpuProfileId || 'Not reported'}</dd>
              <dt>VRAM</dt>
              <dd className="cx-mono">
                {profile && profile.vram_gb > 0 ? `${profile.vram_gb} GB` : 'Not reported'}
              </dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Compute Consumption">
            <div className="cx-serverless-form-section__head">
              <Activity size={15} aria-hidden="true" />
              <h3>Compute Consumption</h3>
            </div>
            <dl className="cx-kv">
              <dt>GPU compute time</dt>
              <dd className="cx-mono">
                {isUsage ? formatDurationSeconds(target.row.gpu_consumption_seconds) : 'Not reported'}
              </dd>
              <dt>Execution duration</dt>
              <dd className="cx-mono">
                {isUsage ? formatDurationSeconds(target.row.execution_duration_seconds) : 'Not reported'}
              </dd>
              <dt>Worker hours</dt>
              <dd className="cx-mono">
                {isUsage ? `${target.row.worker_hours.toFixed(3)} hrs` : 'Not reported'}
              </dd>
            </dl>
          </section>
        </div>

        {/* 6. Provider Information & 7. Reported Cost */}
        <div className="cx-grid cx-grid--2">
          <section className="cx-serverless-detail-box" aria-label="Provider Information">
            <div className="cx-serverless-form-section__head">
              <Server size={15} aria-hidden="true" />
              <h3>Provider Information</h3>
            </div>
            <dl className="cx-kv">
              <dt>Provider name</dt>
              <dd>{providerName || 'Not reported'}</dd>
              <dt>Provider ID</dt>
              <dd className="cx-mono">{providerId || 'Not reported'}</dd>
              <dt>Region</dt>
              <dd className="cx-mono">{endpoint?.region || 'Not reported'}</dd>
            </dl>
          </section>

          <section className="cx-serverless-detail-box" aria-label="Reported Cost">
            <div className="cx-serverless-form-section__head">
              <Wallet size={15} aria-hidden="true" />
              <h3>Reported Cost</h3>
            </div>
            <dl className="cx-kv">
              <dt>Currency</dt>
              <dd className="cx-mono">{currency || 'Not reported'}</dd>
              <dt>Provider-reported spend</dt>
              <dd className="cx-mono">{formatMoney(costAmount, currency)}</dd>
              <dt>Source</dt>
              <dd>Direct provider billing telemetry (not calculated from planning rates)</dd>
            </dl>
          </section>
        </div>

        {/* 8. Usage Period */}
        <section className="cx-serverless-detail-box" aria-label="Usage Period">
          <div className="cx-serverless-form-section__head">
            <Calendar size={15} aria-hidden="true" />
            <h3>Usage Period</h3>
          </div>
          <dl className="cx-kv">
            <dt>Period</dt>
            <dd className="cx-mono">{usagePeriod || 'Not reported'}</dd>
            <dt>Recorded timestamp</dt>
            <dd className="cx-mono">
              {recordedAt ? formatDeploymentTimestamp(recordedAt) : 'Not reported'}
            </dd>
          </dl>
        </section>
      </div>
    </Dialog>
  )
}
