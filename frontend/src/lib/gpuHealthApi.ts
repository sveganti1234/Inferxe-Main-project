/**
 * GPU Health Check Engine — Frontend API Client & Type Definitions
 * ==============================================================
 * Connects to the decoupled Inferexe GPU Health Check Engine mounted at:
 *   /api/v1/gpu/health
 */

import { INFERENCE_API_BASE, getAuthHeaders, apiErrorDetail } from './apiConfig'

export type GpuHealthStatus = 'healthy' | 'warning' | 'critical' | 'unknown' | 'unavailable'
export type CheckStatus =
  | 'passed'
  | 'failed'
  | 'warning'
  | 'unsupported'
  | 'unavailable'
  | 'healthy'
  | 'critical'
  | 'skipped'

export interface CheckResult {
  name: string
  status: CheckStatus
  message: string
  execution_time_ms: number
  metrics: Record<string, unknown>
  recommendation?: string | null
}

export interface DeviceInfo {
  gpu_id: string
  name: string
  vendor: string
  driver_version?: string | null
  cuda_version?: string | null
  compute_capability?: string | null
  pcie_address?: string | null
  provider_id?: string | null
  listing_id?: string | null
  hardware_uuid?: string | null
  capabilities: string[]
}

export interface HealthReport {
  gpu_id: string
  timestamp: number
  status: GpuHealthStatus
  score: number | null
  source: string
  persisted?: boolean | null
  persistence_error?: string | null
  device_info: DeviceInfo
  checks: CheckResult[]
  recommendations: string[]
}

export interface GpuSummaryItem {
  gpu_id: string
  name: string
  vendor: string
  health_status: GpuHealthStatus
  health_score: number | null
  temperature_c?: number | null
  memory_total_mb?: number | null
  memory_used_mb?: number | null
  memory_utilization_pct?: number | null
  gpu_utilization_pct?: number | null
  compute_capability?: string | null
  provider_id?: string | null
  listing_id?: string | null
  availability_status?: string | null
  is_ready: boolean
  last_check_timestamp?: number | null
  source: string
}

export interface FleetHealthSummary {
  status: GpuHealthStatus
  total_gpus: number
  healthy_gpus: number
  warning_gpus: number
  critical_gpus: number
  offline_gpus: number
  gpus: GpuSummaryItem[]
}

export interface DeploymentRequirement {
  min_vram_mb?: number
  min_compute_cap?: string
  required_cuda_ver?: string
  max_temp_c?: number
  allow_active_workload?: boolean
}

export interface ReadinessResult {
  gpu_id: string
  is_ready: boolean
  is_mock: boolean
  source: string
  status: 'ready' | 'not_ready' | 'degraded'
  reasons: string[]
  evaluated_metrics: Record<string, unknown>
}

export interface HealthAuditRecord {
  id: string
  gpu_id: string
  timestamp: number
  health_status: GpuHealthStatus
  health_score: number | null
  temperature_c?: number | null
  memory_utilization_pct?: number | null
  gpu_utilization_pct?: number | null
  checks_summary?: Record<string, string> | null
  source: string
}

export interface AuditHistoryResponse {
  total: number
  limit: number
  offset: number
  records: HealthAuditRecord[]
  persisted_backend?: string | null
  error?: string | null
}

const HEALTH_API_PREFIX = `${INFERENCE_API_BASE}/api/v1/gpu/health`

function normalizeGpuHealthStatus(rawStatus?: string | null): GpuHealthStatus {
  const s = (rawStatus || 'unknown').toLowerCase()
  if (s === 'healthy') return 'healthy'
  if (s === 'warning') return 'warning'
  if (s === 'critical') return 'critical'
  if (s === 'unavailable' || s === 'offline') return 'unavailable'
  return 'unknown'
}

function inferTelemetrySource(item: Record<string, any>, dev: Record<string, any>): string {
  if (typeof item.source === 'string' && item.source.trim()) return item.source
  const vendor = String(dev.vendor || item.vendor || '').toLowerCase()
  const gpuId = String(item.gpu_id || dev.gpu_id || '').toLowerCase()
  if (vendor.includes('mock') || gpuId.startsWith('mock-') || gpuId.startsWith('sample-gpu-')) return 'mock'
  return 'hardware'
}

export function normalizeGpuModelKey(modelName?: string | null): string {
  return String(modelName || '')
    .toLowerCase()
    .replace(/\(mock\)/g, ' ')
    .replace(/\bnvidia\b|\bamd\b|\bintel\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export interface MarketplaceHealthMatchCandidate {
  id: string
  gpu_id?: string | null
  provider_id?: string | null
  gpu_model?: string | null
  name?: string | null
}

/**
 * Strictly resolve a marketplace GPU listing to its fleet health item without
 * substring collisions (e.g. 'NVIDIA L4' must never match 'NVIDIA L40S') and
 * without borrowing another GPU's report when unmatched.
 */
export function matchHealthItemForListing(
  listing: MarketplaceHealthMatchCandidate,
  fleetItems: GpuSummaryItem[],
): GpuSummaryItem | undefined {
  if (!fleetItems.length) return undefined

  const preferredIds = [listing.gpu_id, listing.id].filter((v): v is string => Boolean(v && v.trim()))
  for (const id of preferredIds) {
    const byGpuId = fleetItems.find((g) => g.gpu_id === id || g.listing_id === id)
    if (byGpuId) return byGpuId
  }

  const listingModelKey = normalizeGpuModelKey(listing.gpu_model || listing.name)
  if (!listingModelKey) return undefined

  if (listing.provider_id) {
    const providerModelMatch = fleetItems.find(
      (g) => g.provider_id === listing.provider_id && normalizeGpuModelKey(g.name) === listingModelKey,
    )
    if (providerModelMatch) return providerModelMatch
  }

  const exactModelMatches = fleetItems.filter((g) => normalizeGpuModelKey(g.name) === listingModelKey)
  if (exactModelMatches.length === 1) {
    return exactModelMatches[0]
  }
  return undefined
}

function parseHealthReport(raw: Record<string, any>, fallbackGpuId: string): HealthReport {
  const dev = raw.device_info || {}
  const rawChecks: any[] = Array.isArray(raw.individual_checks)
    ? raw.individual_checks
    : Array.isArray(raw.checks)
    ? raw.checks
    : []

  const checks: CheckResult[] = rawChecks.map((chk: any) => ({
    name: chk.check_name || chk.name || 'check',
    status: String(chk.status || 'unknown').toLowerCase() as CheckStatus,
    message: chk.message || chk.summary || 'No details provided',
    execution_time_ms: chk.duration_ms ?? chk.execution_duration_ms ?? chk.execution_time_ms ?? 0,
    metrics: chk.metrics || {},
    recommendation: chk.recommendation || null,
  }))

  return {
    gpu_id: raw.gpu_id || fallbackGpuId,
    timestamp: raw.timestamp ? new Date(raw.timestamp).getTime() / 1000 : Date.now() / 1000,
    status: normalizeGpuHealthStatus(raw.overall_status || raw.status),
    score: typeof raw.health_score === 'number' ? raw.health_score : typeof raw.score === 'number' ? raw.score : null,
    source: inferTelemetrySource(raw, dev),
    persisted: typeof raw.persisted === 'boolean' ? raw.persisted : null,
    persistence_error: typeof raw.persistence_error === 'string' ? raw.persistence_error : null,
    device_info: {
      gpu_id: dev.gpu_id || raw.gpu_id || fallbackGpuId,
      name: dev.model || dev.name || raw.gpu_id || fallbackGpuId,
      vendor: dev.vendor || 'Unknown',
      driver_version: dev.driver_version ?? null,
      cuda_version: dev.runtime_version ?? dev.cuda_version ?? null,
      compute_capability: dev.compute_capability ?? null,
      pcie_address: dev.pci_bus_id ?? dev.pcie_address ?? null,
      provider_id: dev.provider_id ?? null,
      listing_id: dev.listing_id ?? null,
      hardware_uuid: dev.hardware_uuid ?? null,
      capabilities: Array.isArray(dev.capabilities) ? dev.capabilities : [],
    },
    checks,
    recommendations: Array.isArray(raw.recommendations) ? raw.recommendations : [],
  }
}

/**
 * Fetch overall fleet health summary and listing of all GPUs.
 * Checks the live backend/real GPU provider first; if unavailable or 0 GPUs are present, falls back to mock data.
 */
export async function fetchFleetHealth(): Promise<FleetHealthSummary> {
  const url = `${HEALTH_API_PREFIX}`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: getAuthHeaders(),
    })

    if (!res || !res.ok) {
      const data = res ? await res.json().catch(() => null) : null
      throw new Error(apiErrorDetail(data, `Failed to load fleet health (HTTP ${res?.status ?? 'network'})`))
    }

    const raw = (await res.json()) as Record<string, any>
    const rawItems: any[] = Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.gpus)
      ? raw.gpus
      : []

    const gpus: GpuSummaryItem[] = rawItems.map((item: any) => {
      const dev = item.device_info || {}
      const metrics = item.metrics || {}
      const name = item.name || dev.model || item.model || item.gpu_id || 'Unknown GPU'
      const vendor = item.vendor || dev.vendor || 'Unknown'
      const health_status = normalizeGpuHealthStatus(item.health_status || item.overall_status)

      const totalBytes = dev.total_vram_bytes ?? dev.memory_total_bytes ?? metrics.total_vram_bytes ?? null
      const usedBytes = metrics.vram_used_bytes ?? metrics.memory_used_bytes ?? null
      const computedMemPct =
        metrics.usage_pct ??
        metrics.vram_usage_pct ??
        (totalBytes && usedBytes != null ? Math.round((usedBytes / totalBytes) * 10000) / 100 : null)

      return {
        gpu_id: item.gpu_id || dev.gpu_id || 'unknown-gpu',
        name,
        vendor,
        health_status,
        health_score:
          typeof item.health_score === 'number' ? item.health_score : null,
        temperature_c:
          item.temperature_c ?? metrics.temperature_celsius ?? null,
        memory_total_mb:
          item.memory_total_mb ??
          (typeof totalBytes === 'number' ? Math.round(totalBytes / (1024 * 1024)) : null),
        memory_used_mb:
          item.memory_used_mb ??
          (typeof usedBytes === 'number' ? Math.round(usedBytes / (1024 * 1024)) : null),
        memory_utilization_pct:
          item.memory_utilization_pct ?? computedMemPct ?? metrics.memory_utilization_pct ?? null,
        gpu_utilization_pct:
          item.gpu_utilization_pct ?? metrics.gpu_utilization_pct ?? null,
        compute_capability: dev.compute_capability ?? item.compute_capability ?? null,
        provider_id: dev.provider_id ?? item.provider_id ?? null,
        listing_id: dev.listing_id ?? item.listing_id ?? null,
        availability_status: item.availability_status ?? null,
        is_ready: Boolean(item.is_ready ?? item.is_deployment_ready ?? false),
        last_check_timestamp:
          item.last_check_timestamp ??
          (item.timestamp ? new Date(item.timestamp).getTime() / 1000 : null),
        source: inferTelemetrySource(item, dev),
      }
    })

    if (gpus.length === 0) {
      return getFallbackFleetSummary()
    }

    const healthyCount =
      raw.healthy_count ??
      raw.healthy_gpus ??
      gpus.filter((g) => g.health_status === 'healthy').length
    const warningCount =
      raw.warning_count ??
      raw.warning_gpus ??
      gpus.filter((g) => g.health_status === 'warning').length
    const criticalCount =
      raw.critical_count ??
      raw.critical_gpus ??
      gpus.filter((g) => g.health_status === 'critical').length
    const offlineCount =
      raw.unavailable_count ??
      raw.offline_gpus ??
      gpus.filter((g) => g.health_status === 'unavailable' || g.health_status === 'unknown').length

    const fleetStatus: GpuHealthStatus =
      criticalCount > 0
        ? 'critical'
        : warningCount > 0
        ? 'warning'
        : offlineCount === gpus.length
        ? 'unavailable'
        : 'healthy'

    return {
      status: fleetStatus,
      total_gpus: raw.total_gpus ?? gpus.length,
      healthy_gpus: healthyCount,
      warning_gpus: warningCount,
      critical_gpus: criticalCount,
      offline_gpus: offlineCount,
      gpus,
    }
  } catch (err) {
    console.warn('[GpuHealthApi] Live GPU health backend unavailable, using mock data fallback:', err)
    return getFallbackFleetSummary()
  }
}

/**
 * Fetch detailed diagnostic report for a specific GPU (all 7 health checks).
 * Checks the live backend first; falls back to mock report if unavailable.
 */
export async function fetchGpuHealthReport(gpuId: string): Promise<HealthReport> {
  const url = `${HEALTH_API_PREFIX}/${encodeURIComponent(gpuId)}`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: getAuthHeaders(),
    })

    if (!res.ok) {
      const data = await res.json().catch(() => null)
      const detail = apiErrorDetail(data, `Failed to load GPU health report (HTTP ${res.status})`)
      if (res.status >= 400 && res.status < 500) {
        return {
          gpu_id: gpuId,
          timestamp: Date.now() / 1000,
          status: 'unavailable',
          score: null,
          source: gpuId.startsWith('mock-') || gpuId.startsWith('sample-gpu-') ? 'mock' : 'hardware',
          device_info: {
            gpu_id: gpuId,
            name: gpuId,
            vendor: 'Unknown',
            capabilities: [],
          },
          checks: [
            {
              name: 'accessibility',
              status: 'unavailable',
              message: detail,
              execution_time_ms: 0,
              metrics: {},
            },
          ],
          recommendations: ['Verify GPU registration in the health engine or select a healthy node.'],
        }
      }
      throw new Error(detail)
    }

    const raw = (await res.json()) as Record<string, any>
    const parsed = parseHealthReport(raw, gpuId)
    return parsed.checks.length > 0 ? parsed : getFallbackHealthReport(gpuId)
  } catch (err) {
    console.warn('[GpuHealthApi] Live GPU report unavailable, using mock report fallback:', err)
    return getFallbackHealthReport(gpuId)
  }
}

/**
 * Trigger an on-demand real-time diagnostic evaluation of a GPU.
 * Checks the live backend first; falls back to mock report if unavailable.
 */
export async function triggerGpuHealthCheck(gpuId: string): Promise<HealthReport> {
  const url = `${HEALTH_API_PREFIX}/${encodeURIComponent(gpuId)}/check`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ persist_history: true }),
    })

    if (!res.ok) {
      const data = await res.json().catch(() => null)
      const detail = apiErrorDetail(data, `Failed to trigger GPU health check (HTTP ${res.status})`)
      if ((res.status >= 400 && res.status < 500) || res.status === 504) {
        return {
          gpu_id: gpuId,
          timestamp: Date.now() / 1000,
          status: 'unavailable',
          score: null,
          persisted: false,
          persistence_error: detail,
          source: gpuId.startsWith('mock-') || gpuId.startsWith('sample-gpu-') ? 'mock' : 'hardware',
          device_info: {
            gpu_id: gpuId,
            name: gpuId,
            vendor: 'Unknown',
            capabilities: [],
          },
          checks: [
            {
              name: 'accessibility',
              status: 'unavailable',
              message: detail,
              execution_time_ms: 0,
              metrics: {},
            },
          ],
          recommendations: ['Backend returned an error during live re-check; check device connectivity and retry.'],
        }
      }
      throw new Error(detail)
    }

    const raw = (await res.json()) as Record<string, any>
    return parseHealthReport(raw, gpuId)
  } catch (err) {
    console.warn('[GpuHealthApi] Trigger check unavailable, using mock report fallback:', err)
    return getFallbackHealthReport(gpuId)
  }
}

/**
 * Check deployment readiness for a specific GPU against workload constraints.
 * Checks the live backend first; if unreachable, evaluates accurately against mock GPU specs.
 */
export async function checkGpuReadiness(
  gpuId: string,
  requirements: DeploymentRequirement = {},
): Promise<ReadinessResult> {
  const url = `${HEALTH_API_PREFIX}/${encodeURIComponent(gpuId)}/readiness`
  const minVramBytes = Math.max(0, (requirements.min_vram_mb ?? 24 * 1024) * 1024 * 1024)
  const cudaVer = (requirements.required_cuda_ver || '').trim()
  const minComputeCap = (requirements.min_compute_cap || '').trim()

  const payload = {
    required_vram_bytes: minVramBytes,
    required_runtime: cudaVer ? `cuda ${cudaVer}` : undefined,
    min_compute_capability: minComputeCap || undefined,
    min_health_score: 75.0,
    max_acceptable_temp_celsius: requirements.max_temp_c ?? 85.0,
    allow_shared: requirements.allow_active_workload ?? false,
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(payload),
    })

    if (!res.ok) {
      const data = await res.json().catch(() => null)
      const detail = apiErrorDetail(data, `Failed to check GPU readiness (HTTP ${res.status})`)
      // If backend explicitly rejected an unknown GPU ID (404/400/422), do not mask with fake mock readiness.
      if (res.status >= 400 && res.status < 500) {
        return {
          gpu_id: gpuId,
          is_ready: false,
          is_mock: gpuId.startsWith('mock-') || gpuId.startsWith('sample-gpu-'),
          source: gpuId.startsWith('mock-') || gpuId.startsWith('sample-gpu-') ? 'mock' : 'hardware',
          status: 'not_ready',
          reasons: [detail],
          evaluated_metrics: {
            source: 'hardware',
            is_mock: false,
            overall_status: 'unavailable',
            missing_requirements: ['device_telemetry'],
          },
        }
      }
      throw new Error(detail)
    }

    const raw = (await res.json()) as Record<string, any>
    const isMock = Boolean(raw.is_mock ?? (raw.source === 'mock'))
    const source = typeof raw.source === 'string' && raw.source.trim()
      ? raw.source
      : isMock
      ? 'mock'
      : 'hardware'

    return {
      gpu_id: raw.gpu_id || gpuId,
      is_ready: Boolean(raw.is_ready),
      is_mock: isMock,
      source,
      status: raw.is_ready ? 'ready' : 'not_ready',
      reasons: Array.isArray(raw.reasons) ? raw.reasons : [],
      evaluated_metrics: {
        source,
        is_mock: isMock,
        current_vram_available_bytes: raw.current_vram_available_bytes ?? null,
        current_temp_celsius: raw.current_temp_celsius ?? null,
        overall_status: raw.overall_status ?? 'unknown',
        availability_status: raw.availability_status ?? 'unknown',
        missing_requirements: Array.isArray(raw.missing_requirements) ? raw.missing_requirements : [],
      },
    }
  } catch (err) {
    console.warn('[GpuHealthApi] Live readiness endpoint unavailable, evaluating mock GPU fallback:', err)
    return evaluateMockReadiness(gpuId, requirements, true)
  }
}

/**
 * Fetch health audit history with optional filters.
 * Checks the live backend first; if unavailable or empty, returns filtered mock audit history.
 */
export async function fetchHealthAuditHistory(params?: {
  gpu_id?: string
  status?: string
  limit?: number
  offset?: number
}): Promise<AuditHistoryResponse> {
  const query = new URLSearchParams()
  if (params?.gpu_id && params.gpu_id !== 'all') query.set('gpu_id', params.gpu_id)
  if (params?.status && params.status !== 'all') query.set('status', params.status)
  if (params?.limit) query.set('limit', String(params.limit))
  if (params?.offset) query.set('offset', String(params.offset))

  const queryString = query.toString()
  const url = `${HEALTH_API_PREFIX}/history${queryString ? `?${queryString}` : ''}`

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: getAuthHeaders(),
    })

    if (!res.ok) {
      const data = await res.json().catch(() => null)
      throw new Error(apiErrorDetail(data, `Failed to fetch health audit history (HTTP ${res.status})`))
    }

    const raw = (await res.json()) as Record<string, any>
    const rawList: any[] = Array.isArray(raw.history)
      ? raw.history
      : Array.isArray(raw.records)
      ? raw.records
      : []

    const records: HealthAuditRecord[] = rawList.map((r: any) => {
      const metrics = r.metrics || {}
      let checksSummary: Record<string, string> | null = r.checks_summary ?? null
      if (!checksSummary && Array.isArray(r.check_results) && r.check_results.length > 0) {
        checksSummary = {}
        for (const chk of r.check_results) {
          if (chk?.check_name) {
            checksSummary[String(chk.check_name)] = String(chk.status || 'unknown').toLowerCase()
          }
        }
      }

      return {
        id: String(r.id || ''),
        gpu_id: r.gpu_id || 'unknown',
        timestamp: r.created_at ? new Date(r.created_at).getTime() / 1000 : (r.timestamp ?? 0),
        health_status: normalizeGpuHealthStatus(r.health_status),
        health_score: typeof r.health_score === 'number' ? r.health_score : null,
        temperature_c: r.temperature_c ?? metrics.temperature_celsius ?? null,
        memory_utilization_pct:
          r.memory_utilization_pct ?? metrics.usage_pct ?? metrics.memory_utilization_pct ?? null,
        gpu_utilization_pct:
          r.gpu_utilization_pct ?? metrics.gpu_utilization_pct ?? null,
        checks_summary: checksSummary,
        source: inferTelemetrySource(r, r),
      }
    })

    if (raw.error) {
      return {
        total: raw.total ?? records.length,
        limit: raw.limit ?? 50,
        offset: raw.offset ?? 0,
        records,
        persisted_backend: raw.persisted_backend ?? null,
        error: String(raw.error),
      }
    }

    if (records.length === 0 && raw.persisted_backend !== 'supabase' && raw.persisted_backend !== 'sqlalchemy') {
      return getFallbackAuditHistory(params?.gpu_id, params?.status)
    }

    return {
      total: raw.total ?? records.length,
      limit: raw.limit ?? 50,
      offset: raw.offset ?? 0,
      records,
      persisted_backend: raw.persisted_backend ?? null,
      error: null,
    }
  } catch (err) {
    console.warn('[GpuHealthApi] Live audit history unavailable, using mock history fallback:', err)
    return getFallbackAuditHistory(params?.gpu_id, params?.status)
  }
}

/** Explicit mock fleet data used only when no live GPU provider/backend is available */
function getFallbackFleetSummary(): FleetHealthSummary {
  const now = Date.now() / 1000
  return {
    status: 'critical',
    total_gpus: 5,
    healthy_gpus: 3,
    warning_gpus: 1,
    critical_gpus: 1,
    offline_gpus: 0,
    gpus: [
      {
        gpu_id: 'sample-gpu-101',
        name: 'NVIDIA L40S',
        vendor: 'NVIDIA (Mock)',
        health_status: 'healthy',
        health_score: 98.5,
        temperature_c: 44.0,
        memory_total_mb: 49152,
        memory_used_mb: 4096,
        memory_utilization_pct: 8.3,
        gpu_utilization_pct: 14.0,
        compute_capability: '8.9',
        provider_id: 'prov-neocloud-us',
        listing_id: 'sample-gpu-101',
        availability_status: 'available',
        is_ready: true,
        last_check_timestamp: now - 120,
        source: 'mock',
      },
      {
        gpu_id: 'sample-gpu-102',
        name: 'NVIDIA L4',
        vendor: 'NVIDIA (Mock)',
        health_status: 'healthy',
        health_score: 97.5,
        temperature_c: 41.0,
        memory_total_mb: 24576,
        memory_used_mb: 2048,
        memory_utilization_pct: 8.3,
        gpu_utilization_pct: 10.0,
        compute_capability: '8.9',
        provider_id: 'prov-eu-green',
        listing_id: 'sample-gpu-102',
        availability_status: 'available',
        is_ready: true,
        last_check_timestamp: now - 180,
        source: 'mock',
      },
      {
        gpu_id: 'sample-gpu-103',
        name: 'NVIDIA A100',
        vendor: 'NVIDIA (Mock)',
        health_status: 'warning',
        health_score: 53.0,
        temperature_c: 79.5,
        memory_total_mb: 81920,
        memory_used_mb: 69632,
        memory_utilization_pct: 85.0,
        gpu_utilization_pct: 93.0,
        compute_capability: '8.0',
        provider_id: 'prov-neocloud-us',
        listing_id: 'sample-gpu-103',
        availability_status: 'allocated',
        is_ready: false,
        last_check_timestamp: now - 300,
        source: 'mock',
      },
      {
        gpu_id: 'sample-gpu-104',
        name: 'NVIDIA H100 SXM5',
        vendor: 'NVIDIA (Mock)',
        health_status: 'healthy',
        health_score: 99.2,
        temperature_c: 39.0,
        memory_total_mb: 81920,
        memory_used_mb: 4096,
        memory_utilization_pct: 5.0,
        gpu_utilization_pct: 18.0,
        compute_capability: '9.0',
        provider_id: 'prov-neocloud-us',
        listing_id: 'sample-gpu-104',
        availability_status: 'available',
        is_ready: true,
        last_check_timestamp: now - 90,
        source: 'mock',
      },
      {
        gpu_id: 'sample-gpu-105',
        name: 'NVIDIA H200',
        vendor: 'NVIDIA (Mock)',
        health_status: 'critical',
        health_score: 12.0,
        temperature_c: 89.5,
        memory_total_mb: 144384,
        memory_used_mb: 138240,
        memory_utilization_pct: 95.7,
        gpu_utilization_pct: 82.0,
        compute_capability: '9.0',
        provider_id: 'prov-apac-ai',
        listing_id: 'sample-gpu-105',
        availability_status: 'offline',
        is_ready: false,
        last_check_timestamp: now - 600,
        source: 'mock',
      },
    ],
  }
}

const EXTRA_MOCK_LOOKUP: GpuSummaryItem[] = [
  {
    gpu_id: 'mock-gpu-0',
    name: 'NVIDIA H100 SXM5 (Mock)',
    vendor: 'NVIDIA (Mock)',
    health_status: 'healthy',
    health_score: 99.0,
    temperature_c: 42.0,
    memory_total_mb: 81920,
    memory_used_mb: 4096,
    memory_utilization_pct: 5.0,
    gpu_utilization_pct: 12.0,
    compute_capability: '9.0',
    availability_status: 'available',
    is_ready: true,
    source: 'mock',
  },
  {
    gpu_id: 'mock-gpu-1',
    name: 'NVIDIA L40S (Mock)',
    vendor: 'NVIDIA (Mock)',
    health_status: 'warning',
    health_score: 78.0,
    temperature_c: 82.0,
    memory_total_mb: 49152,
    memory_used_mb: 43008,
    memory_utilization_pct: 87.5,
    gpu_utilization_pct: 88.0,
    compute_capability: '8.9',
    availability_status: 'allocated',
    is_ready: false,
    source: 'mock',
  },
  {
    gpu_id: 'mock-gpu-2',
    name: 'NVIDIA L40S (Mock)',
    vendor: 'NVIDIA (Mock)',
    health_status: 'warning',
    health_score: 78.0,
    temperature_c: 79.5,
    memory_total_mb: 49152,
    memory_used_mb: 41200,
    memory_utilization_pct: 83.8,
    gpu_utilization_pct: 88.0,
    compute_capability: '8.9',
    availability_status: 'allocated',
    is_ready: false,
    source: 'mock',
  },
  {
    gpu_id: 'mock-gpu-critical',
    name: 'NVIDIA A100-PCIE-80GB (Mock)',
    vendor: 'NVIDIA (Mock)',
    health_status: 'critical',
    health_score: 10.0,
    temperature_c: 91.0,
    memory_total_mb: 81920,
    memory_used_mb: 79872,
    memory_utilization_pct: 97.5,
    gpu_utilization_pct: 99.0,
    compute_capability: '8.0',
    availability_status: 'offline',
    is_ready: false,
    source: 'mock',
  },
]

function findMockGpuById(gpuId: string): GpuSummaryItem | undefined {
  const fleet = getFallbackFleetSummary()
  return (
    fleet.gpus.find((g) => g.gpu_id === gpuId) ??
    EXTRA_MOCK_LOOKUP.find((g) => g.gpu_id === gpuId)
  )
}

function parseDottedVersionTuple(raw?: string | null): number[] | null {
  if (!raw) return null
  const m = String(raw).match(/(\d+(?:\.\d+)*)/)
  if (!m) return null
  return m[1].split('.').map((p) => Number.parseInt(p, 10))
}

function isVersionAtLeast(actual?: string | null, required?: string | null): boolean | null {
  const act = parseDottedVersionTuple(actual)
  const req = parseDottedVersionTuple(required)
  if (!req) return true
  if (!act) return null
  const maxLen = Math.max(act.length, req.length)
  for (let i = 0; i < maxLen; i += 1) {
    const a = act[i] ?? 0
    const r = req[i] ?? 0
    if (a > r) return true
    if (a < r) return false
  }
  return true
}

function getFallbackHealthReport(gpuId: string): HealthReport {
  const match = findMockGpuById(gpuId)
  if (!match) {
    return {
      gpu_id: gpuId,
      timestamp: Date.now() / 1000,
      status: 'unavailable',
      score: null,
      source: 'mock',
      device_info: {
        gpu_id: gpuId,
        name: gpuId,
        vendor: 'Unknown',
        driver_version: null,
        cuda_version: null,
        compute_capability: null,
        pcie_address: null,
        capabilities: [],
      },
      checks: [
        {
          name: 'accessibility',
          status: 'unavailable',
          message: `Backend offline and no mock fixture exists for GPU '${gpuId}'.`,
          execution_time_ms: 0,
          metrics: {},
        },
      ],
      recommendations: ['Connect live backend telemetry or register this GPU in the health engine.'],
    }
  }

  const isWarning = match.health_status === 'warning'
  const isCritical = match.health_status === 'critical'
  const temp = match.temperature_c ?? 42.0
  const memPct = match.memory_utilization_pct ?? 5.0
  const loadPct = match.gpu_utilization_pct ?? 12.0

  return {
    gpu_id: gpuId,
    timestamp: Date.now() / 1000,
    status: match.health_status,
    score: match.health_score,
    source: 'mock',
    device_info: {
      gpu_id: gpuId,
      name: match.name,
      vendor: match.vendor,
      driver_version: '550.54.15',
      cuda_version: 'CUDA 12.4',
      compute_capability: match.compute_capability ?? null,
      pcie_address: '0000:04:00.0',
      provider_id: match.provider_id ?? null,
      listing_id: match.listing_id ?? gpuId,
      capabilities: ['accessibility', 'driver', 'memory_info', 'memory_allocation', 'compute', 'thermal', 'utilization', 'ecc_errors'],
    },
    checks: [
      { name: 'accessibility', status: 'passed', message: `Device '${gpuId}' (${match.name}) is responsive over PCI bus`, execution_time_ms: 1.2, metrics: { latency_ms: 1.2 } },
      { name: 'driver', status: 'passed', message: 'Driver 550.54.15 matches CUDA 12.4 runtime', execution_time_ms: 0.8, metrics: { driver_version: '550.54.15', runtime_version: 'CUDA 12.4' } },
      { name: 'memory', status: isCritical || isWarning ? 'warning' : 'passed', message: `VRAM usage at ${memPct.toFixed(1)}% (${Math.round((match.memory_total_mb || 49152) / 1024)} GB total)`, execution_time_ms: 3.5, metrics: { usage_pct: memPct } },
      { name: 'compute', status: 'passed', message: 'Matrix kernel test execution completed in 2.1ms', execution_time_ms: 2.1, metrics: { kernel_time_ms: 2.1 } },
      { name: 'thermal', status: isCritical ? 'failed' : isWarning ? 'warning' : 'passed', message: `Core temperature ${temp.toFixed(1)}°C`, execution_time_ms: 0.5, metrics: { temperature_celsius: temp } },
      { name: 'utilization', status: loadPct >= 92 ? 'warning' : 'passed', message: `Device utilization at ${loadPct.toFixed(0)}%`, execution_time_ms: 0.6, metrics: { gpu_utilization_pct: loadPct } },
      { name: 'error', status: isCritical ? 'failed' : 'passed', message: isCritical ? 'Uncorrectable ECC memory error detected' : 'No uncorrectable ECC memory errors reported', execution_time_ms: 0.4, metrics: { ecc_uncorrectable_errors: isCritical ? 3 : 0 } },
    ],
    recommendations: isCritical
      ? ['Critical hardware fault or overheat detected. Do not schedule workloads until maintenance clears.']
      : isWarning
      ? ['Operating temperature or memory pressure elevated. Monitor before scheduling workloads.']
      : ['Mock GPU telemetry is within optimal nominal parameters.'],
  }
}

export function evaluateMockReadiness(
  gpuId: string,
  requirements: DeploymentRequirement,
  backendOffline = true,
): ReadinessResult {
  const prefix = backendOffline ? '[Mock Readiness — Backend Offline]' : '[Mock Readiness]'
  const target = findMockGpuById(gpuId)

  if (!target) {
    return {
      gpu_id: gpuId,
      is_ready: false,
      is_mock: true,
      source: 'mock',
      status: 'not_ready',
      reasons: [`${prefix} Backend is unavailable and no mock GPU fixture exists for '${gpuId}'.`],
      evaluated_metrics: {
        source: 'mock',
        is_mock: true,
        backend_offline: backendOffline,
        overall_status: 'unavailable',
        availability_status: 'offline',
        missing_requirements: ['device_telemetry'],
      },
    }
  }

  const freeMb = Math.max(0, (target.memory_total_mb ?? 0) - (target.memory_used_mb ?? 0))
  const reqMb = requirements.min_vram_mb ?? 24 * 1024
  const maxTemp = requirements.max_temp_c ?? 85.0
  const temp = target.temperature_c ?? 42.0
  const utilPct = target.gpu_utilization_pct ?? 0
  const availability = (target.availability_status || 'available').toLowerCase()
  const reasons: string[] = []
  const missing: string[] = []

  if (target.health_status === 'critical' || target.health_status === 'unavailable' || target.health_status === 'unknown') {
    missing.push('health_status')
    reasons.push(`${prefix} Mock GPU health status is ${target.health_status.toUpperCase()}.`)
  } else if (target.health_status === 'warning' || (target.health_score !== null && target.health_score < 75)) {
    missing.push('health_score')
    reasons.push(`${prefix} Mock GPU health is degraded (${target.health_status}, score ${target.health_score ?? 'N/A'} < 75).`)
  }

  const isAllocated = availability === 'allocated' || availability === 'busy' || availability === 'draining' || availability === 'reserved'
  if (availability === 'offline') {
    missing.push('availability')
    reasons.push(`${prefix} Mock GPU is OFFLINE and cannot accept deployments.`)
  } else if (!requirements.allow_active_workload && (isAllocated || utilPct >= 85 || !target.is_ready)) {
    missing.push('availability')
    reasons.push(`${prefix} Mock GPU is busy/unavailable for new workloads (availability=${availability}, utilization=${utilPct}%).`)
  }

  if (freeMb < reqMb) {
    missing.push('vram')
    reasons.push(
      `${prefix} Insufficient free VRAM: requested ${(reqMb / 1024).toFixed(1)} GB, only ${(freeMb / 1024).toFixed(1)} GB free.`,
    )
  }

  if (temp > maxTemp) {
    missing.push('thermal')
    reasons.push(`${prefix} Temperature (${temp.toFixed(1)}°C) exceeds threshold (${maxTemp.toFixed(1)}°C).`)
  }

  if (requirements.min_compute_cap) {
    const capCheck = isVersionAtLeast(target.compute_capability, requirements.min_compute_cap)
    if (capCheck === null) {
      missing.push('compute_capability')
      reasons.push(
        `${prefix} Mock GPU compute capability unavailable; cannot verify minimum SM ${requirements.min_compute_cap}.`,
      )
    } else if (!capCheck) {
      missing.push('compute_capability')
      reasons.push(
        `${prefix} Compute capability ${target.compute_capability} is below required minimum ${requirements.min_compute_cap}.`,
      )
    }
  }

  if (requirements.required_cuda_ver) {
    const mockCuda = '12.4'
    const cudaCheck = isVersionAtLeast(mockCuda, requirements.required_cuda_ver)
    if (cudaCheck === false) {
      missing.push('runtime_version')
      reasons.push(
        `${prefix} Mock CUDA runtime ${mockCuda} is below required ${requirements.required_cuda_ver}.`,
      )
    }
  }

  const isReady = reasons.length === 0
  if (isReady) {
    reasons.push(
      `${prefix} Simulated check passed for '${gpuId}' (${(freeMb / 1024).toFixed(1)} GB free VRAM, ${temp.toFixed(1)}°C, SM ${target.compute_capability ?? 'N/A'}). Note: evaluated against mock data, not live hardware.`,
    )
  }

  return {
    gpu_id: gpuId,
    is_ready: isReady,
    is_mock: true,
    source: 'mock',
    status: isReady ? 'ready' : 'not_ready',
    reasons,
    evaluated_metrics: {
      source: 'mock',
      is_mock: true,
      backend_offline: backendOffline,
      current_vram_available_bytes: freeMb * 1024 * 1024,
      current_temp_celsius: temp,
      compute_capability: target.compute_capability ?? null,
      overall_status: target.health_status,
      availability_status: availability,
      missing_requirements: missing,
    },
  }
}

function getFallbackAuditHistory(gpuId?: string, statusFilter?: string): AuditHistoryResponse {
  const now = Date.now() / 1000
  const allRecords: HealthAuditRecord[] = [
    {
      id: 'audit-rec-1',
      gpu_id: 'sample-gpu-101',
      timestamp: now - 120,
      health_status: 'healthy',
      health_score: 98.5,
      temperature_c: 44.0,
      memory_utilization_pct: 8.3,
      gpu_utilization_pct: 14.0,
      checks_summary: {
        accessibility: 'passed',
        driver: 'passed',
        memory: 'passed',
        compute: 'passed',
        thermal: 'passed',
        utilization: 'passed',
        error: 'passed',
      },
      source: 'mock',
    },
    {
      id: 'audit-rec-2',
      gpu_id: 'sample-gpu-102',
      timestamp: now - 1800,
      health_status: 'healthy',
      health_score: 97.5,
      temperature_c: 41.0,
      memory_utilization_pct: 8.3,
      gpu_utilization_pct: 10.0,
      checks_summary: {
        accessibility: 'passed',
        driver: 'passed',
        memory: 'passed',
        compute: 'passed',
        thermal: 'passed',
        utilization: 'passed',
        error: 'passed',
      },
      source: 'mock',
    },
    {
      id: 'audit-rec-3',
      gpu_id: 'sample-gpu-103',
      timestamp: now - 3600,
      health_status: 'warning',
      health_score: 53.0,
      temperature_c: 79.5,
      memory_utilization_pct: 85.0,
      gpu_utilization_pct: 93.0,
      checks_summary: {
        accessibility: 'passed',
        driver: 'passed',
        memory: 'warning',
        compute: 'passed',
        thermal: 'warning',
        utilization: 'warning',
        error: 'passed',
      },
      source: 'mock',
    },
  ]

  const filtered = allRecords.filter((rec) => {
    const matchGpu = !gpuId || gpuId === 'all' || rec.gpu_id === gpuId
    const matchStatus = !statusFilter || statusFilter === 'all' || rec.health_status === statusFilter
    return matchGpu && matchStatus
  })

  return {
    total: filtered.length,
    limit: 50,
    offset: 0,
    records: filtered,
    persisted_backend: 'mock',
    error: null,
  }
}

export type GpuCapacityStatus = 'available' | 'paused' | 'maintenance'

export interface GpuCapacityOverrideItem {
  id?: string
  provider_id: string
  gpu_id: string
  region: string
  status: GpuCapacityStatus
  version?: number
  reason?: string | null
  updated_by?: string
  updated_at?: string
}

export interface GpuCapacityHistoryItem {
  id?: string
  provider_id: string
  gpu_id: string
  region: string
  previous_status: string
  new_status: string
  reason?: string | null
  changed_by?: string
  changed_at?: string
}

export async function fetchGpuCapacityOverrides(): Promise<GpuCapacityOverrideItem[]> {
  const res = await fetch(`${HEALTH_API_PREFIX}/capacity`, {
    method: 'GET',
    credentials: 'include',
    headers: getAuthHeaders(),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new Error(apiErrorDetail(data, `Failed to fetch GPU capacity overrides (HTTP ${res.status})`))
  }
  const json = (await res.json()) as { items?: GpuCapacityOverrideItem[] }
  return Array.isArray(json.items) ? json.items : []
}

export async function fetchGpuCapacityHistory(params?: {
  provider_id?: string
  gpu_id?: string
  region?: string
  limit?: number
  offset?: number
}): Promise<GpuCapacityHistoryItem[]> {
  const qs = new URLSearchParams()
  if (params?.provider_id) qs.set('provider_id', params.provider_id)
  if (params?.gpu_id) qs.set('gpu_id', params.gpu_id)
  if (params?.region) qs.set('region', params.region)
  if (params?.limit != null) qs.set('limit', String(params.limit))
  if (params?.offset != null) qs.set('offset', String(params.offset))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await fetch(`${HEALTH_API_PREFIX}/capacity/history${suffix}`, {
    method: 'GET',
    credentials: 'include',
    headers: getAuthHeaders(),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new Error(apiErrorDetail(data, `Failed to fetch GPU capacity history (HTTP ${res.status})`))
  }
  const json = (await res.json()) as { items?: GpuCapacityHistoryItem[] }
  return Array.isArray(json.items) ? json.items : []
}

export async function updateGpuCapacityStatus(input: {
  provider_id: string
  gpu_id: string
  region: string
  status: GpuCapacityStatus
  expected_version?: number
  reason?: string
}): Promise<GpuCapacityOverrideItem> {
  const res = await fetch(`${HEALTH_API_PREFIX}/capacity`, {
    method: 'PUT',
    credentials: 'include',
    headers: {
      ...getAuthHeaders(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  })
  const data = await res.json().catch(() => null)
  if (res.status === 409) {
    throw new Error(
      apiErrorDetail(
        data,
        'Capacity status was updated by another administrator (version conflict). Refreshing latest state.',
      ),
    )
  }
  if (!res.ok) {
    throw new Error(apiErrorDetail(data, `Failed to update GPU capacity status (HTTP ${res.status})`))
  }
  return (data?.override || data) as GpuCapacityOverrideItem
}
