import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'

// Migration 050 in the local Supabase REST mock: support_tickets and support_ticket_messages through the real
// supabase-js client, served on loopback. The mock must answer like the database: defaults, checks, foreign keys,
// updated_at on update, cascade on delete, and no update/delete on messages.

const savedEnv = process.env.INFERXE_LOCAL_MOCK_SUPABASE
process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
const { createMockSupabaseMiddleware } = await import('../dev/mockSupabaseRest.js')
const mock = createMockSupabaseMiddleware()
if (savedEnv === undefined) delete process.env.INFERXE_LOCAL_MOCK_SUPABASE
else process.env.INFERXE_LOCAL_MOCK_SUPABASE = savedEnv

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
let server
let db

test.before(async () => {
  server = http.createServer((req, res) => mock(req, res, () => { res.statusCode = 404; res.end('{}') }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  db = createClient(`http://127.0.0.1:${server.address().port}`, 'local-mock-service-key', {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  for (const userId of ['st-a', 'st-b']) {
    const { error } = await db.from('profiles').upsert({ user_id: userId, email: `${userId}@example.test`, full_name: userId, role: 'customer', status: 'active' })
    assert.equal(error, null)
  }
})

test.after(() => new Promise((resolve) => server.close(resolve)))

const newTicket = (fields = {}) =>
  db.from('support_tickets').insert({ user_id: 'st-a', subject: 'Billing question', category: 'billing', ...fields }).select().single()
const newMessage = (ticketId, fields = {}) =>
  db.from('support_ticket_messages').insert({ ticket_id: ticketId, author_type: 'customer', author_id: 'st-a', body: 'Hello', ...fields }).select().single()
const codeOf = async (query) => (await query).error?.code ?? 'allowed'

test('insert applies the migration defaults: uuid id, portal llm, status open, timestamps', async () => {
  const { data, error } = await newTicket()
  assert.equal(error, null)
  assert.match(data.id, UUID_RE)
  assert.equal(data.portal, 'llm')
  assert.equal(data.status, 'open')
  assert.ok(!Number.isNaN(Date.parse(data.created_at)))
  assert.equal(data.updated_at, data.created_at)
  assert.deepEqual(Object.keys(data).sort(), ['category', 'created_at', 'id', 'portal', 'status', 'subject', 'updated_at', 'user_id'])
})

test('ticket checks: category, status, portal, subject 3-200, required columns, known profile', async () => {
  const categories = await Promise.all(['billing', 'api_keys', 'models', 'playground', 'account', 'other', 'refund', 'Billing']
    .map((category) => codeOf(newTicket({ category }))))
  assert.deepEqual(categories, ['allowed', 'allowed', 'allowed', 'allowed', 'allowed', 'allowed', '23514', '23514'])
  const statuses = await Promise.all(['open', 'in_progress', 'resolved', 'closed', 'pending'].map((status) => codeOf(newTicket({ status }))))
  assert.deepEqual(statuses, ['allowed', 'allowed', 'allowed', 'allowed', '23514'])
  assert.equal(await codeOf(newTicket({ portal: 'gpu' })), '23514')
  const subjects = await Promise.all(['ab', 'abc', 'x'.repeat(200), 'x'.repeat(201), '😀😀😀'].map((subject) => codeOf(newTicket({ subject }))))
  assert.deepEqual(subjects, ['23514', 'allowed', 'allowed', '23514', 'allowed'], 'length counts characters, as PostgreSQL does')
  assert.equal(await codeOf(newTicket({ subject: null })), '23502')
  assert.equal(await codeOf(newTicket({ category: undefined, user_id: 'st-a' })), '23502')
  assert.equal(await codeOf(newTicket({ portal: null })), '23502', 'an explicit NULL does not fall back to the default')
  assert.equal(await codeOf(newTicket({ user_id: 'no-such-user' })), '23503')
})

test('select filters with eq and orders by the order parameter', async () => {
  const first = (await newTicket({ user_id: 'st-b', subject: 'First' })).data
  await new Promise((resolve) => setTimeout(resolve, 5))
  const second = (await newTicket({ user_id: 'st-b', subject: 'Second' })).data
  const newest = await db.from('support_tickets').select('id, subject').eq('user_id', 'st-b').order('created_at', { ascending: false })
  assert.equal(newest.error, null)
  assert.deepEqual(newest.data.map((t) => t.id), [second.id, first.id])
  assert.deepEqual(Object.keys(newest.data[0]).sort(), ['id', 'subject'], 'a column list returns only those columns (no user_id)')
  const oldest = await db.from('support_tickets').select('id').eq('user_id', 'st-b').order('created_at', { ascending: true })
  assert.deepEqual(oldest.data.map((t) => t.id), [first.id, second.id])
  const one = await db.from('support_tickets').select('*').eq('id', first.id).eq('user_id', 'st-b').maybeSingle()
  assert.equal(one.data.subject, 'First')
  const otherUser = await db.from('support_tickets').select('*').eq('id', first.id).eq('user_id', 'st-a').maybeSingle()
  assert.equal(otherUser.data, null, 'another customer filter finds nothing')
})

test('update sets updated_at, keeps created_at, validates, and needs a filter', async () => {
  const ticket = (await newTicket()).data
  await new Promise((resolve) => setTimeout(resolve, 5))
  const updated = await db.from('support_tickets').update({ status: 'in_progress', updated_at: '2000-01-01T00:00:00.000Z' })
    .eq('id', ticket.id).select().single()
  assert.equal(updated.error, null)
  assert.equal(updated.data.status, 'in_progress')
  assert.equal(updated.data.created_at, ticket.created_at)
  assert.ok(updated.data.updated_at > ticket.updated_at, 'the trigger overrides any updated_at given')

  assert.equal(await codeOf(db.from('support_tickets').update({ status: 'pending' }).eq('id', ticket.id)), '23514')
  assert.equal(await codeOf(db.from('support_tickets').update({ user_id: 'no-such-user' }).eq('id', ticket.id)), '23503')
  const unchanged = await db.from('support_tickets').select('status, user_id').eq('id', ticket.id).single()
  assert.deepEqual(unchanged.data, { status: 'in_progress', user_id: 'st-a' }, 'a refused update changes nothing')

  assert.equal(await codeOf(db.from('support_tickets').update({ status: 'closed' }).neq('id', 'x')), '21000')
})

test('messages: insert with defaults, checks, foreign key, ordered thread', async () => {
  const ticket = (await newTicket()).data
  const first = await newMessage(ticket.id)
  assert.equal(first.error, null)
  assert.match(first.data.id, UUID_RE)
  assert.ok(!Number.isNaN(Date.parse(first.data.created_at)))
  await new Promise((resolve) => setTimeout(resolve, 5))
  await newMessage(ticket.id, { author_type: 'admin', author_id: 'admin-1', body: 'Reply' })
  const thread = await db.from('support_ticket_messages').select('author_type, body').eq('ticket_id', ticket.id).order('created_at', { ascending: true })
  assert.deepEqual(thread.data, [{ author_type: 'customer', body: 'Hello' }, { author_type: 'admin', body: 'Reply' }])

  const authorTypes = await Promise.all(['customer', 'admin', 'system'].map((author_type) => codeOf(newMessage(ticket.id, { author_type }))))
  assert.deepEqual(authorTypes, ['allowed', 'allowed', '23514'])
  const bodies = await Promise.all(['', 'x', 'x'.repeat(5000), 'x'.repeat(5001)].map((body) => codeOf(newMessage(ticket.id, { body }))))
  assert.deepEqual(bodies, ['23514', 'allowed', 'allowed', '23514'])
  const authorIds = await Promise.all(['', 'a'.repeat(128), 'a'.repeat(129)].map((author_id) => codeOf(newMessage(ticket.id, { author_id }))))
  assert.deepEqual(authorIds, ['23514', 'allowed', '23514'])
  assert.equal(await codeOf(newMessage(ticket.id, { body: null })), '23502')
  assert.equal(await codeOf(newMessage('00000000-0000-4000-8000-000000000000')), '23503')
})

test('messages cannot be updated or deleted (service_role has SELECT and INSERT only)', async () => {
  const ticket = (await newTicket()).data
  const message = (await newMessage(ticket.id)).data
  assert.equal(await codeOf(db.from('support_ticket_messages').update({ body: 'edited' }).eq('id', message.id)), '42501')
  assert.equal(await codeOf(db.from('support_ticket_messages').delete().eq('id', message.id)), '42501')
  const still = await db.from('support_ticket_messages').select('body').eq('id', message.id).single()
  assert.equal(still.data.body, 'Hello')
})

test('deleting a ticket deletes its messages only; an unfiltered delete is refused', async () => {
  const doomed = (await newTicket()).data
  const kept = (await newTicket()).data
  await newMessage(doomed.id)
  await newMessage(doomed.id, { author_type: 'admin', author_id: 'admin-1' })
  await newMessage(kept.id)

  assert.equal(await codeOf(db.from('support_tickets').delete().neq('id', 'x')), '21000')
  const deleted = await db.from('support_tickets').delete().eq('id', doomed.id)
  assert.equal(deleted.error, null)

  assert.equal((await db.from('support_tickets').select('id').eq('id', doomed.id)).data.length, 0)
  assert.equal((await db.from('support_ticket_messages').select('id').eq('ticket_id', doomed.id)).data.length, 0)
  assert.equal((await db.from('support_tickets').select('id').eq('id', kept.id)).data.length, 1)
  assert.equal((await db.from('support_ticket_messages').select('id').eq('ticket_id', kept.id)).data.length, 1)
})

test('profiles GET: user_id in.(...) returns exactly the listed ids (plain or quoted); eq. unchanged', async () => {
  const ids = async (query) => (await query).data.map((p) => p.user_id).sort()
  assert.deepEqual(await ids(db.from('profiles').select('user_id, email, full_name').in('user_id', ['st-a', 'st-b', 'nobody'])), ['st-a', 'st-b'])
  assert.deepEqual(await ids(db.from('profiles').select('user_id').in('user_id', ['st-b'])), ['st-b'])
  assert.deepEqual(await ids(db.from('profiles').select('user_id').in('user_id', ['nobody'])), [])
  const quoted = await fetch(`${db.supabaseUrl}/rest/v1/profiles?user_id=${encodeURIComponent('in.("st-a")')}`, { headers: { apikey: 'k' } })
  assert.deepEqual((await quoted.json()).map((p) => p.user_id), ['st-a'])
  const row = (await db.from('profiles').select('*').eq('user_id', 'st-a').single()).data
  assert.equal(row.email, 'st-a@example.test')
  assert.deepEqual(await ids(db.from('profiles').select('user_id').eq('user_id', 'nobody')), [])
})
