import { getSession, ensureFreshSession, isJwtExpired, refreshCustomerSession, decodeJwt } from './authStore'
import { sessionAuthHeaders } from './sessionAuth'
import { NOTIFICATIONS_API_BASE } from './apiConfig'

export type ActivityStatus = 'Online' | 'Active' | 'Inactive'
export type AccountStatus = import('./accountStatus').AccountStatusValue

export interface CustomerRecord {
  customer_id: string
  cognito_sub: string
  full_name: string
  email: string
  phone_number: string | null
  organization: string | null
  role: string
  registration_date: string
  last_login_at: string | null
  last_active_at: string | null
  last_heartbeat_at: string | null
  account_status: AccountStatus
  activity_status: ActivityStatus
  login_count?: number | null
  is_test_account?: boolean
  created_at: string
  updated_at: string | null
}

export interface CustomerActivityLog {
  id: string
  customer_id: string
  event_type: 'registration' | 'login' | 'logout' | 'activity_update'
  event_timestamp: string
  metadata?: Record<string, unknown>
}

export interface CustomerDetailsRecord extends CustomerRecord {
  login_count: number | null
  previous_logins?: string[]
  activity_logs: CustomerActivityLog[]
}

export interface CustomerSummary {
  total: number
  total_real?: number
  total_test?: number
  active_count?: number
  online: number
  onlineTrackingAvailable?: boolean
  active: number
  inactive: number
  suspended?: number
}

export interface CustomerListResponse {
  ok: boolean
  customers: CustomerRecord[]
  pagination: {
    total: number
    page: number
    limit: number
    totalPages: number
  }
}

function getAdminAuthToken(): string | null {
  const session = getSession()
  return session?.token || null
}

/**
 * Fetch dynamic customer summary cards metrics (Total, Online, Active, Inactive).
 */
export async function fetchCustomerSummary(accountType?: 'all' | 'real' | 'test'): Promise<CustomerSummary> {
  const token = getAdminAuthToken()
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (token) {
    Object.assign(headers, sessionAuthHeaders(token))
  }

  const query = accountType ? `?accountType=${accountType}` : ''
  const res = await fetch(`/api/admin/customers/summary${query}`, { headers })
  if (!res.ok) {
    throw new Error(`Failed to load customer summary: ${res.statusText}`)
  }

  const data = await res.json().catch(() => null)
  return normaliseCustomerSummary(data?.summary)
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

/** Missing/null summary is an error (the page shows its error banner); missing or invalid counts become 0. */
export function normaliseCustomerSummary(raw: unknown): CustomerSummary {
  if (!raw || typeof raw !== 'object') throw new Error('Customer summary is unavailable.')
  const r = raw as Record<string, unknown>
  return {
    total: count(r.total) ?? 0,
    online: count(r.online) ?? 0,
    active: count(r.active) ?? 0,
    inactive: count(r.inactive) ?? 0,
    total_real: count(r.total_real),
    total_test: count(r.total_test),
    active_count: count(r.active_count),
    suspended: count(r.suspended),
    onlineTrackingAvailable: r.onlineTrackingAvailable === true,
  }
}

/**
 * Fetch paginated customer records with search, activity status filtering, and sorting.
 */
export async function fetchCustomers(params: {
  search?: string
  status?: string
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  page?: number
  limit?: number
  accountType?: 'all' | 'real' | 'test'
  /** profiles.status filter; 'all' or omitted = no filter. */
  accountStatus?: 'all' | import('./accountStatus').StoredAccountStatus
}): Promise<CustomerListResponse> {
  const token = getAdminAuthToken()
  const query = new URLSearchParams()
  if (params.search) query.set('search', params.search)
  if (params.status && params.status !== 'all') query.set('status', params.status)
  if (params.sortBy) query.set('sortBy', params.sortBy)
  if (params.sortOrder) query.set('sortOrder', params.sortOrder)
  if (params.page) query.set('page', String(params.page))
  if (params.limit) query.set('limit', String(params.limit))
  if (params.accountType) query.set('accountType', params.accountType)
  if (params.accountStatus && params.accountStatus !== 'all') query.set('accountStatus', params.accountStatus)

  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (token) {
    Object.assign(headers, sessionAuthHeaders(token))
  }

  const res = await fetch(`/api/admin/customers?${query.toString()}`, { headers })
  if (!res.ok) {
    throw new Error(`Failed to retrieve customers: ${res.statusText}`)
  }

  return res.json() as Promise<CustomerListResponse>
}

/**
 * Fetch full customer profile and activity history ledger for the details drawer.
 */
export async function fetchCustomerDetails(customerId: string): Promise<CustomerDetailsRecord> {
  const token = getAdminAuthToken()
  const headers: Record<string, string> = {
    Accept: 'application/json',
  }
  if (token) {
    Object.assign(headers, sessionAuthHeaders(token))
  }

  const res = await fetch(`/api/admin/customers/${encodeURIComponent(customerId)}`, { headers })
  if (!res.ok) {
    throw new Error(`Failed to load customer details: ${res.statusText}`)
  }

  const data = await res.json()
  return data.customer as CustomerDetailsRecord
}

/**
 * Download every customer record (including inactive) from Supabase: an RFC 4180 CSV, or with format 'json'
 * a full snapshot of the customer records.
 */
export async function exportCustomersCsv(accountType?: 'all' | 'real' | 'test', format: 'csv' | 'json' = 'csv'): Promise<void> {
  const token = getAdminAuthToken()
  const headers: Record<string, string> = {
    Accept: format === 'json' ? 'application/json' : 'text/csv',
  }
  if (token) {
    Object.assign(headers, sessionAuthHeaders(token))
  }

  const query = new URLSearchParams()
  if (accountType) query.set('accountType', accountType)
  if (format === 'json') query.set('format', 'json')
  const qs = query.toString()
  const res = await fetch(`/api/admin/customers/export${qs ? `?${qs}` : ''}`, { headers })
  if (!res.ok) {
    throw new Error(`${format === 'json' ? 'Snapshot' : 'CSV'} export failed: ${res.statusText}`)
  }

  const blob = await res.blob()
  const url = window.URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `inferxe_customers_${format === 'json' ? 'snapshot' : 'export'}_${new Date().toISOString().slice(0, 10)}.${format}`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  window.URL.revokeObjectURL(url)
}

export interface CognitoSyncResult {
  ok: boolean
  /** Users read from the Cognito pool. */
  syncedCount: number
  /** Confirmed, enabled users with a verified email. */
  eligibleCount: number
  existingCount: number
  /** Profiles created for users who had none. Existing profiles are never modified. */
  newCount: number
  skippedCount: number
  conflictCount: number
  failedCount: number
}

/**
 * Create Supabase profiles for Cognito users who have none yet (signed up, never signed in).
 */
export async function syncCognitoCustomers(): Promise<CognitoSyncResult> {
  const token = getAdminAuthToken()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (token) {
    Object.assign(headers, sessionAuthHeaders(token))
  }

  const res = await fetch('/api/admin/customers/sync', {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  })
  const body = (await res.json().catch(() => null)) as (CognitoSyncResult & { error?: string }) | null
  if (!res.ok || !body) {
    throw new Error(body?.error || `Sync failed: ${res.statusText}`)
  }
  return body
}

/**
 * Client-side helper to record customer login or registration in database.
 */
export async function recordCustomerActivity(data: {
  cognito_sub?: string
  full_name?: string
  email: string
  phone_number?: string
  organization?: string
  role?: string
  account_status?: AccountStatus
  isLogin?: boolean
  metadata?: Record<string, unknown>
}): Promise<{ ok: boolean; customer?: CustomerRecord; error?: string }> {
  try {
    const session = await ensureFreshSession()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (session?.token) {
      Object.assign(headers, sessionAuthHeaders(session.token))
    }

    const res = await fetch('/api/customer/activity', {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
    })

    if (!res.ok) {
      return { ok: false, error: 'Failed to record activity' }
    }

    const resData = await res.json()
    return resData
  } catch (err: unknown) {
    console.error('Customer activity sync error:', err)
    return { ok: false, error: 'Network failure while recording activity' }
  }
}

/**
 * Persist the authenticated Cognito user in Supabase using the server-side service role.
 */
export async function syncCognitoProfile(
  idToken: string,
  extraProfile?: { organization?: string }
): Promise<void> {
  let response: Response
  try {
    const payload =
      extraProfile && typeof extraProfile.organization === 'string' && extraProfile.organization.trim()
        ? { organization: extraProfile.organization.trim() }
        : {}
    response = await fetch('/api/customer/profile/sync', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    console.error('[profile-sync] Backend request failed.', {
      name: error instanceof Error ? error.name : 'UnknownError',
      message: error instanceof Error ? error.message : 'Network request failed.',
    })
    const syncError = new Error('Profile synchronization failed. Please try signing in again.')
    syncError.name = 'ProfileSyncError'
    throw syncError
  }

  let result: { ok?: boolean; error?: string } = {}
  try {
    result = await response.json()
  } catch {
    console.error('[profile-sync] Backend returned a non-JSON response.', {
      status: response.status,
      contentType: response.headers.get('content-type'),
    })
  }

  if (!response.ok || result.ok !== true) {
    const message = result.error || `Profile synchronization failed (HTTP ${response.status}).`
    console.error('[profile-sync] Backend rejected profile synchronization.', {
      status: response.status,
      message,
    })
    const syncError = new Error(message)
    syncError.name = 'ProfileSyncError'
    throw syncError
  }
}

/**
 * Send periodic heartbeat to keep customer status 'Online'.
 * Runs approximately every 30-60 seconds.
 */
export async function sendCustomerHeartbeat(data?: {
  cognito_sub?: string
  email?: string
  session_id?: string
}): Promise<boolean> {
  try {
    const session = await ensureFreshSession()
    if (!session || !session.token) return false

    // Skip heartbeat if token is still expired
    if (session.token.split('.').length === 3 && isJwtExpired(session.token, 10)) {
      return false
    }

    let cognitoSub = data?.cognito_sub || (session.user.id?.startsWith('usr_') ? undefined : session.user.id)
    if (!cognitoSub && session.token.split('.').length === 3) {
      const claims = decodeJwt(session.token)
      if (claims?.sub && !claims.sub.startsWith('usr_')) {
        cognitoSub = claims.sub
      }
    }

    const payload = {
      cognito_sub: cognitoSub,
      email: data?.email || session.user.email,
      session_id: data?.session_id,
    }

    let res = await fetch('/api/customer/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...sessionAuthHeaders(session.token),
      },
      body: JSON.stringify(payload),
    })

    // If backend returns 401, attempt refresh and retry once
    if (res.status === 401) {
      const refreshed = await refreshCustomerSession(true)
      if (refreshed?.token) {
        res = await fetch('/api/customer/heartbeat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...sessionAuthHeaders(refreshed.token),
          },
          body: JSON.stringify(payload),
        })
      }
    }

    return res.ok
  } catch (err) {
    console.warn('[customerService] sendCustomerHeartbeat network failure:', err)
    return false
  }
}

/**
 * Notify server of customer logout to immediately update status.
 */
export async function sendCustomerLogout(data?: {
  cognito_sub?: string
  email?: string
  session_id?: string
  useKeepalive?: boolean
}): Promise<boolean> {
  try {
    const session = await ensureFreshSession()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (session?.token) {
      Object.assign(headers, sessionAuthHeaders(session.token))
    }

    let cognitoSub = data?.cognito_sub || (session?.user?.id?.startsWith('usr_') ? undefined : session?.user?.id)
    if (!cognitoSub && session?.token && session.token.split('.').length === 3) {
      const claims = decodeJwt(session.token)
      if (claims?.sub && !claims.sub.startsWith('usr_')) {
        cognitoSub = claims.sub
      }
    }

    const payload = {
      cognito_sub: cognitoSub,
      email: data?.email || session?.user?.email,
      session_id: data?.session_id,
    }

    const fetchOptions: RequestInit = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }

    if (data?.useKeepalive) {
      fetchOptions.keepalive = true
    }

    const res = await fetch('/api/customer/logout', fetchOptions)
    return res.ok
  } catch (err) {
    console.warn('[customerService] sendCustomerLogout network failure:', err)
    return false
  }
}

/* ── Administrator customer account (real records only) ── */

export interface CustomerAccountTransaction {
  id: string
  type: string | null
  direction: string | null
  amount: number | null
  currency: string | null
  status: string | null
  description: string | null
  balance_after: number | null
  created_at: string | null
}

export interface CustomerAccountDeployment {
  id: string
  name: string
  model: string | null
  gpu: string | null
  region: string | null
  status: string | null
  hourly_rate: number | null
  currency: string | null
  started_at?: string | null
  stopped_at?: string | null
  /** Recorded runtime; null when the deployment never started. */
  runtime_hours?: number | null
  created_at: string | null
}

export interface CustomerGpuCharge {
  id: string
  kind: 'order' | 'metered_usage'
  label: string
  reference: string | null
  deployment_id: string | null
  duration_minutes: number | null
  amount: number | null
  currency: string
  status: string
  created_at: string | null
}

export interface CustomerGpuUsage {
  total_deployments: number
  active_deployments: number
  total_gpu_hours: number | null
  total_charges_inr: number | null
  charges: CustomerGpuCharge[]
}

export interface CustomerLlmModelUsage {
  model: string
  provider: string | null
  requests: number
  failed: number
  input_tokens: number
  output_tokens: number
  cost: number
  last_used_at: string | null
}

export interface CustomerLlmUsage {
  total_requests: number
  successful_requests?: number
  failed_requests: number
  input_tokens: number
  output_tokens: number
  total_cost_inr: number | null
  models: CustomerLlmModelUsage[]
  recent_requests: {
    id: string
    model: string
    provider: string | null
    status: string
    input_tokens: number
    output_tokens: number
    latency_ms: number | null
    cost: number | null
    currency: string
    created_at: string | null
  }[]
}

export interface CustomerAccessPolicy {
  model_access: string | null
  selected_models: string[]
  provider_access: string | null
  selected_providers: string[]
  api_access: boolean | null
  analytics_access: boolean | null
  rate_limit: string | null
}

export interface CustomerAccountHistoryEntry {
  id: string
  action: string
  administrator_email: string | null
  details: Record<string, unknown>
  created_at: string | null
}

export interface CustomerAccountPaymentOrder {
  id: string
  gateway: string | null
  amount: number | null
  currency: string | null
  status: string | null
  gateway_txn_id: string | null
  result_code: string | null
  result_message: string | null
  credited_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface CustomerAccount {
  profile: CustomerRecord & { phone_number: string | null; auth_provider?: string | null }
  wallet: { balance: number | null; currency: string | null; low_balance_alert_level: string | null; updated_at: string | null } | null
  transactions: CustomerAccountTransaction[]
  payment_orders?: CustomerAccountPaymentOrder[]
  spend: { month_start: string; currency: string; this_month: number; admin_spend_limit: number | null; customer_budget: number | null }
  deployments: CustomerAccountDeployment[]
  plan: { tier: string | null; trial_started_at: string | null; trial_ends_at: string | null; trial_status: 'none' | 'active' | 'expired'; updated_at: string | null } | null
  history: CustomerAccountHistoryEntry[]
  // Optional: older API builds do not send these.
  gpu_usage?: CustomerGpuUsage
  llm_usage?: CustomerLlmUsage
  access_policy?: CustomerAccessPolicy | null
  warnings?: string[]
}

async function adminJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getAdminAuthToken()
  if (!token) throw new Error('Administrator sign-in is required.')
  const res = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...sessionAuthHeaders(token), ...init.headers },
  })
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || !body) {
    const message = (body && (typeof body.error === 'string' ? body.error : typeof body.detail === 'string' ? body.detail : null)) || `Request failed (${res.status}).`
    throw new Error(message)
  }
  return body as T
}

/** Profile, wallet, transactions, deployments, spend, plan and audit history for one customer. */
export async function fetchCustomerAccount(customerId: string): Promise<CustomerAccount> {
  const body = await adminJson<{ ok: boolean; account: CustomerAccount }>(`/api/admin/customers/${encodeURIComponent(customerId)}/account`)
  return body.account
}

/** Assign or update a customer's plan/trial. Audited server-side with the reason. */
export async function updateCustomerPlan(
  customerId: string,
  plan: { tier: string | null; trial_started_at: string | null; trial_ends_at: string | null; reason: string },
): Promise<void> {
  await adminJson(`/api/admin/customers/${encodeURIComponent(customerId)}/plan`, { method: 'PUT', body: JSON.stringify(plan) })
}

/**
 * Administrator wallet credit (notifications service). The credit, its transaction and the audit
 * entry are written atomically; the idempotency key makes a double-submit credit only once.
 */
export async function creditCustomerWallet(customerId: string, amount: number, reason: string, idempotencyKey: string): Promise<{ new_balance?: number; status?: string }> {
  return adminJson(`${NOTIFICATIONS_API_BASE}/api/wallet/transactions`, {
    method: 'POST',
    body: JSON.stringify({ amount, reason, target_user_id: customerId, idempotency_key: idempotencyKey, description: 'Administrator credit' }),
  })
}
