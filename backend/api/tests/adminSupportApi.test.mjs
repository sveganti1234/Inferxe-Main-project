/**
 * Admin support tickets API (migration 050) through the real API middleware and verifyAdminRequest: signed admin
 * tokens, the session and role-permission lookups, users:view for reads and users:manage for writes. Ticket data
 * lives in the local Supabase REST mock on loopback; only the admin session tables, audit_logs and notifications are
 * answered by the test (the mock does not hold admin sessions and refuses the notifications table).
 */
import '../../tests/support/networkGuard.mjs'
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'

const SECRET = 's'.repeat(48)
process.env.ADMIN_SESSION_SECRET = SECRET
const savedMock = process.env.INFERXE_LOCAL_MOCK_SUPABASE
process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
const { createMockSupabaseMiddleware } = await import('../../dev/mockSupabaseRest.js')
const { createSupabaseApiMiddleware } = await import('../supabaseApi.js')
const { createAdminToken, createAdminAuthMiddleware } = await import('../../auth/adminAuth.js')
const { createSSOAuthMiddleware } = await import('../../auth/ssoAuth.js')
const { createCustomerAuthMiddleware } = await import('../../auth/customerAuth.js')
const mock = createMockSupabaseMiddleware()
if (savedMock === undefined) delete process.env.INFERXE_LOCAL_MOCK_SUPABASE
else process.env.INFERXE_LOCAL_MOCK_SUPABASE = savedMock

const ADMIN_ID = '7d3f2c1e-5b4a-4c3d-9e8f-0a1b2c3d4e5f'
const SESSION_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const MISSING = '00000000-0000-4000-8000-000000000000'
const BASE = '/api/admin/support-tickets'
const notifications = []
let server
let baseUrl
let db
let current // the client the API uses for the next request
let superadmin // created in test.before, once the base client exists

// One client per admin scenario: role permissions are cached per client object.
function adminClient({ role = 'superadmin', permissions = null, missingTables = false } = {}) {
  const session = { id: SESSION_ID, admin_user_id: ADMIN_ID, session_version: 1, revoked_at: null,
    expires_at: new Date(Date.now() + 3600_000).toISOString(), created_at: new Date().toISOString() }
  const adminRow = { id: ADMIN_ID, email: 'support-admin@example.test', full_name: 'Support Admin', role, is_active: true, session_version: 1 }
  const canned = (rows, error = null) => {
    const b = {}
    for (const m of ['select', 'eq', 'in', 'order', 'limit', 'insert', 'update', 'is', 'gt']) b[m] = () => b
    b.maybeSingle = async () => ({ data: error ? null : rows[0] ?? null, error })
    b.single = b.maybeSingle
    b.then = (resolve, reject) => Promise.resolve({ data: error ? null : rows, error }).then(resolve, reject)
    return b
  }
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        if (table === 'admin_sessions') return canned([session])
        if (table === 'admin_users') return canned([adminRow])
        if (table === 'admin_role_permissions') return canned((permissions || []).map((p) => ({ permission_id: p })))
        if (table === 'audit_logs') return canned([])
        if (table === 'notifications') {
          return { insert: async (row) => { notifications.push(row); return { data: row, error: null } } }
        }
        if (missingTables && table.startsWith('support_')) {
          return canned([], { code: 'PGRST205', message: `Could not find the table 'public.${table}'` })
        }
        return target.from(table)
      }
    },
  })
}

function adminToken(role = 'superadmin', secret = SECRET) {
  const now = Math.floor(Date.now() / 1000)
  return createAdminToken({ sub: ADMIN_ID, sid: SESSION_ID, sv: 1, role, email: 'support-admin@example.test', iat: now, exp: now + 3600 }, secret)
}

test.before(async () => {
  server = http.createServer((req, res) => {
    mock(req, res, () => {
      // Customer routes use the test verifier (token = user id); admin routes the real verifyAdminRequest.
      const authenticate = async (r) => ({ sub: String(r.headers.authorization || '').replace('Bearer ', '') })
      createSupabaseApiMiddleware({ supabase: current, authenticate })(req, res, () => { res.statusCode = 404; res.end('{}') })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
  db = createClient(baseUrl, 'local-mock-service-key', { auth: { persistSession: false, autoRefreshToken: false } })
  superadmin = adminClient()
  for (const [userId, name] of [['as-a', 'Asha Customer'], ['as-b', 'Bala Customer']]) {
    const { error } = await db.from('profiles').upsert({ user_id: userId, email: `${userId}@example.test`, full_name: name, role: 'customer', status: 'active' })
    assert.equal(error, null)
  }
})

test.after(() => new Promise((resolve) => server.close(resolve)))

async function call(client, token, method, path, body) {
  current = client
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null, text }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function seedTicket(userId, subject, status = 'open') {
  const ticket = (await db.from('support_tickets').insert({ user_id: userId, subject, category: 'billing', status }).select().single()).data
  await db.from('support_ticket_messages').insert({ ticket_id: ticket.id, author_type: 'customer', author_id: userId, body: `About ${subject}` })
  return ticket
}
const stored = async (id) => (await db.from('support_tickets').select('*').eq('id', id).single()).data
const storedMessages = async (id) => (await db.from('support_ticket_messages').select('*').eq('ticket_id', id).order('created_at')).data

const superToken = adminToken()

test('list: every ticket, most recently updated first, with customer email and name; status filter', async () => {
  const older = await seedTicket('as-a', 'List older')
  await sleep(5)
  const newer = await seedTicket('as-b', 'List newer', 'resolved')
  await sleep(5)
  await db.from('support_tickets').update({ status: 'open' }).eq('id', older.id) // older is now the most recently updated

  const listed = await call(superadmin, superToken, 'GET', BASE)
  assert.equal(listed.status, 200)
  const ids = listed.body.tickets.map((t) => t.id)
  assert.ok(ids.indexOf(older.id) < ids.indexOf(newer.id), 'sorted by updated_at, newest first')
  const row = listed.body.tickets.find((t) => t.id === older.id)
  assert.deepEqual(row.customer, { user_id: 'as-a', email: 'as-a@example.test', full_name: 'Asha Customer' })
  assert.deepEqual(Object.keys(row).sort(), ['category', 'created_at', 'customer', 'id', 'portal', 'status', 'subject', 'updated_at'])

  const resolved = await call(superadmin, superToken, 'GET', `${BASE}?status=resolved`)
  assert.equal(resolved.status, 200)
  assert.ok(resolved.body.tickets.length >= 1 && resolved.body.tickets.every((t) => t.status === 'resolved'))
  assert.ok(resolved.body.tickets.some((t) => t.id === newer.id))
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}?status=pending`)).status, 400)
})

test('detail: ticket, customer and messages oldest first; 404 unknown; 400 invalid id', async () => {
  const ticket = await seedTicket('as-a', 'Detail thread')
  await sleep(5)
  await db.from('support_ticket_messages').insert({ ticket_id: ticket.id, author_type: 'admin', author_id: 'someone-else', body: 'Second' })
  const detail = await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.ticket.customer.email, 'as-a@example.test')
  assert.deepEqual(detail.body.messages.map((m) => [m.author_type, m.body]), [['customer', 'About Detail thread'], ['admin', 'Second']])
  assert.deepEqual(Object.keys(detail.body.messages[0]).sort(), ['author_id', 'author_type', 'body', 'created_at', 'id'])

  const missing = await call(superadmin, superToken, 'GET', `${BASE}/${MISSING}`)
  assert.equal(missing.status, 404)
  for (const bad of ['not-a-uuid', '1234', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz']) {
    assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${bad}`)).status, 400, bad)
  }
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}/history`)).status, 404)
})

test('reply: author is the verified admin (body ids ignored), open becomes in_progress, customer notified', async () => {
  const ticket = await seedTicket('as-a', 'Reply flow')
  const before = await stored(ticket.id)
  const start = notifications.length
  await sleep(5)
  const replied = await call(superadmin, superToken, 'POST', `${BASE}/${ticket.id}/messages`,
    { message: '  We fixed it.  ', author_id: 'spoofed-admin', admin_id: 'spoofed-admin', author_type: 'customer' })
  assert.equal(replied.status, 201, replied.text)
  assert.deepEqual([replied.body.message.author_type, replied.body.message.author_id, replied.body.message.body], ['admin', ADMIN_ID, 'We fixed it.'])
  assert.equal(replied.body.ticket.status, 'in_progress')
  const after = await stored(ticket.id)
  assert.equal(after.status, 'in_progress')
  assert.ok(after.updated_at > before.updated_at)
  const [, adminMessage] = await storedMessages(ticket.id)
  assert.deepEqual([adminMessage.author_type, adminMessage.author_id], ['admin', ADMIN_ID])

  const sent = notifications.slice(start)
  assert.equal(sent.length, 1)
  assert.deepEqual([sent[0].user_id, sent[0].notification_type, sent[0].related_entity_id, sent[0].title],
    ['as-a', 'SUPPORT_TICKET', ticket.id, 'New reply on your support ticket'])
})

test('reply keeps statuses other than open; validates the message; 404 unknown; 400 invalid id', async () => {
  for (const status of ['in_progress', 'resolved', 'closed']) {
    const ticket = await seedTicket('as-b', `Keep ${status}`, status)
    const replied = await call(superadmin, superToken, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Note' })
    assert.equal(replied.status, 201)
    assert.equal((await stored(ticket.id)).status, status)
  }
  const ticket = await seedTicket('as-b', 'Reply validation')
  for (const message of ['', '   ', 'x'.repeat(5001), null, 42]) {
    assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/${ticket.id}/messages`, { message })).status, 400, String(message))
  }
  assert.equal((await storedMessages(ticket.id)).length, 1, 'refused replies saved nothing')
  assert.equal((await stored(ticket.id)).status, 'open', 'refused replies changed nothing')
  assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/${MISSING}/messages`, { message: 'Hi' })).status, 404)
  assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/bad-id/messages`, { message: 'Hi' })).status, 400)
})

test('status changes: the four statuses only; customer notified on resolved and closed', async () => {
  const ticket = await seedTicket('as-a', 'Status flow')
  const start = notifications.length
  const patch = (body) => call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, body)

  assert.equal((await patch({ status: 'in_progress' })).body.ticket.status, 'in_progress')
  assert.equal(notifications.length, start, 'no notification for in_progress')
  const resolved = await patch({ status: 'resolved' })
  assert.equal(resolved.status, 200)
  assert.equal(resolved.body.ticket.status, 'resolved')
  const unchanged = await patch({ status: 'resolved' })
  assert.equal(unchanged.body.unchanged, true)
  assert.equal((await patch({ status: 'closed' })).body.ticket.status, 'closed')
  assert.equal((await patch({ status: 'open' })).body.ticket.status, 'open')
  const sent = notifications.slice(start)
  assert.deepEqual(sent.map((n) => n.title), ['Your support ticket was resolved', 'Your support ticket was closed'])
  assert.ok(sent.every((n) => n.user_id === 'as-a' && n.notification_type === 'SUPPORT_TICKET' && n.related_entity_id === ticket.id))

  for (const body of [{ status: 'pending' }, { status: '' }, {}, { status: 'closed', subject: 'renamed' }, { status: 'closed', user_id: 'as-b' }]) {
    assert.equal((await patch(body)).status, 400, JSON.stringify(body))
  }
  const after = await stored(ticket.id)
  assert.deepEqual([after.status, after.subject, after.user_id], ['open', 'Status flow', 'as-a'], 'refused changes changed nothing')
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${MISSING}`, { status: 'closed' })).status, 404)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/bad-id`, { status: 'closed' })).status, 400)
  assert.equal((await call(superadmin, superToken, 'DELETE', `${BASE}/${ticket.id}`)).status, 405)
})

test('an admin with users:view only can read but not reply or change status (403); without it, nothing', async () => {
  const ticket = await seedTicket('as-a', 'Permission check')
  const viewer = adminClient({ role: 'admin', permissions: ['dashboard:view', 'users:view'] })
  const token = adminToken('admin')
  assert.equal((await call(viewer, token, 'GET', BASE)).status, 200)
  assert.equal((await call(viewer, token, 'GET', `${BASE}/${ticket.id}`)).status, 200)
  assert.equal((await call(viewer, token, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Hi' })).status, 403)
  assert.equal((await call(viewer, token, 'PATCH', `${BASE}/${ticket.id}`, { status: 'closed' })).status, 403)
  assert.equal((await storedMessages(ticket.id)).length, 1)
  assert.equal((await stored(ticket.id)).status, 'open')

  const noUsers = adminClient({ role: 'admin', permissions: ['dashboard:view'] })
  assert.equal((await call(noUsers, token, 'GET', BASE)).status, 403)
  assert.equal((await call(noUsers, token, 'GET', `${BASE}/${ticket.id}`)).status, 403)

  const fullAdmin = adminClient({ role: 'admin' }) // no table rows: the in-code admin permissions (users:view, users:manage)
  assert.equal((await call(fullAdmin, token, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Hi' })).status, 201)
})

test('no token, forged tokens and customer tokens get 401/403 on every admin route and change nothing', async () => {
  const ticket = await seedTicket('as-a', 'Isolation')
  const customerJwt = `${Buffer.from('{"alg":"RS256","kid":"k"}').toString('base64url')}.${Buffer.from('{"sub":"as-a","token_use":"id"}').toString('base64url')}.sig`
  const tokens = [undefined, 'as-a', 'x.y.z', customerJwt, adminToken('superadmin', 'x'.repeat(48)), adminToken('customer')]
  const start = notifications.length
  for (const token of tokens) {
    for (const [method, path, body] of [
      ['GET', BASE], ['GET', `${BASE}/${ticket.id}`],
      ['POST', `${BASE}/${ticket.id}/messages`, { message: 'Hi' }], ['PATCH', `${BASE}/${ticket.id}`, { status: 'closed' }],
    ]) {
      const result = await call(superadmin, token, method, path, body)
      assert.ok(result.status === 401 || result.status === 403, `${method} ${path} with ${String(token).slice(0, 12)} -> ${result.status}`)
      assert.ok(!result.text.includes('Isolation'), 'no ticket data in the refusal')
    }
  }
  assert.equal((await storedMessages(ticket.id)).length, 1)
  assert.equal((await stored(ticket.id)).status, 'open')
  assert.equal(notifications.length, start)

  // The customer API does not show another customer's ticket, nor the admin fields of their own.
  assert.equal((await call(superadmin, 'as-b', 'GET', `/api/customer/support-tickets/${ticket.id}`)).status, 404)
  const own = await call(superadmin, 'as-a', 'GET', `/api/customer/support-tickets/${ticket.id}`)
  assert.equal(own.status, 200)
  assert.ok(!own.text.includes('author_id') && !Object.hasOwn(own.body.ticket, 'customer') && !own.text.includes('@example.test'))
})

test('before migration 050 the routes answer 409 MIGRATION_050_REQUIRED', async () => {
  const before050 = adminClient({ missingTables: true })
  for (const [method, path, body] of [['GET', BASE], ['GET', `${BASE}/${MISSING}`], ['PATCH', `${BASE}/${MISSING}`, { status: 'closed' }]]) {
    const result = await call(before050, superToken, method, path, body)
    assert.equal(result.status, 409, `${method} ${path}`)
    assert.equal(result.body.code, 'MIGRATION_050_REQUIRED')
  }
})

// The real servers put the SSO, customer and admin-auth middleware in front of the API middleware. Same order
// as auth/adminAuthServer.mjs and frontend/vite.config.ts (dev and preview); the next test checks those files.
test('through the full server middleware chain every support route reaches the API, still admin-verified', async () => {
  const sso = createSSOAuthMiddleware()
  const customer = createCustomerAuthMiddleware()
  const adminAuth = createAdminAuthMiddleware({ getSupabaseClient: () => current })
  const chain = http.createServer((req, res) => {
    mock(req, res, () => sso(req, res, () => customer(req, res, () => adminAuth(req, res, () =>
      createSupabaseApiMiddleware({ supabase: current })(req, res, () => { res.statusCode = 404; res.end('{"chain":"end"}') })))))
  })
  await new Promise((resolve) => chain.listen(0, '127.0.0.1', resolve))
  const chainUrl = `http://127.0.0.1:${chain.address().port}`
  const send = async (token, method, path, body) => {
    current = superadmin
    const r = await fetch(`${chainUrl}${path}`, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, text, body: text ? JSON.parse(text) : null }
  }
  try {
    const ticket = await seedTicket('as-a', 'Chain ticket')
    const list = await send(superToken, 'GET', BASE)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.tickets.find((t) => t.id === ticket.id).customer,
      { user_id: 'as-a', email: 'as-a@example.test', full_name: 'Asha Customer' })
    const detail = await send(superToken, 'GET', `${BASE}/${ticket.id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.body.ticket.customer.email, 'as-a@example.test')
    assert.equal((await send(superToken, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Via chain' })).status, 201)
    assert.equal((await send(superToken, 'PATCH', `${BASE}/${ticket.id}`, { status: 'resolved' })).status, 200)
    assert.equal((await stored(ticket.id)).status, 'resolved')

    // Admin verification still applies behind the pass-through.
    for (const token of [undefined, 'as-a', adminToken('superadmin', 'x'.repeat(48))]) {
      for (const [method, path, body] of [['GET', BASE], ['GET', `${BASE}/${ticket.id}`],
        ['POST', `${BASE}/${ticket.id}/messages`, { message: 'x' }], ['PATCH', `${BASE}/${ticket.id}`, { status: 'closed' }]]) {
        const r = await send(token, method, path, body)
        assert.ok(r.status === 401 || r.status === 403, `${method} ${path} -> ${r.status}`)
      }
    }
    assert.equal((await stored(ticket.id)).status, 'resolved')
    assert.equal((await storedMessages(ticket.id)).length, 2)

    // The pass-through is exact: a look-alike path is still answered by the admin-auth middleware, not the API.
    const lookalike = await send(superToken, 'GET', '/api/admin/support-ticketsx')
    assert.notEqual(lookalike.status, 200)
    assert.ok(!lookalike.text.includes('tickets'))
  } finally {
    await new Promise((resolve) => chain.close(resolve))
  }
})

test('server and Vite (dev and preview) use that middleware order', async () => {
  const { readFile } = await import('node:fs/promises')
  const order = ['createMockSupabaseMiddleware', 'createSSOAuthMiddleware', 'createCustomerAuthMiddleware', 'createAdminAuthMiddleware', 'createSupabaseApiMiddleware']
  const vite = await readFile(new URL('../../../frontend/vite.config.ts', import.meta.url), 'utf8')
  const uses = [...vite.matchAll(/server\.middlewares\.use\(\w+\.(create\w+)\(\)\)/g)].map((m) => m[1])
  assert.deepEqual(uses, [...order, ...order], 'configureServer and configurePreviewServer')
  const server = await readFile(new URL('../../auth/adminAuthServer.mjs', import.meta.url), 'utf8')
  const nested = server.slice(server.indexOf('http.createServer('))
  const names = { mockSupabaseMiddleware: order[0], ssoMiddleware: order[1], customerMiddleware: order[2], adminMiddleware: order[3], supabaseApiMiddleware: order[4] }
  const calls = [...nested.matchAll(/(\w+Middleware)\(req, res,/g)].map((m) => names[m[1]]).slice(0, 5)
  assert.deepEqual(calls, order)
})
