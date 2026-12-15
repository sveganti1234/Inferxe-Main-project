/**
 * sshKeyService.ts
 * ================
 * Service layer connecting the Inferxe Dashboard and Notebooks module
 * to the PostgreSQL-backed SSH Key Management endpoints (/api/v1/ssh-keys).
 */

import * as authStore from './authStore'
import { ADMIN_COOKIE_SESSION, sessionAuthHeaders } from './sessionAuth'
import {
  INFERENCE_API_BASE,
  formatApiConnectionError,
  apiErrorDetail,
} from './apiConfig'

function authHeadersForToken(token: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...sessionAuthHeaders(token),
  }
}

async function fetchWithSessionRefresh(
  url: string,
  init: Omit<RequestInit, 'headers'>,
  token: string,
): Promise<Response> {
  let res = await fetch(url, { ...init, headers: authHeadersForToken(token) })
  if (
    res.status === 401 &&
    token !== ADMIN_COOKIE_SESSION &&
    Object.prototype.hasOwnProperty.call(authStore, 'refreshCustomerSession') &&
    typeof authStore.refreshCustomerSession === 'function'
  ) {
    const refreshed = await authStore.refreshCustomerSession(true)
    const nextToken = refreshed?.token?.trim()
    if (nextToken && nextToken !== token) {
      res = await fetch(url, { ...init, headers: authHeadersForToken(nextToken) })
    }
  }
  return res
}

export interface BackendSshKey {
  id: string
  name: string
  public_key: string
  fingerprint: string
  key_type: string
  created_at: string
}

export interface BackendSshKeyListResponse {
  success: boolean
  keys: BackendSshKey[]
}

export interface BackendSshKeyDeleteResponse {
  success: boolean
  message: string
  id: string
}

/**
 * Fetch all SSH public keys belonging to the authenticated customer.
 * Reusable helper exported for both Dashboard and Divya's Notebooks integration.
 */
export async function fetchBackendSshKeys(): Promise<{
  ok: boolean
  keys?: BackendSshKey[]
  error?: string
  unauthorized?: boolean
}> {
  try {
    const session = await authStore.ensureFreshSession()
    if (!session?.token) {
      return { ok: false, unauthorized: true, error: 'Please sign in to view your SSH keys.' }
    }

    const res = await fetchWithSessionRefresh(
      `${INFERENCE_API_BASE}/api/v1/ssh-keys`,
      { method: 'GET' },
      session.token.trim(),
    )

    if (res.status === 401) {
      return { ok: false, unauthorized: true, error: 'Session expired or unauthenticated.' }
    }

    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      return { ok: false, error: apiErrorDetail(data, 'Failed to fetch SSH keys from backend.') }
    }

    return { ok: true, keys: data.keys || [] }
  } catch (err) {
    return {
      ok: false,
      error: formatApiConnectionError('Inference API server', INFERENCE_API_BASE),
    }
  }
}

/**
 * Register a new OpenSSH public key for the authenticated customer.
 * Validates algorithm, minimum key size, and duplicate detection in PostgreSQL.
 * Never transmits user_id (derived strictly from Cognito JWT claims on backend).
 * Never accepts private key material.
 */
export async function createBackendSshKey(
  name: string,
  publicKey: string
): Promise<{
  ok: boolean
  data?: BackendSshKey
  error?: string
  conflict?: boolean
  unauthorized?: boolean
}> {
  try {
    const session = await authStore.ensureFreshSession()
    if (!session?.token) {
      return { ok: false, unauthorized: true, error: 'Please sign in to add an SSH key.' }
    }

    const trimmedKey = publicKey.trim()
    if (!trimmedKey) {
      return { ok: false, error: 'SSH public key content cannot be empty.' }
    }

    if (trimmedKey.includes('PRIVATE KEY')) {
      return {
        ok: false,
        error: 'Private keys are strictly forbidden. Please provide your OpenSSH public key (e.g. id_ed25519.pub).',
      }
    }

    const res = await fetchWithSessionRefresh(
      `${INFERENCE_API_BASE}/api/v1/ssh-keys`,
      {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim() || 'Default SSH Key',
          public_key: trimmedKey,
        }),
      },
      session.token.trim(),
    )

    if (res.status === 401) {
      return { ok: false, unauthorized: true, error: 'Session expired or unauthenticated.' }
    }

    const data = await res.json().catch(() => ({}))

    if (res.status === 409) {
      return {
        ok: false,
        conflict: true,
        error: apiErrorDetail(data, 'This SSH key is already registered in your account.'),
      }
    }

    if (!res.ok) {
      return { ok: false, error: apiErrorDetail(data, 'Failed to register SSH key.') }
    }

    return { ok: true, data }
  } catch (err) {
    return {
      ok: false,
      error: formatApiConnectionError('Inference API server', INFERENCE_API_BASE),
    }
  }
}

/**
 * Delete a customer's registered SSH key by ID in PostgreSQL.
 * Enforces customer-level tenant isolation on the backend.
 */
export async function deleteBackendSshKey(keyId: string): Promise<{
  ok: boolean
  error?: string
  notFound?: boolean
  unauthorized?: boolean
}> {
  try {
    const session = await authStore.ensureFreshSession()
    if (!session?.token) {
      return { ok: false, unauthorized: true, error: 'Please sign in to delete an SSH key.' }
    }

    const res = await fetchWithSessionRefresh(
      `${INFERENCE_API_BASE}/api/v1/ssh-keys/${keyId}`,
      { method: 'DELETE' },
      session.token.trim(),
    )

    if (res.status === 401) {
      return { ok: false, unauthorized: true, error: 'Session expired or unauthenticated.' }
    }

    const data = await res.json().catch(() => ({}))

    if (res.status === 404) {
      return { ok: false, notFound: true, error: apiErrorDetail(data, 'SSH key not found.') }
    }

    if (!res.ok) {
      return { ok: false, error: apiErrorDetail(data, 'Failed to delete SSH key.') }
    }

    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: formatApiConnectionError('Inference API server', INFERENCE_API_BASE),
    }
  }
}

