import crypto from 'node:crypto'
import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider'
import { authenticateCognitoRequest, readCustomerJsonBody, sendCustomerJson } from '../auth/customerAuth.js'
import { extractAdminTokenFromRequest, verifyAdminSession, verifyAdminToken } from '../auth/adminAuth.js'
import { getSupabaseAdminClient, isLocalMockSupabaseEnabled } from '../lib/supabase.js'
import { isProductionGuardActive } from '../lib/productionGuard.js'
import { isTestRun } from '../lib/testSafety.js'
import { handleAdminConsoleApi } from './adminConsoleApi.js'
import { handleAdminEarningsApi } from './adminEarningsApi.js'
import { handleAdminCustomerApi } from './adminCustomersApi.js'
import { toAccountStatus } from '../lib/accountStatus.js'
import { handleAdminLlmListingsApi } from './adminLlmListingsApi.js'
import { handleAdminProvidersApi } from './adminProvidersApi.js'
import { handleAdminCapacityOverridesApi } from './adminCapacityOverridesApi.js'
import { handleAdminSupportApi } from './adminSupportApi.js'
import { handleAdminStorageApi } from './adminStorageApi.js'

const WORKSPACE_SELECTS = {
  organizations: 'id, name, slug, billing_email, status, created_at',
  organization_members: 'id, organization_id, user_id, member_role, status, joined_at, created_at',
  customer_plans: 'user_id, tier, trial_started_at, trial_ends_at, updated_at',
  user_access_policies: 'id, user_id, organization_id, model_access, selected_models, provider_access, selected_providers, api_access, analytics_access, monthly_spend_limit, rate_limit, created_at, updated_at',
  gpu_providers: 'id, name, slug, region, status, created_at, updated_at',
  gpu_listings: 'id, provider_id, name, gpu_model, vram, architecture, bandwidth, tflops, region, quantity, hourly_price, currency, status, created_at, updated_at',
  saved_gpu_listings: 'id, user_id, listing_id, created_at',
  deployments: 'id, user_id, organization_id, listing_id, name, model_name, gpu_model, region, status, hourly_rate, currency, endpoint_url, started_at, stopped_at, metadata, created_at, updated_at',
  orders: 'id, user_id, organization_id, deployment_id, order_number, item_name, provider_name, order_date, duration_minutes, total_cost, currency, status, details, created_at, updated_at',
  wallets: 'user_id, balance, currency, low_balance_alert_level, updated_at',
  wallet_transactions: 'id, user_id, amount, balance_after, currency, status, idempotency_key, description, created_at, updated_at, transaction_type, direction',
  api_keys: 'id, user_id, organization_id, name, key_prefix, created_at, last_used_at, expires_at, revoked_at, status',
  ssh_public_keys: 'id, user_id, name, public_key, fingerprint, created_at, revoked_at',
  notifications: 'id, user_id, title, detail, notification_type, is_read, created_at, read_at',
  notebook_sessions: 'id, user_id, deployment_id, name, status, session_url, storage_path, bot_access_enabled, started_at, stopped_at, created_at, updated_at',
  inference_requests: 'id, user_id, organization_id, api_key_id, deployment_id, model_name, provider_name, input_tokens, output_tokens, latency_ms, status, error_message, cost, created_at',
  customer_workspace_files: 'id, user_id, name, path, folder_path, is_folder, size_bytes, mime_type, storage_bucket, storage_path, created_at, updated_at',
}

const STORAGE_BUCKETS = new Set([
  'workspace-files',
  'profile-avatars',
  'notebook-files',
  'inference-outputs',
  'model-artifacts',
])
let cognitoAdminClient

function getCognitoAdminClient() {
  const region = process.env.AWS_REGION || process.env.AWS_COGNITO_REGION || process.env.COGNITO_REGION
  if (!region) {
    throw Object.assign(new Error('Users cannot be invited yet: set AWS_REGION in backend/.env and restart.'), { statusCode: 503 })
  }
  if (!cognitoAdminClient) cognitoAdminClient = new CognitoIdentityProviderClient({ region })
  return cognitoAdminClient
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function getBearerToken(req) {
  const authorization = req.headers.authorization
  return typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice(7).trim()
    : ''
}

const CUSTOMER_CONTEXT_CACHE_TTL_MS = 10_000
const customerContextCache = new Map()

function invalidateCustomerContextCache(userId) {
  if (userId) customerContextCache.delete(userId)
}

export async function getCustomerContext(req, deps = {}, options = {}) {
  // deps: test-only injection; production always uses the real verifier and admin client.
  const claims = await (deps.authenticate || authenticateCognitoRequest)(req)
  let supabase
  try {
    supabase = deps.supabase || getSupabaseAdminClient()
  } catch (err) {
    // Fail closed: never build a customer context (identity, organization or role) from token claims alone.
    console.error('[customer-api] Supabase client unavailable:', err?.message || 'unknown error')
    const error = new Error('Customer data service is temporarily unavailable.')
    error.statusCode = 503
    throw error
  }

  const skipMemberships = Boolean(options.skipMemberships)
  const useContextCache = !deps.supabase && !isTestRun()
  const now = Date.now()
  if (useContextCache) {
    const cached = customerContextCache.get(claims.sub)
    if (cached && cached.expiresAt > now && (skipMemberships || cached.hasMemberships)) {
      return {
        claims,
        profile: cached.profile,
        memberships: cached.memberships,
        organizationIds: cached.organizationIds,
        supabase,
      }
    }
  }

  // Both lookups depend only on the token's sub, so run them concurrently (one round-trip of
  // latency instead of two). Storage-only routes skip unused organization_members lookup.
  const [result, membershipResult] = await Promise.all([
    supabase
      .from('profiles')
      .select('user_id, full_name, email, username, avatar_path, role, status, organization_id')
      .eq('user_id', claims.sub)
      .maybeSingle(),
    skipMemberships
      ? Promise.resolve({ data: [], error: null })
      : supabase
          .from('organization_members')
          .select(WORKSPACE_SELECTS.organization_members)
          .eq('user_id', claims.sub)
          .eq('status', 'active'),
  ])

  if (result.error) throw result.error
  // A profile is created only by the Cognito profile sync (customerAuth.js), which enforces identity
  // linking and account status; it is never invented here from token claims.
  const profileData = result.data
  if (!profileData) {
    const error = new Error('Customer profile has not been synchronized.')
    error.statusCode = 403
    throw error
  }
  if (profileData.status !== 'active') {
    const error = new Error('This account is not active.')
    error.statusCode = 403
    throw error
  }
  if (profileData.role === 'admin') {
    const error = new Error('Use the separate administrator sign-in.')
    error.statusCode = 403
    throw error
  }
  if (membershipResult.error) throw membershipResult.error

  const memberships = membershipResult.data || []
  const organizationIds = [...new Set([
    profileData.organization_id,
    ...memberships.map((membership) => membership.organization_id),
  ].filter(Boolean))]

  if (useContextCache) {
    customerContextCache.set(claims.sub, {
      profile: profileData,
      memberships,
      organizationIds,
      hasMemberships: !skipMemberships,
      expiresAt: now + CUSTOMER_CONTEXT_CACHE_TTL_MS,
    })
  }

  return {
    claims,
    profile: profileData,
    memberships,
    organizationIds,
    supabase,
  }
}

// PostgREST silently truncates at its max-rows cap (1000 by default), so append-only history is read newest first:
// past the cap the customer sees their latest rows, not an arbitrary subset.
const HISTORY_ROW_LIMIT = 1000

async function getRows(supabase, table, columnList, field, value, { newestFirst = false } = {}) {
  let query = supabase.from(table).select(columnList)
  if (value !== undefined && value !== null) query = query.eq(field, value)
  if (newestFirst) query = query.order('created_at', { ascending: false }).limit(HISTORY_ROW_LIMIT)
  const result = await query
  if (result.error) {
    if (result.error.code === '42501') {
      console.warn(`[customer-api] Permission denied (42501) for table '${table}'; returning empty collection.`)
      return []
    }
    throw result.error  // any other failure fails the request instead of showing an empty workspace
  }
  return result.data || []
}

// The GPU catalogue (active providers, available listings) is the same for every customer and is edited
// outside this service, so it is cached briefly per Supabase client instead of re-read on every load.
// shortcut: per-process TTL cache; edits show up within CATALOG_TTL_MS. Add explicit invalidation if this
// service ever writes gpu_listings/gpu_providers.
const CATALOG_TTL_MS = 30_000
const catalogCache = new WeakMap()

function isMissingColumnError(error, column) {
  return Boolean(error && (error.code === 'PGRST204' || error.code === '42703') && String(error.message || '').includes(column))
}

function invalidateGpuCatalog(supabase) {
  try {
    catalogCache.delete(supabase)
  } catch {}
}

// Customer-visible providers: operationally active, onboarding approved and not archived. Where the onboarding
// columns do not exist yet (migrations 039/040 not applied), `status = 'active'` alone applies, as before.
async function selectEligibleGpuProviders(supabase) {
  const strict = await supabase
    .from('gpu_providers')
    .select(WORKSPACE_SELECTS.gpu_providers)
    .eq('status', 'active')
    .eq('onboarding_status', 'approved')
    .is('archived_at', null)
  if (strict?.error && (strict.error.code === '42703' || strict.error.code === 'PGRST204')) {
    return supabase.from('gpu_providers').select(WORKSPACE_SELECTS.gpu_providers).eq('status', 'active')
  }
  return strict
}

// Migration 043's customer_gpu_catalog view is the one customer visibility rule: admin-activated, available,
// priced, in stock, and an eligible provider when there is one. Listings never activated stay hidden.
async function selectCatalogueListings(supabase) {
  const view = await supabase.from('customer_gpu_catalog').select(WORKSPACE_SELECTS.gpu_listings)
  // shortcut: pre-043 fallback (view missing) to every available listing; delete once 043 is applied everywhere.
  if (view?.error && (view.error.code === 'PGRST205' || view.error.code === '42P01')) {
    return supabase.from('gpu_listings').select(WORKSPACE_SELECTS.gpu_listings).eq('status', 'available')
  }
  return view
}

function getGpuCatalog(supabase) {
  const cached = catalogCache.get(supabase)
  if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.promise
  const promise = Promise.all([
    selectEligibleGpuProviders(supabase),
    selectCatalogueListings(supabase),
  ]).then((results) => {
    for (const result of results) {
      if (result?.error && result.error.code !== '42501') throw result.error
    }
    const [providers, listings] = results
    // A listing is offered only when its provider is eligible; listings without a provider are platform-owned.
    const eligible = new Set((providers.data || []).map((p) => p.id))
    const visibleListings = (listings.data || []).filter((l) => !l.provider_id || eligible.has(l.provider_id))
    return [providers, { ...listings, data: visibleListings }]
  })
  catalogCache.set(supabase, { at: Date.now(), promise })
  promise.catch(() => catalogCache.delete(supabase))  // never keep a failure
  return promise
}

// ── Admin GPU listing management (gpu_listings is the customer catalogue's source of truth) ──
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
// 'unavailable' is reserved for retired listings (see DELETE); admins set only these three.
const SETTABLE_LISTING_STATUSES = ['available', 'paused', 'maintenance']
const MAX_HOURLY_PRICE = 9_999_999_999.99 // numeric(12,2)
const MAX_LISTING_QUANTITY = 100_000

// Same eligibility rule as the customer catalogue, so "customer_visible" matches what customers see.
async function loadListingProviderContext(supabase) {
  const [eligible, all, activation] = await Promise.all([
    selectEligibleGpuProviders(supabase),
    supabase.from('gpu_providers').select('id, name'),
    // 043 catalogue_activated_at, read here so the shared WORKSPACE_SELECTS (also the customer view's columns) stay as they are.
    supabase.from('gpu_listings').select('id, catalogue_activated_at'),
  ])
  if (eligible?.error && eligible.error.code !== '42501') throw eligible.error
  if (all?.error && all.error.code !== '42501') throw all.error
  if (activation?.error && !isMissingColumnError(activation.error, 'catalogue_activated_at')) throw activation.error
  const names = new Map((all?.data || []).map((p) => [p.id, p.name]))
  const eligibleProviders = (eligible?.data || []).map((p) => ({ id: p.id, name: p.name || names.get(p.id) || p.id }))
  return {
    eligibleIds: new Set(eligibleProviders.map((p) => p.id)),
    eligibleProviders,
    names,
    // id -> catalogue_activated_at; null before 043 (no activation step: every available listing is shown).
    activation: activation?.error ? null : new Map((activation?.data || []).map((l) => [l.id, l.catalogue_activated_at ?? null])),
  }
}

// true/false = activated or not for the customer catalogue; null = unknown (before 043, or a listing newer than ctx).
function listingCatalogueActive(row, ctx) {
  if (row.catalogue_activated_at !== undefined) return Boolean(row.catalogue_activated_at)
  if (ctx.activation?.has(row.id)) return Boolean(ctx.activation.get(row.id))
  return null
}

function formatAdminListing(row, ctx) {
  const providerId = row.provider_id || null
  const catalogueActive = listingCatalogueActive(row, ctx)
  return {
    id: row.id,
    name: row.name,
    gpu_model: row.gpu_model,
    vram: row.vram || '',
    region: row.region || '',
    quantity: Number(row.quantity) || 0,
    price: Number(row.hourly_price) || 0,
    currency: row.currency || 'INR',
    status: row.status,
    architecture: row.architecture || null,
    bandwidth: row.bandwidth || null,
    tflops: row.tflops || null,
    provider_id: providerId,
    provider_name: providerId ? ctx.names.get(providerId) || null : null,
    catalogue_active: catalogueActive,
    // Mirrors customer_gpu_catalog (043): available, eligible provider, and activated by an admin.
    customer_visible: row.status === 'available' && (!providerId || ctx.eligibleIds.has(providerId)) && catalogueActive !== false,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  }
}

async function recordListingAudit(supabase, { action, listingId, admin, details = {} }) {
  try {
    const { error } = await supabase.from('audit_logs').insert({
      actor_user_id: admin?.id || null,
      action,
      target_type: 'gpu_listing',
      target_id: String(listingId),
      details: { administrator_email: admin?.email || null, administrator_role: admin?.role || null, ...details },
    })
    if (error) console.warn('[gpu-listings] Failed to write audit_logs:', error.message || error.code || 'unknown error')
  } catch (err) {
    console.warn('[gpu-listings] Failed to write audit_logs:', err?.message || 'unknown error')
  }
}

function inferListingArchitecture(name) {
  const n = String(name || '').toLowerCase()
  if (n.includes('l40') || n.includes('l4') || n.includes('rtx')) return 'Ada Lovelace'
  if (n.includes('h100') || n.includes('h200')) return 'Hopper'
  if (n.includes('b200') || n.includes('gb200') || n.includes('gb300') || n.includes('blackwell')) return 'Blackwell'
  if (n.includes('a100') || n.includes('a30')) return 'Ampere'
  return null
}

// The console's usage views cover at most the last 90 days (UsageWindow 7 | 30 | 90), so only that
// window of inference requests is sent; the all-time number is a database count, not every row.
const USAGE_HISTORY_DAYS = 90

async function getRecentInferenceRequests(supabase, userId) {
  const since = new Date(Date.now() - (USAGE_HISTORY_DAYS + 1) * 86400000).toISOString()
  const [rows, total] = await Promise.all([
    supabase.from('inference_requests').select(WORKSPACE_SELECTS.inference_requests)
      .eq('user_id', userId).gte('created_at', since).order('created_at', { ascending: false }),
    supabase.from('inference_requests').select('id', { count: 'exact', head: true }).eq('user_id', userId),
  ])
  for (const result of [rows, total]) {
    if (result?.error) {
      if (result.error.code === '42501') return { rows: [], total: 0 }
      throw result.error
    }
  }
  return { rows: rows.data || [], total: typeof total.count === 'number' ? total.count : (rows.data || []).length }
}

/**
 * Inserts a customer notification safely with schema-adaptive fallback.
 * Follows existing notification schema conventions (detail, message, related_entity_id, metadata).
 * Failures are caught and logged without disrupting the calling deployment or status flow.
 */
function getNotificationsServiceBaseUrl() {
  const port = parseInt(process.env.NOTIFICATIONS_PORT || '8002', 10) || 8002
  return `http://127.0.0.1:${port}`
}

function buildInternalServiceHeaders() {
  const secret = String(
    process.env.NOTIFICATIONS_INTERNAL_SECRET || process.env.ADMIN_SESSION_SECRET || '',
  ).trim()
  if (!secret) return null
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${ts}:inferxe-internal-notifications`)
    .digest('hex')
  return {
    'X-Internal-Timestamp': ts,
    'X-Internal-Signature': sig,
  }
}

/** Cancel an order through the wallet service, which refunds a wallet charge before the reservation starts. */
async function cancelOrderViaWallet({ userId, orderId }) {
  const internalHeaders = buildInternalServiceHeaders()
  if (!internalHeaders) return { outcome: 'unavailable', error: 'Wallet orders cannot be cancelled on this server right now.' }
  let res
  try {
    res = await fetch(`${getNotificationsServiceBaseUrl()}/api/wallet/internal/order-cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...internalHeaders },
      body: JSON.stringify({ user_id: userId, order_id: orderId }),
      signal: AbortSignal.timeout(10000),
    })
  } catch (err) {
    return err?.cause?.code === 'ECONNREFUSED'
      ? { outcome: 'unavailable', error: 'The wallet service is not reachable; the order was not cancelled.' }
      : { outcome: 'unknown', error: 'The cancellation could not be confirmed. Refresh your orders before trying again.' }
  }
  const body = await res.json().catch(() => ({}))
  if (res.ok && ['cancelled', 'already_cancelled'].includes(body?.status)) return { outcome: 'done', result: body }
  if (res.status === 404) return { outcome: 'not_found', error: 'Order was not found.' }
  if (res.status === 409) {
    const detail = body?.detail
    return typeof detail === 'object' && detail
      ? { outcome: 'conflict', code: detail.code, error: detail.message || 'This order cannot be cancelled right now.' }
      : { outcome: 'conflict', error: detail || 'This order cannot be cancelled right now.' }
  }
  if ([400, 401, 403, 422, 503].includes(res.status)) {
    return { outcome: 'unavailable', error: 'The wallet service refused the request; the order was not cancelled.' }
  }
  return { outcome: 'unknown', error: 'The cancellation could not be confirmed. Refresh your orders before trying again.' }
}

async function fetchNotificationsFromService8002(authHeader, queryString = '') {
  if (!authHeader) return null
  const url = `${getNotificationsServiceBaseUrl()}/api/notifications${queryString ? `?${queryString}` : ''}`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) {
      console.warn('[customer-api] Notifications service fetch returned', res.status)
      return null
    }
    const body = await res.json().catch(() => null)
    return Array.isArray(body?.items) ? body.items : null
  } catch (err) {
    console.warn('[customer-api] Notifications service fetch error:', err?.message || err)
    return null
  }
}

async function fetchWalletBalanceFromService8002(authHeader, userId) {
  if (!authHeader) return null
  const url = `${getNotificationsServiceBaseUrl()}/api/wallet/balance`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    if (!body || typeof body !== 'object' || body.balance === undefined || body.balance === null) return null
    return {
      user_id: body.user_id || userId,
      balance: body.balance,
      currency: body.currency || 'INR',
      low_balance_alert_level: body.low_balance_alert_level || 'NORMAL',
      updated_at: body.updated_at || null,
    }
  } catch (err) {
    console.warn('[customer-api] Wallet balance service fetch error:', err?.message || err)
    return null
  }
}

async function fetchWalletTransactionsFromService8002(authHeader, userId, queryString = 'limit=200&offset=0') {
  if (!authHeader) return null
  const url = `${getNotificationsServiceBaseUrl()}/api/wallet/transactions/history${queryString ? `?${queryString}` : ''}`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) {
      console.warn('[customer-api] Wallet history service fetch returned', res.status)
      return null
    }
    const body = await res.json().catch(() => null)
    if (!Array.isArray(body?.transactions)) return null
    return body.transactions.map((t) => ({
      id: String(t.id),
      user_id: t.user_id || userId,
      amount: t.amount,
      balance_after: t.balance_after ?? null,
      currency: t.currency || 'INR',
      status: t.status || 'completed',
      idempotency_key: null,
      description: t.description || null,
      created_at: t.created_at || null,
      updated_at: t.updated_at || t.created_at || null,
      transaction_type: t.transaction_type ?? t.type ?? null,
      direction: t.direction ?? null,
    }))
  } catch (err) {
    console.warn('[customer-api] Wallet history service fetch error:', err?.message || err)
    return null
  }
}

function mergeWalletTransactionRows(primaryRows, secondaryRows) {
  const byId = new Map()
  for (const row of secondaryRows || []) {
    if (row && row.id) byId.set(String(row.id), row)
  }
  for (const row of primaryRows || []) {
    if (row && row.id) byId.set(String(row.id), row)
  }
  return Array.from(byId.values()).sort((a, b) => {
    const tb = Date.parse(b?.created_at || '') || 0
    const ta = Date.parse(a?.created_at || '') || 0
    return tb - ta
  })
}

export async function postNotificationToService8002({
  userId,
  title,
  message,
  notificationType = 'GPU_DEPLOYMENT',
  relatedEntityId = null,
  metadata = null,
}) {
  const internalHeaders = buildInternalServiceHeaders()
  if (!internalHeaders) {
    console.error('[customer-api] Cannot forward notification to 8002: missing ADMIN_SESSION_SECRET / NOTIFICATIONS_INTERNAL_SECRET.')
    return { attempted: false, ok: false, status: 503, notification: null }
  }
  try {
    const res = await fetch(`${getNotificationsServiceBaseUrl()}/api/notifications/internal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...internalHeaders,
      },
      body: JSON.stringify({
        user_id: userId,
        title,
        message,
        notification_type: notificationType,
        related_entity_id: relatedEntityId,
        metadata: typeof metadata === 'object' && metadata ? metadata : {},
      }),
      signal: AbortSignal.timeout(5000),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      console.error(
        `[customer-api] Notification persistence rejected by 8002 (status=${res.status}) for user '${userId}':`,
        body?.detail || res.statusText,
      )
      return { attempted: true, ok: false, status: res.status, notification: null }
    }
    return { attempted: true, ok: true, status: res.status, notification: body?.notification || null }
  } catch (err) {
    console.error(`[customer-api] Failed to reach notification service (8002) for user '${userId}':`, err?.message || err)
    return { attempted: false, ok: false, status: 0, notification: null }
  }
}

export async function insertCustomerNotificationSafe(supabase, {
  userId,
  title,
  message,
  notificationType = 'GPU_DEPLOYMENT',
  relatedEntityId = null,
  metadata = null,
}) {
  if (!supabase || !userId) return null

  // In live runtime (real SupabaseClient has `.supabaseUrl`), persist notifications in the
  // authoritative 8002/PostgreSQL service so dev & prod share a single store and never hit mock memory.
  if (!isTestRun() && typeof supabase?.supabaseUrl === 'string') {
    const dispatched = await postNotificationToService8002({
      userId,
      title,
      message,
      notificationType,
      relatedEntityId,
      metadata,
    })
    if (dispatched.ok) {
      return dispatched.notification
    }
    // 404/400 means profile FK missing or invalid payload: do not bypass FK or fall back to mock.
    if (dispatched.attempted && dispatched.status >= 400 && dispatched.status < 500) {
      return null
    }
    if (isLocalMockSupabaseEnabled()) {
      return null
    }
  }

  const now = new Date().toISOString()
  const notifId = crypto.randomUUID()
  const metaStr = typeof metadata === 'object' && metadata ? JSON.stringify(metadata) : '{}'

  try {
    // Attempt 1: Full record with detail, message, related_entity_id, metadata
    const res1 = await supabase.from('notifications').insert({
      id: notifId,
      user_id: userId,
      title,
      detail: message,
      message,
      notification_type: notificationType,
      is_read: false,
      related_entity_id: relatedEntityId,
      metadata: metaStr,
      created_at: now,
    })
    if (!res1.error) return res1.data

    // Attempt 2: Standard workspace schema with detail only
    const res2 = await supabase.from('notifications').insert({
      id: notifId,
      user_id: userId,
      title,
      detail: message,
      notification_type: notificationType,
      is_read: false,
      created_at: now,
    })
    if (!res2.error) return res2.data

    // Attempt 3: Schema with message only
    const res3 = await supabase.from('notifications').insert({
      id: notifId,
      user_id: userId,
      title,
      message,
      notification_type: notificationType,
      is_read: false,
      created_at: now,
    })
    if (!res3.error) return res3.data

    // Attempt 4: Minimal columns (id, user_id, title, notification_type, is_read, created_at)
    const res4 = await supabase.from('notifications').insert({
      id: notifId,
      user_id: userId,
      title,
      notification_type: notificationType,
      is_read: false,
      created_at: now,
    })
    if (res4.error) {
      console.warn('[customer-api] Failed to insert notification (all attempts):', res4.error.message || res4.error)
    }
    return res4.data || null
  } catch (err) {
    console.warn('[customer-api] Exception inserting notification for user', userId, ':', err?.message || err)
    return null
  }
}

async function getWorkspace(context, { req = null, useInjectedSupabase = false } = {}) {
  const { claims, profile, memberships, organizationIds, supabase } = context
  const shouldFetchNotificationsFrom8002 = !useInjectedSupabase && !isTestRun() && Boolean(req?.headers?.authorization)
  const notificationsPromise = shouldFetchNotificationsFrom8002
    ? fetchNotificationsFromService8002(req.headers.authorization, 'limit=100').then(async (items) => {
        if (items !== null) return items
        if (isLocalMockSupabaseEnabled()) return []
        return getRows(supabase, 'notifications', WORKSPACE_SELECTS.notifications, 'user_id', claims.sub, { newestFirst: true })
      })
    : getRows(supabase, 'notifications', WORKSPACE_SELECTS.notifications, 'user_id', claims.sub, { newestFirst: true })
        .catch((err) => (err?.code === 'MOCK_NOTIFICATIONS_DISABLED' ? [] : Promise.reject(err)))

  const supabaseWalletPromise = getRows(supabase, 'wallets', WORKSPACE_SELECTS.wallets, 'user_id', claims.sub)
    .catch(() => [])
  const walletPromise = shouldFetchNotificationsFrom8002
    ? Promise.all([
        fetchWalletBalanceFromService8002(req.headers.authorization, claims.sub),
        supabaseWalletPromise,
      ]).then(([svcWallet, sbRows]) => (svcWallet ? [svcWallet] : sbRows))
    : supabaseWalletPromise

  const supabaseWalletTxPromise = getRows(supabase, 'wallet_transactions', WORKSPACE_SELECTS.wallet_transactions, 'user_id', claims.sub, { newestFirst: true })
  const walletTransactionsPromise = shouldFetchNotificationsFrom8002
    ? Promise.all([
        fetchWalletTransactionsFromService8002(req.headers.authorization, claims.sub),
        supabaseWalletTxPromise.catch(() => []),
      ]).then(([svcTx, sbTx]) => {
        if (svcTx !== null) return mergeWalletTransactionRows(svcTx, sbTx)
        return sbTx
      })
    : supabaseWalletTxPromise

  const queries = [
    getGpuCatalog(supabase).then(([providers]) => providers),
    getGpuCatalog(supabase).then(([, listings]) => listings),
    getRows(supabase, 'saved_gpu_listings', WORKSPACE_SELECTS.saved_gpu_listings, 'user_id', claims.sub),
    getRows(supabase, 'deployments', WORKSPACE_SELECTS.deployments, 'user_id', claims.sub, { newestFirst: true }),
    getRows(supabase, 'orders', WORKSPACE_SELECTS.orders, 'user_id', claims.sub, { newestFirst: true }),
    walletPromise,
    walletTransactionsPromise,
    getRows(supabase, 'api_keys', WORKSPACE_SELECTS.api_keys, 'user_id', claims.sub),
    getRows(supabase, 'ssh_public_keys', WORKSPACE_SELECTS.ssh_public_keys, 'user_id', claims.sub),
    notificationsPromise,
    getRows(supabase, 'notebook_sessions', WORKSPACE_SELECTS.notebook_sessions, 'user_id', claims.sub, { newestFirst: true }),
    getRecentInferenceRequests(supabase, claims.sub),
    getRows(supabase, 'user_access_policies', WORKSPACE_SELECTS.user_access_policies, 'user_id', claims.sub),
    getRows(supabase, 'customer_plans', WORKSPACE_SELECTS.customer_plans, 'user_id', claims.sub),
  ]

  if (organizationIds.length) {
    queries.push(
      supabase.from('organizations').select(WORKSPACE_SELECTS.organizations).in('id', organizationIds),
    )
  } else {
    queries.push(Promise.resolve({ data: [], error: null }))
  }

  const results = await Promise.all(queries)
  const [
    providers,
    listingsResult,
    savedListings,
    deployments,
    orders,
    walletRows,
    walletTransactions,
    apiKeys,
    sshKeys,
    notifications,
    notebookSessions,
    inferenceUsage,
    accessPolicies,
    customerPlans,
    organizationsResult,
  ] = results

  for (const result of results) {
    if (result?.error) {
      if (result.error.code === '42501') continue
      throw result.error
    }
  }

  return {
    profile: {
      user_id: profile.user_id,
      full_name: profile.full_name,
      email: profile.email,
      username: profile.username,
      avatar_path: profile.avatar_path,
      role: profile.role,
      status: profile.status,
      organization_id: profile.organization_id,
    },
    organizations: organizationsResult.data || [],
    organization_members: memberships,
    user_access_policies: accessPolicies,
    gpu_providers: providers.data || [],
    gpu_listings: listingsResult.data || [],
    saved_gpu_listings: savedListings,
    deployments,
    orders,
    wallet: walletRows?.[0] || null,
    wallet_transactions: walletTransactions,
    api_keys: apiKeys,
    ssh_public_keys: sshKeys,
    notifications,
    notebook_sessions: notebookSessions,
    inference_requests: inferenceUsage.rows,
    inference_requests_total: inferenceUsage.total,
    customer_plans: customerPlans,
  }
}

async function verifyAdminRequest(req, requiredPermission, options = {}) {
  const token = extractAdminTokenFromRequest(req)
  if (!token) {
    const error = new Error('Administrator token is required.')
    error.statusCode = 401
    error.code = 'UNAUTHORIZED'
    throw error
  }
  const secret = String(process.env.ADMIN_SESSION_SECRET || '').trim()
  if (!secret || secret.length < 32) {
    const error = new Error('Administrator authentication is not configured.')
    error.statusCode = 503
    error.code = 'ADMIN_AUTH_NOT_CONFIGURED'
    throw error
  }
  let verification
  try {
    verification = await verifyAdminSession(token, secret, {
      allowedRoles: options.allowedRoles || ['admin', 'superadmin'],
      requiredPermission,
      supabaseClient: options.supabaseClient,
      ipAddress: req.inferxeClientIp || req.socket?.remoteAddress || 'unknown',
      userAgent: req.headers['user-agent'] || '',
      path: req.url || '',
      method: req.method || 'GET',
    })
  } catch {
    const error = new Error('Administrator session verification service is temporarily unavailable.')
    error.statusCode = 503
    error.code = 'ADMIN_SESSION_ERROR'
    throw error
  }
  if (!verification.valid || !verification.admin) {
    const error = new Error(verification.error || 'Administrator authentication could not be verified.')
    error.statusCode = verification.statusCode || 401
    error.code = verification.code || undefined
    throw error
  }
  return verification.admin
}

function isExcludedAdminProfile(user) {
  const role = String(user?.role || '').toLowerCase()
  return role === 'admin' || role === 'superadmin' || role === 'super_admin' || user?.user_id === 'usr_admin'
}

export async function getAdminUsers(supabase) {
  const profilesResult = await supabase
    .from('profiles')
    .select('user_id, full_name, email, username, avatar_path, role, status, auth_provider, last_active_at, organization_id, created_at')
    .order('created_at', { ascending: false })
  if (profilesResult.error) throw profilesResult.error

  // Exclude internal admin/superadmin mirror profiles so Users Directory matches Customer Management.
  const users = (profilesResult.data || []).filter((user) => !isExcludedAdminProfile(user))
  if (!users.length) return []

  const policyResult = await supabase
    .from('user_access_policies')
    .select(WORKSPACE_SELECTS.user_access_policies)
    .in('user_id', users.map((user) => user.user_id))
  if (policyResult.error) throw policyResult.error

  const policies = new Map((policyResult.data || []).map((policy) => [
    `${policy.user_id}:${policy.organization_id || ''}`,
    policy,
  ]))

  const requestStats = await getInferenceRequestStats(supabase)

  return users.map((user) => {
    const stats = requestStats.get(user.user_id)
    const total = stats?.total ?? 0
    return {
      ...user,
      // Same mapping as Customer Management (lib/accountStatus.js): stored status, or 'unknown'.
      status: toAccountStatus(user.status),
      access_policy: policies.get(`${user.user_id}:${user.organization_id || ''}`) || null,
      // Real counts from inference_requests; no rate exists without requests.
      total_requests: total,
      success_rate: total > 0 ? Math.round((stats.succeeded / total) * 1000) / 10 : null,
    }
  })
}

/**
 * Per-user request totals from inference_requests (status 'success' counts as succeeded).
 * shortcut: scans rows in pages of 1000 in Node; move to a SQL view/RPC once request volume grows.
 */
async function getInferenceRequestStats(supabase) {
  const stats = new Map()
  const pageSize = 1000
  for (let from = 0; ; from += pageSize) {
    const page = await supabase.from('inference_requests').select('user_id, status').order('id').range(from, from + pageSize - 1)
    if (page.error) throw page.error
    for (const row of page.data || []) {
      const entry = stats.get(row.user_id) || { total: 0, succeeded: 0 }
      entry.total += 1
      if (typeof row.status === 'string' && row.status.toLowerCase() === 'success') entry.succeeded += 1
      stats.set(row.user_id, entry)
    }
    if (!page.data || page.data.length < pageSize) break
  }
  return stats
}

const DEFAULT_STORAGE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024 // 10 GB
const PRODUCTION_MAX_UPLOAD_BYTES = 500 * 1024 * 1024 // 500 MB (unchanged)
const DEVELOPMENT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024 // 50 MB: the development Supabase project's Free-plan upload limit

/** Largest single upload. Development (INFERXE_ENV=development or INFERXE_DEVELOPMENT_SUPABASE_REF set, the same
 * test as the production guard) gets 50 MB; everything else, including production (render.yaml), keeps 500 MB.
 * Read per request so it follows the environment the server was started with. */
export function maxSingleUploadBytes(env = process.env) {
  return isProductionGuardActive(env) ? DEVELOPMENT_MAX_UPLOAD_BYTES : PRODUCTION_MAX_UPLOAD_BYTES
}

const CURRENCY_ERROR = 'currency must be a three-letter code such as INR or USD.'
const MAX_MIME_TYPE_LENGTH = 128 // customer_workspace_files.mime_type is varchar(128)
const MIME_TYPE_ERROR = `mime_type must be printable text of at most ${MAX_MIME_TYPE_LENGTH} characters.`

// deployments.hourly_rate is numeric(14,4) (migration 021): values that round to 10^10 or more overflow (22003, returned as 503).
const MAX_HOURLY_RATE = 9999999999.9999
const HOURLY_RATE_ERROR = `hourly_rate must be a number from 0 to ${MAX_HOURLY_RATE}.`

/** Missing -> 60 (unchanged default); returns null for anything the column cannot store. */
// Must match backend/inference/auth.py hash_api_key: HMAC-SHA256 with INFERXE_API_KEY_HASH_SECRET (at least 32
// characters) when it is set, else SHA-256. The Python verifier also accepts SHA-256 keys issued before the secret.
export function hashApiKeySecret(secret, env = process.env) {
  const serverSecret = String(env.INFERXE_API_KEY_HASH_SECRET || '').trim()
  return serverSecret.length >= 32
    ? crypto.createHmac('sha256', serverSecret).update(secret.trim()).digest('hex')
    : crypto.createHash('sha256').update(secret.trim()).digest('hex')
}

const GPU_CHECKOUT_RETIRED_MESSAGE =
  'GPU checkout has moved: choose a GPU in the marketplace and deploy it from the Deployments page, which quotes, holds and settles the payment.'
const DEPLOYMENT_MANAGED_MESSAGE =
  'This order belongs to a GPU deployment. Stop or terminate the deployment from the Deployments page; the order is updated automatically.'

// Descriptive order fields the customer may send (shown in Orders); anything about price or payment comes from the server.
const ORDER_CLIENT_DETAIL_KEYS = ['workload', 'datacenter', 'specs', 'start_date', 'end_date', 'duration']

function pickOrderClientDetails(details) {
  const out = {}
  if (!details || typeof details !== 'object' || Array.isArray(details)) return out
  for (const key of ORDER_CLIENT_DETAIL_KEYS) {
    if (typeof details[key] === 'string' && details[key].trim()) out[key] = details[key].trim().slice(0, 300)
  }
  return out
}

function parseHourlyRate(value) {
  if (value === undefined || value === null) return 60
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value <= MAX_HOURLY_RATE ? value : null // anything above can round up past the column's range
}

/** deployments/orders.currency is char(3) with CHECK ^[A-Z]{3}$. Missing -> INR; returns null when invalid. */
function parseCurrency(value) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return 'INR'
  if (typeof value !== 'string') return null
  const code = value.trim().toUpperCase()
  return /^[A-Z]{3}$/.test(code) ? code : null
}

/** Missing -> application/octet-stream; returns null when it would not fit the column (checked before any upload). */
function parseMimeType(value) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return 'application/octet-stream'
  if (typeof value !== 'string') return null
  const mime = value.trim()
  return mime.length <= MAX_MIME_TYPE_LENGTH && /^[\x20-\x7e]+$/.test(mime) ? mime : null
}

function uploadLimitError(limit) {
  return `File size exceeds the maximum upload limit of ${Math.round(limit / (1024 * 1024))} MB.`
}

function sanitizeStorageFileName(rawName) {
  if (typeof rawName !== 'string') return ''
  const trimmed = rawName.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return ''
  }
  return trimmed.slice(0, 255)
}

function sanitizeFolderPath(rawPath) {
  if (typeof rawPath !== 'string') return '/'
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  if (!trimmed || trimmed === '/' || trimmed === '.') return '/'
  let normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  normalized = normalized.replace(/\/+/g, '/')
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some((seg) => seg === '.' || seg === '..' || seg.includes('\0'))) {
    return null
  }
  return `/${segments.join('/')}`
}

async function calculateCustomerStorageUsage(supabase, userId) {
  const result = await supabase
    .from('customer_workspace_files')
    .select('size_bytes')
    .eq('user_id', userId)
    .eq('is_folder', false)

  if (result.error) throw result.error
  const files = result.data || []
  const usedBytes = files.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0)
  const totalFiles = files.length
  const quotaBytes = DEFAULT_STORAGE_QUOTA_BYTES
  const availableBytes = Math.max(0, quotaBytes - usedBytes)
  const quotaPercent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 10000) / 100) : 0

  return {
    used_bytes: usedBytes,
    total_bytes: quotaBytes,
    available_bytes: availableBytes,
    total_files: totalFiles,
    quota_percent: quotaPercent,
    max_upload_bytes: maxSingleUploadBytes(), // the browser shows and pre-checks this; the server enforces it
  }
}

/**
 * Bytes this customer stores across the customer buckets, as recorded by Supabase Storage itself (migration 016,
 * public.customer_storage_used_bytes): never a client-reported size, and objects uploaded through a signed URL count
 * whether or not they were registered. Fails closed (503) when the measurement is unavailable.
 */
async function tryTrustedStorageUsedBytes(supabase, userId) {
  let result
  try {
    result = await supabase.rpc('customer_storage_used_bytes', { p_user_id: userId })
  } catch {
    result = { error: true }
  }
  const used = Number(result?.data)
  if (result?.error || result?.data === null || result?.data === undefined || !Number.isSafeInteger(used) || used < 0) {
    return { used: null, error: true }
  }
  return { used, error: false }
}

async function trustedStorageUsedBytes(supabase, userId) {
  const { used, error: failed } = await tryTrustedStorageUsedBytes(supabase, userId)
  if (failed || used === null) {
    const error = new Error('Storage usage cannot be verified right now. Please try again later.')
    error.statusCode = 503
    throw error
  }
  return used
}

// shortcut: per-process lock, correct while Render runs one instance; before scaling out, serialize with a Postgres
// advisory lock (pg_advisory_xact_lock on the user id) inside an RPC instead.
// Connection-level failures (no code: the request never reached PostgREST; 08 connection, 53 resources, 57 operator
// intervention, 40 serialization/deadlock, PGRST00x connection) can succeed on a retry; data errors (22xxx, 23xxx) cannot.
function isTransientDbError(error) {
  const code = String(error?.code || '')
  return !code || /^(08|53|57|40)/.test(code) || /^PGRST00/.test(code)
}

/** Upsert a customer_workspace_files row, retrying transient failures (it is idempotent on its unique key). */
async function upsertWorkspaceFile(supabase, row, { attempts = 3, delayMs = 100 } = {}) {
  let result
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    result = await supabase
      .from('customer_workspace_files')
      .upsert(row, { onConflict: 'user_id,folder_path,name' })
      .select(WORKSPACE_SELECTS.customer_workspace_files)
      .single()
    if (!result.error || !isTransientDbError(result.error) || attempt === attempts) return result
    await new Promise((resolve) => setTimeout(resolve, delayMs * attempt))
  }
  return result
}

const customerStorageLocks = new Map()
/** Run one customer's quota check and write one at a time, so parallel requests cannot each pass the same check. */
function withCustomerStorageLock(userId, task) {
  const previous = customerStorageLocks.get(userId) || Promise.resolve()
  const run = previous.then(task)
  const tail = run.catch(() => {})
  customerStorageLocks.set(userId, tail)
  tail.then(() => { if (customerStorageLocks.get(userId) === tail) customerStorageLocks.delete(userId) })
  return run
}

function validateStoragePath(path, userId) {
  if (typeof path !== 'string' || path.length > 500 || path.includes('\\') || path.includes('\0')) {
    return false
  }
  const segments = path.split('/')
  return path.startsWith(`${userId}/`) && segments.every((segment) => segment && segment !== '.' && segment !== '..')
}

function calculateSshFingerprint(publicKey) {
  const parts = publicKey.trim().split(/\s+/)
  if (
    publicKey.length > 16000 ||
    parts.length < 2 ||
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/.test(parts[0])
  ) {
    return null
  }
  try {
    const keyBlob = Buffer.from(parts[1], 'base64')
    if (!keyBlob.length || keyBlob.toString('base64').replace(/=+$/, '') !== parts[1].replace(/=+$/, '')) {
      return null
    }
    return `SHA256:${crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '')}`
  } catch {
    return null
  }
}

// ── Customer support tickets (migration 050) ──
// Customers see only these columns: never user_id (the owner is always claims.sub) or a message's author_id.
const SUPPORT_TICKETS_PATH = '/api/customer/support-tickets'
const SUPPORT_TICKET_ROUTE_RE = /^\/api\/customer\/support-tickets\/([^/]+)(\/messages)?$/
const SUPPORT_TICKET_SELECT = 'id, subject, category, status, created_at, updated_at'
const SUPPORT_MESSAGE_SELECT = 'id, author_type, body, created_at'
const SUPPORT_CATEGORIES = new Set(['billing', 'api_keys', 'models', 'playground', 'account', 'other'])
const SUPPORT_ACTIVE_STATUSES = new Set(['open', 'in_progress'])
const MAX_ACTIVE_SUPPORT_TICKETS = 10
const SUPPORT_DUPLICATE_WINDOW_MS = 60_000
// Same-customer creates in flight on this instance: a double-click's second request is refused, not duplicated.
// shortcut: per process; several API instances would need a database-side idempotency key instead.
const supportTicketCreatesInFlight = new Set()
const charCount = (value) => [...value].length // as PostgreSQL length(): characters, not UTF-16 units

const toSupportTicket = (row) => ({
  id: row.id,
  subject: row.subject,
  category: row.category,
  status: row.status,
  created_at: row.created_at,
  updated_at: row.updated_at,
})
const toSupportMessage = (row) => ({ id: row.id, author_type: row.author_type, body: row.body, created_at: row.created_at })

function readSupportText(value, min, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  const length = charCount(text)
  return length >= min && length <= max ? text : null
}

function throwIfSupportTableMissing(error) {
  if (error && (error.code === 'PGRST205' || error.code === '42P01')) {
    const err = new Error('Support tickets are not yet available. Please try again later.')
    err.statusCode = 503
    err.code = 'SUPPORT_NOT_READY'
    throw err
  }
  if (error) throw error
}

async function findOwnSupportTicket(supabase, ticketId, userId) {
  const result = await supabase.from('support_tickets').select(SUPPORT_TICKET_SELECT)
    .eq('id', ticketId).eq('user_id', userId).maybeSingle()
  throwIfSupportTableMissing(result.error)
  return result.data || null
}

async function listSupportMessages(supabase, ticketId) {
  const result = await supabase.from('support_ticket_messages').select(SUPPORT_MESSAGE_SELECT)
    .eq('ticket_id', ticketId).order('created_at', { ascending: true })
  throwIfSupportTableMissing(result.error)
  return (result.data || []).map(toSupportMessage)
}

export async function handleCustomerApi(req, res, path, deps = {}) {
  let context
  try {
    const skipMemberships = path.startsWith('/api/customer/storage/')
    context = await getCustomerContext(req, deps, { skipMemberships })
  } catch (error) {
    return sendJson(res, error.statusCode || 401, {
      ok: false,
      error: error.statusCode ? error.message : 'Customer authentication could not be verified.',
    })
  }

  const { claims, supabase } = context
  try {
    if (path === '/api/customer/workspace' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        workspace: await getWorkspace(context, { req, useInjectedSupabase: Boolean(deps.supabase) }),
      })
    }

    if (path === '/api/customer/profile' && req.method === 'PATCH') {
      const body = await readCustomerJsonBody(req)
      const fullName = typeof body.full_name === 'string' ? body.full_name.trim() : ''
      if (!fullName || fullName.length > 150) {
        return sendJson(res, 400, { ok: false, error: 'Full name must be between 1 and 150 characters.' })
      }
      const result = await supabase
        .from('profiles')
        .update({ full_name: fullName })
        .eq('user_id', claims.sub)
        .select('user_id, full_name, email, username, avatar_path, role, status, organization_id')
        .single()
      if (result.error) throw result.error
      invalidateCustomerContextCache(claims.sub)
      return sendJson(res, 200, { ok: true, profile: result.data })
    }

    if (path === '/api/customer/saved-listings' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      if (typeof body.listing_id !== 'string') {
        return sendJson(res, 400, { ok: false, error: 'A listing ID is required.' })
      }
      const listing = await supabase.from('gpu_listings').select('id').eq('id', body.listing_id).maybeSingle()
      if (listing.error) throw listing.error
      if (!listing.data) return sendJson(res, 404, { ok: false, error: 'GPU listing was not found.' })

      const result = await supabase
        .from('saved_gpu_listings')
        .upsert({ user_id: claims.sub, listing_id: listing.data.id }, { onConflict: 'user_id,listing_id' })
        .select(WORKSPACE_SELECTS.saved_gpu_listings)
        .single()
      if (result.error) throw result.error
      return sendJson(res, 201, { ok: true, saved_listing: result.data })
    }

    if (path.startsWith('/api/customer/saved-listings/') && req.method === 'DELETE') {
      const listingId = decodeURIComponent(path.slice('/api/customer/saved-listings/'.length))
      const result = await supabase
        .from('saved_gpu_listings')
        .delete()
        .eq('user_id', claims.sub)
        .eq('listing_id', listingId)
      if (result.error) throw result.error
      return sendJson(res, 200, { ok: true })
    }

    if (path === '/api/customer/llm-wishlist' && req.method === 'GET') {
      const result = await supabase
        .from('saved_llm_models')
        .select('user_id, model_id, model_name, provider, playground_model_id, created_at')
        .eq('user_id', claims.sub)
        .order('created_at', { ascending: false })
      if (result.error) throw result.error
      return sendJson(res, 200, { ok: true, items: result.data || [] })
    }

    if (path === '/api/customer/llm-wishlist' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const modelId = typeof body.model_id === 'string' ? body.model_id.trim() : ''
      const modelName = typeof body.model_name === 'string' ? body.model_name.trim() : ''
      const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
      const playgroundModelId = body.playground_model_id == null ? null : body.playground_model_id
      if (
        !modelId || modelId.length > 300 ||
        !modelName || modelName.length > 200 ||
        !provider || provider.length > 120 ||
        (playgroundModelId !== null &&
          (typeof playgroundModelId !== 'string' || !playgroundModelId.trim() || playgroundModelId.length > 300))
      ) {
        return sendJson(res, 400, { ok: false, error: 'A valid model ID, name, and provider are required.' })
      }

      const result = await supabase
        .from('saved_llm_models')
        .upsert(
          {
            user_id: claims.sub,
            model_id: modelId,
            model_name: modelName,
            provider,
            playground_model_id: playgroundModelId,
          },
          { onConflict: 'user_id,model_id' },
        )
        .select('user_id, model_id, model_name, provider, playground_model_id, created_at')
        .single()
      if (result.error) throw result.error
      return sendJson(res, 201, { ok: true, item: result.data })
    }

    if (path.startsWith('/api/customer/llm-wishlist/') && req.method === 'DELETE') {
      let modelId
      try {
        modelId = decodeURIComponent(path.slice('/api/customer/llm-wishlist/'.length))
      } catch {
        return sendJson(res, 400, { ok: false, error: 'The model ID is invalid.' })
      }
      if (!modelId || modelId.length > 300) {
        return sendJson(res, 400, { ok: false, error: 'A valid model ID is required.' })
      }
      const result = await supabase
        .from('saved_llm_models')
        .delete()
        .eq('user_id', claims.sub)
        .eq('model_id', modelId)
      if (result.error) throw result.error
      return sendJson(res, 200, { ok: true })
    }

    if (path === SUPPORT_TICKETS_PATH && req.method === 'GET') {
      const result = await supabase.from('support_tickets').select(SUPPORT_TICKET_SELECT)
        .eq('user_id', claims.sub).order('created_at', { ascending: false })
      throwIfSupportTableMissing(result.error)
      return sendJson(res, 200, { ok: true, tickets: (result.data || []).map(toSupportTicket) })
    }

    if (path === SUPPORT_TICKETS_PATH && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const subject = readSupportText(body.subject, 3, 200)
      const category = typeof body.category === 'string' ? body.category.trim() : ''
      const message = readSupportText(body.message, 1, 5000)
      if (!subject) return sendJson(res, 400, { ok: false, error: 'The subject must be 3 to 200 characters.' })
      if (!SUPPORT_CATEGORIES.has(category)) return sendJson(res, 400, { ok: false, error: 'Choose a valid category.' })
      if (!message) return sendJson(res, 400, { ok: false, error: 'The message must be 1 to 5000 characters.' })

      if (supportTicketCreatesInFlight.has(claims.sub)) {
        return sendJson(res, 409, { ok: false, code: 'SUPPORT_TICKET_IN_PROGRESS', error: 'Your ticket is already being submitted.' })
      }
      supportTicketCreatesInFlight.add(claims.sub)
      try {
        // shortcut: reads the customer's tickets to count active ones (the local mock has no IN filter); fine while a
        // customer has tens of tickets, use a count query on (user_id, status) if that grows.
        const own = await supabase.from('support_tickets').select(SUPPORT_TICKET_SELECT).eq('user_id', claims.sub)
        throwIfSupportTableMissing(own.error)
        const active = (own.data || []).filter((t) => SUPPORT_ACTIVE_STATUSES.has(t.status))

        // A retry of the same ticket (lost response, resubmitted form) returns the ticket already created.
        const since = Date.now() - SUPPORT_DUPLICATE_WINDOW_MS
        for (const candidate of active) {
          if (candidate.subject !== subject || candidate.category !== category || Date.parse(candidate.created_at) < since) continue
          const messages = await listSupportMessages(supabase, candidate.id)
          if (messages[0]?.author_type === 'customer' && messages[0].body === message) {
            return sendJson(res, 200, { ok: true, duplicate: true, ticket: toSupportTicket(candidate), messages })
          }
        }
        if (active.length >= MAX_ACTIVE_SUPPORT_TICKETS) {
          return sendJson(res, 429, {
            ok: false,
            code: 'SUPPORT_TICKET_LIMIT',
            error: `You can have at most ${MAX_ACTIVE_SUPPORT_TICKETS} open tickets. Wait for a reply or close one first.`,
          })
        }

        const ticket = await supabase.from('support_tickets')
          .insert({ user_id: claims.sub, subject, category }).select(SUPPORT_TICKET_SELECT).single()
        throwIfSupportTableMissing(ticket.error)
        const first = await supabase.from('support_ticket_messages')
          .insert({ ticket_id: ticket.data.id, author_type: 'customer', author_id: claims.sub, body: message })
          .select(SUPPORT_MESSAGE_SELECT).single()
        if (first.error || !first.data) {
          // No transaction across the two inserts: remove the ticket so no ticket is left without its message.
          const cleanup = await supabase.from('support_tickets').delete().eq('id', ticket.data.id).eq('user_id', claims.sub)
          if (cleanup.error) {
            console.error(`[customer-api] Support ticket ${ticket.data.id} has no first message and could not be removed:`,
              cleanup.error.message || cleanup.error)
          }
          throwIfSupportTableMissing(first.error)
          throw first.error || new Error('The first support message was not saved.')
        }
        await insertCustomerNotificationSafe(supabase, {
          userId: claims.sub,
          title: 'Support ticket received',
          message: `We received your ticket "${subject}". Our team will reply here.`,
          notificationType: 'SUPPORT_TICKET',
          relatedEntityId: ticket.data.id,
          metadata: { ticket_id: ticket.data.id, category, portal: 'llm' },
        })
        return sendJson(res, 201, { ok: true, ticket: toSupportTicket(ticket.data), messages: [toSupportMessage(first.data)] })
      } finally {
        supportTicketCreatesInFlight.delete(claims.sub)
      }
    }

    const supportTicketRoute = path.match(SUPPORT_TICKET_ROUTE_RE)
    if (supportTicketRoute && ((req.method === 'GET' && !supportTicketRoute[2]) || (req.method === 'POST' && supportTicketRoute[2]))) {
      const ticketId = supportTicketRoute[1]
      if (!UUID_RE.test(ticketId)) return sendJson(res, 400, { ok: false, error: 'Invalid ticket id.' })

      if (req.method === 'GET') {
        // Another customer's ticket answers exactly like a missing one.
        const ticket = await findOwnSupportTicket(supabase, ticketId, claims.sub)
        if (!ticket) return sendJson(res, 404, { ok: false, error: 'Support ticket not found.' })
        return sendJson(res, 200, { ok: true, ticket: toSupportTicket(ticket), messages: await listSupportMessages(supabase, ticketId) })
      }

      const body = await readCustomerJsonBody(req)
      const reply = readSupportText(body.message, 1, 5000)
      if (!reply) return sendJson(res, 400, { ok: false, error: 'The message must be 1 to 5000 characters.' })
      const ticket = await findOwnSupportTicket(supabase, ticketId, claims.sub)
      if (!ticket) return sendJson(res, 404, { ok: false, error: 'Support ticket not found.' })
      if (ticket.status === 'closed') {
        return sendJson(res, 409, { ok: false, code: 'SUPPORT_TICKET_CLOSED', error: 'This ticket is closed. Open a new ticket if you still need help.' })
      }
      // Ticket first (reopen a resolved ticket, stamp updated_at), then the message: messages cannot be deleted, so a
      // failure here leaves no stray reply and a retry does not post it twice.
      const updated = await supabase.from('support_tickets')
        .update({ status: ticket.status === 'resolved' ? 'open' : ticket.status, updated_at: new Date().toISOString() })
        .eq('id', ticketId).eq('user_id', claims.sub).select(SUPPORT_TICKET_SELECT).single()
      throwIfSupportTableMissing(updated.error)
      if (!updated.data) throw new Error('The support ticket was not updated.')
      const saved = await supabase.from('support_ticket_messages')
        .insert({ ticket_id: ticketId, author_type: 'customer', author_id: claims.sub, body: reply })
        .select(SUPPORT_MESSAGE_SELECT).single()
      throwIfSupportTableMissing(saved.error)
      if (!saved.data) throw new Error('The reply was not saved.')
      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'Reply added to your support ticket',
        message: `Your reply on "${ticket.subject}" was sent to our support team.`,
        notificationType: 'SUPPORT_TICKET',
        relatedEntityId: ticketId,
        metadata: { ticket_id: ticketId, reopened: ticket.status === 'resolved', portal: 'llm' },
      })
      return sendJson(res, 201, { ok: true, ticket: toSupportTicket(updated.data), message: toSupportMessage(saved.data) })
    }

    // GPU deployments are launched and managed by the inference service (/api/v1/gpu/deployments), which
    // prices them server-side and calls the provider. Row-level fallback endpoints with notifications:
    if (path === '/api/customer/deployments' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      const modelName = typeof body.model_name === 'string' ? body.model_name.trim() : ''
      const gpuModel = typeof body.gpu_model === 'string' ? body.gpu_model.trim() : ''
      const region = typeof body.region === 'string' ? body.region.trim() : 'Mumbai, IN'
      const hourlyRate = parseHourlyRate(body.hourly_rate)
      const currency = parseCurrency(body.currency)

      if (hourlyRate === null) {
        return sendJson(res, 400, { ok: false, error: HOURLY_RATE_ERROR })
      }
      if (!currency) {
        return sendJson(res, 400, { ok: false, error: CURRENCY_ERROR })
      }
      if (!name || name.length > 100) {
        return sendJson(res, 400, { ok: false, error: 'Endpoint name must be between 1 and 100 characters.' })
      }
      if (!modelName) {
        return sendJson(res, 400, { ok: false, error: 'A model is required for the deployment.' })
      }
      if (!gpuModel) {
        return sendJson(res, 400, { ok: false, error: 'A GPU selection is required for the deployment.' })
      }

      const walletRes = await supabase
        .from('wallets')
        .select('balance, currency')
        .eq('user_id', claims.sub)
        .maybeSingle()
      if (walletRes.error) {
        throw walletRes.error
      }
      if (!walletRes.data || Number(walletRes.data.balance) <= 0) {
        return sendJson(res, 402, {
          ok: false,
          error: 'Insufficient wallet balance. Please add funds to your wallet before deploying a GPU.',
        })
      }

      const id = crypto.randomUUID()
      const now = new Date().toISOString()
      const newRecord = {
        id,
        user_id: claims.sub,
        organization_id: context.profile.organization_id || null,
        name,
        model_name: modelName,
        gpu_model: gpuModel,
        region,
        status: 'provisioning',
        hourly_rate: hourlyRate,
        currency,
        endpoint_url: `https://${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}.endpoints.inferxe.com/v1`,
        started_at: now,
        created_at: now,
        updated_at: now,
      }

      const result = await supabase
        .from('deployments')
        .insert(newRecord)
        .select(WORKSPACE_SELECTS.deployments)
        .single()

      if (result.error) throw result.error

      // Safe side-effect notification for deployment initiation
      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'GPU Deployment Started',
        message: `Your ${gpuModel} deployment (${name}) has been initiated in ${region}.`,
        notificationType: 'GPU_DEPLOYMENT',
        relatedEntityId: id,
        metadata: {
          deployment_id: id,
          status: 'provisioning',
          gpu_model: gpuModel,
          model_name: modelName,
          region,
        },
      })

      return sendJson(res, 201, { ok: true, deployment: result.data })
    }

    if (path.startsWith('/api/customer/deployments/') && req.method === 'PATCH') {
      const deploymentId = decodeURIComponent(path.slice('/api/customer/deployments/'.length))
      const body = await readCustomerJsonBody(req)
      const allowedStatuses = ['running', 'stopped', 'provisioning', 'terminated', 'failed']
      const updateData = { updated_at: new Date().toISOString() }

      // Look up existing deployment to enforce ownership and detect genuine status changes
      const existing = await supabase
        .from('deployments')
        .select('id, user_id, status, name, gpu_model, region, provider_id')
        .eq('id', deploymentId)
        .eq('user_id', claims.sub)
        .maybeSingle()

      if (existing.error) throw existing.error
      if (!existing.data) return sendJson(res, 404, { ok: false, error: 'Deployment was not found.' })
      // A provider-backed GPU changes state only through the provider (POST /api/v1/gpu/deployments/{id}/stop,
      // /resume, DELETE): writing the status here would let the database and the provider disagree.
      if (existing.data.provider_id && body.status !== undefined) {
        return sendJson(res, 409, { ok: false, error: 'Use Stop, Resume or Terminate for this GPU deployment; its status comes from the provider.' })
      }

      const currentStatus = existing.data.status ? String(existing.data.status).toLowerCase().trim() : ''
      let nextStatus = null
      let statusChanged = false

      if (body.status !== undefined) {
        nextStatus = String(body.status).toLowerCase().trim()
        if (!allowedStatuses.includes(nextStatus)) {
          return sendJson(res, 400, { ok: false, error: `Invalid status. Must be one of: ${allowedStatuses.join(', ')}` })
        }
        updateData.status = nextStatus
        if (nextStatus === 'running') {
          updateData.started_at = new Date().toISOString()
          updateData.stopped_at = null // a new run: the previous run's stop time no longer applies
        } else if (nextStatus === 'stopped' || nextStatus === 'terminated') {
          updateData.stopped_at = new Date().toISOString()
        }
        if (currentStatus !== nextStatus) {
          statusChanged = true
        }
      }

      if (typeof body.name === 'string' && body.name.trim()) {
        updateData.name = body.name.trim().slice(0, 100)
      }

      const result = await supabase
        .from('deployments')
        .update(updateData)
        .eq('id', deploymentId)
        .eq('user_id', claims.sub)
        .select(WORKSPACE_SELECTS.deployments)
        .maybeSingle()

      if (result.error) throw result.error
      if (!result.data) return sendJson(res, 404, { ok: false, error: 'Deployment was not found.' })

      // Create notification only when status genuinely changed (prevent duplicates)
      if (statusChanged && nextStatus) {
        const depName = existing.data.name || result.data.name || deploymentId
        const gpuName = existing.data.gpu_model || result.data.gpu_model || 'GPU'
        const regionName = existing.data.region || result.data.region || 'cloud facility'

        let notifTitle = `GPU Deployment ${nextStatus.charAt(0).toUpperCase() + nextStatus.slice(1)}`
        let notifMessage = `Your ${gpuName} deployment (${depName}) is now ${nextStatus}.`

        if (nextStatus === 'running') {
          notifTitle = 'GPU Deployment Running'
          notifMessage = `Your ${gpuName} deployment (${depName}) is now live and serving requests in ${regionName}.`
        } else if (nextStatus === 'stopped') {
          notifTitle = 'GPU Deployment Paused'
          notifMessage = `Your ${gpuName} deployment (${depName}) has been stopped.`
        } else if (nextStatus === 'terminated') {
          notifTitle = 'GPU Deployment Terminated'
          notifMessage = `Your ${gpuName} compute instance (${depName}) has been terminated and resources released.`
        } else if (nextStatus === 'provisioning') {
          notifTitle = 'GPU Deployment Started'
          notifMessage = `Your ${gpuName} deployment (${depName}) is provisioning.`
        } else if (nextStatus === 'failed') {
          notifTitle = 'GPU Deployment Failed'
          notifMessage = `Your ${gpuName} deployment (${depName}) encountered an error and failed.`
        }

        await insertCustomerNotificationSafe(supabase, {
          userId: claims.sub,
          title: notifTitle,
          message: notifMessage,
          notificationType: nextStatus === 'failed' ? 'GPU_DEPLOYMENT_FAILED' : 'GPU_DEPLOYMENT',
          relatedEntityId: deploymentId,
          metadata: {
            deployment_id: deploymentId,
            previous_status: currentStatus,
            status: nextStatus,
          },
        })
      }

      return sendJson(res, 200, { ok: true, deployment: result.data })
    }

    if (path.startsWith('/api/customer/deployments/') && req.method === 'DELETE') {
      const deploymentId = decodeURIComponent(path.slice('/api/customer/deployments/'.length))

      const existing = await supabase
        .from('deployments')
        .select('id, user_id, status, name, gpu_model, provider_id')
        .eq('id', deploymentId)
        .eq('user_id', claims.sub)
        .maybeSingle()

      if (existing.error) throw existing.error
      if (!existing.data) return sendJson(res, 404, { ok: false, error: 'Deployment was not found.' })
      // Deleting the row would leave a provider GPU running (and billing) with no record: terminate it instead.
      if (existing.data.provider_id) {
        return sendJson(res, 409, { ok: false, error: 'Terminate this GPU deployment instead; its record is kept for usage history.' })
      }

      const result = await supabase
        .from('deployments')
        .delete()
        .eq('id', deploymentId)
        .eq('user_id', claims.sub)
        .select('id')
        .maybeSingle()

      if (result.error) throw result.error
      if (!result.data) return sendJson(res, 404, { ok: false, error: 'Deployment was not found.' })

      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'GPU Deployment Terminated',
        message: `Your ${existing.data.gpu_model || 'GPU'} compute instance (${existing.data.name || deploymentId}) has been deleted and resources released.`,
        notificationType: 'GPU_DEPLOYMENT',
        relatedEntityId: deploymentId,
        metadata: {
          deployment_id: deploymentId,
          previous_status: existing.data.status,
          status: 'terminated',
        },
      })

      return sendJson(res, 200, { ok: true, id: result.data.id })
    }

    // GPU time is bought through the deployment service (Deployments page: server quote, wallet hold, settlement), which
    // creates and settles the order itself. The old checkout here priced and charged orders separately; it is retired so
    // there is one price, one coupon check and one lifecycle. Existing orders stay readable and cancellable below.
    if ((path === '/api/customer/orders' || path === '/api/customer/orders/quote') && req.method === 'POST') {
      return sendJson(res, 410, { ok: false, code: 'gpu_checkout_retired', error: GPU_CHECKOUT_RETIRED_MESSAGE })
    }

    if (path.startsWith('/api/customer/orders/') && req.method === 'PATCH') {
      const orderId = decodeURIComponent(path.slice('/api/customer/orders/'.length))
      const body = await readCustomerJsonBody(req)
      const allowedStatuses = ['running', 'completed', 'cancelled', 'archived']
      const updateData = { updated_at: new Date().toISOString() }
      const current = await supabase.from('orders').select('status, details, deployment_id').eq('id', orderId).eq('user_id', claims.sub).maybeSingle()
      if (current.error) throw current.error
      if (!current.data) return sendJson(res, 404, { ok: false, error: 'Order was not found.' })

      let stored = current.data.details
      if (typeof stored === 'string') {
        try { stored = JSON.parse(stored) } catch { stored = {} }
      }
      stored = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}

      if (body.status !== undefined) {
        const nextStatus = String(body.status).toLowerCase().trim()
        if (!allowedStatuses.includes(nextStatus)) {
          return sendJson(res, 400, { ok: false, error: `Invalid status. Must be one of: ${allowedStatuses.join(', ')}` })
        }
        // The deployment service owns a linked order's status (running, completed when settled, cancelled when released):
        // the customer may only archive a finished one or restore it to the status it finished with.
        if (current.data.deployment_id) {
          const finishedAs = current.data.status === 'archived'
            ? (stored.cancelled_at || stored.release_reason ? 'cancelled' : 'completed')
            : current.data.status
          const allowed = nextStatus === 'archived'
            ? ['completed', 'cancelled', 'failed', 'archived'].includes(current.data.status)
            : current.data.status === 'archived' && nextStatus === finishedAs
          if (!allowed) {
            return sendJson(res, 409, { ok: false, code: 'deployment_managed', error: DEPLOYMENT_MANAGED_MESSAGE })
          }
        }
        if (current.data.status === 'completed' && ['running', 'cancelled'].includes(nextStatus)) {
          return sendJson(res, 409, { ok: false, code: 'order_completed', error: 'A completed order cannot be reopened or cancelled.' })
        }
        // An order whose payment was never confirmed cannot be made active by the customer.
        if (['pending', 'failed'].includes(current.data.status) && ['running', 'completed'].includes(nextStatus)) {
          return sendJson(res, 409, { ok: false, error: 'This order was not paid, so it cannot be activated.' })
        }
        // A cancelled (possibly refunded) order stays cancelled; it can only be archived.
        if ((current.data.status === 'cancelled' || stored.cancelled_at) && ['running', 'completed'].includes(nextStatus)) {
          return sendJson(res, 409, { ok: false, error: 'A cancelled order cannot be reactivated.' })
        }
        updateData.status = nextStatus
      }

      // Wallet orders are cancelled by the wallet service: it refunds the charge in the same transaction when the
      // reservation has not started yet (approved policy: full refund, GST included, key order:<id>:refund).
      let refund = null
      // An archived cancelled order being restored (stored.cancelled_at) is a status change only: no second wallet call.
      if (updateData.status === 'cancelled' && current.data.status !== 'cancelled' && !stored.cancelled_at && stored.payment_method === 'wallet') {
        const cancelled = await cancelOrderViaWallet({ userId: claims.sub, orderId })
        if (cancelled.outcome === 'not_found') return sendJson(res, 404, { ok: false, error: cancelled.error })
        if (cancelled.outcome === 'conflict') return sendJson(res, 409, { ok: false, code: cancelled.code, error: cancelled.error })
        if (cancelled.outcome !== 'done') return sendJson(res, 503, { ok: false, error: cancelled.error })
        const r = cancelled.result
        refund = {
          refunded: Boolean(r.refunded),
          amount: Number(r.refund_amount) || 0,
          transaction_id: r.refund_transaction_id || null,
          reason: r.reason || null,
        }
        delete updateData.status // already cancelled, with its refund record, by the wallet service
        const reread = await supabase.from('orders').select('details').eq('id', orderId).eq('user_id', claims.sub).maybeSingle()
        if (reread.error) throw reread.error
        stored = reread.data?.details
        if (typeof stored === 'string') {
          try { stored = JSON.parse(stored) } catch { stored = {} }
        }
        stored = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
      }

      if (updateData.status === 'cancelled' && !stored.cancelled_at) {
        // Recorded for every cancellation, so an archived cancelled order can never be restored as completed.
        stored = { ...stored, cancelled_at: updateData.updated_at, refund_status: stored.refund_status || 'no_wallet_charge' }
        updateData.details = stored
      }

      if (typeof body.details === 'object' && body.details && !Array.isArray(body.details)) {
        // Only descriptive fields can change; the server's price and payment record is kept as stored.
        const clientDetails = pickOrderClientDetails(body.details)
        updateData.details = { ...stored, ...clientDetails }
      }

      const result = await supabase
        .from('orders')
        .update(updateData)
        .eq('id', orderId)
        .eq('user_id', claims.sub)
        .select(WORKSPACE_SELECTS.orders)
        .maybeSingle()

      if (result.error) throw result.error
      if (!result.data) return sendJson(res, 404, { ok: false, error: 'Order was not found.' })
      return sendJson(res, 200, refund ? { ok: true, order: result.data, refund } : { ok: true, order: result.data })
    }

    if (path === '/api/customer/ssh-keys' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      const publicKey = typeof body.public_key === 'string' ? body.public_key.trim() : ''
      const fingerprint = calculateSshFingerprint(publicKey)
      if (!name || name.length > 100 || !fingerprint) {
        return sendJson(res, 400, { ok: false, error: 'Provide a key name and a valid supported SSH public key.' })
      }
      const result = await supabase
        .from('ssh_public_keys')
        .insert({ user_id: claims.sub, name, public_key: publicKey, fingerprint })
        .select(WORKSPACE_SELECTS.ssh_public_keys)
        .single()
      if (result.error?.code === '23505') {
        return sendJson(res, 409, { ok: false, error: 'This SSH public key has already been added.' })
      }
      if (result.error) throw result.error

      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'SSH Key Added',
        message: `SSH public key "${name}" (${fingerprint.slice(0, 16)}…) was added to your account.`,
        notificationType: 'SECURITY_KEY',
        relatedEntityId: result.data.id,
        metadata: {
          portal: 'gpu',
          credential_type: 'ssh_key',
          ssh_key_id: result.data.id,
          name,
          fingerprint,
          action: 'added',
        },
      })

      return sendJson(res, 201, { ok: true, ssh_key: result.data })
    }

    if (path.startsWith('/api/customer/ssh-keys/') && req.method === 'DELETE') {
      const keyId = decodeURIComponent(path.slice('/api/customer/ssh-keys/'.length))

      const existingKey = await supabase
        .from('ssh_public_keys')
        .select('id, name')
        .eq('id', keyId)
        .eq('user_id', claims.sub)
        .maybeSingle()

      const result = await supabase
        .from('ssh_public_keys')
        .delete()
        .eq('id', keyId)
        .eq('user_id', claims.sub)
      if (result.error) throw result.error

      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'SSH Key Deleted',
        message: `SSH public key "${existingKey?.data?.name || keyId}" was removed from your account.`,
        notificationType: 'SECURITY_KEY',
        relatedEntityId: keyId,
        metadata: {
          portal: 'gpu',
          credential_type: 'ssh_key',
          ssh_key_id: keyId,
          name: existingKey?.data?.name,
          action: 'deleted',
        },
      })

      return sendJson(res, 200, { ok: true })
    }

    if (path === '/api/customer/api-keys' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name || name.length > 100) {
        return sendJson(res, 400, { ok: false, error: 'API key name must be between 1 and 100 characters.' })
      }
      const secret = `ix_live_${crypto.randomBytes(32).toString('base64url')}`
      const result = await supabase
        .from('api_keys')
        .insert({
          user_id: claims.sub,
          organization_id: context.profile.organization_id,
          name,
          key_prefix: secret.slice(0, 15),
          secret_hash: hashApiKeySecret(secret),
        })
        .select(WORKSPACE_SELECTS.api_keys)
        .single()
      if (result.error) throw result.error

      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'API Key Created',
        message: `Your new API key "${name}" (${secret.slice(0, 15)}) was successfully created.`,
        notificationType: 'SECURITY_KEY',
        relatedEntityId: result.data.id,
        metadata: {
          portal: 'llm',
          credential_type: 'llm_api_key',
          key_id: result.data.id,
          name,
          action: 'created',
        },
      })

      return sendJson(res, 201, { ok: true, api_key: result.data, secret })
    }

    if (path.startsWith('/api/customer/api-keys/') && path.endsWith('/revoke') && req.method === 'POST') {
      const keyId = decodeURIComponent(path.slice('/api/customer/api-keys/'.length, -'/revoke'.length))
      const result = await supabase
        .from('api_keys')
        .update({ status: 'revoked', revoked_at: new Date().toISOString() })
        .eq('id', keyId)
        .eq('user_id', claims.sub)
        .select(WORKSPACE_SELECTS.api_keys)
        .maybeSingle()
      if (result.error) throw result.error
      if (!result.data) return sendJson(res, 404, { ok: false, error: 'API key was not found.' })

      await insertCustomerNotificationSafe(supabase, {
        userId: claims.sub,
        title: 'API Key Revoked',
        message: `API key "${result.data.name || keyId}" was permanently revoked.`,
        notificationType: 'SECURITY_KEY',
        relatedEntityId: keyId,
        metadata: {
          portal: 'llm',
          credential_type: 'llm_api_key',
          key_id: keyId,
          name: result.data.name,
          action: 'revoked',
        },
      })

      return sendJson(res, 200, { ok: true, api_key: result.data })
    }

    if ((path.startsWith('/api/notifications') || path.startsWith('/api/customer/notifications')) && !deps.supabase && !isTestRun()) {
      const authHeader = req.headers.authorization || ''
      const baseUrl = getNotificationsServiceBaseUrl()
      const urlObj = new URL(req.url || '/', 'http://localhost')
      let targetPath = path.startsWith('/api/customer/notifications')
        ? `/api/notifications${path.slice('/api/customer/notifications'.length)}`
        : path
      let targetMethod = req.method

      if (
        path.startsWith('/api/customer/notifications/') &&
        path !== '/api/customer/notifications/unread-count' &&
        path !== '/api/customer/notifications/read-all' &&
        req.method === 'PATCH'
      ) {
        const notificationId = decodeURIComponent(path.slice('/api/customer/notifications/'.length))
        targetPath = `/api/notifications/${encodeURIComponent(notificationId)}/read`
      }

      const upstreamUrl = `${baseUrl}${targetPath}${urlObj.search}`
      const upstreamRes = await fetch(upstreamUrl, {
        method: targetMethod,
        headers: authHeader ? { Authorization: authHeader } : {},
        signal: AbortSignal.timeout(8000),
      })
      const upstreamBody = await upstreamRes.json().catch(() => ({}))
      if (targetMethod === 'PATCH' && targetPath.endsWith('/read') && path.startsWith('/api/customer/notifications/')) {
        if (!upstreamRes.ok) return sendJson(res, upstreamRes.status, upstreamBody)
        return sendJson(res, 200, {
          ok: true,
          notification: {
            id: decodeURIComponent(path.slice('/api/customer/notifications/'.length)),
            is_read: true,
            ...(upstreamBody && typeof upstreamBody === 'object' ? upstreamBody : {}),
          },
        })
      }
      return sendJson(res, upstreamRes.status, upstreamBody)
    }

    if ((path === '/api/notifications' || path === '/api/customer/notifications') && req.method === 'GET') {
      const urlObj = new URL(req.url || '', 'http://localhost')
      const unreadOnly = urlObj.searchParams.get('unread_only') === 'true'
      const limit = Math.min(Math.max(parseInt(urlObj.searchParams.get('limit') || '50', 10), 1), 200)
      const offset = Math.max(parseInt(urlObj.searchParams.get('offset') || '0', 10), 0)

      let query = supabase
        .from('notifications')
        .select('*', { count: 'exact' })
        .eq('user_id', claims.sub)

      if (unreadOnly) {
        query = query.eq('is_read', false)
      }

      query = query
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1)

      const result = await query
      if (result.error) throw result.error

      const unreadResult = await supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', claims.sub)
        .eq('is_read', false)

      const total = result.count ?? (result.data ? result.data.length : 0)
      const unreadCount = unreadResult.count ?? 0

      return sendJson(res, 200, {
        total,
        unread_count: unreadCount,
        items: result.data || [],
      })
    }

    if ((path === '/api/notifications/unread-count' || path === '/api/customer/notifications/unread-count') && req.method === 'GET') {
      const unreadResult = await supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', claims.sub)
        .eq('is_read', false)

      return sendJson(res, 200, {
        unread_count: unreadResult.count ?? 0,
      })
    }

    if ((path === '/api/notifications/read-all' || path === '/api/customer/notifications/read-all') && req.method === 'PATCH') {
      const now = new Date().toISOString()
      const result = await supabase
        .from('notifications')
        .update({ is_read: true, read_at: now })
        .eq('user_id', claims.sub)
        .eq('is_read', false)
        .select('id')

      if (result.error) throw result.error
      const updatedCount = result.data ? result.data.length : 0
      return sendJson(res, 200, { status: 'success', updated_count: updatedCount })
    }

    if ((path.startsWith('/api/notifications/') && path.endsWith('/read') && req.method === 'PATCH') ||
        (path.startsWith('/api/customer/notifications/') && req.method === 'PATCH')) {
      let notificationId
      let isRead = true
      if (path.endsWith('/read')) {
        notificationId = decodeURIComponent(path.slice('/api/notifications/'.length, -'/read'.length))
      } else {
        notificationId = decodeURIComponent(path.slice('/api/customer/notifications/'.length))
        const body = await readCustomerJsonBody(req)
        if (typeof body.is_read === 'boolean') {
          isRead = body.is_read
        }
      }

      const result = await supabase
        .from('notifications')
        .update({
          is_read: isRead,
          read_at: isRead ? new Date().toISOString() : null,
        })
        .eq('id', notificationId)
        .eq('user_id', claims.sub)
        .select(WORKSPACE_SELECTS.notifications)
        .maybeSingle()

      if (result.error) throw result.error
      if (!result.data) return sendJson(res, 404, { ok: false, error: 'Notification was not found.' })
      return sendJson(res, 200, { ok: true, notification: result.data })
    }

    if ((path.startsWith('/api/notifications/') || path.startsWith('/api/customer/notifications/')) && req.method === 'DELETE') {
      const prefix = path.startsWith('/api/notifications/') ? '/api/notifications/' : '/api/customer/notifications/'
      const notificationId = decodeURIComponent(path.slice(prefix.length))

      const result = await supabase
        .from('notifications')
        .delete()
        .eq('id', notificationId)
        .eq('user_id', claims.sub)
        .select('id')
        .maybeSingle()

      if (result.error) throw result.error
      if (!result.data) return sendJson(res, 404, { ok: false, error: 'Notification was not found.' })
      return sendJson(res, 200, { ok: true, deleted: true, id: notificationId })
    }

    if (path === '/api/customer/storage/files' && req.method === 'GET') {
      const urlObj = new URL(req.url || '', 'http://localhost')
      const rawFolder = urlObj.searchParams.get('folder') || '/'
      const search = (urlObj.searchParams.get('search') || '').trim()
      const folder = sanitizeFolderPath(rawFolder)
      if (folder === null) {
        return sendJson(res, 400, { ok: false, error: 'Invalid folder path.' })
      }

      let query = supabase
        .from('customer_workspace_files')
        .select(WORKSPACE_SELECTS.customer_workspace_files)
        .eq('user_id', claims.sub)

      if (search) {
        query = query.ilike('name', `%${search}%`)
      } else {
        query = query.eq('folder_path', folder)
      }

      query = query.order('is_folder', { ascending: false }).order('name', { ascending: true })

      const [itemsResult, usage] = await Promise.all([
        query,
        calculateCustomerStorageUsage(supabase, claims.sub),
      ])

      if (itemsResult.error) throw itemsResult.error

      return sendJson(res, 200, {
        ok: true,
        items: itemsResult.data || [],
        folder,
        usage,
      })
    }

    if (path === '/api/customer/storage/folders' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const folderPath = sanitizeFolderPath(body.folder_path || '/')
      const name = sanitizeStorageFileName(body.name)

      if (folderPath === null || !name) {
        return sendJson(res, 400, { ok: false, error: 'Valid folder path and name are required.' })
      }

      const fullPath = folderPath === '/' ? `/${name}` : `${folderPath}/${name}`

      const existing = await supabase
        .from('customer_workspace_files')
        .select('id')
        .eq('user_id', claims.sub)
        .eq('folder_path', folderPath)
        .eq('name', name)
        .maybeSingle()

      if (existing.error) throw existing.error
      if (existing.data) {
        return sendJson(res, 409, { ok: false, error: 'An item with this name already exists in this folder.' })
      }

      const insertResult = await supabase
        .from('customer_workspace_files')
        .insert({
          user_id: claims.sub,
          name,
          path: fullPath,
          folder_path: folderPath,
          is_folder: true,
          size_bytes: 0,
          mime_type: 'inode/directory',
          storage_bucket: 'workspace-files',
          storage_path: null,
        })
        .select(WORKSPACE_SELECTS.customer_workspace_files)
        .single()

      if (insertResult.error) throw insertResult.error
      return sendJson(res, 201, { ok: true, item: insertResult.data })
    }

    if (path === '/api/customer/storage/upload' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const folderPath = sanitizeFolderPath(body.folder_path || '/')
      const name = sanitizeStorageFileName(body.name)
      const mimeType = parseMimeType(body.mime_type)

      if (folderPath === null || !name) {
        return sendJson(res, 400, { ok: false, error: 'Valid folder path and file name are required.' })
      }
      if (!mimeType) return sendJson(res, 400, { ok: false, error: MIME_TYPE_ERROR })

      let buffer
      if (typeof body.content_base64 === 'string') {
        buffer = Buffer.from(body.content_base64, 'base64')
      } else if (typeof body.content === 'string') {
        buffer = Buffer.from(body.content, 'utf8')
      } else {
        return sendJson(res, 400, { ok: false, error: 'File content must be provided in content or content_base64.' })
      }

      const maxUpload = maxSingleUploadBytes()
      if (buffer.length > maxUpload) {
        return sendJson(res, 400, { ok: false, error: uploadLimitError(maxUpload) })
      }

      return await withCustomerStorageLock(claims.sub, async () => {
      const fullPath = folderPath === '/' ? `/${name}` : `${folderPath}/${name}`
      const storagePath = `${claims.sub}${fullPath}`
      // Run current usage calculation and replacement lookup concurrently to save a DB round-trip.
      const [usage, replaced] = await Promise.all([
        calculateCustomerStorageUsage(supabase, claims.sub),
        supabase
          .from('customer_workspace_files')
          .select('size_bytes')
          .eq('user_id', claims.sub)
          .eq('folder_path', folderPath)
          .eq('name', name)
          .eq('is_folder', false)
          .maybeSingle(),
      ])
      if (replaced.error) throw replaced.error
      const isReplacement = Boolean(replaced.data)
      const replacedBytes = Math.max(0, Number(replaced.data?.size_bytes) || 0)
      if (usage.used_bytes - replacedBytes + buffer.length > usage.total_bytes) {
        return sendJson(res, 400, { ok: false, error: 'Storage quota exceeded. Your current quota is 10 GB.' })
      }

      const storage = supabase.storage.from('workspace-files')
      let uploadRes = await storage.upload(storagePath, buffer, {
        contentType: mimeType,
        upsert: true,
      })
      if (
        uploadRes.error &&
        (String(uploadRes.error.statusCode || uploadRes.error.status || '') === '404' ||
          /not found|bucket/i.test(String(uploadRes.error.message || '')))
      ) {
        const bucketRes = await supabase.storage.createBucket('workspace-files', { public: false })
        if (bucketRes?.error && !/already exists/i.test(String(bucketRes.error.message || ''))) {
          console.error('[supabase-api] createBucket(workspace-files) failed:', bucketRes.error)
        }
        uploadRes = await storage.upload(storagePath, buffer, {
          contentType: mimeType,
          upsert: true,
        })
      }
      if (uploadRes.error) {
        console.error('[supabase-api] storage.upload failed:', uploadRes.error)
        throw uploadRes.error
      }

      const upsertRes = await upsertWorkspaceFile(supabase, {
        user_id: claims.sub,
        name,
        path: fullPath,
        folder_path: folderPath,
        is_folder: false,
        size_bytes: buffer.length,
        mime_type: mimeType,
        storage_bucket: 'workspace-files',
        storage_path: storagePath,
        updated_at: new Date().toISOString(),
      })

      if (upsertRes.error) {
        // A new object with no row would be invisible to the customer but still count against their quota.
        if (!replaced.data) {
          await storage.remove([storagePath]).catch(() => {})
        }
        throw upsertRes.error
      }

      const nextUsed = Math.max(0, usage.used_bytes - replacedBytes + buffer.length)
      const nextFiles = isReplacement ? usage.total_files : usage.total_files + 1
      const nextUsage = {
        used_bytes: nextUsed,
        total_bytes: usage.total_bytes,
        available_bytes: Math.max(0, usage.total_bytes - nextUsed),
        total_files: nextFiles,
        quota_percent: usage.total_bytes > 0
          ? Math.min(100, Math.round((nextUsed / usage.total_bytes) * 10000) / 100)
          : 0,
      }
      return sendJson(res, 201, {
        ok: true,
        item: upsertRes.data,
        usage: nextUsage,
      })
      })
    }

    if (path === '/api/customer/storage/register-file' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const folderPath = sanitizeFolderPath(body.folder_path || '/')
      const name = sanitizeStorageFileName(body.name)
      const mimeType = parseMimeType(body.mime_type)
      const storagePath = typeof body.storage_path === 'string' ? body.storage_path.trim() : ''

      if (folderPath === null || !name || !storagePath) {
        return sendJson(res, 400, { ok: false, error: 'Folder path, name, and storage path are required.' })
      }

      if (!validateStoragePath(storagePath, claims.sub)) {
        return sendJson(res, 403, { ok: false, error: 'Unauthorized storage path.' })
      }

      return await withCustomerStorageLock(claims.sub, async () => {
      // Fetch measured object size and trusted storage quota usage concurrently to remove 1 sequential RTT.
      const storage = supabase.storage.from('workspace-files')
      const [info, usedResult] = await Promise.all([
        storage.info(storagePath),
        tryTrustedStorageUsedBytes(supabase, claims.sub),
      ])
      if (info.error || !info.data) {
        return sendJson(res, 404, { ok: false, error: 'The uploaded file was not found in storage.' })
      }
      const sizeBytes = Number(info.data.size)
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
        return sendJson(res, 503, { ok: false, error: 'Storage usage cannot be verified right now. Please try again later.' })
      }
      // An object a row already references (a re-upload replaced a registered file) is never deleted: the row
      // would point at nothing. If the lookup fails we cannot tell, so the object is kept (an orphan beats data loss).
      const registered = async () => {
        const row = await supabase.from('customer_workspace_files').select('id')
          .eq('user_id', claims.sub).eq('storage_path', storagePath).maybeSingle()
        return Boolean(row.error || row.data)
      }
      const removeIfUnregistered = async () => {
        if (!(await registered())) await storage.remove([storagePath]).catch(() => {})
      }
      const discard = async (status, error) => {
        await removeIfUnregistered()
        return sendJson(res, status, { ok: false, error })
      }
      if (!mimeType) return discard(400, MIME_TYPE_ERROR)
      const maxUpload = maxSingleUploadBytes()
      if (sizeBytes > maxUpload) {
        return discard(413, uploadLimitError(maxUpload))
      }
      if (usedResult.error || usedResult.used === null) {
        return sendJson(res, 503, { ok: false, error: 'Storage usage cannot be verified right now. Please try again later.' })
      }
      // Measured from storage, so it already includes this object and anything uploaded but never registered.
      if (usedResult.used > DEFAULT_STORAGE_QUOTA_BYTES) {
        return discard(400, 'Storage quota exceeded. Your current quota is 10 GB.')
      }

      const fullPath = folderPath === '/' ? `/${name}` : `${folderPath}/${name}`

      const upsertRes = await upsertWorkspaceFile(supabase, {
        user_id: claims.sub,
        name,
        path: fullPath,
        folder_path: folderPath,
        is_folder: false,
        size_bytes: sizeBytes,
        mime_type: mimeType,
        storage_bucket: 'workspace-files',
        storage_path: storagePath,
        updated_at: new Date().toISOString(),
      })

      if (upsertRes.error) {
        // Retries are exhausted: an unregistered object would be invisible to the customer yet count against the quota.
        // The client uploads again and re-registers (both steps are idempotent).
        await removeIfUnregistered()
        throw upsertRes.error
      }
      return sendJson(res, 201, { ok: true, item: upsertRes.data })
      })
    }

    if (path.startsWith('/api/customer/storage/files/') && path.endsWith('/download') && req.method === 'GET') {
      const fileId = decodeURIComponent(path.slice('/api/customer/storage/files/'.length, -'/download'.length))
      if (!fileId) return sendJson(res, 400, { ok: false, error: 'File ID is required.' })

      const fileResult = await supabase
        .from('customer_workspace_files')
        .select(WORKSPACE_SELECTS.customer_workspace_files)
        .eq('id', fileId)
        .eq('user_id', claims.sub)
        .maybeSingle()

      if (fileResult.error) throw fileResult.error
      if (!fileResult.data) {
        return sendJson(res, 404, { ok: false, error: 'File was not found or access is denied.' })
      }

      const file = fileResult.data
      if (file.is_folder) {
        return sendJson(res, 400, { ok: false, error: 'Folders cannot be downloaded directly.' })
      }

      const storage = supabase.storage.from(file.storage_bucket || 'workspace-files')
      const signedRes = await storage.createSignedUrl(file.storage_path, 300, {
        download: file.name,
      })

      if (signedRes.error) throw signedRes.error

      return sendJson(res, 200, {
        ok: true,
        download_url: signedRes.data.signedUrl,
        name: file.name,
        size_bytes: file.size_bytes,
        mime_type: file.mime_type,
      })
    }

    if (path.startsWith('/api/customer/storage/files/') && req.method === 'DELETE') {
      const fileId = decodeURIComponent(path.slice('/api/customer/storage/files/'.length))
      if (!fileId) return sendJson(res, 400, { ok: false, error: 'File ID is required.' })

      const itemResult = await supabase
        .from('customer_workspace_files')
        .select(WORKSPACE_SELECTS.customer_workspace_files)
        .eq('id', fileId)
        .eq('user_id', claims.sub)
        .maybeSingle()

      if (itemResult.error) throw itemResult.error
      if (!itemResult.data) {
        return sendJson(res, 404, { ok: false, error: 'Item was not found or access is denied.' })
      }

      const item = itemResult.data
      const storage = supabase.storage.from(item.storage_bucket || 'workspace-files')

      if (item.is_folder) {
        // Collect descendants
        // Matched here, not in a PostgREST filter: a folder name can contain `_`/`%` (LIKE wildcards: deleting "a_b"
        // also deleted "axb/") or `,` (an extra filter clause).
        const descendantsResult = await supabase
          .from('customer_workspace_files')
          .select('id, path, storage_path, is_folder')
          .eq('user_id', claims.sub)

        if (descendantsResult.error) throw descendantsResult.error
        const allItems = (descendantsResult.data || []).filter(
          (i) => typeof i.path === 'string' && (i.path === item.path || i.path.startsWith(`${item.path}/`)),
        )
        const storagePathsToDelete = allItems
          .filter((i) => !i.is_folder && i.storage_path)
          .map((i) => i.storage_path)

        if (storagePathsToDelete.length > 0) {
          try {
            await storage.remove(storagePathsToDelete)
          } catch (err) {
            console.warn('[customer-storage] Storage deletion warning:', err.message)
          }
        }

        const idsToDelete = [item.id, ...allItems.map((i) => i.id)]
        const deleteRows = await supabase
          .from('customer_workspace_files')
          .delete()
          .in('id', idsToDelete)
          .eq('user_id', claims.sub)

        if (deleteRows.error) throw deleteRows.error

        return sendJson(res, 200, {
          ok: true,
          deleted: true,
          id: fileId,
          count: idsToDelete.length,
        })
      } else {
        if (item.storage_path) {
          try {
            await storage.remove([item.storage_path])
          } catch (err) {
            console.warn('[customer-storage] Storage file deletion warning:', err.message)
          }
        }

        const deleteRow = await supabase
          .from('customer_workspace_files')
          .delete()
          .eq('id', fileId)
          .eq('user_id', claims.sub)

        if (deleteRow.error) throw deleteRow.error

        return sendJson(res, 200, { ok: true, deleted: true, id: fileId })
      }
    }

    if (path === '/api/customer/storage/signed-url' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const { bucket, action } = body
      let objectPath = body.path
      if (action === 'upload' && bucket === 'workspace-files' && objectPath === undefined) {
        // Workspace uploads name the file; the server places it under the caller's own prefix, exactly where
        // /api/customer/storage/upload would, and returns that path for register-file.
        const folderPath = sanitizeFolderPath(body.folder_path || '/')
        const name = sanitizeStorageFileName(body.name)
        objectPath = folderPath !== null && name ? `${claims.sub}${folderPath === '/' ? '' : folderPath}/${name}` : ''
      }
      if (
        typeof bucket !== 'string' ||
        !STORAGE_BUCKETS.has(bucket) ||
        !validateStoragePath(objectPath, claims.sub) ||
        !['upload', 'download'].includes(action)
      ) {
        return sendJson(res, 400, { ok: false, error: 'Invalid or unauthorized storage request.' })
      }

      if (action === 'upload') {
        // A signed upload URL cannot carry a size limit (Storage enforces only the bucket's file_size_limit, set by
        // migration 016), so the declared size is checked here and the quota against Storage's own usage figure.
        const declared = Number(body.size_bytes)
        if (!Number.isSafeInteger(declared) || declared <= 0) {
          return sendJson(res, 400, { ok: false, error: 'size_bytes (the file size in bytes) is required for uploads.' })
        }
        const maxUpload = maxSingleUploadBytes()
        if (declared > maxUpload) {
          return sendJson(res, 413, { ok: false, error: uploadLimitError(maxUpload) })
        }
        if ((await trustedStorageUsedBytes(supabase, claims.sub)) + declared > DEFAULT_STORAGE_QUOTA_BYTES) {
          return sendJson(res, 400, { ok: false, error: 'Storage quota exceeded. Your current quota is 10 GB.' })
        }
      }

      const storage = supabase.storage.from(bucket)
      const result = action === 'upload'
        ? await storage.createSignedUploadUrl(objectPath, { upsert: true }) // re-uploading replaces, as direct uploads do
        : await storage.createSignedUrl(objectPath, 60)
      if (result.error) throw result.error
      return sendJson(res, 200, {
        ok: true,
        signed_url: result.data.signedUrl,
        token: result.data.token || null,
        path: result.data.path,
      })
    }

    return sendJson(res, 404, { ok: false, error: 'Customer API route not found.' })
  } catch (error) {
    console.error('[supabase-api] Customer operation failed:', error.message)
    return sendJson(res, error.statusCode || 503, {
      ok: false,
      ...(error.statusCode && error.code ? { code: error.code } : {}),
      error: error.statusCode ? error.message : 'The requested customer data is currently unavailable.',
    })
  }
}

async function handleAdminApi(req, res, path, deps = {}) {
  const isProviderRoute = path === '/api/admin/providers' || path.startsWith('/api/admin/providers/')
  // GPU capacity overrides (048) follow the provider routes' rule: read admin/superadmin, change superadmin only.
  const isCapacityRoute = path === '/api/admin/capacity-overrides' || path.startsWith('/api/admin/capacity-overrides/')
  const isConsoleRoute = path.startsWith('/api/admin/data/console/')
  const isEarningsRoute = path === '/api/admin/data/earnings' || path.startsWith('/api/admin/data/earnings/')
  let admin
  try {
    if (isEarningsRoute) {
      // Anyone who may see invoices may see earnings; only a superadmin creates or pays a settlement.
      const isRead = (req.method || 'GET').toUpperCase() === 'GET'
      admin = deps.admin || (await verifyAdminRequest(req, isRead ? 'billing:invoices:view' : undefined, {
        allowedRoles: isRead ? ['admin', 'superadmin'] : ['superadmin'],
        supabaseClient: deps.supabase,
      }))
    } else if (isProviderRoute || isCapacityRoute) {
      const isRead = (req.method || 'GET').toUpperCase() === 'GET'
      admin = deps.admin || (await verifyAdminRequest(
        req,
        isRead ? 'infra:nodes:view' : undefined,
        {
          allowedRoles: isRead ? ['admin', 'superadmin'] : ['superadmin'],
          supabaseClient: deps.supabase,
        },
      ))
    } else if (isConsoleRoute) {
      admin = deps.admin || (await verifyAdminRequest(req, 'dashboard:view', { supabaseClient: deps.supabase }))
    } else {
      const isManageRoute = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE'
      const requiredPermission = isManageRoute ? 'users:manage' : 'users:view'
      admin = deps.admin || (await verifyAdminRequest(req, requiredPermission, { supabaseClient: deps.supabase }))
    }
  } catch (error) {
    return sendJson(res, error.statusCode || 401, {
      ok: false,
      code: error.code || undefined,
      error: error.message,
    })
  }

  try {
    const supabase = deps.supabase || getSupabaseAdminClient()
    if (isProviderRoute) {
      const result = await handleAdminProvidersApi(req, res, path, { supabase, admin })
      // Approval, activation, archival and deletion change which providers customers may see.
      if ((req.method || 'GET').toUpperCase() !== 'GET') invalidateGpuCatalog(supabase)
      return result
    }
    if (isEarningsRoute) return await handleAdminEarningsApi(req, res, path, { supabase, admin })
    if (isCapacityRoute) {
      return await handleAdminCapacityOverridesApi(req, res, path, { supabase, admin })
    }
    // Support tickets (050) use the default permissions above: reads users:view, POST/PATCH users:manage.
    if (path === '/api/admin/support-tickets' || path.startsWith('/api/admin/support-tickets/')) {
      return await handleAdminSupportApi(req, res, path, { supabase, admin })
    }
    if (isConsoleRoute) {
      const queryString = (req.url || '').includes('?') ? (req.url || '').split('?')[1] : ''
      return await handleAdminConsoleApi(req, res, path, { supabase, queryString })
    }
    if (path === '/api/admin/customers' || path.startsWith('/api/admin/customers/')) {
      return await handleAdminCustomerApi(req, res, path, { supabase, admin })
    }
    if (path === '/api/admin/data/llm-listings' || path.startsWith('/api/admin/data/llm-listings/')) {
      return await handleAdminLlmListingsApi(req, res, path, {
        supabase,
        admin,
        readJsonBody: readCustomerJsonBody,
      })
    }
    // Persistent Volume Sync monitoring (read-only; GET requires users:view, verified above)
    if (path.startsWith('/api/admin/data/storage/')) {
      return await handleAdminStorageApi(req, res, path, { supabase })
    }
    if (path === '/api/admin/data/users' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, users: await getAdminUsers(supabase) })
    }

    if (path === '/api/admin/provider-analytics' && req.method === 'GET') {
      const urlObj = new URL(req.url, 'http://localhost')
      const period = String(urlObj.searchParams.get('period') || '24h').toLowerCase()
      const hours = period === '30d' ? 720 : period === '7d' ? 168 : 24
      const sinceIso = new Date(Date.now() - hours * 3600 * 1000).toISOString()

      const depRes = await supabase
        .from('deployments')
        .select('id, status, gpu_model, provider_id, region, metadata, created_at, started_at')
        .gte('created_at', sinceIso)
        .limit(1000)

      const deps = Array.isArray(depRes?.data) ? depRes.data : []
      const gpuDeps = deps.filter((d) => String(d?.metadata?.portal || '').toLowerCase() !== 'llm')
      const llmDeps = deps.filter((d) => String(d?.metadata?.portal || '').toLowerCase() === 'llm')

      const runningGpu = gpuDeps.filter((d) => d.status === 'running').length
      const failedGpu = gpuDeps.filter((d) => d.status === 'failed').length
      const totalGpu = gpuDeps.length
      const gpuSuccessRate = totalGpu > 0 ? Math.round(((totalGpu - failedGpu) / totalGpu) * 1000) / 10 : null

      return sendJson(res, 200, {
        ok: true,
        period,
        gpu: {
          active_deployments: runningGpu,
          total_deployments: totalGpu,
          failed_deployments: failedGpu,
          provisioning_success_rate: gpuSuccessRate,
          deployments: gpuDeps,
        },
        llm: {
          active_deployments: llmDeps.filter((d) => d.status === 'running').length,
          total_deployments: llmDeps.length,
        },
      })
    }

    // Admin listing inventory: every non-retired listing, whether customers can currently see it,
    // and the providers a new listing may be assigned to.
    if (path === '/api/admin/data/gpu-listings' && req.method === 'GET') {
      const [listingsResult, ctx] = await Promise.all([
        supabase.from('gpu_listings').select(WORKSPACE_SELECTS.gpu_listings).order('created_at', { ascending: false }),
        loadListingProviderContext(supabase),
      ])
      if (listingsResult.error) throw listingsResult.error
      const listings = (listingsResult.data || [])
        .filter((row) => row.status !== 'unavailable')
        .map((row) => formatAdminListing(row, ctx))
      return sendJson(res, 200, { ok: true, listings, eligible_providers: ctx.eligibleProviders })
    }

    const listingMatch = path.match(/^\/api\/admin\/data\/gpu-listings\/([^/]+)$/)
    if (listingMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const listingId = listingMatch[1]
      if (!UUID_RE.test(listingId)) return sendJson(res, 400, { ok: false, error: 'Invalid listing id.' })
      const existingResult = await supabase
        .from('gpu_listings')
        .select(WORKSPACE_SELECTS.gpu_listings)
        .eq('id', listingId)
        .maybeSingle()
      if (existingResult.error) throw existingResult.error
      const existing = existingResult.data
      if (!existing || existing.status === 'unavailable') {
        return sendJson(res, 404, { ok: false, error: 'GPU listing was not found.' })
      }

      // Optimistic concurrency (PATCH and DELETE): the client sends the updated_at it last saw; a mismatch means
      // another admin changed the listing since, so the request is refused with the current row instead of applied.
      const conflict = async () => sendJson(res, 409, {
        ok: false,
        code: 'LISTING_CHANGED',
        error: 'This listing was changed by another administrator. The latest version has been loaded; review it and try again.',
        listing: formatAdminListing(
          (await supabase.from('gpu_listings').select(WORKSPACE_SELECTS.gpu_listings).eq('id', listingId).maybeSingle()).data || existing,
          await loadListingProviderContext(supabase),
        ),
      })
      // Every write below is also conditional on the version just read, closing the read-to-write race.
      const sameVersion = (query) => (existing.updated_at == null ? query.is('updated_at', null) : query.eq('updated_at', existing.updated_at))

      if (req.method === 'PATCH') {
        const body = await readCustomerJsonBody(req)
        const unknown = Object.keys(body || {}).filter((k) => !['price', 'quantity', 'status', 'expected_updated_at'].includes(k))
        if (unknown.length) {
          return sendJson(res, 400, { ok: false, error: `Unexpected fields: ${unknown.join(', ')}. Only price, quantity and status can be changed.` })
        }
        if (body.expected_updated_at !== undefined && String(body.expected_updated_at) !== String(existing.updated_at)) {
          return conflict()
        }
        const patch = {}
        if (body.price !== undefined) {
          const price = Number(body.price)
          if (!Number.isFinite(price) || price <= 0 || price > MAX_HOURLY_PRICE) {
            return sendJson(res, 400, { ok: false, error: 'Rate per hour must be a valid number greater than 0.' })
          }
          patch.hourly_price = Math.round(price * 100) / 100
        }
        if (body.quantity !== undefined) {
          const quantity = Number(body.quantity)
          if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_LISTING_QUANTITY) {
            return sendJson(res, 400, { ok: false, error: `Quantity must be a whole number between 1 and ${MAX_LISTING_QUANTITY}.` })
          }
          if (quantity < Number(existing.quantity || 0)) {
            const activeRes = await supabase
              .from('deployments')
              .select('id')
              .eq('listing_id', listingId)
              .in('status', ['provisioning', 'running'])
            if (activeRes.error) throw activeRes.error
            const activeCount = (activeRes.data || []).length
            if (quantity < activeCount) {
              return sendJson(res, 409, {
                ok: false,
                code: 'QUANTITY_BELOW_ACTIVE_DEPLOYMENTS',
                error: `Cannot reduce quantity to ${quantity}: ${activeCount} active deployment(s) are currently using this listing.`,
              })
            }
          }
          patch.quantity = quantity
        }
        if (body.status !== undefined) {
          const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : ''
          if (!SETTABLE_LISTING_STATUSES.includes(status)) {
            return sendJson(res, 400, { ok: false, error: `Status must be one of: ${SETTABLE_LISTING_STATUSES.join(', ')}.` })
          }
          patch.status = status
        }
        if (!Object.keys(patch).length) return sendJson(res, 400, { ok: false, error: 'Nothing to update.' })
        patch.updated_at = new Date().toISOString()

        const updated = await sameVersion(supabase.from('gpu_listings').update(patch).eq('id', listingId))
          .select(WORKSPACE_SELECTS.gpu_listings)
          .maybeSingle()
        if (updated.error) throw updated.error
        if (!updated.data) return conflict()
        invalidateGpuCatalog(supabase)

        const previous = { price: Number(existing.hourly_price), quantity: existing.quantity, status: existing.status }
        await recordListingAudit(supabase, {
          action: 'admin.gpu_listing.updated',
          listingId,
          admin,
          details: { name: existing.name, previous, changes: { ...patch, updated_at: undefined } },
        })
        const ctx = await loadListingProviderContext(supabase)
        return sendJson(res, 200, { ok: true, listing: formatAdminListing(updated.data, ctx), previous })
      }

      // DELETE: a listing that deployments point at is retired (status 'unavailable') so rental history keeps its
      // link (deployments.listing_id is ON DELETE SET NULL); otherwise it is deleted.
      // The version travels in the query string (?expected_updated_at=) because DELETE bodies are not reliable.
      const expectedVersion = new URL(req.url || path, 'http://localhost').searchParams.get('expected_updated_at')
      if (expectedVersion !== null && expectedVersion !== String(existing.updated_at)) return conflict()

      const linked = await supabase.from('deployments').select('id').eq('listing_id', listingId).limit(1)
      if (linked.error && linked.error.code !== '42501') throw linked.error
      const hasDeployments = (linked.data || []).length > 0
      const write = hasDeployments
        ? supabase.from('gpu_listings').update({ status: 'unavailable', updated_at: new Date().toISOString() }).eq('id', listingId)
        : supabase.from('gpu_listings').delete().eq('id', listingId)
      const written = await sameVersion(write).select('id')
      if (written.error) throw written.error
      if (!(written.data || []).length) return conflict()
      invalidateGpuCatalog(supabase)
      const action = hasDeployments ? 'retired' : 'deleted'
      await recordListingAudit(supabase, {
        action: `admin.gpu_listing.${action}`,
        listingId,
        admin,
        details: { name: existing.name, previous_status: existing.status },
      })
      return sendJson(res, 200, {
        ok: true,
        action,
        listing_id: listingId,
        message: hasDeployments
          ? `"${existing.name}" was removed from the catalogue and retired; it is kept because deployments reference it.`
          : `"${existing.name}" was permanently deleted.`,
      })
    }

    // Admin creates a marketplace GPU listing — persisted to gpu_listings for the customer GPU portal.
    if (path === '/api/admin/data/gpu-listings' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      const gpuModel = typeof body.gpu_model === 'string' && body.gpu_model.trim()
        ? body.gpu_model.trim()
        : name.replace(/^NVIDIA\s+/i, '').trim()
      const region = typeof body.region === 'string' ? body.region.trim() : ''
      const vram = typeof body.vram === 'string' ? body.vram.trim() : ''
      const price = Number(body.price ?? body.hourly_price)
      const quantity = Math.max(1, Math.trunc(Number(body.quantity) || 1))
      const currency = typeof body.currency === 'string' && body.currency.trim() ? body.currency.trim() : 'INR'
      const requestedId = typeof body.listing_id === 'string' ? body.listing_id.trim() : ''
      // gpu_listings.id is uuid in Postgres — reject non-UUID client ids rather than insert and 503.
      const listingId = UUID_RE.test(requestedId) ? requestedId : crypto.randomUUID()
      const architecture = (typeof body.architecture === 'string' && body.architecture.trim())
        || inferListingArchitecture(name || gpuModel)
      const bandwidth = typeof body.bandwidth === 'string' ? body.bandwidth.trim() : null
      const tflops = typeof body.tflops === 'string' ? body.tflops.trim() : null

      if (!name) return sendJson(res, 400, { ok: false, error: 'GPU Name / Model is required.' })
      if (!Number.isFinite(price) || price <= 0 || price > MAX_HOURLY_PRICE) {
        return sendJson(res, 400, { ok: false, error: 'Rate per hour must be a valid number greater than 0.' })
      }

      // Admins create platform listings only; provider listings come from the provider's own (Cognito) API.
      if (body.listing_source != null && body.listing_source !== 'platform') {
        return sendJson(res, 422, { ok: false, code: 'platform_listing_only', error: 'Admins create platform listings only; providers add their own listings.' })
      }
      // A platform listing names a hosting provider only when one is given explicitly: never "the first active provider".
      const requestedProviderId = typeof body.provider_id === 'string' ? body.provider_id.trim() : ''
      let providerId = null
      if (requestedProviderId) {
        if (!UUID_RE.test(requestedProviderId)) {
          return sendJson(res, 422, { ok: false, code: 'invalid_provider', error: 'provider_id must be a provider id (UUID).' })
        }
        const provider = await supabase.from('gpu_providers').select('id, archived_at').eq('id', requestedProviderId).maybeSingle()
        if (provider.error) throw provider.error
        if (!provider.data || provider.data.archived_at) {
          return sendJson(res, 422, { ok: false, code: 'invalid_provider', error: 'The hosting provider does not exist or is archived.' })
        }
        providerId = provider.data.id
      }
      const ctx = providerId
        ? await loadListingProviderContext(supabase)
        : { eligibleIds: new Set(), eligibleProviders: [], names: new Map(), activation: null }

      const now = new Date().toISOString()
      const row = {
        id: listingId,
        provider_id: providerId,
        listing_source: 'platform',  // 043 column, like catalogue_activated_at below
        name,
        gpu_model: gpuModel || name,
        vram: vram || null,
        architecture,
        bandwidth,
        tflops,
        region: region || null,
        quantity,
        hourly_price: price,
        currency,
        status: 'available',
        // An admin creating a listing is the activation (043); listings written any other way stay hidden.
        catalogue_activated_at: now,
        created_at: now,
        updated_at: now,
      }

      // Idempotent create: the admin form sends one listing_id per form, so a retry after a lost response
      // returns the listing already saved instead of publishing a duplicate.
      const findExisting = async () => {
        if (!requestedId || listingId !== requestedId) return null
        const found = await supabase.from('gpu_listings').select(WORKSPACE_SELECTS.gpu_listings).eq('id', listingId).maybeSingle()
        if (found.error) throw found.error
        return found.data || null
      }
      const replay = (existingRow) => {
        const sameRequest = existingRow.status !== 'unavailable'
          && (existingRow.provider_id ?? null) === (providerId ?? null)
          && existingRow.name === name
        if (!sameRequest) {
          return sendJson(res, 409, { ok: false, code: 'LISTING_ID_IN_USE', error: 'This listing id is already used by a different listing.' })
        }
        return sendJson(res, 200, {
          ok: true,
          status: 'success',
          duplicate: true,
          message: `GPU listing '${name}' was already added.`,
          listing: { ...formatAdminListing(existingRow, ctx), gpu: existingRow.gpu_model, billing_unit: 'hr' },
          listing_id: existingRow.id,
        })
      }

      const before = await findExisting()
      if (before) return replay(before)

      // Canonical identity duplicate check for provider-backed listings:
      // Preserve NULL provider_id for platform-managed listings (allow separate platform listings).
      // For non-null provider_id, reject genuine duplicates on (provider_id, normalized gpu_model, normalized region).
      if (providerId) {
        const normModel = (gpuModel || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        const normRegion = (region || '').trim().toLowerCase()
        const existingForProvider = await supabase
          .from('gpu_listings')
          .select('id, gpu_model, region, status')
          .eq('provider_id', providerId)
          .neq('status', 'unavailable')
        if (existingForProvider.error) throw existingForProvider.error
        const dup = (existingForProvider.data || []).find((r) => {
          const rModel = String(r.gpu_model || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
          const rRegion = String(r.region || '').trim().toLowerCase()
          return rModel === normModel && rRegion === normRegion
        })
        if (dup) {
          return sendJson(res, 409, {
            ok: false,
            code: 'DUPLICATE_GPU_LISTING',
            error: `An active listing for '${gpuModel || name}' in region '${region || 'default'}' already exists for this provider.`,
          })
        }
      }

      let insert = await supabase.from('gpu_listings').insert(row).select(`${WORKSPACE_SELECTS.gpu_listings}, catalogue_activated_at`).single()
      // shortcut: pre-043 fallback (PostgREST names one missing column; both are 043's); delete once 043 is applied everywhere.
      if (isMissingColumnError(insert.error, 'catalogue_activated_at') || isMissingColumnError(insert.error, 'listing_source')) {
        const { catalogue_activated_at: _activated, listing_source: _source, ...legacyRow } = row
        insert = await supabase.from('gpu_listings').insert(legacyRow).select(WORKSPACE_SELECTS.gpu_listings).single()
      }
      if (insert.error) {
        // A concurrent retry inserted the same id between the check and this insert.
        const raced = insert.error.code === '23505' ? await findExisting() : null
        if (raced) return replay(raced)
        throw insert.error
      }
      invalidateGpuCatalog(supabase)

      const persisted = insert.data || row
      await recordListingAudit(supabase, {
        action: 'admin.gpu_listing.created',
        listingId: persisted.id,
        admin,
        details: { name, provider_id: providerId, hourly_price: price, quantity },
      })
      return sendJson(res, 201, {
        ok: true,
        status: 'success',
        message: `New GPU listing '${name}' added to inventory.`,
        listing: {
          ...formatAdminListing(persisted, ctx),
          gpu: persisted.gpu_model,
          billing_unit: 'hr',
        },
        listing_id: persisted.id,
      })
    }

    // Admin shows or hides a listing in the customer catalogue (043 catalogue_activated_at). The row and its
    // saved-listing and deployment links are kept either way.
    const activationMatch = path.match(/^\/api\/admin\/data\/gpu-listings\/([^/]+)\/catalogue$/)
    if (activationMatch && req.method === 'PATCH') {
      const listingId = decodeURIComponent(activationMatch[1])
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listingId)) {
        return sendJson(res, 400, { ok: false, error: 'A valid listing ID is required.' })
      }
      const body = await readCustomerJsonBody(req)
      if (typeof body.active !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'active must be true or false.' })
      }
      const now = new Date().toISOString()
      const update = await supabase
        .from('gpu_listings')
        .update({ catalogue_activated_at: body.active ? now : null, updated_at: now })
        .eq('id', listingId)
        .select('id, status, catalogue_activated_at')
        .maybeSingle()
      if (isMissingColumnError(update.error, 'catalogue_activated_at')) {
        return sendJson(res, 409, {
          ok: false,
          code: 'MIGRATION_043_REQUIRED',
          error: 'Catalogue activation needs database migration 043.',
        })
      }
      if (update.error) throw update.error
      if (!update.data) return sendJson(res, 404, { ok: false, error: 'GPU listing was not found.' })
      invalidateGpuCatalog(supabase)
      return sendJson(res, 200, { ok: true, listing: update.data })
    }

    if (path === '/api/admin/data/users' && req.method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const fullName = typeof body.full_name === 'string' ? body.full_name.trim() : ''
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
      const username = typeof body.username === 'string' && body.username.trim()
        ? body.username.trim()
        : email.split('@')[0]
      const userPoolId = process.env.AWS_COGNITO_USER_POOL_ID?.trim()
      const allowedRoles = ['customer', 'provider', 'developer', 'viewer']

      if (!userPoolId) {
        return sendJson(res, 503, { ok: false, error: 'AWS_COGNITO_USER_POOL_ID is not configured on the backend.' })
      }
      if (!fullName || fullName.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return sendJson(res, 400, { ok: false, error: 'A valid full name and email address are required.' })
      }
      if (!allowedRoles.includes(body.role)) {
        return sendJson(res, 400, { ok: false, error: 'Administrator accounts use the separate admin authentication system.' })
      }

      const existing = await supabase.from('profiles').select('user_id').eq('email', email).maybeSingle()
      if (existing.error) throw existing.error
      if (existing.data) return sendJson(res, 409, { ok: false, error: 'A profile with this email already exists.' })

      const monthlySpendLimit = body.monthly_spend_limit === '' ||
        body.monthly_spend_limit === undefined ||
        body.monthly_spend_limit === null
        ? null
        : Number(body.monthly_spend_limit)
      if (monthlySpendLimit !== null && (!Number.isFinite(monthlySpendLimit) || monthlySpendLimit < 0)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid monthly spending limit.' })
      }
      if (
        !['all', 'selected'].includes(body.model_access) ||
        !['all', 'selected'].includes(body.provider_access) ||
        !Array.isArray(body.selected_models) ||
        body.selected_models.some((value) => typeof value !== 'string') ||
        !Array.isArray(body.selected_providers) ||
        body.selected_providers.some((value) => typeof value !== 'string') ||
        typeof body.api_access !== 'boolean' ||
        typeof body.analytics_access !== 'boolean' ||
        typeof body.rate_limit !== 'string' ||
        typeof body.internal_note !== 'string'
      ) {
        return sendJson(res, 400, { ok: false, error: 'Invalid access policy fields.' })
      }

      let cognitoUserId
      let profileCreated = false
      try {
        const cognitoResult = await getCognitoAdminClient().send(new AdminCreateUserCommand({
          UserPoolId: userPoolId,
          Username: email,
          UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'name', Value: fullName },
          ],
          DesiredDeliveryMediums: ['EMAIL'],
        }))
        cognitoUserId = cognitoResult.User?.Attributes?.find((attribute) => attribute.Name === 'sub')?.Value
        if (!cognitoUserId) throw new Error('Cognito did not return the invited user subject.')

        const profileResult = await supabase
          .from('profiles')
          .insert({
            user_id: cognitoUserId,
            full_name: fullName,
            email,
            username,
            role: body.role,
            status: body.status === 'inactive' ? 'inactive' : 'pending',
            auth_provider: 'cognito',
          })
          .select('user_id, full_name, email, username, role, status, organization_id, created_at')
          .single()
        if (profileResult.error) throw profileResult.error
        profileCreated = true

        const selectedModels = body.model_access === 'selected' ? body.selected_models : []
        const selectedProviders = body.provider_access === 'selected' ? body.selected_providers : []
        const policyResult = await supabase.from('user_access_policies').insert({
          user_id: cognitoUserId,
          organization_id: null,
          model_access: body.model_access,
          selected_models: selectedModels,
          provider_access: body.provider_access,
          selected_providers: selectedProviders,
          api_access: body.api_access,
          analytics_access: body.analytics_access,
          monthly_spend_limit: monthlySpendLimit,
          rate_limit: body.rate_limit,
          internal_note: body.internal_note.trim(),
        })
        if (policyResult.error) throw policyResult.error

        const auditResult = await supabase.from('audit_logs').insert({
          action: 'admin.customer.invited',
          target_type: 'profile',
          target_id: cognitoUserId,
          details: { administrator_email: admin.email, email, role: body.role },
        })
        if (auditResult.error) throw auditResult.error

        return sendJson(res, 201, {
          ok: true,
          user: {
            ...profileResult.data,
            avatar_path: null,
            auth_provider: 'cognito',
            last_active_at: null,
            access_policy: {
              model_access: body.model_access,
              selected_models: selectedModels,
              provider_access: body.provider_access,
              selected_providers: selectedProviders,
              api_access: body.api_access,
              analytics_access: body.analytics_access,
              monthly_spend_limit: monthlySpendLimit,
              rate_limit: body.rate_limit,
              internal_note: body.internal_note.trim(),
            },
          },
        })
      } catch (error) {
        if (profileCreated && cognitoUserId) {
          const deleteProfile = await supabase.from('profiles').delete().eq('user_id', cognitoUserId)
          if (deleteProfile.error) {
            console.error('[supabase-api] Failed to roll back invited Cognito profile:', deleteProfile.error.message)
          }
        }
        if (cognitoUserId) {
          try {
            await getCognitoAdminClient().send(new AdminDeleteUserCommand({
              UserPoolId: userPoolId,
              Username: email,
            }))
          } catch (rollbackError) {
            console.error('[supabase-api] Failed to roll back Cognito invitation:', rollbackError.message)
          }
        }
        if (error.name === 'UsernameExistsException') {
          return sendJson(res, 409, { ok: false, error: 'A Cognito account with this email already exists.' })
        }
        if (['CredentialsProviderError', 'UnrecognizedClientException', 'AccessDeniedException'].includes(error.name)) {
          console.error('[supabase-api] Cognito invitation refused:', error.name, error.message)
          return sendJson(res, 503, {
            ok: false,
            error: 'Users cannot be invited yet: the AWS credentials on the backend are missing, invalid or not allowed to manage Cognito users.',
          })
        }
        throw error
      }
    }

    const userMatch = path.match(/^\/api\/admin\/data\/users\/([^/]+)$/)
    if (userMatch && req.method === 'PATCH') {
      const userId = decodeURIComponent(userMatch[1])
      const body = await readCustomerJsonBody(req)
      const profilePatch = {}
      const policyPatch = {}

      if (body.status !== undefined) {
        if (!['active', 'inactive', 'pending', 'suspended'].includes(body.status)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid profile status.' })
        }
        profilePatch.status = body.status
      }
      if (body.role !== undefined) {
        if (!['customer', 'provider', 'developer', 'viewer'].includes(body.role)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid customer role.' })
        }
        profilePatch.role = body.role
      }
      for (const field of ['model_access', 'provider_access']) {
        if (body[field] !== undefined) {
          if (!['all', 'selected'].includes(body[field])) {
            return sendJson(res, 400, { ok: false, error: `Invalid ${field}.` })
          }
          policyPatch[field] = body[field]
        }
      }
      for (const field of ['selected_models', 'selected_providers']) {
        if (body[field] !== undefined) {
          if (!Array.isArray(body[field]) || body[field].some((item) => typeof item !== 'string')) {
            return sendJson(res, 400, { ok: false, error: `Invalid ${field}.` })
          }
          policyPatch[field] = body[field]
        }
      }
      for (const field of ['api_access', 'analytics_access']) {
        if (body[field] !== undefined) {
          if (typeof body[field] !== 'boolean') {
            return sendJson(res, 400, { ok: false, error: `Invalid ${field}.` })
          }
          policyPatch[field] = body[field]
        }
      }
      if (body.monthly_spend_limit !== undefined) {
        if (body.monthly_spend_limit !== null && (!Number.isFinite(body.monthly_spend_limit) || body.monthly_spend_limit < 0)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid monthly spending limit.' })
        }
        policyPatch.monthly_spend_limit = body.monthly_spend_limit
      }
      if (body.rate_limit !== undefined) {
        if (typeof body.rate_limit !== 'string' || body.rate_limit.length > 120) {
          return sendJson(res, 400, { ok: false, error: 'Invalid rate limit.' })
        }
        policyPatch.rate_limit = body.rate_limit
      }
      if (body.internal_note !== undefined) {
        if (typeof body.internal_note !== 'string' || body.internal_note.length > 2000) {
          return sendJson(res, 400, { ok: false, error: 'Invalid internal note.' })
        }
        policyPatch.internal_note = body.internal_note
      }
      if (!Object.keys(profilePatch).length && !Object.keys(policyPatch).length) {
        return sendJson(res, 400, { ok: false, error: 'No supported changes were provided.' })
      }

      const target = await supabase
        .from('profiles')
        .select('user_id, organization_id, role')
        .eq('user_id', userId)
        .maybeSingle()
      if (target.error) throw target.error
      if (!target.data) return sendJson(res, 404, { ok: false, error: 'Customer profile was not found.' })
      if (isExcludedAdminProfile(target.data)) {
        return sendJson(res, 403, { ok: false, error: 'Administrator accounts use the separate admin authentication system.' })
      }

      if (Object.keys(profilePatch).length) {
        const update = await supabase.from('profiles').update(profilePatch).eq('user_id', userId)
        if (update.error) throw update.error
      }
      if (Object.keys(policyPatch).length) {
        let policyQuery = supabase
          .from('user_access_policies')
          .select('id')
          .eq('user_id', userId)
        policyQuery = target.data.organization_id
          ? policyQuery.eq('organization_id', target.data.organization_id)
          : policyQuery.is('organization_id', null)
        const existingPolicy = await policyQuery.maybeSingle()
        if (existingPolicy.error) throw existingPolicy.error

        const policyResult = existingPolicy.data
          ? await supabase.from('user_access_policies').update(policyPatch).eq('id', existingPolicy.data.id)
          : await supabase.from('user_access_policies').insert({
              user_id: userId,
              organization_id: target.data.organization_id,
              ...policyPatch,
            })
        if (policyResult.error) throw policyResult.error
      }

      const audit = await supabase.from('audit_logs').insert({
        action: 'admin.customer.updated',
        target_type: 'profile',
        target_id: userId,
        details: { administrator_email: admin.email, changed_fields: [...Object.keys(profilePatch), ...Object.keys(policyPatch)] },
      })
      if (audit.error) throw audit.error

      if (Object.keys(policyPatch).length || Object.keys(profilePatch).length) {
        const changedSummary = []
        if (policyPatch.monthly_spend_limit !== undefined) {
          changedSummary.push(`monthly spend limit set to ${policyPatch.monthly_spend_limit !== null ? '₹' + Number(policyPatch.monthly_spend_limit).toLocaleString('en-IN') : 'unlimited'}`)
        }
        if (policyPatch.rate_limit !== undefined) {
          changedSummary.push(`rate limit set to ${policyPatch.rate_limit}`)
        }
        if (policyPatch.model_access !== undefined) {
          changedSummary.push(`model access set to ${policyPatch.model_access}`)
        }
        if (profilePatch.role !== undefined) {
          changedSummary.push(`role set to ${profilePatch.role}`)
        }
        if (profilePatch.status !== undefined) {
          changedSummary.push(`status set to ${profilePatch.status}`)
        }

        const detailMsg = changedSummary.length
          ? `Your account limits were updated: ${changedSummary.join(', ')}.`
          : 'Your account allocation and resource limits were updated by an administrator.'

        await insertCustomerNotificationSafe(supabase, {
          userId,
          title: 'Account Limits Updated',
          message: detailMsg,
          notificationType: 'PLAN_UPDATE',
          metadata: {
            administrator_email: admin.email,
            changed_fields: [...Object.keys(profilePatch), ...Object.keys(policyPatch)],
          },
        })
      }

      return sendJson(res, 200, { ok: true })
    }

    return sendJson(res, 404, { ok: false, error: 'Administrator data API route not found.' })
  } catch (error) {
    console.error('[supabase-api] Administrator operation failed:', error.message)
    const detail = error?.message || 'The requested administrator data is currently unavailable.'
    // Surface Postgres/PostgREST details for listing writes so the admin UI is actionable.
    const isListingWrite =
      String(path || '').includes('/api/admin/data/gpu-listings') ||
      String(path || '').includes('/api/admin/data/llm-listings')
    return sendJson(res, error.statusCode || 503, {
      ok: false,
      error: error.statusCode || isListingWrite ? detail : 'The requested administrator data is currently unavailable.',
    })
  }
}

// deps: test-only injection forwarded to getCustomerContext (production passes nothing).
export function isAdminNotificationRequest(req, deps = {}) {
  const token = (deps.extractAdminToken || extractAdminTokenFromRequest)(req)
  if (!token || typeof token !== 'string') return false

  const trimmed = token.trim()
  if (trimmed.startsWith('ix-') || trimmed === 'admin-dev-token') return false

  const parts = trimmed.split('.')
  if (parts.length !== 3) return false

  // Inspect JWT header for HS256 algorithm
  try {
    const b64Header = parts[0].replace(/-/g, '+').replace(/_/g, '/')
    const header = JSON.parse(Buffer.from(b64Header, 'base64').toString('utf8'))
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return false
  } catch {
    return false
  }

  // Allow test injection if provided
  if (typeof deps.authenticateAdmin === 'function') {
    try {
      const res = deps.authenticateAdmin(req, trimmed)
      return Boolean(res && res.valid !== false)
    } catch {
      return false
    }
  }

  const secret = String(process.env.ADMIN_SESSION_SECRET || '').trim()
  if (secret.length >= 32) {
    const verified = verifyAdminToken(trimmed, secret, {
      allowedRoles: ['admin', 'superadmin', 'super_admin'],
    })
    return verified.valid === true
  }

  // Fallback: check claims payload has admin role before letting FastAPI verify full DB session
  try {
    const b64Payload = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const payload = JSON.parse(Buffer.from(b64Payload, 'base64').toString('utf8'))
    return Boolean(payload && payload.sub && ['admin', 'superadmin', 'super_admin'].includes(payload.role))
  } catch {
    return false
  }
}

export function createSupabaseApiMiddleware(deps = {}) {
  return async function supabaseApiMiddleware(req, res, next) {
    const path = (req.url || '/').split('?')[0]
    if (path.startsWith('/api/customer/')) return handleCustomerApi(req, res, path, deps)
    if (
      path.startsWith('/api/admin/data/') ||
      path === '/api/admin/customers' ||
      path.startsWith('/api/admin/customers/') ||
      path === '/api/admin/providers' ||
      path.startsWith('/api/admin/providers/') ||
      path === '/api/admin/capacity-overrides' ||
      path.startsWith('/api/admin/capacity-overrides/') ||
      path === '/api/admin/support-tickets' ||
      path.startsWith('/api/admin/support-tickets/')
    ) {
      return handleAdminApi(req, res, path, deps)
    }
    return next()
  }
}
