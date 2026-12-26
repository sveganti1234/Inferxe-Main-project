/**
 * mockSupabaseRest.js
 * ===================
 * Lightweight in-memory / local PostgREST REST mock middleware for local development.
 * Enables full customer workspace functionality (GPU marketplace, deployments, wallet,
 * profiles, SSH keys, API keys) when Supabase cloud credentials are not configured.
 *
 * Runs strictly on local development loopback (e.g. http://127.0.0.1:5174/rest/v1).
 * Off unless INFERXE_LOCAL_MOCK_SUPABASE=1 outside production/staging (lib/supabase.js); when off the
 * middleware is a pass-through, so mounting it in a deployed server exposes nothing.
 */

import crypto from 'node:crypto'
import { isLocalMockSupabaseEnabled, isNonLocalEnvironment } from '../lib/supabase.js'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// Default sovereign provider so admin-created listings can attach and appear on the customer GPU portal.
const DEFAULT_GPU_PROVIDERS = [
  {
    id: 'provider-inferxe-local',
    name: 'Inferxe Sovereign (Local)',
    slug: 'inferxe-local',
    region: 'Hyderabad, IN',
    status: 'active',
    // The customer catalogue only offers active providers whose onboarding is approved and not archived.
    onboarding_status: 'approved',
    archived_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  },
]

const DEFAULT_GPU_LISTINGS = []

const DEFAULT_ADMIN_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$hWjNOeQDzbHJznKTz8aLtQ$IYQNmf+OSd2Pcu5D0VlKWMfXnSoxLF0FLyTaK3SSZ2I'
const PRIMARY_SUPERADMIN_ID = 'd9a494cb-1e8d-4bca-8142-19687fa9138b'

// In-memory data store for local dev
const store = {
  admin_users: new Map([
    [
      PRIMARY_SUPERADMIN_ID,
      {
        id: PRIMARY_SUPERADMIN_ID,
        email: 'admin@inferxe.com',
        full_name: 'Inferxe Super Admin',
        role: 'superadmin',
        is_active: true,
        status: 'active',
        session_version: 1,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=1$Jmf/Ou/rZZE5mRR5d6a/1Q$GASmmUxWwEe6y/cdhjCrXEKFrnnghl6q57BIO3eEm64',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        last_login: null,
      },
    ],
    [
      'adm_super_main',
      {
        id: 'adm_super_main',
        email: 'superadmin@inferxe.com',
        full_name: 'Inferxe Platform Superadmin',
        role: 'superadmin',
        is_active: true,
        status: 'active',
        session_version: 1,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=1$Jmf/Ou/rZZE5mRR5d6a/1Q$GASmmUxWwEe6y/cdhjCrXEKFrnnghl6q57BIO3eEm64',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        last_login: null,
      },
    ],
    [
      'adm_super_bhumi',
      {
        id: 'adm_super_bhumi',
        email: 'bhumireddy@inferxe.com',
        full_name: 'Bhumi Reddy',
        role: 'superadmin',
        is_active: true,
        status: 'active',
        session_version: 1,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=1$Jmf/Ou/rZZE5mRR5d6a/1Q$GASmmUxWwEe6y/cdhjCrXEKFrnnghl6q57BIO3eEm64',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        last_login: null,
      },
    ],
    [
      'adm_regular_alex',
      {
        id: 'adm_regular_alex',
        email: 'alex.chen@inferxe.internal',
        full_name: 'Alex Chen',
        role: 'admin',
        is_active: true,
        status: 'active',
        session_version: 1,
        password_hash: '$argon2id$v=19$m=65536,t=3,p=1$Jmf/Ou/rZZE5mRR5d6a/1Q$GASmmUxWwEe6y/cdhjCrXEKFrnnghl6q57BIO3eEm64',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        last_login: null,
      },
    ],
  ]),
  admin_sessions: new Map(),
  audit_logs: [],
  profiles: new Map(),
  organizations: [
    {
      id: 'org_inferxe_dev',
      name: 'Local Dev Workspace',
      slug: 'local-dev-workspace',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ],
  organization_members: [],
  gpu_providers: [...DEFAULT_GPU_PROVIDERS],
  gpu_listings: [...DEFAULT_GPU_LISTINGS],
  saved_gpu_listings: [],
  saved_llm_models: [],
  support_tickets: [],
  support_ticket_messages: [],
  deployments: [],
  deployment_events: [],
  orders: [
    {
      id: 'd9a494cb-1e8d-4bca-8142-19687fa91301',
      user_id: '',
      organization_id: 'org_inferxe_dev',
      deployment_id: 'dep_1',
      order_number: 'ORD-8492',
      item_name: 'Qwen 2.5 7B · 1x NVIDIA L4',
      provider_name: 'Yotta NM1 (Mumbai)',
      order_date: '2026-10-10T14:30:00Z',
      duration_minutes: 1440,
      total_cost: 1440,
      currency: 'INR',
      status: 'running',
      details: {
        gpu_model: '1x NVIDIA L4',
        workload: 'Qwen 2.5 7B',
        datacenter: 'Yotta NM1 (Mumbai)',
        specs: '24GB VRAM · 300 GB/s · PCIe Gen 4',
        start_date: '10 Oct 2026, 14:30',
        end_date: '11 Oct 2026, 14:30',
        duration: '24 hours',
        estimated_cost: '₹1,440',
        actual_cost: '₹1,440',
        payment_method: 'Prepaid Wallet',
        payment_status: 'Active Debit',
        transaction_id: 'TX-1048',
        invoice_number: 'INV-2026-08492',
      },
      created_at: '2026-10-10T14:30:00Z',
      updated_at: '2026-10-10T14:30:00Z',
    },
    {
      id: 'd9a494cb-1e8d-4bca-8142-19687fa91302',
      user_id: '',
      organization_id: 'org_inferxe_dev',
      deployment_id: 'dep_2',
      order_number: 'ORD-8431',
      item_name: 'Llama 3.1 8B · 1x NVIDIA L40S',
      provider_name: 'E2E Cloud (Noida)',
      order_date: '2026-10-08T09:15:00Z',
      duration_minutes: 720,
      total_cost: 1200,
      currency: 'INR',
      status: 'completed',
      details: {
        gpu_model: '1x NVIDIA L40S',
        workload: 'Llama 3.1 8B',
        datacenter: 'E2E Cloud (Noida)',
        specs: '48GB VRAM · 864 GB/s · Ada Lovelace',
        start_date: '08 Oct 2026, 09:15',
        end_date: '08 Oct 2026, 21:15',
        duration: '12 hours',
        estimated_cost: '₹1,200',
        actual_cost: '₹1,200',
        payment_method: 'Prepaid Wallet',
        payment_status: 'Paid & Settled',
        transaction_id: 'TX-1032',
        invoice_number: 'INV-2026-08431',
      },
      created_at: '2026-10-08T09:15:00Z',
      updated_at: '2026-10-08T21:15:00Z',
    },
    {
      id: 'd9a494cb-1e8d-4bca-8142-19687fa91303',
      user_id: '',
      organization_id: 'org_inferxe_dev',
      deployment_id: null,
      order_number: 'ORD-8390',
      item_name: 'DeepSeek R1 671B · 8x NVIDIA H100',
      provider_name: 'CtrlS Datacenters (Hyderabad)',
      order_date: '2026-10-04T16:00:00Z',
      duration_minutes: 240,
      total_cost: 8800,
      currency: 'INR',
      status: 'completed',
      details: {
        gpu_model: '8x NVIDIA H100',
        workload: 'DeepSeek R1 671B',
        datacenter: 'CtrlS Datacenters (Hyderabad)',
        specs: '640GB SXM5 · 3.35 TB/s · NVLink 4',
        start_date: '04 Oct 2026, 16:00',
        end_date: '04 Oct 2026, 20:00',
        duration: '4 hours',
        estimated_cost: '₹8,800',
        actual_cost: '₹8,800',
        payment_method: 'Prepaid Wallet',
        payment_status: 'Paid & Settled',
        transaction_id: 'TX-1011',
        invoice_number: 'INV-2026-08390',
      },
      created_at: '2026-10-04T16:00:00Z',
      updated_at: '2026-10-04T20:00:00Z',
    },
    {
      id: 'd9a494cb-1e8d-4bca-8142-19687fa91304',
      user_id: '',
      organization_id: 'org_inferxe_dev',
      deployment_id: null,
      order_number: 'ORD-8312',
      item_name: 'Mistral 7B · 1x NVIDIA L4',
      provider_name: 'Yotta NM1 (Mumbai)',
      order_date: '2026-10-01T11:00:00Z',
      duration_minutes: 480,
      total_cost: 480,
      currency: 'INR',
      status: 'cancelled',
      details: {
        gpu_model: '1x NVIDIA L4',
        workload: 'Mistral 7B',
        datacenter: 'Yotta NM1 (Mumbai)',
        specs: '24GB VRAM · 300 GB/s · PCIe Gen 4',
        start_date: '01 Oct 2026, 11:00',
        end_date: '01 Oct 2026, 11:05',
        duration: '8 hours (Cancelled after 5m)',
        estimated_cost: '₹480',
        actual_cost: '₹0',
        payment_method: 'Prepaid Wallet',
        payment_status: 'Refunded',
        transaction_id: 'TX-998',
        invoice_number: 'INV-2026-08312',
      },
      created_at: '2026-10-01T11:00:00Z',
      updated_at: '2026-10-01T11:05:00Z',
    },
    {
      id: 'd9a494cb-1e8d-4bca-8142-19687fa91305',
      user_id: '',
      organization_id: 'org_inferxe_dev',
      deployment_id: null,
      order_number: 'ORD-8201',
      item_name: 'CodeQwen 7B · 1x NVIDIA L40S',
      provider_name: 'Sify Infinit (Chennai)',
      order_date: '2026-09-25T08:00:00Z',
      duration_minutes: 4320,
      total_cost: 7200,
      currency: 'INR',
      status: 'archived',
      details: {
        gpu_model: '1x NVIDIA L40S',
        workload: 'CodeQwen 7B',
        datacenter: 'Sify Infinit (Chennai)',
        specs: '48GB VRAM · 864 GB/s · Ada Lovelace',
        start_date: '25 Sep 2026, 08:00',
        end_date: '28 Sep 2026, 08:00',
        duration: '72 hours',
        estimated_cost: '₹7,200',
        actual_cost: '₹7,200',
        payment_method: 'Prepaid Wallet',
        payment_status: 'Paid & Archived',
        transaction_id: 'TX-942',
        invoice_number: 'INV-2026-08201',
      },
      created_at: '2026-09-25T08:00:00Z',
      updated_at: '2026-09-28T08:00:00Z',
    },
  ],
  usage_records: [
    {
      id: 'usage_1',
      user_id: '',
      model: 'meta-llama/Llama-3-70b-instruct',
      tokens_input: 1420,
      tokens_output: 680,
      total_tokens: 2100,
      latency_ms: 382,
      status: 'success',
      created_at: new Date(Date.now() - 3600000).toISOString(),
    },
    {
      id: 'usage_2',
      user_id: '',
      model: 'stabilityai/stable-diffusion-xl-turbo',
      tokens_input: 45,
      tokens_output: 1,
      total_tokens: 46,
      latency_ms: 1240,
      status: 'success',
      created_at: new Date(Date.now() - 7200000).toISOString(),
    },
  ],
  wallets: new Map(),
  wallet_transactions: [
    {
      id: 'tx_welcome_credit',
      wallet_id: '',
      user_id: '',
      amount: 250.00,
      currency: 'INR',
      type: 'credit',
      status: 'completed',
      description: 'Welcome GPU Compute Credits',
      created_at: '2026-01-01T00:00:00Z',
    },
  ],
  api_keys: [],
  ssh_public_keys: [],
  notifications: [
    {
      id: 'notif_welcome',
      user_id: '',
      title: 'Welcome to Inferxe Compute Platform',
      message: 'Your developer workspace is ready with ₹250.00 compute credits.',
      type: 'info',
      read: false,
      created_at: new Date().toISOString(),
    },
  ],
  customer_plans: [],
  notebook_sessions: [],
  inference_requests: [],
  order_reviews: [],
  user_access_policies: [],
}

async function readJson(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
  }
  if (!body.trim()) return {}
  try {
    return JSON.parse(body)
  } catch {
    return {}
  }
}

function extractItemBody(body) {
  if (Array.isArray(body)) return body[0] || {}
  return body || {}
}

/**
 * Apply PostgREST `column=eq.value` filters from the query string (other operators and the
 * reserved select/order/limit/on_conflict parameters are ignored). Without this a `.eq('id', x)`
 * lookup returns every row, so `.maybeSingle()` fails and per-user tables leak across customers.
 */
const RESERVED_QUERY_PARAMS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])
function filterByEq(rows, searchParams) {
  const filters = []
  for (const [column, raw] of searchParams.entries()) {
    if (RESERVED_QUERY_PARAMS.has(column) || !raw.startsWith('eq.')) continue
    filters.push([column, raw.slice(3)])
  }
  return rows.filter((row) => filters.every(([column, value]) => String(row[column] ?? '') === value))
}

/** PostgREST answers `.single()`/`.maybeSingle()` (object Accept header) with one object.
 * In the local dev mock we always return null (200) for 0 rows instead of 406, so callers
 * that use `.single()` after an upsert/insert do not blow up when the row is new. */
function sendRows(res, rows, isSingleObject, status = 200) {
  if (!isSingleObject) return sendResponse(res, status, rows)
  if (rows.length === 1) return sendResponse(res, status, rows[0])
  if (rows.length > 1) return sendResponse(res, 406, {
    code: 'PGRST116',
    message: 'JSON object requested, multiple (or no) rows returned',
    details: `The result contains ${rows.length} rows`,
    hint: null,
  })
  // 0 rows — behave like maybeSingle() in dev (return null, not 406)
  return sendResponse(res, 200, null)
}

/** PostgREST `order=col.asc,col2.desc` (nullsfirst/nullslast ignored). Stable, so equal keys keep insertion order. */
function orderRows(rows, searchParams) {
  const keys = (searchParams.get('order') || '').split(',').filter(Boolean).map((part) => {
    const [column, direction] = part.split('.')
    return [column, direction === 'desc' ? -1 : 1]
  })
  if (!keys.length) return rows
  return [...rows].sort((a, b) => {
    for (const [column, sign] of keys) {
      const cmp = String(a[column] ?? '').localeCompare(String(b[column] ?? ''))
      if (cmp) return cmp * sign
    }
    return 0
  })
}

// Migration 050 (support_tickets, support_ticket_messages): the same checks the database enforces, answered the way
// PostgREST answers them (400 for 23502/23514, 409 for 23503), so the API sees the same errors locally.
const SUPPORT_TICKET_COLUMNS = ['id', 'user_id', 'portal', 'subject', 'category', 'status', 'created_at', 'updated_at']
const SUPPORT_MESSAGE_COLUMNS = ['id', 'ticket_id', 'author_type', 'author_id', 'body', 'created_at']
const SUPPORT_CATEGORIES = new Set(['billing', 'api_keys', 'models', 'playground', 'account', 'other'])
const SUPPORT_STATUSES = new Set(['open', 'in_progress', 'resolved', 'closed'])
const SUPPORT_AUTHOR_TYPES = new Set(['customer', 'admin'])
const charLength = (value) => [...String(value)].length // PostgreSQL length() counts characters, not UTF-16 units

function pickColumns(body, columns) {
  return Object.fromEntries(columns.filter((c) => Object.hasOwn(body, c)).map((c) => [c, body[c]]))
}

function supportRowError(row, required, checks) {
  const missing = required.find((c) => row[c] === undefined || row[c] === null)
  if (missing) return { status: 400, code: '23502', message: `null value in column "${missing}" violates not-null constraint` }
  const failed = checks.find(([, ok]) => !ok(row))
  if (failed) return { status: 400, code: '23514', message: `new row violates check constraint "${failed[0]}"` }
  return null
}

function supportTicketError(row) {
  const error = supportRowError(row, ['user_id', 'portal', 'subject', 'category', 'status'], [
    ['support_tickets_portal_check', (r) => r.portal === 'llm'],
    ['support_tickets_subject_check', (r) => charLength(r.subject) >= 3 && charLength(r.subject) <= 200],
    ['support_tickets_category_check', (r) => SUPPORT_CATEGORIES.has(r.category)],
    ['support_tickets_status_check', (r) => SUPPORT_STATUSES.has(r.status)],
  ])
  if (error) return error
  if (!store.profiles.has(String(row.user_id))) {
    return { status: 409, code: '23503', message: 'insert or update on table "support_tickets" violates foreign key constraint "support_tickets_user_id_fkey"' }
  }
  return null
}

function supportMessageError(row) {
  const error = supportRowError(row, ['ticket_id', 'author_type', 'author_id', 'body'], [
    ['support_ticket_messages_author_type_check', (r) => SUPPORT_AUTHOR_TYPES.has(r.author_type)],
    ['support_ticket_messages_author_id_check', (r) => charLength(r.author_id) >= 1 && charLength(r.author_id) <= 128],
    ['support_ticket_messages_body_check', (r) => charLength(r.body) >= 1 && charLength(r.body) <= 5000],
  ])
  if (error) return error
  if (!store.support_tickets.some((t) => t.id === row.ticket_id)) {
    return { status: 409, code: '23503', message: 'insert or update on table "support_ticket_messages" violates foreign key constraint "support_ticket_messages_ticket_id_fkey"' }
  }
  return null
}

/** PostgREST `select=a,b,c` for plain column lists; anything else (`*`, embeds, aliases, casts) returns whole rows.
 * shortcut: support tables only, so an API's select list decides what a customer sees locally as in production. */
function projectColumns(rows, searchParams) {
  const columns = (searchParams.get('select') || '*').split(',').map((c) => c.trim()).filter(Boolean)
  if (!columns.length || columns.some((c) => !/^[a-z_][a-z0-9_]*$/.test(c))) return rows
  return rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null])))
}

const hasEqFilter = (searchParams) =>
  [...searchParams.entries()].some(([column, raw]) => !RESERVED_QUERY_PARAMS.has(column) && raw.startsWith('eq.'))

function sendResponse(res, status, data, headers = {}) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey, Prefer')
  for (const [k, v] of Object.entries(headers)) {
    res.setHeader(k, v)
  }
  res.end(JSON.stringify(data))
}

let mockEnabledLogged = false

export function createMockSupabaseMiddleware() {
  const enabledAtCreation = isLocalMockSupabaseEnabled()
  // Re-check the flag on every request so middleware created before loadBackendEnv()
  // still honors INFERXE_LOCAL_MOCK_SUPABASE=1, while an instance created when enabled
  // stays active in local/test runs unless a non-local environment marker is set.
  return async function mockSupabaseMiddleware(req, res, next) {
    if (isNonLocalEnvironment() || !(enabledAtCreation || isLocalMockSupabaseEnabled())) {
      return next()
    }
    if (!mockEnabledLogged) {
      mockEnabledLogged = true
      console.warn('[mock-supabase] Local Supabase REST mock ENABLED (INFERXE_LOCAL_MOCK_SUPABASE=1); never use outside local development.')
    }
    // Defence in depth: only this machine may reach the mock, even if the flag leaks into a deployment.
    if (!LOOPBACK.has(req.socket?.remoteAddress || '')) return next()
    const parsedUrl = new URL(req.url, 'http://127.0.0.1:5174')
    const pathname = parsedUrl.pathname

    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey, Prefer')
      return res.end()
    }

    if (pathname.startsWith('/storage/v1/')) {
      const storagePath = pathname.replace('/storage/v1/', '')
      if (storagePath === 'bucket' && req.method === 'POST') {
        return sendResponse(res, 200, { name: 'workspace-files' })
      }
      if (storagePath.startsWith('object/upload/sign/') && req.method === 'POST') {
        const objectKey = storagePath.replace(/^object\/upload\/sign\//, '')
        const token = crypto.randomUUID()
        return sendResponse(res, 200, {
          url: `/object/upload/sign/${objectKey}?token=${token}`, // relative to /storage/v1: storage-js prepends that
          token,
        })
      }
      if (storagePath.startsWith('object/info/') && req.method === 'GET') {
        // register-file reads the stored size from here; without it every signed upload ends in a 503
        const key = storagePath.replace(/^object\/info\//, '')
        const stored = globalThis.__inferxeMockStorage?.get(key)
        if (!stored) return sendResponse(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' })
        return sendResponse(res, 200, { id: key, name: key, size: stored.length })
      }
      if (storagePath.startsWith('object/list/') && req.method === 'POST') {
        return sendResponse(res, 200, [])
      }
      if (storagePath.startsWith('object/') && (req.method === 'POST' || req.method === 'PUT')) {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        let content = Buffer.concat(chunks)
        const contentType = req.headers['content-type'] || ''
        if (contentType.startsWith('multipart/form-data')) {
          // Signed uploads arrive as a form: keep only the file, so its size is the file's and not the form's
          try {
            const form = await new Response(content, { headers: { 'content-type': contentType } }).formData()
            const file = [...form.values()].find((value) => typeof value !== 'string')
            if (!file) throw new Error('no file part')
            content = Buffer.from(await file.arrayBuffer())
          } catch {
            return sendResponse(res, 400, { statusCode: '400', error: 'invalid_request', message: 'Invalid multipart upload' })
          }
        }
        // Signed and direct uploads share one key (<bucket>/<path>), which object/info looks up
        const key = storagePath.replace(/^object\/(upload\/sign\/)?/, '')
        if (!globalThis.__inferxeMockStorage) globalThis.__inferxeMockStorage = new Map()
        globalThis.__inferxeMockStorage.set(key, content)
        return sendResponse(res, 200, { Key: key, Id: key })
      }
      if (storagePath.startsWith('object/') && req.method === 'DELETE') {
        return sendResponse(res, 200, [])
      }
      return sendResponse(res, 200, {})
    }

    // Wallet, budget and notifications are served only by the real notifications service (8002):
    // a canned answer here would show every customer the same made-up balance.
    if (!pathname.startsWith('/rest/v1/')) {
      return next()
    }

    const table = pathname.replace('/rest/v1/', '').split('?')[0].trim()
    const searchParams = parsedUrl.searchParams
    const isSingleObject = (req.headers.accept || '').includes('vnd.pgrst.object+json')

    // Handle audit logs
    if (table === 'audit_logs') {
      if (req.method === 'POST') {
        const body = await readJson(req)
        const log = { id: `log_${Date.now()}`, ...body, created_at: new Date().toISOString() }
        store.audit_logs.push(log)
        return sendResponse(res, 201, isSingleObject ? log : [log])
      }
      if (req.method === 'GET') {
        return sendResponse(res, 200, store.audit_logs)
      }
    }

    // ADMIN USERS
    if (table === 'admin_users') {
      const eqEmail = searchParams.get('email')?.replace(/^eq\./, '')?.toLowerCase()
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')

      if (req.method === 'GET') {
        let matched = Array.from(store.admin_users.values())
        if (eqEmail) {
          matched = matched.filter((a) => (a.email || '').toLowerCase() === eqEmail)
        }
        if (eqId) {
          matched = matched.filter((a) => a.id === eqId)
        }

        if (isSingleObject) {
          if (matched.length === 0) {
            return sendResponse(res, 200, null)
          }
          return sendResponse(res, 200, matched[0])
        }
        return sendResponse(res, 200, matched)
      }

      if (req.method === 'PATCH') {
        const body = await readJson(req)
        let target = null
        if (eqId && store.admin_users.has(eqId)) {
          target = store.admin_users.get(eqId)
        } else if (eqEmail) {
          target = Array.from(store.admin_users.values()).find((a) => (a.email || '').toLowerCase() === eqEmail)
        }
        if (target) {
          Object.assign(target, body, { updated_at: new Date().toISOString() })
          return sendResponse(res, 200, isSingleObject ? target : [target])
        }
        return sendResponse(res, 200, isSingleObject ? null : [])
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        const newAdmin = {
          id: body.id || `adm_${Date.now()}`,
          email: (body.email || '').toLowerCase(),
          full_name: body.full_name || 'Admin',
          role: body.role || 'admin',
          is_active: body.is_active !== false,
          status: body.status || 'active',
          session_version: body.session_version || 1,
          password_hash: body.password_hash || DEFAULT_ADMIN_PASSWORD_HASH,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          last_login: null,
        }
        store.admin_users.set(newAdmin.id, newAdmin)
        return sendResponse(res, 201, isSingleObject ? newAdmin : [newAdmin])
      }
    }

    // ADMIN SESSIONS
    if (table === 'admin_sessions') {
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')
      const eqAdminId = searchParams.get('admin_user_id')?.replace(/^eq\./, '')

      if (req.method === 'GET') {
        let matched = Array.from(store.admin_sessions.values())
        if (eqId) {
          matched = matched.filter((s) => s.id === eqId)
        }
        if (eqAdminId) {
          matched = matched.filter((s) => s.admin_user_id === eqAdminId)
        }
        if (isSingleObject) {
          return sendResponse(res, 200, matched[0] || null)
        }
        return sendResponse(res, 200, matched)
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        const session = {
          id: body.id || crypto.randomUUID(),
          admin_user_id: body.admin_user_id,
          session_version: body.session_version || 1,
          expires_at: body.expires_at || new Date(Date.now() + 12 * 3600 * 1000).toISOString(),
          created_at: new Date().toISOString(),
          revoked_at: null,
        }
        store.admin_sessions.set(session.id, session)
        return sendResponse(res, 201, isSingleObject ? session : [session])
      }

      if (req.method === 'PATCH') {
        const body = await readJson(req)
        let target = eqId ? store.admin_sessions.get(eqId) : null
        if (target) {
          Object.assign(target, body)
          return sendResponse(res, 200, isSingleObject ? target : [target])
        }
        return sendResponse(res, 200, isSingleObject ? null : [])
      }

      if (req.method === 'DELETE') {
        if (eqId) {
          store.admin_sessions.delete(eqId)
        }
        return sendResponse(res, 200, [])
      }
    }

    // PROFILES TABLE
    if (table === 'profiles') {
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      const eqEmail = searchParams.get('email')?.replace(/^eq\./, '')?.toLowerCase()

      if (req.method === 'GET') {
        let matched = Array.from(store.profiles.values())
        // user_id=in.(a,"b") from supabase-js .in() (admin support ticket list); values may be quoted.
        const inUserIds = /^in\.\((.*)\)$/.exec(searchParams.get('user_id') || '')?.[1]
        if (inUserIds !== undefined) {
          const ids = new Set(inUserIds.split(',').map((v) => v.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean))
          matched = matched.filter((p) => ids.has(p.user_id))
        } else if (eqUserId) {
          matched = matched.filter((p) => p.user_id === eqUserId)
        }
        if (eqEmail) {
          matched = matched.filter((p) => (p.email || '').toLowerCase() === eqEmail)
        }
        // Match PostgREST: missing rows stay empty. Never invent a shared
        // developer@localhost.test identity — that poisoned profile sync with
        // PROFILE_LINK_REFUSED / wrong-email collisions across Cognito subjects.
        return sendRows(res, matched, isSingleObject)
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        const profile = {
          user_id: body.user_id || body.cognito_sub || crypto.randomUUID(),
          full_name: body.full_name || 'Customer',
          email: (body.email || '').toLowerCase(),
          username: body.username || (body.email || '').split('@')[0] || 'customer',
          avatar_path: body.avatar_path || null,
          role: body.role || 'customer',
          status: body.status || 'active',
          organization_id: body.organization_id || body.organization || 'org_inferxe_dev',
          organization: body.organization || null,
          auth_provider: body.auth_provider || 'cognito',
          created_at: body.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
          login_count: typeof body.login_count === 'number' ? body.login_count : 1,
          last_login_at: body.last_login_at || new Date().toISOString(),
          last_active_at: body.last_active_at || null,
          last_seen_at: body.last_seen_at || null,
          phone_number: body.phone_number || null,
        }
        store.profiles.set(profile.user_id, profile)
        return sendResponse(res, 201, isSingleObject ? profile : [profile])
      }

      if (req.method === 'PATCH') {
        const body = await readJson(req)
        let target = null
        if (eqUserId && store.profiles.has(eqUserId)) {
          target = store.profiles.get(eqUserId)
        } else if (eqEmail) {
          target = Array.from(store.profiles.values()).find((p) => p.email?.toLowerCase() === eqEmail)
        }
        if (!target && eqUserId) {
          target = {
            user_id: eqUserId,
            full_name: body.full_name || 'Customer',
            email: body.email || '',
            username: (body.email || 'customer').split('@')[0],
            avatar_path: null,
            role: 'customer',
            status: 'active',
            organization_id: 'org_inferxe_dev',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }
          store.profiles.set(eqUserId, target)
        }
        if (target) {
          Object.assign(target, body, { updated_at: new Date().toISOString() })
          return sendResponse(res, 200, isSingleObject ? target : [target])
        }
        return sendResponse(res, 200, isSingleObject ? null : [])
      }
    }

    // GPU PROVIDERS
    if (table === 'gpu_providers') {
      if (req.method === 'GET') {
        const rows = filterByEq(store.gpu_providers, searchParams)
        if (isSingleObject && rows.length === 0) return sendResponse(res, 200, null)
        return sendRows(res, rows, isSingleObject)
      }
      if (req.method === 'POST') {
        const body = await readJson(req)
        const items = Array.isArray(body) ? body : [extractItemBody(body)]
        const created = items.map((item) => {
          const slug = item.slug || null
          if (slug && store.gpu_providers.some((p) => p.slug === slug)) {
            return { conflict: true }
          }
          const nowIso = new Date().toISOString()
          return {
            id: item.id || crypto.randomUUID(),
            name: item.name || item.company_name || 'Provider',
            slug,
            region: item.region || null,
            status: item.status || 'pending',
            integration_metadata: item.integration_metadata || {},
            company_name: item.company_name || item.name || '',
            contact_name: item.contact_name || '',
            business_email: item.business_email || '',
            operating_regions: Array.isArray(item.operating_regions) ? item.operating_regions : [],
            integration_mechanism: item.integration_mechanism || null,
            onboarding_status: item.onboarding_status || 'draft',
            submitted_at: item.submitted_at || null,
            reviewed_at: item.reviewed_at || null,
            reviewed_by: item.reviewed_by || null,
            rejection_reason: item.rejection_reason || null,
            archived_at: item.archived_at || null,
            archived_by: item.archived_by || null,
            created_at: item.created_at || nowIso,
            updated_at: item.updated_at || nowIso,
          }
        })
        if (created.some((c) => c.conflict)) {
          return sendResponse(res, 409, { code: '23505', message: 'duplicate key value violates unique constraint "gpu_providers_slug_key"' })
        }
        store.gpu_providers.push(...created)
        return sendRows(res, created, isSingleObject, 201)
      }
      if (req.method === 'PATCH') {
        const patch = extractItemBody(await readJson(req))
        const matches = filterByEq(store.gpu_providers, searchParams)
        const nowIso = new Date().toISOString()
        for (const row of matches) {
          Object.assign(row, patch, { updated_at: patch.updated_at || nowIso })
        }
        if (isSingleObject && matches.length === 0) return sendResponse(res, 200, null)
        return sendRows(res, matches, isSingleObject)
      }
      if (req.method === 'DELETE') {
        const matches = filterByEq(store.gpu_providers, searchParams)
        store.gpu_providers = store.gpu_providers.filter((row) => !matches.includes(row))
        return sendRows(res, matches, isSingleObject)
      }
    }

    // GPU LISTINGS
    if (table === 'gpu_listings') {
      if (req.method === 'GET') {
        // maybeSingle() lookups by id (saved-listings POST) need the filter and "no row" must be null, not 406.
        const rows = filterByEq(store.gpu_listings, searchParams)
        if (isSingleObject && rows.length === 0) return sendResponse(res, 200, null)
        return sendRows(res, rows, isSingleObject)
      }
      if (req.method === 'POST') {
        const raw = await readJson(req)
        const items = Array.isArray(raw) ? raw : [extractItemBody(raw)]
        const now = new Date().toISOString()
        const rows = items
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            id: item.id || crypto.randomUUID(),
            provider_id: item.provider_id ?? null,  // no auto-assigned provider (same rule as the admin route)
            listing_source: item.listing_source || 'platform',
            name: item.name || item.gpu_model || 'GPU listing',
            gpu_model: item.gpu_model || item.name || 'GPU',
            vram: item.vram || null,
            architecture: item.architecture || null,
            bandwidth: item.bandwidth || null,
            tflops: item.tflops || null,
            region: item.region || null,
            quantity: Number.isFinite(Number(item.quantity)) ? Math.max(0, Math.trunc(Number(item.quantity))) : 1,
            hourly_price: Number.isFinite(Number(item.hourly_price)) ? Number(item.hourly_price) : null,
            currency: item.currency || 'INR',
            status: String(item.status || 'available').toLowerCase(),
            created_at: item.created_at || now,
            updated_at: item.updated_at || now,
          }))
        store.gpu_listings.unshift(...rows)
        return sendRows(res, rows, isSingleObject, 201)
      }
      if (req.method === 'PATCH') {
        const body = extractItemBody(await readJson(req))
        const rows = filterByEq(store.gpu_listings, searchParams)
        const target = rows[0]
        if (!target) return sendResponse(res, 404, { message: 'GPU listing not found' })
        Object.assign(target, body, {
          status: body.status != null ? String(body.status).toLowerCase() : target.status,
          updated_at: new Date().toISOString(),
        })
        return sendRows(res, [target], isSingleObject)
      }
      if (req.method === 'DELETE') {
        const matches = filterByEq(store.gpu_listings, searchParams)
        store.gpu_listings = store.gpu_listings.filter((row) => !matches.includes(row))
        return sendRows(res, matches, isSingleObject)
      }
    }

    // WALLETS
    if (table === 'wallets') {
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      if (req.method === 'GET') {
        let wallet = eqUserId ? store.wallets.get(eqUserId) : null
        if (!wallet && eqUserId) {
          wallet = {
            id: `wal_${eqUserId.slice(0, 8)}`,
            user_id: eqUserId,
            currency: 'INR',
            balance: 250.00,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          }
          store.wallets.set(eqUserId, wallet)
        }
        const results = wallet ? [wallet] : Array.from(store.wallets.values())
        return sendResponse(res, 200, isSingleObject ? results[0] || null : results)
      }
    }

    // ORGANIZATIONS & MEMBERS
    if (table === 'organizations' && req.method === 'GET') {
      return sendResponse(res, 200, store.organizations)
    }
    if (table === 'organization_members' && req.method === 'GET') {
      return sendResponse(res, 200, store.organization_members)
    }

    // DEPLOYMENTS
    if (table === 'deployments') {
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      const eqIdempotency = searchParams.get('idempotency_key')?.replace(/^eq\./, '')
      const statusFilterParam = searchParams.get('status')
      const hasProvider = searchParams.get('provider_id') === 'not.is.null'

      const matchesStatusFilter = (rowStatus) => {
        if (!statusFilterParam) return true
        if (statusFilterParam.startsWith('in.(') && statusFilterParam.endsWith(')')) {
          const allowed = statusFilterParam.slice(4, -1).split(',').map((s) => s.trim())
          return allowed.includes(rowStatus)
        }
        if (statusFilterParam.startsWith('eq.')) {
          return rowStatus === statusFilterParam.slice(3)
        }
        return true
      }

      if (req.method === 'GET') {
        let results = store.deployments
        if (eqId) {
          results = results.filter((d) => d.id === eqId)
        }
        if (eqUserId) {
          results = results.filter((d) => d.user_id === eqUserId)
        }
        if (eqIdempotency) {
          results = results.filter((d) => d.idempotency_key === eqIdempotency)
        }
        if (hasProvider) {
          results = results.filter((d) => Boolean(d.provider_id))
        }
        if (statusFilterParam) {
          results = results.filter((d) => matchesStatusFilter(d.status))
        }
        if (isSingleObject) {
          return sendResponse(res, 200, results[0] || null)
        }
        return sendResponse(res, 200, results)
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        const row = {
          id: body.id || crypto.randomUUID(),
          user_id: body.user_id || '',
          organization_id: body.organization_id || null,
          listing_id: body.listing_id || null,
          name: body.name || 'Untitled deployment',
          model_name: body.model_name || 'Llama-3-70b-instruct',
          gpu_model: body.gpu_model || 'NVIDIA H100 80GB',
          region: body.region || 'Mumbai, IN',
          status: body.status || 'provisioning',
          hourly_rate: body.hourly_rate ?? 60,
          currency: body.currency || 'INR',
          endpoint_url: body.endpoint_url || `https://${(body.name || 'endpoint').toLowerCase().replace(/[^a-z0-9]/g, '-')}.endpoints.inferxe.com/v1`,
          started_at: body.started_at || new Date().toISOString(),
          stopped_at: body.stopped_at || null,
          metadata: body.metadata || {},
          provider_id: body.provider_id || 'mock',
          provider_instance_id: body.provider_instance_id || null,
          idempotency_key: body.idempotency_key || null,
          ssh_host: body.ssh_host || null,
          ssh_port: body.ssh_port || null,
          ssh_username: body.ssh_username || null,
          error_message: body.error_message || null,
          created_at: body.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }
        store.deployments.unshift(row)
        return sendResponse(res, 201, isSingleObject ? row : [row])
      }

      if (req.method === 'PATCH') {
        const body = await readJson(req)
        const id = searchParams.get('id')?.replace(/^eq\./, '')
        const item = store.deployments.find(
          (d) =>
            d.id === id &&
            (!eqUserId || d.user_id === eqUserId) &&
            matchesStatusFilter(d.status),
        )
        if (item) {
          Object.assign(item, body, { updated_at: new Date().toISOString() })
          return sendResponse(res, 200, isSingleObject ? item : [item])
        }
        return sendResponse(res, 200, isSingleObject ? null : [])
      }

      if (req.method === 'DELETE') {
        const id = searchParams.get('id')?.replace(/^eq\./, '')
        if (id) {
          store.deployments = store.deployments.filter((d) => d.id !== id)
          store.deployment_events = store.deployment_events.filter((e) => e.deployment_id !== id)
        }
        return sendResponse(res, 200, [])
      }
    }

    // DEPLOYMENT EVENTS
    if (table === 'deployment_events') {
      const eqDeploymentId = searchParams.get('deployment_id')?.replace(/^eq\./, '')
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      const limit = parseInt(searchParams.get('limit') || '0', 10)
      const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0)

      if (req.method === 'GET') {
        let results = [...store.deployment_events]
        if (eqDeploymentId) {
          results = results.filter((e) => e.deployment_id === eqDeploymentId)
        }
        if (eqUserId) {
          results = results.filter((e) => e.user_id === eqUserId)
        }
        results.sort((a, b) => {
          const cmp = String(b.created_at || '').localeCompare(String(a.created_at || ''))
          if (cmp !== 0) return cmp
          return (b._seq || 0) - (a._seq || 0)
        })
        if (offset > 0) results = results.slice(offset)
        if (limit > 0) results = results.slice(0, limit)
        return sendResponse(res, 200, isSingleObject ? (results[0] || null) : results)
      }

      if (req.method === 'POST') {
        const body = extractItemBody(await readJson(req))
        if (
          body.idempotency_key &&
          store.deployment_events.some(
            (e) => e.deployment_id === body.deployment_id && e.idempotency_key === body.idempotency_key,
          )
        ) {
          return sendResponse(res, 409, { code: '23505', message: 'duplicate deployment event' })
        }
        const seq = store.deployment_events.length + 1
        const row = {
          id: body.id || crypto.randomUUID(),
          deployment_id: body.deployment_id,
          user_id: body.user_id || '',
          event_type: body.event_type,
          previous_status: body.previous_status ?? null,
          new_status: body.new_status,
          provider_id: body.provider_id ?? null,
          provider_instance_id: body.provider_instance_id ?? null,
          message: body.message ?? null,
          metadata: body.metadata || {},
          idempotency_key: body.idempotency_key ?? null,
          created_at: body.created_at || new Date().toISOString(),
          _seq: seq,
        }
        store.deployment_events.push(row)
        return sendResponse(res, 201, isSingleObject ? row : [row])
      }
    }

    // ORDERS
    if (table === 'orders') {
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      const eqStatus = searchParams.get('status')?.replace(/^eq\./, '')

      if (req.method === 'GET') {
        let results = store.orders
        if (eqId) {
          results = results.filter((o) => (o.id || '').toLowerCase() === eqId.toLowerCase())
        }
        if (eqUserId) {
          results = results.filter((o) => !o.user_id || o.user_id === eqUserId)
        }
        if (eqStatus) {
          results = results.filter((o) => (o.status || '').toLowerCase() === eqStatus.toLowerCase())
        }
        return sendResponse(res, 200, isSingleObject ? (results[0] || null) : results)
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        const row = {
          id: body.id || crypto.randomUUID(),
          order_number: body.order_number || `ORD-${Math.floor(1000 + Math.random() * 9000)}`,
          status: body.status || 'running',
          currency: body.currency || 'INR',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...body,
        }
        store.orders.unshift(row)
        return sendResponse(res, 201, isSingleObject ? row : [row])
      }

      if (req.method === 'PATCH') {
        const body = await readJson(req)
        const id = eqId || body.id
        const item = store.orders.find((o) => o.id === id)
        if (item) {
          Object.assign(item, body, { updated_at: new Date().toISOString() })
          return sendResponse(res, 200, isSingleObject ? item : [item])
        }
        return sendResponse(res, 404, { message: 'Order not found' })
      }

      if (req.method === 'DELETE') {
        const id = eqId
        if (id) {
          store.orders = store.orders.filter((o) => o.id !== id)
        }
        return sendResponse(res, 200, [])
      }
    }

    // USAGE RECORDS
    if (table === 'usage_records' && req.method === 'GET') {
      return sendResponse(res, 200, store.usage_records)
    }

    // WALLET TRANSACTIONS
    if (table === 'wallet_transactions' && req.method === 'GET') {
      return sendResponse(res, 200, store.wallet_transactions)
    }

    // NOTIFICATIONS: served exclusively by the authoritative notifications service (8002) and PostgreSQL.
    if (table === 'notifications') {
      return sendResponse(res, 410, {
        code: 'MOCK_NOTIFICATIONS_DISABLED',
        message: 'Notifications are served exclusively by the authoritative notifications service (port 8002) and PostgreSQL.',
      })
    }

    // SAVED GPU LISTINGS
    // Mirrors production: UNIQUE (user_id, listing_id), reads and deletes always scoped by the eq filters.
    if (table === 'saved_gpu_listings') {
      if (req.method === 'GET') {
        return sendRows(res, filterByEq(store.saved_gpu_listings, searchParams), isSingleObject)
      }
      if (req.method === 'POST') {
        const body = extractItemBody(await readJson(req))
        if (!body.user_id || !body.listing_id) {
          return sendResponse(res, 400, { code: '23502', message: 'user_id and listing_id are required' })
        }
        // Upsert on (user_id, listing_id): saving twice returns the existing row instead of a duplicate.
        let row = store.saved_gpu_listings.find((r) => r.user_id === body.user_id && r.listing_id === body.listing_id)
        if (!row) {
          row = { id: crypto.randomUUID(), user_id: body.user_id, listing_id: body.listing_id, created_at: new Date().toISOString() }
          store.saved_gpu_listings.push(row)
        }
        return sendRows(res, [row], isSingleObject, 201)
      }
      if (req.method === 'DELETE') {
        const doomed = new Set(filterByEq(store.saved_gpu_listings, searchParams))
        // Refuse an unfiltered delete rather than wiping every customer's wishlist.
        if (!searchParams.get('user_id')) return sendResponse(res, 400, { code: '21000', message: 'DELETE requires a user_id filter' })
        store.saved_gpu_listings = store.saved_gpu_listings.filter((r) => !doomed.has(r))
        return sendResponse(res, 200, [])
      }
    }

    // SAVED LLM MODELS
    // Mirrors production: UNIQUE (user_id, model_id), with customer-scoped reads and deletes.
    if (table === 'saved_llm_models') {
      if (req.method === 'GET') {
        return sendRows(res, filterByEq(store.saved_llm_models, searchParams), isSingleObject)
      }
      if (req.method === 'POST') {
        const body = extractItemBody(await readJson(req))
        if (!body.user_id || !body.model_id || !body.model_name || !body.provider) {
          return sendResponse(res, 400, { code: '23502', message: 'user_id, model_id, model_name, and provider are required' })
        }
        let row = store.saved_llm_models.find((item) => item.user_id === body.user_id && item.model_id === body.model_id)
        if (!row) {
          row = { ...body, created_at: new Date().toISOString() }
          store.saved_llm_models.push(row)
        } else {
          Object.assign(row, body)
        }
        return sendRows(res, [row], isSingleObject, 201)
      }
      if (req.method === 'DELETE') {
        const doomed = new Set(filterByEq(store.saved_llm_models, searchParams))
        if (!searchParams.get('user_id')) {
          return sendResponse(res, 400, { code: '21000', message: 'DELETE requires a user_id filter' })
        }
        store.saved_llm_models = store.saved_llm_models.filter((item) => !doomed.has(item))
        return sendResponse(res, 200, [])
      }
    }

    // SUPPORT TICKETS (migration 050): defaults, checks and the foreign key to profiles; updated_at set on every
    // update (its trigger); deleting a ticket deletes its messages (ON DELETE CASCADE).
    if (table === 'support_tickets') {
      if (req.method === 'GET') {
        const rows = orderRows(filterByEq(store.support_tickets, searchParams), searchParams)
        return sendRows(res, projectColumns(rows, searchParams), isSingleObject)
      }
      if (req.method === 'POST') {
        const now = new Date().toISOString()
        const row = {
          id: crypto.randomUUID(), portal: 'llm', status: 'open', created_at: now, updated_at: now,
          ...pickColumns(extractItemBody(await readJson(req)), SUPPORT_TICKET_COLUMNS),
        }
        const error = supportTicketError(row)
        if (error) return sendResponse(res, error.status, { code: error.code, message: error.message, details: null, hint: null })
        store.support_tickets.push(row)
        return sendRows(res, projectColumns([row], searchParams), isSingleObject, 201)
      }
      if (req.method === 'PATCH') {
        if (!hasEqFilter(searchParams)) return sendResponse(res, 400, { code: '21000', message: 'UPDATE requires a filter' })
        const changes = pickColumns(await readJson(req), SUPPORT_TICKET_COLUMNS)
        const matched = filterByEq(store.support_tickets, searchParams)
        const now = new Date().toISOString()
        const updated = matched.map((row) => ({ ...row, ...changes, updated_at: now }))
        // One statement: if any row fails a check, none changes.
        for (const row of updated) {
          const error = supportTicketError(row)
          if (error) return sendResponse(res, error.status, { code: error.code, message: error.message, details: null, hint: null })
        }
        matched.forEach((row, i) => Object.assign(row, updated[i]))
        return sendRows(res, projectColumns(matched, searchParams), isSingleObject)
      }
      if (req.method === 'DELETE') {
        if (!hasEqFilter(searchParams)) return sendResponse(res, 400, { code: '21000', message: 'DELETE requires a filter' })
        const doomed = new Set(filterByEq(store.support_tickets, searchParams))
        const doomedIds = new Set([...doomed].map((t) => t.id))
        store.support_tickets = store.support_tickets.filter((t) => !doomed.has(t))
        store.support_ticket_messages = store.support_ticket_messages.filter((m) => !doomedIds.has(m.ticket_id))
        return sendResponse(res, 200, [])
      }
    }

    // SUPPORT TICKET MESSAGES (migration 050): insert and read only, as service_role's grants allow.
    if (table === 'support_ticket_messages') {
      if (req.method === 'GET') {
        const rows = orderRows(filterByEq(store.support_ticket_messages, searchParams), searchParams)
        return sendRows(res, projectColumns(rows, searchParams), isSingleObject)
      }
      if (req.method === 'POST') {
        const row = {
          id: crypto.randomUUID(), created_at: new Date().toISOString(),
          ...pickColumns(extractItemBody(await readJson(req)), SUPPORT_MESSAGE_COLUMNS),
        }
        const error = supportMessageError(row)
        if (error) return sendResponse(res, error.status, { code: error.code, message: error.message, details: null, hint: null })
        store.support_ticket_messages.push(row)
        return sendRows(res, projectColumns([row], searchParams), isSingleObject, 201)
      }
      if (req.method === 'PATCH' || req.method === 'DELETE') {
        return sendResponse(res, 403, { code: '42501', message: 'permission denied for table support_ticket_messages' })
      }
    }

    // NOTEBOOK SESSIONS
    if (table === 'notebook_sessions') {
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      const eqSshKeyId = searchParams.get('selected_ssh_key_id')?.replace(/^eq\./, '')

      if (req.method === 'GET') {
        let results = store.notebook_sessions
        if (eqId) results = results.filter((s) => s.id === eqId)
        if (eqUserId) results = results.filter((s) => s.user_id === eqUserId)
        if (eqSshKeyId) results = results.filter((s) => s.selected_ssh_key_id === eqSshKeyId)
        return sendResponse(res, 200, isSingleObject ? (results[0] || null) : results)
      }
      if (req.method === 'POST') {
        const body = await readJson(req)
        const row = { id: body.id || crypto.randomUUID(), ...body, created_at: new Date().toISOString() }
        store.notebook_sessions.push(row)
        return sendResponse(res, 201, isSingleObject ? row : [row])
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req)
        const matched = store.notebook_sessions.filter((s) => {
          if (eqId && s.id !== eqId) return false
          if (eqUserId && s.user_id !== eqUserId) return false
          if (eqSshKeyId && s.selected_ssh_key_id !== eqSshKeyId) return false
          return true
        })
        for (const m of matched) {
          Object.assign(m, body)
        }
        return sendResponse(res, 200, isSingleObject ? (matched[0] || null) : matched)
      }
      if (req.method === 'DELETE') {
        store.notebook_sessions = store.notebook_sessions.filter((s) => !eqId || s.id !== eqId)
        return sendResponse(res, 200, [])
      }
    }

    // SSH PUBLIC KEYS
    if (table === 'ssh_public_keys') {
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')

      if (req.method === 'GET') {
        let results = store.ssh_public_keys
        if (eqId) results = results.filter((s) => s.id === eqId)
        if (eqUserId) results = results.filter((s) => s.user_id === eqUserId)
        return sendResponse(res, 200, isSingleObject ? (results[0] || null) : results)
      }
      if (req.method === 'POST') {
        const body = await readJson(req)
        const row = { id: body.id || crypto.randomUUID(), ...body, created_at: new Date().toISOString() }
        store.ssh_public_keys.push(row)
        return sendResponse(res, 201, isSingleObject ? row : [row])
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req)
        const matched = store.ssh_public_keys.filter((s) => {
          if (eqId && s.id !== eqId) return false
          if (eqUserId && s.user_id !== eqUserId) return false
          return true
        })
        for (const m of matched) {
          Object.assign(m, body)
        }
        return sendResponse(res, 200, isSingleObject ? (matched[0] || null) : matched)
      }
      if (req.method === 'DELETE') {
        const deleted = []
        store.ssh_public_keys = store.ssh_public_keys.filter((s) => {
          if (eqId && s.id === eqId) {
            if (!eqUserId || s.user_id === eqUserId) {
              deleted.push(s)
              return false
            }
          }
          return true
        })
        return sendResponse(res, 200, isSingleObject ? (deleted[0] || null) : deleted)
      }
    }

    // API KEYS
    if (table === 'api_keys') {
      const eqId = searchParams.get('id')?.replace(/^eq\./, '')
      const eqUserId = searchParams.get('user_id')?.replace(/^eq\./, '')
      const eqStatus = searchParams.get('status')?.replace(/^eq\./, '')
      const eqHash = searchParams.get('secret_hash')?.replace(/^eq\./, '')
      const eqRevokedAt = searchParams.get('revoked_at')
      const limit = parseInt(searchParams.get('limit') || '0', 10)

      if (req.method === 'GET') {
        let results = store.api_keys
        if (eqId) results = results.filter((k) => (k.id || '').toLowerCase() === eqId.toLowerCase())
        if (eqUserId) results = results.filter((k) => (k.user_id || '').toLowerCase() === eqUserId.toLowerCase())
        if (eqStatus) results = results.filter((k) => (k.status || '').toLowerCase() === eqStatus.toLowerCase())
        if (eqHash) results = results.filter((k) => (k.secret_hash || '').toLowerCase() === eqHash.toLowerCase())
        if (eqRevokedAt === 'is.null') results = results.filter((k) => k.revoked_at == null || k.revoked_at === '' || k.revoked_at === 'null')
        if (results.length === 0 && (eqUserId || !eqId) && !eqHash) { // a key lookup by hash returns exact matches only
          const defaultKeys = [
            {
              id: 'key-1',
              user_id: eqUserId || 'usr_demo_customer',
              organization_id: 'org_inferxe_dev',
              name: 'Production Backend API',
              key_prefix: 'inf_demo_live_',
              environment: 'live',
              is_active: true,
              status: 'active',
              created_at: '2026-10-01T09:00:00.000Z',
              last_used_at: null,
              expires_at: null,
              revoked_at: null,
            },
            {
              id: 'key-2',
              user_id: eqUserId || 'usr_demo_customer',
              organization_id: 'org_inferxe_dev',
              name: 'Staging Evaluation Key',
              key_prefix: 'inf_demo_test_',
              environment: 'test',
              is_active: true,
              status: 'active',
              created_at: '2026-10-06T11:30:00.000Z',
              last_used_at: null,
              expires_at: null,
              revoked_at: null,
            },
          ]
          store.api_keys.push(...defaultKeys)
          results = defaultKeys
        }
        if (limit > 0) results = results.slice(0, limit)
        return sendResponse(res, 200, isSingleObject ? (results[0] || null) : results)
      }

      if (req.method === 'POST') {
        const body = extractItemBody(await readJson(req))
        const row = {
          id: body.id || crypto.randomUUID(),
          status: 'active',
          revoked_at: null,
          created_at: new Date().toISOString(),
          ...body,
        }
        row.status = row.status || 'active'
        row.revoked_at = row.revoked_at || null
        store.api_keys.push(row)
        return sendResponse(res, 201, isSingleObject ? row : [row])
      }

      if (req.method === 'PATCH') {
        const body = extractItemBody(await readJson(req))
        const matched = store.api_keys.filter((k) => {
          if (eqId && (k.id || '').toLowerCase() !== eqId.toLowerCase()) return false
          if (eqUserId && (k.user_id || '').toLowerCase() !== eqUserId.toLowerCase()) return false
          if (eqStatus && (k.status || '').toLowerCase() !== eqStatus.toLowerCase()) return false
          if (eqRevokedAt === 'is.null' && k.revoked_at != null && k.revoked_at !== '' && k.revoked_at !== 'null') return false
          return true
        })
        for (const m of matched) {
          Object.assign(m, body)
        }
        return sendResponse(res, 200, isSingleObject ? (matched[0] || null) : matched)
      }

      if (req.method === 'DELETE') {
        const deleted = []
        store.api_keys = store.api_keys.filter((k) => {
          if (eqId && (k.id || '').toLowerCase() === eqId.toLowerCase()) {
            if (!eqUserId || (k.user_id || '').toLowerCase() === eqUserId.toLowerCase()) {
              deleted.push(k)
              return false
            }
          }
          return true
        })
        return sendResponse(res, 200, isSingleObject ? (deleted[0] || null) : deleted)
      }
    }

    if (table === 'customer_workspace_files') {
      if (!store.customer_workspace_files) store.customer_workspace_files = []
      const eqVal = (k) => {
        const v = searchParams.get(k)
        return v && v.startsWith('eq.') ? v.slice(3) : null
      }
      const eqUserId = eqVal('user_id')
      const eqFolder = eqVal('folder_path')
      const eqName = eqVal('name')
      const eqId = eqVal('id')
      const eqIsFolder = eqVal('is_folder')

      const matches = (row) => {
        if (eqUserId && row.user_id !== eqUserId) return false
        if (eqFolder !== null && row.folder_path !== eqFolder) return false
        if (eqName !== null && row.name !== eqName) return false
        if (eqId && row.id !== eqId) return false
        if (eqIsFolder !== null && String(row.is_folder) !== String(eqIsFolder)) return false
        return true
      }

      if (req.method === 'GET') {
        const rows = store.customer_workspace_files.filter(matches)
        return sendResponse(res, 200, isSingleObject ? (rows[0] || null) : rows)
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        const items = Array.isArray(body) ? body : [body]
        const saved = []
        for (const item of items) {
          const existingIdx = store.customer_workspace_files.findIndex(
            (r) => r.user_id === item.user_id && r.path === item.path,
          )
          const record = {
            id: existingIdx >= 0 ? store.customer_workspace_files[existingIdx].id : crypto.randomUUID(),
            created_at: existingIdx >= 0 ? store.customer_workspace_files[existingIdx].created_at : new Date().toISOString(),
            ...item,
          }
          if (existingIdx >= 0) store.customer_workspace_files[existingIdx] = record
          else store.customer_workspace_files.push(record)
          saved.push(record)
        }
        return sendResponse(res, 201, isSingleObject ? saved[0] : saved)
      }

      if (req.method === 'DELETE') {
        const deleted = store.customer_workspace_files.filter(matches)
        store.customer_workspace_files = store.customer_workspace_files.filter((r) => !matches(r))
        return sendResponse(res, 200, isSingleObject ? (deleted[0] || null) : deleted)
      }
    }

    if (table === 'rpc/customer_storage_used_bytes') {
      const body = await readJson(req).catch(() => ({}))
      const uid = body?.p_user_id || body?.user_id
      const files = (store.customer_workspace_files || []).filter((f) => !f.is_folder && (!uid || f.user_id === uid))
      const total = files.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0)
      return sendResponse(res, 200, total)
    }

    // Like a database without migration 043: the API then falls back to gpu_listings.
    if (table === 'customer_gpu_catalog') {
      return sendResponse(res, 404, { code: 'PGRST205', message: "Could not find the table 'public.customer_gpu_catalog' in the schema cache" })
    }

    // Default fallback for any other table
    if (req.method === 'GET') {
      const records = store[table] || []
      return sendResponse(res, 200, isSingleObject ? records[0] || null : records)
    }

    return sendResponse(res, 200, [])
  }
}
