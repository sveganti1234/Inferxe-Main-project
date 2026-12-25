import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

// Admin GPU listing management against gpu_listings, and its effect on the customer GPU catalogue.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')

const P_LIVE = '11111111-1111-4111-8111-111111111111'
const P_PENDING = '22222222-2222-4222-8222-222222222222'
const L_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const L_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const admin = { id: 'admin-1', email: 'admin@inferxe.com', role: 'superadmin' }

function fakeDb(seed) {
  const tables = {
    profiles: [{ user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }],
    gpu_providers: [
      { id: P_LIVE, name: 'Live DC', status: 'active', onboarding_status: 'approved', archived_at: null },
      { id: P_PENDING, name: 'Pending DC', status: 'pending', onboarding_status: 'approved', archived_at: null },
    ],
    gpu_listings: [],
    deployments: [],
    audit_logs: [],
    ...structuredClone(seed),
  }
  return {
    tables,
    from(table) {
      const st = { op: 'select', filters: [], payload: null, single: false, maybe: false, head: false, excluded: [] }
      const match = (row) => st.filters.every(([col, val]) => (row[col] ?? null) === val)
        && st.excluded.every(([col, val]) => (row[col] ?? null) !== val)
      const run = () => {
        if (table === 'customer_gpu_catalog') {
          return { data: null, error: { code: 'PGRST205', message: 'view missing in fakeDb' } }
        }
        const rows = tables[table] || (tables[table] = [])
        if (st.op === 'insert') {
          const items = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((r) => ({ ...r }))
          rows.push(...items)
          return { data: st.single ? items[0] : items, error: null }
        }
        const hits = rows.filter(match)
        if (st.op === 'update') hits.forEach((r) => Object.assign(r, st.payload))
        if (st.op === 'delete') tables[table] = rows.filter((r) => !hits.includes(r))
        if (st.head) return { data: null, count: hits.length, error: null }
        const data = hits.map((r) => ({ ...r }))
        if (st.single) return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'Expected 1 row' } }
        if (st.maybe) return { data: data[0] ?? null, error: null }
        return { data, error: null }
      }
      const q = {
        select(_c, opts) { st.head = Boolean(opts?.head); return q },
        insert(p) { st.op = 'insert'; st.payload = p; return q },
        update(p) { st.op = 'update'; st.payload = p; return q },
        delete() { st.op = 'delete'; return q },
        eq(c, v) { st.filters.push([c, v]); return q },
        is(c, v) { st.filters.push([c, v]); return q },
        neq(c, v) { st.excluded.push([c, v]); return q },
        in() { return q }, gte() { return q }, order() { return q }, limit() { return q },
        single() { st.single = true; return q },
        maybeSingle() { st.maybe = true; return q },
        then(res, rej) { return Promise.resolve(run()).then(res, rej) },
      }
      return q
    },
  }
}

const listing = (id, provider_id, extra = {}) => ({
  id, provider_id, name: 'NVIDIA L40S', gpu_model: 'L40S', vram: '48 GB', region: 'Mumbai, IN',
  quantity: 8, hourly_price: 100, currency: 'INR', status: 'available',
  catalogue_activated_at: '2026-12-01T00:00:00Z',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z', ...extra,
})

async function call(db, method, url, body) {
  const mw = createSupabaseApiMiddleware({ supabase: db, admin, authenticate: async () => ({ sub: 'sub-a' }) })
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { 'content-type': 'application/json', authorization: 'Bearer x' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  const quiet = console.error
  console.error = () => {}
  try { await mw(req, res, () => {}) } finally { console.error = quiet }
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}

const catalogIds = async (db) => (await call(db, 'GET', '/api/customer/workspace')).body.workspace.gpu_listings.map((l) => l.id)

test('GET lists real listings with customer visibility and only eligible providers', async () => {
  const db = fakeDb({
    gpu_listings: [
      listing(L_A, P_LIVE),
      listing(L_B, P_PENDING),
      listing('cccccccc-cccc-4ccc-8ccc-cccccccccccc', P_LIVE, { status: 'unavailable' }),
    ],
  })
  const { status, body } = await call(db, 'GET', '/api/admin/data/gpu-listings')
  assert.equal(status, 200)
  assert.deepEqual(body.listings.map((l) => [l.id, l.customer_visible, l.provider_name, l.price]), [
    [L_A, true, 'Live DC', 100],
    [L_B, false, 'Pending DC', 100],
  ], 'retired listings are hidden; a pending provider hides its listing from customers')
  assert.deepEqual(body.eligible_providers, [{ id: P_LIVE, name: 'Live DC' }])
})

test('customer_visible follows catalogue activation (043): a never-activated listing is not visible until activated', async () => {
  const db = fakeDb({ gpu_listings: [listing(L_A, P_LIVE, { catalogue_activated_at: null }), listing(L_B, P_LIVE)] })
  const view = async () => (await call(db, 'GET', '/api/admin/data/gpu-listings')).body.listings
    .map((l) => [l.id, l.catalogue_active, l.customer_visible])
  assert.deepEqual(await view(), [[L_A, false, false], [L_B, true, true]])

  const on = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}/catalogue`, { active: true })
  assert.equal(on.status, 200)
  assert.ok(on.body.listing.catalogue_activated_at)
  assert.deepEqual(await view(), [[L_A, true, true], [L_B, true, true]])

  const off = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_B}/catalogue`, { active: false })
  assert.equal(off.status, 200)
  assert.deepEqual(await view(), [[L_A, true, true], [L_B, false, false]])
  assert.equal(db.tables.gpu_listings.length, 2, 'deactivation keeps the listing row')

  const paused = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { status: 'paused' })
  assert.deepEqual([paused.body.listing.catalogue_active, paused.body.listing.customer_visible], [true, false],
    'an activated but paused listing is still not visible')
})

test('POST supports optional provider_id for platform listings and validates explicit provider_id', async () => {
  const db = fakeDb({})
  const base = { name: 'NVIDIA L4', region: 'Hyderabad, IN', price: 60, quantity: 4 }

  // Malformed provider_id is rejected with 422 and inserts nothing.
  const bad = await call(db, 'POST', '/api/admin/data/gpu-listings', { ...base, provider_id: 'not-a-uuid' })
  assert.equal(bad.status, 422)
  assert.equal(db.tables.gpu_listings.length, 0)

  // Omitted provider_id creates a platform-owned listing (provider_id: null), never guessing a provider.
  const platform = await call(db, 'POST', '/api/admin/data/gpu-listings', base)
  assert.equal(platform.status, 201)
  assert.equal(platform.body.listing.provider_id, null)
  assert.ok(db.tables.audit_logs.some((a) => a.action === 'admin.gpu_listing.created'))

  // Explicit existing non-archived provider_id is preserved and reaches the customer catalogue.
  const ok = await call(db, 'POST', '/api/admin/data/gpu-listings', { ...base, provider_id: P_LIVE })
  assert.equal(ok.status, 201)
  assert.equal(ok.body.listing.provider_id, P_LIVE)
  assert.equal(ok.body.listing.customer_visible, true)
  const ids = await catalogIds(db)
  assert.ok(ids.includes(ok.body.listing.id), 'new listing reaches the customer catalogue')
})

test('PATCH updates price, quantity and status in gpu_listings and the catalogue follows', async () => {
  const db = fakeDb({ gpu_listings: [listing(L_A, P_LIVE)] })
  assert.deepEqual(await catalogIds(db), [L_A])

  const priced = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { price: 125.5, quantity: 6 })
  assert.equal(priced.status, 200)
  assert.equal(db.tables.gpu_listings[0].hourly_price, 125.5)
  assert.equal(db.tables.gpu_listings[0].quantity, 6)
  assert.deepEqual(priced.body.previous, { price: 100, quantity: 8, status: 'available' })
  const customerRow = (await call(db, 'GET', '/api/customer/workspace')).body.workspace.gpu_listings[0]
  assert.equal(customerRow.hourly_price, 125.5, 'customers see the new price (catalogue cache invalidated)')

  for (const status of ['paused', 'maintenance']) {
    const r = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { status })
    assert.equal(r.status, 200)
    assert.equal(r.body.listing.customer_visible, false)
    assert.deepEqual(await catalogIds(db), [], `${status} hides the listing from customers`)
  }
  const back = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { status: 'Available' })
  assert.equal(back.body.listing.status, 'available')
  assert.deepEqual(await catalogIds(db), [L_A])
})

test('PATCH rejects invalid input and unknown or retired listings', async () => {
  const db = fakeDb({ gpu_listings: [listing(L_A, P_LIVE), listing(L_B, P_LIVE, { status: 'unavailable' })] })
  const bad = [
    { price: 0 }, { price: 'abc' }, { quantity: 0 }, { quantity: 1.5 }, { status: 'unavailable' },
    { status: 'live' }, { provider_id: P_PENDING }, {},
  ]
  for (const body of bad) {
    assert.equal((await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, body)).status, 400, JSON.stringify(body))
  }
  assert.equal(db.tables.gpu_listings[0].hourly_price, 100, 'nothing changed')
  assert.equal((await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_B}`, { price: 5 })).status, 404)
  assert.equal((await call(db, 'PATCH', '/api/admin/data/gpu-listings/gpu-101', { price: 5 })).status, 400)
})

test('DELETE removes unused listings and retires ones that deployments reference', async () => {
  const db = fakeDb({
    gpu_listings: [listing(L_A, P_LIVE), listing(L_B, P_LIVE)],
    deployments: [{ id: 'd1', listing_id: L_B }],
  })
  const del = await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_A}`)
  assert.equal(del.body.action, 'deleted')
  assert.equal(db.tables.gpu_listings.some((l) => l.id === L_A), false)

  const retire = await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_B}`)
  assert.equal(retire.body.action, 'retired')
  assert.equal(db.tables.gpu_listings.find((l) => l.id === L_B).status, 'unavailable', 'kept for deployment history')
  assert.deepEqual(await catalogIds(db), [])
  assert.deepEqual((await call(db, 'GET', '/api/admin/data/gpu-listings')).body.listings, [])
  assert.equal((await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_B}`)).status, 404)
})

test('PATCH refuses a stale edit with 409 and the current row, and accepts a fresh one', async () => {
  const db = fakeDb({ gpu_listings: [listing(L_A, P_LIVE, { status: 'paused', updated_at: '2026-12-02T00:00:00Z' })] })
  // Admin A opened the editor before admin B paused the listing.
  const stale = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { price: 150, expected_updated_at: '2026-12-01T00:00:00Z' })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'LISTING_CHANGED')
  assert.equal(stale.body.listing.status, 'paused', 'the current row is returned so the UI can refresh')
  assert.equal(db.tables.gpu_listings[0].hourly_price, 100, 'nothing overwritten')
  assert.equal(db.tables.gpu_listings[0].status, 'paused', 'the pause is not undone')

  const fresh = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { price: 150, expected_updated_at: '2026-12-02T00:00:00Z' })
  assert.equal(fresh.status, 200)
  assert.equal(db.tables.gpu_listings[0].hourly_price, 150)
  assert.equal(db.tables.gpu_listings[0].status, 'paused', 'only the sent field changed')
  assert.notEqual(fresh.body.listing.updated_at, '2026-12-02T00:00:00Z', 'a new version token is returned')

  const replayOfOldToken = await call(db, 'PATCH', `/api/admin/data/gpu-listings/${L_A}`, { status: 'available', expected_updated_at: '2026-12-02T00:00:00Z' })
  assert.equal(replayOfOldToken.status, 409)
})

test('POST with the same listing_id is idempotent; a different listing under that id is refused', async () => {
  const db = fakeDb({})
  const body = { listing_id: L_A, name: 'NVIDIA L4', region: 'Hyderabad, IN', price: 60, quantity: 4, provider_id: P_LIVE }
  const first = await call(db, 'POST', '/api/admin/data/gpu-listings', body)
  assert.equal(first.status, 201)
  const retry = await call(db, 'POST', '/api/admin/data/gpu-listings', body)
  assert.equal(retry.status, 200)
  assert.equal(retry.body.duplicate, true)
  assert.equal(retry.body.listing.id, L_A)
  assert.equal(db.tables.gpu_listings.length, 1, 'no duplicate listing published')
  assert.equal(db.tables.audit_logs.filter((a) => a.action === 'admin.gpu_listing.created').length, 1)

  const clash = await call(db, 'POST', '/api/admin/data/gpu-listings', { ...body, name: 'NVIDIA H100' })
  assert.equal(clash.status, 409)
  assert.equal(db.tables.gpu_listings.length, 1)
})

test('Admin and Super Admin can both add, edit, pause, publish, maintain and remove listings; customers cannot', async () => {
  const { createAdminToken } = await import('../auth/adminAuth.js')
  const previousSecret = process.env.ADMIN_SESSION_SECRET
  process.env.ADMIN_SESSION_SECRET = 'test-secret-key-at-least-32-characters-long'
  try {
    const ADMIN_ID = '33333333-3333-4333-8333-333333333333'
    const SUPER_ID = '44444444-4444-4444-8444-444444444444'
    const db = fakeDb({
      admin_users: [
        { id: ADMIN_ID, email: 'ops@inferxe.com', role: 'admin', is_active: true, session_version: 1 },
        { id: SUPER_ID, email: 'admin@inferxe.com', role: 'superadmin', is_active: true, session_version: 1 },
      ],
      admin_sessions: [
        { id: 'sid-admin', admin_user_id: ADMIN_ID, session_version: 1, expires_at: '2030-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', revoked_at: null },
        { id: 'sid-super', admin_user_id: SUPER_ID, session_version: 1, expires_at: '2030-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', revoked_at: null },
      ],
    })
    const token = (sub, role, sid) => createAdminToken(
      { sub, role, sid, sv: 1, exp: Math.floor(Date.now() / 1000) + 600 },
      process.env.ADMIN_SESSION_SECRET,
    )
    // Real admin authentication: no injected admin, so the session + permission checks run.
    const authed = async (bearer, method, url, body) => {
      const mw = createSupabaseApiMiddleware({ supabase: db })
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
      Object.assign(req, { method, url, headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` } })
      const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
      const quiet = console.error
      console.error = () => {}
      try { await mw(req, res, () => {}) } finally { console.error = quiet }
      return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
    }

    for (const [label, bearer] of [['admin', token(ADMIN_ID, 'admin', 'sid-admin')], ['superadmin', token(SUPER_ID, 'superadmin', 'sid-super')]]) {
      const created = await authed(bearer, 'POST', '/api/admin/data/gpu-listings', { name: `GPU ${label}`, region: 'Mumbai', price: 60, provider_id: P_LIVE })
      assert.equal(created.status, 201, `${label} add`)
      const id = created.body.listing.id
      let version = created.body.listing.updated_at
      for (const change of [{ price: 75 }, { status: 'paused' }, { status: 'available' }, { status: 'maintenance' }]) {
        const r = await authed(bearer, 'PATCH', `/api/admin/data/gpu-listings/${id}`, { ...change, expected_updated_at: version })
        assert.equal(r.status, 200, `${label} ${JSON.stringify(change)}`)
        version = r.body.listing.updated_at
      }
      assert.equal((await authed(bearer, 'GET', '/api/admin/data/gpu-listings')).status, 200, `${label} list`)
      assert.equal((await authed(bearer, 'DELETE', `/api/admin/data/gpu-listings/${id}`)).body.action, 'deleted', `${label} remove`)
    }

    const customer = createAdminToken({ sub: 'cust_1', role: 'customer', sid: 's1', sv: 1, exp: Math.floor(Date.now() / 1000) + 600 }, process.env.ADMIN_SESSION_SECRET)
    const denied = await authed(customer, 'POST', '/api/admin/data/gpu-listings', { name: 'X', price: 60, provider_id: P_LIVE })
    assert.ok([401, 403].includes(denied.status))
    assert.equal(db.tables.gpu_listings.length, 0)
  } finally {
    if (previousSecret === undefined) delete process.env.ADMIN_SESSION_SECRET
    else process.env.ADMIN_SESSION_SECRET = previousSecret
  }
})

test('DELETE refuses a stale remove (409, nothing removed) and accepts the current version', async () => {
  const db = fakeDb({
    gpu_listings: [listing(L_A, P_LIVE, { updated_at: '2026-12-02T00:00:00Z' }), listing(L_B, P_LIVE, { updated_at: '2026-12-02T00:00:00Z' })],
    deployments: [{ id: 'd1', listing_id: L_B }],
  })
  const stale = await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_A}?expected_updated_at=2026-12-01T00:00:00Z`)
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'LISTING_CHANGED')
  assert.equal(stale.body.listing.id, L_A)
  assert.equal(db.tables.gpu_listings.length, 2, 'nothing deleted')

  const staleRetire = await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_B}?expected_updated_at=2026-12-01T00:00:00Z`)
  assert.equal(staleRetire.status, 409)
  assert.equal(db.tables.gpu_listings.find((l) => l.id === L_B).status, 'available', 'not retired')

  const ok = await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_A}?expected_updated_at=${encodeURIComponent('2026-12-02T00:00:00Z')}`)
  assert.equal(ok.body.action, 'deleted')
  const retired = await call(db, 'DELETE', `/api/admin/data/gpu-listings/${L_B}?expected_updated_at=2026-12-02T00:00:00Z`)
  assert.equal(retired.body.action, 'retired')
})
