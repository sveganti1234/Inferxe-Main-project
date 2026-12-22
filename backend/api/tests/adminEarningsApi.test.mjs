/** Earnings sums, the 12% fee split and the settlement rules. No network: Supabase is a small in-memory fake. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { buildEarnings, handleAdminEarningsApi, splitFee } from '../adminEarningsApi.js'

const P1 = '11111111-1111-4111-8111-111111111111'
const SOURCES = {
  providers: [{ id: P1, name: 'Yotta' }],
  listings: [{ id: 'L1', provider_id: P1 }],
  deployments: [{ id: 'D1', listing_id: 'L1' }, { id: 'D2', listing_id: null }],
  usage: [
    { deployment_id: 'D1', gpu_model: 'L4', billing_status: 'billed', billable_amount: 41, billable_seconds: 3600, duration_seconds: 42, recorded_at: '2026-11-03T10:00:00Z' },
    { deployment_id: 'D1', gpu_model: 'L4', billing_status: 'billed', billable_amount: 59, billable_seconds: 3600, duration_seconds: 3500, recorded_at: '2026-11-20T10:00:00Z' },
    { deployment_id: 'D1', gpu_model: 'L4', billing_status: 'pending_reconciliation', billable_amount: 41, duration_seconds: 10, recorded_at: '2026-11-21T10:00:00Z' },
    { deployment_id: 'D1', gpu_model: 'L4', billing_status: 'waived', billable_amount: 999, duration_seconds: 10, recorded_at: '2026-11-22T10:00:00Z' },
    { deployment_id: 'D2', gpu_model: 'L4', billing_status: 'billed', billable_amount: 10, billable_seconds: 3600, duration_seconds: 5, recorded_at: '2026-11-22T10:00:00Z' },
  ],
}

test('GPU earnings count billed usage once, keep awaiting usage apart, drop waived rows and group unlinked usage', () => {
  const { gpu } = buildEarnings({ ...SOURCES, env: {} })
  const yotta = gpu.find((r) => r.provider_id === P1)
  assert.deepEqual([yotta.gross, yotta.awaiting, yotta.runs, yotta.billed_seconds, yotta.run_seconds], [100, 41, 3, 7200, 3552])
  const unattributed = gpu.find((r) => r.provider_id === null)
  assert.deepEqual([unattributed.provider_name, unattributed.gross], [null, 10])
})

test('LLM margin follows the per-model commission, else the global one; failed requests are counted apart', () => {
  const { llm } = buildEarnings({
    requests: [
      { model_name: 'groq/a', provider_name: 'groq', status: 'success', cost: 115, latency_ms: 800, input_tokens: 10, output_tokens: 5, created_at: '2026-12-01T00:00:00Z' },
      { model_name: 'groq/a', provider_name: 'groq', status: 'failed', cost: 0, latency_ms: 200, created_at: '2026-12-01T00:00:01Z' },
      { model_name: 'gemini/b', provider_name: 'gemini', status: 'success', cost: 110, latency_ms: 1000, created_at: '2026-12-02T00:00:00Z' },
    ],
    endpoints: [{ id: 'gemini/b', commission_pct: 10 }],
    env: {},
  })
  const a = llm.find((r) => r.model === 'groq/a')
  assert.deepEqual([a.requests, a.failed, a.exec_ms, a.revenue, a.margin], [1, 1, 1000, 115, 15])
  assert.equal(llm.find((r) => r.model === 'gemini/b').margin, 10)
})

test('the 12% fee and the net always add up to the gross, to the paisa', () => {
  assert.deepEqual(splitFee(100), { gross: 100, platform_fee: 12, net: 88 })
  for (const gross of [0.01, 0.13, 41, 12.33, 99999.99]) {
    const s = splitFee(gross)
    assert.equal(Math.round(s.platform_fee * 100) + Math.round(s.net * 100), Math.round(gross * 100))
  }
})

function fakeSupabase(tables) {
  const calls = []
  const from = (table) => {
    const filters = []
    let op = 'select'
    let patch = null
    const q = {
      select: () => q, order: () => q, limit: () => q, gte: () => q, lt: () => q, single: () => q,
      eq: (col, val) => (filters.push([col, val]), q),
      in: (col, vals) => (filters.push([col, vals]), q),
      insert: (row) => ((op = 'insert'), (patch = row), q),
      update: (row) => ((op = 'update'), (patch = row), q),
      then(resolve) {
        calls.push({ table, op, patch })
        const rows = (tables[table] || []).filter((r) => filters.every(([c, v]) => (Array.isArray(v) ? v.includes(r[c]) : c === 'usage_kind' || r[c] === v)))
        if (op === 'insert') {
          const row = { id: '22222222-2222-4222-8222-222222222222', status: 'pending', ...patch }
          tables[table] = [...(tables[table] || []), row]
          return resolve({ data: row, error: null })
        }
        if (op === 'update') {
          rows.forEach((r) => Object.assign(r, patch))
          return resolve({ data: rows, error: null })
        }
        return resolve({ data: rows, error: null })
      },
    }
    return q
  }
  return { from, calls }
}

async function call(supabase, method, url, body) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, url, headers: { 'content-type': 'application/json' } })
  const res = { body: '', setHeader() {}, end(chunk = '') { this.body += chunk } }
  await handleAdminEarningsApi(req, res, url.split('?')[0], { supabase, admin: { email: 'boss@example.test' }, now: Date.parse('2026-12-18T00:00:00Z') })
  return { status: res.statusCode, body: JSON.parse(res.body) }
}

test('a settlement is made from billed usage of an ended month, once, and can be paid once', async () => {
  const db = {
    usage_records: SOURCES.usage, deployments: SOURCES.deployments, gpu_listings: SOURCES.listings, gpu_providers: SOURCES.providers,
    provider_settlements: [], audit_logs: [],
  }
  const supabase = fakeSupabase(db)
  assert.equal((await call(supabase, 'POST', '/api/admin/data/earnings/settlements', { provider_id: P1, month: '2026-12' })).status, 400)

  const created = await call(supabase, 'POST', '/api/admin/data/earnings/settlements', { provider_id: P1, month: '2026-11' })
  assert.equal(created.status, 201)
  assert.deepEqual([created.body.settlement.gross, created.body.settlement.platform_fee, created.body.settlement.net, created.body.settlement.portal], [100, 12, 88, 'gpu'])

  const id = created.body.settlement.id
  assert.equal((await call(supabase, 'POST', `/api/admin/data/earnings/settlements/${id}/paid`)).status, 200)
  assert.equal(db.provider_settlements[0].paid_by, 'boss@example.test')
  const again = await call(supabase, 'POST', `/api/admin/data/earnings/settlements/${id}/paid`)
  assert.equal(again.status, 409)
})
