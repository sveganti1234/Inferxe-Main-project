/**
 * Admin support tickets (migration 050: public.support_tickets and public.support_ticket_messages).
 *
 *   GET   /api/admin/support-tickets?status=          every ticket, most recently updated first, with the customer's
 *                                                     email and name from profiles when available   (users:view)
 *   GET   /api/admin/support-tickets/:id              the ticket, its customer and its messages, oldest first (users:view)
 *   POST  /api/admin/support-tickets/:id/messages     reply {message}; an open ticket becomes in_progress, other statuses
 *                                                     are kept; the customer is notified (users:manage)
 *   PATCH /api/admin/support-tickets/:id              {status}: open/in_progress/resolved/closed; the customer is
 *                                                     notified when it is resolved or closed            (users:manage)
 *
 * Reached through handleAdminApi in backend/api/supabaseApi.js after verifyAdminRequest (reads users:view, writes
 * users:manage). A reply's author is always the verified admin session, never a field of the request body.
 */
import { readCustomerJsonBody } from '../auth/customerAuth.js'
import { insertCustomerNotificationSafe } from './supabaseApi.js'

const BASE = '/api/admin/support-tickets'
export const SUPPORT_STATUSES = Object.freeze(['open', 'in_progress', 'resolved', 'closed'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TICKET_SELECT = 'id, user_id, portal, subject, category, status, created_at, updated_at'
const MESSAGE_SELECT = 'id, author_type, author_id, body, created_at'
const PROFILE_SELECT = 'user_id, email, full_name'
const NOTIFY_ON_STATUS = { resolved: 'resolved', closed: 'closed' }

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

// Before 050 the tables are missing: PostgREST answers PGRST205 (or 42P01 from Postgres).
function throwIfMissingTable(error) {
  if (error && (error.code === 'PGRST205' || error.code === '42P01')) {
    throw httpError(409, 'Support tickets need database migration 050.', 'MIGRATION_050_REQUIRED')
  }
  if (error) throw error
}

function adminId(admin) {
  const id = String(admin?.id || admin?.sub || '').trim()
  if (!id) throw httpError(401, 'An administrator session is required.', 'ADMIN_REQUIRED')
  return id.slice(0, 128)
}

function readMessage(body) {
  const text = typeof body?.message === 'string' ? body.message.trim() : ''
  const length = [...text].length // as PostgreSQL length(): characters
  if (length < 1 || length > 5000) throw httpError(400, 'The message must be 1 to 5000 characters.', 'INVALID_FIELD')
  return text
}

function readStatus(value) {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!SUPPORT_STATUSES.includes(status)) {
    throw httpError(400, `status must be one of: ${SUPPORT_STATUSES.join(', ')}.`, 'INVALID_STATUS')
  }
  return status
}

const toCustomer = (profile, userId) => ({
  user_id: userId,
  email: profile?.email ?? null,
  full_name: profile?.full_name ?? null,
})
const toTicket = (row, profile) => ({
  id: row.id,
  subject: row.subject,
  category: row.category,
  status: row.status,
  portal: row.portal,
  created_at: row.created_at,
  updated_at: row.updated_at,
  customer: toCustomer(profile, row.user_id),
})
const toMessage = (row) => ({ id: row.id, author_type: row.author_type, author_id: row.author_id, body: row.body, created_at: row.created_at })

// Customer details are a convenience: if profiles cannot be read, tickets are still listed with email/name null.
async function loadProfiles(supabase, userIds) {
  const ids = [...new Set(userIds)].filter(Boolean)
  if (!ids.length) return new Map()
  try {
    const result = await supabase.from('profiles').select(PROFILE_SELECT).in('user_id', ids)
    if (result.error) throw result.error
    const wanted = new Set(ids)
    return new Map((result.data || []).filter((p) => wanted.has(p.user_id)).map((p) => [p.user_id, p]))
  } catch (error) {
    console.warn('[admin-support] Customer profiles unavailable for the ticket list:', error?.message || error)
    return new Map()
  }
}

async function getTicket(supabase, id) {
  const result = await supabase.from('support_tickets').select(TICKET_SELECT).eq('id', id).maybeSingle()
  throwIfMissingTable(result.error)
  if (!result.data) throw httpError(404, 'Support ticket not found.', 'NOT_FOUND')
  return result.data
}

async function updateTicket(supabase, id, status) {
  const result = await supabase.from('support_tickets')
    .update({ status, updated_at: new Date().toISOString() }) // the 050 trigger also stamps updated_at
    .eq('id', id).select(TICKET_SELECT).maybeSingle()
  throwIfMissingTable(result.error)
  if (!result.data) throw httpError(404, 'Support ticket not found.', 'NOT_FOUND')
  return result.data
}

export async function handleAdminSupportApi(req, res, rawPath, { supabase, admin }) {
  try {
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
    const method = (req.method || 'GET').toUpperCase()
    const tail = path === BASE ? [] : path.slice(BASE.length + 1).split('/')
    const id = tail[0] ?? null
    if (tail.length > 2 || (tail.length === 2 && tail[1] !== 'messages')) {
      return sendJson(res, 404, { ok: false, error: 'Support ticket route not found.' })
    }
    if (id !== null && !UUID_RE.test(id)) throw httpError(400, 'A valid ticket id is required.', 'INVALID_ID')

    if (!id && method === 'GET') {
      const query = new URL(req.url || path, 'http://localhost').searchParams
      let q = supabase.from('support_tickets').select(TICKET_SELECT)
      const statusFilter = (query.get('status') || '').trim()
      if (statusFilter) q = q.eq('status', readStatus(statusFilter))
      const result = await q.order('updated_at', { ascending: false })
      throwIfMissingTable(result.error)
      const tickets = result.data || []
      const profiles = await loadProfiles(supabase, tickets.map((t) => t.user_id))
      return sendJson(res, 200, { ok: true, tickets: tickets.map((t) => toTicket(t, profiles.get(t.user_id))) })
    }

    if (id && tail.length === 1 && method === 'GET') {
      const ticket = await getTicket(supabase, id)
      const messages = await supabase.from('support_ticket_messages').select(MESSAGE_SELECT)
        .eq('ticket_id', id).order('created_at', { ascending: true })
      throwIfMissingTable(messages.error)
      const profiles = await loadProfiles(supabase, [ticket.user_id])
      return sendJson(res, 200, {
        ok: true,
        ticket: toTicket(ticket, profiles.get(ticket.user_id)),
        messages: (messages.data || []).map(toMessage),
      })
    }

    if (id && tail.length === 2 && method === 'POST') {
      const authorId = adminId(admin)
      const message = readMessage(await readCustomerJsonBody(req))
      const ticket = await getTicket(supabase, id)
      // Ticket first, then the message (messages cannot be deleted): a failure leaves no stray reply.
      const updated = await updateTicket(supabase, id, ticket.status === 'open' ? 'in_progress' : ticket.status)
      const saved = await supabase.from('support_ticket_messages')
        .insert({ ticket_id: id, author_type: 'admin', author_id: authorId, body: message })
        .select(MESSAGE_SELECT).single()
      throwIfMissingTable(saved.error)
      if (!saved.data) throw new Error('The reply was not saved.')
      await insertCustomerNotificationSafe(supabase, {
        userId: ticket.user_id,
        title: 'New reply on your support ticket',
        message: `Our support team replied to "${ticket.subject}".`,
        notificationType: 'SUPPORT_TICKET',
        relatedEntityId: id,
        metadata: { ticket_id: id, status: updated.status, portal: ticket.portal },
      })
      const profiles = await loadProfiles(supabase, [ticket.user_id])
      return sendJson(res, 201, { ok: true, ticket: toTicket(updated, profiles.get(ticket.user_id)), message: toMessage(saved.data) })
    }

    if (id && tail.length === 1 && method === 'PATCH') {
      adminId(admin)
      const body = await readCustomerJsonBody(req)
      const extra = Object.keys(body || {}).filter((k) => k !== 'status')
      if (extra.length) throw httpError(400, `Only status can be changed (not ${extra.join(', ')}).`, 'INVALID_FIELD')
      const status = readStatus(body?.status)
      const ticket = await getTicket(supabase, id)
      const profiles = await loadProfiles(supabase, [ticket.user_id])
      if (ticket.status === status) {
        return sendJson(res, 200, { ok: true, unchanged: true, ticket: toTicket(ticket, profiles.get(ticket.user_id)) })
      }
      const updated = await updateTicket(supabase, id, status)
      if (NOTIFY_ON_STATUS[status]) {
        await insertCustomerNotificationSafe(supabase, {
          userId: ticket.user_id,
          title: `Your support ticket was ${NOTIFY_ON_STATUS[status]}`,
          message: status === 'resolved'
            ? `We marked "${ticket.subject}" as resolved. Reply on the ticket if you still need help.`
            : `We closed "${ticket.subject}". Open a new ticket if you need more help.`,
          notificationType: 'SUPPORT_TICKET',
          relatedEntityId: id,
          metadata: { ticket_id: id, status, portal: ticket.portal },
        })
      }
      return sendJson(res, 200, { ok: true, ticket: toTicket(updated, profiles.get(ticket.user_id)) })
    }

    return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'This method is not allowed on this support ticket route.' })
  } catch (error) {
    if (error?.statusCode) {
      return sendJson(res, error.statusCode, { ok: false, code: error.code, error: error.message })
    }
    console.error('[admin-support] Request failed:', error?.message || error)
    return sendJson(res, 503, { ok: false, code: 'SUPPORT_UNAVAILABLE', error: 'Support tickets are temporarily unavailable.' })
  }
}
