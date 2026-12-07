/**
 * Where to go after sign-in when the login URL carries `?next=`. Only the signed-in areas for customers are
 * accepted, so the parameter cannot send a user to another site or to an admin page.
 */
const ALLOWED_PREFIXES = ['/dashboard/app', '/llm']

export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null
  if (raw.split('/').some((segment) => segment === '..' || segment === '.')) return null
  const path = raw.split(/[?#]/)[0]
  return ALLOWED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ? raw : null
}
