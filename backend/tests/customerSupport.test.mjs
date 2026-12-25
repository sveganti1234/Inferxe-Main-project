import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'

// Customer support tickets end to end: the real customer API handler against the local Supabase REST mock
// (migration 050's tables), served on loopback. The client is wrapped only to record notifications (the mock
// refuses the notifications table) and to make one first-message insert fail.

const savedEnv = process.env.INFERXE_LOCAL_MOCK_SUPABASE
process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
const { createMockSupabaseMiddleware } = await import('../dev/mockSupabaseRest.js')
const { handleCustomerApi } = await import('../api/supabaseApi.js')
const mock = createMockSupabaseMiddleware()
if (savedEnv === undefined) delete process.env.INFERXE_LOCAL_MOCK_SUPABASE
else process.env.INFERXE_LOCAL_MOCK_SUPABASE = savedEnv

// Test-only verifier: the bearer token is the user id. Production always verifies the Cognito token.
const authenticate = async (req) => {
  const sub = String(req.headers.authorization || '').replace('Bearer ', '')
  if (!sub) throw new Error('missing token')
  return { sub }
}

const USERS = ['cs-a', 'cs-b', 'cs-list', 'cs-limit', 'cs-dup', 'cs-race', 'cs-orphan', 'cs-reopen', 'cs-closed', 'cs-notify']
const notifications = []
let failNextMessageInsert = false
let server
let baseUrl
let db // the plain client, for test setup and checks
let supabase // what the handler uses

test.before(async () => {
  server = http.createServer((req, res) => {
    mock(req, res, () => {
      const path = req.url.split('?')[0]
      if (path.startsWith('/api/customer')) return handleCustomerApi(req, res, path, { authenticate, supabase })
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
  db = createClient(baseUrl, 'local-mock-service-key', { auth: { persistSession: false, autoRefreshToken: false } })
  supabase = new Proxy(db, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        if (table === 'notifications') {
          return { insert: async (row) => { notifications.push(row); return { data: row, error: null } } }
        }
        const builder = target.from(table)
        if (table === 'support_ticket_messages' && failNextMessageInsert) {
          failNextMessageInsert = false
          builder.insert = () => ({ select: () => ({ single: async () => ({ data: null, error: { message: 'simulated insert failure' } }) }) })
        }
        return builder
      }
    },
  })
  for (const userId of USERS) {
    const { error } = await db.from('profiles').upsert({
      user_id: userId, email: `${userId}@example.test`, full_name: userId, role: 'customer', status: 'active',
    })
    assert.equal(error, null)
  }
})

test.after(() => new Promise((resolve) => server.close(resolve)))

async function api(user, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${user}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: JSON.parse(text), text }
}

const BASE = '/api/customer/support-tickets'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const create = (user, fields = {}) =>
  api(user, 'POST', BASE, { subject: 'API key not working', category: 'api_keys', message: 'My key returns 401.', ...fields })
const reply = (user, id, message = 'Any update?') => api(user, 'POST', `${BASE}/${id}/messages`, { message })
const ticketsOf = async (userId) => (await db.from('support_tickets').select('*').eq('user_id', userId)).data
const messagesOf = async (ticketId) => (await db.from('support_ticket_messages').select('*').eq('ticket_id', ticketId)).data

test('create returns the ticket and its first message, trimmed, with customer-safe fields only', async () => {
  const created = await create('cs-a', { subject: '  Billing   question  ', category: ' billing ', message: '  Charged twice.  ' })
  assert.equal(created.status, 201)
  assert.equal(created.body.ok, true)
  const { ticket, messages } = created.body
  assert.deepEqual(Object.keys(ticket).sort(), ['category', 'created_at', 'id', 'status', 'subject', 'updated_at'])
  assert.equal(ticket.subject, 'Billing   question')
  assert.equal(ticket.category, 'billing')
  assert.equal(ticket.status, 'open')
  assert.equal(messages.length, 1)
  assert.deepEqual(Object.keys(messages[0]).sort(), ['author_type', 'body', 'created_at', 'id'])
  assert.deepEqual([messages[0].author_type, messages[0].body], ['customer', 'Charged twice.'])
  assert.ok(!created.text.includes('user_id') && !created.text.includes('author_id'), 'no owner or author ids in the response')

  const [stored] = (await ticketsOf('cs-a')).filter((t) => t.id === ticket.id)
  assert.equal(stored.user_id, 'cs-a')
  const [storedMessage] = await messagesOf(ticket.id)
  assert.equal(storedMessage.author_id, 'cs-a')
})

test('the owner comes from the token, never from the request body', async () => {
  const created = await create('cs-a', { subject: 'Owner spoof attempt', user_id: 'cs-b', author_id: 'cs-b' })
  assert.equal(created.status, 201)
  const [stored] = (await ticketsOf('cs-a')).filter((t) => t.id === created.body.ticket.id)
  assert.equal(stored.user_id, 'cs-a')
  assert.equal((await messagesOf(created.body.ticket.id))[0].author_id, 'cs-a')
  assert.ok(!(await ticketsOf('cs-b')).some((t) => t.id === created.body.ticket.id))
})

test('validation: subject 3-200, known category, message 1-5000 (after trimming)', async () => {
  const cases = [
    { subject: 'ab' }, { subject: '   ' }, { subject: 'x'.repeat(201) }, { subject: 42 },
    { category: 'refund' }, { category: '' }, { category: undefined },
    { message: '' }, { message: '    ' }, { message: 'x'.repeat(5001) }, { message: null },
  ]
  for (const fields of cases) {
    const result = await create('cs-b', { subject: 'Valid subject', ...fields })
    assert.equal(result.status, 400, JSON.stringify(fields))
    assert.equal(result.body.ok, false)
  }
  assert.equal((await create('cs-b', { subject: 'abc', message: 'x' })).status, 201, 'the minimums are allowed')
  assert.equal((await create('cs-b', { subject: 'y'.repeat(200), message: 'x'.repeat(5000) })).status, 201, 'the maximums are allowed')
  assert.equal((await ticketsOf('cs-b')).length, 2, 'refused requests created nothing')
})

test('list returns only the caller\'s tickets, newest first', async () => {
  const first = await create('cs-list', { subject: 'First ticket' })
  await sleep(5)
  const second = await create('cs-list', { subject: 'Second ticket' })
  await create('cs-b', { subject: 'Someone else' })
  const listed = await api('cs-list', 'GET', BASE)
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.tickets.map((t) => t.id), [second.body.ticket.id, first.body.ticket.id])
  assert.ok(!listed.text.includes('user_id'))
  assert.equal((await api(null, 'GET', BASE)).status, 401, 'no token, no tickets')
})

test('detail returns the conversation oldest first; replies keep the order', async () => {
  const created = await create('cs-a', { subject: 'Thread order' })
  const id = created.body.ticket.id
  await sleep(5)
  await db.from('support_ticket_messages').insert({ ticket_id: id, author_type: 'admin', author_id: 'admin-1', body: 'We are on it.' })
  await sleep(5)
  const replied = await reply('cs-a', id, 'Thanks!')
  assert.equal(replied.status, 201)
  assert.deepEqual([replied.body.message.author_type, replied.body.message.body], ['customer', 'Thanks!'])

  const detail = await api('cs-a', 'GET', `${BASE}/${id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.ticket.id, id)
  assert.deepEqual(detail.body.messages.map((m) => [m.author_type, m.body]),
    [['customer', 'My key returns 401.'], ['admin', 'We are on it.'], ['customer', 'Thanks!']])
  assert.ok(!detail.text.includes('author_id') && !detail.text.includes('admin-1'), 'no admin identifiers')
})

test('another customer gets 404 for reading or replying, exactly like a missing ticket', async () => {
  const id = (await create('cs-a', { subject: 'Private ticket' })).body.ticket.id
  const missing = await api('cs-b', 'GET', `${BASE}/00000000-0000-4000-8000-000000000000`)
  const foreign = await api('cs-b', 'GET', `${BASE}/${id}`)
  assert.equal(foreign.status, 404)
  assert.deepEqual(foreign.body, missing.body)
  const foreignReply = await reply('cs-b', id, 'Let me in')
  assert.equal(foreignReply.status, 404)
  assert.deepEqual(foreignReply.body, missing.body)
  assert.equal((await messagesOf(id)).length, 1, 'the foreign reply was not saved')
})

test('ticket ids must be UUIDs (400); reply text is validated', async () => {
  for (const bad of ['not-a-uuid', '123', 'xyz%20or%201=1']) {
    assert.equal((await api('cs-a', 'GET', `${BASE}/${bad}`)).status, 400)
    assert.equal((await reply('cs-a', bad)).status, 400)
  }
  const id = (await create('cs-a', { subject: 'Reply validation' })).body.ticket.id
  assert.equal((await reply('cs-a', id, '   ')).status, 400)
  assert.equal((await reply('cs-a', id, 'x'.repeat(5001))).status, 400)
  assert.equal((await reply('cs-a', id, 'x'.repeat(5000))).status, 201)
})

test('a reply reopens a resolved ticket and updates updated_at', async () => {
  const created = (await create('cs-reopen')).body.ticket
  await db.from('support_tickets').update({ status: 'resolved' }).eq('id', created.id)
  const before = (await ticketsOf('cs-reopen'))[0].updated_at
  await sleep(5)
  const replied = await reply('cs-reopen', created.id, 'It broke again.')
  assert.equal(replied.status, 201)
  assert.equal(replied.body.ticket.status, 'open')
  assert.ok(replied.body.ticket.updated_at > before)

  await db.from('support_tickets').update({ status: 'in_progress' }).eq('id', created.id)
  assert.equal((await reply('cs-reopen', created.id)).body.ticket.status, 'in_progress', 'an in-progress ticket stays in progress')
})

test('a reply to a closed ticket is refused (409) and saves nothing', async () => {
  const id = (await create('cs-closed')).body.ticket.id
  await db.from('support_tickets').update({ status: 'closed' }).eq('id', id)
  const refused = await reply('cs-closed', id)
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, 'SUPPORT_TICKET_CLOSED')
  assert.equal((await messagesOf(id)).length, 1)
  assert.equal((await ticketsOf('cs-closed'))[0].status, 'closed')
})

test('10 active tickets are allowed, the 11th is refused (429); closed ones do not count', async () => {
  for (let i = 1; i <= 10; i += 1) {
    assert.equal((await create('cs-limit', { subject: `Limit ticket ${i}` })).status, 201)
  }
  const refused = await create('cs-limit', { subject: 'Limit ticket 11' })
  assert.equal(refused.status, 429)
  assert.equal(refused.body.code, 'SUPPORT_TICKET_LIMIT')
  assert.equal((await ticketsOf('cs-limit')).length, 10)

  const [oldest] = await ticketsOf('cs-limit')
  await db.from('support_tickets').update({ status: 'closed' }).eq('id', oldest.id)
  assert.equal((await create('cs-limit', { subject: 'Limit ticket 11' })).status, 201)
})

test('notifications: SUPPORT_TICKET for the owner on create and on reply', async () => {
  const start = notifications.length
  const id = (await create('cs-notify', { subject: 'Notify me' })).body.ticket.id
  await reply('cs-notify', id, 'Follow-up')
  const sent = notifications.slice(start)
  assert.equal(sent.length, 2)
  assert.ok(sent.every((n) => n.user_id === 'cs-notify' && n.notification_type === 'SUPPORT_TICKET' && n.related_entity_id === id))
  assert.equal(sent[0].title, 'Support ticket received')
  assert.equal(sent[1].title, 'Reply added to your support ticket')
})

test('duplicate submissions: a retry returns the same ticket; a double-click creates one ticket', async () => {
  const first = await create('cs-dup', { subject: 'Same request' })
  const retry = await create('cs-dup', { subject: 'Same request' })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.duplicate, true)
  assert.equal(retry.body.ticket.id, first.body.ticket.id)
  assert.equal((await ticketsOf('cs-dup')).length, 1)
  assert.equal((await create('cs-dup', { subject: 'Same request', message: 'Different text' })).status, 201,
    'a different message is a new ticket')

  const results = await Promise.all([create('cs-race', { subject: 'Double click' }), create('cs-race', { subject: 'Double click' })])
  const statuses = results.map((r) => r.status).sort()
  assert.ok(JSON.stringify(statuses) === '[201,409]' || JSON.stringify(statuses) === '[200,201]', `statuses ${statuses}`)
  assert.equal((await ticketsOf('cs-race')).length, 1)
})

test('if the first message fails, the ticket is removed (no orphan) and the error is generic', async () => {
  const start = notifications.length
  failNextMessageInsert = true
  const failed = await create('cs-orphan', { subject: 'Will fail' })
  assert.equal(failed.status, 503)
  assert.equal(failed.body.ok, false)
  assert.ok(!failed.text.includes('simulated'), 'internal errors are not shown to the customer')
  assert.deepEqual(await ticketsOf('cs-orphan'), [])
  assert.equal(notifications.length, start, 'no notification for a ticket that was not created')
  assert.equal((await create('cs-orphan', { subject: 'Will fail' })).status, 201, 'the customer can simply try again')
})

test('missing support tables (PGRST205 / 42P01) answer 503 SUPPORT_NOT_READY without leaking database internals', async () => {
  for (const dbCode of ['PGRST205', '42P01']) {
    const missingDb = {
      from(table) {
        const q = {
          select() { return q },
          eq() { return q },
          is() { return q },
          order() { return q },
          insert() { return q },
          update() { return q },
          delete() { return q },
          single() { return q },
          maybeSingle() {
            if (table === 'profiles') {
              return Promise.resolve({
                data: { user_id: 'cs-missing', role: 'customer', status: 'active', organization_id: null },
                error: null,
              })
            }
            return q
          },
          then(resolve) {
            if (table === 'profiles') {
              return Promise.resolve({
                data: [{ user_id: 'cs-missing', role: 'customer', status: 'active', organization_id: null }],
                error: null,
              }).then(resolve)
            }
            if (table === 'organization_members') {
              return Promise.resolve({ data: [], error: null }).then(resolve)
            }
            return Promise.resolve({
              data: null,
              error: { code: dbCode, message: "Could not find the table 'public.support_tickets' in the schema cache" },
            }).then(resolve)
          },
        }
        return q
      },
    }
    const req = { method: 'GET', url: '/api/customer/support-tickets', headers: { authorization: 'Bearer cs-missing' } }
    const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
    const origErr = console.error
    console.error = () => {}
    try {
      await handleCustomerApi(req, res, '/api/customer/support-tickets', { supabase: missingDb, authenticate })
    } finally {
      console.error = origErr
    }
    const parsed = JSON.parse(res.body)
    assert.equal(res.statusCode, 503, `dbCode=${dbCode}`)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.code, 'SUPPORT_NOT_READY')
    assert.ok(!res.body.includes('support_tickets'), 'must not leak table name')
    assert.ok(!res.body.includes('PGRST205'), 'must not leak PostgREST code')
    assert.ok(!res.body.includes('050'), 'must not leak migration number')
  }
})
