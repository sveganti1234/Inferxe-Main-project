import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

// One account-status rule for every admin view: profiles.status as stored (active, inactive, pending, suspended),
// anything else 'unknown'. The User Directory API, the Customer Management list/details/export and the
// customer account API must all return the same value for the same profile row.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'

const { ACCOUNT_STATUSES, toAccountStatus } = await import('../lib/accountStatus.js')
const svc = await import('../database/supabaseCustomerService.js')
const { getAdminUsers } = await import('../api/supabaseApi.js')
const { handleAdminCustomerApi } = await import('../api/adminCustomersApi.js')

const RAW = ['active', 'inactive', 'pending', 'suspended', 'archived', null]
const EXPECTED = ['active', 'inactive', 'pending', 'suspended', 'unknown', 'unknown']
const profile = (status, i) => ({
  user_id: `sub-${i}`, full_name: `Customer ${i}`, email: `c${i}@example.test`, role: 'customer', status,
  created_at: '2026-12-01T00:00:00.000Z', login_count: 0, last_active_at: null, last_login_at: null, organization_id: null,
})
const profiles = RAW.map(profile)

/** supabase-js double: every query on `table` resolves to its rows; .maybeSingle() picks by user_id when filtered. */
function fakeSupabase(tables) {
  return {
    from(table) {
      let byUser = null
      let single = false
      const q = new Proxy({}, {
        get(_, prop) {
          if (prop === 'then') {
            const rows = (tables[table] || []).filter((r) => byUser === null || r.user_id === byUser)
            return (resolve) => resolve({ data: single ? rows[0] ?? null : rows, error: null })
          }
          if (prop === 'eq') return (col, val) => { if (col === 'user_id') byUser = val; return q }
          if (prop === 'maybeSingle') return () => { single = true; return q }
          return () => q
        },
      })
      return q
    },
  }
}

test('the shared rule: stored statuses unchanged, everything else unknown', () => {
  assert.deepEqual(ACCOUNT_STATUSES, ['active', 'inactive', 'pending', 'suspended'])
  assert.deepEqual(RAW.map(toAccountStatus), EXPECTED)
  for (const v of [undefined, '', 'ACTIVE', 'deleted', 0]) assert.equal(toAccountStatus(v), 'unknown')
})

test('User Directory, Customer Management and the account API return identical statuses for the same profiles', async () => {
  const supabase = fakeSupabase({ profiles, user_access_policies: [], inference_requests: [] })

  // User Directory: GET /api/admin/data/users
  const directory = await getAdminUsers(supabase)
  // Customer Management list/details/export: formatAdminCustomerRecord over the same rows
  const management = profiles.map((p) => svc.formatAdminCustomerRecord(p))
  // Customer Management account API (View Details tabs)
  const account = []
  for (const p of profiles) {
    const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
    const req = Object.assign(Readable.from([]), { method: 'GET' })
    await handleAdminCustomerApi(req, res, `/api/admin/customers/${p.user_id}/account`, { supabase, admin: {} })
    account.push(JSON.parse(res.body).account.profile.account_status)
  }

  assert.deepEqual(directory.map((u) => u.status), EXPECTED, 'User Directory')
  assert.deepEqual(management.map((c) => c.account_status), EXPECTED, 'Customer Management list/details/export')
  assert.deepEqual(account, EXPECTED, 'Customer account API')
  // Not every non-suspended status is "active" any more.
  assert.notEqual(directory[1].status, 'active')
  assert.notEqual(management[2].account_status, 'active')
})

test('User Directory and Customer Management exclude admin, superadmin and usr_admin accounts', async () => {
  const mixed = [
    profile('active', 1),
    { ...profile('active', 2), user_id: 'usr_admin', email: 'sys@example.test', role: 'customer' },
    { ...profile('active', 3), user_id: 'adm-1', email: 'adm@example.test', role: 'admin' },
    { ...profile('active', 4), user_id: 'sup-1', email: 'sup@example.test', role: 'superadmin' },
    { ...profile('pending', 5), role: 'developer' },
  ]
  const supabase = fakeSupabase({ profiles: mixed, user_access_policies: [], inference_requests: [] })
  const directory = await getAdminUsers(supabase)
  assert.deepEqual(directory.map((u) => u.user_id), ['sub-1', 'sub-5'])
  assert.deepEqual(directory.map((u) => u.status), ['active', 'pending'])

  const rendered = svc.renderPostgrestFilter(svc.buildCustomerFilter())
  assert.match(rendered, /role\.neq\."admin"/)
  assert.match(rendered, /user_id\.neq\."usr_admin"/)
  assert.match(rendered, /role\.neq\."superadmin"/)

  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('sup-1')) return new Response(JSON.stringify([mixed[3]]), { status: 200 })
    if (u.includes('adm-1')) return new Response(JSON.stringify([mixed[2]]), { status: 200 })
    return new Response('[]', { status: 200 })
  }
  try {
    assert.equal(await svc.getCustomerDetails('sup-1'), null)
    assert.equal(await svc.getCustomerDetails('adm-1'), null)
  } finally { globalThis.fetch = real }
})

test('the Customer Management list can filter by exact account status; unknown filter values filter nothing', () => {
  for (const s of ACCOUNT_STATUSES) {
    assert.deepEqual(svc.accountStatusFilter(s), ['status', 'eq', s])
    const rendered = svc.renderPostgrestFilter(svc.buildCustomerFilter({ accountStatus: s }))
    assert.ok(rendered.includes(`status.eq."${s}"`) || rendered.includes(`status.eq.${s}`), rendered)
  }
  for (const v of ['all', '', 'unknown', 'ACTIVE', undefined]) assert.equal(svc.accountStatusFilter(v), null)
})

test('list requests send the account status filter to the database', async () => {
  const real = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(new URL(String(url)))
    return new Response('[]', { status: 200, headers: { 'content-range': '*/0' } })
  }
  try {
    await svc.listCustomers({ accountStatus: 'suspended', accountType: 'all' })
    const and = urls[0].searchParams.get('and')
    assert.match(and, /status\.eq\.("?)suspended\1/)
  } finally { globalThis.fetch = real }
})
