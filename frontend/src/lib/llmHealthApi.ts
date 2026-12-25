/**
 * LLM Health Check Engine — Frontend API Client & Type Definitions
 * ================================================================
 * Connects to the Inferxe LLM Health Check Engine mounted at:
 *   /api/v1/llm/health
 */

import { INFERENCE_API_BASE, apiErrorDetail, getAuthHeaders } from './apiConfig'

export type LlmHealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown'

export interface LlmCheckResultItem {
  check_name: string
  status: string
  message: string
  latency_ms?: number | null
  details?: Record<string, unknown>
  error?: string | null
}

export interface LlmProviderHealthSummary {
  id?: string | null
  provider_id: string
  display_name: string
  status: LlmHealthStatus | string
  score: number | null
  latency_ms: number | null
  configured: boolean
  enabled: boolean
  check_results: LlmCheckResultItem[]
  errors: string[]
  checked_at?: string | null
}

export interface LlmSystemHealthSummaryResponse {
  overall_status: LlmHealthStatus | string
  total_providers: number
  healthy_count: number
  degraded_count: number
  unhealthy_count: number
  unknown_count: number
  providers: LlmProviderHealthSummary[]
  persisted?: boolean | null
  persistence_warning?: string | null
}

export interface LlmHealthHistoryResponse {
  total_returned: number
  limit: number
  offset: number
  items: LlmProviderHealthSummary[]
}

export interface LlmHealthCheckRequest {
  include_disabled?: boolean
  include_unconfigured?: boolean
  persist_history?: boolean
  /** Also check each model the providers list (model listing only; no paid chat probes by default). */
  include_models?: boolean
}

/** One provider in the live POST /check report (backend LlmProviderHealthReport; not yet a stored row). */
export interface LlmProviderHealthReport extends LlmProviderHealthSummary {
  supported_checks: string[]
  unsupported_checks: string[]
  checked_at: string
}

/** Persisted (or live) health of one model; provider_id is the LLM adapter id: nvidia, openai_compatible or mock. */
export interface LlmModelHealthSummary extends LlmProviderHealthSummary {
  model_id: string
}

/** Live result of POST /check (backend LlmSystemHealthReport). */
export interface LlmSystemHealthReport extends Omit<LlmSystemHealthSummaryResponse, 'providers'> {
  providers: LlmProviderHealthReport[]
  /** Model reports; empty unless include_models was requested. */
  models: LlmModelHealthSummary[]
  checked_at: string
}

export interface LlmModelHealthLatestResponse {
  total_models: number
  items: LlmModelHealthSummary[]
}

export interface LlmModelHealthHistoryResponse {
  total_returned: number
  limit: number
  offset: number
  items: LlmModelHealthSummary[]
}

const LLM_HEALTH_BASE = `${INFERENCE_API_BASE}/api/v1/llm/health`

async function requestLlmHealth<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(getAuthHeaders() as Record<string, string>),
    ...(init?.headers as Record<string, string> | undefined),
  }
  const res = await fetch(`${LLM_HEALTH_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers,
  })
  if (!res.ok) {
    const detail = await apiErrorDetail(res, `Request failed with status ${res.status}`)
    throw new Error(detail)
  }
  return (await res.json()) as T
}

export function fetchLlmHealthSummary(): Promise<LlmSystemHealthSummaryResponse> {
  return requestLlmHealth<LlmSystemHealthSummaryResponse>('/')
}

export function fetchLlmProviderHealth(providerId: string): Promise<LlmProviderHealthSummary> {
  return requestLlmHealth<LlmProviderHealthSummary>(
    `/providers/${encodeURIComponent(providerId)}`,
  )
}

export function runLlmHealthCheck(
  options: LlmHealthCheckRequest = {},
): Promise<LlmSystemHealthReport> {
  return requestLlmHealth<LlmSystemHealthReport>(options.include_models ? '/check?include_models=true' : '/check', {
    method: 'POST',
    body: JSON.stringify({
      include_disabled: options.include_disabled ?? false,
      include_unconfigured: options.include_unconfigured ?? true,
      persist_history: options.persist_history ?? true,
    }),
  })
}

export function fetchLlmHealthHistory(params: {
  provider_id?: string
  status?: string
  limit?: number
  offset?: number
} = {}): Promise<LlmHealthHistoryResponse> {
  const qs = new URLSearchParams()
  if (params.provider_id) qs.set('provider_id', params.provider_id)
  if (params.status) qs.set('status', params.status)
  if (params.limit !== undefined) qs.set('limit', String(params.limit))
  if (params.offset !== undefined) qs.set('offset', String(params.offset))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestLlmHealth<LlmHealthHistoryResponse>(`/history${suffix}`)
}

/** Latest persisted health per model (GET /models). */
export function fetchLlmModelHealth(providerId?: string): Promise<LlmModelHealthLatestResponse> {
  const suffix = providerId ? `?provider_id=${encodeURIComponent(providerId)}` : ''
  return requestLlmHealth<LlmModelHealthLatestResponse>(`/models${suffix}`)
}

/** Model-level health history, newest first (GET /models/history). */
export function fetchLlmModelHealthHistory(params: {
  provider_id?: string
  model_id?: string
  status?: string
  limit?: number
  offset?: number
} = {}): Promise<LlmModelHealthHistoryResponse> {
  const qs = new URLSearchParams()
  if (params.provider_id) qs.set('provider_id', params.provider_id)
  if (params.model_id) qs.set('model_id', params.model_id)
  if (params.status) qs.set('status', params.status)
  if (params.limit !== undefined) qs.set('limit', String(params.limit))
  if (params.offset !== undefined) qs.set('offset', String(params.offset))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return requestLlmHealth<LlmModelHealthHistoryResponse>(`/models/history${suffix}`)
}
