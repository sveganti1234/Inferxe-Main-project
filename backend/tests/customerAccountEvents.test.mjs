import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import test from 'node:test'

// Customer sign-in/sign-out history: real audit_logs rows (customer.login / customer.logout, actor = the customer),
// written exactly when a login is counted, and read back by the admin details view instead of synthesized events.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'

const svc = await import('../database/supabaseCustomerService.js')

const SUB = '3f2a9c1e-7b4d-4e8a-9c1e-2b4d6f8a0c1e'
const AUTH_TIME = 1766300000 // seconds
const row = (extra = {}) => ({
  user_id: SUB, full_name: 'Asha Rao', email: 'asha@example.test', role: 'customer', status: 'active',
  created_at: '2026-11-01T00:00:00.000Z', login_count: 2, last_login_at: '2026-12-01T00:00:00.000Z', ...extra,
})

/** Stub Supabase REST by path + method; records every request. */
function stub(handlers) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method || 'GET'
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null })
    const h = handlers[`${method} ${url.pathname}`]
    const out = h ? h(url, init) : { status: 404, body: [] }
    return new Response(out.body === undefined ? null : JSON.stringify(out.body), { status: out.status ?? 200 })
  }
  return { calls, audits: () => calls.filter((c) => c.url.pathname === '/rest/v1/audit_logs' && c.method === 'POST').map((c) => c.body), restore: () => { globalThis.fetch = real } }
}

test('a counted sign-in writes one customer.login event with the customer as actor', async () => {
  const f = stub({
    'GET /rest/v1/profiles': () => ({ body: [row()] }),
    'PATCH /rest/v1/profiles': (_, init) => ({ body: [{ ...row(), ...JSON.parse(init.body) }] }),
    'POST /rest/v1/audit_logs': () => ({ status: 201 }),
  })
  try {
    const saved = await svc.upsertCustomerProfile({ cognito_sub: SUB, email: 'asha@example.test', full_name: 'Asha Rao', isLogin: true, claims: { auth_time: AUTH_TIME } })
    assert.equal(saved.login_count, 3)
    assert.deepEqual(f.audits(), [{
      action: 'customer.login', actor_user_id: SUB, target_type: 'profile', target_id: SUB,
      details: { auth_time: AUTH_TIME, login_count: 3 },
    }])
  } finally { f.restore() }
})

test('a repeated sync of the same authentication (not counted) writes no login event; neither does a non-login sync', async () => {
  const sameAuth = new Date(AUTH_TIME * 1000).toISOString()
  const f = stub({
    'GET /rest/v1/profiles': () => ({ body: [row({ last_login_at: sameAuth })] }),
    'PATCH /rest/v1/profiles': (_, init) => ({ body: [{ ...row(), ...JSON.parse(init.body) }] }),
    'POST /rest/v1/audit_logs': () => ({ status: 201 }),
  })
  try {
    await svc.upsertCustomerProfile({ cognito_sub: SUB, email: 'asha@example.test', isLogin: true, claims: { auth_time: AUTH_TIME } })
    await svc.upsertCustomerProfile({ cognito_sub: SUB, email: 'asha@example.test', isLogin: false })
    assert.deepEqual(f.audits(), [])
  } finally { f.restore() }
})

test('an audit storage failure never blocks the sign-in', async () => {
  const f = stub({
    'GET /rest/v1/profiles': () => ({ body: [row()] }),
    'PATCH /rest/v1/profiles': (_, init) => ({ body: [{ ...row(), ...JSON.parse(init.body) }] }),
    'POST /rest/v1/audit_logs': () => ({ status: 500, body: { message: 'down' } }),
  })
  try {
    const saved = await svc.upsertCustomerProfile({ cognito_sub: SUB, email: 'asha@example.test', isLogin: true, claims: { auth_time: AUTH_TIME } })
    assert.equal(saved.cognito_sub, SUB)
  } finally { f.restore() }
})

test('each logout writes one customer.logout event, also when another device stays signed in', async () => {
  const f = stub({ 'PATCH /rest/v1/profiles': () => ({ status: 204 }), 'POST /rest/v1/audit_logs': () => ({ status: 201 }) })
  try {
    svc.registerCustomerSession(SUB, 'tab-a', { cognito_sub: SUB })
    svc.registerCustomerSession(SUB, 'tab-b', { cognito_sub: SUB })
    await svc.recordCustomerLogout({ cognito_sub: SUB, session_id: 'tab-a' })
    await svc.recordCustomerLogout({ cognito_sub: SUB, session_id: 'tab-b' })
    assert.deepEqual(f.audits().map((a) => [a.action, a.actor_user_id, a.target_id]), [
      ['customer.logout', SUB, SUB],
      ['customer.logout', SUB, SUB],
    ])
  } finally {
    f.restore()
    svc.removeCustomerSession(SUB, 'tab-a')
    svc.removeCustomerSession(SUB, 'tab-b')
  }
})

test('admin details show recorded events (newest first) and login timestamps, read by actor_user_id', async () => {
  const f = stub({
    'GET /rest/v1/profiles': () => ({ body: [row()] }),
    'GET /rest/v1/audit_logs': () => ({ body: [
      { id: 'e2', action: 'customer.logout', details: {}, created_at: '2026-12-20T10:00:00.000Z' },
      { id: 'e1', action: 'customer.login', details: { auth_time: AUTH_TIME }, created_at: '2026-12-20T09:00:00.000Z' },
    ] }),
  })
  try {
    const d = await svc.getCustomerDetails(SUB)
    const q = f.calls.find((c) => c.url.pathname === '/rest/v1/audit_logs').url.searchParams
    assert.equal(q.get('actor_user_id'), `eq.${SUB}`)
    assert.equal(q.get('action'), 'in.(customer.login,customer.logout)')
    assert.deepEqual(d.activity_logs.map((e) => e.event_type), ['logout', 'login', 'registration'])
    assert.deepEqual(d.previous_logins, ['2026-12-20T09:00:00.000Z'])
    assert.ok(!JSON.stringify(d.activity_logs).includes('Inferxe Web Client'), 'no synthesized metadata')
  } finally { f.restore() }
})

test('before any event was recorded, details fall back to the profile last_login_at only', async () => {
  const f = stub({ 'GET /rest/v1/profiles': () => ({ body: [row()] }), 'GET /rest/v1/audit_logs': () => ({ status: 500, body: {} }) })
  try {
    const d = await svc.getCustomerDetails(SUB)
    assert.deepEqual(d.previous_logins, ['2026-12-01T00:00:00.000Z'])
    assert.deepEqual(d.activity_logs.map((e) => e.event_type), ['registration'])
  } finally { f.restore() }
})
