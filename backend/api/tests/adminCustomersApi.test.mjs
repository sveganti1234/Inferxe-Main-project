/**
 * Administrator customer API: real-data account view, audited plan changes, input validation and
 * the admin-only gate (passthrough + token check). Uses an in-memory Supabase double: no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { handleAdminCustomerApi, netMonthSpend, parsePlanUpdate, summarizeCustomerUsage } from '../adminCustomersApi.js'
import { createAdminAuthMiddleware, createAdminToken } from '../../auth/adminAuth.js'
import { createSupabaseApiMiddleware } from '../supabaseApi.js'

const NOW = Date.parse('2026-11-18T12:00:00Z')

/**
 * Chainable query double: awaiting yields the table's rows. eq, gte and not(col, 'is', null) filter rows that
 * have that column (fixture rows without it pass, so short fixtures stay short); other calls are ignored.
 */
function fakeSupabase(tables, rpcResult = { data: { user_id: 'cust_1', tier: 'Pro' }, error: null }) {
  const calls = { rpc: [] }
  const builder = (allRows) => {
    let rows = allRows
    let single = false
    const keep = (col, ok) => { rows = rows.filter((r) => !(col in r) || ok(r[col])) }
    const q = new Proxy({}, {
      get(_, prop) {
        if (prop === 'then') {
          const result = single ? { data: rows[0] ?? null, error: null } : { data: rows, error: null }
          return (resolve) => resolve(result)
        }
        if (prop === 'maybeSingle') return () => { single = true; return q }
        if (prop === 'eq') return (col, v) => { keep(col, (x) => x === v); return q }
        if (prop === 'gte') return (col, v) => { keep(col, (x) => x >= v); return q }
        if (prop === 'not') return (col, op, v) => { if (op === 'is' && v === null) keep(col, (x) => x != null); return q }
        return () => q
      },
    })
    return q
  }
  return {
    calls,
    from: (table) => builder(tables[table] ?? []),
    rpc: async (name, args) => { calls.rpc.push({ name, args }); return rpcResult },
  }
}

function req(method, url, body) {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(r, { method, url, headers: { 'content-type': 'application/json' } })
  return r
}
function res() {
  return {
    statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k] = v },
    end(chunk = '') { this.body += chunk; this.done = true },
    json() { return JSON.parse(this.body) },
  }
}

const customer = { user_id: 'cust_1', full_name: 'Test Customer', email: 'c@example.test', role: 'customer', status: 'active', login_count: 4, last_login_at: '2026-11-17T10:00:00Z', organization_id: null, created_at: '2026-11-01T00:00:00Z' }

test('account view returns only recorded data and derives spend, budget and trial honestly', async () => {
  const supabase = fakeSupabase({
    profiles: [customer],
    wallets: [{ balance: '1500.50', currency: 'INR', low_balance_alert_level: 'NORMAL', updated_at: '2026-11-18T09:00:00Z' }],
    wallet_transactions: [
      { id: 't1', transaction_type: 'usage_charge', direction: 'debit', amount: '200', currency: 'INR', status: 'completed', created_at: '2026-11-10T00:00:00Z' },
      { id: 't2', transaction_type: 'usage_charge', direction: 'debit', amount: '-50', currency: 'INR', status: 'completed', created_at: '2026-11-11T00:00:00Z' },
    ],
    deployments: [{ id: 'd1', name: 'api', model_name: 'Llama', gpu_model: 'L40S', region: 'Mumbai', status: 'running', hourly_rate: '100', currency: 'INR' }],
    user_access_policies: [],
    workspace_settings: [{ monthly_budget: 10000, budget_configured: false }],
    customer_plans: [{ tier: 'Pro', trial_started_at: '2026-11-18T00:00:00Z', trial_ends_at: '2026-11-19T00:00:00Z' }],
    audit_logs: [{ id: 'a1', action: 'admin.wallet.credited', details: { administrator_email: 'admin@x.test', amount: 500 }, created_at: '2026-11-18T08:00:00Z' }],
    payment_orders: [{ id: 'IXW12345678', gateway: 'paytm', amount: '500.00', currency: 'INR', status: 'failed', result_code: '227', result_message: 'Bank declined', created_at: '2026-11-18T07:00:00Z' }],
  })
  const r = res()
  await handleAdminCustomerApi(req('GET', '/api/admin/customers/cust_1/account'), r, '/api/admin/customers/cust_1/account', { supabase, admin: { email: 'admin@x.test' }, now: NOW })
  assert.equal(r.statusCode, 200)
  const { account } = r.json()
  assert.equal(account.wallet.balance, 1500.5)
  assert.equal(account.spend.this_month, 250)
  assert.equal(account.spend.admin_spend_limit, null, 'no limit is not invented')
  assert.equal(account.spend.customer_budget, null, 'an unconfigured default budget is not shown')
  assert.equal(account.plan.trial_status, 'active')
  assert.equal(account.deployments[0].hourly_rate, 100)
  assert.equal(account.profile.login_count, 4)
  assert.equal(account.history[0].administrator_email, 'admin@x.test')
  assert.equal(account.payment_orders[0].status, 'failed')
  assert.equal(account.payment_orders[0].result_code, '227')
})

test('account view: no wallet → null (never a zero balance), unknown customer → 404', async () => {
  const empty = fakeSupabase({ profiles: [customer] })
  const r = res()
  await handleAdminCustomerApi(req('GET', '/x'), r, '/api/admin/customers/cust_1/account', { supabase: empty, admin: {}, now: NOW })
  const { account } = r.json()
  assert.equal(account.wallet, null)
  assert.equal(account.plan, null)
  assert.deepEqual(account.transactions, [])

  const missing = res()
  await handleAdminCustomerApi(req('GET', '/x'), missing, '/api/admin/customers/nobody/account', { supabase: fakeSupabase({ profiles: [] }), admin: {}, now: NOW })
  assert.equal(missing.statusCode, 404)
})

test('customer usage: GPU hours, charges without double counting, LLM totals that skip not_started and non-INR', () => {
  const warnings = []
  const u = summarizeCustomerUsage({
    now: NOW,
    deployments: [
      { id: 'd1', status: 'running', started_at: '2026-11-18T10:00:00Z' }, // active: runs until now → 2 h
      { id: 'd2', status: 'stopped', started_at: '2026-11-17T00:00:00Z', stopped_at: '2026-11-17T03:30:00Z' }, // 3.5 h
      { id: 'd3', status: 'failed' }, // never started: unknown, not zero
    ],
    orders: [
      { id: 'o1', item_name: 'L40S rental', total_cost: '300', currency: 'INR', status: 'completed', order_date: '2026-11-17T00:00:00Z' },
      { id: 'o2', item_name: 'Cancelled', total_cost: '999', currency: 'INR', status: 'cancelled' },
    ],
    usageRecords: [
      { id: 'u1', order_id: 'o1', gpu_model: 'L40S', amount: '300', currency: 'INR' }, // billed through o1: not counted again
      { id: 'u2', gpu_model: 'L40S', amount: '50', billable_amount: '40', currency: 'INR', recorded_at: '2026-11-18T11:00:00Z' },
      { id: 'u3', usage_kind: 'llm_inference', amount: '7', currency: 'INR' }, // not GPU
    ],
    requests: [
      { id: 'r1', model_name: 'llama', status: 'success', input_tokens: 10, output_tokens: 20, cost: '0.5', created_at: '2026-11-18T11:00:00Z' },
      { id: 'r2', model_name: 'llama', status: 'failed', input_tokens: 5, output_tokens: 0, cost: '0', created_at: '2026-11-18T10:00:00Z' },
      { id: 'r3', model_name: 'gpt', status: 'success', input_tokens: 1, output_tokens: 1, cost: '2', currency: 'USD', created_at: '2026-11-18T09:00:00Z' },
      { id: 'r4', model_name: 'llama', status: 'not_started', input_tokens: 99, cost: '9' },
    ],
    warnings,
  })
  assert.deepEqual(u.hoursById, { d1: 2, d2: 3.5, d3: null })
  assert.equal(u.gpu.total_gpu_hours, 5.5)
  assert.equal(u.gpu.active_deployments, 1)
  assert.equal(u.gpu.total_charges_inr, 340)
  assert.deepEqual(u.gpu.charges.map((c) => c.id), ['u2', 'o1'])
  assert.equal(u.llm.total_requests, 3)
  assert.equal(u.llm.successful_requests, 2)
  assert.equal(u.llm.failed_requests, 1)
  assert.equal(u.llm.input_tokens, 16)
  assert.equal(u.llm.total_cost_inr, 0.5, 'USD costs are not added to the ₹ total')
  assert.equal(u.llm.models[0].model, 'llama')
  assert.match(warnings[0], /USD/)

  const none = summarizeCustomerUsage({ now: NOW })
  assert.equal(none.gpu.total_gpu_hours, null, 'no deployments → unknown, never 0')
  assert.equal(none.gpu.total_charges_inr, null)
  assert.equal(none.llm.total_cost_inr, null)
})

test('account view: a missing usage table becomes a warning, not a failed account', async () => {
  const supabase = fakeSupabase({ profiles: [customer] })
  const from = supabase.from
  supabase.from = (table) => (table === 'inference_requests' ? { select: () => { throw Object.assign(new Error('relation does not exist'), { code: '42P01' }) } } : from(table))
  const r = res()
  await handleAdminCustomerApi(req('GET', '/x'), r, '/api/admin/customers/cust_1/account', { supabase, admin: {}, now: NOW })
  assert.equal(r.statusCode, 200)
  const { account } = r.json()
  assert.equal(account.llm_usage.total_requests, 0)
  assert.equal(account.access_policy, null)
  assert.ok(account.warnings.some((w) => w.startsWith('LLM requests')))
})

test('plan change: validated, sent atomically with the admin identity and reason, 404 for non-customers', async () => {
  const supabase = fakeSupabase({})
  const r = res()
  const body = { tier: ' Pro ', trial_started_at: '2026-11-18T00:00:00Z', trial_ends_at: '2026-12-18T00:00:00Z', reason: 'Pilot agreement' }
  await handleAdminCustomerApi(req('PUT', '/x', body), r, '/api/admin/customers/cust_1/plan', { supabase, admin: { email: 'admin@x.test' }, now: NOW })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(supabase.calls.rpc[0], {
    name: 'admin_set_customer_plan',
    args: { p_user_id: 'cust_1', p_tier: 'Pro', p_trial_started_at: '2026-11-18T00:00:00.000Z', p_trial_ends_at: '2026-12-18T00:00:00.000Z', p_admin_email: 'admin@x.test', p_reason: 'Pilot agreement' },
  })

  const notFound = res()
  await handleAdminCustomerApi(req('PUT', '/x', body), notFound, '/api/admin/customers/x/plan', { supabase: fakeSupabase({}, { data: null, error: { code: 'P0002' } }), admin: { email: 'a@x.test' } })
  assert.equal(notFound.statusCode, 404)
})

test('plan validation rejects missing reason, end before start, start without end and long tiers', () => {
  assert.throws(() => parsePlanUpdate({ tier: 'Pro' }), /reason/)
  assert.throws(() => parsePlanUpdate({ reason: 'ok!', trial_started_at: '2026-12-01', trial_ends_at: '2026-11-01' }), /after/)
  assert.throws(() => parsePlanUpdate({ reason: 'ok!', trial_started_at: '2026-12-01' }), /end date/)
  assert.throws(() => parsePlanUpdate({ reason: 'ok!', tier: 'x'.repeat(65) }), /64/)
  assert.throws(() => parsePlanUpdate({ reason: 'ok!', trial_ends_at: 'not a date' }), /valid date/)
  assert.deepEqual(parsePlanUpdate({ reason: ' clear ', tier: '' }), { tier: null, trialStartedAt: null, trialEndsAt: null, reason: 'clear' })
})

test('admin gate: only the account and plan routes pass the admin auth middleware, and they require an admin session', async () => {
  process.env.ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || 'x'.repeat(48)
  const admin = createAdminAuthMiddleware({ disableRateLimit: true })
  for (const path of ['/api/admin/customers/cust_1/account', '/api/admin/customers/cust_1/plan']) {
    let passed = false
    await admin(req('GET', path), res(), () => { passed = true })
    assert.equal(passed, true, `${path} must reach the customer account API`)
  }
  for (const path of ['/api/admin/customers/summary', '/api/admin/customers']) {
    let passed = false
    const r = res()
    await admin(req('GET', path), r, () => { passed = true })
    assert.equal(passed, false, `${path} stays with the admin auth server's customer routes`)
    assert.equal(r.statusCode, 401, 'and still requires an administrator session')
  }

  const api = createSupabaseApiMiddleware()
  const noToken = res()
  await api(req('GET', '/api/admin/customers/cust_1/account'), noToken, () => {})
  assert.equal(noToken.statusCode, 401)

  const customerToken = createAdminToken({ sub: 'cust_1', role: 'customer', exp: Math.floor(Date.now() / 1000) + 600 }, process.env.ADMIN_SESSION_SECRET)
  const asCustomer = req('PUT', '/api/admin/customers/cust_1/plan', { reason: 'self-upgrade' })
  asCustomer.headers.authorization = `Bearer ${customerToken}`
  const denied = res()
  await api(asCustomer, denied, () => {})
  assert.ok([401, 403].includes(denied.statusCode), `a token without the admin role is rejected (got ${denied.statusCode})`)
})

const debit = (id, amount, currency = 'INR') => ({ id, amount, currency })
const refund = (parent, amount) => ({ amount, parent_transaction_id: parent })

test('month spend: no refund, partial, full and several refunds net per debit; unlinked credits never count', () => {
  const debits = [debit('d1', '200'), debit('d2', '100'), debit('d3', '300'), debit('d4', '80')]
  assert.equal(netMonthSpend(debits, [], 'INR'), 680, 'no refund')
  assert.equal(netMonthSpend(debits, [refund('d1', '50')], 'INR'), 630, 'partial refund')
  assert.equal(netMonthSpend(debits, [refund('d2', '100')], 'INR'), 580, 'full refund')
  assert.equal(netMonthSpend(debits, [refund('d3', '100'), refund('d3', '120.5')], 'INR'), 459.5, 'several refunds of one debit')
  assert.equal(netMonthSpend(debits, [refund(null, '500'), refund('older_debit', '500')], 'INR'), 680, 'unlinked or other-month credits')
  assert.equal(netMonthSpend([debit('d1', '200')], [refund('d1', '150'), refund('d1', '150')], 'INR'), 0, 'never below 0')
  assert.equal(netMonthSpend([debit('d1', '200'), debit('u1', '10', 'USD')], [refund('d1', '20')], 'INR'), 180, 'other currencies excluded')
})

test('account view subtracts linked refunds from this month\'s debits and ignores top-ups and other credits', async () => {
  const tx = (id, direction, amount, extra = {}) => ({ id, user_id: 'cust_1', transaction_type: direction === 'debit' ? 'usage_charge' : 'refund', direction, amount, currency: 'INR', status: 'completed', created_at: '2026-11-10T00:00:00Z', parent_transaction_id: null, ...extra })
  const supabase = fakeSupabase({
    profiles: [customer],
    wallets: [{ balance: '100', currency: 'INR' }],
    wallet_transactions: [
      tx('d1', 'debit', '200'),
      tx('d2', 'debit', '100'),
      tx('d3', 'debit', '300'),
      tx('r1', 'credit', '50', { parent_transaction_id: 'd1' }),
      tx('r2', 'credit', '100', { parent_transaction_id: 'd2', created_at: '2026-11-12T00:00:00Z' }),
      tx('r3', 'credit', '40', { parent_transaction_id: 'd3' }),
      tx('r4', 'credit', '60', { parent_transaction_id: 'd3' }),
      tx('r5', 'credit', '25', { parent_transaction_id: 'd3', status: 'failed' }),
      tx('top', 'credit', '1000', { transaction_type: 'topup' }),
      tx('old', 'debit', '999', { created_at: '2026-10-30T00:00:00Z' }),
      tx('r6', 'credit', '30', { parent_transaction_id: 'old' }),
      tx('other', 'debit', '500', { user_id: 'cust_2' }),
    ],
  })
  const r = res()
  await handleAdminCustomerApi(req('GET', '/x'), r, '/api/admin/customers/cust_1/account', { supabase, admin: {}, now: NOW })
  assert.equal(r.statusCode, 200)
  // d1 200-50, d2 fully refunded, d3 300-40-60 (the failed refund does not count); top-up, last month and other customers ignored
  assert.equal(r.json().account.spend.this_month, 350)
})
