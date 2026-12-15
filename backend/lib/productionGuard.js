/**
 * Runtime production isolation for local development (Node services; same rules as backend/production_guard.py).
 *
 * Active when INFERXE_ENV=development, or whenever INFERXE_DEVELOPMENT_SUPABASE_REF is set. Render sets
 * INFERXE_ENV=production and neither guard variable (render.yaml), so deployed services are unaffected.
 *
 * While active, a Supabase REST URL is allowed only for the development project named in
 * INFERXE_DEVELOPMENT_SUPABASE_REF (https://<ref>.supabase.co), or loopback for the explicit local REST mock.
 * The production project(s) in INFERXE_PRODUCTION_SUPABASE_HOSTS, every other project and unknown or malformed
 * hosts are refused before any request; a missing or invalid configuration refuses everything (fail closed).
 * Hosts are parsed and compared exactly. Messages never contain URLs, hosts or keys.
 */
export const DEV_REF_VAR = 'INFERXE_DEVELOPMENT_SUPABASE_REF'
export const PRODUCTION_HOSTS_VAR = 'INFERXE_PRODUCTION_SUPABASE_HOSTS'

const REF = /^[a-z0-9]{20}$/
const PROJECT_HOST = /^([a-z0-9]{20})\.supabase\.co$/
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export class ProductionGuardError extends Error {
  constructor(message) {
    super(`[production-guard] ${message}`)
    this.name = 'ProductionGuardError'
  }
}

export function isProductionGuardActive(env = process.env) {
  return String(env.INFERXE_ENV || '').trim().toLowerCase() === 'development' || Boolean(String(env[DEV_REF_VAR] || '').trim())
}

/** { devRef, prodRefs } or throws ProductionGuardError when the configuration is missing or invalid. */
export function productionGuardConfig(env = process.env) {
  const devRef = String(env[DEV_REF_VAR] || '').trim()
  if (!REF.test(devRef)) {
    throw new ProductionGuardError(
      `${DEV_REF_VAR} is missing or is not a 20-character project reference; refusing every Supabase connection in development.`,
    )
  }
  const prodRefs = new Set()
  for (const entry of String(env[PRODUCTION_HOSTS_VAR] || '').split(',').map((h) => h.trim()).filter(Boolean)) {
    const m = PROJECT_HOST.exec(entry)
    if (!m) {
      throw new ProductionGuardError(
        `${PRODUCTION_HOSTS_VAR} must list <ref>.supabase.co hostnames only; refusing every Supabase connection in development.`,
      )
    }
    prodRefs.add(m[1])
  }
  if (prodRefs.size === 0) {
    throw new ProductionGuardError(`${PRODUCTION_HOSTS_VAR} is missing; refusing every Supabase connection in development.`)
  }
  if (prodRefs.has(devRef)) throw new ProductionGuardError(`${DEV_REF_VAR} names a production project; refusing every connection.`)
  return { devRef, prodRefs }
}

/** Throws unless the URL is the development project's REST endpoint (or loopback for the local mock). */
export function assertRestUrlAllowed(url, label = 'Supabase REST', env = process.env) {
  if (!isProductionGuardActive(env)) return
  const { devRef, prodRefs } = productionGuardConfig(env)
  let parsed
  try {
    parsed = new URL(String(url || '').trim())
  } catch {
    throw new ProductionGuardError(`${label}: URL is malformed.`)
  }
  if (parsed.username || parsed.password || /%/.test(parsed.host)) {
    throw new ProductionGuardError(`${label}: URL host is malformed or carries credentials.`)
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) throw new ProductionGuardError(`${label}: URL host is malformed or carries credentials.`)
  if (LOOPBACK_HOSTS.has(host)) {
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new ProductionGuardError(`${label}: loopback URL must use http or https.`)
    return // the local REST mock (INFERXE_LOCAL_MOCK_SUPABASE=1) never leaves this machine
  }
  const m = PROJECT_HOST.exec(host)
  if (!m) throw new ProductionGuardError(`${label}: host is not a Supabase project host.`)
  if (prodRefs.has(m[1])) throw new ProductionGuardError(`${label}: the PRODUCTION Supabase project is not allowed in development.`)
  if (m[1] !== devRef) {
    throw new ProductionGuardError(`${label}: only the configured development Supabase project (${DEV_REF_VAR}) is allowed in development.`)
  }
  if (parsed.protocol !== 'https:' || !['', '443'].includes(parsed.port)) {
    throw new ProductionGuardError(`${label}: remote Supabase URLs must use https on port 443.`)
  }
}
