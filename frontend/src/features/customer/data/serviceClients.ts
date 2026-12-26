/**
 * Read-only clients for the dedicated Inferxe services used by the customer dashboard.
 * (Mutations are added in the stages that build the corresponding pages.)
 *
 * - Notifications & wallet balance: 8002 (`/api/notifications*`, `/api/wallet/balance`)
 * - Inference service health:       8001 (`/api/v1/health`, public)
 * - GPU deployments:                8001 (`/api/v1/gpu/*`)
 */
import { INFERENCE_API_BASE } from '../../../lib/apiConfig'
import { convertToInr, type CurrencyCode } from '../../../lib/currency'
import { clearLegacyLocalWalletBalance } from '../../../lib/walletService'
import { isNotificationVisibleInPortal } from './notificationPortal'
import { CustomerApiError, customerRequest, defaultMessage, kindForStatus } from './http'
import type {
  InferenceServiceHealth,
  NotificationItem,
  NotificationPage,
  NotificationPortal,
  StorageListingResponse,
  WalletBalance,
  WalletTransaction,
  WorkspaceBudget,
  WorkspaceFile,
} from './types'

const toNumber = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}

/* ── Notifications (8002) ── */

export async function fetchUnreadNotificationCount(signal?: AbortSignal, portal?: NotificationPortal): Promise<number> {
  const scope = portal === 'gpu' || portal === 'llm' ? portal : undefined
  const body = await customerRequest<{ unread_count?: unknown }>('/api/notifications/unread-count', {
    query: scope ? { portal: scope } : undefined,
    signal,
  })
  const count = toNumber(body?.unread_count)
  if (count === null || count < 0) throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  return count
}

export async function fetchNotifications(
  params: { limit?: number; offset?: number; unreadOnly?: boolean; portal?: NotificationPortal } = {},
  signal?: AbortSignal,
): Promise<NotificationPage> {
  const scope = params.portal === 'gpu' || params.portal === 'llm' ? params.portal : undefined
  const body = await customerRequest<Partial<NotificationPage>>('/api/notifications', {
    query: {
      limit: Math.min(Math.max(params.limit ?? 20, 1), 200),
      offset: Math.max(params.offset ?? 0, 0),
      unread_only: params.unreadOnly ? true : undefined,
      portal: scope,
    },
    signal,
  })
  if (!body || !Array.isArray(body.items)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  const normalized: NotificationItem[] = body.items.map((item) => ({ ...item, is_read: Boolean(item.is_read) }))
  const items = scope ? normalized.filter((item) => isNotificationVisibleInPortal(item, scope)) : normalized
  const droppedHidden = items.length < normalized.length
  return {
    total: droppedHidden ? items.length : (toNumber(body.total) ?? items.length),
    unread_count: droppedHidden ? items.filter((i) => !i.is_read).length : (toNumber(body.unread_count) ?? items.filter((i) => !i.is_read).length),
    items,
  }
}

/** Tell the shell (topbar unread count) that notification state changed. */
export function announceNotificationsChanged(): void {
  window.dispatchEvent(new Event('inferxe_notifications_change'))
}

/** PATCH /api/notifications/{id}/read — the backend rejects other users' notifications (403). */
export async function markNotificationRead(id: string): Promise<void> {
  await customerRequest<unknown>(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' })
}

/** PATCH /api/notifications/read-all — marks unread notifications of the signed-in customer (optionally portal-scoped). */
export async function markAllNotificationsRead(portal?: NotificationPortal): Promise<number> {
  const scope = portal === 'gpu' || portal === 'llm' ? portal : undefined
  const body = await customerRequest<{ updated_count?: unknown }>('/api/notifications/read-all', {
    method: 'PATCH',
    query: scope ? { portal: scope } : undefined,
  })
  return toNumber(body?.updated_count) ?? 0
}

/** DELETE /api/notifications/{id} — the backend rejects other users' notifications (403). */
export async function deleteNotification(id: string): Promise<void> {
  await customerRequest<unknown>(`/api/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/* ── Profile (Node customer API) ── */

export const DISPLAY_NAME_MAX = 150

/** PATCH /api/customer/profile — updates the signed-in customer's display name only. */
export async function updateDisplayName(fullName: string): Promise<string> {
  const name = fullName.trim()
  if (!name || name.length > DISPLAY_NAME_MAX) {
    throw new CustomerApiError('bad_request', `Display name must be between 1 and ${DISPLAY_NAME_MAX} characters.`)
  }
  const body = await customerRequest<{ ok?: boolean; profile?: { full_name?: unknown } }>('/api/customer/profile', {
    method: 'PATCH',
    body: { full_name: name },
  })
  if (!body?.ok || typeof body.profile?.full_name !== 'string') {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.profile.full_name
}

/* ── Saved GPU listings (Node customer API) ── */

/** POST /api/customer/saved-listings — saves a listing for the signed-in customer (idempotent). */
export async function saveGpuListing(listingId: string): Promise<void> {
  if (!listingId) throw new CustomerApiError('bad_request', 'A listing is required.')
  await customerRequest<unknown>('/api/customer/saved-listings', { method: 'POST', body: { listing_id: listingId } })
}

/** DELETE /api/customer/saved-listings/{listingId} — removes the customer's own saved listing. */
export async function unsaveGpuListing(listingId: string): Promise<void> {
  if (!listingId) throw new CustomerApiError('bad_request', 'A listing is required.')
  await customerRequest<unknown>(`/api/customer/saved-listings/${encodeURIComponent(listingId)}`, { method: 'DELETE' })
}

/* ── Wallet balance (8002, table `wallets`) ── */

export async function fetchWalletBalance(signal?: AbortSignal): Promise<WalletBalance> {
  clearLegacyLocalWalletBalance()
  const body = await customerRequest<Record<string, unknown>>('/api/wallet/balance', { signal })
  const balance = toNumber(body?.balance)
  if (balance === null) throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  return {
    balance,
    availableBalance: toNumber(body?.available_balance),
    heldAmount: toNumber(body?.held_amount),
    currency: typeof body.currency === 'string' && body.currency ? body.currency : 'INR',
    lowBalanceAlertLevel: typeof body.low_balance_alert_level === 'string' ? body.low_balance_alert_level : null,
    updatedAt: typeof body.updated_at === 'string' ? body.updated_at : null,
  }
}

/** GET /api/wallet/transactions/history (8002) — authoritative ledger entries owned by the wallet service. */
export async function fetchWalletTransactionHistory(signal?: AbortSignal, limit = 200): Promise<WalletTransaction[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200)
  const body = await customerRequest<{ transactions?: unknown }>('/api/wallet/transactions/history', {
    query: { limit: safeLimit, offset: 0 },
    signal,
  })
  if (!body || !Array.isArray(body.transactions)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.transactions
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'))
    .map((row) => ({
      id: String(row.id),
      wallet_id: null,
      user_id: typeof row.user_id === 'string' ? row.user_id : '',
      order_id: null,
      transaction_reference: null,
      transaction_type:
        typeof row.transaction_type === 'string'
          ? row.transaction_type
          : typeof row.type === 'string'
            ? row.type
            : null,
      direction: typeof row.direction === 'string' ? row.direction : null,
      amount: typeof row.amount === 'number' || typeof row.amount === 'string' ? row.amount : null,
      currency: typeof row.currency === 'string' && row.currency ? row.currency : 'INR',
      status: typeof row.status === 'string' ? row.status : null,
      description: typeof row.description === 'string' && row.description.trim() ? row.description : null,
      created_at: typeof row.created_at === 'string' ? row.created_at : null,
    }))
}

/** Largest single demo top-up the wallet service accepts (MAX_DEMO_TOPUP in the notifications router). */
export const MAX_DEMO_TOPUP = 100_000

export interface PaytmPaymentConfigStatus {
  configured: boolean
  provider: string
  env: string
  missing: string[]
  table_ready: boolean
  max_amount: string
}

export interface PaymentOrderSummary {
  order_id: string
  amount: string
  currency: string
  status: string
  gateway_txn_id?: string | null
  result_code?: string | null
  result_message?: string | null
  created_at?: string | null
  updated_at?: string | null
  credited_at?: string | null
}

export interface PaytmInitiatedOrder {
  order_id: string
  amount: string
  currency: string
  mid: string
  txn_token: string
  checkout_host: string
}

export async function fetchPaytmPaymentConfig(signal?: AbortSignal): Promise<PaytmPaymentConfigStatus> {
  return customerRequest<PaytmPaymentConfigStatus>('/api/wallet/payments/config-status', { signal })
}

export async function fetchPaymentOrders(signal?: AbortSignal): Promise<{ orders: PaymentOrderSummary[]; table_ready: boolean }> {
  const body = await customerRequest<{ orders?: PaymentOrderSummary[]; table_ready?: boolean }>('/api/wallet/payments/orders', { signal })
  return {
    orders: Array.isArray(body?.orders) ? body.orders : [],
    table_ready: Boolean(body?.table_ready),
  }
}

export async function createPaytmOrder(amount: number): Promise<PaytmInitiatedOrder> {
  const initiated = await customerRequest<PaytmInitiatedOrder>('/api/wallet/payments/paytm/orders', {
    method: 'POST',
    body: { amount },
  })
  announceNotificationsChanged()
  return initiated
}

export async function fetchPaymentOrderStatus(orderId: string, signal?: AbortSignal): Promise<PaymentOrderSummary> {
  const order = await customerRequest<PaymentOrderSummary>(`/api/wallet/payments/orders/${encodeURIComponent(orderId)}`, { signal })
  announceNotificationsChanged()
  return order
}

/**
 * Demo "Add money": credits the signed-in customer's own wallet in INR, USD, EUR, GBP, or AED.
 * No payment is taken; the service only accepts it while WALLET_SELF_RECHARGE_ENABLED is on.
 */
export async function addMoneyToWallet(
  amount: number,
  idempotencyKey: string,
  currency: CurrencyCode = 'INR',
): Promise<{ amountInr: number; originalAmount: number; currency: CurrencyCode }> {
  const body = await customerRequest<{ amount?: unknown }>('/api/wallet/transactions', {
    method: 'POST',
    body: { amount, currency, idempotency_key: idempotencyKey },
  })
  announceNotificationsChanged()
  return {
    amountInr: toNumber(body?.amount) ?? convertToInr(amount, currency),
    originalAmount: amount,
    currency,
  }
}

/* ── Monthly budget (8002) ── */

/** Only a budget the customer saved is returned; the service reports `budget_configured: false` otherwise. */
export async function fetchWorkspaceBudget(signal?: AbortSignal): Promise<WorkspaceBudget> {
  const body = await customerRequest<Record<string, unknown>>('/api/workspace/settings', { signal })
  const configured = body?.budget_configured === true
  return { monthlyBudget: configured ? toNumber(body?.monthly_budget) : null }
}

/* ── Inference service health (8001, public endpoint — no credentials sent) ── */

export async function fetchInferenceHealth(signal?: AbortSignal): Promise<InferenceServiceHealth> {
  let response: Response
  try {
    response = await fetch(`${INFERENCE_API_BASE}/api/v1/health`, { headers: { Accept: 'application/json' }, signal })
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err
    throw new CustomerApiError('network', defaultMessage('network'))
  }
  if (!response.ok) {
    const kind = kindForStatus(response.status)
    throw new CustomerApiError(kind, defaultMessage(kind), response.status)
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body.status !== 'string') {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'), response.status)
  }
  const providerStatus = typeof body.nvidia_provider === 'string' ? body.nvidia_provider : null
  return {
    status: body.status,
    providerStatus,
    // 8001 reports nvidia_provider as 'configured', 'demo' (simulated replies) or 'missing_api_key'.
    inferenceAvailable: providerStatus === 'configured' || providerStatus === 'demo',
    simulated: providerStatus === 'demo',
  }
}

/* ── GPU deployments (8001 `/api/v1/gpu/*`, provider adapter framework) ── */

/** A GPU a provider can launch now. Prices come from the provider, never from this client. */
export interface GpuOffering {
  offer_id?: string | null
  gpu_id: string
  name: string
  provider_id: string
  provider_name?: string | null
  vram_gb: number
  memory_bandwidth_gbps?: number | null
  architecture: string | null
  tensor_tflops_fp16?: number | null
  tensor_tflops_fp8?: number | null
  hourly_price_inr: number | null
  hourly_price_usd?: number | null
  original_price?: number | null
  original_currency?: string | null
  pricing_type: 'on_demand' | 'spot'
  region: string
  available_quantity: number
  is_available: boolean
  /** Set by the backend when an administrator paused the offer or put it under maintenance (never rentable then). */
  admin_capacity_status?: 'paused' | 'maintenance' | null
  data_source?: 'provider' | 'mock' | string
  supports_notebooks?: boolean
  capabilities?: string[] | { notebooks?: boolean }
}

export interface GpuProviderStatus {
  provider_id: string
  display_name: string
  status: string
  enabled: boolean
  configured: boolean
  is_mock?: boolean
  capabilities?: string[]
  message?: string | null
}

/** True when the offering is in stock and explicitly advertises notebook deployment support. */
export function isNotebookCapableOffering(offering: GpuOffering): boolean {
  if (!offering.is_available || offering.available_quantity <= 0) return false
  if (typeof offering.supports_notebooks === 'boolean') return offering.supports_notebooks
  if (Array.isArray(offering.capabilities)) return offering.capabilities.includes('notebooks')
  if (offering.capabilities && typeof offering.capabilities.notebooks === 'boolean') return offering.capabilities.notebooks
  return false
}

export interface GpuDeployment {
  id: string
  name: string
  model_name: string
  gpu_id: string | null
  gpu_model: string
  provider_id: string | null
  provider_instance_id: string | null
  region: string | null
  status: string
  hourly_rate: number
  currency: string
  endpoint_url: string | null
  /** Present only while the instance is running. */
  ssh: { host: string; port: number; username: string | null; command: string } | null
  ssh_key_ids: string[]
  error_message: string | null
  started_at: string | null
  stopped_at: string | null
  created_at: string | null
  duration_hours?: number | null
  reserved_until?: string | null
  wallet_reservation_id?: string | null
  order_id?: string | null
  coupon_code?: string | null
  billing_mode?: string | null
  quote_summary?: Record<string, unknown> | null
}

export interface AppliedCouponSummary {
  code: string
  discount_type: string
  discount_value: number
  description?: string | null
}

export interface GpuDeploymentQuotePayload {
  gpu_id: string
  offer_id?: string
  provider_id?: string
  region?: string
  pricing_type?: 'on_demand' | 'spot'
  duration_hours: number
  coupon_code?: string
}

export interface GpuDeploymentQuote {
  success: boolean
  offer_id: string
  gpu_id: string
  gpu_model: string
  provider_id: string
  provider_name?: string | null
  region: string
  pricing_type: string
  hourly_rate_inr: number
  currency: string
  duration_hours: number
  base_cost_inr: number
  discount_inr: number
  coupon: AppliedCouponSummary | null
  taxable_inr: number
  tax_rate: number
  tax_inr: number
  total_inr: number
  wallet_balance_inr: number | null
  available_balance_inr: number | null
  held_amount_inr: number | null
  sufficient_balance: boolean | null
}

export interface CreateGpuDeploymentPayload {
  name: string
  model_name: string
  gpu_id: string
  offer_id?: string
  provider_id?: string
  region?: string
  pricing_type?: 'on_demand' | 'spot'
  duration_hours?: number
  coupon_code?: string
  ssh_key_ids?: string[]
  /** Same key on a retry returns the same deployment instead of launching a second GPU. */
  idempotency_key: string
  /** Set to 'llm' when launched from the LLM model catalog so notifications route to LLM Portal. */
  source_portal?: 'gpu' | 'llm'
}

export async function fetchGpuOfferings(signal?: AbortSignal): Promise<GpuOffering[]> {
  const body = await customerRequest<{ offerings?: GpuOffering[] }>('/api/v1/gpu/offerings', { signal })
  if (!body || !Array.isArray(body.offerings)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.offerings
}

export async function fetchGpuProviders(signal?: AbortSignal): Promise<GpuProviderStatus[]> {
  const body = await customerRequest<{ providers?: GpuProviderStatus[] }>('/api/v1/gpu/providers', { signal })
  if (!body || !Array.isArray(body.providers)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.providers
}

export async function fetchGpuDeployments(signal?: AbortSignal): Promise<GpuDeployment[]> {
  const body = await customerRequest<{ deployments?: GpuDeployment[] }>('/api/v1/gpu/deployments', { signal })
  if (!Array.isArray(body.deployments)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.deployments
}

export async function quoteGpuDeployment(
  payload: GpuDeploymentQuotePayload,
  signal?: AbortSignal,
): Promise<GpuDeploymentQuote> {
  return customerRequest<GpuDeploymentQuote>('/api/v1/gpu/deployments/quote', {
    method: 'POST',
    body: payload,
    signal,
  })
}

export async function createGpuDeployment(payload: CreateGpuDeploymentPayload): Promise<GpuDeployment> {
  return customerRequest<GpuDeployment>('/api/v1/gpu/deployments', { method: 'POST', body: payload })
}

export type GpuDeploymentAction = 'stop' | 'resume' | 'terminate'

export async function runGpuDeploymentAction(id: string, action: GpuDeploymentAction): Promise<GpuDeployment> {
  if (!id) throw new CustomerApiError('bad_request', 'Deployment ID is required.')
  const path = `/api/v1/gpu/deployments/${encodeURIComponent(id)}`
  return action === 'terminate'
    ? customerRequest<GpuDeployment>(path, { method: 'DELETE' })
    : customerRequest<GpuDeployment>(`${path}/${action}`, { method: 'POST' })
}

export interface GpuDeploymentEvent {
  id: string
  deployment_id: string
  event_type: 'initiated' | 'provisioning' | 'running' | 'stopped' | 'resumed' | 'failed' | 'terminated' | string
  previous_status: string | null
  new_status: string
  provider_id: string | null
  provider_instance_id: string | null
  message: string | null
  metadata: Record<string, unknown>
  created_at: string | null
}

export interface GpuDeploymentEventsPage {
  events: GpuDeploymentEvent[]
  hasMore: boolean
  limit: number
  offset: number
}

export async function fetchGpuDeploymentEvents(
  id: string,
  opts?: { limit?: number; offset?: number; signal?: AbortSignal },
): Promise<GpuDeploymentEventsPage> {
  if (!id) throw new CustomerApiError('bad_request', 'Deployment ID is required.')
  const query: Record<string, string> = {}
  if (opts?.limit !== undefined) query.limit = String(opts.limit)
  if (opts?.offset !== undefined) query.offset = String(opts.offset)
  const body = await customerRequest<{
    events?: GpuDeploymentEvent[]
    has_more?: boolean
    limit?: number
    offset?: number
  }>(`/api/v1/gpu/deployments/${encodeURIComponent(id)}/events`, {
    query,
    signal: opts?.signal,
  })
  if (!body || !Array.isArray(body.events)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return {
    events: body.events,
    hasMore: Boolean(body.has_more),
    limit: typeof body.limit === 'number' ? body.limit : (opts?.limit ?? 50),
    offset: typeof body.offset === 'number' ? body.offset : (opts?.offset ?? 0),
  }
}

/* ── Orders & Purchase History (Customer API) ── */

/** Retired: POST /api/customer/orders answers 410 (GPU checkout is the Deployments page); kept for the admin workspace's message. */
export interface CheckoutSelection {
  listing_id: string
  duration_hours: number
  coupon_code?: string | null
}

export interface CreateOrderPayload extends CheckoutSelection {
  payment_method: 'wallet' | 'card'
  order_number?: string
  deployment_id?: string
  /** Descriptive fields only (workload, datacenter, specs, start_date, end_date, duration). */
  details?: Record<string, string>
}

export async function createOrder(payload: CreateOrderPayload): Promise<Record<string, unknown> | undefined> {
  const body = await customerRequest<{ ok?: boolean; order?: Record<string, unknown> }>(
    '/api/customer/orders',
    {
      method: 'POST',
      body: payload,
    },
  )
  if (!body?.ok) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.order
}

/** What the server did with the wallet charge when a wallet order was cancelled. */
export interface OrderRefundResult {
  refunded: boolean
  amount: number
  transaction_id: string | null
  /** Why nothing was refunded: reservation_started | no_wallet_charge | already_refunded | already_cancelled. */
  reason: string | null
}

export async function updateOrderStatus(
  id: string,
  status: 'running' | 'completed' | 'cancelled' | 'archived',
  details?: Record<string, unknown>,
): Promise<OrderRefundResult | null> {
  if (!id) throw new CustomerApiError('bad_request', 'Order ID is required.')
  const body = await customerRequest<{ ok?: boolean; order?: Record<string, unknown>; refund?: OrderRefundResult }>(
    `/api/customer/orders/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: { status, ...(details ? { details } : {}) },
    },
  )
  if (!body?.ok) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.refund ?? null
}

/* ── Workspace Storage APIs ── */

export async function fetchStorageFiles(
  folder: string = '/',
  search?: string,
  signal?: AbortSignal,
): Promise<StorageListingResponse> {
  const query: Record<string, string> = { folder }
  if (search && search.trim()) {
    query.search = search.trim()
  }

  const body = await customerRequest<StorageListingResponse>('/api/customer/storage/files', {
    query,
    signal,
  })

  if (!body || !body.ok || !Array.isArray(body.items)) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }

  return body
}

export async function createStorageFolder(
  folderPath: string,
  name: string,
): Promise<WorkspaceFile> {
  const trimmedName = name.trim()
  if (!trimmedName) throw new CustomerApiError('bad_request', 'Folder name is required.')

  const body = await customerRequest<{ ok?: boolean; item?: WorkspaceFile }>('/api/customer/storage/folders', {
    method: 'POST',
    body: { folder_path: folderPath, name: trimmedName },
  })

  if (!body?.ok || !body.item) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }

  return body.item
}

export async function uploadStorageFile(
  folderPath: string,
  name: string,
  contentBase64: string,
  mimeType: string = 'application/octet-stream',
): Promise<WorkspaceFile> {
  const trimmedName = name.trim()
  if (!trimmedName) throw new CustomerApiError('bad_request', 'File name is required.')
  if (!contentBase64) throw new CustomerApiError('bad_request', 'File content is empty.')

  const body = await customerRequest<{ ok?: boolean; item?: WorkspaceFile }>('/api/customer/storage/upload', {
    method: 'POST',
    body: {
      folder_path: folderPath,
      name: trimmedName,
      content_base64: contentBase64,
      mime_type: mimeType,
    },
  })

  if (!body?.ok || !body.item) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }

  return body.item
}

/**
 * Files above this go straight to Storage through a signed upload URL: customer API bodies are capped at 16 KB, and a
 * base64 JSON upload of anything larger is refused. Small files keep the direct path, which needs no migration.
 */
export const DIRECT_UPLOAD_MAX_BYTES = 8 * 1024

/** Upload FormData to a pre-signed URL; uses XHR when a progress callback is provided and fetch otherwise. */
async function uploadSignedFormWithProgress(
  signedUrl: string,
  form: FormData,
  onProgress?: (percent: number) => void,
): Promise<{ ok: boolean; status: number }> {
  if (onProgress && typeof XMLHttpRequest !== 'undefined') {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('PUT', signedUrl)
      xhr.setRequestHeader('x-upsert', 'true')
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)))
        }
      }
      xhr.onload = () => {
        onProgress(100)
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status })
      }
      xhr.onerror = () => reject(new Error('network'))
      xhr.onabort = () => reject(new Error('network'))
      xhr.send(form)
    })
  }

  const res = await fetch(signedUrl, { method: 'PUT', body: form, headers: { 'x-upsert': 'true' } })
  return { ok: res.ok, status: res.status }
}

/**
 * Upload through a signed URL: the server checks the declared size against the quota and builds the object path under
 * the customer's own prefix; the file goes to Storage directly (no Inferxe credentials are sent there); then
 * register-file records it with the size Storage measured. If the Storage upload fails, nothing is registered.
 */
export async function uploadStorageFileViaSignedUrl(
  folderPath: string,
  file: File,
  options?: { onProgress?: (percent: number) => void },
): Promise<WorkspaceFile> {
  const name = file.name.trim()
  if (!name) throw new CustomerApiError('bad_request', 'File name is required.')
  if (!file.size) throw new CustomerApiError('bad_request', 'File content is empty.')

  const signed = await customerRequest<{ ok?: boolean; signed_url?: string; path?: string }>('/api/customer/storage/signed-url', {
    method: 'POST',
    body: { bucket: 'workspace-files', action: 'upload', folder_path: folderPath, name, size_bytes: file.size },
  })
  if (!signed?.ok || !signed.signed_url || !signed.path) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }

  const form = new FormData() // the body Supabase Storage expects for a signed upload (as storage-js sends it)
  form.append('cacheControl', '3600')
  form.append('', file)
  let stored: { ok: boolean; status: number }
  try {
    stored = await uploadSignedFormWithProgress(signed.signed_url, form, options?.onProgress)
  } catch {
    throw new CustomerApiError('network', 'The file could not be sent to storage. Please try again.')
  }
  if (!stored.ok) {
    throw stored.status === 413
      ? new CustomerApiError('bad_request', 'File exceeds the storage upload size limit.', 413)
      : new CustomerApiError(kindForStatus(stored.status), 'Upload to storage failed. Please try again.', stored.status)
  }

  const body = await customerRequest<{ ok?: boolean; item?: WorkspaceFile }>('/api/customer/storage/register-file', {
    method: 'POST',
    body: { folder_path: folderPath, name, storage_path: signed.path, mime_type: file.type || 'application/octet-stream' },
  })
  if (!body?.ok || !body.item) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return body.item
}

export async function getStorageFileDownloadUrl(
  fileId: string,
): Promise<{ download_url: string; name: string; size_bytes?: number }> {
  if (!fileId) throw new CustomerApiError('bad_request', 'File ID is required.')

  const body = await customerRequest<{ ok?: boolean; download_url?: string; name?: string; size_bytes?: number }>(
    `/api/customer/storage/files/${encodeURIComponent(fileId)}/download`,
  )

  if (!body?.ok || !body.download_url) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }

  return {
    download_url: body.download_url,
    name: body.name || 'download',
    size_bytes: body.size_bytes,
  }
}

export async function deleteStorageItem(
  id: string,
): Promise<{ deleted: boolean; id: string }> {
  if (!id) throw new CustomerApiError('bad_request', 'Item ID is required.')

  const body = await customerRequest<{ ok?: boolean; deleted?: boolean; id?: string }>(
    `/api/customer/storage/files/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  )

  if (!body?.ok || !body.deleted) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }

  return { deleted: true, id }
}


