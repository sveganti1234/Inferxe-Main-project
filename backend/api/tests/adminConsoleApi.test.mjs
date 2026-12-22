import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  buildGpuConsolePayload,
  buildLlmConsolePayload,
  handleAdminConsoleApi,
} from '../adminConsoleApi.js'
import { createSupabaseApiMiddleware } from '../supabaseApi.js'
import { createAdminToken } from '../../auth/adminAuth.js'

const TEST_SECRET = 'test-secret-key-at-least-32-characters-long'

function createMockReq({ method = 'GET', url = '/', headers = {} }) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.socket = { remoteAddress: '127.0.0.1' }
  return req
}

function createMockRes() {
  const headers = {}
  return {
    statusCode: 200,
    headers,
    body: '',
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

function createMockSupabase(tableData = {}) {
  return {
    from(table) {
      const state = { filters: [] }
      const q = {
        select() { return q },
        order() { return q },
        limit() { return q },
        gte(col, val) {
          state.filters.push({ col, val, op: 'gte' })
          return q
        },
        eq(col, val) {
          state.filters.push({ col, val })
          return q
        },
        async maybeSingle() {
          const rows = Array.isArray(tableData[table]) ? tableData[table] : []
          const match = rows.find((r) => state.filters.every((f) => r[f.col] === f.val)) || null
          return { data: match, error: null }
        },
        then(resolve, reject) {
          const entry = tableData[table]
          if (entry && entry.error) {
            return Promise.resolve({ data: null, error: entry.error }).then(resolve, reject)
          }
          const rows = Array.isArray(entry) ? entry : []
          const filtered = rows.filter((r) =>
            state.filters.every((f) => (f.op === 'gte' ? String(r[f.col] || '') >= f.val : r[f.col] === f.val)),
          )
          return Promise.resolve({ data: filtered, error: null }).then(resolve, reject)
        },
      }
      return q
    },
  }
}

test('buildGpuConsolePayload computes real capacity, excludes mock hardware snapshots, and avoids double-counting linked order costs', () => {
  const nowMs = Date.parse('2026-12-17T10:00:00Z')
  const payload = buildGpuConsolePayload({
    range: '24H',
    nowMs,
    deployments: [
      {
        id: 'dep-1',
        name: 'vllm-h100',
        model_name: 'Llama 3.1 70B',
        gpu_model: 'NVIDIA H100',
        region: 'Mumbai NM1',
        status: 'running',
        hourly_rate: 250,
        currency: 'INR',
        created_at: '2026-12-17T08:00:00Z',
        started_at: '2026-12-17T08:00:00Z',
      },
      {
        id: 'dep-2',
        name: 'qwen-node',
        model_name: 'Qwen 32B',
        gpu_model: 'NVIDIA A100',
        region: 'Chennai',
        status: 'stopped',
        hourly_rate: 150,
        currency: 'INR',
        created_at: '2026-12-17T06:00:00Z',
        started_at: '2026-12-17T06:00:00Z',
        stopped_at: '2026-12-17T07:00:00Z',
      },
    ],
    listings: [
      { id: 'l-1', provider_id: 'p-1', name: 'H100 Pool', gpu_model: 'NVIDIA H100', region: 'Mumbai NM1', quantity: 4, hourly_price: 250, status: 'available' },
      { id: 'l-2', provider_id: 'p-1', name: 'A100 Maint', gpu_model: 'NVIDIA A100', region: 'Chennai', quantity: 2, hourly_price: 150, status: 'maintenance' },
    ],
    providers: [
      { id: 'p-1', company_name: 'Yotta NM1', region: 'Mumbai NM1', status: 'active', onboarding_status: 'approved', archived_at: null },
      { id: 'p-arch', company_name: 'Old Co', region: 'Delhi', status: 'inactive', onboarding_status: 'approved', archived_at: '2026-12-15T00:00:00Z' },
    ],
    orders: [
      { id: 'ord-1', order_number: 'ORD-101', item_name: 'H100 x1', provider_name: 'Yotta NM1', total_cost: 500, status: 'running', created_at: '2026-12-17T08:00:00Z' },
      { id: 'ord-cancelled', order_number: 'ORD-102', item_name: 'Cancelled', total_cost: 999, status: 'cancelled', created_at: '2026-12-17T08:00:00Z' },
    ],
    usageRecords: [
      // Linked to ord-1 -> must NOT be double counted
      { id: 'u-1', order_id: 'ord-1', deployment_id: 'dep-1', usage_kind: 'gpu_runtime', billable_amount: 500, recorded_at: '2026-12-17T09:00:00Z' },
      // Unlinked GPU usage -> adds cleanly
      { id: 'u-2', order_id: null, deployment_id: 'dep-2', usage_kind: 'gpu_runtime', billable_amount: 150, recorded_at: '2026-12-17T07:00:00Z' },
      // Outside the 24H range -> excluded
      { id: 'u-old', order_id: null, deployment_id: 'dep-2', usage_kind: 'gpu_runtime', billable_amount: 999, recorded_at: '2026-12-10T07:00:00Z' },
    ],
    healthHistory: [
      // Mock collector row (gpu_health_history schema, migration 010) MUST be ignored
      { id: 'h-mock', gpu_id: 'sample-gpu-101', vendor: 'NVIDIA (Mock)', model: 'NVIDIA L40S (Mock)', metrics: { gpu_utilization_pct: 99, usage_pct: 99, temperature_celsius: 99 }, created_at: '2026-12-17T09:30:00Z' },
      // Real hardware row; power not reported by this collector -> stays null
      { id: 'h-live', gpu_id: 'gpu-0', vendor: 'NVIDIA', model: 'H100', metrics: { gpu_utilization_pct: 64, usage_pct: 52, temperature_celsius: 61 }, created_at: '2026-12-17T09:30:00Z' },
    ],
  })

  assert.equal(payload.kpis.total_deployments, 2)
  assert.equal(payload.kpis.active_deployments, 1)
  assert.equal(payload.kpis.available_gpus, 4)
  assert.equal(payload.kpis.maintenance_gpus, 2)
  assert.equal(payload.kpis.occupied_gpus, 1)
  assert.equal(payload.kpis.total_capacity_gpus, 6)
  assert.equal(payload.kpis.active_hourly_spend_inr, 250)
  assert.equal(payload.kpis.total_gpu_cost_inr, 650)
  assert.equal(payload.kpis.avg_utilization_pct, 64)
  assert.equal(payload.kpis.avg_vram_pct, 52)
  assert.equal(payload.kpis.avg_temperature_c, 61)
  assert.equal(payload.providers.length, 1)
  assert.equal(payload.rentals.length, 2) // ord-1 + unlinked metered usage u-2
  assert.ok(payload.rentals.some((r) => r.kind === 'metered_usage' && r.total_cost === 150))
  assert.ok(payload.warnings.some((w) => w.includes('mock GPU health')))
  assert.ok(payload.telemetry_points.length > 0)
  // Buckets without hardware samples carry null, never a fabricated 0; power was never reported.
  assert.ok(payload.telemetry_points.some((p) => p.utilization === null && p.temperature === null))
  assert.ok(payload.telemetry_points.every((p) => p.power === null))
  const sampled = payload.telemetry_points.find((p) => p.samples === 1)
  assert.equal(sampled.utilization, 64)
  // Burn rate: dep-2 (₹150/h) ran 06:00-07:00, i.e. the whole 05:00-06:00 → 06:00-07:00 hour bucket.
  assert.ok(payload.telemetry_points.some((p) => p.spend === 150))
})

test('buildGpuConsolePayload excludes non-INR amounts from ₹ totals and says so', () => {
  const nowMs = Date.parse('2026-12-17T10:00:00Z')
  const payload = buildGpuConsolePayload({
    range: '24H',
    nowMs,
    deployments: [
      { id: 'd-usd', status: 'running', hourly_rate: 2.5, currency: 'USD', started_at: '2026-12-17T09:00:00Z' },
      { id: 'd-inr', status: 'running', hourly_rate: 100, currency: 'INR', started_at: '2026-12-17T09:00:00Z' },
    ],
  })
  assert.equal(payload.kpis.active_hourly_spend_inr, 100)
  assert.ok(payload.warnings.some((w) => w.includes('USD')))
})

test('buildGpuConsolePayload leaves retired (unavailable) listings out of capacity and the listing table', () => {
  const payload = buildGpuConsolePayload({
    range: '24H',
    listings: [
      { id: 'l-live', status: 'available', quantity: 4 },
      { id: 'l-paused', status: 'paused', quantity: 2 },
      { id: 'l-retired', status: 'unavailable', quantity: 8 },
    ],
  })
  assert.equal(payload.kpis.total_capacity_gpus, 6)
  assert.equal(payload.kpis.available_gpus, 4)
  assert.equal(payload.kpis.maintenance_gpus, 2)
  assert.deepEqual(payload.listings.map((l) => l.id).sort(), ['l-live', 'l-paused'])
})

test('buildGpuConsolePayload returns null hardware metrics and empty telemetry points when no live data exists', () => {
  const payload = buildGpuConsolePayload({ range: '6H' })
  assert.equal(payload.kpis.avg_utilization_pct, null)
  assert.equal(payload.kpis.avg_vram_pct, null)
  assert.equal(payload.kpis.avg_temperature_c, null)
  assert.equal(payload.kpis.capacity_utilization_pct, null)
  assert.deepEqual(payload.telemetry_points, [])
})

test('buildLlmConsolePayload aggregates tokens, latency, throughput, and costs for configured and active providers', () => {
  const nowMs = Date.parse('2026-12-17T10:00:00Z')
  const payload = buildLlmConsolePayload({
    range: '24H',
    nowMs,
    env: {
      NVIDIA_API_KEY: 'nvapi-live-configured-key',
      GROQ_API_KEY: 'your-key-here', // placeholder must be ignored!
    },
    endpoints: [
      { id: 'nvidia/llama-3.1-8b', model: 'llama-3.1-8b', input_usd_per_1m: 0.05, output_usd_per_1m: 0.08, enabled: true, tags: ['fast'] },
    ],
    requests: [
      {
        id: 'r1',
        model_name: 'nvidia/llama-3.1-8b',
        provider_name: 'nvidia',
        input_tokens: 1200,
        output_tokens: 400,
        latency_ms: 800,
        status: 'success',
        cost: 1.25,
        created_at: '2026-12-17T09:00:00Z',
      },
      {
        id: 'r2',
        model_name: 'groq/openai/gpt-oss-20b',
        provider_name: 'groq',
        input_tokens: 500,
        output_tokens: 0,
        latency_ms: 1200,
        status: 'failed',
        error_message: 'rate limited',
        cost: 0,
        created_at: '2026-12-17T09:15:00Z',
      },
    ],
  })

  assert.equal(payload.kpis.total_requests, 2)
  assert.equal(payload.kpis.success_requests, 1)
  assert.equal(payload.kpis.failed_requests, 1)
  assert.equal(payload.kpis.success_rate_pct, 50)
  assert.equal(payload.kpis.failure_rate_pct, 50)
  assert.equal(payload.kpis.total_input_tokens, 1700)
  assert.equal(payload.kpis.total_output_tokens, 400)
  assert.equal(payload.kpis.total_tokens, 2100)
  assert.equal(payload.kpis.avg_latency_ms, 800)
  assert.equal(payload.kpis.avg_throughput_tok_s, 500) // 400 out tokens / 0.8s
  assert.equal(payload.kpis.total_llm_cost, 1.25)

  const nvidiaProvider = payload.providers.find((p) => p.provider_id === 'nvidia')
  assert.ok(nvidiaProvider)
  assert.equal(nvidiaProvider.configured, true)
  assert.equal(nvidiaProvider.requests, 1)

  const groqProvider = payload.providers.find((p) => p.provider_id === 'groq')
  assert.ok(groqProvider)
  assert.equal(groqProvider.configured, false) // placeholder key ignored
})

test('buildLlmConsolePayload honours the range, keeps empty buckets null, and excludes unconfigured providers with no traffic', () => {
  const nowMs = Date.parse('2026-12-17T10:00:00Z')
  const payload = buildLlmConsolePayload({
    range: '6H',
    nowMs,
    env: {},
    // Catalogue row without the optional tags / is_free columns (as in inferxe_Development)
    endpoints: [{ id: 'groq/openai/gpt-oss-20b', model: 'openai/gpt-oss-20b', input_usd_per_1m: 0.17, output_usd_per_1m: 0.36, enabled: true }],
    requests: [
      { id: 'in', model_name: 'groq/openai/gpt-oss-20b', provider_name: 'groq', input_tokens: 10, output_tokens: 20, latency_ms: 1000, status: 'success', cost: 0.5, created_at: '2026-12-17T09:00:00Z' },
      { id: 'old', model_name: 'groq/openai/gpt-oss-20b', provider_name: 'groq', input_tokens: 999, output_tokens: 999, latency_ms: 10, status: 'success', cost: 99, created_at: '2026-12-16T09:00:00Z' },
    ],
  })
  assert.equal(payload.kpis.total_requests, 1)
  assert.equal(payload.kpis.total_tokens, 30)
  assert.equal(payload.recent_requests.length, 1)
  assert.equal(payload.recent_requests[0].id, 'in')
  const empty = payload.telemetry_points.filter((p) => p.requests === 0)
  assert.ok(empty.length > 0)
  assert.ok(empty.every((p) => p.avg_latency_ms === null && p.success_rate_pct === null && p.throughput_tok_s === null))
  assert.equal(payload.models.find((m) => m.id === 'groq/openai/gpt-oss-20b').in_catalog, true)
  assert.equal(payload.providers.some((p) => p.provider_id === 'anthropic'), false)
})

test('handleAdminConsoleApi handles missing optional tables cleanly and middleware enforces RBAC', async () => {
  process.env.ADMIN_SESSION_SECRET = TEST_SECRET
  const mockDb = createMockSupabase({
    deployments: [],
    gpu_listings: [],
    gpu_providers: [],
    orders: [],
    usage_records: { error: { code: 'PGRST205', message: 'table missing' } },
    gpu_health_history: { error: { code: 'PGRST205', message: 'table missing' } },
    admin_users: [
      { id: 'adm-1', email: 'admin@inferxe.com', role: 'admin', is_active: true, session_version: 1 },
    ],
    admin_sessions: [
      { id: 'sid-1', admin_user_id: 'adm-1', session_version: 1, revoked_at: null, expires_at: new Date(Date.now() + 60_000).toISOString() },
    ],
    admin_role_permissions: [],
  })

  // Direct handler gracefully handles missing PGRST205 tables
  const resDirect = createMockRes()
  await handleAdminConsoleApi(
    createMockReq({ method: 'GET', url: '/api/admin/data/console/gpu?range=7D' }),
    resDirect,
    '/api/admin/data/console/gpu',
    { supabase: mockDb, queryString: 'range=7D' },
  )
  assert.equal(resDirect.statusCode, 200)
  assert.equal(resDirect.json().ok, true)
  assert.ok(resDirect.json().warnings.length >= 2)

  // Unauthenticated middleware request rejected with 401
  const mw = createSupabaseApiMiddleware({ supabase: mockDb })
  const unauthRes = createMockRes()
  await mw(createMockReq({ method: 'GET', url: '/api/admin/data/console/llm?range=24H' }), unauthRes, () => {})
  assert.equal(unauthRes.statusCode, 401)

  // Authenticated admin with valid JWT succeeds (200)
  const token = createAdminToken(
    { sub: 'adm-1', sid: 'sid-1', sv: 1, email: 'admin@inferxe.com', role: 'admin', exp: Math.floor(Date.now() / 1000) + 300 },
    TEST_SECRET,
  )
  const authRes = createMockRes()
  await mw(
    createMockReq({
      method: 'GET',
      url: '/api/admin/data/console/llm?range=24H',
      headers: { authorization: `Bearer ${token}` },
    }),
    authRes,
    () => {},
  )
  assert.equal(authRes.statusCode, 200)
  assert.equal(authRes.json().ok, true)
})

test('buildLlmConsolePayload excludes not_started requests from token and cost totals while preserving failed request billing', () => {
  const nowMs = Date.parse('2026-12-17T10:00:00Z')
  const payload = buildLlmConsolePayload({
    range: '24H',
    nowMs,
    requests: [
      {
        id: 'ok-1',
        model_name: 'groq/openai/gpt-oss-20b',
        provider_name: 'groq',
        input_tokens: 100,
        output_tokens: 50,
        latency_ms: 500,
        status: 'success',
        cost: 0.4,
        currency: 'INR',
        created_at: '2026-12-17T09:00:00Z',
      },
      {
        id: 'fail-billed',
        model_name: 'groq/openai/gpt-oss-20b',
        provider_name: 'groq',
        input_tokens: 80,
        output_tokens: 20,
        latency_ms: 400,
        status: 'failed',
        cost: 0.15,
        currency: 'INR',
        created_at: '2026-12-17T09:05:00Z',
      },
      {
        id: 'not-started-1',
        model_name: 'groq/openai/gpt-oss-20b',
        provider_name: 'groq',
        input_tokens: 999,
        output_tokens: 999,
        latency_ms: 10,
        status: 'not_started',
        cost: 99.5,
        currency: 'USD',
        created_at: '2026-12-17T09:10:00Z',
      },
    ],
  })

  assert.equal(payload.kpis.raw_requests, 3)
  assert.equal(payload.kpis.total_requests, 2)
  assert.equal(payload.kpis.total_input_tokens, 180)
  assert.equal(payload.kpis.total_output_tokens, 70)
  assert.equal(payload.kpis.total_tokens, 250)
  assert.equal(payload.kpis.total_llm_cost, 0.55)
  assert.equal(payload.warnings.some((w) => w.includes('USD')), false)
})

test('handleAdminConsoleApi filters GPU orders using order_date consistently with buildGpuConsolePayload', async () => {
  const recentOrderDate = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  const staleOrderDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
  const mockDb = createMockSupabase({
    deployments: [],
    gpu_listings: [],
    gpu_providers: [],
    orders: [
      {
        id: 'ord-in-window',
        order_number: 'ORD-IN',
        item_name: 'H100',
        provider_name: 'Yotta',
        order_date: recentOrderDate,
        created_at: staleOrderDate,
        total_cost: 300,
        currency: 'INR',
        status: 'running',
      },
      {
        id: 'ord-out-window',
        order_number: 'ORD-OUT',
        item_name: 'H100',
        provider_name: 'Yotta',
        order_date: staleOrderDate,
        created_at: recentOrderDate,
        total_cost: 999,
        currency: 'INR',
        status: 'completed',
      },
    ],
    usage_records: [],
    gpu_health_history: [],
  })

  const res = createMockRes()
  await handleAdminConsoleApi(
    createMockReq({ method: 'GET', url: '/api/admin/data/console/gpu?range=24H' }),
    res,
    '/api/admin/data/console/gpu',
    { supabase: mockDb, queryString: 'range=24H' },
  )

  assert.equal(res.statusCode, 200)
  const json = res.json()
  assert.equal(json.kpis.total_rentals, 1)
  assert.equal(json.kpis.total_gpu_cost_inr, 300)
  assert.equal(json.rentals[0].id, 'ord-in-window')
})

test('handleAdminConsoleApi falls back cleanly when gpu_providers lacks onboarding/archival columns', async () => {
  let providerSelectCalls = 0
  const fallbackDb = {
    from(table) {
      let selectClause = ''
      const q = {
        select(cols) {
          selectClause = cols
          return q
        },
        order() { return q },
        limit() { return q },
        gte() { return q },
        then(resolve, reject) {
          if (table === 'gpu_providers') {
            providerSelectCalls += 1
            if (selectClause.includes('onboarding_status')) {
              return Promise.resolve({ data: null, error: { code: 'PGRST204', message: 'column onboarding_status does not exist' } }).then(resolve, reject)
            }
            return Promise.resolve({
              data: [{ id: 'p-base', name: 'Base Datacenter', status: 'active', region: 'Mumbai', updated_at: '2026-12-17T08:00:00Z' }],
              error: null,
            }).then(resolve, reject)
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject)
        },
      }
      return q
    },
  }

  const res = createMockRes()
  await handleAdminConsoleApi(
    createMockReq({ method: 'GET', url: '/api/admin/data/console/gpu?range=24H' }),
    res,
    '/api/admin/data/console/gpu',
    { supabase: fallbackDb, queryString: 'range=24H' },
  )

  assert.equal(res.statusCode, 200)
  const json = res.json()
  assert.equal(providerSelectCalls, 2)
  assert.equal(json.providers.length, 1)
  assert.equal(json.providers[0].name, 'Base Datacenter')
})

test('buildLlmConsolePayload returns commission_pct, source_url, and updated_at safely without inventing defaults', () => {
  const nowMs = Date.parse('2026-12-17T10:00:00Z')
  const payload = buildLlmConsolePayload({
    range: '24H',
    nowMs,
    env: {},
    endpoints: [
      {
        id: 'openrouter/meta/llama-3.3-70b',
        model: 'meta/llama-3.3-70b',
        input_usd_per_1m: 0.59,
        output_usd_per_1m: 0.79,
        commission_pct: 12.5,
        source_url: '  https://openrouter.ai/models/meta/llama-3.3-70b  ',
        updated_at: ' 2026-12-16T18:30:00Z ',
        enabled: true,
      },
      {
        id: 'groq/openai/gpt-oss-20b',
        model: 'openai/gpt-oss-20b',
        input_usd_per_1m: 0.17,
        output_usd_per_1m: 0.36,
        commission_pct: null,
        source_url: '   ',
        updated_at: '',
        enabled: true,
      },
      {
        id: 'cerebras/llama-3.1-8b',
        model: 'llama-3.1-8b',
        input_usd_per_1m: 0.1,
        output_usd_per_1m: 0.1,
        enabled: true,
      },
    ],
    requests: [],
  })

  const full = payload.models.find((m) => m.id === 'openrouter/meta/llama-3.3-70b')
  assert.equal(full.commission_pct, 12.5)
  assert.equal(full.source_url, 'https://openrouter.ai/models/meta/llama-3.3-70b')
  assert.equal(full.updated_at, '2026-12-16T18:30:00Z')
  assert.equal(full.input_usd_per_1m, 0.59)
  assert.equal(full.output_usd_per_1m, 0.79)

  const blank = payload.models.find((m) => m.id === 'groq/openai/gpt-oss-20b')
  assert.equal(blank.commission_pct, null)
  assert.equal(blank.source_url, null)
  assert.equal(blank.updated_at, null)

  const missing = payload.models.find((m) => m.id === 'cerebras/llama-3.1-8b')
  assert.equal(missing.commission_pct, null)
  assert.equal(missing.source_url, null)
  assert.equal(missing.updated_at, null)
})

test('buildLlmConsolePayload filters requests accurately across 24H, 7D, and 30D ranges', () => {
  const nowMs = Date.parse('2026-12-21T10:00:00Z')
  const requests = [
    {
      id: 'r-2h',
      model_name: 'groq/openai/gpt-oss-20b',
      provider_name: 'groq',
      input_tokens: 100,
      output_tokens: 50,
      latency_ms: 200,
      status: 'success',
      cost: 0.1,
      created_at: '2026-12-21T08:00:00Z',
    },
    {
      id: 'r-4d',
      model_name: 'groq/openai/gpt-oss-20b',
      provider_name: 'groq',
      input_tokens: 400,
      output_tokens: 200,
      latency_ms: 300,
      status: 'success',
      cost: 0.4,
      created_at: '2026-12-17T10:00:00Z',
    },
    {
      id: 'r-20d',
      model_name: 'groq/openai/gpt-oss-20b',
      provider_name: 'groq',
      input_tokens: 1000,
      output_tokens: 500,
      latency_ms: 400,
      status: 'success',
      cost: 1.0,
      created_at: '2026-12-01T10:00:00Z',
    },
    {
      id: 'r-45d',
      model_name: 'groq/openai/gpt-oss-20b',
      provider_name: 'groq',
      input_tokens: 9999,
      output_tokens: 9999,
      latency_ms: 500,
      status: 'success',
      cost: 9.9,
      created_at: '2026-11-06T10:00:00Z',
    },
  ]

  const p24 = buildLlmConsolePayload({ range: '24H', nowMs, env: {}, endpoints: [], requests })
  assert.equal(p24.range, '24H')
  assert.equal(p24.kpis.total_requests, 1)
  assert.equal(p24.kpis.total_tokens, 150)

  const p7 = buildLlmConsolePayload({ range: '7D', nowMs, env: {}, endpoints: [], requests })
  assert.equal(p7.range, '7D')
  assert.equal(p7.kpis.total_requests, 2)
  assert.equal(p7.kpis.total_tokens, 750)

  const p30 = buildLlmConsolePayload({ range: '30D', nowMs, env: {}, endpoints: [], requests })
  assert.equal(p30.range, '30D')
  assert.equal(p30.kpis.total_requests, 3)
  assert.equal(p30.kpis.total_tokens, 2250)
})
