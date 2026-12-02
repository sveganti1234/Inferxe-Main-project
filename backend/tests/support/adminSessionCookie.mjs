// Admin login no longer returns the session token in its JSON body; the only copy is the HttpOnly
// `inferxe_admin_session` cookie. Tests read it from the Set-Cookie header, as a browser would store it.
export function sessionTokenFromSetCookie(setCookie) {
  const raw = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie || '')
  const match = /(?:^|[;,]\s*)inferxe_admin_session=([^;]*)/.exec(raw)
  return match ? decodeURIComponent(match[1]) : ''
}
