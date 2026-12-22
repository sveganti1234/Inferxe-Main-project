/**
 * Admin Console Data & Telemetry Service
 * ======================================
 * Aggregates real database operational records (`/api/admin/data/console/*`)
 * with live non-mock GPU hardware health (`/api/v1/gpu/health`) and live LLM
 * provider health (`/api/v1/llm/health`).
 *
 * Strictly forbids fabricated/mock fallback numbers in live Admin Console views.
 */

import { INFERENCE_API_BASE, apiErrorDetail, getAuthHeaders } from './apiConfig'
import type { LlmProviderHealthSummary } from './llmHealthApi'
import type { TelemetryPoint, TimeRange } from '../components/dashboard/InteractiveTelemetryGraph'

export type { TimeRange }

export interface LiveGpuNodeTelemetry {
  gpu_id: string
  name: string
  vendor: string
  health_status: string
  health_score: number | null
  temperature_c: number | null
  memory_total_mb: number | null
  memory_used_mb: number | null
  memory_utilization_pct: number | null
  gpu_utilization_pct: number | null
  availability_status: string | null
  provider_id: string | null
  listing_id: string | null
  source: string
}

export interface GpuDeploymentRecord {
  id: string
  name: string
  model_name: string
  gpu_model: string
  region: string
  status: string
  hourly_rate: number | null
  currency: string
  started_at: string | null
  stopped_at: string | null
  created_at: string | null
  listing_id: string | null
}

export interface GpuListingSummary {
  id: string
  provider_id: string | null
  provider_name: string
  name: string
  gpu_model: string
  vram: string | null
  architecture: string | null
  region: string
  quantity: number
  hourly_price: number | null
  currency: string
  status: string
}

export interface GpuProviderSummary {
  id: string
  name: string
  region: string
  status: string
  onboarding_status: string
  listing_count: number
  total_gpus: number
}

export interface GpuRentalRecord {
  id: string
  /** `order` from the orders table, `metered_usage` from usage_records not billed through an order */
  kind: 'order' | 'metered_usage'
  order_number: string
  item_name: string
  provider_name: string
  duration_minutes: number | null
  total_cost: number | null
  currency: string
  status: string
  created_at: string | null
}

export interface GpuConsoleKpis {
  total_deployments: number
  active_deployments: number
  running_deployments: number
  provisioning_deployments: number
  total_capacity_gpus: number
  available_gpus: number
  occupied_gpus: number
  maintenance_gpus: number
  capacity_utilization_pct: number | null
  active_hourly_spend_inr: number | null
  avg_utilization_pct: number | null
  avg_vram_pct: number | null
  avg_temperature_c: number | null
  hardware_samples_count: number
  total_rentals: number
  active_rentals: number
  total_gpu_cost_inr: number | null
  active_providers: number
  total_providers: number
}

export interface GpuConsoleData {
  range: TimeRange
  generated_at: string
  kpis: GpuConsoleKpis
  telemetry_points: TelemetryPoint[]
  deployments: GpuDeploymentRecord[]
  listings: GpuListingSummary[]
  providers: GpuProviderSummary[]
  rentals: GpuRentalRecord[]
  live_hardware: {
    status: 'online' | 'no_devices' | 'unavailable'
    error: string | null
    nodes: LiveGpuNodeTelemetry[]
    avg_utilization_pct: number | null
    avg_vram_pct: number | null
    used_vram_gb: number | null
    total_vram_gb: number | null
    avg_temperature_c: number | null
  }
  warnings: string[]
}

export interface LlmProviderPerformanceRow {
  provider_id: string
  display_name: string
  configured: boolean
  in_catalog?: boolean
  health_status: string | null
  health_score: number | null
  health_latency_ms: number | null
  requests: number
  success_count: number
  failed_count: number
  success_rate_pct: number | null
  avg_latency_ms: number | null
  p95_latency_ms: number | null
  throughput_tok_s: number | null
  input_tokens: number
  output_tokens: number
  total_cost: number | null
}

export interface LlmModelRow {
  id: string
  model: string
  provider: string
  /** null when the model is only seen in requests, not in the llm_model_endpoints catalogue */
  in_catalog: boolean
  enabled: boolean | null
  is_free: boolean | null
  input_usd_per_1m: number | null
  output_usd_per_1m: number | null
  commission_pct?: number | null
  source_url?: string | null
  updated_at?: string | null
  tags: string[]
  requests: number
  success_rate_pct: number | null
  avg_latency_ms: number | null
  total_tokens: number
  total_cost: number | null
}

export interface LlmRequestRow {
  id: string
  model_name: string
  provider_name: string
  status: string
  input_tokens: number
  output_tokens: number
  latency_ms: number | null
  cost: number | null
  currency: string
  error_message: string | null
  created_at: string | null
}

export interface LlmConsoleKpis {
  active_models: number
  catalog_models: number
  total_models: number
  total_requests: number
  raw_requests: number
  success_requests: number
  failed_requests: number
  success_rate_pct: number | null
  failure_rate_pct: number | null
  total_input_tokens: number
  total_output_tokens: number
  total_tokens: number
  avg_latency_ms: number | null
  p95_latency_ms: number | null
  avg_throughput_tok_s: number | null
  total_llm_cost: number | null
}

/** One time bucket of inference activity; rate metrics are null for buckets with no qualifying requests. */
export interface LlmTelemetryPoint {
  time: string
  timestamp: string
  requests: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  avg_latency_ms: number | null
  throughput_tok_s: number | null
  success_rate_pct: number | null
  cost: number | null
}

export interface LlmConsoleData {
  range: TimeRange
  generated_at: string
  kpis: LlmConsoleKpis
  telemetry_points: LlmTelemetryPoint[]
  providers: LlmProviderPerformanceRow[]
  models: LlmModelRow[]
  recent_requests: LlmRequestRow[]
  health_probe: {
    status: 'online' | 'unavailable'
    overall_status: string | null
    error: string | null
  }
  warnings: string[]
}

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function avgNums(arr: Array<number | null | undefined>): number | null {
  const valid = arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
  if (!valid.length) return null
  return Math.round((valid.reduce((s, n) => s + n, 0) / valid.length) * 10) / 10
}

const PRIMARY_CONSOLE_TIMEOUT_MS = 12000
const OPTIONAL_PROBE_TIMEOUT_MS = 2500

function createTimedSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController()
  let timedOut = false

  const onParentAbort = () => controller.abort(parentSignal?.reason)
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason)
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('Request timed out'))
  }, timeoutMs)

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

async function fetchJsonStrict<T>(url: string, parentSignal?: AbortSignal, timeoutMs = PRIMARY_CONSOLE_TIMEOUT_MS): Promise<T> {
  const timed = createTimedSignal(parentSignal, timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      headers: getAuthHeaders(),
      signal: timed.signal,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      const serverError =
        data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
          ? String((data as { error: string }).error).trim()
          : ''
      throw new Error(serverError || apiErrorDetail(data, `Request failed with HTTP ${res.status}`))
    }
    return data as T
  } catch (err) {
    if (timed.didTimeout()) {
      throw new Error(`Request to ${url.split('?')[0]} timed out after ${Math.round(timeoutMs / 1000)}s.`)
    }
    throw err
  } finally {
    timed.cleanup()
  }
}

async function fetchLiveGpuHardwareOnly(parentSignal?: AbortSignal): Promise<GpuConsoleData['live_hardware']> {
  const timed = createTimedSignal(parentSignal, OPTIONAL_PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(`${INFERENCE_API_BASE}/api/v1/gpu/health`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      headers: getAuthHeaders(),
      signal: timed.signal,
    })
    if (!res.ok) {
      const body = await res.json().catch(() => null)
      return {
        status: 'unavailable',
        error: apiErrorDetail(body, `GPU health probe returned HTTP ${res.status}`),
        nodes: [],
        avg_utilization_pct: null,
        avg_vram_pct: null,
        used_vram_gb: null,
        total_vram_gb: null,
        avg_temperature_c: null,
      }
    }

    const raw = (await res.json()) as Record<string, any>
    const rawItems: any[] = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.gpus) ? raw.gpus : []

    const liveNodes: LiveGpuNodeTelemetry[] = []
    for (const item of rawItems) {
      const dev = item.device_info || {}
      const metrics = item.metrics || {}
      const src = String(item.source || dev.source || '').toLowerCase()
      const vendor = String(item.vendor || dev.vendor || '').toLowerCase()
      const gpuId = String(item.gpu_id || dev.gpu_id || '').toLowerCase()
      if (src === 'mock' || vendor.includes('mock') || gpuId.startsWith('mock-') || gpuId.startsWith('sample-gpu-')) {
        continue
      }

      const totalBytes = toNum(dev.total_vram_bytes ?? dev.memory_total_bytes ?? metrics.total_vram_bytes)
      const usedBytes = toNum(metrics.vram_used_bytes ?? metrics.memory_used_bytes)
      const memTotalMb = toNum(item.memory_total_mb) ?? (totalBytes !== null ? Math.round(totalBytes / (1024 * 1024)) : null)
      const memUsedMb = toNum(item.memory_used_mb) ?? (usedBytes !== null ? Math.round(usedBytes / (1024 * 1024)) : null)
      const memPct =
        toNum(item.memory_utilization_pct ?? metrics.usage_pct ?? metrics.vram_usage_pct ?? metrics.memory_utilization_pct) ??
        (memTotalMb && memUsedMb !== null ? Math.round((memUsedMb / memTotalMb) * 1000) / 10 : null)

      liveNodes.push({
        gpu_id: String(item.gpu_id || dev.gpu_id || 'gpu'),
        name: String(item.name || dev.model || item.model || item.gpu_id || 'GPU'),
        vendor: String(item.vendor || dev.vendor || 'Unknown'),
        health_status: String(item.overall_status || item.health_status || 'unknown').toLowerCase(),
        health_score: toNum(item.health_score),
        temperature_c: toNum(item.temperature_c ?? metrics.temperature_celsius),
        memory_total_mb: memTotalMb,
        memory_used_mb: memUsedMb,
        memory_utilization_pct: memPct,
        gpu_utilization_pct: toNum(item.gpu_utilization_pct ?? metrics.gpu_utilization_pct),
        availability_status: item.availability_status ? String(item.availability_status) : null,
        provider_id: dev.provider_id || item.provider_id || null,
        listing_id: dev.listing_id || item.listing_id || null,
        source: src || 'hardware',
      })
    }

    if (liveNodes.length === 0) {
      return {
        status: 'no_devices',
        error: null,
        nodes: [],
        avg_utilization_pct: null,
        avg_vram_pct: null,
        used_vram_gb: null,
        total_vram_gb: null,
        avg_temperature_c: null,
      }
    }

    const totalMbSum = liveNodes.reduce((s, n) => s + (n.memory_total_mb || 0), 0)
    const usedMbSum = liveNodes.reduce((s, n) => s + (n.memory_used_mb || 0), 0)
    const hasMb = liveNodes.some((n) => n.memory_total_mb !== null)

    return {
      status: 'online',
      error: null,
      nodes: liveNodes,
      avg_utilization_pct: avgNums(liveNodes.map((n) => n.gpu_utilization_pct)),
      avg_vram_pct: avgNums(liveNodes.map((n) => n.memory_utilization_pct)),
      used_vram_gb: hasMb ? Math.round((usedMbSum / 1024) * 10) / 10 : null,
      total_vram_gb: hasMb ? Math.round((totalMbSum / 1024) * 10) / 10 : null,
      avg_temperature_c: avgNums(liveNodes.map((n) => n.temperature_c)),
    }
  } catch (err) {
    return {
      status: 'unavailable',
      error: timed.didTimeout()
        ? 'GPU health probe timed out'
        : (err instanceof Error ? err.message : 'GPU health service unavailable'),
      nodes: [],
      avg_utilization_pct: null,
      avg_vram_pct: null,
      used_vram_gb: null,
      total_vram_gb: null,
      avg_temperature_c: null,
    }
  } finally {
    timed.cleanup()
  }
}

async function fetchLiveLlmHealthProbe(
  parentSignal?: AbortSignal,
): Promise<{ status: 'online' | 'unavailable'; overall_status: string | null; providers: LlmProviderHealthSummary[]; error: string | null }> {
  const timed = createTimedSignal(parentSignal, OPTIONAL_PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(`${INFERENCE_API_BASE}/api/v1/llm/health/`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      headers: getAuthHeaders(),
      signal: timed.signal,
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      return {
        status: 'unavailable',
        overall_status: null,
        providers: [],
        error: apiErrorDetail(body, `LLM health probe returned HTTP ${res.status}`),
      }
    }
    const raw = (body || {}) as { overall_status?: string; providers?: LlmProviderHealthSummary[] }
    return {
      status: 'online',
      overall_status: raw.overall_status || null,
      providers: Array.isArray(raw.providers) ? raw.providers : [],
      error: null,
    }
  } catch (err) {
    return {
      status: 'unavailable',
      overall_status: null,
      providers: [],
      error: timed.didTimeout()
        ? 'LLM health probe timed out'
        : (err instanceof Error ? err.message : 'LLM health probe unavailable'),
    }
  } finally {
    timed.cleanup()
  }
}

export async function fetchGpuAdminConsole(range: TimeRange, signal?: AbortSignal): Promise<GpuConsoleData> {
  const [dbRes, liveHardware] = await Promise.all([
    fetchJsonStrict<Omit<GpuConsoleData, 'live_hardware'> & { ok: boolean }>(
      `/api/admin/data/console/gpu?range=${encodeURIComponent(range)}`,
      signal,
    ),
    fetchLiveGpuHardwareOnly(signal),
  ])

  const mergedAvgUtil = liveHardware.avg_utilization_pct ?? dbRes.kpis.avg_utilization_pct
  const mergedAvgVram = liveHardware.avg_vram_pct ?? dbRes.kpis.avg_vram_pct
  const mergedAvgTemp = liveHardware.avg_temperature_c ?? dbRes.kpis.avg_temperature_c

  return {
    range: dbRes.range,
    generated_at: dbRes.generated_at,
    kpis: {
      ...dbRes.kpis,
      avg_utilization_pct: mergedAvgUtil,
      avg_vram_pct: mergedAvgVram,
      avg_temperature_c: mergedAvgTemp,
    },
    telemetry_points: dbRes.telemetry_points || [],
    deployments: dbRes.deployments || [],
    listings: dbRes.listings || [],
    providers: dbRes.providers || [],
    rentals: dbRes.rentals || [],
    live_hardware: liveHardware,
    warnings: dbRes.warnings || [],
  }
}

export async function fetchLlmAdminConsole(range: TimeRange, signal?: AbortSignal): Promise<LlmConsoleData> {
  const [dbResult, healthResult] = await Promise.allSettled([
    fetchJsonStrict<Omit<LlmConsoleData, 'health_probe'> & { ok: boolean }>(
      `/api/admin/data/console/llm?range=${encodeURIComponent(range)}`,
      signal,
    ),
    fetchLiveLlmHealthProbe(signal),
  ])

  if (dbResult.status === 'rejected') {
    throw dbResult.reason instanceof Error ? dbResult.reason : new Error('Failed to load LLM console telemetry')
  }

  const dbData = dbResult.value
  const healthById = new Map<string, LlmProviderHealthSummary>()
  let healthProbe: LlmConsoleData['health_probe'] = {
    status: 'unavailable',
    overall_status: null,
    error: null,
  }

  if (healthResult.status === 'fulfilled') {
    const probeVal = healthResult.value
    const realProbed = probeVal.providers.filter(
      (p) => String(p.provider_id || '').trim().toLowerCase() !== 'mock',
    )
    const hasMockOnly = realProbed.length === 0 && probeVal.providers.length > 0
    let overallStatus = probeVal.overall_status
    if (hasMockOnly) {
      overallStatus = 'mock_only'
    } else if (realProbed.length > 0) {
      const hasUnhealthy = realProbed.some((p) => String(p.status || '').toLowerCase() === 'unhealthy')
      const hasDegraded = realProbed.some((p) => String(p.status || '').toLowerCase() === 'degraded')
      const hasHealthy = realProbed.some((p) => String(p.status || '').toLowerCase() === 'healthy')
      overallStatus = hasUnhealthy
        ? hasHealthy
          ? 'degraded'
          : 'unhealthy'
        : hasDegraded
          ? 'degraded'
          : hasHealthy
            ? 'healthy'
            : 'unknown'
    }
    healthProbe = {
      status: probeVal.status,
      overall_status: overallStatus,
      error: probeVal.error,
    }
    for (const p of probeVal.providers) {
      const pid = String(p.provider_id || '').trim().toLowerCase()
      if (pid) healthById.set(pid, p)
    }
  } else {
    healthProbe = {
      status: 'unavailable',
      overall_status: null,
      error: healthResult.reason instanceof Error ? healthResult.reason.message : 'LLM health probe unavailable',
    }
  }

  const providersMap = new Map<string, LlmProviderPerformanceRow>()
  for (const row of dbData.providers || []) {
    const pid = String(row.provider_id || '').toLowerCase()
    const health = healthById.get(pid)
    providersMap.set(pid, {
      ...row,
      configured: row.configured || Boolean(health?.configured),
      health_status: health?.status ? String(health.status).toLowerCase() : null,
      health_score: toNum(health?.score),
      health_latency_ms: toNum(health?.latency_ms),
    })
  }

  for (const [pid, health] of healthById.entries()) {
    if (pid === 'mock') continue
    if (!providersMap.has(pid)) {
      providersMap.set(pid, {
        provider_id: pid,
        display_name: health.display_name || pid,
        configured: Boolean(health.configured),
        health_status: String(health.status || 'unknown').toLowerCase(),
        health_score: toNum(health.score),
        health_latency_ms: toNum(health.latency_ms),
        requests: 0,
        success_count: 0,
        failed_count: 0,
        success_rate_pct: null,
        avg_latency_ms: null,
        p95_latency_ms: null,
        throughput_tok_s: null,
        input_tokens: 0,
        output_tokens: 0,
        total_cost: 0,
      })
    }
  }

  const mergedProviders = Array.from(providersMap.values()).sort(
    (a, b) => b.requests - a.requests || Number(b.configured) - Number(a.configured),
  )

  return {
    range: dbData.range,
    generated_at: dbData.generated_at,
    kpis: dbData.kpis,
    telemetry_points: dbData.telemetry_points || [],
    providers: mergedProviders,
    models: dbData.models || [],
    recent_requests: dbData.recent_requests || [],
    health_probe: healthProbe,
    warnings: dbData.warnings || [],
  }
}
