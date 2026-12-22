/**
 * Console adapter over the existing `lib/apiKeyService` (8001 `/api/v1/api-keys`).
 *
 * The backend is the only source of API keys: it generates the secret, stores only its hash and
 * returns the secret once. Nothing about keys is generated or kept in the browser.
 */
import { ensureFreshSession } from '../../../lib/authStore'
import {
  createBackendApiKey,
  fetchBackendApiKeys,
  revokeBackendApiKey,
  type BackendApiKey,
} from '../../../lib/apiKeyService'
import { CustomerApiError } from './http'

export type ApiKeyEnvironment = 'live' | 'test'

export interface ApiKeyView {
  id: string
  name: string
  prefix: string
  maskedToken?: string
  environment: ApiKeyEnvironment
  active: boolean
  createdAt: string | null
  lastUsedAt: string | null
  revokedAt: string | null
}

export const API_KEY_NAME_MAX = 100
/** Old demo store (fake keys and copies of real key metadata); removed on the next key load. */
export const LEGACY_API_KEYS_STORAGE_KEY = 'inferxe_demo_api_keys_v1'

function clearLegacyApiKeyStore(): void {
  try {
    localStorage.removeItem(LEGACY_API_KEYS_STORAGE_KEY)
  } catch {
    // storage unavailable: nothing to clear
  }
}

export function formatApiKeyDate(dateStr: string | null): string {
  if (!dateStr) return 'Recently'
  try {
    const d = new Date(dateStr)
    if (isNaN(d.getTime())) return dateStr
    return d.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    })
  } catch {
    return dateStr
  }
}

export function getMaskedToken(key: ApiKeyView): string {
  if (key.maskedToken) return key.maskedToken
  const prefix = key.prefix || (key.environment === 'test' ? 'inf_test_' : 'inf_live_')
  return `${prefix}…`
}

export function toApiKeyView(key: BackendApiKey): ApiKeyView {
  const environment: ApiKeyEnvironment =
    key.environment === 'test' || key.key_prefix?.startsWith('inf_test_') ? 'test' : 'live'
  const prefix = key.key_prefix ?? (environment === 'test' ? 'inf_test_' : 'inf_live_')
  return {
    id: key.id,
    name: key.name,
    prefix,
    maskedToken: `${prefix}…`,
    environment,
    active: Boolean(key.is_active) && !key.revoked_at,
    createdAt: key.created_at ?? null,
    lastUsedAt: key.last_used_at ?? null,
    revokedAt: key.revoked_at ?? null,
  }
}

/** Active keys first, then newest first. */
export function sortApiKeys(keys: ApiKeyView[]): ApiKeyView[] {
  return [...keys].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    return (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0)
  })
}

async function requireSession(): Promise<void> {
  const session = await ensureFreshSession()
  if (!session?.token) {
    throw new CustomerApiError('unauthenticated', 'Please sign in to manage your API keys.', 401)
  }
}

export async function listApiKeys(): Promise<ApiKeyView[]> {
  clearLegacyApiKeyStore()
  await requireSession()
  const result = await fetchBackendApiKeys()
  if (result.unauthorized) {
    throw new CustomerApiError('unauthenticated', result.error ?? 'Your session has expired', 401)
  }
  if (!result.ok || !Array.isArray(result.keys)) {
    throw new CustomerApiError('server', result.error ?? 'Failed to fetch API keys from backend.', 500)
  }
  return sortApiKeys(result.keys.map(toApiKeyView))
}

export async function createApiKey(
  name: string,
  environment: ApiKeyEnvironment,
): Promise<{ key: ApiKeyView; secret: string }> {
  const trimmed = name.trim()
  if (!trimmed || trimmed.length > API_KEY_NAME_MAX) {
    throw new CustomerApiError('bad_request', `Key name must be between 1 and ${API_KEY_NAME_MAX} characters.`)
  }
  await requireSession()
  const result = await createBackendApiKey(trimmed, environment)
  if (result.unauthorized) {
    throw new CustomerApiError('unauthenticated', result.error ?? 'Session expired or unauthenticated.', 401)
  }
  if (!result.ok || !result.data?.api_key) {
    throw new CustomerApiError('server', result.error ?? 'Failed to generate API key.', 500)
  }
  const { api_key: secret, ...rest } = result.data
  const key = toApiKeyView({
    id: rest.id,
    name: rest.name,
    key_prefix: rest.key_prefix,
    environment: rest.environment === 'test' ? 'test' : 'live',
    is_active: true,
    created_at: rest.created_at,
    last_used_at: null,
    revoked_at: null,
  })
  // The secret goes only to the one-time reveal dialog; it is never stored.
  return { secret, key }
}

export async function revokeApiKey(id: string): Promise<void> {
  await requireSession()
  const result = await revokeBackendApiKey(id)
  if (result.unauthorized) {
    throw new CustomerApiError('unauthenticated', result.error ?? 'Session expired or unauthenticated.', 401)
  }
  if (!result.ok) {
    throw new CustomerApiError('server', result.error ?? 'Failed to revoke API key.', 500)
  }
}
