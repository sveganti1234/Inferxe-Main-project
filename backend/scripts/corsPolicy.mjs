/**
 * CORS policy for the Render gateway (render-gateway.mjs), kept apart so it can be tested without starting it.
 *
 * Browsers normally never need CORS from the backend: production and Vercel previews call `/api` on their own
 * origin and Vercel rewrites it to Render (vercel.json), and local development goes through the Vite proxy.
 * CORS only matters for a frontend built to call the Render URL directly, so the allowlist is explicit:
 *   - FRONTEND_URL and CORS_ALLOWED_ORIGINS (comma-separated, exact origins such as https://app.example.com);
 *   - http://localhost:<port> and http://127.0.0.1:<port>, only when the process is not marked production or
 *     staging (INFERXE_ENV / APP_ENV / NODE_ENV). To allow one in production, list it in CORS_ALLOWED_ORIGINS.
 * There is no wildcard: anyone can deploy to *.vercel.app, so a vercel.app pattern trusts strangers' sites.
 */
import { isNonLocalEnvironment } from '../lib/supabase.js'

const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i

export function getConfiguredOrigins() {
  const origins = new Set()
  for (const key of ['FRONTEND_URL', 'CORS_ALLOWED_ORIGINS']) {
    for (const part of (process.env[key] || '').split(',')) {
      const cleaned = part.trim().replace(/\/$/, '')
      if (cleaned) origins.add(cleaned)
    }
  }
  return origins
}

export function isOriginAllowed(origin) {
  if (!origin) return false
  const cleaned = origin.trim().replace(/\/$/, '')
  if (getConfiguredOrigins().has(cleaned)) return true
  return LOCAL_ORIGIN_RE.test(cleaned) && !isNonLocalEnvironment()
}

export function applyCorsHeaders(req, res) {
  const origin = req.headers.origin
  res.setHeader('Vary', 'Origin') // the answer depends on Origin: caches must not reuse it across origins
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Requested-With, Accept, x-api-key, x-inferxe-key',
  )
}
