import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

// Customer orders: GPU time is bought through the deployment service (Deployments page), which creates and settles the
// order. The old Node checkout (POST /api/customer/orders and /quote) is retired (410). Existing orders stay readable;
// legacy wallet orders are cancelled through the wallet service (8002); deployment-linked orders belong to the deployment.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
process.env.NOTIFICATIONS_INTERNAL_SECRET = 'test-only-internal-secret'
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')

const LISTING = { id: '11111111-1111-4111-8111-111111111111', name: 'RTX 4090', gpu_model: 'RTX 4090', vram: '24 GB', region: 'Mumbai', hourly_price: '275.00', currency: 'INR', status: 'available' }
const USD_LISTING = { ...LISTING, id: '22222222-2222-4222-8222-222222222222', currency: 'USD' }
const PAUSED_LISTING = { ...LISTING, id: '33333333-3333-4333-8333-333333333333', status: 'paused' }

function fakeSupabase() {
  const deployments = [
    { id: 'dep-mine', user_id: 'sub-a' },
    { id: 'dep-other', user_id: 'sub-b' },
  ]
  const listings = [LISTING, USD_LISTING, PAUSED_LISTING]
  const inserted = []
  const updates = []
  return {
    inserted,
    updates,
    from(table) {
      const st = { filters: {}, payload: null, update: null }
      const run = async () => {
        if (table === 'profiles') return { data: { user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }, error: null }
        if (table === 'gpu_listings') return { data: listings.find((l) => l.id === st.filters.id) ?? null, error: null }
        if (table === 'deployments' && st.payload) {
          inserted.push(st.payload)
          return { data: st.payload, error: null }
        }
        if (table === 'deployments') {
          const hit = deployments.find((d) => Object.entries(st.filters).every(([f, v]) => d[f] === v))
          return { data: hit ?? null, error: null }
        }
        if (table === 'orders' && st.payload) {
          inserted.push(st.payload)
          return { data: st.payload, error: null }
        }
        if (table === 'orders' && st.update) {
          updates.push({ filters: st.filters, update: st.update })
          return { data: { ...inserted.at(-1), ...st.update }, error: null }
        }
        return { data: [], error: null }
      }
      const q = {
        select() { return q }, eq(f, v) { st.filters[f] = v; return q }, in() { return q }, order() { return q }, limit() { return q },
        insert(p) { st.payload = p; return q }, update(p) { st.update = p; return q },
        maybeSingle: run, single: run, then(res, rej) { return run().then(res, rej) },
      }
      return q
    },
  }
}

/** Stub the wallet service: `reply` is (body) => [status, json] or an Error to throw. Records every call. */
function stubWallet(reply) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('/api/wallet/internal/order-')) return original(url, init)
    const body = JSON.parse(init.body)
    calls.push({ url: String(url), headers: init.headers, body })
    const out = typeof reply === 'function' ? reply(body) : reply
    if (out instanceof Error) throw out
    return new Response(JSON.stringify(out[1]), { status: out[0], headers: { 'content-type': 'application/json' } })
  }
  return { calls, restore() { globalThis.fetch = original } }
}

async function post(supabase, url, body) {
  const mw = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-a' }), supabase })
  const req = Readable.from([JSON.stringify(body)])
  Object.assign(req, { method: 'POST', url, headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  const errors = console.error
  console.error = () => {}
  try { await mw(req, res, () => {}) } finally { console.error = errors }
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}
const order = (extra = {}) => ({ listing_id: LISTING.id, duration_hours: 24, payment_method: 'card', ...extra })

test('the old checkout is retired: quote and order creation return 410 and insert or charge nothing', async () => {
  const supabase = fakeSupabase()
  const wallet = stubWallet(() => new Error('must not be called'))
  try {
    for (const url of ['/api/customer/orders', '/api/customer/orders/quote']) {
      for (const body of [order(), order({ payment_method: 'wallet', coupon_code: 'INFERXE10' })]) {
        const r = await post(supabase, url, body)
        assert.equal(r.status, 410, url)
        assert.equal(r.body.code, 'gpu_checkout_retired')
        assert.match(r.body.error, /Deployments page/)
      }
    }
    assert.equal(supabase.inserted.length, 0)
    assert.equal(supabase.updates.length, 0)
    assert.equal(wallet.calls.length, 0)
  } finally { wallet.restore() }
})

test('deployment currency must be a three-letter code (400, nothing inserted)', async () => {
  const supabase = fakeSupabase()
  const r = await post(supabase, '/api/customer/deployments', { name: 'ep', model_name: 'm', gpu_model: 'g', currency: 'RUPEE' })
  assert.equal(r.status, 400)
  assert.match(r.body.error, /currency/)
  assert.equal(supabase.inserted.length, 0)
})

// Regression: deployments.hourly_rate overflowed in the database (22003) and returned 503; non-numbers and negatives
// were silently replaced by 60. Out-of-range input is now a 400 before any insert. The column is numeric(14,4) since
// migration 021, so the maximum is 9999999999.9999. NaN and Infinity cannot reach the handler: JSON turns them into null.
test('deployment hourly_rate: invalid or out-of-range values return 400 and insert nothing', async () => {
  const supabase = fakeSupabase()
  const base = { name: 'ep', model_name: 'm', gpu_model: 'g' }
  for (const hourly_rate of [1e12, 10000000000, 9999999999.99995, -0.01, -0.0001, '60', '0.165', true, {}, []]) {
    const r = await post(supabase, '/api/customer/deployments', { ...base, hourly_rate })
    assert.equal(r.status, 400, `hourly_rate ${JSON.stringify(hourly_rate)}`)
    assert.match(r.body.error, /hourly_rate/)
  }
  assert.equal(supabase.inserted.length, 0)
})

test('deployment hourly_rate: valid values are kept unrounded, missing still defaults to 60', async () => {
  const supabase = fakeSupabase()
  const base = { name: 'ep', model_name: 'm', gpu_model: 'g' }
  const valid = [0, 0.004, 0.01, 0.165, 150, 9999999999.99, 9999999999.999, 9999999999.9999]
  for (const hourly_rate of valid) {
    assert.equal((await post(supabase, '/api/customer/deployments', { ...base, hourly_rate })).status, 201, `hourly_rate ${hourly_rate}`)
  }
  assert.equal((await post(supabase, '/api/customer/deployments', base)).status, 201)
  assert.equal((await post(supabase, '/api/customer/deployments', { ...base, hourly_rate: null })).status, 201)
  assert.deepEqual(supabase.inserted.map((d) => d.hourly_rate), [...valid, 60, 60])
})

test('deployment hourly_rate keeps sub-cent USD and INR prices with their currency', async () => {
  const supabase = fakeSupabase()
  const base = { name: 'ep', model_name: 'm', gpu_model: 'g' }
  assert.equal((await post(supabase, '/api/customer/deployments', { ...base, hourly_rate: 0.165, currency: 'usd' })).status, 201)
  assert.equal((await post(supabase, '/api/customer/deployments', { ...base, hourly_rate: 0.004, currency: 'USD' })).status, 201)
  assert.equal((await post(supabase, '/api/customer/deployments', { ...base, hourly_rate: 41.25 })).status, 201)
  assert.deepEqual(supabase.inserted.map((d) => [d.hourly_rate, d.currency]), [[0.165, 'USD'], [0.004, 'USD'], [41.25, 'INR']])
})

function patchSupabase(storedOrder) {
  let updated = null
  return {
    get updated() { return updated },
    from(table) {
      const st = { filters: {} }
      const profile = { data: { user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }, error: null }
      const q = {
        select() { return q }, eq(f, v) { st.filters[f] = v; return q },
        update(p) { updated = p; return q },
        maybeSingle: async () => (table === 'profiles' ? profile : st.filters.user_id !== 'sub-a' ? { data: null, error: null }
          : updated ? { data: { id: 'o1', ...updated }, error: null }
          : { data: storedOrder, error: null }),
        single: async () => profile,
        then(res, rej) { return Promise.resolve({ data: [], error: null }).then(res, rej) },
      }
      return q
    },
  }
}

async function patchOrder(supabase, body) {
  const mw = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-a' }), supabase })
  const req = Readable.from([JSON.stringify(body)])
  Object.assign(req, { method: 'PATCH', url: '/api/customer/orders/o1', headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  await mw(req, res, () => {})
  return res
}

test('PATCH cannot rewrite the server-recorded price or payment record of an order', async () => {
  const stored = { workload: 'old', price_source: 'server_quote', payment_status: 'Paid (wallet)', transaction_id: 'tx-1', quote: { total: 7788 } }
  const supabase = patchSupabase({ status: 'running', details: JSON.stringify(stored) })
  const res = await patchOrder(supabase, { details: { workload: 'new', payment_status: 'Refunded', transaction_id: 'TX-FAKE', quote: { total: 1 } } })
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(supabase.updated.details, { ...stored, workload: 'new' })
})

test('PATCH cannot activate an order whose payment was never confirmed', async () => {
  for (const status of ['pending', 'failed']) {
    for (const next of ['running', 'completed']) {
      const supabase = patchSupabase({ status, details: {} })
      const res = await patchOrder(supabase, { status: next })
      assert.equal(res.statusCode, 409, `${status} -> ${next}`)
      assert.equal(supabase.updated, null)
    }
    const cancel = patchSupabase({ status, details: {} })
    assert.equal((await patchOrder(cancel, { status: 'cancelled' })).statusCode, 200)
  }
  const paid = patchSupabase({ status: 'running', details: {} })
  assert.equal((await patchOrder(paid, { status: 'completed' })).statusCode, 200)
})

test('cancelling a wallet order goes through the wallet service, which refunds it, and reports the refund', async () => {
  const wallet = stubWallet(() => [200, { status: 'cancelled', refunded: true, refund_amount: 118, refund_transaction_id: 'rf-1', reason: null }])
  try {
    const supabase = patchSupabase({ status: 'running', details: { payment_method: 'wallet', transaction_id: 'tx-1' } })
    const res = await patchOrder(supabase, { status: 'cancelled' })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(wallet.calls.length, 1)
    assert.match(wallet.calls[0].url, /\/api\/wallet\/internal\/order-cancel$/)
    assert.deepEqual(wallet.calls[0].body, { user_id: 'sub-a', order_id: 'o1' })
    assert.ok(wallet.calls[0].headers['X-Internal-Signature'])
    assert.equal(supabase.updated.status, undefined) // the wallet service set cancelled with its refund record
    assert.deepEqual(JSON.parse(res.body).refund, { refunded: true, amount: 118, transaction_id: 'rf-1', reason: null })
  } finally { wallet.restore() }
})

test('a wallet cancellation after the reservation started is cancelled without a refund, and says why', async () => {
  const wallet = stubWallet(() => [200, { status: 'cancelled', refunded: false, refund_amount: 0, refund_transaction_id: null, reason: 'reservation_started' }])
  try {
    const res = await patchOrder(patchSupabase({ status: 'running', details: { payment_method: 'wallet' } }), { status: 'cancelled' })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(JSON.parse(res.body).refund, { refunded: false, amount: 0, transaction_id: null, reason: 'reservation_started' })
  } finally { wallet.restore() }
})

test('a refused or unreachable wallet cancellation changes nothing', async () => {
  for (const [reply, code] of [[[409, { detail: 'Payment for this order is still being confirmed.' }], 409], [[404, { detail: 'x' }], 404],
    [[503, {}], 503], [new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }), 503], [new Error('timeout'), 503]]) {
    const wallet = stubWallet(() => reply)
    try {
      const supabase = patchSupabase({ status: 'running', details: { payment_method: 'wallet' } })
      const res = await patchOrder(supabase, { status: 'cancelled' })
      assert.equal(res.statusCode, code, JSON.stringify(reply))
      assert.equal(supabase.updated, null)
    } finally { wallet.restore() }
  }
})

test('card and unpaid orders are cancelled locally (no wallet call) and record the cancellation', async () => {
  const wallet = stubWallet(() => new Error('must not be called'))
  try {
    const supabase = patchSupabase({ status: 'running', details: { payment_method: 'card' } })
    const res = await patchOrder(supabase, { status: 'cancelled' })
    assert.equal(res.statusCode, 200)
    assert.equal(wallet.calls.length, 0)
    assert.equal(supabase.updated.status, 'cancelled')
    assert.ok(supabase.updated.details.cancelled_at)
    assert.equal(supabase.updated.details.refund_status, 'no_wallet_charge')
  } finally { wallet.restore() }
})

test('a cancelled order cannot be reactivated, also after being archived', async () => {
  for (const stored of [{ status: 'cancelled', details: {} }, { status: 'archived', details: { cancelled_at: '2026-12-16T10:00:00Z' } }]) {
    for (const next of ['running', 'completed']) {
      const supabase = patchSupabase(stored)
      assert.equal((await patchOrder(supabase, { status: next })).statusCode, 409, `${stored.status} -> ${next}`)
      assert.equal(supabase.updated, null)
    }
    assert.equal((await patchOrder(patchSupabase(stored), { status: 'archived' })).statusCode, 200)
  }
})

test('restoring an archived cancelled wallet order is a status change only: no second wallet call, record kept', async () => {
  const wallet = stubWallet(() => new Error('must not be called'))
  try {
    const details = { payment_method: 'wallet', cancelled_at: '2026-12-16T10:00:00Z', refund_status: 'refunded', refund_transaction_id: 'rf-1' }
    const supabase = patchSupabase({ status: 'archived', details })
    const res = await patchOrder(supabase, { status: 'cancelled' })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(wallet.calls.length, 0)
    assert.equal(supabase.updated.status, 'cancelled')
    assert.equal(supabase.updated.details, undefined) // the stored refund record is not rewritten
    assert.equal(JSON.parse(res.body).refund, undefined)
  } finally { wallet.restore() }
})

// ── Deployment-linked orders: the deployment service owns their status (reconciliation 2026-12-17) ──────────────
const DEP = '0b9a1f0e-3c41-4f7a-9d55-1c2b3a4d5e6f'

test('a deployment-linked order cannot be cancelled, completed or reopened here: 409 deployment_managed, no wallet call', async () => {
  const wallet = stubWallet(() => new Error('must not be called'))
  try {
    // payment_method 'Prepaid Wallet' (set by the deployment service) used to fall through to a local cancel.
    for (const method of ['Prepaid Wallet', 'wallet']) {
      for (const next of ['cancelled', 'completed', 'running', 'archived']) {
        const supabase = patchSupabase({ status: 'running', deployment_id: DEP, details: { payment_method: method } })
        const res = await patchOrder(supabase, { status: next })
        assert.equal(res.statusCode, 409, `${method}: running -> ${next}`)
        assert.equal(JSON.parse(res.body).code, 'deployment_managed')
        assert.equal(supabase.updated, null)
      }
    }
    assert.equal(wallet.calls.length, 0)
  } finally { wallet.restore() }
})

test('a finished deployment order can be archived and restored only to the status it finished with', async () => {
  for (const status of ['completed', 'cancelled']) {
    assert.equal((await patchOrder(patchSupabase({ status, deployment_id: DEP, details: {} }), { status: 'archived' })).statusCode, 200, status)
  }
  const settled = { status: 'archived', deployment_id: DEP, details: { settled_at: '2026-12-17T10:00:00Z' } }
  assert.equal((await patchOrder(patchSupabase(settled), { status: 'completed' })).statusCode, 200)
  assert.equal((await patchOrder(patchSupabase(settled), { status: 'cancelled' })).statusCode, 409)
  const released = { status: 'archived', deployment_id: DEP, details: { release_reason: 'Deployment did not run' } }
  assert.equal((await patchOrder(patchSupabase(released), { status: 'cancelled' })).statusCode, 200)
  assert.equal((await patchOrder(patchSupabase(released), { status: 'completed' })).statusCode, 409)
})

test('a deployment order still accepts descriptive detail edits', async () => {
  const supabase = patchSupabase({ status: 'running', deployment_id: DEP, details: { workload: 'old' } })
  const res = await patchOrder(supabase, { details: { workload: 'Fine-tuning' } })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(supabase.updated.details.workload, 'Fine-tuning')
})

test('a completed order cannot be reopened or cancelled (409 order_completed)', async () => {
  for (const next of ['running', 'cancelled']) {
    const supabase = patchSupabase({ status: 'completed', details: { payment_method: 'wallet' } })
    const res = await patchOrder(supabase, { status: next })
    assert.equal(res.statusCode, 409, next)
    assert.equal(JSON.parse(res.body).code, 'order_completed')
    assert.equal(supabase.updated, null)
  }
})

test('the wallet service refusing a cancellation with a code passes the code and message through', async () => {
  const wallet = stubWallet(() => [409, { detail: { code: 'order_completed', message: 'A completed order cannot be cancelled.' } }])
  try {
    const res = await patchOrder(patchSupabase({ status: 'running', details: { payment_method: 'wallet' } }), { status: 'cancelled' })
    assert.equal(res.statusCode, 409)
    assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'order_completed', error: 'A completed order cannot be cancelled.' })
  } finally { wallet.restore() }
})
