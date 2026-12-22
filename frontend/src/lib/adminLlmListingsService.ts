/**
 * Admin LLM Model Catalogue API service (`/api/admin/data/llm-listings`).
 *
 * Talks to the Phase 1 backend CRUD endpoints backed by `public.llm_model_endpoints`.
 * Model IDs containing `/` are always passed in the JSON body for PATCH/DELETE.
 * Never reports success unless the backend returns an `ok: true` response.
 */

export const APPROVED_LLM_PROVIDERS = ['groq', 'openrouter', 'gemini', 'cerebras'] as const
export type ApprovedLlmProvider = (typeof APPROVED_LLM_PROVIDERS)[number]

export const ALLOWED_LLM_TAGS = ['code', 'reasoning', 'vision', 'audio', 'fast'] as const
export type AllowedLlmTag = (typeof ALLOWED_LLM_TAGS)[number]

export interface AdminLlmListing {
  id: string
  provider: string
  model: string | null
  input_usd_per_1m: number | null
  output_usd_per_1m: number | null
  commission_pct: number | null
  is_free: boolean
  enabled: boolean
  source_url: string | null
  tags: string[] | null
  updated_at: string | null
}

export interface CreateLlmListingInput {
  id: string
  model?: string | null
  input_usd_per_1m: number
  output_usd_per_1m: number
  is_free: boolean
  commission_pct?: number | null
  source_url?: string | null
  enabled?: boolean
  tags?: string[]
}

export interface UpdateLlmListingInput {
  id: string
  model?: string | null
  input_usd_per_1m?: number
  output_usd_per_1m?: number
  is_free?: boolean
  commission_pct?: number | null
  source_url?: string | null
  enabled?: boolean
  tags?: string[]
}

export interface AdminLlmListingsListResponse {
  ok: true
  listings: AdminLlmListing[]
  approved_providers: string[]
  allowed_tags: string[]
  warnings: string[]
}

export interface AdminLlmListingMutationResponse {
  ok: true
  listing: AdminLlmListing
  warnings: string[]
  disabled?: boolean
}

export class AdminLlmListingApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'AdminLlmListingApiError'
    this.status = status
  }
}

const ENDPOINT = '/api/admin/data/llm-listings'

function buildHeaders(includeJson: boolean): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (includeJson) headers['Content-Type'] = 'application/json'
  return headers
}

async function parseResponse<T extends { ok?: boolean; error?: string }>(res: Response): Promise<T> {
  let payload: T | null = null
  try {
    payload = (await res.json()) as T
  } catch {
    payload = null
  }
  if (!res.ok || !payload || payload.ok !== true) {
    const fallback =
      res.status === 409
        ? 'A model listing with this ID already exists.'
        : res.status === 404
          ? 'The requested LLM model listing was not found.'
          : res.status === 401
            ? 'Administrator authentication is required.'
            : res.status === 403
              ? 'You do not have permission to manage LLM model listings.'
              : `Request failed (HTTP ${res.status}).`
    const message = payload && typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : fallback
    throw new AdminLlmListingApiError(message, res.status)
  }
  return payload
}

export async function listAdminLlmListings(signal?: AbortSignal): Promise<AdminLlmListingsListResponse> {
  const res = await fetch(ENDPOINT, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    headers: buildHeaders(false),
    signal,
  })
  return parseResponse<AdminLlmListingsListResponse>(res)
}

export async function createAdminLlmListing(
  input: CreateLlmListingInput,
): Promise<AdminLlmListingMutationResponse> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify(input),
  })
  return parseResponse<AdminLlmListingMutationResponse>(res)
}

export async function updateAdminLlmListing(
  input: UpdateLlmListingInput,
): Promise<AdminLlmListingMutationResponse> {
  const res = await fetch(ENDPOINT, {
    method: 'PATCH',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify(input),
  })
  return parseResponse<AdminLlmListingMutationResponse>(res)
}

export async function disableAdminLlmListing(id: string): Promise<AdminLlmListingMutationResponse> {
  const res = await fetch(ENDPOINT, {
    method: 'DELETE',
    credentials: 'include',
    headers: buildHeaders(true),
    body: JSON.stringify({ id }),
  })
  return parseResponse<AdminLlmListingMutationResponse>(res)
}
