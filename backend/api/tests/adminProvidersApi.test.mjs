/**
 * Datacenter Provider Onboarding API tests:
 * CRUD, draft/submit/review/approve/reject lifecycle, duplicate submission,
 * invalid transitions, protected approval fields, and Super Admin enforcement.
 * Runs completely in-memory with a Supabase test double (no network calls).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { handleAdminProvidersApi } from '../adminProvidersApi.js'
import { createAdminAuthMiddleware, createAdminToken } from '../../auth/adminAuth.js'
import { createSupabaseApiMiddleware } from '../supabaseApi.js'

const NOW = Date.parse('2026-12-16T10:00:00Z')
const SUPERADMIN_ID = 'd9a494cb-1e8d-4bca-8142-19687fa9138b'
const REGULAR_ADMIN_ID = '22222222-2222-4222-8222-222222222222'
const PROVIDER_UUID = '11111111-1111-4111-8111-111111111111'

const superAdmin = { id: SUPERADMIN_ID, email: 'admin@inferxe.com', role: 'superadmin' }

// schema: undefined = permissive (older tests); 'pre042' = no operational_status column and the old status CHECK;
// '042' = migration 042's mirror trigger (legacy status follows operational_status, a status-only change fails IXP01).
function makeSupabaseDouble(seed = {}, { schema } = {}) {
  const tables = {
    gpu_providers: (seed.gpu_providers || []).map((row) =>
      schema === '042' ? { operational_status: row.status ?? 'pending', ...row } : { ...row }),
    gpu_listings: [...(seed.gpu_listings || [])],
    deployments: [...(seed.deployments || [])],
    orders: [...(seed.orders || [])],
    usage_records: [...(seed.usage_records || [])],
    inference_requests: [...(seed.inference_requests || [])],
    admin_users: [...(seed.admin_users || [])],
    admin_sessions: [...(seed.admin_sessions || [])],
    admin_role_permissions: [...(seed.admin_role_permissions || [])],
    audit_logs: [...(seed.audit_logs || [])],
  }

  function runQuery(tableName, state) {
    let rows = [...(tables[tableName] || [])]

    if (state.op === 'insert') {
      const incoming = Array.isArray(state.payload) ? state.payload : [state.payload]
      const inserted = []
      for (const item of incoming) {
        if (tableName === 'gpu_providers' && item.slug && rows.some((r) => r.slug === item.slug)) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "gpu_providers_slug_key"' } }
        }
        const row = {
          id: item.id || crypto.randomUUID(),
          created_at: item.created_at || new Date(NOW).toISOString(),
          updated_at: item.updated_at || new Date(NOW).toISOString(),
          ...item,
        }
        if (tableName === 'gpu_providers' && schema === '042') {
          row.operational_status ??= 'pending'
          if (row.status !== undefined && row.status !== 'pending' && row.status !== row.operational_status) {
            return { data: null, error: { code: 'IXP01', message: 'conflicting status and operational_status' } }
          }
          row.status = row.operational_status
        }
        tables[tableName].push(row)
        inserted.push(structuredClone(row))
      }
      if (state.single || state.maybeSingle) {
        return { data: inserted[0] ?? null, error: null }
      }
      return { data: inserted, error: null }
    }

    const applyFilters = (list) =>
      list.filter((row) =>
        state.filters.every((f) => {
          if (f.type === 'eq') return row[f.col] === f.val
          if (f.type === 'in') return f.vals.includes(row[f.col])
          if (f.type === 'is') return row[f.col] === f.val
          return true
        }),
      )

    if (state.op === 'update') {
      const matched = applyFilters(tables[tableName])
      if (tableName === 'gpu_providers' && schema === 'pre042') {
        if ('operational_status' in state.payload) {
          return { data: null, error: { code: 'PGRST204', message: "Could not find the 'operational_status' column of 'gpu_providers' in the schema cache" } }
        }
        if ('status' in state.payload && !['active', 'inactive', 'pending', 'maintenance'].includes(state.payload.status)) {
          return { data: null, error: { code: '23514', message: 'new row violates check constraint "gpu_providers_status_check"' } }
        }
      }
      if (tableName === 'gpu_providers' && schema === '042') {
        for (const row of matched) {
          const next = { ...row, ...state.payload }
          const opChanged = next.operational_status !== row.operational_status
          if (!opChanged && next.status !== row.status) {
            return { data: null, error: { code: 'IXP01', message: 'gpu_providers.status is read-only; update operational_status instead' } }
          }
          if (opChanged && next.status !== row.status && next.status !== next.operational_status) {
            return { data: null, error: { code: 'IXP01', message: 'conflicting status and operational_status in one update' } }
          }
        }
      }
      for (const row of matched) {
        Object.assign(row, structuredClone(state.payload))
        if (tableName === 'gpu_providers' && schema === '042') row.status = row.operational_status
      }
      const cloned = matched.map((r) => structuredClone(r))
      if (state.single || state.maybeSingle) {
        return { data: cloned[0] ?? null, error: null }
      }
      return { data: cloned, error: null }
    }

    if (state.op === 'delete') {
      const matched = applyFilters(tables[tableName])
      tables[tableName] = tables[tableName].filter((r) => !matched.includes(r))
      return { data: matched, error: null }
    }

    // select
    let result = applyFilters(rows).map((r) => structuredClone(r))
    if (state.order) {
      const { col, ascending } = state.order
      result.sort((a, b) => {
        const av = a[col] ?? ''
        const bv = b[col] ?? ''
        return ascending ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av))
      })
    }
    if (state.single) {
      return result.length === 1
        ? { data: result[0], error: null }
        : { data: null, error: { code: 'PGRST116', message: 'Expected 1 row' } }
    }
    if (state.maybeSingle) {
      return { data: result[0] ?? null, error: null }
    }
    return { data: result, error: null }
  }

  function builder(tableName) {
    const state = {
      op: 'select',
      payload: null,
      filters: [],
      order: null,
      single: false,
      maybeSingle: false,
    }
    const q = {
      select() { return q },
      insert(payload) { state.op = 'insert'; state.payload = payload; return q },
      update(payload) { state.op = 'update'; state.payload = payload; return q },
      delete() { state.op = 'delete'; return q },
      eq(col, val) { state.filters.push({ type: 'eq', col, val }); return q },
      in(col, vals) { state.filters.push({ type: 'in', col, vals }); return q },
      is(col, val) { state.filters.push({ type: 'is', col, val }); return q },
      limit() { return q },
      order(col, opts = {}) { state.order = { col, ascending: opts.ascending !== false }; return q },
      single() { state.single = true; return q },
      maybeSingle() { state.maybeSingle = true; return q },
      then(resolve, reject) {
        return Promise.resolve(runQuery(tableName, state)).then(resolve, reject)
      },
    }
    return q
  }

  return {
    tables,
    from: (tableName) => builder(tableName),
  }
}

function req(method, url, body, headers = {}) {
  const r = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(r, {
    method,
    url,
    headers: { 'content-type': 'application/json', ...headers },
  })
  return r
}

function res() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k] = v },
    end(chunk = '') { this.body += chunk; this.done = true },
    json() { return JSON.parse(this.body) },
  }
}

test('create, retrieve, update, submit, approve lifecycle preserves operational status', async () => {
  const supabase = makeSupabaseDouble({ admin_users: [superAdmin] })

  // 1. Create draft
  const rCreate = res()
  await handleAdminProvidersApi(
    req('POST', '/api/admin/providers', {
      company_name: 'Sovereign Compute India',
      contact_name: 'Priya Nair',
      business_email: 'priya@sovereigncompute.in',
      operating_regions: ['Mumbai NM1', 'Hyderabad H1'],
      integration_mechanism: 'REST API Adapter',
    }),
    rCreate,
    '/api/admin/providers',
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rCreate.statusCode, 201)
  const created = rCreate.json().provider
  assert.equal(created.company_name, 'Sovereign Compute India')
  assert.equal(created.onboarding_status, 'draft')
  assert.equal(created.status, 'pending')
  assert.deepEqual(created.operating_regions, ['Mumbai NM1', 'Hyderabad H1'])
  assert.equal(created.submitted_at, null)

  // 2. Retrieve list + counts
  const rList = res()
  await handleAdminProvidersApi(
    req('GET', '/api/admin/providers?onboarding_status=draft'),
    rList,
    '/api/admin/providers',
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rList.statusCode, 200)
  assert.equal(rList.json().providers.length, 1)
  assert.equal(rList.json().counts.draft, 1)
  assert.equal(rList.json().counts.total, 1)

  // 3. Update profile while draft
  const rUpdate = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${created.id}`, {
      contact_name: 'Priya Sharma',
      operating_regions: 'Mumbai NM1, Chennai C1',
    }),
    rUpdate,
    `/api/admin/providers/${created.id}`,
    { supabase, admin: superAdmin, now: NOW + 1000 },
  )
  assert.equal(rUpdate.statusCode, 200)
  assert.equal(rUpdate.json().provider.contact_name, 'Priya Sharma')
  assert.deepEqual(rUpdate.json().provider.operating_regions, ['Mumbai NM1', 'Chennai C1'])
  assert.equal(rUpdate.json().provider.onboarding_status, 'draft')

  // 4. Submit application
  const rSubmit = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${created.id}/submit`, {}),
    rSubmit,
    `/api/admin/providers/${created.id}/submit`,
    { supabase, admin: superAdmin, now: NOW + 2000 },
  )
  assert.equal(rSubmit.statusCode, 200)
  assert.equal(rSubmit.json().provider.onboarding_status, 'submitted')
  assert.ok(rSubmit.json().provider.submitted_at)

  // 5. Duplicate submission rejected with 409
  const rDup = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${created.id}/submit`, {}),
    rDup,
    `/api/admin/providers/${created.id}/submit`,
    { supabase, admin: superAdmin, now: NOW + 3000 },
  )
  assert.equal(rDup.statusCode, 409)
  assert.equal(rDup.json().code, 'DUPLICATE_SUBMISSION')

  // 6. Editing while submitted is refused (409)
  const rEditSubmitted = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${created.id}`, { contact_name: 'Tamper Attempt' }),
    rEditSubmitted,
    `/api/admin/providers/${created.id}`,
    { supabase, admin: superAdmin, now: NOW + 3500 },
  )
  assert.equal(rEditSubmitted.statusCode, 409)

  // 7. Move to under_review, then approve -> operational status stays 'pending'
  const rReview = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${created.id}/review`, {}),
    rReview,
    `/api/admin/providers/${created.id}/review`,
    { supabase, admin: superAdmin, now: NOW + 4000 },
  )
  assert.equal(rReview.statusCode, 200)
  assert.equal(rReview.json().provider.onboarding_status, 'under_review')

  const rApprove = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${created.id}/approve`, {}),
    rApprove,
    `/api/admin/providers/${created.id}/approve`,
    { supabase, admin: superAdmin, now: NOW + 5000 },
  )
  assert.equal(rApprove.statusCode, 200)
  const approved = rApprove.json().provider
  assert.equal(approved.onboarding_status, 'approved')
  assert.equal(approved.status, 'pending', 'approving onboarding must NOT activate operational status')
  assert.equal(approved.reviewed_by, SUPERADMIN_ID)
  assert.equal(approved.reviewed_by_email, 'admin@inferxe.com')
  assert.ok(approved.reviewed_at)

  // 8. Retrieve single provider
  const rGet = res()
  await handleAdminProvidersApi(
    req('GET', `/api/admin/providers/${created.id}`),
    rGet,
    `/api/admin/providers/${created.id}`,
    { supabase, admin: superAdmin, now: NOW + 6000 },
  )
  assert.equal(rGet.statusCode, 200)
  assert.equal(rGet.json().provider.id, created.id)
  assert.equal(rGet.json().provider.onboarding_status, 'approved')
  assert.ok(supabase.tables.audit_logs.length >= 5)
})

test('reject workflow requires reason and allows editing and re-submission', async () => {
  const supabase = makeSupabaseDouble({
    admin_users: [superAdmin],
    gpu_providers: [{
      id: PROVIDER_UUID,
      name: 'Noida GPU Cluster',
      slug: 'noida-gpu-cluster',
      region: 'Noida D1',
      status: 'inactive',
      company_name: 'Noida GPU Cluster',
      contact_name: 'Rohan Das',
      business_email: 'rohan@noidagpu.in',
      operating_regions: ['Noida D1'],
      integration_mechanism: 'vLLM Native Agent',
      onboarding_status: 'submitted',
      submitted_at: '2026-12-15T10:00:00.000Z',
      reviewed_at: null,
      reviewed_by: null,
      rejection_reason: null,
      integration_metadata: {},
      created_at: '2026-12-15T09:00:00.000Z',
      updated_at: '2026-12-15T10:00:00.000Z',
    }],
  })

  // Missing rejection reason -> 400
  const rBadReject = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/reject`, { rejection_reason: ' ' }),
    rBadReject,
    `/api/admin/providers/${PROVIDER_UUID}/reject`,
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rBadReject.statusCode, 400)

  // Valid rejection -> 200
  const rReject = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/reject`, {
      rejection_reason: 'Missing mTLS endpoint verification details',
    }),
    rReject,
    `/api/admin/providers/${PROVIDER_UUID}/reject`,
    { supabase, admin: superAdmin, now: NOW + 1000 },
  )
  assert.equal(rReject.statusCode, 200)
  assert.equal(rReject.json().provider.onboarding_status, 'rejected')
  assert.equal(rReject.json().provider.status, 'inactive')
  assert.equal(rReject.json().provider.rejection_reason, 'Missing mTLS endpoint verification details')

  // Edit & re-submit
  const rEdit = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${PROVIDER_UUID}`, { integration_mechanism: 'Kubernetes DaemonSet' }),
    rEdit,
    `/api/admin/providers/${PROVIDER_UUID}`,
    { supabase, admin: superAdmin, now: NOW + 2000 },
  )
  assert.equal(rEdit.statusCode, 200)

  const rResubmit = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/submit`, {}),
    rResubmit,
    `/api/admin/providers/${PROVIDER_UUID}/submit`,
    { supabase, admin: superAdmin, now: NOW + 3000 },
  )
  assert.equal(rResubmit.statusCode, 200)
  assert.equal(rResubmit.json().provider.onboarding_status, 'submitted')
  assert.equal(rResubmit.json().provider.rejection_reason, null)
  assert.equal(rResubmit.json().provider.reviewed_by, null)
})

test('validation, invalid IDs, invalid transitions, and protected fields are rejected', async () => {
  const supabase = makeSupabaseDouble({
    gpu_providers: [{
      id: PROVIDER_UUID,
      name: 'Incomplete Draft',
      slug: 'incomplete-draft',
      region: null,
      status: 'pending',
      company_name: 'Incomplete Draft',
      contact_name: 'Test Contact',
      business_email: 'test@draft.in',
      operating_regions: [],
      integration_mechanism: null,
      onboarding_status: 'draft',
      submitted_at: null,
      reviewed_at: null,
      reviewed_by: null,
      rejection_reason: null,
      integration_metadata: {},
    }],
  })

  // Missing mandatory fields on create
  const rMissing = res()
  await handleAdminProvidersApi(
    req('POST', '/api/admin/providers', { company_name: 'Only Name' }),
    rMissing,
    '/api/admin/providers',
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rMissing.statusCode, 400)

  // Protected approval fields in create or update
  const rProtected = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${PROVIDER_UUID}`, { onboarding_status: 'approved', reviewed_by: SUPERADMIN_ID }),
    rProtected,
    `/api/admin/providers/${PROVIDER_UUID}`,
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rProtected.statusCode, 400)
  assert.equal(rProtected.json().code, 'PROTECTED_FIELDS')

  // Submit draft missing operating_regions & integration_mechanism -> 400
  const rIncompleteSubmit = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/submit`, {}),
    rIncompleteSubmit,
    `/api/admin/providers/${PROVIDER_UUID}/submit`,
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rIncompleteSubmit.statusCode, 400)
  assert.equal(rIncompleteSubmit.json().code, 'MISSING_MANDATORY_FIELDS')

  // Invalid transition: approve directly from draft -> 409
  const rDirectApprove = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/approve`, {}),
    rDirectApprove,
    `/api/admin/providers/${PROVIDER_UUID}/approve`,
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rDirectApprove.statusCode, 409)
  assert.equal(rDirectApprove.json().code, 'INVALID_STATUS_TRANSITION')

  // Invalid UUID -> 400; unknown UUID -> 404
  const rBadId = res()
  await handleAdminProvidersApi(
    req('GET', '/api/admin/providers/not-a-uuid'),
    rBadId,
    '/api/admin/providers/not-a-uuid',
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rBadId.statusCode, 400)

  const missingUuid = '99999999-9999-4999-8999-999999999999'
  const rNotFound = res()
  await handleAdminProvidersApi(
    req('GET', `/api/admin/providers/${missingUuid}`),
    rNotFound,
    `/api/admin/providers/${missingUuid}`,
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rNotFound.statusCode, 404)
})

test('middleware & authorization gate: enforces session verification and Super Admin role for mutations', async () => {
  process.env.ADMIN_SESSION_SECRET = 'test-secret-key-at-least-32-characters-long'
  const adminMw = createAdminAuthMiddleware({ disableRateLimit: true })

  // adminAuthMiddleware must pass /api/admin/providers/* through to supabaseApiMiddleware
  for (const path of ['/api/admin/providers', `/api/admin/providers/${PROVIDER_UUID}/approve`]) {
    let passed = false
    await adminMw(req('GET', path), res(), () => { passed = true })
    assert.equal(passed, true, `${path} should pass through adminAuthMiddleware`)
  }

  const supabase = makeSupabaseDouble({
    admin_users: [
      { id: SUPERADMIN_ID, email: 'admin@inferxe.com', role: 'superadmin', is_active: true, session_version: 1 },
      { id: REGULAR_ADMIN_ID, email: 'ops@inferxe.internal', role: 'admin', is_active: true, session_version: 1 },
    ],
    admin_sessions: [
      { id: 'sid-super', admin_user_id: SUPERADMIN_ID, session_version: 1, expires_at: '2030-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', revoked_at: null },
      { id: 'sid-admin', admin_user_id: REGULAR_ADMIN_ID, session_version: 1, expires_at: '2030-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', revoked_at: null },
    ],
    gpu_providers: [{
      id: PROVIDER_UUID,
      name: 'Existing Provider',
      slug: 'existing-provider',
      region: 'Mumbai',
      status: 'active',
      company_name: 'Existing Provider',
      contact_name: 'Ops',
      business_email: 'ops@provider.in',
      operating_regions: ['Mumbai'],
      integration_mechanism: 'REST API Adapter',
      onboarding_status: 'submitted',
      submitted_at: '2026-12-16T00:00:00Z',
    }],
  })
  const apiMw = createSupabaseApiMiddleware({ supabase })

  // 1. Unauthenticated -> 401
  const rNoAuth = res()
  await apiMw(req('GET', '/api/admin/providers'), rNoAuth, () => {})
  assert.equal(rNoAuth.statusCode, 401)

  // 2. Customer token -> rejected (401/403)
  const customerToken = createAdminToken(
    { sub: 'cust_1', role: 'customer', sid: 's1', sv: 1, exp: Math.floor(Date.now() / 1000) + 600 },
    process.env.ADMIN_SESSION_SECRET,
  )
  const rCustomer = res()
  await apiMw(req('POST', '/api/admin/providers', {}, { authorization: `Bearer ${customerToken}` }), rCustomer, () => {})
  assert.ok([401, 403].includes(rCustomer.statusCode))

  // 3. Regular admin token -> GET allowed (200), POST/approve denied (403)
  const regularAdminToken = createAdminToken(
    { sub: REGULAR_ADMIN_ID, role: 'admin', sid: 'sid-admin', sv: 1, exp: Math.floor(Date.now() / 1000) + 600 },
    process.env.ADMIN_SESSION_SECRET,
  )
  const rAdminGet = res()
  await apiMw(req('GET', '/api/admin/providers', undefined, { authorization: `Bearer ${regularAdminToken}` }), rAdminGet, () => {})
  assert.equal(rAdminGet.statusCode, 200)

  const rAdminApprove = res()
  await apiMw(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/approve`, {}, { authorization: `Bearer ${regularAdminToken}` }),
    rAdminApprove,
    () => {},
  )
  assert.equal(rAdminApprove.statusCode, 403)
  assert.equal(rAdminApprove.json().code, 'PERMISSION_DENIED')

  // 4. Super Admin token -> approve succeeds (200) without touching operational status
  const superAdminToken = createAdminToken(
    { sub: SUPERADMIN_ID, role: 'superadmin', sid: 'sid-super', sv: 1, exp: Math.floor(Date.now() / 1000) + 600 },
    process.env.ADMIN_SESSION_SECRET,
  )
  const rSuperApprove = res()
  await apiMw(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/approve`, {}, { authorization: `Bearer ${superAdminToken}` }),
    rSuperApprove,
    () => {},
  )
  assert.equal(rSuperApprove.statusCode, 200)
  assert.equal(rSuperApprove.json().provider.onboarding_status, 'approved')
  assert.equal(rSuperApprove.json().provider.status, 'active')

  // Regular admin CANNOT delete/archive providers (403)
  const rAdminDelete = res()
  await apiMw(
    req('DELETE', `/api/admin/providers/${PROVIDER_UUID}`, undefined, { authorization: `Bearer ${regularAdminToken}` }),
    rAdminDelete,
    () => {},
  )
  assert.equal(rAdminDelete.statusCode, 403)
  assert.equal(rAdminDelete.json().code, 'PERMISSION_DENIED')
})

test('DELETE /api/admin/providers/:id: deletes safe draft/rejected, blocks submitted/under_review, archives approved/linked', async () => {
  const draftId = '11111111-1111-4111-8111-111111111101'
  const rejectedId = '11111111-1111-4111-8111-111111111102'
  const submittedId = '11111111-1111-4111-8111-111111111103'
  const underReviewId = '11111111-1111-4111-8111-111111111104'
  const approvedId = '11111111-1111-4111-8111-111111111105'
  const linkedDraftId = '11111111-1111-4111-8111-111111111106'

  const supabase = makeSupabaseDouble({
    admin_users: [superAdmin],
    gpu_providers: [
      { id: draftId, name: 'Safe Draft', company_name: 'Safe Draft', slug: 'safe-draft', status: 'pending', onboarding_status: 'draft', archived_at: null },
      { id: rejectedId, name: 'Safe Rejected', company_name: 'Safe Rejected', slug: 'safe-rejected', status: 'pending', onboarding_status: 'rejected', archived_at: null },
      { id: submittedId, name: 'Locked Submitted', company_name: 'Locked Submitted', slug: 'locked-sub', status: 'pending', onboarding_status: 'submitted', archived_at: null },
      { id: underReviewId, name: 'Locked Review', company_name: 'Locked Review', slug: 'locked-rev', status: 'pending', onboarding_status: 'under_review', archived_at: null },
      { id: approvedId, name: 'Approved Cloud', company_name: 'Approved Cloud', slug: 'approved-cloud', status: 'active', onboarding_status: 'approved', archived_at: null },
      { id: linkedDraftId, name: 'Linked Draft', company_name: 'Linked Draft', slug: 'linked-draft', status: 'pending', onboarding_status: 'draft', archived_at: null },
    ],
    gpu_listings: [
      { id: 'lst-1', provider_id: linkedDraftId, name: '8x H100' },
      { id: 'lst-2', provider_id: approvedId, name: '4x A100' },
    ],
    deployments: [
      { id: 'dep-1', provider_id: linkedDraftId, listing_id: 'lst-1' },
    ],
    orders: [
      { id: 'ord-1', deployment_id: 'dep-1', provider_name: 'Linked Draft' },
    ],
    usage_records: [
      { id: 'use-1', deployment_id: 'dep-1' },
    ],
  })

  // 1. Submitted & Under Review are blocked (409)
  for (const blockedId of [submittedId, underReviewId]) {
    const r = res()
    await handleAdminProvidersApi(req('DELETE', `/api/admin/providers/${blockedId}`), r, `/api/admin/providers/${blockedId}`, { supabase, admin: superAdmin, now: NOW })
    assert.equal(r.statusCode, 409)
    assert.equal(r.json().code, 'INVALID_STATUS_TRANSITION')
  }

  // 2. Safe draft & safe rejected are permanently deleted
  for (const safeId of [draftId, rejectedId]) {
    const r = res()
    await handleAdminProvidersApi(req('DELETE', `/api/admin/providers/${safeId}`), r, `/api/admin/providers/${safeId}`, { supabase, admin: superAdmin, now: NOW })
    assert.equal(r.statusCode, 200)
    assert.equal(r.json().action, 'deleted')
    assert.equal(supabase.tables.gpu_providers.some((p) => p.id === safeId), false)
  }

  // 3. Approved provider -> safely archived (not deleted), listings & audit preserved
  const rArchiveApproved = res()
  await handleAdminProvidersApi(req('DELETE', `/api/admin/providers/${approvedId}`), rArchiveApproved, `/api/admin/providers/${approvedId}`, { supabase, admin: superAdmin, now: NOW })
  assert.equal(rArchiveApproved.statusCode, 200)
  assert.equal(rArchiveApproved.json().action, 'archived')
  const archivedRow = supabase.tables.gpu_providers.find((p) => p.id === approvedId)
  assert.ok(archivedRow)
  assert.ok(archivedRow.archived_at)
  assert.equal(archivedRow.archived_by, SUPERADMIN_ID)
  assert.equal(archivedRow.status, 'inactive')
  assert.equal(archivedRow.onboarding_status, 'approved')

  // 4. Draft with listings/rentals/financial history -> safely archived, all linked records preserved
  const rArchiveLinked = res()
  await handleAdminProvidersApi(req('DELETE', `/api/admin/providers/${linkedDraftId}`), rArchiveLinked, `/api/admin/providers/${linkedDraftId}`, { supabase, admin: superAdmin, now: NOW })
  assert.equal(rArchiveLinked.statusCode, 200)
  assert.equal(rArchiveLinked.json().action, 'archived')
  assert.ok(rArchiveLinked.json().reasons.includes('linked GPU listings'))
  assert.ok(rArchiveLinked.json().reasons.includes('linked rental or deployment records'))
  assert.ok(rArchiveLinked.json().reasons.includes('linked billing or usage history'))
  assert.equal(supabase.tables.gpu_listings.length, 2)
  assert.equal(supabase.tables.deployments.length, 1)
  assert.equal(supabase.tables.orders.length, 1)
  assert.equal(supabase.tables.usage_records.length, 1)

  // 5. List excludes archived providers by default
  const rList = res()
  await handleAdminProvidersApi(req('GET', '/api/admin/providers'), rList, '/api/admin/providers', { supabase, admin: superAdmin, now: NOW })
  assert.equal(rList.statusCode, 200)
  assert.equal(rList.json().counts.total, 2) // only submitted + under_review remain active in queue

  // 6. Re-deleting already archived provider returns 409
  const rDupArchive = res()
  await handleAdminProvidersApi(req('DELETE', `/api/admin/providers/${approvedId}`), rDupArchive, `/api/admin/providers/${approvedId}`, { supabase, admin: superAdmin, now: NOW })
  assert.equal(rDupArchive.statusCode, 409)
  assert.equal(rDupArchive.json().code, 'PROVIDER_ARCHIVED')
})

test('auto-save partial draft mode: allows incremental draft create/update without allowing incomplete submit', async () => {
  const supabase = makeSupabaseDouble({ admin_users: [superAdmin] })

  // Empty auto-save draft is rejected (400)
  const rEmpty = res()
  await handleAdminProvidersApi(
    req('POST', '/api/admin/providers', { company_name: '', contact_name: '', business_email: '', is_draft: true }),
    rEmpty,
    '/api/admin/providers',
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rEmpty.statusCode, 400)

  // Partial auto-save draft with only company_name succeeds as draft
  const rPartialCreate = res()
  await handleAdminProvidersApi(
    req('POST', '/api/admin/providers', { company_name: 'Partial AutoSave Cloud', is_draft: true }),
    rPartialCreate,
    '/api/admin/providers',
    { supabase, admin: superAdmin, now: NOW },
  )
  assert.equal(rPartialCreate.statusCode, 201)
  const created = rPartialCreate.json().provider
  assert.equal(created.company_name, 'Partial AutoSave Cloud')
  assert.equal(created.onboarding_status, 'draft')
  assert.equal(created.status, 'pending')

  // Partial update with half-typed email succeeds in draft mode without altering statuses
  const rPartialUpdate = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${created.id}`, { business_email: 'ops@partial', is_draft: true }),
    rPartialUpdate,
    `/api/admin/providers/${created.id}`,
    { supabase, admin: superAdmin, now: NOW + 1000 },
  )
  assert.equal(rPartialUpdate.statusCode, 200)
  assert.equal(rPartialUpdate.json().provider.business_email, 'ops@partial')
  assert.equal(rPartialUpdate.json().provider.onboarding_status, 'draft')
  assert.equal(rPartialUpdate.json().provider.status, 'pending')

  // Submitting incomplete draft is still rejected (400)
  const rSubmitIncomplete = res()
  await handleAdminProvidersApi(
    req('POST', `/api/admin/providers/${created.id}/submit`, {}),
    rSubmitIncomplete,
    `/api/admin/providers/${created.id}/submit`,
    { supabase, admin: superAdmin, now: NOW + 2000 },
  )
  assert.equal(rSubmitIncomplete.statusCode, 400)
  assert.equal(rSubmitIncomplete.json().code, 'MISSING_MANDATORY_FIELDS')
})

test('gpu_infrastructure metadata: persists manufacturer, multi-model list & custom model safely without overwriting unrelated integration_metadata', async () => {
  const legacyId = '11111111-1111-4111-8111-111111111199'
  const supabase = makeSupabaseDouble({
    admin_users: [superAdmin],
    gpu_providers: [
      {
        id: legacyId,
        name: 'Legacy Meta Datacenter',
        company_name: 'Legacy Meta Datacenter',
        contact_name: 'Rohan Das',
        business_email: 'rohan@legacymeta.in',
        operating_regions: ['Mumbai NM1'],
        integration_mechanism: 'REST API Adapter',
        onboarding_status: 'draft',
        status: 'pending',
        integration_metadata: { custom_webhook: 'https://hooks.legacy.in/gpu', cluster_tier: 'tier-4' },
        archived_at: null,
      },
    ],
  })

  // 1. Legacy row without gpu_infrastructure loads safely
  const rLegacyGet = res()
  await handleAdminProvidersApi(req('GET', `/api/admin/providers/${legacyId}`), rLegacyGet, `/api/admin/providers/${legacyId}`, { supabase, admin: superAdmin, now: NOW })
  assert.equal(rLegacyGet.statusCode, 200)
  assert.deepEqual(rLegacyGet.json().provider.gpu_infrastructure, {
    manufacturer: '',
    custom_manufacturer: '',
    models: [],
    custom_models: [],
  })

  // 2. Updating gpu_infrastructure with manufacturer='Other' & multiple custom_models (deduped case-insensitively) preserves unrelated integration_metadata keys
  const rUpdateGpu = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${legacyId}`, {
      gpu_infrastructure: {
        manufacturer: 'Other',
        custom_manufacturer: 'Cerebras',
        models: ['NVIDIA H100', 'NVIDIA A100', 'Other'],
        custom_models: ['Sahith', 'Cerebras CS-3', 'sahith', 'NVIDIA H100'],
      },
      is_draft: true,
    }),
    rUpdateGpu,
    `/api/admin/providers/${legacyId}`,
    { supabase, admin: superAdmin, now: NOW + 1000 },
  )
  assert.equal(rUpdateGpu.statusCode, 200)
  const updated = rUpdateGpu.json().provider
  assert.deepEqual(updated.gpu_infrastructure, {
    manufacturer: 'Other',
    custom_manufacturer: 'Cerebras',
    models: ['NVIDIA H100', 'NVIDIA A100', 'Other'],
    custom_models: ['Sahith', 'Cerebras CS-3'],
  })
  assert.equal(updated.integration_metadata.custom_webhook, 'https://hooks.legacy.in/gpu')
  assert.equal(updated.integration_metadata.cluster_tier, 'tier-4')
  assert.equal(supabase.tables.gpu_listings.length, 0)

  // 3. Changing manufacturer away from 'Other' & unchecking 'Other' clears both custom_manufacturer and custom_models
  const rClearOther = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${legacyId}`, {
      gpu_infrastructure: {
        manufacturer: 'AMD',
        custom_manufacturer: 'ShouldClearMfg',
        models: ['AMD MI300X'],
        custom_models: ['ShouldBeCleared'],
      },
      is_draft: true,
    }),
    rClearOther,
    `/api/admin/providers/${legacyId}`,
    { supabase, admin: superAdmin, now: NOW + 2000 },
  )
  assert.equal(rClearOther.statusCode, 200)
  assert.deepEqual(rClearOther.json().provider.gpu_infrastructure, {
    manufacturer: 'AMD',
    custom_manufacturer: '',
    models: ['AMD MI300X'],
    custom_models: [],
  })
  assert.equal(rClearOther.json().provider.integration_metadata.custom_webhook, 'https://hooks.legacy.in/gpu')

  // 4. Draft creation starting solely from GPU selection works cleanly
  const rGpuDraftCreate = res()
  await handleAdminProvidersApi(
    req('POST', '/api/admin/providers', {
      gpu_infrastructure: { manufacturer: 'NVIDIA', models: ['NVIDIA L40S'], custom_models: [] },
      is_draft: true,
    }),
    rGpuDraftCreate,
    '/api/admin/providers',
    { supabase, admin: superAdmin, now: NOW + 3000 },
  )
  assert.equal(rGpuDraftCreate.statusCode, 201)
  assert.equal(rGpuDraftCreate.json().provider.onboarding_status, 'draft')
  assert.deepEqual(rGpuDraftCreate.json().provider.gpu_infrastructure, {
    manufacturer: 'NVIDIA',
    custom_manufacturer: '',
    models: ['NVIDIA L40S'],
    custom_models: [],
  })
  assert.equal(supabase.tables.gpu_listings.length, 0)

  // 5. Invalid manufacturer rejected
  const rBadMfg = res()
  await handleAdminProvidersApi(
    req('PUT', `/api/admin/providers/${legacyId}`, {
      gpu_infrastructure: { manufacturer: 'BadVendor', models: ['NVIDIA H100'] },
    }),
    rBadMfg,
    `/api/admin/providers/${legacyId}`,
    { supabase, admin: superAdmin, now: NOW + 4000 },
  )
  assert.equal(rBadMfg.statusCode, 400)
  assert.equal(rBadMfg.json().code, 'VALIDATION_ERROR')
})

test('POST /operational-status: Super Admin activates approved providers only, never touches onboarding status, and audits', async () => {
  const base = {
    name: 'Ops Provider', slug: 'ops-provider', region: 'Mumbai', company_name: 'Ops Provider',
    contact_name: 'Ops', business_email: 'ops@provider.in', operating_regions: ['Mumbai'],
    integration_mechanism: 'REST API Adapter', archived_at: null,
  }
  const UNAPPROVED = '33333333-3333-4333-8333-333333333333'
  const ARCHIVED = '44444444-4444-4444-8444-444444444444'
  const supabase = makeSupabaseDouble({
    gpu_providers: [
      { ...base, id: PROVIDER_UUID, status: 'pending', onboarding_status: 'approved' },
      { ...base, id: UNAPPROVED, slug: 'u', status: 'pending', onboarding_status: 'under_review' },
      { ...base, id: ARCHIVED, slug: 'a', status: 'inactive', onboarding_status: 'approved', archived_at: '2026-12-16T00:00:00Z' },
    ],
  })
  const call = async (id, body, admin = superAdmin) => {
    const r = res()
    const path = `/api/admin/providers/${id}/operational-status`
    await handleAdminProvidersApi(req('POST', path, body), r, path, { supabase, admin, now: NOW })
    return r
  }
  const row = (id) => supabase.tables.gpu_providers.find((p) => p.id === id)

  // Activate: approved + pending -> active; onboarding untouched; audit written
  const rActivate = await call(PROVIDER_UUID, { status: 'active' })
  assert.equal(rActivate.statusCode, 200)
  assert.equal(rActivate.json().provider.status, 'active')
  assert.equal(rActivate.json().provider.onboarding_status, 'approved')
  assert.equal(row(PROVIDER_UUID).status, 'active')
  const audit = supabase.tables.audit_logs.at(-1)
  assert.equal(audit.action, 'admin.provider.operational_status_changed')
  assert.equal(audit.target_id, PROVIDER_UUID)
  assert.equal(audit.details.previous_operational_status, 'pending')
  assert.equal(audit.details.operational_status, 'active')
  assert.equal(audit.details.administrator_id, SUPERADMIN_ID)

  // Maintenance and Deactivate are allowed (Deactivate sends 'inactive', stored as 'suspended'; only archiving makes a
  // provider inactive), and repeating the current status is refused
  assert.equal((await call(PROVIDER_UUID, { status: 'maintenance' })).json().provider.status, 'maintenance')
  assert.equal((await call(PROVIDER_UUID, { status: 'inactive' })).json().provider.status, 'suspended')
  assert.equal(supabase.tables.audit_logs.at(-1).details.requested_status, 'inactive')
  const rSame = await call(PROVIDER_UUID, { status: 'inactive' })
  assert.equal(rSame.statusCode, 409)
  assert.equal(rSame.json().code, 'STATUS_UNCHANGED')
  assert.equal(row(PROVIDER_UUID).onboarding_status, 'approved')

  // Not approved -> activation refused, but maintenance/deactivate stay possible
  const rUnapproved = await call(UNAPPROVED, { status: 'active' })
  assert.equal(rUnapproved.statusCode, 409)
  assert.equal(rUnapproved.json().code, 'PROVIDER_NOT_APPROVED')
  assert.equal(row(UNAPPROVED).status, 'pending')
  assert.equal(row(UNAPPROVED).onboarding_status, 'under_review')

  // Archived -> refused
  const rArchived = await call(ARCHIVED, { status: 'active' })
  assert.equal(rArchived.statusCode, 409)
  assert.equal(rArchived.json().code, 'PROVIDER_ARCHIVED')
  assert.equal(row(ARCHIVED).status, 'inactive')

  // Validation: bad status, 'pending', extra fields (no onboarding_status smuggling), bad id, wrong method
  for (const body of [{ status: 'pending' }, { status: 'deleted' }, {}]) {
    const r = await call(PROVIDER_UUID, body)
    assert.equal(r.statusCode, 400)
    assert.equal(r.json().code, 'INVALID_OPERATIONAL_STATUS')
  }
  const rExtra = await call(PROVIDER_UUID, { status: 'active', onboarding_status: 'approved' })
  assert.equal(rExtra.statusCode, 400)
  assert.equal(rExtra.json().code, 'INVALID_FIELDS')
  assert.equal((await call('not-a-uuid', { status: 'active' })).statusCode, 400)
  const rGet = res()
  const opPath = `/api/admin/providers/${PROVIDER_UUID}/operational-status`
  await handleAdminProvidersApi(req('GET', opPath), rGet, opPath, { supabase, admin: superAdmin, now: NOW })
  assert.equal(rGet.statusCode, 405)

  // Non-superadmin is refused even if the handler is reached directly
  const rAdmin = await call(PROVIDER_UUID, { status: 'active' }, { id: REGULAR_ADMIN_ID, role: 'admin' })
  assert.equal(rAdmin.statusCode, 403)
  assert.equal(row(PROVIDER_UUID).status, 'suspended')
})

test('POST /operational-status through the middleware: regular admin gets 403', async () => {
  process.env.ADMIN_SESSION_SECRET = 'test-secret-key-at-least-32-characters-long'
  const supabase = makeSupabaseDouble({
    admin_users: [{ id: REGULAR_ADMIN_ID, email: 'ops@inferxe.internal', role: 'admin', is_active: true, session_version: 1 }],
    admin_sessions: [{ id: 'sid-admin', admin_user_id: REGULAR_ADMIN_ID, session_version: 1, expires_at: '2030-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', revoked_at: null }],
    gpu_providers: [{ id: PROVIDER_UUID, name: 'P', slug: 'p', status: 'pending', onboarding_status: 'approved', archived_at: null }],
  })
  const token = createAdminToken(
    { sub: REGULAR_ADMIN_ID, role: 'admin', sid: 'sid-admin', sv: 1, exp: Math.floor(Date.now() / 1000) + 600 },
    process.env.ADMIN_SESSION_SECRET,
  )
  const r = res()
  await createSupabaseApiMiddleware({ supabase })(
    req('POST', `/api/admin/providers/${PROVIDER_UUID}/operational-status`, { status: 'active' }, { authorization: `Bearer ${token}` }),
    r,
    () => {},
  )
  assert.equal(r.statusCode, 403)
  assert.equal(supabase.tables.gpu_providers[0].status, 'pending')
})

test('migration 042: create, activate, suspend and archive write operational_status (no IXP01); before 042 they fall back to status', async () => {
  const base = {
    name: 'Mirror Co', region: 'Mumbai', company_name: 'Mirror Co', contact_name: 'M', business_email: 'm@mirror.in',
    operating_regions: ['Mumbai'], integration_mechanism: 'REST API Adapter', archived_at: null, onboarding_status: 'approved',
  }
  const run = async (supabase, method, path, body) => {
    const r = res()
    await handleAdminProvidersApi(req(method, path, body), r, path, { supabase, admin: superAdmin, now: NOW })
    return r
  }
  const op = (id) => `/api/admin/providers/${id}/operational-status`

  // After 042: the double refuses a status-only change, exactly like the trigger.
  const s042 = makeSupabaseDouble({ gpu_providers: [{ ...base, id: PROVIDER_UUID, slug: 'm', status: 'pending' }] }, { schema: '042' })
  const legacyOnly = await s042.from('gpu_providers').update({ status: 'active' }).eq('id', PROVIDER_UUID).select().single()
  assert.equal(legacyOnly.error?.code, 'IXP01')
  const row = () => s042.tables.gpu_providers[0]

  const rActive = await run(s042, 'POST', op(PROVIDER_UUID), { status: 'active' })
  assert.equal(rActive.statusCode, 200, rActive.body)
  assert.deepEqual([row().operational_status, row().status, rActive.json().provider.status], ['active', 'active', 'active'])
  const rSuspend = await run(s042, 'POST', op(PROVIDER_UUID), { status: 'suspended' })
  assert.equal(rSuspend.statusCode, 200, rSuspend.body)
  assert.deepEqual([row().operational_status, row().status], ['suspended', 'suspended'])
  assert.equal(s042.tables.audit_logs.at(-1).details.previous_operational_status, 'active')
  assert.equal(s042.tables.audit_logs.at(-1).details.operational_status, 'suspended')
  // Reactivate: a suspended provider can be activated again (it stays approved).
  assert.equal((await run(s042, 'POST', op(PROVIDER_UUID), { status: 'active' })).statusCode, 200)
  // Deactivate (the UI sends 'inactive') suspends; it never archives. Reactivate restores active.
  const rDeactivate = await run(s042, 'POST', op(PROVIDER_UUID), { status: 'inactive' })
  assert.equal(rDeactivate.statusCode, 200, rDeactivate.body)
  assert.deepEqual([row().operational_status, row().status, row().archived_at], ['suspended', 'suspended', null])
  assert.equal((await run(s042, 'POST', op(PROVIDER_UUID), { status: 'active' })).statusCode, 200)
  assert.equal(row().operational_status, 'active')

  // Archive (approved provider -> archived, never deleted): operational_status inactive, status mirrors it.
  const rArchive = await run(s042, 'DELETE', `/api/admin/providers/${PROVIDER_UUID}`)
  assert.equal(rArchive.statusCode, 200, rArchive.body)
  assert.equal(rArchive.json().action, 'archived')
  assert.deepEqual([row().operational_status, row().status, Boolean(row().archived_at)], ['inactive', 'inactive', true])
  assert.equal(s042.tables.gpu_providers.length, 1) // nothing deleted

  // Create still works under 042 (status 'pending' equals the operational_status default).
  const rCreate = await run(s042, 'POST', '/api/admin/providers', {
    company_name: 'New Co', contact_name: 'Nina Rao', business_email: 'n@new.in', operating_regions: ['Pune'], integration_mechanism: 'REST API Adapter',
  })
  assert.equal(rCreate.statusCode, 201, rCreate.body)
  assert.deepEqual([s042.tables.gpu_providers[1].operational_status, s042.tables.gpu_providers[1].status], ['pending', 'pending'])

  // Before 042: activate and archive fall back to status alone; suspend is refused with a clear 409.
  const sPre = makeSupabaseDouble({ gpu_providers: [{ ...base, id: PROVIDER_UUID, slug: 'm', status: 'pending' }] }, { schema: 'pre042' })
  assert.equal((await run(sPre, 'POST', op(PROVIDER_UUID), { status: 'active' })).statusCode, 200)
  assert.equal(sPre.tables.gpu_providers[0].status, 'active')
  assert.equal('operational_status' in sPre.tables.gpu_providers[0], false)
  const rPreSuspend = await run(sPre, 'POST', op(PROVIDER_UUID), { status: 'suspended' })
  assert.equal(rPreSuspend.statusCode, 409)
  assert.equal(rPreSuspend.json().code, 'MIGRATION_042_REQUIRED')
  const rPreDeactivate = await run(sPre, 'POST', op(PROVIDER_UUID), { status: 'inactive' })
  assert.deepEqual([rPreDeactivate.statusCode, rPreDeactivate.json().code], [409, 'MIGRATION_042_REQUIRED'])
  assert.equal(sPre.tables.gpu_providers[0].status, 'active')
  const rPreArchive = await run(sPre, 'DELETE', `/api/admin/providers/${PROVIDER_UUID}`)
  assert.equal(rPreArchive.statusCode, 200, rPreArchive.body)
  assert.deepEqual([sPre.tables.gpu_providers[0].status, Boolean(sPre.tables.gpu_providers[0].archived_at)], ['inactive', true])
})

test('a 042 trigger refusal (IXP01) answers 409 STATUS_CONFLICT, not 503, and changes nothing', async () => {
  const s = makeSupabaseDouble({
    gpu_providers: [{
      id: PROVIDER_UUID, name: 'Mirror Co', slug: 'm', region: 'Mumbai', status: 'active', operational_status: 'active',
      onboarding_status: 'approved', archived_at: null,
    }],
  })
  // Every gpu_providers update is refused the way 042's trigger refuses a conflicting status write.
  const refusing = {
    tables: s.tables,
    from(table) {
      const q = s.from(table)
      if (table !== 'gpu_providers') return q
      const update = q.update
      q.update = (payload) => {
        update(payload)
        q.then = (resolve, reject) => Promise.resolve({
          data: null,
          error: { code: 'IXP01', message: 'conflicting status and operational_status in one update' },
        }).then(resolve, reject)
        return q
      }
      return q
    },
  }
  const path = `/api/admin/providers/${PROVIDER_UUID}/operational-status`
  const r = res()
  await handleAdminProvidersApi(req('POST', path, { status: 'maintenance' }), r, path, { supabase: refusing, admin: superAdmin, now: NOW })
  assert.equal(r.statusCode, 409, r.body)
  assert.equal(r.json().code, 'STATUS_CONFLICT')
  assert.doesNotMatch(r.json().error, /temporarily unavailable/)
  assert.equal(s.tables.gpu_providers[0].status, 'active')
})
