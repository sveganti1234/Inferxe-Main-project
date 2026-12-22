import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'

// Admin GPU listing creation (C1): platform listings only, no first-provider fallback, an explicitly named hosting
// provider must exist and not be archived. Real admin middleware chain; Supabase REST is a stubbed fetch.
const SECRET = 's'.repeat(48)
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
process.env.ADMIN_SESSION_SECRET = SECRET

const { createAdminAuthMiddleware, createAdminToken } = await import('../auth/adminAuth.js')
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')

const HOUR = 3600 * 1000
const ADMIN_ID = crypto.randomUUID()
const SESSION_ID = crypto.randomUUID()
const ACTIVE = crypto.randomUUID()
const ARCHIVED = crypto.randomUUID()

function stubFetch() {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const table = url.pathname.replace('/rest/v1/', '')
    const method = init.method || 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ table, method, query: url.searchParams.toString(), body })
    const accept = String((init.headers && (init.headers.Accept || init.headers.accept)) || '')
    const json = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
    if (table === 'admin_role_permissions') return json(404, { code: 'PGRST205', message: 'not found' })
    if (table === 'gpu_listings' && method === 'POST') {
      const row = Array.isArray(body) ? body[0] : body
      return accept.includes('vnd.pgrst.object') ? json(201, row) : json(201, [row])
    }
    const providers = [
      { id: ACTIVE, status: 'active', archived_at: null },
      { id: ARCHIVED, status: 'inactive', archived_at: '2026-12-01T00:00:00Z' },
    ]
    const idEq = url.searchParams.get('id')
    const rows = {
      admin_sessions: [{ id: SESSION_ID, admin_user_id: ADMIN_ID, session_version: 1, revoked_at: null,
        expires_at: new Date(Date.now() + HOUR).toISOString(), created_at: new Date().toISOString() }],
      admin_users: [{ id: ADMIN_ID, email: 'ops@example.test', role: 'superadmin', is_active: true, session_version: 1 }],
      gpu_providers: idEq ? providers.filter((p) => `eq.${p.id}` === idEq) : providers,
      audit_logs: [],
    }[table] || []
    if (accept.includes('vnd.pgrst.object')) {
      if (rows.length) return json(200, rows[0])
      return url.searchParams.has('id') && table === 'gpu_providers' ? json(200, null) : json(406, { code: 'PGRST116' })
    }
    return json(200, rows)
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

function adminToken() {
  const now = Math.floor(Date.now() / 1000)
  return createAdminToken({ sub: ADMIN_ID, sid: SESSION_ID, sv: 1, role: 'superadmin', email: 'ops@example.test', iat: now, exp: now + 3600 }, SECRET)
}

async function post(body) {
  const adminMw = createAdminAuthMiddleware({ sessionSecret: SECRET })
  const apiMw = createSupabaseApiMiddleware()
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method: 'POST', url: '/api/admin/data/gpu-listings', socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost', 'content-type': 'application/json', authorization: `Bearer ${adminToken()}` } })
  const res = {
    statusCode: 200, headers: {}, body: '',
    setHeader(n, v) { this.headers[n.toLowerCase()] = v }, getHeader(n) { return this.headers[n.toLowerCase()] },
    writeHead(c, h = {}) { this.statusCode = c; Object.assign(this.headers, h) }, end(chunk = '') { this.body += chunk },
  }
  await adminMw(req, res, () => apiMw(req, res, () => { res.statusCode = 404; res.end('{}') }))
  return { status: res.statusCode, json: JSON.parse(res.body || '{}') }
}

const inserts = (calls) => calls.filter((c) => c.table === 'gpu_listings' && c.method === 'POST').map((c) => (Array.isArray(c.body) ? c.body[0] : c.body))

test('no provider given: a platform listing with provider_id NULL, never the first active provider', async () => {
  const f = stubFetch()
  try {
    const { status } = await post({ name: 'NVIDIA L40S', price: 120, quantity: 2 })
    assert.equal(status, 201)
    const [row] = inserts(f.calls)
    assert.equal(row.provider_id, null)
    assert.equal(row.listing_source, 'platform')
    assert.equal(row.status, 'available')
    assert.ok(!f.calls.some((c) => c.table === 'gpu_providers'), 'no provider lookup without an explicit provider_id')
  } finally { f.restore() }
})

test('an explicit, existing, non-archived hosting provider is kept', async () => {
  const f = stubFetch()
  try {
    const { status } = await post({ name: 'H100', price: 300, provider_id: ACTIVE })
    assert.equal(status, 201)
    const [row] = inserts(f.calls)
    assert.deepEqual([row.provider_id, row.listing_source], [ACTIVE, 'platform'])
  } finally { f.restore() }
})

test('unknown, archived or malformed hosting provider: 422 and nothing inserted', async () => {
  for (const providerId of [crypto.randomUUID(), ARCHIVED, 'not-a-uuid']) {
    const f = stubFetch()
    try {
      const { status, json } = await post({ name: 'H100', price: 300, provider_id: providerId })
      assert.equal(status, 422, providerId)
      assert.equal(json.code, 'invalid_provider')
      assert.equal(inserts(f.calls).length, 0)
    } finally { f.restore() }
  }
})

test('the admin route never creates provider listings', async () => {
  const f = stubFetch()
  try {
    const { status, json } = await post({ name: 'H100', price: 300, provider_id: ACTIVE, listing_source: 'provider' })
    assert.equal(status, 422)
    assert.equal(json.code, 'platform_listing_only')
    assert.equal(inserts(f.calls).length, 0)
  } finally { f.restore() }
})
