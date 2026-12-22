/**
 * Admin Console Read-Only Aggregation APIs
 * ========================================
 * Endpoints (dispatched via supabaseApi.js after Admin RBAC verification):
 *  - GET /api/admin/data/console/gpu?range=6H|24H|7D|30D
 *  - GET /api/admin/data/console/llm?range=6H|24H|7D|30D
 *
 * Returns only real records and metrics computed from them (deployments, gpu_listings, gpu_providers, orders,
 * usage_records, gpu_health_history, inference_requests, llm_model_endpoints). A metric with no source data is
 * null, never 0; a missing table or column becomes a warning, never a fabricated value.
 *
 * Time semantics: "snapshot" figures (capacity, active deployments, burn rate, providers, models) are current;
 * activity figures (deployments run, cost, rentals, requests, tokens, latency) cover the selected range.
 */

const RANGE_MS = {
  '6H': 6 * 60 * 60 * 1000,
  '24H': 24 * 60 * 60 * 1000,
  '7D': 7 * 24 * 60 * 60 * 1000,
  '30D': 30 * 24 * 60 * 60 * 1000,
}

const RANGE_BUCKETS = {
  '6H': 12,
  '24H': 24,
  '7D': 14,
  '30D': 15,
}

// Row caps per query; reaching one adds a warning so a truncated total is never shown as complete.
const ROW_LIMITS = {
  deployments: 1000,
  listings: 1000,
  providers: 500,
  orders: 2000,
  usage: 5000,
  health: 5000,
  requests: 10000,
  endpoints: 500,
}

const THERMAL_WARNING_C = Number(process.env.ADMIN_CONSOLE_THERMAL_WARNING_C) || 85

const GPU_DEPLOYMENTS_SELECT =
  'id, user_id, organization_id, listing_id, name, model_name, gpu_model, region, status, hourly_rate, currency, started_at, stopped_at, metadata, created_at, updated_at'
const GPU_LISTINGS_SELECT =
  'id, provider_id, name, gpu_model, vram, architecture, region, quantity, hourly_price, currency, status, created_at, updated_at'
const GPU_PROVIDERS_SELECT =
  'id, name, company_name, status, onboarding_status, region, operating_regions, integration_mechanism, archived_at, updated_at'
const ORDERS_SELECT =
  'id, order_number, user_id, deployment_id, item_name, provider_name, order_date, duration_minutes, total_cost, currency, status, details, created_at, updated_at'
const USAGE_BASE_SELECT =
  'id, user_id, deployment_id, order_id, model_name, gpu_model, input_tokens, output_tokens, duration_seconds, amount, currency, recorded_at, metadata'
const USAGE_EXTENDED_SELECT =
  `${USAGE_BASE_SELECT}, usage_kind, hourly_rate, billable_seconds, billable_amount, billing_status, started_at, stopped_at`
// Matches migration 010 / backend/gpu_health/models.py: hardware readings live in the `metrics` JSON column.
const GPU_HEALTH_HISTORY_SELECT = 'id, gpu_id, vendor, model, health_status, health_score, metrics, created_at'
const INFERENCE_BASE_SELECT =
  'id, user_id, organization_id, api_key_id, deployment_id, model_name, provider_name, input_tokens, output_tokens, latency_ms, status, error_message, cost, created_at'
const INFERENCE_EXTENDED_SELECT =
  `${INFERENCE_BASE_SELECT}, requested_model, route, input_cost, output_cost, currency`

const FAILED_STATUSES = new Set(['failed', 'error', 'interrupted'])
const ACTIVE_DEPLOY_STATUSES = new Set(['running', 'provisioning'])

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

export function normalizeConsoleRange(rawRange) {
  const upper = String(rawRange || '24H').trim().toUpperCase()
  return Object.prototype.hasOwnProperty.call(RANGE_MS, upper) ? upper : '24H'
}

function toNumberOrNull(val) {
  if (val === null || val === undefined || val === '') return null
  const num = Number(val)
  return Number.isFinite(num) ? num : null
}

function roundTo(val, digits = 2) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  const factor = 10 ** digits
  return Math.round(val * factor) / factor
}

function avgOf(values, digits = 1) {
  const valid = values.filter((v) => v !== null && Number.isFinite(v))
  return valid.length ? roundTo(valid.reduce((s, v) => s + v, 0) / valid.length, digits) : null
}

function currencyOf(raw) {
  return String(raw || 'INR').trim().toUpperCase()
}

function formatBucketLabel(ms, range) {
  const d = new Date(ms)
  if (range === '6H' || range === '24H') {
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
  }
  return d.toLocaleDateString('en-IN', { month: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' })
}

function buildBuckets(range, nowMs) {
  const windowMs = RANGE_MS[range]
  const count = RANGE_BUCKETS[range]
  const span = windowMs / count
  const cutoffMs = nowMs - windowMs
  return Array.from({ length: count }, (_, i) => {
    const start = cutoffMs + i * span
    return { start, end: start + span, last: i === count - 1 }
  })
}

const inBucket = (ts, b) => ts >= b.start && (b.last ? ts <= b.end : ts < b.end)

function isMissingSchemaError(err) {
  const code = String(err?.code || '')
  const msg = String(err?.message || '').toLowerCase()
  return (
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    code === '42P01' ||
    code === '42703' ||
    msg.includes('does not exist') ||
    msg.includes('could not find')
  )
}

export async function safeSelect(queryFn, { warnings, label, limit, fallbackQueryFn }) {
  const finish = (data) => {
    const rows = Array.isArray(data) ? data : []
    if (limit && rows.length >= limit) {
      warnings.push(`${label}: only the latest ${limit} rows were read; totals for this range may be incomplete.`)
    }
    return rows
  }
  try {
    const result = await queryFn()
    if (!result.error) return finish(result.data)
    if (fallbackQueryFn && isMissingSchemaError(result.error)) {
      const fb = await fallbackQueryFn()
      if (!fb.error) return finish(fb.data)
      if (isMissingSchemaError(fb.error)) {
        warnings.push(`${label} is unavailable in the current database schema.`)
        return []
      }
      throw fb.error
    }
    if (isMissingSchemaError(result.error)) {
      warnings.push(`${label} is unavailable in the current database schema.`)
      return []
    }
    throw result.error
  } catch (err) {
    warnings.push(`${label}: ${err?.message || 'query failed'}`)
    return []
  }
}

function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function isConfiguredApiKey(rawVal) {
  const val = String(rawVal || '').trim()
  if (!val) return false
  const lower = val.toLowerCase()
  return !lower.includes('your-key') && !lower.includes('replace-me') && !lower.includes('placeholder')
}

function normalizeProviderId(rawProvider, modelName = '') {
  const p = String(rawProvider || '').trim().toLowerCase()
  const m = String(modelName || '').trim().toLowerCase()
  if (p) return p
  if (m.includes('/')) return m.split('/')[0]
  return 'unknown'
}

function formatProviderDisplay(providerId) {
  const map = {
    nvidia: 'NVIDIA NIM',
    groq: 'Groq',
    openrouter: 'OpenRouter',
    gemini: 'Google Gemini',
    cerebras: 'Cerebras',
    openai: 'OpenAI',
    ollama: 'Ollama',
  }
  return map[providerId] || providerId
}

/** True for rows written by the mock GPU collector (vendor/model "... (Mock)", sample/mock ids). */
function isMockHealthRow(h) {
  const metrics = h.metrics && typeof h.metrics === 'object' ? h.metrics : {}
  const gpuId = String(h.gpu_id || '').toLowerCase()
  return (
    /mock/i.test(String(h.vendor || '')) ||
    /mock/i.test(String(h.model || '')) ||
    String(h.source || metrics.source || '').toLowerCase() === 'mock' ||
    gpuId.startsWith('mock-') ||
    gpuId.startsWith('sample-gpu-')
  )
}

/** Hardware readings from a gpu_health_history row; a reading the collector did not report stays null. */
function readHealthMetrics(h) {
  const m = h.metrics && typeof h.metrics === 'object' ? h.metrics : {}
  const used = toNumberOrNull(m.vram_used_bytes)
  const total = toNumberOrNull(m.total_vram_bytes)
  return {
    utilization: toNumberOrNull(m.gpu_utilization_pct),
    vram: toNumberOrNull(m.usage_pct) ?? (used !== null && total ? (used / total) * 100 : null),
    temperature: toNumberOrNull(m.temperature_celsius),
    power: toNumberOrNull(m.power_draw_watts),
  }
}

export function buildGpuConsolePayload({
  deployments = [],
  listings = [],
  providers = [],
  orders = [],
  usageRecords = [],
  healthHistory = [],
  range = '24H',
  nowMs = Date.now(),
  warnings = [],
}) {
  const normRange = normalizeConsoleRange(range)
  const cutoffMs = nowMs - RANGE_MS[normRange]
  const inWindow = (ts) => Number.isFinite(ts) && ts >= cutoffMs && ts <= nowMs
  const nonInr = new Set()

  const providerById = new Map()
  for (const p of providers) {
    if (p.archived_at) continue
    providerById.set(p.id, p)
  }

  const deploymentRows = deployments.map((d) => {
    const status = String(d.status || 'unknown').toLowerCase()
    const startMs = Date.parse(d.started_at || d.created_at || '')
    const stopMs = Date.parse(d.stopped_at || '')
    // Runtime end: stop time, now while active, else the last update (terminal rows without stopped_at).
    const endMs = Number.isFinite(stopMs)
      ? stopMs
      : ACTIVE_DEPLOY_STATUSES.has(status)
        ? nowMs
        : Date.parse(d.updated_at || '') || startMs
    return {
      id: d.id,
      name: d.name || d.gpu_model || 'GPU Instance',
      model_name: d.model_name || '—',
      gpu_model: d.gpu_model || '—',
      region: d.region || '—',
      status,
      hourly_rate: toNumberOrNull(d.hourly_rate),
      currency: currencyOf(d.currency),
      started_at: d.started_at || d.created_at || null,
      stopped_at: d.stopped_at || null,
      created_at: d.created_at || null,
      listing_id: d.listing_id || null,
      startMs,
      endMs,
    }
  })
  const overlapMs = (d, start, end) =>
    Number.isFinite(d.startMs) ? Math.max(0, Math.min(end, d.endMs) - Math.max(start, d.startMs)) : 0
  const ranDuring = (d, start, end) => Number.isFinite(d.startMs) && d.startMs <= end && d.endMs >= start

  const activeDeployments = deploymentRows.filter((d) => ACTIVE_DEPLOY_STATUSES.has(d.status))
  const windowDeployments = deploymentRows.filter((d) => ACTIVE_DEPLOY_STATUSES.has(d.status) || ranDuring(d, cutoffMs, nowMs))
  const inrRate = (d) => {
    if (d.hourly_rate === null) return 0
    if (d.currency !== 'INR') {
      nonInr.add(d.currency)
      return 0
    }
    return d.hourly_rate
  }
  const activeHourlySpendInr = activeDeployments.reduce((sum, d) => sum + inrRate(d), 0)

  // 'unavailable' marks a retired listing (removed from the catalogue, kept for deployment history): not capacity.
  const listingRows = listings.filter((l) => String(l.status || '').toLowerCase() !== 'unavailable').map((l) => {
    const prov = l.provider_id ? providerById.get(l.provider_id) : null
    return {
      id: l.id,
      provider_id: l.provider_id || null,
      provider_name: prov?.company_name || prov?.name || 'Unassigned Provider',
      name: l.name || l.gpu_model || 'GPU Node',
      gpu_model: l.gpu_model || l.name || '—',
      vram: l.vram || null,
      architecture: l.architecture || null,
      region: l.region || prov?.region || '—',
      quantity: Math.max(0, Number(l.quantity) || 0),
      hourly_price: toNumberOrNull(l.hourly_price),
      currency: currencyOf(l.currency),
      status: String(l.status || 'available').toLowerCase(),
    }
  })

  const sumQty = (rows) => rows.reduce((sum, l) => sum + l.quantity, 0)
  const totalCapacityGpus = sumQty(listingRows)
  const availableGpus = sumQty(listingRows.filter((l) => l.status === 'available'))
  const maintenanceGpus = sumQty(
    listingRows.filter((l) => l.status === 'maintenance' || l.status === 'paused'),
  )
  // shortcut: one active deployment counts as one occupied GPU (deployments carry no GPU count column yet).
  const occupiedGpus = activeDeployments.length
  const totalForRatio = Math.max(totalCapacityGpus, occupiedGpus)
  const capacityUtilizationPct = totalForRatio > 0 ? roundTo((occupiedGpus / totalForRatio) * 100, 1) : null

  // Billing in the range: orders (not cancelled) plus metered GPU usage not already billed through an order.
  const windowOrders = orders.filter(
    (o) => String(o.status || '').toLowerCase() !== 'cancelled' && inWindow(Date.parse(o.order_date || o.created_at || '')),
  )
  const orderIds = new Set(windowOrders.map((o) => o.id).filter(Boolean))
  const inrAmount = (amount, currency) => {
    const cur = currencyOf(currency)
    if (cur !== 'INR') {
      nonInr.add(cur)
      return 0
    }
    return amount ?? 0
  }
  const unlinkedUsage = usageRecords.filter((u) => {
    const kind = String(u.usage_kind || u.metadata?.kind || '').toLowerCase()
    const isGpu = kind === 'gpu' || kind === 'gpu_runtime' || Boolean(u.gpu_model) || Boolean(u.deployment_id)
    return isGpu && !(u.order_id && orderIds.has(u.order_id)) && inWindow(Date.parse(u.recorded_at || ''))
  })
  const usageCost = (u) => toNumberOrNull(u.billable_amount) ?? toNumberOrNull(u.amount)
  const ordersCostInr = windowOrders.reduce((s, o) => s + inrAmount(toNumberOrNull(o.total_cost), o.currency), 0)
  const usageCostInr = unlinkedUsage.reduce((s, u) => s + inrAmount(usageCost(u), u.currency), 0)

  const ledger = [
    ...windowOrders.map((o) => ({
      id: o.id,
      kind: 'order',
      order_number: o.order_number || String(o.id).slice(0, 8),
      item_name: o.item_name || 'GPU Rental',
      provider_name: o.provider_name || '—',
      duration_minutes: toNumberOrNull(o.duration_minutes),
      total_cost: toNumberOrNull(o.total_cost),
      currency: currencyOf(o.currency),
      status: String(o.status || 'pending').toLowerCase(),
      created_at: o.order_date || o.created_at || null,
    })),
    ...unlinkedUsage.map((u) => {
      const secs = toNumberOrNull(u.duration_seconds)
      return {
        id: u.id,
        kind: 'metered_usage',
        order_number: 'Metered',
        item_name: `${u.gpu_model || 'GPU'} runtime`,
        provider_name: u.metadata?.provider_id || '—',
        duration_minutes: secs !== null ? roundTo(secs / 60, 1) : null,
        total_cost: usageCost(u),
        currency: currencyOf(u.currency),
        status: String(u.billing_status || u.metadata?.billing_status || 'recorded').toLowerCase(),
        created_at: u.recorded_at || null,
      }
    }),
  ].sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0))

  // Hardware telemetry: real (non-mock) gpu_health_history rows in the range.
  const realSnapshots = healthHistory
    .filter((h) => !isMockHealthRow(h))
    .map((h) => ({ tsMs: Date.parse(h.created_at || ''), ...readHealthMetrics(h) }))
    .filter((h) => inWindow(h.tsMs))
  const mockSamples = healthHistory.length - healthHistory.filter((h) => !isMockHealthRow(h)).length
  if (mockSamples > 0) warnings.push(`${mockSamples} mock GPU health sample(s) were excluded from hardware telemetry.`)

  const telemetryPoints = []
  if (realSnapshots.length > 0 || windowDeployments.length > 0) {
    for (const b of buildBuckets(normRange, nowMs)) {
      const snaps = realSnapshots.filter((h) => inBucket(h.tsMs, b))
      const temperature = avgOf(snaps.map((h) => h.temperature))
      // Time-weighted burn rate (₹/hr) of deployments running in this bucket.
      const burn = deploymentRows.reduce((s, d) => s + inrRate(d) * overlapMs(d, b.start, b.end), 0) / (b.end - b.start)
      telemetryPoints.push({
        time: formatBucketLabel(b.end, normRange),
        timestamp: new Date(b.end).toISOString(),
        utilization: avgOf(snaps.map((h) => h.utilization)),
        vram: avgOf(snaps.map((h) => h.vram)),
        temperature,
        power: avgOf(snaps.map((h) => h.power), 0),
        spend: roundTo(burn, 2),
        activeNodes: deploymentRows.filter((d) => ranDuring(d, b.start, b.end)).length,
        samples: snaps.length,
        status: temperature !== null && temperature >= THERMAL_WARNING_C ? 'Thermal Warning' : 'Nominal',
      })
    }
  }

  const nonArchivedProviders = Array.from(providerById.values()).map((p) => {
    const provListings = listingRows.filter((l) => l.provider_id === p.id)
    return {
      id: p.id,
      name: p.company_name || p.name,
      region:
        Array.isArray(p.operating_regions) && p.operating_regions.length > 0
          ? p.operating_regions.join(', ')
          : (p.region || '—'),
      status: String(p.status || 'unknown').toLowerCase(),
      onboarding_status: String(p.onboarding_status || 'draft').toLowerCase(),
      listing_count: provListings.length,
      total_gpus: sumQty(provListings),
    }
  })

  if (nonInr.size > 0) {
    warnings.push(`Amounts in ${[...nonInr].join(', ')} are excluded from ₹ totals (no exchange rate is applied).`)
  }

  const sortedDeployments = [...windowDeployments].sort(
    (a, b) =>
      Number(ACTIVE_DEPLOY_STATUSES.has(b.status)) - Number(ACTIVE_DEPLOY_STATUSES.has(a.status)) ||
      (b.startMs || 0) - (a.startMs || 0),
  )

  return {
    range: normRange,
    generated_at: new Date(nowMs).toISOString(),
    data_source: 'live',
    kpis: {
      total_deployments: windowDeployments.length,
      active_deployments: activeDeployments.length,
      running_deployments: activeDeployments.filter((d) => d.status === 'running').length,
      provisioning_deployments: activeDeployments.filter((d) => d.status === 'provisioning').length,
      total_capacity_gpus: totalCapacityGpus,
      available_gpus: availableGpus,
      occupied_gpus: occupiedGpus,
      maintenance_gpus: maintenanceGpus,
      capacity_utilization_pct: capacityUtilizationPct,
      active_hourly_spend_inr: roundTo(activeHourlySpendInr, 2),
      avg_utilization_pct: avgOf(realSnapshots.map((h) => h.utilization)),
      avg_vram_pct: avgOf(realSnapshots.map((h) => h.vram)),
      avg_temperature_c: avgOf(realSnapshots.map((h) => h.temperature)),
      hardware_samples_count: realSnapshots.length,
      total_rentals: ledger.length,
      active_rentals: windowOrders.filter((o) => String(o.status || '').toLowerCase() === 'running').length,
      total_gpu_cost_inr: roundTo(ordersCostInr + usageCostInr, 2),
      active_providers: nonArchivedProviders.filter((p) => p.status === 'active').length,
      total_providers: nonArchivedProviders.length,
    },
    telemetry_points: telemetryPoints,
    deployments: sortedDeployments.slice(0, 50).map(({ startMs, endMs, ...d }) => d),
    listings: listingRows.slice(0, 50),
    providers: nonArchivedProviders,
    rentals: ledger.slice(0, 50),
    warnings,
  }
}

export function buildLlmConsolePayload({
  requests = [],
  endpoints = [],
  range = '24H',
  nowMs = Date.now(),
  env = process.env,
  warnings = [],
}) {
  const normRange = normalizeConsoleRange(range)
  const cutoffMs = nowMs - RANGE_MS[normRange]
  const nonInr = new Set()

  // Keys present in this API process's environment; live connectivity comes from the LLM Health Engine.
  const isProdEnv = ['production', 'prod'].includes(String(env.INFERXE_ENV || env.APP_ENV || '').trim().toLowerCase())
  const ollamaEnabled =
    !isProdEnv &&
    String(env.INFERENCE_OLLAMA_ENABLED || '').trim().toLowerCase() === 'true' &&
    Boolean(String(env.OLLAMA_BASE_URL || '').trim())
  const configuredProviders = {
    nvidia: isConfiguredApiKey(env.NVIDIA_API_KEY),
    groq: isConfiguredApiKey(env.GROQ_API_KEY),
    openrouter: isConfiguredApiKey(env.OPENROUTER_API_KEY),
    gemini: isConfiguredApiKey(env.GEMINI_API_KEY),
    cerebras: isConfiguredApiKey(env.CEREBRAS_API_KEY),
    ollama: ollamaEnabled,
  }

  const windowRequests = requests
    .map((r) => {
      const currencyCode = currencyOf(r.currency)
      const normStatus = String(r.status || 'unknown').toLowerCase()
      let costVal = toNumberOrNull(r.cost) ?? 0
      if (currencyCode !== 'INR') {
        if (normStatus !== 'not_started') nonInr.add(currencyCode)
        costVal = 0
      }
      return {
        ...r,
        tsMs: Date.parse(r.created_at || ''),
        normProvider: normalizeProviderId(r.provider_name, r.model_name),
        normModel: String(r.model_name || r.requested_model || 'unknown').trim(),
        normStatus,
        inTokens: Math.max(0, Number(r.input_tokens) || 0),
        outTokens: Math.max(0, Number(r.output_tokens) || 0),
        latencyMs: toNumberOrNull(r.latency_ms),
        costVal,
        currencyCode,
      }
    })
    .filter((r) => Number.isFinite(r.tsMs) && r.tsMs >= cutoffMs && r.tsMs <= nowMs)
    .sort((a, b) => b.tsMs - a.tsMs)

  // A not_started request never reached a provider: it counts toward nothing but the raw total.
  const isEffective = (r) => r.normStatus !== 'not_started'
  const isTimed = (r) => r.normStatus === 'success' && r.latencyMs !== null && r.latencyMs > 0

  function stats(rows) {
    const effective = rows.filter(isEffective)
    const ok = effective.filter((r) => r.normStatus === 'success')
    const failed = effective.filter((r) => FAILED_STATUSES.has(r.normStatus))
    const timed = ok.filter(isTimed)
    const latencies = timed.map((r) => r.latencyMs)
    const latSec = latencies.reduce((s, v) => s + v / 1000, 0)
    const inTok = effective.reduce((s, r) => s + r.inTokens, 0)
    const outTok = effective.reduce((s, r) => s + r.outTokens, 0)
    return {
      requests: effective.length,
      success: ok.length,
      failed: failed.length,
      success_rate_pct: effective.length ? roundTo((ok.length / effective.length) * 100, 1) : null,
      failure_rate_pct: effective.length ? roundTo((failed.length / effective.length) * 100, 1) : null,
      avg_latency_ms: latencies.length ? roundTo(latencies.reduce((s, v) => s + v, 0) / latencies.length, 0) : null,
      p95_latency_ms: latencies.length ? roundTo(percentile(latencies, 95), 0) : null,
      throughput_tok_s: latSec > 0 ? roundTo(timed.reduce((s, r) => s + r.outTokens, 0) / latSec, 1) : null,
      input_tokens: inTok,
      output_tokens: outTok,
      total_tokens: inTok + outTok,
      cost: roundTo(effective.reduce((s, r) => s + r.costVal, 0), 4),
    }
  }

  const overall = stats(windowRequests)

  const groupBy = (keyFn) => {
    const map = new Map()
    for (const r of windowRequests) {
      const k = keyFn(r)
      if (!map.has(k)) map.set(k, [])
      map.get(k).push(r)
    }
    return map
  }

  // Providers: every provider with a key here, every provider in the catalogue, and every provider seen in requests.
  const providerIds = new Set()
  for (const [pid, isCfg] of Object.entries(configuredProviders)) if (isCfg) providerIds.add(pid)
  const catalogProviders = new Set()
  for (const ep of endpoints) {
    const pid = normalizeProviderId('', ep.id)
    providerIds.add(pid)
    if (ep.enabled !== false) catalogProviders.add(pid)
  }
  const byProvider = groupBy((r) => r.normProvider)
  for (const pid of byProvider.keys()) providerIds.add(pid)

  const providerPerformance = [...providerIds]
    .map((pid) => {
      const s = stats(byProvider.get(pid) || [])
      return {
        provider_id: pid,
        display_name: formatProviderDisplay(pid),
        configured: Boolean(configuredProviders[pid]),
        in_catalog: catalogProviders.has(pid),
        requests: s.requests,
        success_count: s.success,
        failed_count: s.failed,
        success_rate_pct: s.success_rate_pct,
        avg_latency_ms: s.avg_latency_ms,
        p95_latency_ms: s.p95_latency_ms,
        throughput_tok_s: s.throughput_tok_s,
        input_tokens: s.input_tokens,
        output_tokens: s.output_tokens,
        total_cost: s.cost,
      }
    })
    .sort((a, b) => b.requests - a.requests || Number(b.configured) - Number(a.configured) || a.provider_id.localeCompare(b.provider_id))

  // Models: the llm_model_endpoints catalogue plus any model seen in requests.
  const endpointById = new Map(endpoints.map((ep) => [ep.id, ep]))
  const byModel = groupBy((r) => r.normModel)
  const modelIds = new Set([...endpointById.keys(), ...byModel.keys()])
  const models = [...modelIds]
    .map((id) => {
      const ep = endpointById.get(id)
      const rows = byModel.get(id) || []
      const s = stats(rows)
      const provider = ep ? normalizeProviderId('', id) : rows[0]?.normProvider || normalizeProviderId('', id)
      return {
        id,
        model: ep?.model || id,
        provider,
        in_catalog: Boolean(ep),
        enabled: ep ? ep.enabled !== false : null,
        is_free: ep ? Boolean(ep.is_free) : null,
        input_usd_per_1m: ep ? toNumberOrNull(ep.input_usd_per_1m) : null,
        output_usd_per_1m: ep ? toNumberOrNull(ep.output_usd_per_1m) : null,
        commission_pct: ep ? toNumberOrNull(ep.commission_pct) : null,
        source_url: ep && typeof ep.source_url === 'string' && ep.source_url.trim() ? ep.source_url.trim() : null,
        updated_at: ep && typeof ep.updated_at === 'string' && ep.updated_at.trim() ? ep.updated_at.trim() : null,
        tags: Array.isArray(ep?.tags) ? ep.tags : [],
        requests: s.requests,
        success_rate_pct: s.success_rate_pct,
        avg_latency_ms: s.avg_latency_ms,
        total_tokens: s.total_tokens,
        total_cost: s.cost,
      }
    })
    .sort((a, b) => b.requests - a.requests || Number(b.enabled === true) - Number(a.enabled === true) || a.id.localeCompare(b.id))

  const telemetryPoints = []
  if (windowRequests.length > 0) {
    for (const b of buildBuckets(normRange, nowMs)) {
      const s = stats(windowRequests.filter((r) => inBucket(r.tsMs, b)))
      telemetryPoints.push({
        time: formatBucketLabel(b.end, normRange),
        timestamp: new Date(b.end).toISOString(),
        requests: s.requests,
        input_tokens: s.input_tokens,
        output_tokens: s.output_tokens,
        total_tokens: s.total_tokens,
        avg_latency_ms: s.avg_latency_ms,
        throughput_tok_s: s.throughput_tok_s,
        success_rate_pct: s.success_rate_pct,
        cost: s.cost,
      })
    }
  }

  if (nonInr.size > 0) {
    warnings.push(`Inference costs in ${[...nonInr].join(', ')} are excluded from ₹ totals (no exchange rate is applied).`)
  }

  return {
    range: normRange,
    generated_at: new Date(nowMs).toISOString(),
    data_source: 'live',
    kpis: {
      active_models: models.filter((m) => m.enabled === true).length,
      catalog_models: endpoints.length,
      total_models: models.length,
      total_requests: overall.requests,
      raw_requests: windowRequests.length,
      success_requests: overall.success,
      failed_requests: overall.failed,
      success_rate_pct: overall.success_rate_pct,
      failure_rate_pct: overall.failure_rate_pct,
      total_input_tokens: overall.input_tokens,
      total_output_tokens: overall.output_tokens,
      total_tokens: overall.total_tokens,
      avg_latency_ms: overall.avg_latency_ms,
      p95_latency_ms: overall.p95_latency_ms,
      avg_throughput_tok_s: overall.throughput_tok_s,
      total_llm_cost: overall.cost,
    },
    telemetry_points: telemetryPoints,
    providers: providerPerformance,
    models,
    recent_requests: windowRequests.slice(0, 50).map((r) => ({
      id: r.id,
      model_name: r.normModel,
      provider_name: r.normProvider,
      status: r.normStatus,
      input_tokens: r.inTokens,
      output_tokens: r.outTokens,
      latency_ms: r.latencyMs,
      cost: roundTo(toNumberOrNull(r.cost), 4),
      currency: r.currencyCode,
      error_message: r.error_message || null,
      created_at: r.created_at || null,
    })),
    warnings,
  }
}

export async function handleAdminConsoleApi(req, res, path, { supabase, queryString = '' }) {
  if ((req.method || 'GET').toUpperCase() !== 'GET') {
    return sendJson(res, 405, { ok: false, error: 'Method not allowed.' })
  }

  const params = new URLSearchParams(queryString)
  const range = normalizeConsoleRange(params.get('range'))
  const nowMs = Date.now()
  const cutoffIso = new Date(nowMs - RANGE_MS[range]).toISOString()
  const warnings = []

  if (path === '/api/admin/data/console/gpu') {
    const L = ROW_LIMITS
    const [deployments, listings, providers, orders, usageRecords, healthHistory] = await Promise.all([
      // Deployments are not range-filtered here: active ones may have started before the range.
      safeSelect(
        () => supabase.from('deployments').select(GPU_DEPLOYMENTS_SELECT).order('created_at', { ascending: false }).limit(L.deployments),
        { warnings, label: 'GPU deployments', limit: L.deployments },
      ),
      safeSelect(
        () => supabase.from('gpu_listings').select(GPU_LISTINGS_SELECT).order('updated_at', { ascending: false }).limit(L.listings),
        { warnings, label: 'GPU listings', limit: L.listings },
      ),
      safeSelect(
        () => supabase.from('gpu_providers').select(GPU_PROVIDERS_SELECT).order('created_at', { ascending: false }).limit(L.providers),
        {
          warnings,
          label: 'GPU providers',
          limit: L.providers,
          fallbackQueryFn: () =>
            supabase.from('gpu_providers').select('id, name, status, region, updated_at').order('created_at', { ascending: false }).limit(L.providers),
        },
      ),
      safeSelect(
        () => supabase.from('orders').select(ORDERS_SELECT).gte('order_date', cutoffIso).order('order_date', { ascending: false }).limit(L.orders),
        { warnings, label: 'GPU rental orders', limit: L.orders },
      ),
      safeSelect(
        () => supabase.from('usage_records').select(USAGE_EXTENDED_SELECT).gte('recorded_at', cutoffIso).order('recorded_at', { ascending: false }).limit(L.usage),
        {
          warnings,
          label: 'GPU usage records',
          limit: L.usage,
          fallbackQueryFn: () =>
            supabase.from('usage_records').select(USAGE_BASE_SELECT).gte('recorded_at', cutoffIso).order('recorded_at', { ascending: false }).limit(L.usage),
        },
      ),
      safeSelect(
        () => supabase.from('gpu_health_history').select(GPU_HEALTH_HISTORY_SELECT).gte('created_at', cutoffIso).order('created_at', { ascending: false }).limit(L.health),
        { warnings, label: 'GPU health history', limit: L.health },
      ),
    ])

    return sendJson(res, 200, {
      ok: true,
      ...buildGpuConsolePayload({ deployments, listings, providers, orders, usageRecords, healthHistory, range, nowMs, warnings }),
    })
  }

  if (path === '/api/admin/data/console/llm') {
    const L = ROW_LIMITS
    const [requests, endpoints] = await Promise.all([
      safeSelect(
        () => supabase.from('inference_requests').select(INFERENCE_EXTENDED_SELECT).gte('created_at', cutoffIso).order('created_at', { ascending: false }).limit(L.requests),
        {
          warnings,
          label: 'Inference requests',
          limit: L.requests,
          fallbackQueryFn: () =>
            supabase.from('inference_requests').select(INFERENCE_BASE_SELECT).gte('created_at', cutoffIso).order('created_at', { ascending: false }).limit(L.requests),
        },
      ),
      // `*`: the catalogue's optional columns (tags, is_free) differ between environments (see migrations 020, 026).
      safeSelect(
        () => supabase.from('llm_model_endpoints').select('*').order('id', { ascending: true }).limit(L.endpoints),
        { warnings, label: 'LLM model endpoints', limit: L.endpoints },
      ),
    ])

    return sendJson(res, 200, {
      ok: true,
      ...buildLlmConsolePayload({ requests, endpoints, range, nowMs, warnings }),
    })
  }

  return sendJson(res, 404, { ok: false, error: 'Console API endpoint not found.' })
}
