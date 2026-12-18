/**
 * Serverless GPU client contracts, capability guards, and form validation helpers.
 *
 * Strictly isolated from Dedicated GPU (`serviceClients.ts` / `marketplace.ts`):
 * - Uses `/api/v1/serverless/*` customer endpoints.
 * - Never falls back to Dedicated GPU offerings as Serverless GPU inventory.
 * - Never fabricates endpoint deployments, jobs, pricing, or provider usage.
 */
import { CustomerApiError, customerRequest } from './http'

export type ServerlessCapabilityKey =
  | 'serverless_profiles'
  | 'serverless_endpoints'
  | 'serverless_create_endpoint'
  | 'serverless_update_endpoint'
  | 'serverless_delete_endpoint'
  | 'serverless_pause_resume_endpoint'
  | 'serverless_test_endpoint'
  | 'serverless_submit_job'
  | 'serverless_job_status'
  | 'serverless_cancel_job'
  | 'serverless_logs'
  | 'serverless_usage'

export type ServerlessEndpointStatus =
  | 'queued'
  | 'deploying'
  | 'active'
  | 'paused'
  | 'scaling'
  | 'degraded'
  | 'failed'
  | 'deleted'

export type ServerlessJobStatus =
  | 'Queued'
  | 'Starting'
  | 'Running'
  | 'Completed'
  | 'Failed'
  | 'Timed Out'
  | 'Cancelled'

export type ScalingMetric = 'queue-depth' | 'concurrency' | 'gpu-utilization'

export interface ServerlessProviderCapability {
  provider_id: string
  display_name: string
  status: string
  enabled: boolean
  configured: boolean
  is_mock?: boolean
  supports_serverless: boolean
  supported_operations: string[]
  supported_scaling_metrics?: string[]
  regions: string[]
}

export interface ServerlessProfile {
  profile_id: string
  gpu_model: string
  manufacturer?: string | null
  architecture?: string | null
  compute_specs?: string | null
  vram_gb: number
  provider_id: string
  provider_name: string
  region: string
  currency: string
  price_per_second: number | null
  price_per_hour_equiv: number | null
  available: boolean
  availability_note?: string | null
  capabilities: string[]
}

export interface ServerlessCapabilitiesSummary {
  backend_integrated: boolean
  supported_providers: ServerlessProviderCapability[]
  providers: ServerlessProviderCapability[]
  profiles: ServerlessProfile[]
}

export interface ServerlessAutoscalingConfig {
  metric: string
  target: number
  idle_timeout_seconds: number
}

export interface ServerlessEndpointEvent {
  id: string
  event_type: string
  message: string
  created_at: string
}

export interface ServerlessEndpoint {
  id: string
  provider_endpoint_id?: string | null
  name: string
  provider_id: string
  provider_name: string
  region: string
  gpu_profile_id: string
  gpu_model: string
  endpoint_url: string | null
  status: ServerlessEndpointStatus
  active_workers: number
  min_workers: number
  max_workers: number
  request_count: number
  created_at: string
  container_image: string
  workload_config: string | null
  env_var_keys: string[]
  autoscaling: ServerlessAutoscalingConfig
  execution_timeout_seconds: number
  supported_actions: string[]
  recent_events: ServerlessEndpointEvent[]
}

export interface ServerlessJob {
  job_id: string
  provider_job_id?: string | null
  job_name?: string | null
  endpoint_id: string
  endpoint_name: string
  provider_id?: string
  submitted_at: string
  duration_seconds: number | null
  status: ServerlessJobStatus
  result: unknown
  error: string | null
  logs_supported: boolean
}

export interface ServerlessEndpointUsageRow {
  record_id?: string | null
  endpoint_id: string
  endpoint_name: string
  job_id?: string | null
  gpu_profile_id?: string | null
  gpu_model?: string | null
  provider_id?: string | null
  provider_name?: string | null
  usage_period?: string | null
  recorded_at?: string | null
  gpu_consumption_seconds: number
  execution_duration_seconds: number
  worker_hours: number
  requests: number
  cost: number | null
  currency: string | null
}

export interface ServerlessBillingRecord {
  id: string
  period_label: string
  endpoint_name: string | null
  description: string
  amount: number
  currency: string
  recorded_at: string
}

export interface ServerlessUsageSummary {
  backend_integrated: boolean
  usage: {
    gpu_consumption_seconds: number
    execution_duration_seconds: number
    worker_hours: number
    storage_charge: number | null
    network_charge: number | null
    currency: string | null
  } | null
  endpoint_usage: ServerlessEndpointUsageRow[]
  billing_history: ServerlessBillingRecord[]
}

export interface EnvVarEntry {
  id: string
  key: string
  value: string
}

export interface CreateEndpointDraft {
  name: string
  providerId: string
  region: string
  gpuProfileId: string
  containerImage: string
  workloadConfig: string
  envVars: EnvVarEntry[]
  minWorkers: number
  maxWorkers: number
  scalingMetric: ScalingMetric
  scalingTarget: number
  idleTimeoutSeconds: number
  executionTimeoutSeconds: number
}

export type CreateEndpointValidationErrors = Partial<Record<keyof CreateEndpointDraft | 'envVars', string>>

export const SCALING_METRIC_OPTIONS: Array<{
  value: ScalingMetric
  label: string
  targetLabel: string
  targetHint: string
  defaultTarget: number
}> = [
  {
    value: 'queue-depth',
    label: 'Queue depth (pending jobs)',
    targetLabel: 'Target queued jobs per worker',
    targetHint: 'Scale out when queued requests per worker exceed this threshold.',
    defaultTarget: 4,
  },
  {
    value: 'concurrency',
    label: 'Concurrent requests per worker',
    targetLabel: 'Max concurrent requests per worker',
    targetHint: 'Launch additional workers when active concurrency exceeds this count.',
    defaultTarget: 8,
  },
  {
    value: 'gpu-utilization',
    label: 'GPU utilization (%)',
    targetLabel: 'Target GPU utilization (%)',
    targetHint: 'Target average compute utilization between 1% and 100%.',
    defaultTarget: 75,
  },
]

let nextEnvId = 1
export const createEnvVarRow = (key = '', value = ''): EnvVarEntry => ({
  id: `env-${nextEnvId++}`,
  key,
  value,
})

export function createInitialEndpointDraft(profile?: ServerlessProfile | null): CreateEndpointDraft {
  return {
    name: '',
    providerId: profile?.provider_id ?? '',
    region: profile?.region ?? '',
    gpuProfileId: profile?.profile_id ?? '',
    containerImage: '',
    workloadConfig: '',
    envVars: [],
    minWorkers: 0,
    maxWorkers: 2,
    scalingMetric: 'queue-depth',
    scalingTarget: 4,
    idleTimeoutSeconds: 60,
    executionTimeoutSeconds: 300,
  }
}

export function draftFromExistingEndpoint(endpoint: ServerlessEndpoint): CreateEndpointDraft {
  const metricMatch = SCALING_METRIC_OPTIONS.find((m) => m.value === endpoint.autoscaling.metric)?.value ?? 'queue-depth'
  return {
    name: endpoint.name,
    providerId: endpoint.provider_id,
    region: endpoint.region,
    gpuProfileId: endpoint.gpu_profile_id,
    containerImage: endpoint.container_image,
    workloadConfig: endpoint.workload_config ?? '',
    envVars: endpoint.env_var_keys.map((key) => createEnvVarRow(key, '')),
    minWorkers: endpoint.min_workers,
    maxWorkers: endpoint.max_workers,
    scalingMetric: metricMatch,
    scalingTarget: endpoint.autoscaling.target,
    idleTimeoutSeconds: endpoint.autoscaling.idle_timeout_seconds,
    executionTimeoutSeconds: endpoint.execution_timeout_seconds,
  }
}

const ENDPOINT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export function validateEndpointDraft(
  draft: CreateEndpointDraft,
  opts: { isEdit?: boolean } = {},
): CreateEndpointValidationErrors {
  const errors: CreateEndpointValidationErrors = {}

  if (!opts.isEdit) {
    const trimmedName = draft.name.trim()
    if (!trimmedName) {
      errors.name = 'Endpoint name is required.'
    } else if (!ENDPOINT_NAME_RE.test(trimmedName)) {
      errors.name = 'Use 3–63 lowercase letters, numbers, or hyphens (start and end with alphanumeric).'
    }

    if (!draft.providerId.trim()) {
      errors.providerId = 'Select a serverless-capable GPU provider.'
    }
    if (!draft.region.trim()) {
      errors.region = 'Select a target deployment region.'
    }
    if (!draft.gpuProfileId.trim()) {
      errors.gpuProfileId = 'Select a verified serverless GPU profile.'
    }
  }

  const image = draft.containerImage.trim()
  if (!image) {
    errors.containerImage = 'Docker image reference is required (e.g. registry.example.com/team/worker:tag).'
  } else if (/\s/.test(image)) {
    errors.containerImage = 'Docker image reference cannot contain spaces.'
  }

  const workload = draft.workloadConfig.trim()
  if (workload && (workload.startsWith('{') || workload.startsWith('['))) {
    try {
      JSON.parse(workload)
    } catch {
      errors.workloadConfig = 'Workload JSON configuration is invalid.'
    }
  }

  const seenKeys = new Set<string>()
  for (const row of draft.envVars) {
    const key = row.key.trim()
    if (!key && !row.value) continue
    if (!ENV_KEY_RE.test(key)) {
      errors.envVars = 'Environment variable keys must match [A-Za-z_][A-Za-z0-9_]*.'
      break
    }
    if (seenKeys.has(key)) {
      errors.envVars = `Duplicate environment variable key "${key}".`
      break
    }
    seenKeys.add(key)
  }

  if (!Number.isInteger(draft.minWorkers) || draft.minWorkers < 0 || draft.minWorkers > 32) {
    errors.minWorkers = 'Minimum workers must be an integer between 0 and 32.'
  }

  if (!Number.isInteger(draft.maxWorkers) || draft.maxWorkers < 1 || draft.maxWorkers > 64) {
    errors.maxWorkers = 'Maximum workers must be an integer between 1 and 64.'
  } else if (Number.isInteger(draft.minWorkers) && draft.maxWorkers < draft.minWorkers) {
    errors.maxWorkers = 'Maximum workers must be greater than or equal to minimum workers.'
  }

  if (!Number.isInteger(draft.scalingTarget) || draft.scalingTarget < 1) {
    errors.scalingTarget = 'Autoscaling target must be at least 1.'
  } else if (draft.scalingMetric === 'gpu-utilization' && draft.scalingTarget > 100) {
    errors.scalingTarget = 'GPU utilization target must be between 1% and 100%.'
  }

  if (!Number.isInteger(draft.idleTimeoutSeconds) || draft.idleTimeoutSeconds < 10 || draft.idleTimeoutSeconds > 3600) {
    errors.idleTimeoutSeconds = 'Idle scale-down timeout must be between 10 and 3600 seconds.'
  }

  if (
    !Number.isInteger(draft.executionTimeoutSeconds) ||
    draft.executionTimeoutSeconds < 10 ||
    draft.executionTimeoutSeconds > 86400
  ) {
    errors.executionTimeoutSeconds = 'Execution timeout must be between 10 and 86400 seconds.'
  }

  return errors
}

export function buildEnvMap(
  rows: EnvVarEntry[],
  opts: { omitEmptyValues?: boolean } = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    if (opts.omitEmptyValues && row.value === '') continue
    env[key] = row.value
  }
  return env
}

export function providerSupportsCapability(
  provider: ServerlessProviderCapability | undefined,
  capability: ServerlessCapabilityKey,
): boolean {
  if (!provider || !provider.enabled || !provider.configured || !provider.supports_serverless) return false
  return provider.supported_operations.includes(capability)
}

export function formatServerlessRate(
  pricePerSecond: number | null,
  pricePerHourEquiv: number | null,
  currency: string,
): string {
  if (pricePerSecond !== null) {
    return `${currency} ${pricePerSecond.toFixed(4)}/sec`
  }
  if (pricePerHourEquiv !== null) {
    return `${currency} ${pricePerHourEquiv.toFixed(2)}/hr`
  }
  return 'Pricing not configured'
}

export function formatDurationSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—'
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  const mins = Math.floor(seconds / 60)
  const rem = Math.round(seconds % 60)
  return `${mins}m ${rem}s`
}

/* ── Authenticated Serverless GPU API Clients ── */

function isUnintegratedReadError(err: unknown): boolean {
  return err instanceof CustomerApiError && (err.status === 404 || err.status === 501)
}

export async function fetchServerlessCapabilities(signal?: AbortSignal): Promise<ServerlessCapabilitiesSummary> {
  try {
    const body = await customerRequest<Partial<ServerlessCapabilitiesSummary>>('/api/v1/serverless/capabilities', {
      signal,
    })
    return {
      backend_integrated: Boolean(body?.backend_integrated),
      supported_providers: Array.isArray(body?.supported_providers) ? body.supported_providers : [],
      providers: Array.isArray(body?.providers) ? body.providers : [],
      profiles: Array.isArray(body?.profiles) ? body.profiles : [],
    }
  } catch (err) {
    if (isUnintegratedReadError(err)) {
      return { backend_integrated: false, supported_providers: [], providers: [], profiles: [] }
    }
    throw err
  }
}

export async function fetchServerlessEndpoints(
  signal?: AbortSignal,
): Promise<{ backendIntegrated: boolean; supportedProviders: string[]; endpoints: ServerlessEndpoint[] }> {
  try {
    const body = await customerRequest<{
      backend_integrated?: boolean
      supported_providers?: string[]
      endpoints?: ServerlessEndpoint[]
    }>('/api/v1/serverless/endpoints', { signal })
    return {
      backendIntegrated: Boolean(body?.backend_integrated),
      supportedProviders: Array.isArray(body?.supported_providers) ? body.supported_providers : [],
      endpoints: Array.isArray(body?.endpoints) ? body.endpoints : [],
    }
  } catch (err) {
    if (isUnintegratedReadError(err)) {
      return { backendIntegrated: false, supportedProviders: [], endpoints: [] }
    }
    throw err
  }
}

export function generateIdempotencyKey(prefix = 'srv'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function createServerlessEndpoint(
  draft: CreateEndpointDraft,
  idempotencyKey?: string,
): Promise<ServerlessEndpoint> {
  const body = await customerRequest<{ endpoint?: ServerlessEndpoint }>('/api/v1/serverless/endpoints', {
    method: 'POST',
    body: {
      name: draft.name.trim(),
      provider_id: draft.providerId.trim(),
      region: draft.region.trim(),
      gpu_profile_id: draft.gpuProfileId.trim(),
      container_image: draft.containerImage.trim(),
      workload_config: draft.workloadConfig.trim() || null,
      env_vars: buildEnvMap(draft.envVars),
      min_workers: draft.minWorkers,
      max_workers: draft.maxWorkers,
      autoscaling: {
        metric: draft.scalingMetric,
        target: draft.scalingTarget,
        idle_timeout_seconds: draft.idleTimeoutSeconds,
      },
      execution_timeout_seconds: draft.executionTimeoutSeconds,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    },
  })
  if (!body?.endpoint) {
    throw new CustomerApiError('invalid_response', 'Server returned an invalid endpoint payload.')
  }
  return body.endpoint
}

export async function fetchServerlessEndpointDetail(
  endpointId: string,
  signal?: AbortSignal,
): Promise<ServerlessEndpoint> {
  const body = await customerRequest<{ endpoint?: ServerlessEndpoint }>(
    `/api/v1/serverless/endpoints/${encodeURIComponent(endpointId)}`,
    { signal },
  )
  if (!body?.endpoint) {
    throw new CustomerApiError('invalid_response', 'Server returned an invalid endpoint payload.')
  }
  return body.endpoint
}

export async function updateServerlessEndpoint(
  endpointId: string,
  providerId: string,
  draft: CreateEndpointDraft,
): Promise<ServerlessEndpoint> {
  // Omit blank masked password rows so unedited secrets remain untouched at the provider.
  const envVars = buildEnvMap(draft.envVars, { omitEmptyValues: true })
  const body = await customerRequest<{ endpoint?: ServerlessEndpoint }>(
    `/api/v1/serverless/endpoints/${encodeURIComponent(endpointId)}`,
    {
      method: 'PATCH',
      query: { provider_id: providerId },
      body: {
        container_image: draft.containerImage.trim(),
        workload_config: draft.workloadConfig.trim() || null,
        ...(Object.keys(envVars).length > 0 ? { env_vars: envVars } : {}),
        min_workers: draft.minWorkers,
        max_workers: draft.maxWorkers,
        autoscaling: {
          metric: draft.scalingMetric,
          target: draft.scalingTarget,
          idle_timeout_seconds: draft.idleTimeoutSeconds,
        },
        execution_timeout_seconds: draft.executionTimeoutSeconds,
      },
    },
  )
  if (!body?.endpoint) {
    throw new CustomerApiError('invalid_response', 'Server returned an invalid endpoint payload.')
  }
  return body.endpoint
}

export async function runServerlessEndpointAction(
  endpointId: string,
  providerId: string,
  action: 'pause' | 'resume' | 'test',
): Promise<unknown> {
  return customerRequest<{ success?: boolean; result?: unknown }>(
    `/api/v1/serverless/endpoints/${encodeURIComponent(endpointId)}/${action}`,
    {
      method: 'POST',
      query: { provider_id: providerId },
    },
  )
}

export async function deleteServerlessEndpoint(endpointId: string, providerId: string): Promise<void> {
  await customerRequest<unknown>(`/api/v1/serverless/endpoints/${encodeURIComponent(endpointId)}`, {
    method: 'DELETE',
    query: { provider_id: providerId },
  })
}

export async function fetchServerlessJobs(
  endpointId?: string,
  signal?: AbortSignal,
): Promise<{ backendIntegrated: boolean; jobs: ServerlessJob[] }> {
  try {
    const body = await customerRequest<{ backend_integrated?: boolean; jobs?: ServerlessJob[] }>(
      '/api/v1/serverless/jobs',
      {
        query: endpointId ? { endpoint_id: endpointId } : undefined,
        signal,
      },
    )
    return {
      backendIntegrated: Boolean(body?.backend_integrated),
      jobs: Array.isArray(body?.jobs) ? body.jobs : [],
    }
  } catch (err) {
    if (isUnintegratedReadError(err)) {
      return { backendIntegrated: false, jobs: [] }
    }
    throw err
  }
}

export async function submitServerlessJob(
  endpointId: string,
  providerId: string,
  payload: Record<string, unknown>,
  options: { sync?: boolean; idempotencyKey?: string } = {},
): Promise<ServerlessJob> {
  const body = await customerRequest<{ job?: ServerlessJob }>('/api/v1/serverless/jobs', {
    method: 'POST',
    query: { provider_id: providerId },
    body: {
      endpoint_id: endpointId,
      payload,
      sync: Boolean(options.sync),
      ...(options.idempotencyKey ? { idempotency_key: options.idempotencyKey } : {}),
    },
  })
  if (!body?.job) {
    throw new CustomerApiError('invalid_response', 'Server returned an invalid job payload.')
  }
  return body.job
}

export async function fetchServerlessJobDetail(jobId: string, signal?: AbortSignal): Promise<ServerlessJob> {
  const body = await customerRequest<{ job?: ServerlessJob }>(
    `/api/v1/serverless/jobs/${encodeURIComponent(jobId)}`,
    { signal },
  )
  if (!body?.job) {
    throw new CustomerApiError('invalid_response', 'Server returned an invalid job payload.')
  }
  return body.job
}

export async function cancelServerlessJob(jobId: string, providerId: string): Promise<void> {
  await customerRequest<unknown>(`/api/v1/serverless/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    query: { provider_id: providerId },
  })
}

export async function fetchServerlessJobLogs(
  jobId: string,
  providerId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const body = await customerRequest<{ logs?: string[] | string }>(
    `/api/v1/serverless/jobs/${encodeURIComponent(jobId)}/logs`,
    {
      query: { provider_id: providerId },
      signal,
    },
  )
  if (Array.isArray(body?.logs)) return body.logs.map(String)
  if (typeof body?.logs === 'string') return body.logs.split('\n')
  return []
}

export async function fetchServerlessUsage(signal?: AbortSignal): Promise<ServerlessUsageSummary> {
  try {
    const body = await customerRequest<Partial<ServerlessUsageSummary>>('/api/v1/serverless/usage', { signal })
    return {
      backend_integrated: Boolean(body?.backend_integrated),
      usage: body?.usage ?? null,
      endpoint_usage: Array.isArray(body?.endpoint_usage) ? body.endpoint_usage : [],
      billing_history: Array.isArray(body?.billing_history) ? body.billing_history : [],
    }
  } catch (err) {
    if (isUnintegratedReadError(err)) {
      return { backend_integrated: false, usage: null, endpoint_usage: [], billing_history: [] }
    }
    throw err
  }
}
