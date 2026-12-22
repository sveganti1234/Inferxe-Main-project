/**
 * Admin Earnings & Payouts, served from Supabase:
 *   GET  /api/admin/data/earnings?from=YYYY-MM-DD&to=YYYY-MM-DD   GPU and LLM earnings rows, GPU rates, settlements
 *   POST /api/admin/data/earnings/settlements   {provider_id, month: 'YYYY-MM'}   create a GPU settlement (superadmin)
 *   POST /api/admin/data/earnings/settlements/:id/paid                            mark a pending settlement paid (superadmin)
 *
 * Sources, so nothing is counted twice:
 *   GPU  usage_records with usage_kind 'gpu_runtime'. Earned = billable_amount of rows the wallet has charged
 *        (billing_status 'billed'); 'unbilled' and 'pending_reconciliation' rows are shown as awaiting billing, 'waived'
 *        rows are left out. Provider = usage -> deployments.listing_id -> gpu_listings.provider_id; no link = unattributed.
 *   LLM  inference_requests. Revenue = cost (the customer price, commission included). The upstream vendor is paid by
 *        invoice, so LLM has no provider payouts; Inferxe's margin is cost * pct / (100 + pct), as llm_router prices it.
 * Rows are grouped by UTC month, provider and GPU model (GPU) or model and upstream vendor (LLM); the page filters and
 * sums them, so every total on it comes from the same rows.
 */
import { readCustomerJsonBody } from '../auth/customerAuth.js'

export const PLATFORM_FEE_RATE = 0.12
const DEFAULT_COMMISSION_PCT = 15 // backend/providers/llm_router.py DEFAULT_COMMISSION_PCT
// shortcut: reads at most this many rows per table per request and says so in `warnings`; page through or aggregate
// in SQL once a date range holds more.
const ROW_CAP = 10000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/
const MISSING_TABLE = new Set(['42P01', 'PGRST205'])

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status })
}

const toNumber = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** Fee and net in whole paise, so fee + net is exactly gross. */
export function splitFee(gross, rate = PLATFORM_FEE_RATE) {
  const grossPaise = Math.round(toNumber(gross) * 100)
  const feePaise = Math.round(grossPaise * rate)
  return { gross: grossPaise / 100, platform_fee: feePaise / 100, net: (grossPaise - feePaise) / 100 }
}

/** Inferxe commission % per model, with llm_router's precedence: catalogue table, then LLM_MODEL_PRICES_JSON, else global. */
export function commissionLookup(endpoints = [], env = process.env) {
  const globalPct = toNumber(env.LLM_INFERXE_COMMISSION_PCT) || DEFAULT_COMMISSION_PCT
  const perModel = new Map()
  for (const row of endpoints) {
    if (row?.id && row.commission_pct != null && Number.isFinite(Number(row.commission_pct))) perModel.set(row.id, Number(row.commission_pct))
  }
  try {
    for (const [id, entry] of Object.entries(JSON.parse(env.LLM_MODEL_PRICES_JSON || '{}'))) {
      if (Array.isArray(entry) && entry.length > 2 && Number.isFinite(Number(entry[2]))) perModel.set(id, Number(entry[2]))
    }
  } catch {
    // llm_router logs a malformed LLM_MODEL_PRICES_JSON; the global rate applies here too
  }
  return (model) => (perModel.has(model) ? perModel.get(model) : globalPct)
}

function bump(map, key, init, add) {
  const row = map.get(key) || init()
  add(row)
  map.set(key, row)
}

/** Earnings rows from raw table rows. Pure, so the sums can be tested without a database. */
export function buildEarnings({ usage = [], deployments = [], listings = [], providers = [], requests = [], endpoints = [], env = process.env }) {
  const listingById = new Map(listings.map((l) => [l.id, l]))
  const providerById = new Map(providers.map((p) => [p.id, p]))
  const providerOfDeployment = new Map(
    deployments.map((d) => [d.id, listingById.get(d.listing_id)?.provider_id || null]),
  )

  const gpu = new Map()
  for (const u of usage) {
    if (u.billing_status === 'waived') continue
    const providerId = providerOfDeployment.get(u.deployment_id) || null
    const month = String(u.recorded_at || '').slice(0, 7)
    const gpuModel = u.gpu_model || 'Unknown GPU'
    const billed = u.billing_status === 'billed'
    const amount = toNumber(u.billable_amount ?? u.amount)
    bump(gpu, `${month}|${providerId}|${gpuModel}`, () => ({
      month, provider_id: providerId, provider_name: providerId ? providerById.get(providerId)?.name || 'Unknown provider' : null,
      gpu_model: gpuModel, gross: 0, awaiting: 0, runs: 0, run_seconds: 0, billed_seconds: 0,
    }), (row) => {
      row.runs += 1
      row.run_seconds += toNumber(u.duration_seconds)
      if (billed) {
        row.gross += amount
        row.billed_seconds += toNumber(u.billable_seconds ?? u.duration_seconds)
      } else {
        row.awaiting += amount
      }
    })
  }

  const pctOf = commissionLookup(endpoints, env)
  const llm = new Map()
  for (const r of requests) {
    const month = String(r.created_at || '').slice(0, 7)
    const model = r.model_name || 'unknown'
    const upstream = r.provider_name || 'unknown'
    const cost = toNumber(r.cost)
    const pct = pctOf(model)
    bump(llm, `${month}|${model}|${upstream}`, () => ({
      month, model, upstream, requests: 0, failed: 0, input_tokens: 0, output_tokens: 0, exec_ms: 0, revenue: 0, margin: 0,
    }), (row) => {
      if (r.status === 'success') row.requests += 1
      else row.failed += 1
      row.input_tokens += toNumber(r.input_tokens)
      row.output_tokens += toNumber(r.output_tokens)
      row.exec_ms += toNumber(r.latency_ms)
      row.revenue += cost
      row.margin += (cost * pct) / (100 + pct)
    })
  }

  const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d
  return {
    gpu: [...gpu.values()].map((r) => ({ ...r, gross: round(r.gross, 2), awaiting: round(r.awaiting, 2) })),
    llm: [...llm.values()].map((r) => ({ ...r, revenue: round(r.revenue, 6), margin: round(r.margin, 6) })),
  }
}

async function selectAll(query, label, warnings) {
  const { data, error } = await query.limit(ROW_CAP)
  if (error) throw error
  if ((data || []).length >= ROW_CAP) warnings.push(`${label}: only the first ${ROW_CAP} rows are counted; narrow the date range.`)
  return data || []
}

async function selectByIds(supabase, table, columns, ids) {
  const out = []
  const unique = [...new Set(ids.filter(Boolean))]
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await supabase.from(table).select(columns).in('id', unique.slice(i, i + 200))
    if (error) throw error
    out.push(...(data || []))
  }
  return out
}

async function loadGpuSources(supabase, fromIso, toIso, warnings) {
  const usage = await selectAll(
    supabase.from('usage_records')
      .select('id, deployment_id, gpu_model, amount, duration_seconds, billable_amount, billable_seconds, billing_status, recorded_at')
      .eq('usage_kind', 'gpu_runtime').gte('recorded_at', fromIso).lt('recorded_at', toIso).order('recorded_at', { ascending: true }),
    'GPU usage', warnings,
  )
  const deployments = await selectByIds(supabase, 'deployments', 'id, listing_id', usage.map((u) => u.deployment_id))
  const { data: listings, error: listingsError } = await supabase.from('gpu_listings')
    .select('id, provider_id, name, gpu_model, hourly_price, currency, status').order('name', { ascending: true }).limit(ROW_CAP)
  if (listingsError) throw listingsError
  const { data: providers, error: providersError } = await supabase.from('gpu_providers').select('id, name').order('name', { ascending: true })
  if (providersError) throw providersError
  return { usage, deployments, listings: listings || [], providers: providers || [] }
}

function parseRange(query) {
  const from = query.get('from') || ''
  const to = query.get('to') || ''
  if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) throw httpError(400, 'Dates must be YYYY-MM-DD.')
  const fromIso = from ? `${from}T00:00:00Z` : '1970-01-01T00:00:00Z'
  const toIso = to ? new Date(Date.parse(`${to}T00:00:00Z`) + 86400000).toISOString() : '9999-12-31T00:00:00Z' // `to` is inclusive
  if (Number.isNaN(Date.parse(fromIso)) || Number.isNaN(Date.parse(toIso))) throw httpError(400, 'Dates must be real calendar dates.')
  if (fromIso >= toIso) throw httpError(400, 'The start date must be on or before the end date.')
  return { fromIso, toIso }
}

async function listSettlements(supabase) {
  const { data, error } = await supabase.from('provider_settlements')
    .select('id, settlement_no, portal, provider_id, period_start, gross, fee_rate, platform_fee, net, currency, status, created_at, created_by, paid_at, paid_by')
    .order('period_start', { ascending: false }).order('created_at', { ascending: false }).limit(ROW_CAP)
  if (error && MISSING_TABLE.has(error.code)) return { settlements: [], settlementsReady: false }
  if (error) throw error
  return { settlements: data || [], settlementsReady: true }
}

async function audit(supabase, action, targetId, details) {
  const { error } = await supabase.from('audit_logs').insert({ action, target_type: 'provider_settlement', target_id: targetId, details })
  if (error) console.warn('[earnings] audit log not written:', error.message)
}

export async function handleAdminEarningsApi(req, res, rawPath, { supabase, admin, now = Date.now() }) {
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
  const method = (req.method || 'GET').toUpperCase()
  try {
    if (path === '/api/admin/data/earnings' && method === 'GET') {
      const { fromIso, toIso } = parseRange(new URL(req.url || path, 'http://localhost').searchParams)
      const warnings = []
      const [gpuSources, requests, endpointsResult, settled] = await Promise.all([
        loadGpuSources(supabase, fromIso, toIso, warnings),
        selectAll(
          supabase.from('inference_requests')
            .select('model_name, provider_name, status, input_tokens, output_tokens, latency_ms, cost, created_at')
            .gte('created_at', fromIso).lt('created_at', toIso).order('created_at', { ascending: true }),
          'LLM requests', warnings,
        ),
        supabase.from('llm_model_endpoints').select('*').limit(ROW_CAP),
        listSettlements(supabase),
      ])
      if (endpointsResult.error && !MISSING_TABLE.has(endpointsResult.error.code)) throw endpointsResult.error
      const { gpu, llm } = buildEarnings({ ...gpuSources, requests, endpoints: endpointsResult.data || [] })
      const providerName = new Map(gpuSources.providers.map((p) => [p.id, p.name]))
      return sendJson(res, 200, {
        ok: true,
        fee_rate: PLATFORM_FEE_RATE,
        currency: 'INR',
        gpu,
        llm,
        gpu_rates: gpuSources.listings.map((l) => ({
          listing_id: l.id, name: l.name, gpu_model: l.gpu_model, provider_id: l.provider_id,
          provider_name: l.provider_id ? providerName.get(l.provider_id) || null : null,
          hourly_price: toNumber(l.hourly_price), currency: l.currency || 'INR', status: l.status,
        })),
        providers: gpuSources.providers,
        settlements: settled.settlements.map((s) => ({ ...s, provider_name: providerName.get(s.provider_id) || null })),
        settlements_ready: settled.settlementsReady,
        warnings,
      })
    }

    if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })

    if (path === '/api/admin/data/earnings/settlements') {
      const body = await readCustomerJsonBody(req)
      const providerId = typeof body.provider_id === 'string' ? body.provider_id.trim() : ''
      const month = typeof body.month === 'string' ? body.month.trim() : ''
      const m = MONTH_RE.exec(month)
      if (!UUID_RE.test(providerId)) throw httpError(400, 'Choose a provider.')
      if (!m) throw httpError(400, 'Choose a month (YYYY-MM).')
      const periodStart = `${month}-01`
      const nextMonth = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1)).toISOString()
      if (Date.parse(nextMonth) > now) throw httpError(400, 'Only a month that has ended can be settled.')

      const warnings = []
      const sources = await loadGpuSources(supabase, `${periodStart}T00:00:00Z`, nextMonth, warnings)
      if (warnings.length) throw httpError(409, 'Too much usage in that month to settle here safely. Settle it in SQL.')
      if (!sources.providers.some((p) => p.id === providerId)) throw httpError(404, 'Provider not found.')
      const gross = buildEarnings({ ...sources, requests: [] }).gpu
        .filter((r) => r.provider_id === providerId)
        .reduce((sum, r) => sum + r.gross, 0)
      if (gross <= 0) throw httpError(400, 'This provider has no billed GPU usage in that month.')

      const amounts = splitFee(gross)
      const { data, error } = await supabase.from('provider_settlements').insert({
        settlement_no: `GPU-${m[1]}${m[2]}-${providerId.slice(0, 8).toUpperCase()}`,
        portal: 'gpu',
        provider_id: providerId,
        period_start: periodStart,
        ...amounts,
        fee_rate: PLATFORM_FEE_RATE,
        created_by: admin?.email || 'unknown',
      }).select().single()
      if (error?.code === '23505') throw httpError(409, 'A settlement for this provider and month already exists.')
      if (error && MISSING_TABLE.has(error.code)) throw httpError(503, 'Settlements are not set up yet: migration 047 is not applied.')
      if (error) throw error
      await audit(supabase, 'admin.settlement.created', data.id, { administrator_email: admin?.email, ...amounts, month })
      return sendJson(res, 201, { ok: true, settlement: data })
    }

    const paid = /^\/api\/admin\/data\/earnings\/settlements\/([^/]+)\/paid$/.exec(path)
    if (paid) {
      const id = decodeURIComponent(paid[1])
      if (!UUID_RE.test(id)) throw httpError(404, 'Settlement not found.')
      // Only a pending row changes, so two clicks cannot pay twice.
      const { data, error } = await supabase.from('provider_settlements')
        .update({ status: 'paid', paid_at: new Date(now).toISOString(), paid_by: admin?.email || 'unknown' })
        .eq('id', id).eq('status', 'pending').select()
      if (error) throw error
      if (!data?.length) throw httpError(409, 'This settlement is already paid or does not exist.')
      await audit(supabase, 'admin.settlement.paid', id, { administrator_email: admin?.email, net: data[0].net })
      return sendJson(res, 200, { ok: true, settlement: data[0] })
    }

    return sendJson(res, 404, { ok: false, error: 'Not found.' })
  } catch (error) {
    if (error.statusCode) return sendJson(res, error.statusCode, { ok: false, error: error.message })
    console.error('[earnings]', error)
    return sendJson(res, 500, { ok: false, error: 'Earnings could not be loaded. Try again.' })
  }
}
