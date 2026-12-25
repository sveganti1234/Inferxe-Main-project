/**
 * Admin GPU capacity overrides (migration 048) for the Capacity tab of the GPU health dashboard.
 *
 * Overrides live behind /api/admin/capacity-overrides (backend/api/adminCapacityOverridesApi.js): admins read,
 * only a superadmin writes. An override is keyed by the live offer key (provider_id, base gpu_id, region), the
 * same key backend/providers/capacity_overrides.py enforces, so one override covers an offer's on-demand and spot.
 */
import { getSession } from './authStore'
import { sessionAuthHeaders } from './sessionAuth'
import { INFERENCE_API_BASE } from './apiConfig'

export const CAPACITY_STATUSES = ['available', 'paused', 'maintenance'] as const
export type CapacityStatus = (typeof CAPACITY_STATUSES)[number]

export interface CapacityOverride {
  id: string
  provider_id: string
  gpu_id: string
  region: string
  status: CapacityStatus
  reason: string | null
  updated_by: string | null
  version: number
  created_at: string
  updated_at: string
}

export interface CapacityOverrideHistoryEntry {
  id: string
  override_id: string
  action: string
  previous_status: CapacityStatus | null
  new_status: CapacityStatus
  old_version: number | null
  new_version: number
  reason: string | null
  changed_by: string | null
  changed_at: string
}

/** The fields of GET /api/v1/gpu/offerings this panel uses. */
export interface CapacityOffering {
  provider_id: string
  provider_name?: string | null
  gpu_id: string
  gpu_model?: string | null
  region: string
  pricing_type?: string | null
  available_quantity?: number
  is_available?: boolean
}

export interface CapacityRow {
  key: string
  provider_id: string
  provider_name: string
  gpu_id: string
  gpu_model: string
  region: string
  /** False when the override's offer is not currently listed by any enabled provider. */
  offered: boolean
  status: CapacityStatus
  override: CapacityOverride | null
}

export type CapacityFailure = {
  ok: false
  error: string
  status?: number
  code?: string
  /** Current row the server returned with a 409 (stale version or an override that already exists). */
  override?: CapacityOverride | null
}

const BASE = '/api/admin/capacity-overrides'
const SPOT_SUFFIX = '-spot'

export function capacityKey(providerId: string, gpuId: string, region: string): string {
  return `${providerId.trim().toLowerCase()}|${gpuId.trim()}|${region.trim()}`
}

/** The override key of an offering: a spot offer's '-spot' suffix is removed, as the backend does. */
export function offeringCapacityKey(o: CapacityOffering): { provider_id: string; gpu_id: string; region: string } {
  let gpuId = o.gpu_id
  if ((o.pricing_type || '').toLowerCase() === 'spot' && gpuId.endsWith(SPOT_SUFFIX)) {
    gpuId = gpuId.slice(0, -SPOT_SUFFIX.length)
  }
  return { provider_id: o.provider_id.trim().toLowerCase(), gpu_id: gpuId.trim(), region: o.region.trim() }
}

/** One row per offer key, with its persisted override; overrides whose offer is no longer listed are kept. */
export function buildCapacityRows(offerings: CapacityOffering[], overrides: CapacityOverride[]): CapacityRow[] {
  const byKey = new Map(overrides.map((o) => [capacityKey(o.provider_id, o.gpu_id, o.region), o]))
  const rows = new Map<string, CapacityRow>()
  for (const offering of offerings) {
    const k = offeringCapacityKey(offering)
    const key = capacityKey(k.provider_id, k.gpu_id, k.region)
    if (rows.has(key)) continue
    const override = byKey.get(key) || null
    rows.set(key, {
      key,
      ...k,
      provider_name: offering.provider_name || k.provider_id,
      gpu_model: offering.gpu_model || k.gpu_id,
      offered: true,
      status: override?.status || 'available',
      override,
    })
  }
  for (const [key, override] of byKey) {
    if (rows.has(key)) continue
    rows.set(key, {
      key,
      provider_id: override.provider_id,
      provider_name: override.provider_id,
      gpu_id: override.gpu_id,
      gpu_model: override.gpu_id,
      region: override.region,
      offered: false,
      status: override.status,
      override,
    })
  }
  return [...rows.values()].sort(
    (a, b) => a.provider_id.localeCompare(b.provider_id) || a.gpu_id.localeCompare(b.gpu_id) || a.region.localeCompare(b.region),
  )
}

async function request<T>(path: string, init: RequestInit = {}): Promise<({ ok: true } & T) | CapacityFailure> {
  const token = getSession()?.token?.trim()
  if (!token) return { ok: false, error: 'No admin session is active.', status: 401 }
  try {
    const res = await fetch(path, {
      ...init,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...sessionAuthHeaders(token) },
    })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body || body.ok === false) {
      return {
        ok: false,
        error: String(body?.error || body?.detail || `HTTP ${res.status}`),
        status: res.status,
        code: typeof body?.code === 'string' ? body.code : undefined,
        override: body?.override ?? null,
      }
    }
    return { ok: true, ...(body as T) }
  } catch (err) {
    if (init.signal?.aborted) return { ok: false, error: 'Request aborted' }
    return { ok: false, error: err instanceof Error ? err.message : 'Network error occurred.' }
  }
}

export function fetchCapacityOverrides(signal?: AbortSignal) {
  return request<{ overrides: CapacityOverride[] }>(BASE, { method: 'GET', signal })
}

export function fetchCapacityOverride(id: string, signal?: AbortSignal) {
  return request<{ override: CapacityOverride; history: CapacityOverrideHistoryEntry[] }>(
    `${BASE}/${encodeURIComponent(id)}`,
    { method: 'GET', signal },
  )
}

export function createCapacityOverride(input: {
  provider_id: string
  gpu_id: string
  region: string
  status: CapacityStatus
  reason?: string | null
}) {
  return request<{ override: CapacityOverride }>(BASE, { method: 'POST', body: JSON.stringify(input) })
}

export function updateCapacityOverride(
  id: string,
  input: { status: CapacityStatus; reason?: string | null; expected_version: number },
) {
  return request<{ override: CapacityOverride }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/** Live offerings from the inference service (paused/maintenance offers are listed, unavailable). */
export async function fetchCapacityOfferings(
  signal?: AbortSignal,
): Promise<{ ok: true; offerings: CapacityOffering[] } | CapacityFailure> {
  try {
    const res = await fetch(`${INFERENCE_API_BASE}/api/v1/gpu/offerings`, { headers: { Accept: 'application/json' }, signal })
    const body = await res.json().catch(() => null)
    if (!res.ok || !Array.isArray(body?.offerings)) {
      return { ok: false, error: String(body?.detail || body?.error || `HTTP ${res.status}`), status: res.status }
    }
    return { ok: true, offerings: body.offerings as CapacityOffering[] }
  } catch (err) {
    if (signal?.aborted) return { ok: false, error: 'Request aborted' }
    return { ok: false, error: err instanceof Error ? err.message : 'Network error occurred.' }
  }
}

/**
 * Persist a row's status: create the override when there is none, else update it at the version last loaded.
 * Setting 'available' on a row without an override changes nothing (no override means available).
 */
export async function saveCapacityStatus(
  row: CapacityRow,
  status: CapacityStatus,
  reason: string | null,
): Promise<{ ok: true; override: CapacityOverride | null } | CapacityFailure> {
  if (!row.override) {
    if (status === 'available') return { ok: true, override: null }
    return createCapacityOverride({ provider_id: row.provider_id, gpu_id: row.gpu_id, region: row.region, status, reason })
  }
  return updateCapacityOverride(row.override.id, { status, reason, expected_version: row.override.version })
}
