/**
 * Admin GPU capacity overrides (migration 048: public.gpu_capacity_overrides and its append-only history).
 *
 *   GET   /api/admin/capacity-overrides              list overrides (?status=, ?provider_id=)   (admin or superadmin)
 *   GET   /api/admin/capacity-overrides/:id          one override and its history, newest first  (admin or superadmin)
 *   POST  /api/admin/capacity-overrides              create {provider_id, gpu_id, region, status, reason?}  (superadmin)
 *   PATCH /api/admin/capacity-overrides/:id          change {status, reason?, expected_version}             (superadmin)
 *   POST  /api/admin/capacity-overrides/:id/restore  set 'available' {expected_version, reason?}             (superadmin)
 *   DELETE                                           refused: overrides are never deleted (restore 'available')
 *
 * The key is the live offer key (adapter provider id, BASE gpu id, region), as backend/providers/capacity_overrides.py
 * matches it; a spot id ('h100-sxm5-spot') is stored as its base id, so one override covers on-demand and spot.
 * Every write sets updated_by to the signed-in admin; the database trigger writes the history row and the version.
 * Updates name the version the admin saw: a stale version answers 409 STALE_VERSION and changes nothing.
 * Reached through handleAdminApi in backend/api/supabaseApi.js after the admin session check (writes: superadmin).
 */
import { readCustomerJsonBody } from '../auth/customerAuth.js'

export const OVERRIDE_STATUSES = Object.freeze(['available', 'paused', 'maintenance'])
const SPOT_SUFFIX = '-spot'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OVERRIDE_SELECT = 'id, provider_id, gpu_id, region, status, reason, updated_by, version, created_at, updated_at'
const HISTORY_SELECT =
  'id, override_id, provider_id, gpu_id, region, action, previous_status, new_status, old_version, new_version, reason, changed_by, changed_at'
const BASE = '/api/admin/capacity-overrides'

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function httpError(statusCode, message, code) {
  const error = new Error(message)
  error.statusCode = statusCode
  if (code) error.code = code
  return error
}

// Before 048 the table is missing: PostgREST answers PGRST205 (or 42P01 from Postgres).
function throwIfMissingTable(error) {
  if (error && (error.code === 'PGRST205' || error.code === '42P01')) {
    throw httpError(409, 'GPU capacity overrides need database migration 048.', 'MIGRATION_048_REQUIRED')
  }
  if (error) throw error
}

function requiredText(body, field, maxLen) {
  const value = typeof body?.[field] === 'string' ? body[field].trim() : ''
  if (!value || value.length > maxLen) {
    throw httpError(400, `${field} is required (1-${maxLen} characters).`, 'INVALID_FIELD')
  }
  return value
}

function parseStatus(body) {
  const status = typeof body?.status === 'string' ? body.status.trim().toLowerCase() : ''
  if (!OVERRIDE_STATUSES.includes(status)) {
    throw httpError(400, `status must be one of: ${OVERRIDE_STATUSES.join(', ')}.`, 'INVALID_STATUS')
  }
  return status
}

function parseReason(body) {
  if (body?.reason == null) return null
  if (typeof body.reason !== 'string' || body.reason.length > 1000) {
    throw httpError(400, 'reason must be text of at most 1000 characters.', 'INVALID_FIELD')
  }
  return body.reason.trim() || null
}

function parseExpectedVersion(body) {
  const version = body?.expected_version
  if (!Number.isInteger(version) || version < 1) {
    throw httpError(400, 'expected_version (the version you loaded) is required.', 'EXPECTED_VERSION_REQUIRED')
  }
  return version
}

function adminId(admin) {
  const id = String(admin?.id || admin?.sub || '').trim()
  if (!id) throw httpError(401, 'An administrator session is required.', 'ADMIN_REQUIRED')
  return id.slice(0, 128)
}

function requireSuperadmin(admin) {
  // The router already requires a superadmin session for writes; checked again so the rule holds however this is reached.
  if (admin?.role !== 'superadmin') throw httpError(403, 'Only a Super Admin can change GPU capacity.', 'FORBIDDEN')
}

async function getOverride(supabase, id) {
  const result = await supabase.from('gpu_capacity_overrides').select(OVERRIDE_SELECT).eq('id', id).maybeSingle()
  throwIfMissingTable(result.error)
  if (!result.data) throw httpError(404, 'GPU capacity override not found.', 'NOT_FOUND')
  return result.data
}

// UPDATE ... WHERE id = :id AND version = :expected. No row: the override is gone (404) or someone else changed it (409).
async function updateWithVersion(supabase, id, expectedVersion, patch) {
  const result = await supabase
    .from('gpu_capacity_overrides')
    .update(patch)
    .eq('id', id)
    .eq('version', expectedVersion)
    .select(OVERRIDE_SELECT)
    .maybeSingle()
  throwIfMissingTable(result.error)
  if (result.data) return result.data
  const current = await getOverride(supabase, id)
  throw Object.assign(
    httpError(409, 'This override was changed by someone else; reload it and try again.', 'STALE_VERSION'),
    { current },
  )
}

export async function handleAdminCapacityOverridesApi(req, res, rawPath, { supabase, admin }) {
  try {
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
    const method = (req.method || 'GET').toUpperCase()
    const tail = path === BASE ? [] : path.slice(BASE.length + 1).split('/')
    const id = tail[0] ? decodeURIComponent(tail[0]) : null
    if (id !== null && !UUID_RE.test(id)) throw httpError(400, 'A valid override id is required.', 'INVALID_ID')
    if (tail.length > 2 || (tail.length === 2 && tail[1] !== 'restore')) {
      return sendJson(res, 404, { ok: false, error: 'Capacity override route not found.' })
    }

    if (method === 'DELETE') {
      return sendJson(res, 405, {
        ok: false,
        code: 'DELETE_NOT_ALLOWED',
        error: "GPU capacity overrides are never deleted; restore status 'available' instead.",
      })
    }

    if (!id && method === 'GET') {
      const query = new URL(req.url || path, 'http://localhost').searchParams
      let q = supabase.from('gpu_capacity_overrides').select(OVERRIDE_SELECT).order('updated_at', { ascending: false })
      const status = (query.get('status') || '').trim().toLowerCase()
      if (status) {
        if (!OVERRIDE_STATUSES.includes(status)) throw httpError(400, 'Invalid status filter.', 'INVALID_STATUS')
        q = q.eq('status', status)
      }
      const providerId = (query.get('provider_id') || '').trim().toLowerCase()
      if (providerId) q = q.eq('provider_id', providerId)
      const result = await q
      throwIfMissingTable(result.error)
      return sendJson(res, 200, { ok: true, overrides: result.data || [] })
    }

    if (id && tail.length === 1 && method === 'GET') {
      const override = await getOverride(supabase, id)
      const history = await supabase
        .from('gpu_capacity_override_history')
        .select(HISTORY_SELECT)
        .eq('override_id', id)
        .order('new_version', { ascending: false })
      throwIfMissingTable(history.error)
      return sendJson(res, 200, { ok: true, override, history: history.data || [] })
    }

    if (!id && method === 'POST') {
      requireSuperadmin(admin)
      const body = await readCustomerJsonBody(req)
      let gpuId = requiredText(body, 'gpu_id', 128)
      if (gpuId.endsWith(SPOT_SUFFIX)) gpuId = gpuId.slice(0, -SPOT_SUFFIX.length).trim()  // one override per base GPU
      if (!gpuId) throw httpError(400, 'gpu_id is required (1-128 characters).', 'INVALID_FIELD')
      const row = {
        provider_id: requiredText(body, 'provider_id', 64).toLowerCase(),
        gpu_id: gpuId,
        region: requiredText(body, 'region', 128),
        status: parseStatus(body),
        reason: parseReason(body),
        updated_by: adminId(admin),
      }
      const result = await supabase.from('gpu_capacity_overrides').insert(row).select(OVERRIDE_SELECT).single()
      if (result.error?.code === '23505') {
        const existing = await supabase
          .from('gpu_capacity_overrides')
          .select(OVERRIDE_SELECT)
          .eq('provider_id', row.provider_id)
          .eq('gpu_id', row.gpu_id)
          .eq('region', row.region)
          .maybeSingle()
        return sendJson(res, 409, {
          ok: false,
          code: 'OVERRIDE_EXISTS',
          error: 'An override for this GPU offer already exists; update it instead.',
          override: existing.data || null,
        })
      }
      if (result.error?.code === '23514') throw httpError(400, 'The override values are not valid.', 'INVALID_FIELD')
      throwIfMissingTable(result.error)
      return sendJson(res, 201, { ok: true, override: result.data })
    }

    if (id && method === 'PATCH' && tail.length === 1) {
      requireSuperadmin(admin)
      const body = await readCustomerJsonBody(req)
      const extra = Object.keys(body || {}).filter((k) => !['status', 'reason', 'expected_version'].includes(k))
      if (extra.length) throw httpError(400, `Unexpected fields: ${extra.join(', ')}.`, 'INVALID_FIELDS')
      const patch = { status: parseStatus(body), reason: parseReason(body), updated_by: adminId(admin) }
      const override = await updateWithVersion(supabase, id, parseExpectedVersion(body), patch)
      return sendJson(res, 200, { ok: true, override })
    }

    if (id && method === 'POST' && tail[1] === 'restore') {
      requireSuperadmin(admin)
      const body = await readCustomerJsonBody(req)
      const patch = { status: 'available', reason: parseReason(body), updated_by: adminId(admin) }
      const override = await updateWithVersion(supabase, id, parseExpectedVersion(body), patch)
      return sendJson(res, 200, { ok: true, override })
    }

    return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })
  } catch (error) {
    if (!error.statusCode) {
      console.error('[admin-capacity-overrides] Unexpected error:', error?.message || 'unknown error')
    }
    return sendJson(res, error.statusCode || 503, {
      ok: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'GPU capacity overrides are temporarily unavailable.',
      ...(error.current ? { override: error.current } : {}),
    })
  }
}
