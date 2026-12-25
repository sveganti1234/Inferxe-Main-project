import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureFreshSession } from '../../lib/authStore'
import { CustomerApiError } from '../../features/customer/data/http'
import {
  charCount,
  createSupportTicket,
  fetchSupportTicket,
  fetchSupportTickets,
  replyToSupportTicket,
} from '../../features/llm/data/supportClient'
import { SESSION, jsonResponse } from '../customer/fixtures'

vi.mock('../../lib/authStore', () => ({ ensureFreshSession: vi.fn() }))

const mockFetch = vi.mocked(globalThis.fetch)
const ID = '11111111-2222-4333-8444-555555555555'
const apiTicket = { id: ID, subject: 'Billing question', category: 'billing', status: 'in_progress', created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-21T10:00:00Z' }
const apiMessage = { id: 'm1', author_type: 'customer', body: 'Hello', created_at: '2026-12-20T10:00:00Z' }

beforeEach(() => {
  mockFetch.mockReset()
  vi.mocked(ensureFreshSession).mockResolvedValue(SESSION)
})

const lastCall = () => {
  const [url, init] = mockFetch.mock.calls.at(-1)!
  return { url: String(url), method: (init as RequestInit).method, body: (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : undefined }
}
async function failure(promise: Promise<unknown>): Promise<CustomerApiError> {
  try { await promise } catch (e) { expect(e).toBeInstanceOf(CustomerApiError); return e as CustomerApiError }
  throw new Error('Expected the request to fail')
}

describe('supportClient: requests and parsing', () => {
  it('lists tickets with GET and converts snake_case to camelCase', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ok: true, tickets: [apiTicket] }))
    const tickets = await fetchSupportTickets()
    expect(lastCall()).toMatchObject({ url: '/api/customer/support-tickets', method: 'GET' })
    expect(tickets).toEqual([{ id: ID, subject: 'Billing question', category: 'billing', status: 'in_progress', createdAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z' }])
  })

  it('creates a ticket with POST and only subject, category and message in the body', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { ok: true, ticket: { ...apiTicket, status: 'open' }, messages: [apiMessage] }))
    const created = await createSupportTicket({ subject: 'Billing question', category: 'billing', message: 'Hello' })
    expect(lastCall()).toEqual({ url: '/api/customer/support-tickets', method: 'POST', body: { subject: 'Billing question', category: 'billing', message: 'Hello' } })
    expect(created.duplicate).toBe(false)
    expect(created.messages).toEqual([{ id: 'm1', authorType: 'customer', body: 'Hello', createdAt: '2026-12-20T10:00:00Z' }])
  })

  it('reports a duplicate submission', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ok: true, duplicate: true, ticket: apiTicket, messages: [apiMessage] }))
    expect((await createSupportTicket({ subject: 'Billing question', category: 'billing', message: 'Hello' })).duplicate).toBe(true)
  })

  it('fetches a ticket and replies to it, encoding the id', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ok: true, ticket: apiTicket, messages: [apiMessage, { ...apiMessage, id: 'm2', author_type: 'admin' }] }))
    const thread = await fetchSupportTicket(ID)
    expect(lastCall()).toMatchObject({ url: `/api/customer/support-tickets/${ID}`, method: 'GET' })
    expect(thread.messages.map((m) => m.authorType)).toEqual(['customer', 'admin'])

    await fetchSupportTicket('a/b?c').catch(() => undefined)
    expect(lastCall().url).toBe('/api/customer/support-tickets/a%2Fb%3Fc')

    mockFetch.mockResolvedValue(jsonResponse(201, { ok: true, ticket: apiTicket, message: { ...apiMessage, id: 'm3' } }))
    const reply = await replyToSupportTicket(ID, 'More detail')
    expect(lastCall()).toEqual({ url: `/api/customer/support-tickets/${ID}/messages`, method: 'POST', body: { message: 'More detail' } })
    expect(reply.message.id).toBe('m3')
  })

  it.each([
    ['list without tickets array', () => fetchSupportTickets(), { ok: true }],
    ['unknown status', () => fetchSupportTickets(), { tickets: [{ ...apiTicket, status: 'pending' }] }],
    ['unknown category', () => fetchSupportTickets(), { tickets: [{ ...apiTicket, category: 'sales' }] }],
    ['missing id', () => fetchSupportTickets(), { tickets: [{ ...apiTicket, id: 7 }] }],
    ['thread without messages', () => fetchSupportTicket(ID), { ticket: apiTicket }],
    ['message with unknown author', () => fetchSupportTicket(ID), { ticket: apiTicket, messages: [{ ...apiMessage, author_type: 'bot' }] }],
    ['reply without message', () => replyToSupportTicket(ID, 'x'), { ticket: apiTicket }],
  ])('rejects a malformed response: %s', async (_name, call, body) => {
    mockFetch.mockResolvedValue(jsonResponse(200, body))
    expect((await failure(call())).kind).toBe('invalid_response')
  })
})

describe('supportClient: errors keep the server message', () => {
  it.each([
    [400, 'The subject must be 3 to 200 characters.', 'bad_request'],
    [404, 'Support ticket not found.', 'not_found'],
    [409, 'This ticket is closed. Open a new ticket if you still need help.', 'bad_request'],
    [429, 'You can have at most 10 open tickets. Wait for a reply or close one first.', 'bad_request'],
    [503, 'Support is unavailable.', 'unavailable'],
  ])('%i -> %s', async (status, message, kind) => {
    mockFetch.mockResolvedValue(jsonResponse(status, { ok: false, error: message }))
    const error = await failure(replyToSupportTicket(ID, 'Hi'))
    expect(error).toMatchObject({ status, message, kind })
  })

  it('treats the open-ticket limit (429) as not retryable', async () => {
    mockFetch.mockResolvedValue(jsonResponse(429, { ok: false, code: 'SUPPORT_TICKET_LIMIT', error: 'Limit reached.' }))
    const error = await failure(createSupportTicket({ subject: 'Billing question', category: 'billing', message: 'Hello' }))
    expect(error.retryable).toBe(false)
  })

  it('counts characters like the server (code points, not UTF-16 units)', () => {
    expect(charCount('😀😀😀')).toBe(3)
  })
})
