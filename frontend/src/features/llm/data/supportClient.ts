/**
 * LLM portal support tickets: the four customer endpoints in backend/api/supabaseApi.js (migration 050).
 * The customer comes from the verified token; no user id is ever sent.
 */
import { CustomerApiError, customerRequest, defaultMessage } from '../../customer/data/http'

export const SUPPORT_CATEGORIES = [
  { value: 'billing', label: 'Billing' },
  { value: 'api_keys', label: 'API keys' },
  { value: 'models', label: 'Models' },
  { value: 'playground', label: 'Playground' },
  { value: 'account', label: 'Account' },
  { value: 'other', label: 'Other' },
] as const
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number]['value']
export const SUPPORT_STATUSES = ['open', 'in_progress', 'resolved', 'closed'] as const
export type SupportStatus = (typeof SUPPORT_STATUSES)[number]

/** Same limits as the API and the database checks, counted in characters as PostgreSQL does. */
export const SUPPORT_LIMITS = { subjectMin: 3, subjectMax: 200, messageMin: 1, messageMax: 5000 } as const
export const charCount = (value: string) => [...value].length

export interface SupportTicket {
  id: string
  subject: string
  category: SupportCategory
  status: SupportStatus
  createdAt: string
  updatedAt: string
}
export interface SupportMessage {
  id: string
  authorType: 'customer' | 'admin'
  body: string
  createdAt: string
}
export interface SupportThread {
  ticket: SupportTicket
  messages: SupportMessage[]
}

const invalid = () => new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'

function parseTicket(value: unknown): SupportTicket {
  if (!isRecord(value)) throw invalid()
  const { id, subject, category, status, created_at, updated_at } = value
  if (
    !isString(id) || !isString(subject) || !isString(created_at) || !isString(updated_at) ||
    !SUPPORT_CATEGORIES.some((c) => c.value === category) || !SUPPORT_STATUSES.includes(status as SupportStatus)
  ) {
    throw invalid()
  }
  return { id, subject, category: category as SupportCategory, status: status as SupportStatus, createdAt: created_at, updatedAt: updated_at }
}

function parseMessage(value: unknown): SupportMessage {
  if (!isRecord(value)) throw invalid()
  const { id, author_type, body, created_at } = value
  if (!isString(id) || (author_type !== 'customer' && author_type !== 'admin') || !isString(body) || !isString(created_at)) {
    throw invalid()
  }
  return { id, authorType: author_type, body, createdAt: created_at }
}

function parseThread(value: unknown): SupportThread {
  if (!isRecord(value) || !Array.isArray(value.messages)) throw invalid()
  return { ticket: parseTicket(value.ticket), messages: value.messages.map(parseMessage) }
}

/**
 * customerRequest maps 429 to a retryable 'server' error; the ticket limit is not retryable, so it becomes
 * 'bad_request'. The server's message and the HTTP status (409, 429...) are kept for the page.
 */
async function request<T>(...args: Parameters<typeof customerRequest>): Promise<T> {
  try {
    return await customerRequest<T>(...args)
  } catch (err) {
    if (err instanceof CustomerApiError && err.status === 429) throw new CustomerApiError('bad_request', err.message, 429)
    throw err
  }
}

export const SUPPORT_NOT_READY_CODE = 'SUPPORT_NOT_READY'
export const isSupportNotReadyError = (err: unknown): boolean =>
  err instanceof CustomerApiError && err.code === SUPPORT_NOT_READY_CODE

const ticketPath = (id: string) => `/api/customer/support-tickets/${encodeURIComponent(id)}`

export async function fetchSupportTickets(signal?: AbortSignal): Promise<SupportTicket[]> {
  const body = await request<unknown>('/api/customer/support-tickets', { signal })
  if (!isRecord(body) || !Array.isArray(body.tickets)) throw invalid()
  return body.tickets.map(parseTicket)
}

/** Resolves with the new ticket, or with the one already created when the same ticket was just sent (duplicate). */
export async function createSupportTicket(draft: {
  subject: string
  category: SupportCategory
  message: string
}): Promise<SupportThread & { duplicate: boolean }> {
  const body = await request<unknown>('/api/customer/support-tickets', {
    method: 'POST',
    body: { subject: draft.subject, category: draft.category, message: draft.message },
  })
  return { ...parseThread(body), duplicate: isRecord(body) && body.duplicate === true }
}

export async function fetchSupportTicket(id: string, signal?: AbortSignal): Promise<SupportThread> {
  return parseThread(await request<unknown>(ticketPath(id), { signal }))
}

/** A 409 means the ticket is closed (the only conflict this route answers). */
export async function replyToSupportTicket(id: string, message: string): Promise<{ ticket: SupportTicket; message: SupportMessage }> {
  const body = await request<unknown>(`${ticketPath(id)}/messages`, { method: 'POST', body: { message } })
  if (!isRecord(body)) throw invalid()
  return { ticket: parseTicket(body.ticket), message: parseMessage(body.message) }
}
