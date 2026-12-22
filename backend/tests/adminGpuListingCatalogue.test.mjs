import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

// Admin GPU listings and migration 043: creating a listing activates it in the customer catalogue; the
// catalogue route shows or hides an existing listing; both keep working before 043 is applied.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')

const LISTING = '11111111-2222-4333-8444-555555555555'

// schema '043': gpu_listings has catalogue_activated_at; 'pre043': PostgREST answers PGRST204 for it.
function fakeSupabase(schema, rows = [{ id: LISTING, status: 'available', catalogue_activated_at: null }]) {
  const writes = []
  const missing = (payload) => schema === 'pre043' && 'catalogue_activated_at' in payload
    ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'catalogue_activated_at' column of 'gpu_listings'" } }
    : null
  return {
    writes,
    rows,
    from(table) {
      const st = { table, filters: {} }
      const q = {
        select() { return q }, eq(f, v) { st.filters[f] = v; return q }, limit() { return q },
        insert(payload) { st.op = 'insert'; st.payload = payload; return q },
        update(payload) { st.op = 'update'; st.payload = payload; return q },
        async run() {
          if (st.op) writes.push({ table, op: st.op, payload: st.payload, filters: st.filters })
          if (table === 'gpu_providers') return { data: [], error: null }
          if (st.op === 'insert') return missing(st.payload) || { data: { ...st.payload }, error: null }
          if (st.op === 'update') {
            const err = missing(st.payload)
            if (err) return err
            const row = rows.find((r) => r.id === st.filters.id)
            if (!row) return { data: null, error: null }
            Object.assign(row, st.payload)
            return { data: { ...row }, error: null }
          }
          return { data: [], error: null }
        },
        single() { return q.run() }, maybeSingle() { return q.run() },
        then(res, rej) { return q.run().then(res, rej) },
      }
      return q
    },
  }
}

async function call(supabase, method, url, body) {
  const mw = createSupabaseApiMiddleware({ supabase, admin: { sub: 'admin-1', role: 'superadmin' } })
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
  Object.assign(req, { method, url, headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  const errors = console.error
  console.error = () => {}
  try { await mw(req, res, () => { res.statusCode = 404 }) } finally { console.error = errors }
  return { status: res.statusCode, json: JSON.parse(res.body || '{}') }
}

const url = (id = LISTING) => `/api/admin/data/gpu-listings/${id}/catalogue`

test('an admin-created listing is activated in the catalogue (043) and still created before 043', async () => {
  const after = fakeSupabase('043')
  const created = await call(after, 'POST', '/api/admin/data/gpu-listings', { name: 'NVIDIA L4', price: 50 })
  assert.equal(created.status, 201)
  const inserts = after.writes.filter((w) => w.table === 'gpu_listings' && w.op === 'insert')
  assert.equal(inserts.length, 1)
  assert.ok(inserts[0].payload.catalogue_activated_at, 'activation set by the admin create')

  const before = fakeSupabase('pre043')
  const legacy = await call(before, 'POST', '/api/admin/data/gpu-listings', { name: 'NVIDIA L4', price: 50 })
  assert.equal(legacy.status, 201)
  const tries = before.writes.filter((w) => w.table === 'gpu_listings' && w.op === 'insert')
  assert.equal(tries.length, 2, 'retried once without the 043 column')
  assert.ok(!('catalogue_activated_at' in tries[1].payload) && !('listing_source' in tries[1].payload), 'both 043 columns dropped')
})

test('the catalogue route activates and hides a listing without deleting it', async () => {
  const supabase = fakeSupabase('043')
  const shown = await call(supabase, 'PATCH', url(), { active: true })
  assert.equal(shown.status, 200)
  assert.ok(shown.json.listing.catalogue_activated_at)
  const hidden = await call(supabase, 'PATCH', url(), { active: false })
  assert.equal(hidden.status, 200)
  assert.equal(hidden.json.listing.catalogue_activated_at, null)
  assert.equal(supabase.rows.length, 1, 'the row is kept')
  assert.ok(supabase.writes.every((w) => w.op === 'update' && Object.keys(w.payload).sort().join() === 'catalogue_activated_at,updated_at'),
    'only the activation (and updated_at) is written')
})

test('the catalogue route validates input, 404s an unknown listing and answers 409 before 043', async () => {
  const supabase = fakeSupabase('043')
  assert.equal((await call(supabase, 'PATCH', url('not-a-uuid'), { active: true })).status, 400)
  assert.equal((await call(supabase, 'PATCH', url(), { active: 'yes' })).status, 400)
  assert.equal((await call(supabase, 'PATCH', url('99999999-2222-4333-8444-555555555555'), { active: true })).status, 404)
  const before = await call(fakeSupabase('pre043'), 'PATCH', url(), { active: true })
  assert.equal(before.status, 409)
  assert.equal(before.json.code, 'MIGRATION_043_REQUIRED')
})
