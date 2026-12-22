/**
 * Administrator customer account APIs, served from Supabase:
 *  - GET  /api/admin/customers/:id/account  profile, wallet, transactions, deployments, spend,
 *                                           limits, plan and audit history (real records only)
 *  - PUT  /api/admin/customers/:id/plan     atomic, audited plan/trial change (admin_set_customer_plan)
 * The other /api/admin/customers/* routes (summary, list, details, export, backup, restore, sync) are
 * served by auth/adminAuth.js from database/supabaseCustomerService.js; adminAuth passes only these
 * two through. Callers are verified administrators (handleAdminApi in supabaseApi.js).
 * Wallet credits are NOT here: they go through the notifications service (one atomic wallet ledger),
 * which records the credit and its audit_logs row in the same transaction.
 */
import { readCustomerJsonBody } from '../auth/customerAuth.js'
import { insertCustomerNotificationSafe } from './supabaseApi.js'
import { safeSelect } from './adminConsoleApi.js'
import { toAccountStatus } from '../lib/accountStatus.js'

const CUSTOMER_PROFILE_SELECT =
  'user_id, full_name, email, username, role, status, auth_provider, phone_number, last_active_at, last_login_at, login_count, organization_id, created_at, updated_at'
// Usage reads are capped per customer; reaching a cap adds a warning (safeSelect) so totals are never shown as complete.
const USAGE_ROW_LIMIT = 2000
const USAGE_BASE_SELECT = 'id, deployment_id, order_id, gpu_model, duration_seconds, amount, currency, recorded_at, metadata'
const INFERENCE_BASE_SELECT = 'id, model_name, provider_name, input_tokens, output_tokens, latency_ms, status, cost, created_at'
const ACTIVE_DEPLOY_STATUSES = new Set(['running', 'provisioning'])
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000
const ACCOUNT_AUDIT_ACTIONS = ['admin.wallet.credited', 'admin.plan.updated', 'admin.customer.updated', 'admin.customer.invited']
const MAX_TIER_LENGTH = 64

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function badRequest(message) {
  const error = new Error(message)
  error.statusCode = 400
  return error
}

function getActivityStatus(lastActiveAt, now) {
  const lastActiveTime = typeof lastActiveAt === 'string' ? Date.parse(lastActiveAt) : NaN
  return Number.isFinite(lastActiveTime) && lastActiveTime <= now && now - lastActiveTime < FIVE_DAYS_MS
    ? 'Active'
    : 'Inactive'
}

const str = (value) => (typeof value === 'string' && value ? value : null)

function mapCustomerProfile(profile, organizationName, now) {
  const lastActiveAt = str(profile.last_active_at)
  return {
    customer_id: profile.user_id,
    cognito_sub: profile.user_id,
    full_name: typeof profile.full_name === 'string' ? profile.full_name : '',
    email: typeof profile.email === 'string' ? profile.email : '',
    phone_number: str(profile.phone_number),
    organization: organizationName || null,
    role: typeof profile.role === 'string' ? profile.role : 'customer',
    auth_provider: str(profile.auth_provider),
    registration_date: typeof profile.created_at === 'string' ? profile.created_at : '',
    last_login_at: str(profile.last_login_at),
    last_active_at: lastActiveAt,
    last_heartbeat_at: null,
    account_status: toAccountStatus(profile.status),
    activity_status: getActivityStatus(lastActiveAt, now),
    login_count: Number.isInteger(profile.login_count) ? profile.login_count : null,
    created_at: typeof profile.created_at === 'string' ? profile.created_at : '',
    updated_at: str(profile.updated_at),
  }
}

const finite = (value) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * Net spend this month, as migration 046 counts it: each completed debit minus the completed credits linked to
 * it by parent_transaction_id (refunds; 033/036 keep them the same customer's and never above the debit), never
 * below 0 per debit. Credits without a link to one of these debits (top-ups, adjustments) are ignored.
 */
export function netMonthSpend(debits, linkedCredits, currency) {
  const refunded = new Map()
  for (const c of linkedCredits || []) {
    if (!c.parent_transaction_id) continue
    refunded.set(c.parent_transaction_id, (refunded.get(c.parent_transaction_id) || 0) + Math.abs(finite(c.amount) ?? 0))
  }
  return (debits || [])
    .filter((t) => (str(t.currency)?.trim() || 'INR') === currency)
    .reduce((sum, t) => sum + Math.max(0, Math.abs(finite(t.amount) ?? 0) - (refunded.get(t.id) || 0)), 0)
}

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits

/**
 * One customer's GPU and LLM usage from their own records, with the same rules as the Admin Console
 * (adminConsoleApi.js): runtime ends at the stop time, now while active, else the last update; GPU charges are
 * non-cancelled orders plus metered GPU usage not already billed through one of those orders; LLM figures skip
 * requests that never reached a provider (not_started). Totals are INR only: other currencies add a warning.
 */
export function summarizeCustomerUsage({ deployments = [], orders = [], usageRecords = [], requests = [], now, warnings = [] }) {
  const nonInr = new Set()
  const inr = (amount, currency) => {
    const code = (str(currency)?.trim() || 'INR').toUpperCase()
    if (code === 'INR') return amount ?? 0
    nonInr.add(code)
    return 0
  }

  const runtimeHours = (d) => {
    const status = (str(d.status) || '').toLowerCase()
    const start = Date.parse(d.started_at || d.created_at || '')
    const stop = Date.parse(d.stopped_at || '')
    const end = Number.isFinite(stop) ? stop : ACTIVE_DEPLOY_STATUSES.has(status) ? now : Date.parse(d.updated_at || '') || start
    return Number.isFinite(start) && end > start ? round((end - start) / 3_600_000, 2) : Number.isFinite(start) ? 0 : null
  }
  const hoursById = Object.fromEntries(deployments.map((d) => [d.id, runtimeHours(d)]))

  const gpuOrders = orders.filter((o) => (str(o.status) || '').toLowerCase() !== 'cancelled')
  const orderIds = new Set(gpuOrders.map((o) => o.id).filter(Boolean))
  const usageCost = (u) => finite(u.billable_amount) ?? finite(u.amount)
  const metered = usageRecords.filter((u) => {
    const kind = String(u.usage_kind || u.metadata?.kind || '').toLowerCase()
    const isGpu = kind === 'gpu' || kind === 'gpu_runtime' || Boolean(u.gpu_model) || Boolean(u.deployment_id)
    return isGpu && !(u.order_id && orderIds.has(u.order_id))
  })
  const charges = [
    ...gpuOrders.map((o) => ({
      id: o.id,
      kind: 'order',
      label: str(o.item_name) || 'GPU rental',
      reference: str(o.order_number),
      deployment_id: str(o.deployment_id),
      duration_minutes: finite(o.duration_minutes),
      amount: finite(o.total_cost),
      currency: (str(o.currency)?.trim() || 'INR').toUpperCase(),
      status: (str(o.status) || 'pending').toLowerCase(),
      created_at: str(o.order_date) || str(o.created_at),
    })),
    ...metered.map((u) => {
      const secs = finite(u.billable_seconds) ?? finite(u.duration_seconds)
      return {
        id: u.id,
        kind: 'metered_usage',
        label: `${str(u.gpu_model) || 'GPU'} runtime`,
        reference: null,
        deployment_id: str(u.deployment_id),
        duration_minutes: secs === null ? null : round(secs / 60, 1),
        amount: usageCost(u),
        currency: (str(u.currency)?.trim() || 'INR').toUpperCase(),
        status: (str(u.billing_status) || str(u.metadata?.billing_status) || 'recorded').toLowerCase(),
        created_at: str(u.recorded_at),
      }
    }),
  ].sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0))
  const knownHours = Object.values(hoursById).filter((h) => h !== null)

  const effective = requests
    .map((r) => ({ ...r, status: (str(r.status) || 'unknown').toLowerCase() }))
    .filter((r) => r.status !== 'not_started')
    .sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0))
  const tokens = (v) => Math.max(0, Number(v) || 0)
  const byModel = new Map()
  for (const r of effective) {
    const model = str(r.model_name) || str(r.requested_model) || 'unknown'
    const m = byModel.get(model) || { model, provider: str(r.provider_name), requests: 0, failed: 0, input_tokens: 0, output_tokens: 0, cost: 0, last_used_at: null }
    m.requests += 1
    if (['failed', 'error', 'interrupted'].includes(r.status)) m.failed += 1
    m.input_tokens += tokens(r.input_tokens)
    m.output_tokens += tokens(r.output_tokens)
    m.cost += inr(finite(r.cost), r.currency)
    m.last_used_at ??= str(r.created_at)
    byModel.set(model, m)
  }
  const models = [...byModel.values()].map((m) => ({ ...m, cost: round(m.cost, 4) })).sort((a, b) => b.requests - a.requests)
  const sum = (key) => models.reduce((s, m) => s + m[key], 0)

  if (nonInr.size > 0) warnings.push(`Amounts in ${[...nonInr].join(', ')} are excluded from ₹ totals (no exchange rate is applied).`)

  return {
    hoursById,
    gpu: {
      total_deployments: deployments.length,
      active_deployments: deployments.filter((d) => ACTIVE_DEPLOY_STATUSES.has((str(d.status) || '').toLowerCase())).length,
      total_gpu_hours: knownHours.length ? round(knownHours.reduce((s, h) => s + h, 0), 2) : null,
      total_charges_inr: charges.length ? round(charges.reduce((s, c) => s + inr(c.amount, c.currency), 0), 2) : null,
      charges: charges.slice(0, 50),
    },
    llm: {
      total_requests: effective.length,
      successful_requests: effective.filter((r) => r.status === 'success').length,
      failed_requests: sum('failed'),
      input_tokens: sum('input_tokens'),
      output_tokens: sum('output_tokens'),
      total_cost_inr: effective.length ? round(sum('cost'), 4) : null,
      models,
      recent_requests: effective.slice(0, 25).map((r) => ({
        id: r.id,
        model: str(r.model_name) || str(r.requested_model) || 'unknown',
        provider: str(r.provider_name),
        status: r.status,
        input_tokens: tokens(r.input_tokens),
        output_tokens: tokens(r.output_tokens),
        latency_ms: finite(r.latency_ms),
        cost: finite(r.cost),
        currency: (str(r.currency)?.trim() || 'INR').toUpperCase(),
        created_at: str(r.created_at),
      })),
    },
  }
}

async function getCustomerProfile(supabase, customerId) {
  const result = await supabase.from('profiles').select(CUSTOMER_PROFILE_SELECT).eq('user_id', customerId).eq('role', 'customer').maybeSingle()
  if (result.error) throw result.error
  return result.data || null
}

/** Everything an administrator needs about one customer, from real records only. */
async function getCustomerAccount(supabase, customerId, now) {
  const profile = await getCustomerProfile(supabase, customerId)
  if (!profile) return null
  const monthStart = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString()

  const warnings = []
  const [organization, wallet, transactions, monthDebits, monthRefunds, deployments, policy, budget, plan, history, paymentOrders, orders, usageRecords, requests] = await Promise.all([
    profile.organization_id
      ? supabase.from('organizations').select('id, name').eq('id', profile.organization_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.from('wallets').select('balance, currency, low_balance_alert_level, updated_at').eq('user_id', customerId).maybeSingle(),
    supabase
      .from('wallet_transactions')
      .select('id, transaction_type, direction, amount, currency, status, description, balance_after, created_at')
      .eq('user_id', customerId)
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('wallet_transactions')
      .select('id, amount, currency')
      .eq('user_id', customerId)
      .eq('direction', 'debit')
      .eq('status', 'completed')
      .gte('created_at', monthStart),
    // A refund is always created after its debit, so this month's debits can only have refunds from this month on.
    supabase
      .from('wallet_transactions')
      .select('amount, parent_transaction_id')
      .eq('user_id', customerId)
      .eq('direction', 'credit')
      .eq('status', 'completed')
      .not('parent_transaction_id', 'is', null)
      .gte('created_at', monthStart),
    supabase
      .from('deployments')
      .select('id, name, model_name, gpu_model, region, status, hourly_rate, currency, started_at, stopped_at, created_at, updated_at')
      .eq('user_id', customerId)
      .order('created_at', { ascending: false }),
    supabase
      .from('user_access_policies')
      .select('monthly_spend_limit, model_access, selected_models, provider_access, selected_providers, api_access, analytics_access, rate_limit').eq('user_id', customerId).maybeSingle(),
    supabase.from('workspace_settings').select('monthly_budget, budget_configured').eq('user_id', customerId).maybeSingle(),
    supabase.from('customer_plans').select('tier, trial_started_at, trial_ends_at, updated_at').eq('user_id', customerId).maybeSingle(),
    supabase
      .from('audit_logs')
      .select('id, action, details, created_at')
      .eq('target_id', customerId)
      .in('action', ACCOUNT_AUDIT_ACTIONS)
      .order('created_at', { ascending: false })
      .limit(50),
    Promise.resolve(
      supabase
        .from('payment_orders')
        .select('id, gateway, amount, currency, status, gateway_txn_id, result_code, result_message, credited_at, created_at, updated_at')
        .eq('user_id', customerId)
        .order('created_at', { ascending: false })
        .limit(50),
    ).catch(() => ({ data: [], error: null })),
    safeSelect(
      () => supabase.from('orders').select('id, order_number, deployment_id, item_name, duration_minutes, total_cost, currency, status, order_date, created_at').eq('user_id', customerId).order('order_date', { ascending: false }).limit(USAGE_ROW_LIMIT),
      { warnings, label: 'GPU rental orders', limit: USAGE_ROW_LIMIT },
    ),
    safeSelect(
      () => supabase.from('usage_records').select(`${USAGE_BASE_SELECT}, usage_kind, billable_seconds, billable_amount, billing_status`).eq('user_id', customerId).order('recorded_at', { ascending: false }).limit(USAGE_ROW_LIMIT),
      {
        warnings,
        label: 'Metered GPU usage',
        limit: USAGE_ROW_LIMIT,
        fallbackQueryFn: () => supabase.from('usage_records').select(USAGE_BASE_SELECT).eq('user_id', customerId).order('recorded_at', { ascending: false }).limit(USAGE_ROW_LIMIT),
      },
    ),
    safeSelect(
      () => supabase.from('inference_requests').select(`${INFERENCE_BASE_SELECT}, requested_model, currency`).eq('user_id', customerId).order('created_at', { ascending: false }).limit(USAGE_ROW_LIMIT),
      {
        warnings,
        label: 'LLM requests',
        limit: USAGE_ROW_LIMIT,
        fallbackQueryFn: () => supabase.from('inference_requests').select(INFERENCE_BASE_SELECT).eq('user_id', customerId).order('created_at', { ascending: false }).limit(USAGE_ROW_LIMIT),
      },
    ),
  ])
  for (const r of [organization, wallet, transactions, monthDebits, monthRefunds, deployments, policy, budget, plan, history]) {
    if (r.error) throw r.error
  }
  const paymentOrderRows = paymentOrders && !paymentOrders.error && Array.isArray(paymentOrders.data) ? paymentOrders.data : []

  const walletCurrency = str(wallet.data?.currency)?.trim() || null
  const spendCurrency = walletCurrency || 'INR'
  const monthSpend = netMonthSpend(monthDebits.data, monthRefunds.data, spendCurrency)
  const trialEnds = plan.data?.trial_ends_at ? Date.parse(plan.data.trial_ends_at) : NaN
  const usage = summarizeCustomerUsage({ deployments: deployments.data || [], orders, usageRecords, requests, now, warnings })
  const p = policy.data
  const listOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])

  return {
    profile: mapCustomerProfile(profile, organization.data?.name || null, now),
    wallet: wallet.data
      ? {
          balance: finite(wallet.data.balance),
          currency: walletCurrency,
          low_balance_alert_level: str(wallet.data.low_balance_alert_level),
          updated_at: str(wallet.data.updated_at),
        }
      : null,
    transactions: (transactions.data || []).map((t) => ({
      id: t.id,
      type: str(t.transaction_type),
      direction: str(t.direction),
      amount: finite(t.amount),
      currency: str(t.currency)?.trim() || null,
      status: str(t.status),
      description: str(t.description),
      balance_after: finite(t.balance_after),
      created_at: str(t.created_at),
    })),
    payment_orders: paymentOrderRows.map((p) => ({
      id: p.id,
      gateway: str(p.gateway) || 'paytm',
      amount: finite(p.amount),
      currency: str(p.currency)?.trim() || 'INR',
      status: str(p.status),
      gateway_txn_id: str(p.gateway_txn_id),
      result_code: str(p.result_code),
      result_message: str(p.result_message),
      credited_at: str(p.credited_at),
      created_at: str(p.created_at),
      updated_at: str(p.updated_at),
    })),
    spend: {
      month_start: monthStart,
      currency: spendCurrency,
      this_month: monthSpend,
      admin_spend_limit: finite(policy.data?.monthly_spend_limit),
      customer_budget: budget.data?.budget_configured === true ? finite(budget.data.monthly_budget) : null,
    },
    deployments: (deployments.data || []).map((d) => ({
      id: d.id,
      name: str(d.name) || 'Untitled deployment',
      model: str(d.model_name),
      gpu: str(d.gpu_model),
      region: str(d.region),
      status: str(d.status),
      hourly_rate: finite(d.hourly_rate),
      currency: str(d.currency)?.trim() || null,
      started_at: str(d.started_at),
      stopped_at: str(d.stopped_at),
      runtime_hours: usage.hoursById[d.id] ?? null,
      created_at: str(d.created_at),
    })),
    gpu_usage: usage.gpu,
    llm_usage: usage.llm,
    // null: no access policy row, so the platform defaults apply (none is invented here).
    access_policy: p
      ? {
          model_access: str(p.model_access),
          selected_models: listOf(p.selected_models),
          provider_access: str(p.provider_access),
          selected_providers: listOf(p.selected_providers),
          api_access: typeof p.api_access === 'boolean' ? p.api_access : null,
          analytics_access: typeof p.analytics_access === 'boolean' ? p.analytics_access : null,
          rate_limit: str(p.rate_limit),
        }
      : null,
    warnings,
    plan: plan.data
      ? {
          tier: str(plan.data.tier),
          trial_started_at: str(plan.data.trial_started_at),
          trial_ends_at: str(plan.data.trial_ends_at),
          trial_status: Number.isFinite(trialEnds) ? (now < trialEnds ? 'active' : 'expired') : 'none',
          updated_at: str(plan.data.updated_at),
        }
      : null,
    history: (history.data || []).map((h) => ({
      id: h.id,
      action: h.action,
      administrator_email: str(h.details?.administrator_email),
      details: h.details || {},
      created_at: str(h.created_at),
    })),
  }
}

function parseOptionalDate(value, field) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw badRequest(`${field} must be a valid date.`)
  return new Date(value).toISOString()
}

/** Validate a plan change body: { tier, trial_started_at, trial_ends_at, reason }. */
export function parsePlanUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid plan update.')
  let tier = null
  if (body.tier !== null && body.tier !== undefined) {
    if (typeof body.tier !== 'string') throw badRequest('Tier must be text.')
    tier = body.tier.trim() || null
    if (tier && tier.length > MAX_TIER_LENGTH) throw badRequest(`Tier must be at most ${MAX_TIER_LENGTH} characters.`)
  }
  const trialStartedAt = parseOptionalDate(body.trial_started_at, 'Trial start')
  const trialEndsAt = parseOptionalDate(body.trial_ends_at, 'Trial end')
  if (trialStartedAt && !trialEndsAt) throw badRequest('A trial needs an end date.')
  if (trialStartedAt && trialEndsAt && Date.parse(trialEndsAt) <= Date.parse(trialStartedAt)) {
    throw badRequest('Trial end must be after the trial start.')
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (reason.length < 3 || reason.length > 500) throw badRequest('Please give a reason (3–500 characters) for the audit history.')
  return { tier, trialStartedAt, trialEndsAt, reason }
}

function decodeId(raw) {
  try {
    const id = decodeURIComponent(raw)
    if (!id || id.length > 128) throw new Error('bad')
    return id
  } catch {
    throw badRequest('Invalid customer identifier.')
  }
}

export async function handleAdminCustomerApi(req, res, path, { supabase, admin, now = Date.now() }) {
  const accountMatch = path.match(/^\/api\/admin\/customers\/([^/]+)\/account$/)
  if (accountMatch && req.method === 'GET') {
    const account = await getCustomerAccount(supabase, decodeId(accountMatch[1]), now)
    if (!account) return sendJson(res, 404, { ok: false, error: 'Customer profile was not found.' })
    return sendJson(res, 200, { ok: true, account })
  }

  const planMatch = path.match(/^\/api\/admin\/customers\/([^/]+)\/plan$/)
  if (planMatch && req.method === 'PUT') {
    const customerId = decodeId(planMatch[1])
    const update = parsePlanUpdate(await readCustomerJsonBody(req))
    const adminEmail = typeof admin?.email === 'string' && admin.email ? admin.email : str(admin?.sub)
    const result = await supabase.rpc('admin_set_customer_plan', {
      p_user_id: customerId,
      p_tier: update.tier,
      p_trial_started_at: update.trialStartedAt,
      p_trial_ends_at: update.trialEndsAt,
      p_admin_email: adminEmail,
      p_reason: update.reason,
    })
    if (result.error) {
      if (result.error.code === 'P0002') return sendJson(res, 404, { ok: false, error: 'Customer profile was not found.' })
      if (result.error.code === '22023' || result.error.code === '23514') return sendJson(res, 400, { ok: false, error: 'The plan change is not valid.' })
      throw result.error
    }

    await insertCustomerNotificationSafe(supabase, {
      userId: customerId,
      title: 'Subscription Plan Updated',
      message: update.tier
        ? `Your subscription plan has been updated to the ${update.tier} tier by an administrator.`
        : 'Your subscription plan has been updated by an administrator.',
      notificationType: 'PLAN_UPDATE',
      metadata: {
        tier: update.tier,
        reason: update.reason,
        trial_started_at: update.trialStartedAt,
        trial_ends_at: update.trialEndsAt,
        administrator_email: adminEmail,
      },
    })

    return sendJson(res, 200, { ok: true, plan: result.data })
  }

  return sendJson(res, 404, { ok: false, error: 'Administrator customer API route not found.' })
}
