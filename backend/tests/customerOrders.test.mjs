import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

// POST /api/customer/orders: a deployment can only be linked by its owner, and bad dates do not break the insert.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')

function fakeSupabase() {
  const deployments = [
    { id: 'dep-mine', user_id: 'sub-a' },
    { id: 'dep-other', user_id: 'sub-b' },
  ]
  const inserted = []
  return {
    inserted,
    from(table) {
      const st = { filters: {}, payload: null }
      const run = async () => {
        if (table === 'profiles') return { data: { user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }, error: null }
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
        return { data: [], error: null }
      }
      const q = {
        select() { return q }, eq(f, v) { st.filters[f] = v; return q }, in() { return q }, order() { return q }, limit() { return q },
        insert(p) { st.payload = p; return q },
        maybeSingle: run, single: run, then(res, rej) { return run().then(res, rej) },
      }
      return q
    },
  }
}

async function postOrder(supabase, body) {
  const mw = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-a' }), supabase })
  const req = Readable.from([JSON.stringify(body)])
  Object.assign(req, { method: 'POST', url: '/api/customer/orders', headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  const errors = console.error
  console.error = () => {}
  try { await mw(req, res, () => {}) } finally { console.error = errors }
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}

test('an order cannot link another customer\'s deployment', async () => {
  const supabase = fakeSupabase()
  const { status } = await postOrder(supabase, { item_name: 'GPU', deployment_id: 'dep-other' })
  assert.equal(status, 404)
  assert.equal(supabase.inserted.length, 0)
})

test('an order can link the caller\'s own deployment, and no deployment at all', async () => {
  const supabase = fakeSupabase()
  assert.equal((await postOrder(supabase, { item_name: 'GPU', deployment_id: 'dep-mine' })).status, 201)
  assert.equal(supabase.inserted[0].deployment_id, 'dep-mine')
  assert.equal((await postOrder(supabase, { item_name: 'GPU' })).status, 201)
  assert.equal(supabase.inserted[1].deployment_id, null)
})

test('an unparseable order_date falls back to now instead of failing the insert', async () => {
  const supabase = fakeSupabase()
  const before = Date.now()
  assert.equal((await postOrder(supabase, { item_name: 'GPU', order_date: 'not a date' })).status, 201)
  assert.ok(Date.parse(supabase.inserted[0].order_date) >= before - 1000)
  assert.equal((await postOrder(supabase, { item_name: 'GPU', order_date: '2026-11-20T10:00:00Z' })).status, 201)
  assert.equal(supabase.inserted[1].order_date, '2026-11-20T10:00:00.000Z')
})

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

// Regression: orders/deployments.currency is char(3) with CHECK ^[A-Z]{3}$ and orders.duration_minutes is integer.
// Bad values used to reach the database and come back as 503; they are now rejected with 400 before any insert.
test('order currency must be a three-letter code; lowercase is normalised, missing defaults to INR', async () => {
  const supabase = fakeSupabase()
  for (const currency of ['RUPEE', 'US1', 'US', 42, 'U$D']) {
    const r = await post(supabase, '/api/customer/orders', { item_name: 'GPU', currency })
    assert.equal(r.status, 400, `currency ${currency}`)
    assert.match(r.body.error, /currency/)
  }
  assert.equal(supabase.inserted.length, 0)
  assert.equal((await post(supabase, '/api/customer/orders', { item_name: 'GPU', currency: ' usd ' })).status, 201)
  assert.equal((await post(supabase, '/api/customer/orders', { item_name: 'GPU' })).status, 201)
  assert.deepEqual(supabase.inserted.map((o) => o.currency), ['USD', 'INR'])
})

test('order duration_minutes must be a positive whole number', async () => {
  const supabase = fakeSupabase()
  for (const duration_minutes of [1.5, 0, -5, '60', 1e12]) {
    const r = await post(supabase, '/api/customer/orders', { item_name: 'GPU', duration_minutes })
    assert.equal(r.status, 400, `duration ${duration_minutes}`)
  }
  assert.equal(supabase.inserted.length, 0)
  assert.equal((await post(supabase, '/api/customer/orders', { item_name: 'GPU', duration_minutes: 90 })).status, 201)
  assert.equal((await post(supabase, '/api/customer/orders', { item_name: 'GPU' })).status, 201)
  assert.deepEqual(supabase.inserted.map((o) => o.duration_minutes), [90, 60])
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

test('PATCH cannot rewrite the server-recorded price source or payment state of an order', async () => {
  const stored = { note: 'old', price_source: 'client_quote', payment_status: 'Not collected', transaction_id: null }
  let updated = null
  const supabase = {
    from(table) {
      const st = { filters: {} }
      const profile = { data: { user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }, error: null }
      const q = {
        select() { return q }, eq(f, v) { st.filters[f] = v; return q },
        update(p) { updated = p; return q },
        maybeSingle: async () => (table === 'profiles' ? profile : st.filters.user_id !== 'sub-a' ? { data: null, error: null }
          : updated ? { data: { id: 'o1', ...updated }, error: null }
          : { data: { details: stored }, error: null }),
        single: async () => profile,
        then(res, rej) { return Promise.resolve({ data: [], error: null }).then(res, rej) },
      }
      return q
    },
  }
  const mw = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-a' }), supabase })
  const req = Readable.from([JSON.stringify({ details: { note: 'new', payment_status: 'Paid & Settled', transaction_id: 'TX-FAKE' } })])
  Object.assign(req, { method: 'PATCH', url: '/api/customer/orders/o1', headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  await mw(req, res, () => {})
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual(updated.details, { note: 'new', price_source: 'client_quote', payment_status: 'Not collected', transaction_id: null })
})
