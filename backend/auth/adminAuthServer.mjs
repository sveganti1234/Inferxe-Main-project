/**
 * adminAuthServer.mjs
 * ===================
 * Standalone Node.js HTTP server for Inferxe Authentication & SSO.
 * Can be run independently or mounted directly inside Vite.
 *
 * Usage:
 *   node backend/auth/adminAuthServer.mjs
 * Or:
 *   npm run server:admin
 */

import crypto from 'node:crypto'
import http from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { loadBackendEnv } from './envLoader.js'
import { createSupabaseApiMiddleware } from '../api/supabaseApi.js'
import { createCustomerAuthMiddleware } from './customerAuth.js'
import { createAdminAuthMiddleware } from './adminAuth.js'
import { createSSOAuthMiddleware } from './ssoAuth.js'
import { createMockSupabaseMiddleware } from '../dev/mockSupabaseRest.js'

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../.env') })

// Load server-only Supabase credentials from backend/.env (not exposed to frontend)
loadBackendEnv()

// Administrator passwords are Argon2id hashes verified with crypto.argon2Sync (Node >= 24.7, see .nvmrc).
if (typeof crypto.argon2Sync !== 'function') {
  console.error(
    `[admin-auth] Node ${process.version} lacks crypto.argon2Sync: administrator sign-in will fail (503). Use Node >= 24.7 (see .nvmrc).`,
  )
}

const PORT = parseInt(process.env.PORT || process.env.ADMIN_AUTH_PORT || '5174', 10)
const HOST = process.env.HOST || ((process.env.PORT || process.env.RENDER) ? '0.0.0.0' : '127.0.0.1')
const mockSupabaseMiddleware = createMockSupabaseMiddleware()
const adminMiddleware = createAdminAuthMiddleware()
const customerMiddleware = createCustomerAuthMiddleware()
const supabaseApiMiddleware = createSupabaseApiMiddleware()
const ssoMiddleware = createSSOAuthMiddleware()

const server = http.createServer((req, res) => {
  mockSupabaseMiddleware(req, res, () => {
    ssoMiddleware(req, res, () => {
      customerMiddleware(req, res, () => {
        adminMiddleware(req, res, () => {
          supabaseApiMiddleware(req, res, () => {
            res.statusCode = 404
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ ok: false, error: 'Not found' }))
          })
        })
      })
    })
  })
})

function httpProbeJson(port, path) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path, timeout: 5000, headers: { Accept: 'application/json', apikey: 'local-probe' } },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { if (body.length < 4096) body += chunk })
        res.on('end', () => {
          let json = null
          try { json = JSON.parse(body) } catch { /* non-JSON */ }
          resolve({ status: res.statusCode || 0, json, body })
        })
      },
    )
    req.on('error', () => resolve({ status: 0, json: null, body: '' }))
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, body: '' }) })
  })
}

/**
 * Is the process already listening on `port` this same Inferxe auth/customer API?
 * An unauthenticated GET /api/customer/workspace is answered by this server with a JSON 401
 * ({ ok: false, error: "...authentication..." }); an unrelated application will not produce that.
 * When local mock Supabase is enabled, /rest/v1/profiles must also answer (not fall through to 404),
 * otherwise a stale Cursor port-forward is treated as healthy and profile sync stays broken.
 */
async function probeExistingInferxeServer(port) {
  const workspace = await httpProbeJson(port, '/api/customer/workspace')
  const looksLikeAuth =
    workspace.status === 401 &&
    workspace.json?.ok === false &&
    /authentication/i.test(String(workspace.json?.error || ''))
  if (!looksLikeAuth) return false

  if (String(process.env.INFERXE_LOCAL_MOCK_SUPABASE || '').trim() === '1') {
    const profiles = await httpProbeJson(port, '/rest/v1/profiles?select=user_id&limit=1')
    if (profiles.status === 404) {
      console.warn(
        `[Inferxe] Port ${port} answers customer auth but /rest/v1/profiles is missing ` +
          `(local mock is enabled). Not reusing this listener — free the port or set ADMIN_AUTH_PORT.`,
      )
      return false
    }
  }
  return true
}

server.on('error', async (err) => {
  if (err?.code !== 'EADDRINUSE') {
    console.error(`[Inferxe] Authentication & SSO Server failed to start: ${err?.code || err?.name || 'error'}`)
    process.exit(1)
  }
  if (await probeExistingInferxeServer(PORT)) {
    // A healthy copy is already serving this port (e.g. left from an earlier `npm run dev`): reuse it.
    console.log(`[Inferxe] Authentication & SSO Server is already running on http://127.0.0.1:${PORT}; reusing the existing service.`)
    process.exit(0)
  }
  console.error(
    `[Inferxe] Port ${PORT} is in use by a process that does not look like the Inferxe auth/customer API, and it was not stopped.\n` +
      `  Find it with: netstat -ano | findstr :${PORT}   (then check the PID in Task Manager)\n` +
      `  The Vite dev proxy for /api/customer expects port 5174; if you change ADMIN_AUTH_PORT, update the proxy too.`,
  )
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`[Inferxe] Authentication & SSO Server running at http://${HOST}:${PORT}`)
})
