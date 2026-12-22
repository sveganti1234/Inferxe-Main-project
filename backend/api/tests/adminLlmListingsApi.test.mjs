import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  APPROVED_LLM_PROVIDERS,
  handleAdminLlmListingsApi,
} from '../adminLlmListingsApi.js'
import { createSupabaseApiMiddleware } from '../supabaseApi.js'
import { createAdminToken } from '../../auth/adminAuth.js'

const TEST_SECRET = 'test-secret-key-at-least-32-characters-long'

function createMockReq({ method = 'GET', url = '/api/admin/data/llm-listings', headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  Object.assign(req, {
    method,
    url,
    headers: { 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  })
  return req
}

function createMockRes() {
  const headers = {}
  return {
    statusCode: 200,
    headers,
    body: '',
    ended: false,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v
    },
    end(chunk = '') {
      this.body += chunk
      this.ended = true
    },
    json() {
      return JSON.parse(this.body || '{}')
    },
  }
}

function createLlmMockSupabase({ initialRows = [], missingTagsColumn = false, adminUsers = [], adminSessions = [], rolePermissions = [] } = {}) {
  const rows = initialRows.map((r) => ({ ...r }))
  const auditLogs = []

  function hasMissingTags(selectCols, payload) {
    if (!missingTagsColumn) return false
    if (typeof selectCols === 'string' && /\btags\b/.test(selectCols)) return true
    if (payload && Object.prototype.hasOwnProperty.call(payload, 'tags')) return true
    return false
  }

  function makeQuery(table) {
    const state = { filters: [], selectCols: '', op: 'select', payload: null, single: false }

    const execute = async () => {
      if (table === 'audit_logs' && state.op === 'insert') {
        auditLogs.push({ ...state.payload })
        return { data: state.payload, error: null }
      }
      if (table === 'admin_users') {
        const match = adminUsers.find((r) => state.filters.every((f) => r[f.col] === f.val)) || null
        return { data: state.single ? match : adminUsers, error: null }
      }
      if (table === 'admin_sessions') {
        const match = adminSessions.find((r) => state.filters.every((f) => r[f.col] === f.val)) || null
        return { data: state.single ? match : adminSessions, error: null }
      }
      if (table === 'admin_role_permissions') {
        const filtered = rolePermissions.filter((r) => state.filters.every((f) => r[f.col] === f.val))
        return { data: filtered, error: null }
      }
      if (table !== 'llm_model_endpoints') {
        return { data: state.single ? null : [], error: null }
      }

      if (hasMissingTags(state.selectCols, state.payload)) {
        return {
          data: null,
          error: { code: 'PGRST204', message: "Could not find the 'tags' column of 'llm_model_endpoints' in the schema cache" },
        }
      }

      if (state.op === 'insert') {
        if (rows.some((r) => r.id === state.payload.id)) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
        }
        const inserted = {
          updated_at: '2026-12-21T10:00:00Z',
          ...state.payload,
        }
        rows.push(inserted)
        return { data: state.single ? { ...inserted } : [{ ...inserted }], error: null }
      }

      if (state.op === 'update') {
        const idx = rows.findIndex((r) => state.filters.every((f) => r[f.col] === f.val))
        if (idx === -1) {
          return { data: state.single ? null : [], error: null }
        }
        rows[idx] = {
          ...rows[idx],
          ...state.payload,
          updated_at: '2026-12-21T10:05:00Z',
        }
        return { data: state.single ? { ...rows[idx] } : [{ ...rows[idx] }], error: null }
      }

      if (state.op === 'delete') {
        throw new Error('Hard DELETE on llm_model_endpoints is forbidden in Phase 1!')
      }

      const filtered = rows.filter((r) => state.filters.every((f) => r[f.col] === f.val))
      if (state.single) {
        return { data: filtered[0] ? { ...filtered[0] } : null, error: null }
      }
      return { data: filtered.map((r) => ({ ...r })), error: null }
    }

    const q = {
      select(cols = '*') {
        state.selectCols = cols
        return q
      },
      insert(payload) {
        state.op = 'insert'
        state.payload = payload
        return q
      },
      update(payload) {
        state.op = 'update'
        state.payload = payload
        return q
      },
      delete() {
        state.op = 'delete'
        return q
      },
      eq(col, val) {
        state.filters.push({ col, val })
        return q
      },
      order() {
        return q
      },
      limit() {
        return q
      },
      maybeSingle() {
        state.single = true
        return execute()
      },
      then(resolve, reject) {
        return execute().then(resolve, reject)
      },
    }
    return q
  }

  return {
    rows,
    auditLogs,
    from: (table) => makeQuery(table),
  }
}

const TEST_ADMIN = { id: 'adm-1', email: 'admin@inferxe.com', role: 'admin' }

test('GET /api/admin/data/llm-listings returns formatted catalogue entries and approved providers', async () => {
  const db = createLlmMockSupabase({
    initialRows: [
      {
        id: 'groq/openai/gpt-oss-20b',
        model: 'openai/gpt-oss-20b',
        input_usd_per_1m: 0.17,
        output_usd_per_1m: 0.36,
        commission_pct: 10,
        is_free: false,
        enabled: true,
        source_url: 'https://groq.com/pricing',
        tags: ['reasoning', 'fast'],
        updated_at: '2026-12-20T09:00:00Z',
      },
    ],
  })

  const res = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({ method: 'GET' }),
    res,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )

  assert.equal(res.statusCode, 200)
  const json = res.json()
  assert.equal(json.ok, true)
  assert.deepEqual(json.approved_providers, APPROVED_LLM_PROVIDERS)
  assert.equal(json.listings.length, 1)
  assert.equal(json.listings[0].id, 'groq/openai/gpt-oss-20b')
  assert.equal(json.listings[0].provider, 'groq')
  assert.equal(json.listings[0].commission_pct, 10)
  assert.equal(json.listings[0].source_url, 'https://groq.com/pricing')
  assert.deepEqual(json.listings[0].tags, ['reasoning', 'fast'])
})

test('POST creates valid paid and free models, records audit logs, and rejects duplicate IDs with 409', async () => {
  const db = createLlmMockSupabase()

  // Valid paid model
  const resPaid = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'POST',
      body: {
        id: 'openrouter/meta-llama/llama-3.3-70b',
        model: 'meta-llama/llama-3.3-70b',
        input_usd_per_1m: 0.59,
        output_usd_per_1m: 0.79,
        commission_pct: 12.5,
        source_url: 'https://openrouter.ai/models/meta-llama/llama-3.3-70b',
        enabled: true,
      },
    }),
    resPaid,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resPaid.statusCode, 201)
  assert.equal(resPaid.json().listing.id, 'openrouter/meta-llama/llama-3.3-70b')
  assert.equal(resPaid.json().listing.is_free, false)
  assert.equal(db.auditLogs.length, 1)
  assert.equal(db.auditLogs[0].action, 'admin.llm_listing.created')
  assert.equal(db.auditLogs[0].target_id, 'openrouter/meta-llama/llama-3.3-70b')

  // Valid free model
  const resFree = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'POST',
      body: {
        id: 'openrouter/nvidia/nemotron-3.5-lightning:free',
        input_usd_per_1m: 0,
        output_usd_per_1m: 0,
        is_free: true,
        enabled: true,
      },
    }),
    resFree,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resFree.statusCode, 201)
  assert.equal(resFree.json().listing.is_free, true)
  assert.equal(resFree.json().listing.commission_pct, null)
  assert.equal(resFree.json().listing.source_url, null)
  assert.equal(db.auditLogs.length, 2)

  // Duplicate ID -> 409
  const resDup = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'POST',
      body: {
        id: 'openrouter/meta-llama/llama-3.3-70b',
        input_usd_per_1m: 0.59,
        output_usd_per_1m: 0.79,
      },
    }),
    resDup,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resDup.statusCode, 409)
})

test('POST rejects unsupported providers, invalid/negative pricing, free-flag violations, commission, and source_url', async () => {
  const db = createLlmMockSupabase()

  const badCases = [
    { name: 'nvidia provider', body: { id: 'nvidia/llama-3.1-8b', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1 } },
    { name: 'openai provider', body: { id: 'openai/gpt-4o', input_usd_per_1m: 2.5, output_usd_per_1m: 10 } },
    { name: 'anthropic provider', body: { id: 'anthropic/claude-3-5-sonnet', input_usd_per_1m: 3, output_usd_per_1m: 15 } },
    { name: 'missing slash in id', body: { id: 'groq-no-slash', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1 } },
    { name: 'negative input price', body: { id: 'groq/test-model', input_usd_per_1m: -0.1, output_usd_per_1m: 0.1 } },
    { name: 'non-numeric price', body: { id: 'groq/test-model', input_usd_per_1m: 'abc', output_usd_per_1m: 0.1 } },
    { name: 'boolean price', body: { id: 'groq/test-model', input_usd_per_1m: true, output_usd_per_1m: 0.1 } },
    { name: 'zero price without is_free', body: { id: 'groq/free-no-flag', input_usd_per_1m: 0, output_usd_per_1m: 0, is_free: false } },
    { name: 'is_free with non-zero price', body: { id: 'groq/free-with-price', input_usd_per_1m: 0.1, output_usd_per_1m: 0, is_free: true } },
    { name: 'commission below 0', body: { id: 'groq/test-comm', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1, commission_pct: -1 } },
    { name: 'commission above 100', body: { id: 'groq/test-comm', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1, commission_pct: 101 } },
    { name: 'ftp source_url', body: { id: 'groq/test-url', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1, source_url: 'ftp://example.com/pricing' } },
    { name: 'javascript source_url', body: { id: 'groq/test-url', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1, source_url: 'javascript:alert(1)' } },
    { name: 'invalid source_url', body: { id: 'groq/test-url', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1, source_url: 'not-a-url' } },
    { name: 'enabled non-boolean', body: { id: 'groq/test-en', input_usd_per_1m: 0.1, output_usd_per_1m: 0.1, enabled: 'yes' } },
  ]

  for (const tc of badCases) {
    const res = createMockRes()
    await handleAdminLlmListingsApi(
      createMockReq({ method: 'POST', body: tc.body }),
      res,
      '/api/admin/data/llm-listings',
      { supabase: db, admin: TEST_ADMIN },
    )
    assert.equal(res.statusCode, 400, `Expected 400 for case "${tc.name}", got ${res.statusCode}: ${res.body}`)
  }

  assert.equal(db.rows.length, 0)
  assert.equal(db.auditLogs.length, 0)
})

test('PATCH updates slash-containing model IDs, enforces merged free-pricing rules, and returns 404 when missing', async () => {
  const db = createLlmMockSupabase({
    initialRows: [
      {
        id: 'groq/openai/gpt-oss-20b',
        model: 'openai/gpt-oss-20b',
        input_usd_per_1m: 0.17,
        output_usd_per_1m: 0.36,
        commission_pct: 5,
        is_free: false,
        enabled: true,
        source_url: null,
        updated_at: '2026-12-20T09:00:00Z',
      },
    ],
  })

  // Missing model -> 404
  const resMissing = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({ method: 'PATCH', body: { id: 'groq/does/not-exist', enabled: false } }),
    resMissing,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resMissing.statusCode, 404)

  // Setting both prices to 0 without is_free: true -> 400
  const resBadZero = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'PATCH',
      body: { id: 'groq/openai/gpt-oss-20b', input_usd_per_1m: 0, output_usd_per_1m: 0 },
    }),
    resBadZero,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resBadZero.statusCode, 400)

  // Valid update with slash-containing ID in body
  const resUpdate = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'PATCH',
      body: {
        id: 'groq/openai/gpt-oss-20b',
        input_usd_per_1m: 0.2,
        output_usd_per_1m: 0.4,
        commission_pct: 15,
        source_url: 'https://groq.com/models/gpt-oss-20b',
      },
    }),
    resUpdate,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resUpdate.statusCode, 200)
  const updated = resUpdate.json().listing
  assert.equal(updated.input_usd_per_1m, 0.2)
  assert.equal(updated.output_usd_per_1m, 0.4)
  assert.equal(updated.commission_pct, 15)
  assert.equal(updated.source_url, 'https://groq.com/models/gpt-oss-20b')
  assert.equal(db.auditLogs.length, 1)
  assert.equal(db.auditLogs[0].action, 'admin.llm_listing.updated')
})

test('DELETE soft-disables model (enabled = false) without hard-deleting and writes audit log', async () => {
  const db = createLlmMockSupabase({
    initialRows: [
      {
        id: 'cerebras/gpt-oss-120b',
        model: 'openai/gpt-oss-120b',
        input_usd_per_1m: 0.35,
        output_usd_per_1m: 0.75,
        commission_pct: null,
        is_free: false,
        enabled: true,
        source_url: null,
        updated_at: '2026-12-20T09:00:00Z',
      },
    ],
  })

  const res = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({ method: 'DELETE', body: { id: 'cerebras/gpt-oss-120b' } }),
    res,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )

  assert.equal(res.statusCode, 200)
  assert.equal(res.json().disabled, true)
  assert.equal(res.json().listing.enabled, false)
  // Row still exists in DB (never hard-deleted)
  assert.equal(db.rows.length, 1)
  assert.equal(db.rows[0].enabled, false)
  assert.equal(db.auditLogs.length, 1)
  assert.equal(db.auditLogs[0].action, 'admin.llm_listing.disabled')

  // Missing model -> 404
  const resMissing = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({ method: 'DELETE', body: { id: 'cerebras/missing-model' } }),
    resMissing,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resMissing.statusCode, 404)
})

test('handles missing tags column gracefully on GET, POST, and PATCH', async () => {
  const db = createLlmMockSupabase({
    missingTagsColumn: true,
    initialRows: [
      {
        id: 'gemini/gemini-3.5-flash',
        model: null,
        input_usd_per_1m: 1.5,
        output_usd_per_1m: 9.0,
        commission_pct: null,
        is_free: false,
        enabled: true,
        source_url: null,
        updated_at: '2026-12-20T09:00:00Z',
      },
    ],
  })

  // GET falls back without tags
  const resGet = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({ method: 'GET' }),
    resGet,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resGet.statusCode, 200)
  assert.equal(resGet.json().listings[0].tags, null)
  assert.ok(resGet.json().warnings.length > 0)

  // POST skips tags cleanly and returns warning
  const resPost = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'POST',
      body: {
        id: 'gemini/gemini-3.5-flash-lite',
        input_usd_per_1m: 0.3,
        output_usd_per_1m: 2.5,
        tags: ['vision', 'fast'],
      },
    }),
    resPost,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resPost.statusCode, 201)
  assert.equal(resPost.json().listing.tags, null)
  assert.ok(resPost.json().warnings.length > 0)

  // PATCH skips tags cleanly and still persists pricing update
  const resPatch = createMockRes()
  await handleAdminLlmListingsApi(
    createMockReq({
      method: 'PATCH',
      body: {
        id: 'gemini/gemini-3.5-flash',
        commission_pct: 8,
        tags: ['reasoning'],
      },
    }),
    resPatch,
    '/api/admin/data/llm-listings',
    { supabase: db, admin: TEST_ADMIN },
  )
  assert.equal(resPatch.statusCode, 200)
  assert.equal(resPatch.json().listing.commission_pct, 8)
  assert.ok(resPatch.json().warnings.length > 0)
})

test('middleware enforces auth (401) and permits both admin and superadmin on LLM listings routes', async () => {
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET
  const futureExp = new Date(Date.now() + 60_000).toISOString()
  const db = createLlmMockSupabase({
    initialRows: [],
    adminUsers: [
      { id: 'adm-1', email: 'admin@inferxe.com', role: 'admin', is_active: true, session_version: 1 },
      { id: 'sup-1', email: 'super@inferxe.com', role: 'superadmin', is_active: true, session_version: 1 },
    ],
    adminSessions: [
      { id: 'sid-adm', admin_user_id: 'adm-1', session_version: 1, revoked_at: null, expires_at: futureExp },
      { id: 'sid-sup', admin_user_id: 'sup-1', session_version: 1, revoked_at: null, expires_at: futureExp },
    ],
    rolePermissions: [],
  })

  const mw = createSupabaseApiMiddleware({ supabase: db })

  // Unauthenticated -> 401
  const unauthRes = createMockRes()
  await mw(createMockReq({ method: 'GET', url: '/api/admin/data/llm-listings' }), unauthRes, () => {})
  assert.equal(unauthRes.statusCode, 401)

  const expSec = Math.floor(Date.now() / 1000) + 300
  const adminToken = createAdminToken({ sub: 'adm-1', sid: 'sid-adm', sv: 1, email: 'admin@inferxe.com', role: 'admin', exp: expSec }, TEST_SECRET)
  const superToken = createAdminToken({ sub: 'sup-1', sid: 'sid-sup', sv: 1, email: 'super@inferxe.com', role: 'superadmin', exp: expSec }, TEST_SECRET)

  // Admin can POST
  const adminPostRes = createMockRes()
  await mw(
    createMockReq({
      method: 'POST',
      url: '/api/admin/data/llm-listings',
      headers: { authorization: `Bearer ${adminToken}` },
      body: { id: 'groq/admin-created', input_usd_per_1m: 0.1, output_usd_per_1m: 0.2 },
    }),
    adminPostRes,
    () => {},
  )
  assert.equal(adminPostRes.statusCode, 201, adminPostRes.body)

  // Superadmin can GET and PATCH
  const superGetRes = createMockRes()
  await mw(
    createMockReq({
      method: 'GET',
      url: '/api/admin/data/llm-listings',
      headers: { authorization: `Bearer ${superToken}` },
    }),
    superGetRes,
    () => {},
  )
  assert.equal(superGetRes.statusCode, 200)
  assert.equal(superGetRes.json().listings.length, 1)

  const superPatchRes = createMockRes()
  await mw(
    createMockReq({
      method: 'PATCH',
      url: '/api/admin/data/llm-listings',
      headers: { authorization: `Bearer ${superToken}` },
      body: { id: 'groq/admin-created', enabled: false },
    }),
    superPatchRes,
    () => {},
  )
  assert.equal(superPatchRes.statusCode, 200)
  assert.equal(superPatchRes.json().listing.enabled, false)
})
