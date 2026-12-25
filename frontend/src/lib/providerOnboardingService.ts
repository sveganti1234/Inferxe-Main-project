/**
 * Admin Provider Onboarding & Management Service
 * ============================================
 * Communicates with the authenticated Node backend (`/api/admin/providers`)
 * backed by `public.gpu_providers` in Supabase.
 */
import { getSession } from './authStore'
import { sessionAuthHeaders } from './sessionAuth'

export type OnboardingStatus = 'draft' | 'submitted' | 'under_review' | 'approved' | 'rejected'
// 'suspended' (migration 042) is what Deactivate stores; 'inactive' now marks archived providers.
export type OperationalStatus = 'active' | 'inactive' | 'pending' | 'maintenance' | 'suspended'

export const INTEGRATION_MECHANISMS = [
  'REST API Adapter',
  'vLLM Native Agent',
  'Kubernetes DaemonSet',
  'Manual Reservation',
] as const

export const GPU_MANUFACTURERS = ['NVIDIA', 'AMD', 'Other'] as const
export type GpuManufacturer = (typeof GPU_MANUFACTURERS)[number] | ''

export const GPU_MODEL_OPTIONS = [
  'NVIDIA H100',
  'NVIDIA A100',
  'NVIDIA L40S',
  'NVIDIA RTX 4090',
  'NVIDIA A40',
  'AMD MI300X',
  'Other',
] as const

export interface GpuInfrastructureInfo {
  manufacturer: string
  custom_manufacturer?: string
  models: string[]
  custom_models: string[]
  custom_model?: string
}

export interface ProviderProfile {
  id: string
  name: string
  slug: string | null
  region: string | null
  status: OperationalStatus
  company_name: string
  contact_name: string
  business_email: string
  operating_regions: string[]
  integration_mechanism: string
  onboarding_status: OnboardingStatus
  submitted_at: string | null
  reviewed_at: string | null
  reviewed_by: string | null
  reviewed_by_email: string | null
  rejection_reason: string | null
  archived_at?: string | null
  archived_by?: string | null
  integration_metadata: Record<string, unknown>
  gpu_infrastructure?: GpuInfrastructureInfo
  created_at: string | null
  updated_at: string | null
}

export interface ProviderStatusCounts {
  total: number
  draft: number
  submitted: number
  under_review: number
  approved: number
  rejected: number
}

export interface ProviderProfileInput {
  company_name: string
  contact_name: string
  business_email: string
  operating_regions: string[]
  integration_mechanism: string
  gpu_infrastructure?: GpuInfrastructureInfo
  is_draft?: boolean
}

export interface ListProvidersResponse {
  ok: boolean
  providers: ProviderProfile[]
  total: number
  counts: ProviderStatusCounts
  pagination: { limit: number; offset: number; total: number }
}

export interface DeleteProviderResponse {
  ok: boolean
  action: 'deleted' | 'archived'
  provider_id: string
  provider?: ProviderProfile
  reasons: string[]
  message: string
}

async function providerRequest<T>(url: string, init: RequestInit = {}): Promise<T> {
  const session = getSession()
  const token = session?.token?.trim() || ''
  if (!token) {
    throw new Error('Administrator sign-in is required.')
  }

  const res = await fetch(url, {
    ...init,
    cache: 'no-store',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...sessionAuthHeaders(token),
      ...init.headers,
    },
  })

  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || !body || body.ok === false) {
    const message =
      (body && (typeof body.error === 'string' ? body.error : typeof body.detail === 'string' ? body.detail : null)) ||
      `Request failed (${res.status}).`
    const error = new Error(message) as Error & { status?: number; code?: string }
    error.status = res.status
    if (body && typeof body.code === 'string') error.code = body.code
    throw error
  }
  return body as T
}

export async function listProviders(options: {
  onboarding_status?: OnboardingStatus | 'all'
  search?: string
  limit?: number
  offset?: number
  signal?: AbortSignal
} = {}): Promise<ListProvidersResponse> {
  const params = new URLSearchParams()
  if (options.onboarding_status && options.onboarding_status !== 'all') {
    params.set('onboarding_status', options.onboarding_status)
  }
  if (options.search && options.search.trim()) {
    params.set('search', options.search.trim())
  }
  if (typeof options.limit === 'number') params.set('limit', String(options.limit))
  if (typeof options.offset === 'number') params.set('offset', String(options.offset))

  const qs = params.toString()
  return providerRequest<ListProvidersResponse>(`/api/admin/providers${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    signal: options.signal,
  })
}

export async function getProvider(providerId: string, signal?: AbortSignal): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}`,
    { method: 'GET', signal },
  )
  return res.provider
}

export async function createProvider(
  input: ProviderProfileInput,
  options: { signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>('/api/admin/providers', {
    method: 'POST',
    body: JSON.stringify(input),
    signal: options.signal,
    keepalive: options.keepalive,
  })
  return res.provider
}

export async function updateProvider(
  providerId: string,
  input: Partial<ProviderProfileInput>,
  options: { signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
      signal: options.signal,
      keepalive: options.keepalive,
    },
  )
  return res.provider
}

export async function submitProvider(providerId: string): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}/submit`,
    { method: 'POST', body: JSON.stringify({}) },
  )
  return res.provider
}

export async function markProviderUnderReview(providerId: string): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}/review`,
    { method: 'POST', body: JSON.stringify({}) },
  )
  return res.provider
}

export async function approveProvider(providerId: string): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}/approve`,
    { method: 'POST', body: JSON.stringify({}) },
  )
  return res.provider
}

export type SettableOperationalStatus = Exclude<OperationalStatus, 'pending'>

/** Super Admin only. Changes operational status; onboarding status is never touched. */
export async function setProviderOperationalStatus(
  providerId: string,
  status: SettableOperationalStatus,
): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}/operational-status`,
    { method: 'POST', body: JSON.stringify({ status }) },
  )
  return res.provider
}

export async function rejectProvider(providerId: string, rejectionReason: string): Promise<ProviderProfile> {
  const res = await providerRequest<{ ok: boolean; provider: ProviderProfile }>(
    `/api/admin/providers/${encodeURIComponent(providerId)}/reject`,
    {
      method: 'POST',
      body: JSON.stringify({ rejection_reason: rejectionReason }),
    },
  )
  return res.provider
}

export async function deleteProvider(providerId: string): Promise<DeleteProviderResponse> {
  return providerRequest<DeleteProviderResponse>(
    `/api/admin/providers/${encodeURIComponent(providerId)}`,
    { method: 'DELETE' },
  )
}

export function formatOnboardingStatusLabel(status: OnboardingStatus): string {
  switch (status) {
    case 'draft':
      return 'Draft'
    case 'submitted':
      return 'Submitted'
    case 'under_review':
      return 'Under Review'
    case 'approved':
      return 'Approved'
    case 'rejected':
      return 'Rejected'
    default:
      return status
  }
}

export function formatOperationalStatusLabel(status: OperationalStatus): string {
  switch (status) {
    case 'active':
      return 'Active'
    case 'inactive':
      return 'Inactive'
    case 'pending':
      return 'Pending Activation'
    case 'maintenance':
      return 'Maintenance'
    case 'suspended':
      return 'Suspended'
    default:
      return status
  }
}

export function extractProviderGpuInfrastructure(
  provider: Partial<ProviderProfile> | null | undefined,
): GpuInfrastructureInfo {
  const raw =
    provider?.gpu_infrastructure ??
    (provider?.integration_metadata && typeof provider.integration_metadata === 'object'
      ? (provider.integration_metadata as Record<string, unknown>).gpu_infrastructure
      : undefined)

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { manufacturer: '', custom_manufacturer: '', models: [], custom_models: [] }
  }
  const obj = raw as Record<string, unknown>
  const manufacturer = typeof obj.manufacturer === 'string' ? obj.manufacturer.trim() : ''
  const customManufacturerRaw =
    typeof obj.custom_manufacturer === 'string'
      ? obj.custom_manufacturer.trim()
      : typeof obj.customManufacturer === 'string'
        ? obj.customManufacturer.trim()
        : ''
  const models = Array.isArray(obj.models)
    ? obj.models.filter((m): m is string => typeof m === 'string' && Boolean(m.trim())).map((m) => m.trim())
    : []

  const hasOtherModel = models.includes('Other')
  let customModels: string[] = []
  if (hasOtherModel) {
    const rawCustomArray = Array.isArray(obj.custom_models)
      ? obj.custom_models
      : Array.isArray(obj.customModels)
        ? obj.customModels
        : null
    const legacyCustom =
      typeof obj.custom_model === 'string'
        ? obj.custom_model.trim()
        : typeof obj.customModel === 'string'
          ? obj.customModel.trim()
          : ''

    const sourceList = rawCustomArray ?? (legacyCustom ? [legacyCustom] : [])
    const seen = new Set(models.filter((m) => m !== 'Other').map((m) => m.toLowerCase()))
    for (const item of sourceList) {
      if (typeof item !== 'string') continue
      const cleaned = item.trim()
      if (!cleaned) continue
      const key = cleaned.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        customModels.push(cleaned)
      }
    }
  }

  return {
    manufacturer,
    custom_manufacturer: manufacturer === 'Other' ? customManufacturerRaw : '',
    models,
    custom_models: customModels,
  }
}

function shortenModelNameForSummary(model: string): string {
  return model.replace(/^(NVIDIA|AMD)\s+/i, '').trim()
}

export function formatCompactGpuSummary(
  provider: Partial<ProviderProfile> | null | undefined,
): string | null {
  const gpu = extractProviderGpuInfrastructure(provider)
  const predefined = gpu.models
    .filter((m) => m !== 'Other')
    .map((m) => shortenModelNameForSummary(m))
    .filter(Boolean)

  const resolved = [...predefined, ...gpu.custom_models]
  if (resolved.length === 0) return null
  if (resolved.length <= 2) return resolved.join(', ')
  return `${resolved[0]}, ${resolved[1]} + ${resolved.length - 2} more`
}
