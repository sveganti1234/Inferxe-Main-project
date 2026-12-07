import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
// @ts-ignore
import path from 'path'
// @ts-ignore
import fs from 'fs'
// @ts-ignore
import { pathToFileURL } from 'url'
// @ts-ignore
import { FRONTEND_DIR, ROOT_DIR, loadBackendEnv, assertNoFrontendSupabaseSecrets, collectFrontendEnvForSecurityCheck } from '../backend/auth/envLoader.js'
import { readCognitoConfig } from './src/lib/cognitoConfig'
declare const process: any
declare const __dirname: any

export default defineConfig(({ command, mode }) => {
  const envDir = FRONTEND_DIR
  const frontendPublicEnv = loadEnv(mode, envDir, 'VITE_')
  const frontendSecurityEnv = collectFrontendEnvForSecurityCheck({ envDir, mode })
  assertNoFrontendSupabaseSecrets({
    ...frontendSecurityEnv,
    ...frontendPublicEnv,
  })
  // A production bundle must name its own Cognito pool: there is no built-in default (src/lib/cognitoConfig.ts).
  // loadEnv also includes VITE_* variables from the process environment (the Vercel project settings).
  if (command === 'build') readCognitoConfig(frontendPublicEnv)

  // Keep VITE_* variables available to Node server middleware (e.g. Cognito config),
  // and load server-only Supabase credentials exclusively from backend/.env during serve.
  for (const [key, value] of Object.entries(frontendPublicEnv)) {
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
  if (command === 'serve') {
    loadBackendEnv()
    loadBackendEnv({ envPath: path.join(ROOT_DIR, '.env'), override: false })
  }

  const notificationsPort = process.env.NOTIFICATIONS_PORT || '8002'
  const inferencePort = process.env.INFERENCE_PORT || '8001'
  const authPort = process.env.ADMIN_AUTH_PORT || '5174'
  const notificationsTarget = `http://127.0.0.1:${notificationsPort}`
  const inferenceTarget = `http://127.0.0.1:${inferencePort}`
  const authTarget = `http://127.0.0.1:${authPort}`
  const llmPortalTarget = `http://127.0.0.1:${process.env.LLM_PORTAL_PORT || '8003'}`

  const apiProxy = {
    '/api/v1': { target: inferenceTarget, changeOrigin: true },
    // LLM portal (part 2): its own service, separate from the GPU inference API above.
    '/api/llm': { target: llmPortalTarget, changeOrigin: true },
    // Customer auth/profile sync is handled by Vite-mounted middleware (see authPlugin).
    // Keep this proxy only as a fallback for paths the middleware does not claim.
    '/api/customer': { target: authTarget, changeOrigin: true },
    '/api/notifications': { target: notificationsTarget, changeOrigin: true },
    '/api/wallet': { target: notificationsTarget, changeOrigin: true },
    '/api/deployments': { target: notificationsTarget, changeOrigin: true },
    '/api/gpu': { target: notificationsTarget, changeOrigin: true },
    '/api/chat': { target: notificationsTarget, changeOrigin: true },
    '/api/workspace': { target: notificationsTarget, changeOrigin: true },
    '/api/health': { target: notificationsTarget, changeOrigin: true },
  }

  const verdeloMiddleware = (req: any, res: any, next: any) => {
    const u = req.url?.split('?')[0].split('#')[0]
    if (u === '/verdelo' || u === '/verdelo/') {
      const htmlPath = path.resolve(__dirname, 'public/verdelo/index.html')
      if (fs.existsSync(htmlPath)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end(fs.readFileSync(htmlPath, 'utf-8'))
      }
    }
    next()
  }

  const plugins: any[] = [react()]

  if (command === 'serve') {
    // @ts-ignore
    // Resolve from frontend/, not from the bundled config's temp folder (node_modules/.vite-temp/).
    const loadDevModule = (specifier: string) => import(/* @vite-ignore */ pathToFileURL(path.resolve(FRONTEND_DIR, specifier)).href)
    const authPlugin = {
      name: 'inferxe-auth-middleware',
      async configureServer(server: { middlewares: { use: (fn: any) => void; stack?: any[] }; config?: { server?: { port?: number } } }) {
        // Point the local PostgREST mock at this Vite process so profile upsert does not
        // depend on a separate auth server that may be a stale port-forward without the mock.
        const vitePort = String(server.config?.server?.port || process.env.PORT || 5173)
        process.env.LOCAL_MOCK_SUPABASE_PORT = vitePort
        server.middlewares.use(verdeloMiddleware)
        try {
          const [mockMod, ssoMod, custMod, adminMod, sbMod] = await Promise.all([
            loadDevModule('../backend/dev/mockSupabaseRest.js'),
            loadDevModule('../backend/auth/ssoAuth.js'),
            loadDevModule('../backend/auth/customerAuth.js'),
            loadDevModule('../backend/auth/adminAuth.js'),
            loadDevModule('../backend/api/supabaseApi.js'),
          ]) as any[]
          server.middlewares.use(mockMod.createMockSupabaseMiddleware())
          server.middlewares.use(ssoMod.createSSOAuthMiddleware())
          server.middlewares.use(custMod.createCustomerAuthMiddleware())
          server.middlewares.use(adminMod.createAdminAuthMiddleware())
          server.middlewares.use(sbMod.createSupabaseApiMiddleware())
        } catch (err) {
          // Without these, /api/admin, /api/superadmin and SSO routes return 404 in local development
          console.error('[inferxe] Backend dev middleware failed to load:', err)
        }
      },
      async configurePreviewServer(server: { middlewares: { use: (fn: any) => void } }) {
        server.middlewares.use(verdeloMiddleware)
        try {
          const [mockMod, ssoMod, custMod, adminMod, sbMod] = await Promise.all([
            loadDevModule('../backend/dev/mockSupabaseRest.js'),
            loadDevModule('../backend/auth/ssoAuth.js'),
            loadDevModule('../backend/auth/customerAuth.js'),
            loadDevModule('../backend/auth/adminAuth.js'),
            loadDevModule('../backend/api/supabaseApi.js'),
          ]) as any[]
          server.middlewares.use(mockMod.createMockSupabaseMiddleware())
          server.middlewares.use(ssoMod.createSSOAuthMiddleware())
          server.middlewares.use(custMod.createCustomerAuthMiddleware())
          server.middlewares.use(adminMod.createAdminAuthMiddleware())
          server.middlewares.use(sbMod.createSupabaseApiMiddleware())
        } catch (err) {
          // Without these, /api/admin, /api/superadmin and SSO routes return 404 in local development
          console.error('[inferxe] Backend dev middleware failed to load:', err)
        }
      },
    }
    plugins.push(authPlugin)
  }

  return {
    envPrefix: 'VITE_',
    plugins,
    server: {
      host: '127.0.0.1',
      port: parseInt(process.env.VITE_DEV_PORT || '5173', 10) || 5173,
      // Fail loudly when the port is taken: the backends' CORS allowlists expect this Vite port, and the
      // next free port would leave every API call silently CORS-blocked.
      strictPort: true,
      proxy: apiProxy,
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
      proxy: apiProxy,
    },
    build: { target: 'es2022', sourcemap: false },
    // @ts-ignore
    test: {
      environment: 'jsdom',
    },
  }
})
