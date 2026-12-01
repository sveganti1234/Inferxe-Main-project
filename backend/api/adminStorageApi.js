/**
 * Admin storage monitoring for Persistent Volume Sync (P2f). Read-only.
 *
 *   GET /api/admin/data/storage/usage                  platform totals, top 20 customers, egress, cleanup, alerts
 *   GET /api/admin/data/storage/customers/:userId      one customer's usage and volumes
 *
 * Reached only through handleAdminApi (supabaseApi.js), which verifies the admin session first (admin or
 * superadmin, permission users:view for GET); /api/admin/data/* is passed through by the admin auth middleware.
 * Customers authenticate elsewhere (Cognito, /api/customer/*) and never reach these routes.
 * Data comes from the migration 017 views/tables with the service-role client. Nothing here writes.
 *
 * Budgets are read from the same settings the storage backend uses; nothing is invented:
 *   INFERXE_VOLUME_STORAGE_BUDGET_BYTES   only an explicit, valid value counts as the approved budget. The storage
 *                                         backend's internal fallback (sync_service.py) is NOT an approved budget
 *                                         and is never reported or used for alerts here.
 *   INFERXE_VOLUME_EGRESS_BYTES_TOTAL     unset -> not configured (downloads are disabled); no egress percentage
 * Download egress here is the backend's ESTIMATE (file size per issued URL). Measured egress is only available in
 * the Supabase dashboard, which this endpoint cannot read; both are labelled accordingly.
 */

export const TOP_CUSTOMERS = 20
export const ALERT_RATIO = 0.8
export const CLEANUP_STALE_MS = 6 * 60 * 60 * 1000
export const DELETING_STUCK_MS = 3 * 60 * 60 * 1000

const USAGE_COLUMNS = 'user_id,volumes,deleting_volumes,committed_bytes,unverified_charged_bytes,replaced_bytes,' +
  'charged_bytes,uncommitted_uploads,reservations_last_hour,egress_bytes_this_month'
const VOLUME_COLUMNS = 'id,name,status,capacity_gb,used_bytes,storage_type,created_at,updated_at'
const ESTIMATE_BASIS = 'estimated: file size per issued download URL, not measured egress'
const MEASURED_SOURCE = 'Supabase dashboard: Organization > Usage > Egress (not available to this API)'

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function unavailable() {
  const error = new Error('Storage usage data is temporarily unavailable.')
  error.statusCode = 503
  error.code = 'STORAGE_USAGE_UNAVAILABLE'
  return error
}

/** { value, source: 'env' | 'default' | 'unset', valid } for a byte setting (digits only, like the backend). */
export function readByteSetting(env, name, fallback = null) {
  const raw = String(env[name] ?? '').trim()
  if (!raw) return fallback === null ? { value: null, source: 'unset', valid: true } : { value: fallback, source: 'default', valid: true }
  // Same acceptance as the storage backend's _env_bytes: Python int() (optional sign, '_' between digits), >= 0.
  if (!/^[+-]?\d+(?:_\d+)*$/.test(raw)) return { value: null, source: 'env', valid: false }
  const value = Number(raw.replace(/_/g, ''))
  if (!Number.isSafeInteger(value) || value < 0) return { value: null, source: 'env', valid: false }
  return { value: Math.abs(value), source: 'env', valid: true }  // abs: Python int('-0') == 0
}

/**
 * The approved storage budget: an explicit, positive whole number of bytes. Zero is invalid, matching the storage
 * backend, which refuses to start with a budget below one upload's charge (sync_service.py); only the egress
 * limits define 0 as "none".
 */
export function readStorageBudget(env) {
  const setting = readByteSetting(env, 'INFERXE_VOLUME_STORAGE_BUDGET_BYTES')
  return setting.valid && setting.value === 0 ? { value: null, source: 'env', valid: false } : setting
}

export const BACKEND_DEFAULT_MAX_FILE_BYTES = 50_000_000  // sync_service.py DEFAULT_MAX_FILE_BYTES
export const BACKEND_CUSTOMER_SHARE_PERCENT = 25         // sync_service.py CUSTOMER_BUDGET_SHARE_PERCENT

/**
 * Status of the storage budget as the storage backend would see it at startup (VolumeSyncService.__init__):
 *   'not configured'        unset: no approved budget, so no percentage and no threshold alerts
 *   'invalid'               malformed or not positive
 *   'operationally invalid' a positive budget the backend refuses: budget or effective per-customer cap below the
 *                           maximum upload size, or a malformed max-file / customer-cap setting
 *   'configured'            the backend accepts it: the only status with a percentage and threshold alerts
 * The effective customer cap is INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER when set, else 25% of the budget (floored).
 */
export function evaluateStorageBudget(env) {
  const budget = readStorageBudget(env)
  if (!budget.valid) return { status: 'invalid', value: null, valid: false }
  if (budget.value === null) return { status: 'not configured', value: null, valid: true }

  const maxFile = readByteSetting(env, 'INFERXE_VOLUME_MAX_FILE_BYTES', BACKEND_DEFAULT_MAX_FILE_BYTES)
  const explicitCap = readByteSetting(env, 'INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER')
  const capSource = explicitCap.source === 'env' ? 'explicit' : 'default 25% of budget'
  const cap = explicitCap.source === 'env' ? explicitCap : {
    value: Math.floor((budget.value * BACKEND_CUSTOMER_SHARE_PERCENT) / 100), valid: true }
  const reasons = []
  if (!maxFile.valid) reasons.push('max_file_setting_invalid')
  if (!cap.valid) reasons.push('customer_cap_setting_invalid')
  const requirements = {
    max_file_bytes: maxFile.valid ? maxFile.value : null,
    customer_cap_bytes: cap.valid ? cap.value : null,
    customer_cap_source: capSource,
    // smallest budget the backend accepts with the current max-file and customer-cap settings
    minimum_budget_bytes: maxFile.valid
      ? (explicitCap.source === 'env' ? maxFile.value : Math.ceil((maxFile.value * 100) / BACKEND_CUSTOMER_SHARE_PERCENT))
      : null,
  }
  if (maxFile.valid && budget.value < maxFile.value) reasons.push('budget_below_max_file')
  if (maxFile.valid && cap.valid && cap.value < maxFile.value) reasons.push('customer_cap_below_max_file')
  if (reasons.length) return { status: 'operationally invalid', value: null, valid: true, set_bytes: budget.value, reasons, requirements }
  return { status: 'configured', value: budget.value, valid: true, requirements }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const percent = (used, limit) => (limit > 0 ? Math.round((used / limit) * 10000) / 100 : null)

/**
 * Pure alert evaluation. Thresholds: storage and egress at 80% (critical at 100%), no successful cleanup for more
 * than 6 hours, any volume in 'deleting' for more than 3 hours.
 */
export function computeStorageAlerts({ totals, storageBudget, egressLimit, egressBytes, cleanup, stuckDeleting, now }) {
  const alerts = []
  const add = (code, severity, message, extra = {}) => alerts.push({ code, severity, message, ...extra })
  const charged = num(totals?.charged_bytes)

  const budgetStatus = storageBudget.status ??
    (!storageBudget.valid ? 'invalid' : storageBudget.value === null ? 'not configured' : 'configured')
  if (budgetStatus === 'invalid') {
    add('storage_budget_invalid', 'warning', 'INFERXE_VOLUME_STORAGE_BUDGET_BYTES must be a positive whole number of bytes.')
  } else if (budgetStatus === 'operationally invalid') {
    add('storage_budget_unusable', 'warning',
      'The storage budget is set, but the storage backend refuses this configuration (it must cover one upload, and so ' +
      'must the per-customer cap).',
      { set_bytes: storageBudget.set_bytes, reasons: storageBudget.reasons,
        minimum_budget_bytes: storageBudget.requirements?.minimum_budget_bytes ?? null })
  } else if (storageBudget.value === null) {
    // No approved budget: report it, but never compute threshold alerts from a fallback.
    add('storage_budget_not_configured', 'info',
      'No storage budget is configured (INFERXE_VOLUME_STORAGE_BUDGET_BYTES); usage is shown without a percentage.')
  } else if (storageBudget.value > 0 && charged >= ALERT_RATIO * storageBudget.value) {
    add('storage_budget_threshold', charged >= storageBudget.value ? 'critical' : 'warning',
      `Volume storage is at ${percent(charged, storageBudget.value)}% of the configured budget.`,
      { value: charged, threshold: Math.ceil(ALERT_RATIO * storageBudget.value), limit: storageBudget.value })
  }

  if (!egressLimit.valid) {
    add('egress_limit_invalid', 'warning', 'INFERXE_VOLUME_EGRESS_BYTES_TOTAL is not a whole number of bytes.')
  } else if (egressLimit.value === null) {
    add('egress_limit_not_configured', 'info', 'No platform download limit is configured; volume downloads are disabled.')
  } else if (egressBytes >= ALERT_RATIO * egressLimit.value) {
    add('egress_threshold', egressBytes >= egressLimit.value ? 'critical' : 'warning',
      `Estimated download egress this month is at ${percent(egressBytes, egressLimit.value) ?? 100}% of the platform limit.`,
      { value: egressBytes, threshold: Math.ceil(ALERT_RATIO * egressLimit.value), limit: egressLimit.value, basis: ESTIMATE_BASIS })
  }

  const hasData = num(totals?.customers) > 0
  if (!cleanup?.last_run_at) {
    if (hasData) add('cleanup_never_ran', 'warning', 'No successful volume cleanup has been recorded.')
  } else {
    const age = now - Date.parse(cleanup.last_run_at)
    if (!(age <= CLEANUP_STALE_MS)) { // also catches an unparseable timestamp
      add('cleanup_stale', 'warning', 'No successful volume cleanup for more than 6 hours.',
        { last_run_at: cleanup.last_run_at, age_seconds: Number.isFinite(age) ? Math.floor(age / 1000) : null })
    }
  }

  if (stuckDeleting.length) {
    add('volume_deletion_stuck', 'warning',
      `${stuckDeleting.length} volume(s) have been in 'deleting' for more than 3 hours.`,
      { count: stuckDeleting.length, oldest_since: stuckDeleting[0].updated_at })
  }
  return alerts
}

async function query(builder) {
  const result = await builder
  if (result.error) throw unavailable() // never pass database error text to the client
  return result.data
}

async function getPlatformUsage(supabase, { now, env }) {
  const storageBudget = evaluateStorageBudget(env)  // explicit value, validated like the storage backend
  const egressLimit = readByteSetting(env, 'INFERXE_VOLUME_EGRESS_BYTES_TOTAL')
  const customerEgressLimit = readByteSetting(env, 'INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER')
  const stuckCutoff = new Date(now - DELETING_STUCK_MS).toISOString()

  const [totalsRows, topRows, cleanup, stuck] = await Promise.all([
    query(supabase.from('storage_volume_usage_totals').select('*').limit(1)),
    query(supabase.from('storage_volume_usage_by_customer').select(USAGE_COLUMNS)
      .order('charged_bytes', { ascending: false }).order('user_id', { ascending: true }).limit(TOP_CUSTOMERS)),
    query(supabase.from('storage_volume_maintenance').select('name,last_run_at,last_result,run_count')
      .eq('name', 'cleanup').maybeSingle()),
    query(supabase.from('storage_volumes').select('id,user_id,updated_at').eq('status', 'deleting')
      .lt('updated_at', stuckCutoff).order('updated_at', { ascending: true }).limit(50)),
  ])
  const totals = (totalsRows || [])[0] || {}
  const top = topRows || []

  const profiles = top.length
    ? await query(supabase.from('profiles').select('user_id,email,full_name').in('user_id', top.map((r) => r.user_id)))
    : []
  const byId = new Map((profiles || []).map((p) => [p.user_id, p]))
  const egressBytes = num(totals.egress_bytes_this_month)
  const charged = num(totals.charged_bytes)

  return {
    generated_at: new Date(now).toISOString(),
    platform: {
      customers: num(totals.customers), volumes: num(totals.volumes), deleting_volumes: num(totals.deleting_volumes),
      committed_bytes: num(totals.committed_bytes), charged_bytes: charged,
      uncommitted_uploads: num(totals.uncommitted_uploads), oldest_deleting_since: totals.oldest_deleting_since || null,
    },
    storage_budget: {
      configured: storageBudget.status === 'configured',
      status: storageBudget.status,
      budget_bytes: storageBudget.status === 'configured' ? storageBudget.value : null,
      percentage: storageBudget.status === 'configured' ? percent(charged, storageBudget.value) : null,
      set_bytes: storageBudget.set_bytes ?? null,   // the refused value, only when operationally invalid
      reasons: storageBudget.reasons || [],
      requirements: storageBudget.requirements || null,
      charged_bytes: charged,  // actual charged usage stays visible whatever the budget status
      setting: 'INFERXE_VOLUME_STORAGE_BUDGET_BYTES',
      note: 'charged bytes include uploads in progress (at the max file size), replaced and garbage objects until deleted',
    },
    download_egress: {
      month: new Date(now).toISOString().slice(0, 7),
      estimated_bytes: egressBytes,
      basis: ESTIMATE_BASIS,
      platform_limit_bytes: egressLimit.value, platform_limit_valid: egressLimit.valid,
      per_customer_limit_bytes: customerEgressLimit.value, per_customer_limit_valid: customerEgressLimit.valid,
      estimated_percent: egressLimit.valid && egressLimit.value ? percent(egressBytes, egressLimit.value) : null,
      downloads_enabled: Boolean(egressLimit.valid && customerEgressLimit.valid && egressLimit.value !== null &&
        customerEgressLimit.value !== null),
      measured: { available: false, source: MEASURED_SOURCE },
    },
    cleanup: cleanup
      ? { last_run_at: cleanup.last_run_at, run_count: num(cleanup.run_count), last_result: cleanup.last_result || {} }
      : { last_run_at: null, run_count: 0, last_result: {} },
    stuck_deleting_volumes: (stuck || []).map((v) => ({ volume_id: v.id, user_id: v.user_id, deleting_since: v.updated_at })),
    top_customers: top.map((row) => ({
      user_id: row.user_id, email: byId.get(row.user_id)?.email || null, full_name: byId.get(row.user_id)?.full_name || null,
      volumes: num(row.volumes), deleting_volumes: num(row.deleting_volumes), committed_bytes: num(row.committed_bytes),
      unverified_charged_bytes: num(row.unverified_charged_bytes), replaced_bytes: num(row.replaced_bytes),
      charged_bytes: num(row.charged_bytes), uncommitted_uploads: num(row.uncommitted_uploads),
      reservations_last_hour: num(row.reservations_last_hour), estimated_egress_bytes_this_month: num(row.egress_bytes_this_month),
    })),
    alerts: computeStorageAlerts({ totals, storageBudget, egressLimit, egressBytes, cleanup, stuckDeleting: stuck || [], now }),
  }
}

async function getCustomerUsage(supabase, userId, { env }) {
  const [usage, volumes, profile] = await Promise.all([
    query(supabase.from('storage_volume_usage_by_customer').select(USAGE_COLUMNS).eq('user_id', userId).maybeSingle()),
    query(supabase.from('storage_volumes').select(VOLUME_COLUMNS).eq('user_id', userId).order('created_at', { ascending: true })),
    query(supabase.from('profiles').select('user_id,email,full_name').eq('user_id', userId).maybeSingle()),
  ])
  if (!profile && !usage && !(volumes || []).length) return null
  const customerLimit = readByteSetting(env, 'INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER')
  const egressBytes = num(usage?.egress_bytes_this_month)
  return {
    user_id: userId, email: profile?.email || null, full_name: profile?.full_name || null,
    usage: {
      volumes: num(usage?.volumes), deleting_volumes: num(usage?.deleting_volumes), committed_bytes: num(usage?.committed_bytes),
      unverified_charged_bytes: num(usage?.unverified_charged_bytes), replaced_bytes: num(usage?.replaced_bytes),
      charged_bytes: num(usage?.charged_bytes), uncommitted_uploads: num(usage?.uncommitted_uploads),
      reservations_last_hour: num(usage?.reservations_last_hour),
    },
    download_egress: {
      estimated_bytes: egressBytes, basis: ESTIMATE_BASIS, limit_bytes: customerLimit.value, limit_valid: customerLimit.valid,
      estimated_percent: customerLimit.valid && customerLimit.value ? percent(egressBytes, customerLimit.value) : null,
    },
    volumes: (volumes || []).map((v) => ({
      id: v.id, name: v.name, status: v.status, capacity_gb: num(v.capacity_gb), used_bytes: num(v.used_bytes),
      storage_type: v.storage_type, created_at: v.created_at, updated_at: v.updated_at,
    })),
  }
}

function decodeUserId(raw) {
  let id
  try { id = decodeURIComponent(raw) } catch { return null }
  return id && id.length <= 128 && !/[\x00-\x1f\x7f/\\]/.test(id) ? id : null
}

export async function handleAdminStorageApi(req, res, path, { supabase, now = Date.now(), env = process.env }) {
  if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })
  try {
    if (path === '/api/admin/data/storage/usage') {
      return sendJson(res, 200, { ok: true, ...(await getPlatformUsage(supabase, { now, env })) })
    }
    const match = path.match(/^\/api\/admin\/data\/storage\/customers\/([^/]+)$/)
    if (match) {
      const userId = decodeUserId(match[1])
      if (!userId) return sendJson(res, 400, { ok: false, error: 'Invalid customer id.' })
      const customer = await getCustomerUsage(supabase, userId, { env })
      if (!customer) return sendJson(res, 404, { ok: false, error: 'Customer was not found.' })
      return sendJson(res, 200, { ok: true, customer })
    }
    return sendJson(res, 404, { ok: false, error: 'Endpoint not found.' })
  } catch (error) {
    // Database errors and unexpected failures alike: a generic 503, and only a code or error type in the log.
    console.error('[admin-storage] Usage request failed:', error.code || error.name || 'Error')
    return sendJson(res, 503, { ok: false, code: 'STORAGE_USAGE_UNAVAILABLE', error: 'Storage usage data is temporarily unavailable.' })
  }
}
