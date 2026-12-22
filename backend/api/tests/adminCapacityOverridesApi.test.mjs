/**
 * Admin GPU capacity overrides API (migration 048): create, change with the expected version, restore, history,
 * no deletion, Super Admin writes, and the pre-048 answer. In-memory Supabase double that behaves like the 048
 * triggers (version = old + 1 on every update, one history row per insert/update with changed_by = updated_by).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { handleAdminCapacityOverridesApi } from '../adminCapacityOverridesApi.js'
import { createAdminAuthMiddleware } from '../../auth/adminAuth.js'
import { createSupabaseApiMiddleware } from '../supabaseApi.js'

const SUPERADMIN = { id: 'd9a494cb-1e8d-4bca-8142-19687fa9138b', role: 'superadmin' }
const ADMIN = { id: '22222222-2222-4222-8222-222222222222', role: 'admin' }
const MISSING = '99999999-9999-4999-8999-999999999999'
const KEYS = ['provider_id', 'gpu_id', 'region']
// The columns migration 048 defines; selecting any other column fails like PostgREST does (42703).
const COLUMNS = {
  gpu_capacity_overrides: ['id', 'provider_id', 'gpu_id', 'region', 'status', 'reason', 'updated_by', 'version', 'created_at', 'updated_at'],
  gpu_capacity_override_history: ['id', 'override_id', 'provider_id', 'gpu_id', 'region', 'action', 'previous_status', 'new_status',
    'old_version', 'new_version', 'reason', 'changed_by', 'changed_at'],
}

function makeDouble({ missingTable = false } = {}) {
  const tables = { gpu_capacity_overrides: [], gpu_capacity_override_history: [] }
  let seq = 0
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
  const audit = (row, old) => tables.gpu_capacity_override_history.push({
    id: uuid(), override_id: row.id, provider_id: row.provider_id, gpu_id: row.gpu_id, region: row.region,
    action: old ? 'updated' : 'created', previous_status: old?.status ?? null, new_status: row.status,
    old_version: old?.version ?? null, new_version: row.version, reason: row.reason, changed_by: row.updated_by,
    changed_at: new Date().toISOString(),
  })

  function from(table) {
    const st = { filters: [], op: 'select' }
    const q = {
      select(cols) { st.cols = cols; return q },
      eq(field, value) { st.filters.push([field, value]); return q },
      order(field, { ascending = true } = {}) { st.order = [field, ascending]; return q },
      insert(row) { st.op = 'insert'; st.payload = row; return q },
      update(patch) { st.op = 'update'; st.payload = patch; return q },
      maybeSingle() { st.one = 'maybe'; return run() },
      single() { st.one = 'single'; return run() },
      then(resolve, reject) { return run().then(resolve, reject) },
    }
    const match = (row) => st.filters.every(([f, v]) => row[f] === v)
    async function run() {
      if (missingTable) return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${table}'` } }
      const unknown = (st.cols && st.cols !== '*' ? st.cols.split(',').map((c) => c.trim()) : []).filter((c) => !COLUMNS[table].includes(c))
      if (unknown.length) return { data: null, error: { code: '42703', message: `column ${table}.${unknown[0]} does not exist` } }
      const rows = tables[table]
      let out
      if (st.op === 'insert') {
        const r = st.payload
        if (!['available', 'paused', 'maintenance'].includes(r.status) || r.gpu_id.endsWith('-spot') || !r.updated_by) {
          return { data: null, error: { code: '23514', message: 'check constraint' } }
        }
        if (rows.some((x) => KEYS.every((k) => x[k] === r[k]))) {
          return { data: null, error: { code: '23505', message: 'duplicate key gpu_capacity_overrides_offer_key' } }
        }
        const now = new Date().toISOString()
        const row = { id: uuid(), reason: null, ...r, version: 1, created_at: now, updated_at: now }  // guard: version 1
        rows.push(row)
        audit(row, null)
        out = [row]
      } else if (st.op === 'update') {
        out = []
        for (const row of rows.filter(match)) {
          const old = { ...row }
          Object.assign(row, st.payload, { version: old.version + 1, updated_at: new Date().toISOString() })
          audit(row, old)
          out.push(row)
        }
      } else {
        out = rows.filter(match)
        if (st.order) {
          const [f, asc] = st.order
          out = [...out].sort((a, b) => (a[f] < b[f] ? -1 : a[f] > b[f] ? 1 : 0) * (asc ? 1 : -1))
        }
      }
      out = out.map((r) => structuredClone(r))
      if (st.one) return { data: out[0] ?? null, error: null }
      return { data: out, error: null }
    }
    return q
  }
  return { tables, from }
}

function req(method, url, body) {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  return Object.assign(r, { method, url, headers: { 'content-type': 'application/json' } })
}

function res() {
  return {
    statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k] = v },
    end(chunk = '') { this.body += chunk },
    json() { return JSON.parse(this.body) },
  }
}

async function call(supabase, method, url, body, admin = SUPERADMIN) {
  const r = res()
  await handleAdminCapacityOverridesApi(req(method, url, body), r, url.split('?')[0], { supabase, admin })
  return r
}

const BASE = '/api/admin/capacity-overrides'
const create = (supabase, body = {}, admin) => call(supabase, 'POST', BASE, {
  provider_id: 'JarvisLabs', gpu_id: 'h100-sxm5-spot', region: 'in-south-1', status: 'paused', reason: 'rack swap', ...body,
}, admin)

test('create stores the base GPU id for one on-demand + spot override, sets updated_by and writes history', async () => {
  const supabase = makeDouble()
  const r = await create(supabase)
  assert.equal(r.statusCode, 201, r.body)
  const o = r.json().override
  assert.deepEqual([o.provider_id, o.gpu_id, o.region, o.status, o.version, o.updated_by],
    ['jarvislabs', 'h100-sxm5', 'in-south-1', 'paused', 1, SUPERADMIN.id])
  const one = (await call(supabase, 'GET', `${BASE}/${o.id}`)).json()
  assert.deepEqual(one.history.map((h) => [h.action, h.new_status, h.new_version, h.changed_by]),
    [['created', 'paused', 1, SUPERADMIN.id]])

  const dup = await create(supabase, { gpu_id: 'h100-sxm5', status: 'maintenance' })
  assert.equal(dup.statusCode, 409)
  assert.equal(dup.json().code, 'OVERRIDE_EXISTS')
  assert.equal(dup.json().override.id, o.id)
})

test('create validates every field', async () => {
  const supabase = makeDouble()
  for (const body of [{ status: 'offline' }, { status: undefined }, { provider_id: ' ' }, { gpu_id: '' }, { gpu_id: '-spot' },
    { region: 'x'.repeat(129) }, { reason: 'x'.repeat(1001) }, { reason: 5 }]) {
    const r = await create(supabase, body)
    assert.equal(r.statusCode, 400, JSON.stringify(body))
  }
  assert.equal(supabase.tables.gpu_capacity_overrides.length, 0)
})

test('updates need the expected version; a stale version is a 409 and changes nothing', async () => {
  const supabase = makeDouble()
  const { id } = (await create(supabase)).json().override
  const ok = await call(supabase, 'PATCH', `${BASE}/${id}`, { status: 'maintenance', reason: 'firmware', expected_version: 1 })
  assert.equal(ok.statusCode, 200, ok.body)
  assert.deepEqual([ok.json().override.status, ok.json().override.version], ['maintenance', 2])

  const stale = await call(supabase, 'PATCH', `${BASE}/${id}`, { status: 'available', expected_version: 1 }, { ...SUPERADMIN, id: 'other-admin' })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().code, 'STALE_VERSION')
  assert.equal(stale.json().override.version, 2, 'the current row is returned for a reload')
  assert.equal(supabase.tables.gpu_capacity_overrides[0].status, 'maintenance')

  for (const body of [{ status: 'paused' }, { status: 'paused', expected_version: '2' }, { status: 'paused', expected_version: 0 }]) {
    const r = await call(supabase, 'PATCH', `${BASE}/${id}`, body)
    assert.deepEqual([r.statusCode, r.json().code], [400, 'EXPECTED_VERSION_REQUIRED'])
  }
  const extra = await call(supabase, 'PATCH', `${BASE}/${id}`, { status: 'paused', expected_version: 2, version: 9, gpu_id: 'l4' })
  assert.deepEqual([extra.statusCode, extra.json().code], [400, 'INVALID_FIELDS'])
  const missing = await call(supabase, 'PATCH', `${BASE}/${MISSING}`, { status: 'paused', expected_version: 1 })
  assert.equal(missing.statusCode, 404)
})

test('two admins racing on one version: exactly one wins, the other gets 409', async () => {
  const supabase = makeDouble()
  const { id } = (await create(supabase)).json().override
  const [a, b] = await Promise.all([
    call(supabase, 'PATCH', `${BASE}/${id}`, { status: 'maintenance', expected_version: 1 }, { ...SUPERADMIN, id: 'admin-a' }),
    call(supabase, 'PATCH', `${BASE}/${id}`, { status: 'available', expected_version: 1 }, { ...SUPERADMIN, id: 'admin-b' }),
  ])
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409])
  assert.equal(supabase.tables.gpu_capacity_override_history.length, 2, 'created + one update')
})

test('restore sets available, keeps the row and its history; DELETE is refused', async () => {
  const supabase = makeDouble()
  const { id } = (await create(supabase)).json().override
  const restored = await call(supabase, 'POST', `${BASE}/${id}/restore`, { expected_version: 1, reason: 'back in service' })
  assert.equal(restored.statusCode, 200, restored.body)
  assert.deepEqual([restored.json().override.status, restored.json().override.version], ['available', 2])
  const del = await call(supabase, 'DELETE', `${BASE}/${id}`)
  assert.deepEqual([del.statusCode, del.json().code], [405, 'DELETE_NOT_ALLOWED'])
  assert.equal(supabase.tables.gpu_capacity_overrides.length, 1)
  const one = (await call(supabase, 'GET', `${BASE}/${id}`)).json()
  assert.deepEqual(one.history.map((h) => `${h.new_version}:${h.previous_status}:${h.new_status}`), ['2:paused:available', '1:null:paused'])
  assert.ok(one.history.every((h) => !('old_status' in h)), 'history uses previous_status, as migration 048 names it')
  const list = (await call(supabase, 'GET', `${BASE}?status=available`)).json()
  assert.deepEqual(list.overrides.map((o) => o.id), [id])
  assert.equal((await call(supabase, 'GET', `${BASE}?status=bogus`)).statusCode, 400)
})

test('admins can read; only a Super Admin can write', async () => {
  const supabase = makeDouble()
  const { id } = (await create(supabase)).json().override
  assert.equal((await call(supabase, 'GET', BASE, undefined, ADMIN)).statusCode, 200)
  assert.equal((await call(supabase, 'GET', `${BASE}/${id}`, undefined, ADMIN)).statusCode, 200)
  for (const [method, url, body] of [['POST', BASE, { provider_id: 'mock', gpu_id: 'l4', region: 'r', status: 'paused' }],
    ['PATCH', `${BASE}/${id}`, { status: 'available', expected_version: 1 }], ['POST', `${BASE}/${id}/restore`, { expected_version: 1 }]]) {
    assert.equal((await call(supabase, method, url, body, ADMIN)).statusCode, 403, `${method} ${url}`)
  }
  assert.equal((await call(supabase, 'POST', BASE, { provider_id: 'mock', gpu_id: 'l4', region: 'r', status: 'paused' }, { role: 'superadmin' })).statusCode, 401,
    'no admin id means no updated_by: refused')
  assert.equal(supabase.tables.gpu_capacity_overrides[0].status, 'paused')
})

test('bad ids and routes', async () => {
  const supabase = makeDouble()
  assert.equal((await call(supabase, 'GET', `${BASE}/not-a-uuid`)).statusCode, 400)
  assert.equal((await call(supabase, 'GET', `${BASE}/${MISSING}`)).statusCode, 404)
  assert.equal((await call(supabase, 'POST', `${BASE}/${MISSING}/delete`, {})).statusCode, 404)
})

test('before migration 048 every route answers 409 MIGRATION_048_REQUIRED', async () => {
  const supabase = makeDouble({ missingTable: true })
  for (const [method, url, body] of [['GET', BASE], ['POST', BASE, { provider_id: 'mock', gpu_id: 'l4', region: 'r', status: 'paused' }],
    ['GET', `${BASE}/${MISSING}`], ['PATCH', `${BASE}/${MISSING}`, { status: 'paused', expected_version: 1 }]]) {
    const r = await call(supabase, method, url, body)
    assert.deepEqual([r.statusCode, r.json().code], [409, 'MIGRATION_048_REQUIRED'], `${method} ${url}`)
  }
})

test('routing: the admin auth middleware passes the paths on, and the API refuses requests without an admin token', async () => {
  let passed = 0
  const authMw = createAdminAuthMiddleware({ sessionSecret: 's'.repeat(48) })
  await authMw(req('GET', BASE), res(), () => { passed += 1 })
  await authMw(req('PATCH', `${BASE}/${MISSING}`, {}), res(), () => { passed += 1 })
  assert.equal(passed, 2)

  process.env.ADMIN_SESSION_SECRET = 'test-secret-key-at-least-32-characters-long'
  const supabase = makeDouble()
  for (const [method, url, body] of [['GET', BASE], ['POST', BASE, { provider_id: 'mock', gpu_id: 'l4', region: 'r', status: 'paused' }]]) {
    const r = res()
    let fellThrough = false
    await createSupabaseApiMiddleware({ supabase })(req(method, url, body), r, () => { fellThrough = true })
    assert.equal(fellThrough, false, 'handled by the admin API, not passed on')
    assert.equal(r.statusCode, 401, `${method} ${url}`)
  }
  assert.equal(supabase.tables.gpu_capacity_overrides.length, 0)
})
