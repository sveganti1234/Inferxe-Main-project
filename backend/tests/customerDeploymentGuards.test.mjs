import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'

// Provider-backed GPU deployments change state only through the provider; orders record that no payment was collected.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
const { createSupabaseApiMiddleware, hashApiKeySecret } = await import('../api/supabaseApi.js')

function fakeSupabase() {
  const deployments = [
    { id: 'dep-gpu', user_id: 'sub-a', status: 'running', provider_id: 'runpod', name: 'g', gpu_model: 'L4' },
    { id: 'dep-sim', user_id: 'sub-a', status: 'running', provider_id: null, name: 's', gpu_model: 'L4' },
  ]
  const writes = []
  return {
    writes,
    deployments,
    from(table) {
      const st = { filters: {}, payload: null, op: 'select' }
      const run = async () => {
        if (table === 'profiles') return { data: { user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }, error: null }
        if (table === 'deployments') {
          const hit = deployments.find((d) => Object.entries(st.filters).every(([f, v]) => d[f] === v))
          if (st.op !== 'select') writes.push({ table, op: st.op, id: hit?.id, payload: st.payload })
          if (st.op === 'update' && hit) Object.assign(hit, st.payload)
          return { data: hit ? { ...hit } : null, error: null }
        }
        if (table === 'orders' && st.payload) {
          writes.push({ table, op: 'insert', payload: st.payload })
          return { data: st.payload, error: null }
        }
        return { data: [], error: null }
      }
      const q = {
        select() { return q }, eq(f, v) { st.filters[f] = v; return q }, in() { return q }, order() { return q }, limit() { return q },
        insert(p) { st.payload = p; st.op = 'insert'; return q },
        update(p) { st.payload = p; st.op = 'update'; return q },
        delete() { st.op = 'delete'; return q },
        maybeSingle: run, single: run, then(res, rej) { return run().then(res, rej) },
      }
      return q
    },
  }
}

async function call(supabase, method, url, body) {
  const mw = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-a' }), supabase })
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
  Object.assign(req, { method, url, headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  const errors = console.error
  console.error = () => {}
  try { await mw(req, res, () => {}) } finally { console.error = errors }
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}

test('a provider-backed deployment cannot be given a status or deleted here (409, nothing written)', async () => {
  const supabase = fakeSupabase()
  assert.equal((await call(supabase, 'PATCH', '/api/customer/deployments/dep-gpu', { status: 'terminated' })).status, 409)
  assert.equal((await call(supabase, 'DELETE', '/api/customer/deployments/dep-gpu')).status, 409)
  assert.deepEqual(supabase.writes, [])
  assert.equal(supabase.deployments[0].status, 'running')
})

test('a provider-backed deployment can still be renamed', async () => {
  const supabase = fakeSupabase()
  const r = await call(supabase, 'PATCH', '/api/customer/deployments/dep-gpu', { name: 'renamed' })
  assert.equal(r.status, 200)
  assert.equal(supabase.deployments[0].name, 'renamed')
  assert.equal(supabase.deployments[0].status, 'running')
})

test('a deployment without a provider keeps the existing behaviour', async () => {
  const supabase = fakeSupabase()
  assert.equal((await call(supabase, 'PATCH', '/api/customer/deployments/dep-sim', { status: 'stopped' })).status, 200)
  assert.equal((await call(supabase, 'DELETE', '/api/customer/deployments/dep-sim')).status, 200)
  assert.deepEqual(supabase.writes.map((w) => w.op), ['update', 'delete'])
})

test('restarting a deployment starts a new run: started_at is set and the old stopped_at is cleared', async () => {
  const supabase = fakeSupabase()
  assert.equal((await call(supabase, 'PATCH', '/api/customer/deployments/dep-sim', { status: 'stopped' })).status, 200)
  const stoppedAt = supabase.deployments.find((d) => d.id === 'dep-sim').stopped_at
  assert.ok(stoppedAt)
  assert.equal((await call(supabase, 'PATCH', '/api/customer/deployments/dep-sim', { status: 'running' })).status, 200)
  const dep = supabase.deployments.find((d) => d.id === 'dep-sim')
  assert.ok(dep.started_at)
  assert.equal(dep.stopped_at, null)
})

test('an order records that the price is a client quote and no payment was collected', async () => {
  const supabase = fakeSupabase()
  const r = await call(supabase, 'POST', '/api/customer/orders', {
    item_name: 'GPU', total_cost: 1180, details: { payment_status: 'Paid & Settled', transaction_id: 'TX-1234', gpu_model: 'L4' },
  })
  assert.equal(r.status, 201)
  const { details } = supabase.writes[0].payload
  assert.deepEqual([details.payment_status, details.transaction_id, details.price_source, details.gpu_model],
    ['Not collected', null, 'client_quote', 'L4'])
})

test('an order total beyond numeric(14,2) is refused with 400 before any insert', async () => {
  const supabase = fakeSupabase()
  assert.equal((await call(supabase, 'POST', '/api/customer/orders', { item_name: 'GPU', total_cost: 1e15 })).status, 400)
  assert.equal((await call(supabase, 'POST', '/api/customer/orders', { item_name: 'GPU', total_cost: 999999999999.99 })).status, 201)
  assert.equal(supabase.writes.length, 1)
})

test('API key hashes match the Python verifier: SHA-256 without a server secret, HMAC-SHA256 with one', () => {
  const key = 'ix_live_example'
  assert.equal(hashApiKeySecret(key, {}), crypto.createHash('sha256').update(key).digest('hex'))
  assert.equal(hashApiKeySecret(key, { INFERXE_API_KEY_HASH_SECRET: 'short' }), crypto.createHash('sha256').update(key).digest('hex'))
  const secret = 's'.repeat(40)
  assert.equal(hashApiKeySecret(key, { INFERXE_API_KEY_HASH_SECRET: secret }), crypto.createHmac('sha256', secret).update(key).digest('hex'))
})
