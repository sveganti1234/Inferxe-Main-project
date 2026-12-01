import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'

// P2f admin storage monitoring: alert thresholds, aggregation, missing configuration, failure handling, and the
// real admin middleware chain (admin auth -> supabase API -> handleAdminApi) for permissions.
// Supabase REST is a stubbed fetch on a closed loopback URL.
const SECRET = 's'.repeat(48)
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
process.env.ADMIN_SESSION_SECRET = SECRET

const storage = await import('../api/adminStorageApi.js')
const { createAdminAuthMiddleware, createAdminToken } = await import('../auth/adminAuth.js')
const { createSupabaseApiMiddleware } = await import('../api/supabaseApi.js')
const { computeStorageAlerts, readByteSetting, handleAdminStorageApi } = storage

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const HOUR = 3600 * 1000
const okBudget = (value) => ({ value, source: 'env', valid: true })
const unset = { value: null, source: 'unset', valid: true }

// ── Pure threshold logic ─────────────────────────────────────────────────────────

function alerts(overrides = {}) {
  return computeStorageAlerts({
    totals: { customers: 1, charged_bytes: 0 }, storageBudget: okBudget(1000), egressLimit: okBudget(1000),
    egressBytes: 0, cleanup: { last_run_at: new Date(NOW - HOUR).toISOString() }, stuckDeleting: [], now: NOW,
    ...overrides,
  })
}
const codes = (list) => list.map((a) => `${a.code}:${a.severity}`)

test('storage budget alert at 80% (warning) and 100% (critical)', () => {
  assert.deepEqual(codes(alerts({ totals: { customers: 1, charged_bytes: 799 } })), [])
  assert.deepEqual(codes(alerts({ totals: { customers: 1, charged_bytes: 800 } })), ['storage_budget_threshold:warning'])
  const crit = alerts({ totals: { customers: 1, charged_bytes: 1000 } })
  assert.deepEqual(codes(crit), ['storage_budget_threshold:critical'])
  assert.deepEqual([crit[0].value, crit[0].threshold, crit[0].limit], [1000, 800, 1000])
  assert.deepEqual(codes(alerts({ storageBudget: { value: null, source: 'env', valid: false } })), ['storage_budget_invalid:warning'])
  // no approved budget: an info status only, never a threshold alert, however large the usage
  for (const charged of [0, 800, 10 ** 15]) {
    assert.deepEqual(codes(alerts({ storageBudget: unset, totals: { customers: 1, charged_bytes: charged } })),
      ['storage_budget_not_configured:info'], String(charged))
  }
})

test('egress alert at 80% / 100% of the platform limit; missing or invalid limit reported separately', () => {
  assert.deepEqual(codes(alerts({ egressBytes: 799 })), [])
  assert.deepEqual(codes(alerts({ egressBytes: 800 })), ['egress_threshold:warning'])
  const crit = alerts({ egressBytes: 1200 })
  assert.deepEqual(codes(crit), ['egress_threshold:critical'])
  assert.match(crit[0].basis, /^estimated/)
  assert.deepEqual(codes(alerts({ egressLimit: unset, egressBytes: 10 ** 12 })), ['egress_limit_not_configured:info'])
  assert.deepEqual(codes(alerts({ egressLimit: { value: null, source: 'env', valid: false } })), ['egress_limit_invalid:warning'])
})

test('cleanup stale after more than 6 hours, never-ran only matters when there is data', () => {
  const at = (ms) => ({ last_run_at: new Date(NOW - ms).toISOString() })
  assert.deepEqual(codes(alerts({ cleanup: at(6 * HOUR) })), [])
  assert.deepEqual(codes(alerts({ cleanup: at(6 * HOUR + 1000) })), ['cleanup_stale:warning'])
  assert.deepEqual(codes(alerts({ cleanup: { last_run_at: 'not-a-date' } })), ['cleanup_stale:warning'])
  assert.deepEqual(codes(alerts({ cleanup: null })), ['cleanup_never_ran:warning'])
  assert.deepEqual(codes(alerts({ cleanup: null, totals: { customers: 0, charged_bytes: 0 } })), [])
})

test('volume stuck in deleting is reported with count and oldest time', () => {
  const stuck = [{ id: 'v1', updated_at: '2026-12-01T05:00:00Z' }, { id: 'v2', updated_at: '2026-12-01T07:00:00Z' }]
  const [a] = alerts({ stuckDeleting: stuck })
  assert.deepEqual([a.code, a.count, a.oldest_since], ['volume_deletion_stuck', 2, '2026-12-01T05:00:00Z'])
})

test('byte settings: digits only, never an invented limit', () => {
  assert.deepEqual(readByteSetting({}, 'X'), { value: null, source: 'unset', valid: true })
  assert.deepEqual(readByteSetting({}, 'X', 5), { value: 5, source: 'default', valid: true })
  assert.deepEqual(readByteSetting({ X: '0' }, 'X'), { value: 0, source: 'env', valid: true })
  for (const bad of ['1e9', '-1', '1.5', '10GB', ' 12 3']) assert.equal(readByteSetting({ X: bad }, 'X').valid, false, bad)
})

// ── Handler with a fake Supabase ─────────────────────────────────────────────────

function fakeSupabase(tables, { failOn = null } = {}) {
  const calls = []
  return {
    calls,
    from(table) {
      const call = { table, filters: [], order: [], limit: null, single: false }
      calls.push(call)
      const q = {
        select() { return q }, order(c, o) { call.order.push([c, o?.ascending]); return q }, limit(n) { call.limit = n; return q },
        eq(c, v) { call.filters.push(['eq', c, v]); return q }, lt(c, v) { call.filters.push(['lt', c, v]); return q },
        in(c, v) { call.filters.push(['in', c, v]); return q }, maybeSingle() { call.single = true; return q },
        then(resolve) {
          if (failOn === table) return resolve({ data: null, error: { message: `relation secret_${table} denied` } })
          let rows = typeof tables[table] === 'function' ? tables[table](call) : (tables[table] || [])
          for (const [op, c, v] of call.filters) {
            if (op === 'eq') rows = rows.filter((r) => r[c] === v)
            if (op === 'in') rows = rows.filter((r) => v.includes(r[c]))
          }
          if (call.limit) rows = rows.slice(0, call.limit)
          return resolve({ data: call.single ? (rows[0] || null) : rows, error: null })
        },
      }
      return q
    },
  }
}

const usageRows = Array.from({ length: 25 }, (_, i) => ({
  user_id: `u${String(i).padStart(2, '0')}`, volumes: 1, deleting_volumes: 0, committed_bytes: 100 - i,
  unverified_charged_bytes: 0, replaced_bytes: 0, charged_bytes: 1000 - i, uncommitted_uploads: 0,
  reservations_last_hour: 0, egress_bytes_this_month: i,
}))

function tables(extra = {}) {
  return {
    storage_volume_usage_totals: [{ customers: 25, volumes: 25, deleting_volumes: 1, committed_bytes: 2200,
      charged_bytes: 850_000_000, uncommitted_uploads: 2, egress_bytes_this_month: 300, oldest_deleting_since: null }],
    storage_volume_usage_by_customer: () => [...usageRows].sort((a, b) => b.charged_bytes - a.charged_bytes),
    storage_volume_maintenance: [{ name: 'cleanup', last_run_at: new Date(NOW - 7 * HOUR).toISOString(), run_count: 9,
      last_result: { deleted: 1 } }],
    storage_volumes: (call) => (call.filters.some(([op, c, v]) => op === 'eq' && c === 'status' && v === 'deleting')
      ? [{ id: 'v-old', user_id: 'u03', updated_at: new Date(NOW - 4 * HOUR).toISOString(), status: 'deleting' }]
      : [{ id: 'v1', user_id: 'u01', name: 'data', status: 'available', capacity_gb: 1, used_bytes: 99, storage_type: 'supabase_sync',
        created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' }]),
    profiles: usageRows.map((r) => ({ user_id: r.user_id, email: `${r.user_id}@corp.example`, full_name: r.user_id.toUpperCase() })),
    ...extra,
  }
}

async function handle(path, { method = 'GET', env = {}, supabase = fakeSupabase(tables()) } = {}) {
  const res = { statusCode: 0, headers: {}, body: '', setHeader(n, v) { this.headers[n.toLowerCase()] = v }, end(b) { this.body = b } }
  await handleAdminStorageApi({ method }, res, path, { supabase, now: NOW, env })
  return { status: res.statusCode, json: JSON.parse(res.body), headers: res.headers, supabase }
}

test('platform usage: totals, top 20 by storage, estimated egress, cleanup and alerts', async () => {
  const env = { INFERXE_VOLUME_EGRESS_BYTES_TOTAL: '1000', INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER: '500',
    INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '1000000000' }
  const { status, json, supabase, headers } = await handle('/api/admin/data/storage/usage', { env })
  assert.equal(status, 200)
  assert.equal(headers['cache-control'], 'no-store')
  assert.equal(json.platform.customers, 25)
  assert.equal(json.top_customers.length, 20)
  assert.deepEqual(json.top_customers.slice(0, 2).map((c) => [c.user_id, c.charged_bytes, c.email]),
    [['u00', 1000, 'u00@corp.example'], ['u01', 999, 'u01@corp.example']])
  const topQuery = supabase.calls.find((c) => c.table === 'storage_volume_usage_by_customer')
  assert.deepEqual([topQuery.limit, topQuery.order[0]], [20, ['charged_bytes', false]])
  assert.deepEqual([json.storage_budget.configured, json.storage_budget.status, json.storage_budget.budget_bytes,
    json.storage_budget.percentage, json.storage_budget.charged_bytes], [true, 'configured', 1_000_000_000, 85, 850_000_000])
  assert.equal(json.download_egress.estimated_bytes, 300)
  assert.match(json.download_egress.basis, /^estimated/)
  assert.deepEqual(json.download_egress.measured, { available: false, source: json.download_egress.measured.source })
  assert.match(json.download_egress.measured.source, /Supabase dashboard/)
  assert.equal(json.download_egress.downloads_enabled, true)
  assert.deepEqual(json.stuck_deleting_volumes.map((v) => v.volume_id), ['v-old'])
  assert.deepEqual(codes(json.alerts).sort(), ['cleanup_stale:warning', 'storage_budget_threshold:warning',
    'volume_deletion_stuck:warning'])
  const stuckQuery = supabase.calls.find((c) => c.table === 'storage_volumes')
  assert.deepEqual(stuckQuery.filters.find(([op]) => op === 'lt'), ['lt', 'updated_at', new Date(NOW - 3 * HOUR).toISOString()])
})

test('missing configuration is reported, never invented', async () => {
  const { json } = await handle('/api/admin/data/storage/usage', { env: {} })
  assert.equal(json.download_egress.platform_limit_bytes, null)
  assert.equal(json.download_egress.estimated_percent, null)
  assert.equal(json.download_egress.downloads_enabled, false)
  assert.ok(codes(json.alerts).includes('egress_limit_not_configured:info'))
})

test('storage budget: only an explicit value is a budget; missing and invalid values give no percentage or threshold', async () => {
  const thresholdAlerts = (json) => codes(json.alerts).filter((c) => c.startsWith('storage_budget_threshold'))
  // missing: usage stays visible, nothing is derived from the backend's internal fallback (850 MB would be 85% of it)
  const missing = (await handle('/api/admin/data/storage/usage', { env: {} })).json
  assert.deepEqual(missing.storage_budget, { ...missing.storage_budget, configured: false, status: 'not configured',
    budget_bytes: null, percentage: null, charged_bytes: 850_000_000 })
  assert.equal(missing.platform.charged_bytes, 850_000_000)
  assert.deepEqual(thresholdAlerts(missing), [])
  assert.ok(codes(missing.alerts).includes('storage_budget_not_configured:info'))
  assert.ok(!JSON.stringify(missing).includes('1000000000'), 'the fallback value is never reported')
  // invalid: reported as invalid, no budget, no percentage, no threshold
  for (const bad of ['1GB', '-1', '1.5', '1e9', 'abc']) {
    const json = (await handle('/api/admin/data/storage/usage', { env: { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: bad } })).json
    assert.deepEqual([json.storage_budget.configured, json.storage_budget.status, json.storage_budget.budget_bytes,
      json.storage_budget.percentage], [false, 'invalid', null, null], bad)
    assert.ok(codes(json.alerts).includes('storage_budget_invalid:warning'), bad)
    assert.deepEqual(thresholdAlerts(json), [], bad)
  }
  // valid explicit values
  const tight = (await handle('/api/admin/data/storage/usage', { env: { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '850000000' } })).json
  assert.deepEqual([tight.storage_budget.configured, tight.storage_budget.budget_bytes, tight.storage_budget.percentage],
    [true, 850_000_000, 100])
  assert.deepEqual(thresholdAlerts(tight), ['storage_budget_threshold:critical'])
  const roomy = (await handle('/api/admin/data/storage/usage', { env: { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '2000000000' } })).json
  assert.deepEqual([roomy.storage_budget.percentage, thresholdAlerts(roomy)], [42.5, []])
})

test('a zero storage budget is invalid, with zero usage and with positive usage', async () => {
  assert.deepEqual(storage.readStorageBudget({ INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '0' }), { value: null, source: 'env', valid: false })
  assert.deepEqual(storage.readStorageBudget({ INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '1' }), { value: 1, source: 'env', valid: true })
  const zeroUsage = fakeSupabase(tables({ storage_volume_usage_totals: [{ customers: 0, charged_bytes: 0 }],
    storage_volume_usage_by_customer: [] }))
  for (const [label, supabase, charged] of [['zero usage', zeroUsage, 0], ['positive usage', fakeSupabase(tables()), 850_000_000]]) {
    const json = (await handle('/api/admin/data/storage/usage', { supabase, env: { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '0' } })).json
    assert.deepEqual([json.storage_budget.configured, json.storage_budget.status, json.storage_budget.budget_bytes,
      json.storage_budget.percentage, json.storage_budget.charged_bytes], [false, 'invalid', null, null, charged], label)
    const storageAlerts = json.alerts.filter((a) => a.code.startsWith('storage_budget'))
    assert.deepEqual(storageAlerts.map((a) => `${a.code}:${a.severity}`), ['storage_budget_invalid:warning'], label)
    assert.match(storageAlerts[0].message, /positive whole number/)
  }
})

test('operational validity mirrors the storage backend: minimum valid and invalid budgets', () => {
  const ev = (env) => storage.evaluateStorageBudget(env)
  const B = 'INFERXE_VOLUME_STORAGE_BUDGET_BYTES'
  // default max file 50,000,000 and default 25% customer cap -> minimum budget 200,000,000
  const min = ev({ [B]: '200000000' })
  assert.deepEqual([min.status, min.value, min.requirements.customer_cap_bytes, min.requirements.minimum_budget_bytes],
    ['configured', 200_000_000, 50_000_000, 200_000_000])
  const below = ev({ [B]: '199999999' })
  assert.deepEqual([below.status, below.value, below.set_bytes, below.reasons, below.requirements.minimum_budget_bytes],
    ['operationally invalid', null, 199_999_999, ['customer_cap_below_max_file'], 200_000_000])
  assert.deepEqual(ev({ [B]: '1' }).reasons, ['budget_below_max_file', 'customer_cap_below_max_file'])
  // an explicit customer cap is respected: the budget then only has to cover one upload
  const cap = 'INFERXE_VOLUME_MAX_BYTES_PER_CUSTOMER'
  assert.equal(ev({ [B]: '50000000', [cap]: '50000000' }).status, 'configured')
  assert.equal(ev({ [B]: '50000000', [cap]: '50000000' }).requirements.minimum_budget_bytes, 50_000_000)
  assert.deepEqual(ev({ [B]: '49999999', [cap]: '50000000' }).reasons, ['budget_below_max_file'])
  assert.deepEqual(ev({ [B]: '1000000000', [cap]: '49999999' }).reasons, ['customer_cap_below_max_file'])
  assert.equal(ev({ [B]: '1000000000', [cap]: '60000000' }).requirements.customer_cap_source, 'explicit')
  // a smaller max file lowers the minimum (4x with the default cap)
  const mf = 'INFERXE_VOLUME_MAX_FILE_BYTES'
  assert.equal(ev({ [B]: '40000000', [mf]: '10000000' }).status, 'configured')
  assert.deepEqual(ev({ [B]: '39999999', [mf]: '10000000' }).reasons, ['customer_cap_below_max_file'])
  // malformed companion settings: the backend would refuse to start
  assert.deepEqual(ev({ [B]: '1000000000', [mf]: '50MB' }).reasons, ['max_file_setting_invalid'])
  assert.deepEqual(ev({ [B]: '1000000000', [cap]: '-1' }).reasons, ['customer_cap_setting_invalid'])
  // unset / malformed budget keep their own statuses; Python int() forms the backend accepts are accepted
  assert.equal(ev({}).status, 'not configured')
  for (const bad of ['abc', '1e9', '-5', '0']) assert.equal(ev({ [B]: bad }).status, 'invalid', bad)
  for (const ok of ['1_000_000_000', '+200000000', ' 200000000 ']) assert.equal(ev({ [B]: ok }).status, 'configured', ok)
})

test('report and alerts for an operationally invalid budget: usage visible, no percentage, no threshold', async () => {
  for (const [label, env] of [['1 byte', { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '1' }],
                              ['just below minimum', { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '199999999' }]]) {
    const json = (await handle('/api/admin/data/storage/usage', { env })).json
    const b = json.storage_budget
    assert.deepEqual([b.configured, b.status, b.budget_bytes, b.percentage, b.charged_bytes, b.requirements.minimum_budget_bytes],
      [false, 'operationally invalid', null, null, 850_000_000, 200_000_000], label)
    assert.equal(b.set_bytes, Number(env.INFERXE_VOLUME_STORAGE_BUDGET_BYTES), label)
    const storageAlerts = json.alerts.filter((a) => a.code.startsWith('storage_budget'))
    assert.deepEqual(storageAlerts.map((a) => `${a.code}:${a.severity}`), ['storage_budget_unusable:warning'], label)
    assert.equal(storageAlerts[0].minimum_budget_bytes, 200_000_000)
    assert.ok(codes(json.alerts).includes('cleanup_stale:warning'), label)  // other alerts unaffected
  }
  const ok = (await handle('/api/admin/data/storage/usage', { env: { INFERXE_VOLUME_STORAGE_BUDGET_BYTES: '200000000' } })).json
  assert.deepEqual([ok.storage_budget.status, ok.storage_budget.percentage], ['configured', 425])
  assert.ok(codes(ok.alerts).includes('storage_budget_threshold:critical'))
})

test('egress reporting is unaffected by the storage budget status', async () => {
  const env = { INFERXE_VOLUME_EGRESS_BYTES_TOTAL: '375', INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER: '500' }
  for (const budget of [undefined, '2000000000', 'bad']) {
    const json = (await handle('/api/admin/data/storage/usage',
      { env: budget === undefined ? env : { ...env, INFERXE_VOLUME_STORAGE_BUDGET_BYTES: budget } })).json
    assert.deepEqual([json.download_egress.estimated_bytes, json.download_egress.estimated_percent,
      json.download_egress.downloads_enabled], [300, 80, true], String(budget))
    assert.ok(codes(json.alerts).includes('egress_threshold:warning'), String(budget))
  }
})

test('per-customer report is scoped to that customer only', async () => {
  const { status, json, supabase } = await handle('/api/admin/data/storage/customers/u01',
    { env: { INFERXE_VOLUME_EGRESS_BYTES_PER_CUSTOMER: '10' } })
  assert.equal(status, 200)
  assert.equal(json.customer.user_id, 'u01')
  assert.equal(json.customer.usage.charged_bytes, 999)
  assert.deepEqual(json.customer.volumes.map((v) => v.id), ['v1'])
  assert.equal(json.customer.download_egress.estimated_percent, 10)
  for (const call of supabase.calls) {
    assert.ok(call.filters.some(([op, c, v]) => op === 'eq' && c === 'user_id' && v === 'u01'), call.table)
  }
  assert.equal((await handle('/api/admin/data/storage/customers/nobody')).status, 404)
  for (const bad of ['%2Fetc', '%00x', 'a%5Cb', 'x'.repeat(129), '%E0%A4%A']) {
    assert.equal((await handle(`/api/admin/data/storage/customers/${bad}`)).status, 400, bad)
  }
})

test('failures return a generic 503 without database details; writes are refused', async () => {
  const errors = []
  const original = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    for (const table of ['storage_volume_usage_totals', 'storage_volume_maintenance', 'profiles']) {
      const { status, json } = await handle('/api/admin/data/storage/usage', { supabase: fakeSupabase(tables(), { failOn: table }) })
      assert.equal(status, 503, table)
      assert.equal(json.code, 'STORAGE_USAGE_UNAVAILABLE')
      assert.doesNotMatch(JSON.stringify(json), /secret_|denied/)
    }
    const broken = { from() { throw new TypeError('boom secret') } }
    assert.equal((await handle('/api/admin/data/storage/usage', { supabase: broken })).status, 503)
  } finally { console.error = original }
  assert.ok(errors.every((line) => !/secret_|denied|boom/.test(line)), errors.join('\n'))
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await handle('/api/admin/data/storage/usage', { method })).status, 405)
  }
  assert.equal((await handle('/api/admin/data/storage/unknown')).status, 404)
})

// ── Permissions through the real middleware chain ────────────────────────────────

const ADMIN_ID = crypto.randomUUID()
const SESSION_ID = crypto.randomUUID()

function stubFetch({ role, rolePermissions = null }) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    const table = url.pathname.replace('/rest/v1/', '')
    calls.push(table)
    const accept = String((init.headers && (init.headers.Accept || init.headers.accept)) || '')
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (table === 'admin_role_permissions') {
      return rolePermissions ? json(200, rolePermissions.map((p) => ({ permission_id: p })))
        : json(404, { code: 'PGRST205', message: 'not found' })
    }
    const rows = {
      admin_sessions: [{ id: SESSION_ID, admin_user_id: ADMIN_ID, session_version: 1, revoked_at: null,
        expires_at: new Date(Date.now() + HOUR).toISOString(), created_at: new Date().toISOString() }],
      admin_users: [{ id: ADMIN_ID, email: 'ops@example.test', role, is_active: true, session_version: 1 }],
      storage_volume_usage_totals: [{ customers: 0, charged_bytes: 0 }],
    }[table] || []
    if (accept.includes('vnd.pgrst.object')) return rows.length ? json(200, rows[0]) : json(406, { code: 'PGRST116' })
    return json(200, rows)
  }
  return { calls, restore: () => { globalThis.fetch = real } }
}

function adminToken(role) {
  const now = Math.floor(Date.now() / 1000)
  return createAdminToken({ sub: ADMIN_ID, sid: SESSION_ID, sv: 1, role, email: 'ops@example.test', iat: now, exp: now + 3600 }, SECRET)
}

async function chain(path, token, headers = {}) {
  const adminMw = createAdminAuthMiddleware({ sessionSecret: SECRET })
  const apiMw = createSupabaseApiMiddleware()
  const req = Readable.from([])
  Object.assign(req, { method: 'GET', url: path, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } })
  const res = {
    statusCode: 200, headers: {}, body: '',
    setHeader(n, v) { this.headers[n.toLowerCase()] = v }, getHeader(n) { return this.headers[n.toLowerCase()] },
    writeHead(c, h = {}) { this.statusCode = c; Object.assign(this.headers, h) }, end(chunk = '') { this.body += chunk },
  }
  await adminMw(req, res, () => apiMw(req, res, () => { res.statusCode = 404; res.end('{}') }))
  return { status: res.statusCode, json: JSON.parse(res.body || '{}') }
}

// Runs first: role permissions are cached for 60 s per role, and this test needs 'admin' without users:view.
test('an admin role without users:view is refused before any storage data is read', async () => {
  const f = stubFetch({ role: 'admin', rolePermissions: ['dashboard:view'] })
  try {
    const { status } = await chain('/api/admin/data/storage/usage', adminToken('admin'))
    assert.equal(status, 403)
    assert.ok(!f.calls.some((t) => t.startsWith('storage_')), f.calls.join(','))
  } finally { f.restore() }
})

test('missing, forged and customer tokens never reach storage data', async () => {
  const customerJwt = `${Buffer.from('{"alg":"RS256","kid":"k"}').toString('base64url')}.${Buffer.from('{"sub":"u01","token_use":"id"}').toString('base64url')}.sig`
  const forged = createAdminToken({ sub: ADMIN_ID, sid: SESSION_ID, sv: 1, role: 'admin', exp: 9e9 }, 'x'.repeat(48))
  const customerRole = createAdminToken({ sub: ADMIN_ID, sid: SESSION_ID, sv: 1, role: 'customer', exp: 9e9 }, SECRET)
  const f = stubFetch({ role: 'admin' })
  try {
    for (const path of ['/api/admin/data/storage/usage', '/api/admin/data/storage/customers/u01']) {
      for (const token of [undefined, 'x.y.z', customerJwt, forged, customerRole]) {
        const { status } = await chain(path, token)
        assert.ok(status === 401 || status === 403, `${path} -> ${status}`)
      }
    }
    assert.ok(!f.calls.some((t) => t.startsWith('storage_') || t === 'profiles'), f.calls.join(','))
  } finally { f.restore() }
})

test('a verified administrator reaches the report through the real middleware chain', async () => {
  const f = stubFetch({ role: 'superadmin' })
  try {
    const { status, json } = await chain('/api/admin/data/storage/usage', adminToken('superadmin'))
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.ok, true)
    assert.deepEqual(json.top_customers, [])
    assert.ok(f.calls.includes('admin_sessions') && f.calls.includes('storage_volume_usage_totals'))
  } finally { f.restore() }
})

test('customer API routes cannot reach platform storage usage', async () => {
  const f = stubFetch({ role: 'admin' })
  try {
    for (const path of ['/api/customer/storage/usage', '/api/customer/admin/data/storage/usage', '/api/customer/storage/volumes/usage']) {
      const { status } = await chain(path, 'customer-token')
      assert.notEqual(status, 200, path)
    }
    assert.ok(!f.calls.some((t) => t.startsWith('storage_volume_usage')), f.calls.join(','))
  } finally { f.restore() }
})
