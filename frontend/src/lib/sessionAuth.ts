/**
 * Administrator sessions authenticate with the HttpOnly `inferxe_admin_session` cookie, which page scripts cannot
 * read. The stored session record holds this marker in place of the token, so no admin credential is ever in
 * localStorage. It is not a secret and grants nothing by itself.
 */
export const ADMIN_COOKIE_SESSION = 'admin-cookie-session'

/**
 * Credential headers for a stored session token: `Authorization: Bearer` for customer (Cognito) tokens; for admin
 * sessions no Authorization header (the browser sends the cookie on same-origin /api requests) plus
 * `X-Inferxe-Admin: 1`, which the Python services require for cookie-authenticated writes (CSRF defense).
 */
export function sessionAuthHeaders(token: string | null | undefined): Record<string, string> {
  const value = (token || '').trim()
  if (!value) return {}
  if (value === ADMIN_COOKIE_SESSION) return { 'X-Inferxe-Admin': '1' }
  return { Authorization: `Bearer ${value}` }
}
