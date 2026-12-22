/**
 * Admin LLM Model Catalogue API (`/api/admin/data/llm-listings`)
 *
 * Manages rows in `public.llm_model_endpoints` (migrations 020, 022, 026).
 * Follows the same security, validation, and audit-logging conventions as
 * GPU listings management in `supabaseApi.js`:
 *
 * - Read (`GET`) requires `users:view`; writes (`POST`, `PATCH`, `DELETE`)
 *   require `users:manage` (both `admin` and `superadmin` have full access).
 * - Model IDs containing `/` (e.g. `groq/openai/gpt-oss-20b`) are passed in
 *   the JSON request body for `PATCH` / `DELETE` (or `?id=` for `DELETE`).
 * - Never hard-deletes rows: `DELETE` performs a soft-disable (`enabled = false`)
 *   so built-in fallback rows in `llm_router.py` are never silently re-enabled
 *   and inference history stays intact.
 * - Handles environments where the optional `tags` column is absent.
 */

export const APPROVED_LLM_PROVIDERS = Object.freeze([
  'groq',
  'openrouter',
  'gemini',
  'cerebras',
])

const APPROVED_PROVIDER_SET = new Set(APPROVED_LLM_PROVIDERS)

export const ALLOWED_LLM_TAGS = Object.freeze([
  'code',
  'reasoning',
  'vision',
  'audio',
  'fast',
])

const ALLOWED_TAG_SET = new Set(ALLOWED_LLM_TAGS)

const MAX_MODEL_ID_LENGTH = 240
const MAX_CANONICAL_MODEL_LENGTH = 160
const MAX_SOURCE_URL_LENGTH = 2048

const BASE_SELECT = 'id, model, input_usd_per_1m, output_usd_per_1m, commission_pct, enabled, is_free, source_url, updated_at'
const SELECT_WITH_TAGS = `${BASE_SELECT}, tags`

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(payload))
}

async function defaultReadJsonBody(req) {
  if (req && req.body && typeof req.body === 'object') return req.body
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buf.length
    if (size > 1_048_576) {
      const err = new Error('Request payload too large.')
      err.statusCode = 413
      throw err
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('Request body must be a JSON object.')
      err.statusCode = 400
      throw err
    }
    return parsed
  } catch (err) {
    if (err.statusCode) throw err
    const parseErr = new Error('Invalid JSON request body.')
    parseErr.statusCode = 400
    throw parseErr
  }
}

function isMissingColumnError(error, columnName) {
  if (!error) return false
  const code = String(error.code || '')
  const msg = String(error.message || '').toLowerCase()
  const col = String(columnName || '').toLowerCase()
  if (code === 'PGRST204' && (!col || msg.includes(col))) return true
  if (code === '42703' && (!col || msg.includes(col))) return true
  if (msg.includes('column') && msg.includes('does not exist') && (!col || msg.includes(col))) return true
  if (msg.includes('schema cache') && col && msg.includes(col)) return true
  return false
}

function isDuplicateKeyError(error) {
  if (!error) return false
  const code = String(error.code || '')
  const msg = String(error.message || '').toLowerCase()
  return code === '23505' || msg.includes('duplicate key') || msg.includes('already exists')
}

function parseFiniteNumber(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return null
  if (typeof value === 'string' && value.trim() === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return num
}

function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function extractProvider(modelId) {
  const idx = String(modelId || '').indexOf('/')
  if (idx <= 0) return ''
  return String(modelId).slice(0, idx).toLowerCase()
}

export function validateModelId(rawId) {
  if (typeof rawId !== 'string') {
    return { ok: false, error: 'Model id must be a string in "<provider>/<model>" format.' }
  }
  const id = rawId.trim()
  if (!id) {
    return { ok: false, error: 'Model id is required.' }
  }
  if (id.length > MAX_MODEL_ID_LENGTH) {
    return { ok: false, error: `Model id must be at most ${MAX_MODEL_ID_LENGTH} characters.` }
  }
  if (/[\x00-\x1f\x7f\s]/.test(id)) {
    return { ok: false, error: 'Model id must not contain whitespace or control characters.' }
  }
  const slashIdx = id.indexOf('/')
  if (slashIdx <= 0 || slashIdx === id.length - 1) {
    return { ok: false, error: 'Model id must follow "<provider>/<model>" format.' }
  }
  const provider = id.slice(0, slashIdx).toLowerCase()
  const modelPart = id.slice(slashIdx + 1)
  if (!APPROVED_PROVIDER_SET.has(provider)) {
    return {
      ok: false,
      error: `Unsupported provider "${provider}". Approved providers are: ${APPROVED_LLM_PROVIDERS.join(', ')}.`,
    }
  }
  if (!modelPart || modelPart.startsWith('/') || modelPart.endsWith('/') || modelPart.includes('//')) {
    return { ok: false, error: 'Model identifier after provider prefix is invalid.' }
  }
  if (modelPart.includes('..')) {
    return { ok: false, error: 'Model id must not contain path traversal segments.' }
  }
  const canonicalId = `${provider}/${modelPart}`
  return { ok: true, id: canonicalId, provider }
}

function validateCanonicalModel(rawModel) {
  if (rawModel === undefined || rawModel === null) return { ok: true, value: null }
  if (typeof rawModel !== 'string') {
    return { ok: false, error: 'Canonical model name must be a string or null.' }
  }
  const trimmed = rawModel.trim()
  if (!trimmed) return { ok: true, value: null }
  if (trimmed.length > MAX_CANONICAL_MODEL_LENGTH) {
    return { ok: false, error: `Canonical model name must be at most ${MAX_CANONICAL_MODEL_LENGTH} characters.` }
  }
  return { ok: true, value: trimmed }
}

function validatePrice(rawValue, label) {
  const num = parseFiniteNumber(rawValue)
  if (num === null) {
    return { ok: false, error: `${label} must be a valid non-negative number (USD per 1M tokens).` }
  }
  if (num < 0) {
    return { ok: false, error: `${label} cannot be negative.` }
  }
  return { ok: true, value: num }
}

function validateCommission(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return { ok: true, value: null }
  }
  const num = parseFiniteNumber(rawValue)
  if (num === null) {
    return { ok: false, error: 'commission_pct must be a valid number between 0 and 100, or null.' }
  }
  if (num < 0 || num > 100) {
    return { ok: false, error: 'commission_pct must be between 0 and 100.' }
  }
  return { ok: true, value: num }
}

function validateSourceUrl(rawValue) {
  if (rawValue === undefined || rawValue === null) return { ok: true, value: null }
  if (typeof rawValue !== 'string') {
    return { ok: false, error: 'source_url must be a valid http/https URL string or null.' }
  }
  const trimmed = rawValue.trim()
  if (!trimmed) return { ok: true, value: null }
  if (trimmed.length > MAX_SOURCE_URL_LENGTH) {
    return { ok: false, error: `source_url must be at most ${MAX_SOURCE_URL_LENGTH} characters.` }
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'source_url must be a valid http or https URL.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'source_url must use http:// or https://.' }
  }
  return { ok: true, value: trimmed }
}

function validateTags(rawValue) {
  if (rawValue === undefined || rawValue === null) return { ok: true, value: null }
  if (!Array.isArray(rawValue)) {
    return { ok: false, error: 'tags must be an array of allowed tag strings or null.' }
  }
  const normalized = []
  for (const item of rawValue) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'Each tag must be a string.' }
    }
    const clean = item.trim().toLowerCase()
    if (!clean) continue
    if (!ALLOWED_TAG_SET.has(clean)) {
      return {
        ok: false,
        error: `Unsupported tag "${clean}". Allowed tags are: ${ALLOWED_LLM_TAGS.join(', ')}.`,
      }
    }
    if (!normalized.includes(clean)) normalized.push(clean)
  }
  return { ok: true, value: normalized }
}

function validateFreePricingInvariant({ inputUsd, outputUsd, isFree }) {
  if (isFree && (inputUsd !== 0 || outputUsd !== 0)) {
    return {
      ok: false,
      error: 'Free models (is_free = true) must have both input_usd_per_1m and output_usd_per_1m set to 0.',
    }
  }
  if (!isFree && inputUsd === 0 && outputUsd === 0) {
    return {
      ok: false,
      error: 'Models with both input_usd_per_1m and output_usd_per_1m set to 0 must be marked is_free = true.',
    }
  }
  return { ok: true }
}

function formatLlmListing(row) {
  const id = String(row.id || '')
  return {
    id,
    provider: extractProvider(id),
    model: typeof row.model === 'string' && row.model.trim() ? row.model.trim() : null,
    input_usd_per_1m: toNullableNumber(row.input_usd_per_1m),
    output_usd_per_1m: toNullableNumber(row.output_usd_per_1m),
    commission_pct: toNullableNumber(row.commission_pct),
    is_free: typeof row.is_free === 'boolean' ? row.is_free : Boolean(row.is_free),
    enabled: row.enabled !== false,
    source_url: typeof row.source_url === 'string' && row.source_url.trim() ? row.source_url.trim() : null,
    tags: Array.isArray(row.tags) ? row.tags : null,
    updated_at: typeof row.updated_at === 'string' && row.updated_at.trim() ? row.updated_at.trim() : null,
  }
}

async function recordLlmListingAudit(supabase, { action, modelId, admin, details = {} }) {
  try {
    const { error } = await supabase.from('audit_logs').insert({
      actor_user_id: admin?.id || null,
      action,
      target_type: 'llm_model_endpoint',
      target_id: modelId,
      details: {
        administrator_email: admin?.email || null,
        administrator_role: admin?.role || null,
        ...details,
      },
    })
    if (error) {
      console.warn('[llm-listings] Failed to write audit_logs:', error.message || error.code || 'unknown error')
    }
  } catch (err) {
    console.warn('[llm-listings] Failed to write audit_logs:', err?.message || 'unknown error')
  }
}

async function selectListingById(supabase, id) {
  let result = await supabase
    .from('llm_model_endpoints')
    .select(SELECT_WITH_TAGS)
    .eq('id', id)
    .maybeSingle()

  if (result?.error && isMissingColumnError(result.error, 'tags')) {
    result = await supabase
      .from('llm_model_endpoints')
      .select(BASE_SELECT)
      .eq('id', id)
      .maybeSingle()
  }
  return result
}

async function selectAllListings(supabase) {
  const warnings = []
  let result = await supabase
    .from('llm_model_endpoints')
    .select(SELECT_WITH_TAGS)
    .order('id', { ascending: true })

  if (result?.error && isMissingColumnError(result.error, 'tags')) {
    warnings.push('The optional tags column is not present in this environment.')
    result = await supabase
      .from('llm_model_endpoints')
      .select(BASE_SELECT)
      .order('id', { ascending: true })
  }
  return { result, warnings }
}

async function insertListingWithOptionalTags(supabase, payload) {
  const warnings = []
  let result = await supabase
    .from('llm_model_endpoints')
    .insert(payload)
    .select(SELECT_WITH_TAGS)
    .maybeSingle()

  if (result?.error && isMissingColumnError(result.error, 'tags')) {
    const withoutTags = { ...payload }
    const hadTags = Object.prototype.hasOwnProperty.call(withoutTags, 'tags')
    delete withoutTags.tags
    if (hadTags) {
      warnings.push('The optional tags column is not present in this environment and was skipped.')
    }
    result = await supabase
      .from('llm_model_endpoints')
      .insert(withoutTags)
      .select(BASE_SELECT)
      .maybeSingle()
  }
  return { result, warnings }
}

async function updateListingWithOptionalTags(supabase, id, patch) {
  const warnings = []
  let result = await supabase
    .from('llm_model_endpoints')
    .update(patch)
    .eq('id', id)
    .select(SELECT_WITH_TAGS)
    .maybeSingle()

  if (result?.error && isMissingColumnError(result.error, 'tags')) {
    const withoutTags = { ...patch }
    const hadTags = Object.prototype.hasOwnProperty.call(withoutTags, 'tags')
    delete withoutTags.tags
    if (hadTags) {
      warnings.push('The optional tags column is not present in this environment and was skipped.')
    }
    if (Object.keys(withoutTags).length === 0) {
      const existing = await selectListingById(supabase, id)
      return { result: existing, warnings }
    }
    result = await supabase
      .from('llm_model_endpoints')
      .update(withoutTags)
      .eq('id', id)
      .select(BASE_SELECT)
      .maybeSingle()
  }
  return { result, warnings }
}

export async function handleAdminLlmListingsApi(req, res, path, options = {}) {
  const supabase = options.supabase
  const admin = options.admin || null
  const readJsonBody = options.readJsonBody || defaultReadJsonBody
  const method = String(req.method || 'GET').toUpperCase()

  if (path !== '/api/admin/data/llm-listings') {
    return sendJson(res, 404, {
      ok: false,
      error: 'LLM listing route not found. Pass model id in the request body for PATCH/DELETE.',
    })
  }

  // ── GET: list catalogue entries ────────────────────────────────────────────
  if (method === 'GET') {
    const { result, warnings } = await selectAllListings(supabase)
    if (result?.error) {
      return sendJson(res, 503, {
        ok: false,
        error: result.error.message || 'Unable to load LLM model catalogue.',
      })
    }
    const rows = Array.isArray(result?.data) ? result.data : []
    return sendJson(res, 200, {
      ok: true,
      listings: rows.map(formatLlmListing),
      approved_providers: APPROVED_LLM_PROVIDERS,
      allowed_tags: ALLOWED_LLM_TAGS,
      warnings,
    })
  }

  // ── POST: create new catalogue entry ───────────────────────────────────────
  if (method === 'POST') {
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message })
    }

    const idCheck = validateModelId(body.id)
    if (!idCheck.ok) return sendJson(res, 400, { ok: false, error: idCheck.error })

    const modelCheck = validateCanonicalModel(body.model)
    if (!modelCheck.ok) return sendJson(res, 400, { ok: false, error: modelCheck.error })

    const inputPriceCheck = validatePrice(body.input_usd_per_1m, 'input_usd_per_1m')
    if (!inputPriceCheck.ok) return sendJson(res, 400, { ok: false, error: inputPriceCheck.error })

    const outputPriceCheck = validatePrice(body.output_usd_per_1m, 'output_usd_per_1m')
    if (!outputPriceCheck.ok) return sendJson(res, 400, { ok: false, error: outputPriceCheck.error })

    let isFree = false
    if (body.is_free !== undefined) {
      if (typeof body.is_free !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'is_free must be a boolean.' })
      }
      isFree = body.is_free
    }

    const freeCheck = validateFreePricingInvariant({
      inputUsd: inputPriceCheck.value,
      outputUsd: outputPriceCheck.value,
      isFree,
    })
    if (!freeCheck.ok) return sendJson(res, 400, { ok: false, error: freeCheck.error })

    const commissionCheck = validateCommission(body.commission_pct)
    if (!commissionCheck.ok) return sendJson(res, 400, { ok: false, error: commissionCheck.error })

    const sourceUrlCheck = validateSourceUrl(body.source_url)
    if (!sourceUrlCheck.ok) return sendJson(res, 400, { ok: false, error: sourceUrlCheck.error })

    let enabled = true
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'enabled must be a boolean.' })
      }
      enabled = body.enabled
    }

    const insertPayload = {
      id: idCheck.id,
      model: modelCheck.value,
      input_usd_per_1m: inputPriceCheck.value,
      output_usd_per_1m: outputPriceCheck.value,
      commission_pct: commissionCheck.value,
      is_free: isFree,
      enabled,
      source_url: sourceUrlCheck.value,
    }

    if (body.tags !== undefined) {
      const tagsCheck = validateTags(body.tags)
      if (!tagsCheck.ok) return sendJson(res, 400, { ok: false, error: tagsCheck.error })
      insertPayload.tags = tagsCheck.value
    }

    // Check duplicate before inserting so we consistently return 409 even on drivers that omit SQLSTATE.
    const existing = await selectListingById(supabase, idCheck.id)
    if (existing?.error) {
      return sendJson(res, 503, { ok: false, error: existing.error.message || 'Database error checking model id.' })
    }
    if (existing?.data) {
      return sendJson(res, 409, { ok: false, error: `LLM model "${idCheck.id}" already exists.` })
    }

    const { result, warnings } = await insertListingWithOptionalTags(supabase, insertPayload)
    if (result?.error) {
      if (isDuplicateKeyError(result.error)) {
        return sendJson(res, 409, { ok: false, error: `LLM model "${idCheck.id}" already exists.` })
      }
      const isConstraint = String(result.error.code || '') === '23514'
      return sendJson(res, isConstraint ? 400 : 503, {
        ok: false,
        error: result.error.message || 'Unable to create LLM model listing.',
      })
    }

    const created = formatLlmListing(result?.data || insertPayload)
    await recordLlmListingAudit(supabase, {
      action: 'admin.llm_listing.created',
      modelId: created.id,
      admin,
      details: {
        provider: created.provider,
        input_usd_per_1m: created.input_usd_per_1m,
        output_usd_per_1m: created.output_usd_per_1m,
        is_free: created.is_free,
        commission_pct: created.commission_pct,
        enabled: created.enabled,
      },
    })

    return sendJson(res, 201, { ok: true, listing: created, warnings })
  }

  // ── PATCH: update existing catalogue entry (id in body) ────────────────────
  if (method === 'PATCH') {
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { ok: false, error: err.message })
    }

    const idCheck = validateModelId(body.id)
    if (!idCheck.ok) return sendJson(res, 400, { ok: false, error: idCheck.error })

    const existingResult = await selectListingById(supabase, idCheck.id)
    if (existingResult?.error) {
      return sendJson(res, 503, { ok: false, error: existingResult.error.message || 'Database error loading model.' })
    }
    if (!existingResult?.data) {
      return sendJson(res, 404, { ok: false, error: `LLM model "${idCheck.id}" not found.` })
    }
    const existing = existingResult.data

    const patch = {}

    if (Object.prototype.hasOwnProperty.call(body, 'model')) {
      const modelCheck = validateCanonicalModel(body.model)
      if (!modelCheck.ok) return sendJson(res, 400, { ok: false, error: modelCheck.error })
      patch.model = modelCheck.value
    }

    if (Object.prototype.hasOwnProperty.call(body, 'input_usd_per_1m')) {
      const priceCheck = validatePrice(body.input_usd_per_1m, 'input_usd_per_1m')
      if (!priceCheck.ok) return sendJson(res, 400, { ok: false, error: priceCheck.error })
      patch.input_usd_per_1m = priceCheck.value
    }

    if (Object.prototype.hasOwnProperty.call(body, 'output_usd_per_1m')) {
      const priceCheck = validatePrice(body.output_usd_per_1m, 'output_usd_per_1m')
      if (!priceCheck.ok) return sendJson(res, 400, { ok: false, error: priceCheck.error })
      patch.output_usd_per_1m = priceCheck.value
    }

    if (Object.prototype.hasOwnProperty.call(body, 'is_free')) {
      if (typeof body.is_free !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'is_free must be a boolean.' })
      }
      patch.is_free = body.is_free
    }

    if (Object.prototype.hasOwnProperty.call(body, 'commission_pct')) {
      const commissionCheck = validateCommission(body.commission_pct)
      if (!commissionCheck.ok) return sendJson(res, 400, { ok: false, error: commissionCheck.error })
      patch.commission_pct = commissionCheck.value
    }

    if (Object.prototype.hasOwnProperty.call(body, 'source_url')) {
      const sourceUrlCheck = validateSourceUrl(body.source_url)
      if (!sourceUrlCheck.ok) return sendJson(res, 400, { ok: false, error: sourceUrlCheck.error })
      patch.source_url = sourceUrlCheck.value
    }

    if (Object.prototype.hasOwnProperty.call(body, 'enabled')) {
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { ok: false, error: 'enabled must be a boolean.' })
      }
      patch.enabled = body.enabled
    }

    if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
      const tagsCheck = validateTags(body.tags)
      if (!tagsCheck.ok) return sendJson(res, 400, { ok: false, error: tagsCheck.error })
      patch.tags = tagsCheck.value
    }

    if (Object.keys(patch).length === 0) {
      return sendJson(res, 400, { ok: false, error: 'No updatable fields were provided.' })
    }

    // Validate free/zero-price invariants against merged state.
    const mergedInputUsd = Object.prototype.hasOwnProperty.call(patch, 'input_usd_per_1m')
      ? patch.input_usd_per_1m
      : Number(existing.input_usd_per_1m)
    const mergedOutputUsd = Object.prototype.hasOwnProperty.call(patch, 'output_usd_per_1m')
      ? patch.output_usd_per_1m
      : Number(existing.output_usd_per_1m)
    const mergedIsFree = Object.prototype.hasOwnProperty.call(patch, 'is_free')
      ? patch.is_free
      : Boolean(existing.is_free)

    const freeCheck = validateFreePricingInvariant({
      inputUsd: mergedInputUsd,
      outputUsd: mergedOutputUsd,
      isFree: mergedIsFree,
    })
    if (!freeCheck.ok) return sendJson(res, 400, { ok: false, error: freeCheck.error })

    const { result, warnings } = await updateListingWithOptionalTags(supabase, idCheck.id, patch)
    if (result?.error) {
      const isConstraint = String(result.error.code || '') === '23514'
      return sendJson(res, isConstraint ? 400 : 503, {
        ok: false,
        error: result.error.message || 'Unable to update LLM model listing.',
      })
    }
    if (!result?.data) {
      return sendJson(res, 404, { ok: false, error: `LLM model "${idCheck.id}" not found.` })
    }

    const updated = formatLlmListing(result.data)
    const wasDisabled = patch.enabled === false && existing.enabled !== false
    await recordLlmListingAudit(supabase, {
      action: wasDisabled ? 'admin.llm_listing.disabled' : 'admin.llm_listing.updated',
      modelId: updated.id,
      admin,
      details: {
        changed_fields: Object.keys(patch),
        enabled: updated.enabled,
      },
    })

    return sendJson(res, 200, { ok: true, listing: updated, warnings })
  }

  // ── DELETE: soft-disable only (enabled = false); never hard-delete ─────────
  if (method === 'DELETE') {
    let rawId = ''
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost')
      rawId = urlObj.searchParams.get('id') || ''
    } catch {
      rawId = ''
    }
    if (!rawId) {
      try {
        const body = await readJsonBody(req)
        rawId = body.id
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message })
      }
    }

    const idCheck = validateModelId(rawId)
    if (!idCheck.ok) return sendJson(res, 400, { ok: false, error: idCheck.error })

    const existingResult = await selectListingById(supabase, idCheck.id)
    if (existingResult?.error) {
      return sendJson(res, 503, { ok: false, error: existingResult.error.message || 'Database error loading model.' })
    }
    if (!existingResult?.data) {
      return sendJson(res, 404, { ok: false, error: `LLM model "${idCheck.id}" not found.` })
    }

    const { result, warnings } = await updateListingWithOptionalTags(supabase, idCheck.id, { enabled: false })
    if (result?.error) {
      return sendJson(res, 503, {
        ok: false,
        error: result.error.message || 'Unable to disable LLM model listing.',
      })
    }
    if (!result?.data) {
      return sendJson(res, 404, { ok: false, error: `LLM model "${idCheck.id}" not found.` })
    }

    const disabled = formatLlmListing(result.data)
    await recordLlmListingAudit(supabase, {
      action: 'admin.llm_listing.disabled',
      modelId: disabled.id,
      admin,
      details: {
        mode: 'soft_disable',
        previous_enabled: existingResult.data.enabled !== false,
      },
    })

    return sendJson(res, 200, { ok: true, disabled: true, listing: disabled, warnings })
  }

  return sendJson(res, 405, { ok: false, error: `Method ${method} is not allowed on /api/admin/data/llm-listings.` })
}
