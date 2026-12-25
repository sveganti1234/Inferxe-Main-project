/**
 * Admin support tickets API client (`/api/admin/support-tickets`).
 *
 * Talks to `backend/api/adminSupportApi.js` (migration 050).
 * Reuses categories, statuses, and limits from `features/llm/data/supportClient.ts`
 * so admin and customer support never drift.
 */
import {
  SUPPORT_CATEGORIES,
  SUPPORT_LIMITS,
  SUPPORT_STATUSES,
  charCount,
  type SupportCategory,
  type SupportStatus,
} from '../features/llm/data/supportClient'

export { SUPPORT_CATEGORIES, SUPPORT_LIMITS, SUPPORT_STATUSES, charCount }
export type { SupportCategory, SupportStatus }

export interface AdminSupportCustomer {
  user_id: string
  email: string | null
  full_name: string | null
}

export interface AdminSupportTicket {
  id: string
  subject: string
  category: SupportCategory
  status: SupportStatus
  portal: string
  created_at: string
  updated_at: string
  customer: AdminSupportCustomer
}

export interface AdminSupportMessage {
  id: string
  author_type: 'customer' | 'admin'
  author_id: string
  body: string
  created_at: string
}

export interface AdminSupportThread {
  ticket: AdminSupportTicket
  messages: AdminSupportMessage[]
}

export class AdminSupportApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'AdminSupportApiError'
    this.status = status
    this.code = code
  }
}

export function isMigration050RequiredError(err: unknown): boolean {
  return err instanceof AdminSupportApiError && err.code === 'MIGRATION_050_REQUIRED'
}

const BASE = '/api/admin/support-tickets'

function buildHeaders(includeJson: boolean): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (includeJson) headers['Content-Type'] = 'application/json'
  return headers
}

async function parseResponse<T extends { ok?: boolean; error?: string; code?: string }>(res: Response): Promise<T> {
  let payload: T | null = null
  try {
    payload = (await res.json()) as T
  } catch {
    payload = null
  }
  if (!res.ok || !payload || payload.ok !== true) {
    const code = payload && typeof payload.code === 'string' ? payload.code : undefined
    const fallback =
      code === 'MIGRATION_050_REQUIRED'
        ? 'Support tickets need database migration 050.'
        : res.status === 404
          ? 'Support ticket not found.'
          : res.status === 401
            ? 'Administrator authentication is required.'
            : res.status === 403
              ? 'You do not have permission to manage support tickets.'
              : `Support request failed (HTTP ${res.status}).`
    const message = payload && typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : fallback
    throw new AdminSupportApiError(message, res.status, code)
  }
  return payload
}

export async function fetchAdminSupportTickets(options?: {
  status?: SupportStatus
  signal?: AbortSignal
}): Promise<AdminSupportTicket[]> {
  const qs = options?.status ? `?status=${encodeURIComponent(options.status)}` : ''
  const res = await fetch(`${BASE}${qs}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: buildHeaders(false),
    signal: options?.signal,
  })
  const data = await parseResponse<{ ok: true; tickets: AdminSupportTicket[] }>(res)
  return Array.isArray(data.tickets) ? data.tickets : []
}

export async function fetchAdminSupportTicket(
  id: string,
  signal?: AbortSignal,
): Promise<AdminSupportThread> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: buildHeaders(false),
    signal,
  })
  const data = await parseResponse<{ ok: true; ticket: AdminSupportTicket; messages: AdminSupportMessage[] }>(res)
  return {
    ticket: data.ticket,
    messages: Array.isArray(data.messages) ? data.messages : [],
  }
}

export async function replyToAdminSupportTicket(
  id: string,
  message: string,
): Promise<{ ticket: AdminSupportTicket; message: AdminSupportMessage }> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify({ message }),
  })
  const data = await parseResponse<{ ok: true; ticket: AdminSupportTicket; message: AdminSupportMessage }>(res)
  return { ticket: data.ticket, message: data.message }
}

export async function updateAdminSupportTicketStatus(
  id: string,
  status: SupportStatus,
): Promise<{ ticket: AdminSupportTicket; unchanged?: boolean }> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify({ status }),
  })
  const data = await parseResponse<{ ok: true; ticket: AdminSupportTicket; unchanged?: boolean }>(res)
  return { ticket: data.ticket, unchanged: data.unchanged }
}
