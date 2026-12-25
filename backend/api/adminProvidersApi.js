/**
 * Admin Datacenter Provider Onboarding APIs, served from Supabase (`public.gpu_providers`):
 *   GET  /api/admin/providers                list provider profiles + status counts (admin or superadmin)
 *   POST /api/admin/providers                create draft provider profile (superadmin)
 *   GET  /api/admin/providers/:id            retrieve single provider profile (admin or superadmin)
 *   PUT  /api/admin/providers/:id            update editable profile fields in draft/rejected (superadmin)
 *   DELETE /api/admin/providers/:id          delete safe draft/rejected or archive approved/linked providers (superadmin)
 *   POST /api/admin/providers/:id/submit     validate mandatory fields & submit for review (superadmin)
 *   POST /api/admin/providers/:id/review     transition submitted -> under_review (superadmin)
 *   POST /api/admin/providers/:id/approve    approve application without changing operational status (superadmin)
 *   POST /api/admin/providers/:id/reject     reject application with required rejection reason (superadmin)
 *   POST /api/admin/providers/:id/operational-status  set operational status
 *                                            {status: active|suspended|inactive|maintenance}; inactive (Deactivate)
 *                                            is stored as suspended - only archiving sets inactive
 *                                            (superadmin; `active` only for approved, non-archived providers;
 *                                            onboarding_status is never changed)
 *
 * Reached through handleAdminApi in backend/api/supabaseApi.js after verifying the admin/superadmin session.
 * Operational `status` ('active'|'inactive'|'pending'|'maintenance', plus 'suspended' from 042) is kept strictly separate from
 * `onboarding_status` ('draft'|'submitted'|'under_review'|'approved'|'rejected').
 */
import crypto from 'node:crypto'
import { readCustomerJsonBody } from '../auth/customerAuth.js'

export const ONBOARDING_STATUSES = Object.freeze([
  'draft',
  'submitted',
  'under_review',
  'approved',
  'rejected',
])

const ONBOARDING_STATUS_SET = new Set(ONBOARDING_STATUSES)
// Operational statuses an admin may set; 'pending' is only the initial state of a new provider.
// 'suspended' needs migration 042 (the legacy status CHECK lacks it before then). Deactivate means Suspend: 'inactive'
// is accepted from the admin UI's Deactivate button and stored as 'suspended'; only archiving makes a provider inactive.
export const SETTABLE_OPERATIONAL_STATUSES = Object.freeze(['active', 'suspended', 'inactive', 'maintenance'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

const PROVIDER_SELECT = [
  'id',
  'name',
  'slug',
  'region',
  'status',
  'integration_metadata',
  'company_name',
  'contact_name',
  'business_email',
  'operating_regions',
  'integration_mechanism',
  'onboarding_status',
  'submitted_at',
  'reviewed_at',
  'reviewed_by',
  'rejection_reason',
  'archived_at',
  'archived_by',
  'created_at',
  'updated_at',
].join(', ')

const PROTECTED_APPROVAL_FIELDS = new Set([
  'id',
  'status',
  'onboarding_status',
  'submitted_at',
  'reviewed_at',
  'reviewed_by',
  'rejection_reason',
  'archived_at',
  'archived_by',
  'created_at',
  'updated_at',
])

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

/**
 * Sets a provider's operational status. Migration 042 makes gpu_providers.status a read-only mirror of
 * operational_status (writing status alone fails with IXP01), so both are sent with the same value, which 042
 * accepts. Before 042 the operational_status column does not exist; then status alone is written.
 * `buildUpdate(patch)` must return the awaited Supabase update result.
 */
async function updateProviderOperationalStatus(buildUpdate, status, extra = {}) {
  const result = await buildUpdate({ ...extra, status, operational_status: status })
  const err = result.error
  // shortcut: pre-042 fallback; delete it once 042 is applied on every environment.
  if (err && (err.code === 'PGRST204' || err.code === '42703') && /operational_status/.test(err.message || '')) {
    return buildUpdate({ ...extra, status })
  }
  return result
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (maxLen && trimmed.length > maxLen) {
    throw httpError(400, `Field exceeds maximum length of ${maxLen} characters.`, 'VALIDATION_ERROR')
  }
  return trimmed
}

export function normalizeOperatingRegions(raw) {
  if (raw === undefined || raw === null) return []
  let items
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    items = raw.split(',')
  } else {
    throw httpError(400, 'operating_regions must be an array of region names or a comma-separated string.', 'VALIDATION_ERROR')
  }

  const seen = new Set()
  const normalized = []
  for (const item of items) {
    if (typeof item !== 'string') {
      throw httpError(400, 'Each operating region must be a string.', 'VALIDATION_ERROR')
    }
    const clean = item.trim()
    if (!clean) continue
    if (clean.length > 100) {
      throw httpError(400, 'Each operating region must be 100 characters or fewer.', 'VALIDATION_ERROR')
    }
    const key = clean.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      normalized.push(clean)
    }
  }
  if (normalized.length > 25) {
    throw httpError(400, 'operating_regions cannot exceed 25 entries.', 'VALIDATION_ERROR')
  }
  return normalized
}

export const GPU_MANUFACTURERS = Object.freeze(['NVIDIA', 'AMD', 'Other'])

export const GPU_MODEL_OPTIONS = Object.freeze([
  'NVIDIA H100',
  'NVIDIA A100',
  'NVIDIA L40S',
  'NVIDIA RTX 4090',
  'NVIDIA A40',
  'AMD MI300X',
  'Other',
])

const GPU_MANUFACTURER_CANONICAL = new Map(GPU_MANUFACTURERS.map((m) => [m.toLowerCase(), m]))
const GPU_MODEL_CANONICAL = new Map(GPU_MODEL_OPTIONS.map((m) => [m.toLowerCase(), m]))

export function normalizeGpuInfrastructure(raw) {
  if (raw === undefined || raw === null) {
    return { manufacturer: '', custom_manufacturer: '', models: [], custom_models: [] }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(400, 'gpu_infrastructure must be a JSON object.', 'VALIDATION_ERROR')
  }

  let manufacturer = ''
  if (raw.manufacturer !== undefined && raw.manufacturer !== null && String(raw.manufacturer).trim() !== '') {
    const cleanMfg = cleanText(String(raw.manufacturer), 60)
    const canonical = GPU_MANUFACTURER_CANONICAL.get(cleanMfg.toLowerCase())
    if (!canonical) {
      throw httpError(
        400,
        `Invalid GPU manufacturer. Expected one of: ${GPU_MANUFACTURERS.join(', ')}.`,
        'VALIDATION_ERROR',
      )
    }
    manufacturer = canonical
  }

  const customManufacturer =
    manufacturer === 'Other'
      ? cleanText(raw.custom_manufacturer ?? raw.customManufacturer ?? '', 100)
      : ''

  const rawModels = raw.models
  let modelsList = []
  if (rawModels !== undefined && rawModels !== null) {
    if (!Array.isArray(rawModels)) {
      throw httpError(400, 'gpu_infrastructure.models must be an array.', 'VALIDATION_ERROR')
    }
    const seen = new Set()
    for (const item of rawModels) {
      if (typeof item !== 'string') {
        throw httpError(400, 'Each entry in gpu_infrastructure.models must be a string.', 'VALIDATION_ERROR')
      }
      const cleaned = item.trim()
      if (!cleaned) continue
      if (cleaned.length > 100) {
        throw httpError(400, 'GPU model name must be 100 characters or fewer.', 'VALIDATION_ERROR')
      }
      const canonicalModel = GPU_MODEL_CANONICAL.get(cleaned.toLowerCase()) || cleaned
      const dedupeKey = canonicalModel.toLowerCase()
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey)
        modelsList.push(canonicalModel)
      }
    }
    if (modelsList.length > 25) {
      throw httpError(400, 'gpu_infrastructure.models cannot exceed 25 entries.', 'VALIDATION_ERROR')
    }
  }

  const hasOther = modelsList.some((m) => m === 'Other')
  const rawCustomModels = raw.custom_models ?? raw.customModels
  const legacyCustomModel = raw.custom_model ?? raw.customModel
  let customModels = []

  if (hasOther) {
    let candidateList = []
    if (rawCustomModels !== undefined && rawCustomModels !== null) {
      if (!Array.isArray(rawCustomModels)) {
        throw httpError(400, 'gpu_infrastructure.custom_models must be an array.', 'VALIDATION_ERROR')
      }
      candidateList = rawCustomModels
    } else if (typeof legacyCustomModel === 'string' && legacyCustomModel.trim()) {
      candidateList = [legacyCustomModel]
    }

    const seenCustom = new Set(modelsList.filter((m) => m !== 'Other').map((m) => m.toLowerCase()))
    for (const item of candidateList) {
      if (typeof item !== 'string') {
        throw httpError(400, 'Each entry in gpu_infrastructure.custom_models must be a string.', 'VALIDATION_ERROR')
      }
      const cleaned = item.trim()
      if (!cleaned) continue
      if (cleaned.length > 100) {
        throw httpError(400, 'Custom GPU model name must be 100 characters or fewer.', 'VALIDATION_ERROR')
      }
      const key = cleaned.toLowerCase()
      if (!seenCustom.has(key)) {
        seenCustom.add(key)
        customModels.push(cleaned)
      }
    }
    if (customModels.length > 25) {
      throw httpError(400, 'gpu_infrastructure.custom_models cannot exceed 25 entries.', 'VALIDATION_ERROR')
    }
  }

  return {
    manufacturer,
    custom_manufacturer: customManufacturer,
    models: modelsList,
    custom_models: customModels,
  }
}

export function extractGpuInfrastructureFromRow(row) {
  const meta = row?.integration_metadata && typeof row.integration_metadata === 'object' ? row.integration_metadata : {}
  try {
    return normalizeGpuInfrastructure(meta.gpu_infrastructure)
  } catch {
    return { manufacturer: '', custom_manufacturer: '', models: [], custom_models: [] }
  }
}

export function generateProviderSlug(companyName, suffix = '') {
  const base = String(companyName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'provider'
  return suffix ? `${base}-${suffix}` : base
}

function rejectProtectedFields(body) {
  const found = Object.keys(body).filter((key) => PROTECTED_APPROVAL_FIELDS.has(key))
  if (found.length > 0) {
    throw httpError(
      400,
      `Protected status or review fields cannot be modified directly: ${found.join(', ')}.`,
      'PROTECTED_FIELDS',
    )
  }
}

export function parseProviderCreatePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR')
  }
  rejectProtectedFields(body)

  const isDraft = body.is_draft === true
  const companyName = cleanText(body.company_name, 150)
  const contactName = cleanText(body.contact_name, 120)
  const businessEmail = cleanText(body.business_email, 254).toLowerCase()
  const operatingRegions = normalizeOperatingRegions(body.operating_regions)
  const integrationMechanism = cleanText(body.integration_mechanism, 120)
  const hasGpuInfra = body.gpu_infrastructure !== undefined
  const gpuInfra = hasGpuInfra ? normalizeGpuInfrastructure(body.gpu_infrastructure) : null
  const hasGpuContent = Boolean(
    gpuInfra &&
    (gpuInfra.manufacturer ||
      gpuInfra.custom_manufacturer ||
      gpuInfra.models.length > 0 ||
      gpuInfra.custom_models.length > 0),
  )

  if (isDraft) {
    const hasAnyValue = Boolean(
      companyName ||
      contactName ||
      businessEmail ||
      operatingRegions.length > 0 ||
      integrationMechanism ||
      hasGpuContent,
    )
    if (!hasAnyValue) {
      throw httpError(400, 'At least one provider field is required to save a draft.', 'VALIDATION_ERROR')
    }
  } else {
    if (!companyName || companyName.length < 2) {
      throw httpError(400, 'company_name is required (minimum 2 characters).', 'VALIDATION_ERROR')
    }
    if (!contactName || contactName.length < 2) {
      throw httpError(400, 'contact_name is required (minimum 2 characters).', 'VALIDATION_ERROR')
    }
    if (!businessEmail || !EMAIL_RE.test(businessEmail)) {
      throw httpError(400, 'A valid business_email is required.', 'VALIDATION_ERROR')
    }
  }

  const displayName = companyName || contactName || businessEmail || 'Untitled Provider Draft'
  let slug = generateProviderSlug(
    displayName,
    companyName ? '' : crypto.randomBytes(3).toString('hex'),
  )
  if (body.slug !== undefined && body.slug !== null && String(body.slug).trim() !== '') {
    const rawSlug = cleanText(body.slug, 80).toLowerCase()
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawSlug)) {
      throw httpError(400, 'slug must contain lowercase letters, numbers, and hyphens only.', 'VALIDATION_ERROR')
    }
    slug = rawSlug
  }

  return {
    name: displayName,
    company_name: companyName,
    contact_name: contactName,
    business_email: businessEmail,
    operating_regions: operatingRegions,
    integration_mechanism: integrationMechanism || null,
    integration_metadata: hasGpuContent ? { gpu_infrastructure: gpuInfra } : {},
    slug,
  }
}

export function parseProviderUpdatePayload(body, existing = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR')
  }
  rejectProtectedFields(body)

  const isDraft = body.is_draft === true
  const patch = {}

  if (body.company_name !== undefined) {
    const companyName = cleanText(body.company_name, 150)
    if (!isDraft && (!companyName || companyName.length < 2)) {
      throw httpError(400, 'company_name must be at least 2 characters.', 'VALIDATION_ERROR')
    }
    patch.company_name = companyName
    patch.name = companyName || existing?.contact_name || existing?.business_email || 'Untitled Provider Draft'
  }

  if (body.contact_name !== undefined) {
    const contactName = cleanText(body.contact_name, 120)
    if (!isDraft && (!contactName || contactName.length < 2)) {
      throw httpError(400, 'contact_name must be at least 2 characters.', 'VALIDATION_ERROR')
    }
    patch.contact_name = contactName
  }

  if (body.business_email !== undefined) {
    const businessEmail = cleanText(body.business_email, 254).toLowerCase()
    if (!isDraft && (!businessEmail || !EMAIL_RE.test(businessEmail))) {
      throw httpError(400, 'A valid business_email is required.', 'VALIDATION_ERROR')
    }
    patch.business_email = businessEmail
  }

  if (body.operating_regions !== undefined) {
    const operatingRegions = normalizeOperatingRegions(body.operating_regions)
    patch.operating_regions = operatingRegions
    patch.region = operatingRegions.join(', ') || null
  }

  if (body.integration_mechanism !== undefined) {
    if (body.integration_mechanism === null || body.integration_mechanism === '') {
      patch.integration_mechanism = null
    } else {
      const mechanism = cleanText(body.integration_mechanism, 120)
      patch.integration_mechanism = mechanism || null
    }
  }

  if (body.gpu_infrastructure !== undefined) {
    const normalizedGpu = normalizeGpuInfrastructure(body.gpu_infrastructure)
    const baseMeta =
      existing?.integration_metadata &&
      typeof existing.integration_metadata === 'object' &&
      !Array.isArray(existing.integration_metadata)
        ? { ...existing.integration_metadata }
        : {}
    baseMeta.gpu_infrastructure = normalizedGpu
    patch.integration_metadata = baseMeta
  }

  if (!Object.keys(patch).length) {
    throw httpError(400, 'No editable provider profile fields were provided.', 'VALIDATION_ERROR')
  }

  return patch
}

export function validateMandatoryForSubmission(row) {
  const companyName = typeof (row.company_name ?? row.name) === 'string' ? (row.company_name ?? row.name).trim() : ''
  const contactName = typeof row.contact_name === 'string' ? row.contact_name.trim() : ''
  const businessEmail = typeof row.business_email === 'string' ? row.business_email.trim().toLowerCase() : ''
  const regions = Array.isArray(row.operating_regions)
    ? row.operating_regions.filter((r) => typeof r === 'string' && r.trim())
    : []
  const mechanism = typeof row.integration_mechanism === 'string' ? row.integration_mechanism.trim() : ''

  const missing = []
  if (!companyName) missing.push('company_name')
  if (!contactName) missing.push('contact_name')
  if (!businessEmail || !EMAIL_RE.test(businessEmail)) missing.push('business_email')
  if (regions.length === 0) missing.push('operating_regions')
  if (!mechanism) missing.push('integration_mechanism')

  if (missing.length > 0) {
    throw httpError(
      400,
      `Missing or invalid mandatory provider onboarding fields: ${missing.join(', ')}.`,
      'MISSING_MANDATORY_FIELDS',
    )
  }
}

export function formatProviderRecord(row, reviewerEmails = new Map()) {
  if (!row) return null
  const regions = Array.isArray(row.operating_regions) && row.operating_regions.length > 0
    ? row.operating_regions.filter((r) => typeof r === 'string' && r.trim())
    : (typeof row.region === 'string' && row.region.trim()
        ? row.region.split(',').map((s) => s.trim()).filter(Boolean)
        : [])
  const onboardingStatus = ONBOARDING_STATUS_SET.has(row.onboarding_status) ? row.onboarding_status : 'draft'
  const reviewedBy = row.reviewed_by || null

  return {
    id: row.id,
    name: row.name,
    slug: row.slug || null,
    region: row.region || (regions.length ? regions.join(', ') : null),
    status: row.status || 'pending',
    company_name: row.company_name || row.name || '',
    contact_name: row.contact_name || '',
    business_email: row.business_email || '',
    operating_regions: regions,
    integration_mechanism: row.integration_mechanism || '',
    onboarding_status: onboardingStatus,
    submitted_at: row.submitted_at || null,
    reviewed_at: row.reviewed_at || null,
    reviewed_by: reviewedBy,
    reviewed_by_email: reviewedBy ? (reviewerEmails.get(reviewedBy) || null) : null,
    rejection_reason: row.rejection_reason || null,
    archived_at: row.archived_at || null,
    archived_by: row.archived_by || null,
    integration_metadata: row.integration_metadata && typeof row.integration_metadata === 'object' ? row.integration_metadata : {},
    gpu_infrastructure: extractGpuInfrastructureFromRow(row),
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  }
}

async function resolveReviewerEmails(supabase, rows) {
  const ids = [...new Set(rows.map((r) => r?.reviewed_by).filter(Boolean))]
  const map = new Map()
  if (!ids.length) return map
  try {
    const res = await supabase.from('admin_users').select('id, email').in('id', ids)
    if (!res.error && Array.isArray(res.data)) {
      for (const row of res.data) {
        if (row?.id && row?.email) map.set(row.id, row.email)
      }
    }
  } catch {
    // Non-fatal: email enrichment is best-effort
  }
  return map
}

async function recordProviderAudit(supabase, { action, providerId, admin, details = {} }) {
  try {
    const { error } = await supabase.from('audit_logs').insert({
      actor_user_id: admin?.id || null,
      action,
      target_type: 'gpu_provider',
      target_id: String(providerId),
      details: {
        administrator_id: admin?.id || null,
        administrator_email: admin?.email || null,
        administrator_role: admin?.role || null,
        ...details,
      },
    })
    if (error) {
      console.warn('[admin-providers] Failed to write audit_logs:', error.message || error.code || 'unknown error')
    }
  } catch (err) {
    console.warn('[admin-providers] Failed to write audit_logs:', err?.message || 'unknown error')
  }
}

function validateProviderId(rawId) {
  const id = decodeURIComponent(rawId || '').trim()
  if (!UUID_RE.test(id)) {
    throw httpError(400, 'Invalid provider ID format. Expected UUID.', 'INVALID_PROVIDER_ID')
  }
  return id
}

async function getProviderRowOrThrow(supabase, providerId) {
  const result = await supabase
    .from('gpu_providers')
    .select(PROVIDER_SELECT)
    .eq('id', providerId)
    .maybeSingle()
  if (result.error) throw result.error
  if (!result.data) {
    throw httpError(404, 'Provider profile was not found.', 'PROVIDER_NOT_FOUND')
  }
  return result.data
}

function computeStatusCounts(rows) {
  const counts = {
    total: 0,
    draft: 0,
    submitted: 0,
    under_review: 0,
    approved: 0,
    rejected: 0,
  }
  for (const row of rows) {
    counts.total += 1
    const st = ONBOARDING_STATUS_SET.has(row.onboarding_status) ? row.onboarding_status : 'draft'
    counts[st] += 1
  }
  return counts
}

async function queryLinkedRows(supabase, table, column, values, selectCols = 'id') {
  if (!values.length) return []
  const builder = supabase.from(table).select(selectCols)
  const res = values.length === 1
    ? await builder.eq(column, values[0]).limit(200)
    : await builder.in(column, values).limit(200)
  if (res.error) throw res.error
  return Array.isArray(res.data) ? res.data : []
}

async function inspectProviderDependencies(supabase, provider) {
  const providerId = provider.id
  const providerIdentifiers = [...new Set([providerId, provider.slug].filter((v) => typeof v === 'string' && v.trim()))]
  const nameCandidates = [...new Set([provider.company_name, provider.name, provider.slug].filter((v) => typeof v === 'string' && v.trim()))]

  const listings = await queryLinkedRows(supabase, 'gpu_listings', 'provider_id', [providerId], 'id')
  const listingIds = listings.map((r) => r.id).filter(Boolean)

  const [deploymentsByProvider, deploymentsByListing] = await Promise.all([
    queryLinkedRows(supabase, 'deployments', 'provider_id', providerIdentifiers, 'id'),
    queryLinkedRows(supabase, 'deployments', 'listing_id', listingIds, 'id'),
  ])
  const deploymentIds = [...new Set([...deploymentsByProvider, ...deploymentsByListing].map((r) => r.id).filter(Boolean))]

  const [ordersByName, ordersByDeployment, usageByDeployment, inferenceByName, inferenceByDeployment] = await Promise.all([
    queryLinkedRows(supabase, 'orders', 'provider_name', nameCandidates, 'id'),
    queryLinkedRows(supabase, 'orders', 'deployment_id', deploymentIds, 'id'),
    queryLinkedRows(supabase, 'usage_records', 'deployment_id', deploymentIds, 'id'),
    queryLinkedRows(supabase, 'inference_requests', 'provider_name', nameCandidates, 'id'),
    queryLinkedRows(supabase, 'inference_requests', 'deployment_id', deploymentIds, 'id'),
  ])

  return {
    hasListings: listingIds.length > 0,
    hasRentals: deploymentIds.length > 0 || ordersByName.length > 0 || ordersByDeployment.length > 0,
    hasFinancialHistory: usageByDeployment.length > 0 || inferenceByName.length > 0 || inferenceByDeployment.length > 0,
  }
}

export async function handleAdminProvidersApi(req, res, rawPath, { supabase, admin, now = Date.now() }) {
  try {
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
    const method = (req.method || 'GET').toUpperCase()
    const urlObj = new URL(req.url || path, 'http://localhost')
    const query = urlObj.searchParams

    // 1. GET /api/admin/providers
    if (path === '/api/admin/providers' && method === 'GET') {
      const statusFilterRaw = (query.get('onboarding_status') || '').trim().toLowerCase()
      if (statusFilterRaw && statusFilterRaw !== 'all' && !ONBOARDING_STATUS_SET.has(statusFilterRaw)) {
        return sendJson(res, 400, {
          ok: false,
          code: 'INVALID_STATUS_FILTER',
          error: `Invalid onboarding_status filter. Expected one of: ${ONBOARDING_STATUSES.join(', ')}.`,
        })
      }

      const search = (query.get('search') || '').trim().toLowerCase()
      const rawLimit = query.get('limit')
      const rawOffset = query.get('offset')
      const limit = rawLimit !== null && rawLimit !== '' ? Math.min(200, Math.max(1, Number.parseInt(rawLimit, 10) || 50)) : 50
      const offset = rawOffset !== null && rawOffset !== '' ? Math.max(0, Number.parseInt(rawOffset, 10) || 0) : 0

      const includeArchived = (query.get('include_archived') || '').trim().toLowerCase() === 'true'
      const result = await supabase
        .from('gpu_providers')
        .select(PROVIDER_SELECT)
        .order('created_at', { ascending: false })
      if (result.error) throw result.error

      const rawRows = result.data || []
      const allRows = includeArchived ? rawRows : rawRows.filter((row) => !row.archived_at)
      const counts = computeStatusCounts(allRows)
      const reviewerEmails = await resolveReviewerEmails(supabase, allRows)

      let filtered = allRows.map((row) => formatProviderRecord(row, reviewerEmails))
      if (statusFilterRaw && statusFilterRaw !== 'all') {
        filtered = filtered.filter((p) => p.onboarding_status === statusFilterRaw)
      }
      if (search) {
        filtered = filtered.filter((p) => {
          const hay = [
            p.company_name,
            p.name,
            p.contact_name,
            p.business_email,
            p.region,
            p.integration_mechanism,
            ...p.operating_regions,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          return hay.includes(search)
        })
      }

      const totalFiltered = filtered.length
      const paged = filtered.slice(offset, offset + limit)

      return sendJson(res, 200, {
        ok: true,
        providers: paged,
        total: totalFiltered,
        counts,
        pagination: { limit, offset, total: totalFiltered },
      })
    }

    // 2. POST /api/admin/providers (Create draft provider profile — Super Admin only)
    if (path === '/api/admin/providers' && method === 'POST') {
      const body = await readCustomerJsonBody(req)
      const payload = parseProviderCreatePayload(body)
      const nowIso = new Date(now).toISOString()

      const baseInsert = {
        name: payload.name,
        slug: payload.slug,
        region: payload.operating_regions.join(', ') || null,
        status: 'pending',
        company_name: payload.company_name,
        contact_name: payload.contact_name,
        business_email: payload.business_email,
        operating_regions: payload.operating_regions,
        integration_mechanism: payload.integration_mechanism,
        onboarding_status: 'draft',
        submitted_at: null,
        reviewed_at: null,
        reviewed_by: null,
        rejection_reason: null,
        integration_metadata: payload.integration_metadata || {},
        created_at: nowIso,
        updated_at: nowIso,
      }

      let insertResult = await supabase
        .from('gpu_providers')
        .insert(baseInsert)
        .select(PROVIDER_SELECT)
        .single()

      // Handle rare slug collision gracefully by appending a short random suffix
      if (insertResult.error && insertResult.error.code === '23505') {
        const retryInsert = {
          ...baseInsert,
          slug: generateProviderSlug(payload.company_name, crypto.randomBytes(3).toString('hex')),
        }
        insertResult = await supabase
          .from('gpu_providers')
          .insert(retryInsert)
          .select(PROVIDER_SELECT)
          .single()
      }

      if (insertResult.error) throw insertResult.error

      const provider = formatProviderRecord(insertResult.data)
      await recordProviderAudit(supabase, {
        action: 'admin.provider.created',
        providerId: provider.id,
        admin,
        details: {
          company_name: provider.company_name,
          business_email: provider.business_email,
          onboarding_status: provider.onboarding_status,
        },
      })

      return sendJson(res, 201, { ok: true, provider })
    }

    // 3a. Operational status: /api/admin/providers/:id/operational-status
    const opMatch = path.match(/^\/api\/admin\/providers\/([^/]+)\/operational-status$/)
    if (opMatch) {
      if (method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })
      }
      // The router already requires a superadmin session for writes; checked again here so the rule holds wherever
      // this handler is mounted.
      if (admin?.role !== 'superadmin') {
        throw httpError(403, 'Only a Super Admin can change a provider\'s operational status.', 'FORBIDDEN')
      }
      const providerId = validateProviderId(opMatch[1])
      const body = await readCustomerJsonBody(req)
      const extraKeys = Object.keys(body || {}).filter((k) => k !== 'status')
      if (extraKeys.length > 0) {
        throw httpError(400, `Unexpected fields: ${extraKeys.join(', ')}. Only "status" may be sent.`, 'INVALID_FIELDS')
      }
      const requestedStatus = typeof body?.status === 'string' ? body.status.trim().toLowerCase() : ''
      if (!SETTABLE_OPERATIONAL_STATUSES.includes(requestedStatus)) {
        throw httpError(
          400,
          `Invalid operational status. Expected one of: ${SETTABLE_OPERATIONAL_STATUSES.join(', ')}.`,
          'INVALID_OPERATIONAL_STATUS',
        )
      }
      const nextStatus = requestedStatus === 'inactive' ? 'suspended' : requestedStatus

      const existing = await getProviderRowOrThrow(supabase, providerId)
      if (existing.archived_at) {
        throw httpError(409, 'Archived providers cannot be modified.', 'PROVIDER_ARCHIVED')
      }
      const onboardingStatus = existing.onboarding_status || 'draft'
      if (nextStatus === 'active' && onboardingStatus !== 'approved') {
        throw httpError(
          409,
          `Only approved providers can be activated (onboarding status: '${onboardingStatus}').`,
          'PROVIDER_NOT_APPROVED',
        )
      }
      const previousStatus = existing.status || 'pending'
      if (previousStatus === nextStatus) {
        throw httpError(409, `Provider is already '${nextStatus}'.`, 'STATUS_UNCHANGED')
      }

      // Conditional on the state just read, so a concurrent change or archival is refused rather than overwritten.
      const updateResult = await updateProviderOperationalStatus((patch) => {
        const q = supabase.from('gpu_providers').update(patch).eq('id', providerId).is('archived_at', null)
        return (existing.status == null ? q.is('status', null) : q.eq('status', existing.status))
          .select(PROVIDER_SELECT)
          .maybeSingle()
      }, nextStatus, { updated_at: new Date(now).toISOString() })
      if (updateResult.error?.code === '23514' && nextStatus === 'suspended') {
        throw httpError(409, 'Suspending (deactivating) a provider needs database migration 042.', 'MIGRATION_042_REQUIRED')
      }
      if (updateResult.error) throw updateResult.error
      if (!updateResult.data) {
        throw httpError(409, 'Provider changed while updating; reload and try again.', 'CONCURRENT_UPDATE')
      }

      const reviewerEmails = await resolveReviewerEmails(supabase, [updateResult.data])
      const provider = formatProviderRecord(updateResult.data, reviewerEmails)
      await recordProviderAudit(supabase, {
        action: 'admin.provider.operational_status_changed',
        providerId: provider.id,
        admin,
        details: {
          company_name: provider.company_name || provider.name || null,
          previous_operational_status: previousStatus,
          operational_status: nextStatus,
          requested_status: requestedStatus,
          onboarding_status: onboardingStatus,
        },
      })
      return sendJson(res, 200, { ok: true, provider })
    }

    // 3. Single provider routes: /api/admin/providers/:id[/action]
    const actionMatch = path.match(/^\/api\/admin\/providers\/([^/]+)\/(submit|review|approve|reject)$/)
    if (actionMatch) {
      if (method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })
      }
      const providerId = validateProviderId(actionMatch[1])
      const action = actionMatch[2]
      const existing = await getProviderRowOrThrow(supabase, providerId)
      if (existing.archived_at) {
        throw httpError(409, 'Archived providers cannot be modified.', 'PROVIDER_ARCHIVED')
      }
      const currentStatus = existing.onboarding_status || 'draft'
      const nowIso = new Date(now).toISOString()

      if (action === 'submit') {
        if (currentStatus === 'submitted') {
          throw httpError(409, 'Provider application has already been submitted.', 'DUPLICATE_SUBMISSION')
        }
        if (currentStatus !== 'draft' && currentStatus !== 'rejected') {
          throw httpError(
            409,
            `Cannot submit a provider application from status '${currentStatus}'.`,
            'INVALID_STATUS_TRANSITION',
          )
        }
        validateMandatoryForSubmission(existing)

        const updateResult = await supabase
          .from('gpu_providers')
          .update({
            onboarding_status: 'submitted',
            submitted_at: nowIso,
            reviewed_at: null,
            reviewed_by: null,
            rejection_reason: null,
            updated_at: nowIso,
          })
          .eq('id', providerId)
          .select(PROVIDER_SELECT)
          .single()
        if (updateResult.error) throw updateResult.error

        const provider = formatProviderRecord(updateResult.data)
        await recordProviderAudit(supabase, {
          action: 'admin.provider.submitted',
          providerId: provider.id,
          admin,
          details: { previous_status: currentStatus, onboarding_status: 'submitted' },
        })
        return sendJson(res, 200, { ok: true, provider })
      }

      if (action === 'review') {
        if (currentStatus !== 'submitted') {
          throw httpError(
            409,
            `Only 'submitted' applications can move to 'under_review' (current: '${currentStatus}').`,
            'INVALID_STATUS_TRANSITION',
          )
        }
        const updateResult = await supabase
          .from('gpu_providers')
          .update({
            onboarding_status: 'under_review',
            updated_at: nowIso,
          })
          .eq('id', providerId)
          .select(PROVIDER_SELECT)
          .single()
        if (updateResult.error) throw updateResult.error

        const reviewerEmails = await resolveReviewerEmails(supabase, [updateResult.data])
        const provider = formatProviderRecord(updateResult.data, reviewerEmails)
        await recordProviderAudit(supabase, {
          action: 'admin.provider.under_review',
          providerId: provider.id,
          admin,
          details: { previous_status: currentStatus, onboarding_status: 'under_review' },
        })
        return sendJson(res, 200, { ok: true, provider })
      }

      if (action === 'approve') {
        if (currentStatus !== 'submitted' && currentStatus !== 'under_review') {
          throw httpError(
            409,
            `Only 'submitted' or 'under_review' applications can be approved (current: '${currentStatus}').`,
            'INVALID_STATUS_TRANSITION',
          )
        }
        // Operational `status` is intentionally NOT changed here.
        const updateResult = await supabase
          .from('gpu_providers')
          .update({
            onboarding_status: 'approved',
            reviewed_at: nowIso,
            reviewed_by: admin?.id || null,
            rejection_reason: null,
            updated_at: nowIso,
          })
          .eq('id', providerId)
          .select(PROVIDER_SELECT)
          .single()
        if (updateResult.error) throw updateResult.error

        const reviewerEmails = await resolveReviewerEmails(supabase, [updateResult.data])
        const provider = formatProviderRecord(updateResult.data, reviewerEmails)
        await recordProviderAudit(supabase, {
          action: 'admin.provider.approved',
          providerId: provider.id,
          admin,
          details: {
            previous_status: currentStatus,
            onboarding_status: 'approved',
            operational_status: provider.status,
          },
        })
        return sendJson(res, 200, { ok: true, provider })
      }

      if (action === 'reject') {
        if (currentStatus !== 'submitted' && currentStatus !== 'under_review') {
          throw httpError(
            409,
            `Only 'submitted' or 'under_review' applications can be rejected (current: '${currentStatus}').`,
            'INVALID_STATUS_TRANSITION',
          )
        }
        const body = await readCustomerJsonBody(req)
        const reason = cleanText(body?.rejection_reason ?? body?.reason, 1000)
        if (!reason || reason.length < 3) {
          throw httpError(400, 'A rejection_reason (minimum 3 characters) is required.', 'MISSING_REJECTION_REASON')
        }

        const updateResult = await supabase
          .from('gpu_providers')
          .update({
            onboarding_status: 'rejected',
            reviewed_at: nowIso,
            reviewed_by: admin?.id || null,
            rejection_reason: reason,
            updated_at: nowIso,
          })
          .eq('id', providerId)
          .select(PROVIDER_SELECT)
          .single()
        if (updateResult.error) throw updateResult.error

        const reviewerEmails = await resolveReviewerEmails(supabase, [updateResult.data])
        const provider = formatProviderRecord(updateResult.data, reviewerEmails)
        await recordProviderAudit(supabase, {
          action: 'admin.provider.rejected',
          providerId: provider.id,
          admin,
          details: {
            previous_status: currentStatus,
            onboarding_status: 'rejected',
            rejection_reason: reason,
          },
        })
        return sendJson(res, 200, { ok: true, provider })
      }
    }

    // 4. GET / PUT / DELETE /api/admin/providers/:id
    const singleMatch = path.match(/^\/api\/admin\/providers\/([^/]+)$/)
    if (singleMatch) {
      const providerId = validateProviderId(singleMatch[1])
      if (method === 'GET') {
        const row = await getProviderRowOrThrow(supabase, providerId)
        const reviewerEmails = await resolveReviewerEmails(supabase, [row])
        return sendJson(res, 200, { ok: true, provider: formatProviderRecord(row, reviewerEmails) })
      }

      if (method === 'PUT') {
        const existing = await getProviderRowOrThrow(supabase, providerId)
        if (existing.archived_at) {
          throw httpError(409, 'Archived providers cannot be edited.', 'PROVIDER_ARCHIVED')
        }
        const currentStatus = existing.onboarding_status || 'draft'
        if (currentStatus !== 'draft' && currentStatus !== 'rejected') {
          throw httpError(
            409,
            `Provider profile cannot be edited while onboarding_status is '${currentStatus}'.`,
            'INVALID_STATUS_TRANSITION',
          )
        }
        const body = await readCustomerJsonBody(req)
        const patch = parseProviderUpdatePayload(body, existing)
        patch.updated_at = new Date(now).toISOString()

        const updateResult = await supabase
          .from('gpu_providers')
          .update(patch)
          .eq('id', providerId)
          .select(PROVIDER_SELECT)
          .single()
        if (updateResult.error) throw updateResult.error

        const reviewerEmails = await resolveReviewerEmails(supabase, [updateResult.data])
        const provider = formatProviderRecord(updateResult.data, reviewerEmails)
        await recordProviderAudit(supabase, {
          action: 'admin.provider.updated',
          providerId: provider.id,
          admin,
          details: { changed_fields: Object.keys(patch).filter((k) => k !== 'updated_at') },
        })
        return sendJson(res, 200, { ok: true, provider })
      }

      if (method === 'DELETE') {
        const existing = await getProviderRowOrThrow(supabase, providerId)
        if (existing.archived_at) {
          throw httpError(409, 'Provider has already been archived.', 'PROVIDER_ARCHIVED')
        }
        const currentStatus = existing.onboarding_status || 'draft'
        if (currentStatus === 'submitted' || currentStatus === 'under_review') {
          throw httpError(
            409,
            `Cannot delete provider "${existing.company_name || existing.name}" while onboarding_status is '${currentStatus}'. Approve or reject the application first.`,
            'INVALID_STATUS_TRANSITION',
          )
        }

        const deps = await inspectProviderDependencies(supabase, existing)
        const archiveReasons = []
        if (currentStatus === 'approved') archiveReasons.push('approved onboarding status')
        if (existing.status === 'active') archiveReasons.push('active operational status')
        if (deps.hasListings) archiveReasons.push('linked GPU listings')
        if (deps.hasRentals) archiveReasons.push('linked rental or deployment records')
        if (deps.hasFinancialHistory) archiveReasons.push('linked billing or usage history')

        const displayName = existing.company_name || existing.name || providerId
        const nowIso = new Date(now).toISOString()

        if (archiveReasons.length > 0) {
          const archiveResult = await updateProviderOperationalStatus(
            (patch) => supabase.from('gpu_providers').update(patch).eq('id', providerId).select(PROVIDER_SELECT).single(),
            'inactive',
            { archived_at: nowIso, archived_by: admin?.id || null, updated_at: nowIso },
          )
          if (archiveResult.error) throw archiveResult.error

          const reviewerEmails = await resolveReviewerEmails(supabase, [archiveResult.data])
          const provider = formatProviderRecord(archiveResult.data, reviewerEmails)
          await recordProviderAudit(supabase, {
            action: 'admin.provider.archived',
            providerId: provider.id,
            admin,
            details: {
              company_name: displayName,
              onboarding_status: currentStatus,
              previous_operational_status: existing.status,
              archive_reasons: archiveReasons,
            },
          })

          return sendJson(res, 200, {
            ok: true,
            action: 'archived',
            provider_id: provider.id,
            provider,
            reasons: archiveReasons,
            message: `Provider "${displayName}" was safely archived (${archiveReasons.join(', ')}). All GPU listings, rentals, billing records, and audit history were preserved.`,
          })
        }

        const deleteResult = await supabase
          .from('gpu_providers')
          .delete()
          .eq('id', providerId)
        if (deleteResult.error) throw deleteResult.error

        await recordProviderAudit(supabase, {
          action: 'admin.provider.deleted',
          providerId,
          admin,
          details: {
            company_name: displayName,
            onboarding_status: currentStatus,
            operational_status: existing.status,
          },
        })

        return sendJson(res, 200, {
          ok: true,
          action: 'deleted',
          provider_id: providerId,
          reasons: [],
          message: `Provider "${displayName}" was permanently deleted.`,
        })
      }

      return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })
    }

    return sendJson(res, 404, { ok: false, error: 'Provider API route not found.' })
  } catch (error) {
    // Migration 042's status-sync trigger refused the write (status and operational_status disagree, or status was
    // written alone): a conflict with the provider's current state, not an outage.
    if (error?.code === 'IXP01') {
      return sendJson(res, 409, {
        ok: false,
        code: 'STATUS_CONFLICT',
        error: 'This provider status change conflicts with its current status. Reload the provider and try again.',
      })
    }
    if (!error.statusCode) {
      console.error('[admin-providers] Unexpected error:', error?.message || 'unknown error')
    }
    return sendJson(res, error.statusCode || 503, {
      ok: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Provider onboarding service is temporarily unavailable.',
    })
  }
}
