/**
 * Admin Notification Service
 * ==========================
 * Provides real-time backend notification fetching, unread counting, and read state
 * management for the Inferxe Admin Portal using the authenticated administrator HS256 session token.
 */

import { getSession } from './authStore'
import { sessionAuthHeaders } from './sessionAuth'
import { NOTIFICATIONS_API_BASE } from './apiConfig'
import { formatRelativeTime } from './adminAccountStore'

export interface AdminNotificationItem {
  id: string
  user_id: string
  title: string
  message: string
  notification_type: string
  is_read: boolean
  created_at: string
  read_at?: string | null
  metadata?: Record<string, unknown> | null
  related_entity_id?: string | null
}

export interface AdminNotificationsResponse {
  total: number
  unread_count: number
  items: AdminNotificationItem[]
}

export interface AdminUiNotification {
  id: string
  title: string
  detail: string
  type: string
  time: string
  read: boolean
  raw?: AdminNotificationItem
}

export function toUiNotification(item: AdminNotificationItem): AdminUiNotification {
  return {
    id: item.id,
    title: item.title,
    detail: item.message,
    type: item.notification_type,
    time: formatRelativeTime(item.created_at),
    read: item.is_read,
    raw: item,
  }
}

function getAdminAuthHeaders(): HeadersInit {
  const session = getSession()
  const token = session?.token?.trim() || ''
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...sessionAuthHeaders(token),
  }
}

function resolveNotificationUrl(path: string): string {
  const base = NOTIFICATIONS_API_BASE ? NOTIFICATIONS_API_BASE.replace(/\/$/, '') : ''
  return `${base}${path}`
}

/**
 * Fetch notifications for the authenticated administrator.
 */
export async function fetchAdminNotifications(options: {
  unread_only?: boolean
  limit?: number
  offset?: number
  signal?: AbortSignal
} = {}): Promise<{ ok: boolean; data?: AdminNotificationsResponse; error?: string }> {
  const session = getSession()
  if (!session?.token) {
    return { ok: false, error: 'Unauthenticated: No admin session active.' }
  }

  const { unread_only = false, limit = 20, offset = 0, signal } = options
  const query = new URLSearchParams({
    unread_only: String(unread_only),
    limit: String(limit),
    offset: String(offset),
  })

  const url = resolveNotificationUrl(`/api/notifications?${query.toString()}`)

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: getAdminAuthHeaders(),
      signal,
    })

    if (!res.ok) {
      const errBody = await res.json().catch(() => null)
      const detail = errBody?.detail || errBody?.error || `HTTP ${res.status}`
      return { ok: false, error: String(detail) }
    }

    const data: AdminNotificationsResponse = await res.json()
    return { ok: true, data }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, error: 'Request aborted' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to fetch admin notifications',
    }
  }
}

/**
 * Fetch the real-time unread notification count for the authenticated administrator.
 */
export async function fetchAdminUnreadCount(
  signal?: AbortSignal,
): Promise<{ ok: boolean; unreadCount: number; error?: string }> {
  const session = getSession()
  if (!session?.token) {
    return { ok: false, unreadCount: 0, error: 'Unauthenticated' }
  }

  const url = resolveNotificationUrl('/api/notifications/unread-count')

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: getAdminAuthHeaders(),
      signal,
    })

    if (!res.ok) {
      return { ok: false, unreadCount: 0, error: `HTTP ${res.status}` }
    }

    const data = await res.json()
    const unreadCount = typeof data?.unread_count === 'number' ? data.unread_count : 0
    return { ok: true, unreadCount }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, unreadCount: 0, error: 'Request aborted' }
    }
    return {
      ok: false,
      unreadCount: 0,
      error: err instanceof Error ? err.message : 'Failed to fetch unread count',
    }
  }
}

/**
 * Mark a specific notification as read for the authenticated administrator.
 */
export async function markAdminNotificationRead(
  notificationId: string,
): Promise<{ ok: boolean; error?: string }> {
  const session = getSession()
  if (!session?.token) {
    return { ok: false, error: 'Unauthenticated' }
  }

  const url = resolveNotificationUrl(`/api/notifications/${encodeURIComponent(notificationId)}/read`)

  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: getAdminAuthHeaders(),
    })

    if (!res.ok) {
      const errBody = await res.json().catch(() => null)
      return { ok: false, error: errBody?.detail || `HTTP ${res.status}` }
    }

    try {
      window.dispatchEvent(new CustomEvent('inferxe_notifications_change'))
    } catch {}

    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to mark notification as read',
    }
  }
}

/**
 * Mark all notifications as read for the authenticated administrator.
 */
export async function markAllAdminNotificationsRead(): Promise<{
  ok: boolean
  updatedCount?: number
  error?: string
}> {
  const session = getSession()
  if (!session?.token) {
    return { ok: false, error: 'Unauthenticated' }
  }

  const url = resolveNotificationUrl('/api/notifications/read-all')

  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: getAdminAuthHeaders(),
    })

    if (!res.ok) {
      const errBody = await res.json().catch(() => null)
      return { ok: false, error: errBody?.detail || `HTTP ${res.status}` }
    }

    const data = await res.json().catch(() => ({}))
    const updatedCount = typeof data?.updated_count === 'number' ? data.updated_count : 0

    try {
      window.dispatchEvent(new CustomEvent('inferxe_notifications_change'))
    } catch {}

    return { ok: true, updatedCount }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to mark all notifications as read',
    }
  }
}

export interface PriceUpdateResponse {
  status: 'success' | 'noop' | 'skipped' | string
  message: string
  old_price?: number
  new_price?: number
  notifications_created?: number
  admin_notifications_created?: number
  event_id?: string
}

/**
 * Update GPU hourly price and trigger audit notifications across admins and affected customers.
 */
export async function updateAdminGpuPrice(
  gpuId: string,
  newPrice: number,
  options: {
    idempotencyKey?: string
    signal?: AbortSignal
    /** The listing's name and price before the change; without them the service skips unknown GPUs. */
    gpuName?: string
    oldPrice?: number
  } = {}
): Promise<{
  ok: boolean
  data?: PriceUpdateResponse
  error?: string
}> {
  const session = getSession()
  if (!session?.token) {
    return { ok: false, error: 'Unauthenticated: No admin session active.' }
  }

  const cleanGpuId = typeof gpuId === 'string' ? gpuId.trim() : ''
  const numericPrice = Number(newPrice)

  if (!cleanGpuId) {
    return { ok: false, error: 'GPU ID is required.' }
  }
  if (isNaN(numericPrice) || numericPrice <= 0) {
    return { ok: false, error: 'New price must be a valid number greater than 0.' }
  }

  const url = resolveNotificationUrl('/api/notifications/price-update')
  const payload: { gpu_id: string; new_price: number; idempotency_key?: string; gpu_name?: string; old_price?: number } = {
    gpu_id: cleanGpuId,
    new_price: numericPrice,
  }
  if (options.idempotencyKey) {
    payload.idempotency_key = options.idempotencyKey
  }
  if (options.gpuName?.trim()) payload.gpu_name = options.gpuName.trim()
  if (typeof options.oldPrice === 'number' && options.oldPrice > 0) payload.old_price = options.oldPrice

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: getAdminAuthHeaders(),
      body: JSON.stringify(payload),
      signal: options.signal,
    })

    if (!res.ok) {
      const errBody = await res.json().catch(() => null)
      const detail = errBody?.detail || errBody?.error || `HTTP ${res.status}`
      return { ok: false, error: String(detail) }
    }

    const data: PriceUpdateResponse = await res.json()

    // Dispatch event so AdminShell notification bell and AdminNotificationsPage refresh
    try {
      window.dispatchEvent(new CustomEvent('inferxe_notifications_change'))
    } catch {}

    return { ok: true, data }
  } catch (err) {
    if (options.signal?.aborted) {
      return { ok: false, error: 'Request aborted' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to update GPU price',
    }
  }
}

export interface GpuListingItem {
  id: string
  name: string
  gpu_model: string
  gpu?: string
  vram: string
  region: string
  price: number
  quantity: number
  currency: string
  billing_unit?: string
  /** gpu_listings.status: available | paused | maintenance */
  status: string
  architecture?: string | null
  bandwidth?: string | null
  tflops?: string | null
  provider_id?: string | null
  provider_name?: string | null
  /** True when customers can currently see and rent this listing. */
  customer_visible?: boolean
  /** Admin catalogue activation (migration 043 catalogue_activated_at); null when unknown (before 043). */
  catalogue_active?: boolean | null
  updated_at: string | null
}

export interface EligibleGpuProvider {
  id: string
  name: string
}

export interface GpuListingCreatePayload {
  name: string
  gpu_model?: string
  vram?: string
  region?: string
  price: number
  quantity?: number
  /** Required: an approved, active provider (see fetchAdminGpuListings().eligibleProviders). */
  provider_id: string
  listing_id?: string
  currency?: string
  billing_unit?: string
  idempotency_key?: string
}

export interface GpuListingPatch {
  price?: number
  quantity?: number
  status?: 'available' | 'paused' | 'maintenance'
  /** The listing's updated_at as last loaded; the server refuses the change (409) if it has moved on. */
  expected_updated_at?: string | null
}

type ListingRequestFailure = { ok: false; error: string; status?: number; body?: Record<string, unknown> | null }

async function adminListingRequest<T>(path: string, init: RequestInit): Promise<{ ok: true; data: T } | ListingRequestFailure> {
  if (!getSession()?.token) return { ok: false, error: 'Unauthenticated: No admin session active.' }
  try {
    const res = await fetch(path, { ...init, credentials: 'include', headers: getAdminAuthHeaders() })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body || body.ok === false) {
      return { ok: false, error: String(body?.error || body?.detail || `HTTP ${res.status}`), status: res.status, body }
    }
    return { ok: true, data: body as T }
  } catch (err) {
    if (init.signal?.aborted) return { ok: false, error: 'Request aborted' }
    return { ok: false, error: err instanceof Error ? err.message : 'Network error occurred.' }
  }
}

/** Admin inventory from gpu_listings, plus the providers a new listing may be assigned to. */
export async function fetchAdminGpuListings(
  signal?: AbortSignal,
): Promise<{ ok: true; listings: GpuListingItem[]; eligibleProviders: EligibleGpuProvider[] } | { ok: false; error: string }> {
  const res = await adminListingRequest<{ listings?: GpuListingItem[]; eligible_providers?: EligibleGpuProvider[] }>(
    '/api/admin/data/gpu-listings',
    { method: 'GET', signal },
  )
  if (!res.ok) return { ok: false, error: res.error }
  if (!Array.isArray(res.data.listings)) return { ok: false, error: 'Unexpected response from the listings service.' }
  return { ok: true, listings: res.data.listings, eligibleProviders: res.data.eligible_providers || [] }
}

/**
 * Persist price, quantity and/or status changes to gpu_listings. When another admin changed the listing
 * since `expected_updated_at`, nothing is saved and `conflict` carries the current listing.
 */
export async function updateAdminGpuListing(
  listingId: string,
  patch: GpuListingPatch,
): Promise<
  | { ok: true; listing: GpuListingItem; previous?: { price: number; quantity: number; status: string } }
  | { ok: false; error: string; conflict?: GpuListingItem }
> {
  const res = await adminListingRequest<{ listing: GpuListingItem; previous?: { price: number; quantity: number; status: string } }>(
    `/api/admin/data/gpu-listings/${encodeURIComponent(listingId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  )
  if (!res.ok) {
    const current = res.status === 409 ? (res.body?.listing as GpuListingItem | undefined) : undefined
    return current ? { ok: false, error: res.error, conflict: current } : { ok: false, error: res.error }
  }
  try {
    window.dispatchEvent(new CustomEvent('inferxe_gpu_listings_change'))
  } catch {}
  return { ok: true, listing: res.data.listing, previous: res.data.previous }
}

/**
 * Show (active) or hide a listing in the customer GPU catalogue (PATCH .../catalogue, migration 043).
 * The listing row is kept either way; customers see it only when it is also available with an eligible provider.
 */
export async function setAdminGpuListingCatalogueActive(
  listingId: string,
  active: boolean,
): Promise<{ ok: true; catalogueActivatedAt: string | null } | { ok: false; error: string; status?: number }> {
  const res = await adminListingRequest<{ listing?: { catalogue_activated_at?: string | null } }>(
    `/api/admin/data/gpu-listings/${encodeURIComponent(listingId)}/catalogue`,
    { method: 'PATCH', body: JSON.stringify({ active }) },
  )
  if (!res.ok) return { ok: false, error: res.error, status: res.status }
  try {
    window.dispatchEvent(new CustomEvent('inferxe_gpu_listings_change'))
  } catch {}
  return { ok: true, catalogueActivatedAt: res.data.listing?.catalogue_activated_at ?? null }
}

/**
 * Remove a listing: deleted, or retired when deployments reference it ('gone' = already removed).
 * With `expectedUpdatedAt`, the server refuses (conflict) if another admin changed the listing since.
 */
export async function removeAdminGpuListing(
  listingId: string,
  expectedUpdatedAt?: string | null,
): Promise<
  | { ok: true; action: 'deleted' | 'retired' | 'gone'; message: string }
  | { ok: false; error: string; conflict?: GpuListingItem }
> {
  const query = expectedUpdatedAt ? `?expected_updated_at=${encodeURIComponent(expectedUpdatedAt)}` : ''
  const res = await adminListingRequest<{ action: 'deleted' | 'retired'; message: string }>(
    `/api/admin/data/gpu-listings/${encodeURIComponent(listingId)}${query}`,
    { method: 'DELETE' },
  )
  // A retry after a lost response, or another admin removing it first: the goal is already met.
  if (!res.ok && res.status === 404) return { ok: true, action: 'gone', message: 'This listing had already been removed.' }
  if (!res.ok) {
    const current = res.status === 409 ? (res.body?.listing as GpuListingItem | undefined) : undefined
    return current ? { ok: false, error: res.error, conflict: current } : { ok: false, error: res.error }
  }
  try {
    window.dispatchEvent(new CustomEvent('inferxe_gpu_listings_change'))
  } catch {}
  return { ok: true, action: res.data.action, message: res.data.message }
}

export interface GpuListingCreateResponse {
  status: 'success' | 'skipped' | string
  message: string
  /** True when this listing_id had already been saved (a retried request); no new listing was created. */
  duplicate?: boolean
  listing?: GpuListingItem
  admin_notifications_created?: number
  event_id?: string
  listing_id?: string
}

/**
 * Create a new GPU listing in inventory and trigger an atomic audit notification for administrators.
 */
export async function createAdminGpuListing(
  payload: GpuListingCreatePayload,
  options: { signal?: AbortSignal } = {}
): Promise<{
  ok: boolean
  data?: GpuListingCreateResponse
  error?: string
}> {
  const session = getSession()
  if (!session?.token) {
    return { ok: false, error: 'Unauthenticated: No admin session active.' }
  }

  const cleanName = (payload.name || '').trim()
  const numericPrice = Number(payload.price)
  const numericQuantity = Math.max(1, Number(payload.quantity) || 1)

  if (!cleanName) {
    return { ok: false, error: 'GPU Name / Model is required.' }
  }
  if (isNaN(numericPrice) || numericPrice <= 0) {
    return { ok: false, error: 'Rate per hour must be a valid number greater than 0.' }
  }
  const providerId = (payload.provider_id || '').trim()
  if (!providerId) {
    return { ok: false, error: 'Select an approved, active provider for this listing.' }
  }

  // Persist to gpu_listings via the Vite/admin API so the customer GPU portal can show the card.
  // (The notifications service on :8002 writes gpu_inventory only and is often offline in local npm run dev.)
  const url = '/api/admin/data/gpu-listings'

  const body: Record<string, unknown> = {
    name: cleanName,
    gpu_model: payload.gpu_model || cleanName.replace(/^NVIDIA\s+/i, '').trim(),
    vram: (payload.vram || '24 GB').trim(),
    region: (payload.region || 'Mumbai, IN').trim(),
    price: numericPrice,
    quantity: numericQuantity,
    currency: payload.currency || 'INR',
    billing_unit: payload.billing_unit || 'hr',
    provider_id: providerId,
  }

  if (payload.listing_id) {
    body.listing_id = payload.listing_id.trim()
  }
  if (payload.idempotency_key) {
    body.idempotency_key = payload.idempotency_key.trim()
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: getAdminAuthHeaders(),
      body: JSON.stringify(body),
      signal: options.signal,
    })

    if (!res.ok) {
      const errBody = await res.json().catch(() => null)
      const detail = errBody?.detail || errBody?.error || `HTTP ${res.status}`
      return { ok: false, error: String(detail) }
    }

    const data: GpuListingCreateResponse = await res.json()

    // Best-effort audit notification — never block listing creation if :8002 is down.
    try {
      const auditUrl = resolveNotificationUrl('/api/notifications/gpu-listing')
      void fetch(auditUrl, {
        method: 'POST',
        headers: getAdminAuthHeaders(),
        body: JSON.stringify({
          ...body,
          listing_id: data.listing?.id || data.listing_id || body.listing_id,
        }),
      }).catch(() => {})
    } catch {}

    try {
      window.dispatchEvent(new CustomEvent('inferxe_notifications_change'))
      window.dispatchEvent(new CustomEvent('inferxe_gpu_listings_change'))
    } catch {}

    return { ok: true, data }
  } catch (err) {
    if (options.signal?.aborted) {
      return { ok: false, error: 'Request aborted' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to create GPU listing',
    }
  }
}


