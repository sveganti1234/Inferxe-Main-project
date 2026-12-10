/**
 * Request rate limiting for the Render gateway (render-gateway.mjs), kept apart so it can be tested without it.
 *
 * Client IP: X-Forwarded-For is client-controlled except for the entries our own proxies append on the right, so
 * the address is taken TRUSTED_PROXY_HOPS entries from the right of [...X-Forwarded-For, socket address], never from
 * the left. TRUSTED_PROXY_HOPS defaults to 1 on Render (RENDER=true: Render's proxy appends the address it saw) and
 * 0 elsewhere (socket address only). Requests through the Vercel rewrite then key on Vercel's egress address;
 * raising the value to 2 would reach the browser's address for those, but a request sent straight to the Render URL
 * could then pick its own key, so keep 1 unless Render can only be reached through Vercel.
 *
 * Keys: requests carrying a credential (Bearer token or API key) are limited per credential (a hash; never the
 * unverified `sub`, which anyone could forge to exhaust someone else's allowance), and every request also counts
 * against a per-IP ceiling, so rotating made-up tokens gains nothing. Requests without a credential are limited per IP.
 *
 * Store: in-process counters by default (one Render instance). RATE_LIMIT_STORE=supabase shares them across
 * instances through Postgres (migration 017); required before running more than one instance.
 */
import crypto from 'node:crypto'
import net from 'node:net'

const MINUTE = 60_000

// First matching rule wins. Limits are per window per key; generous for normal use, low where a call is expensive
// (chat = an LLM call) or a target for guessing (admin login, SSO).
export const DEFAULT_RULES = [
  { name: 'admin-login', match: (p) => p === '/api/admin/login', limit: 20, windowMs: MINUTE },
  { name: 'sso', match: (p) => p === '/api/sso' || p.startsWith('/api/sso/'), limit: 30, windowMs: MINUTE },
  { name: 'chat', match: (p) => p === '/api/chat' || p.startsWith('/api/chat/'), limit: 20, windowMs: MINUTE },
  { name: 'llm-chat', match: (p) => p === '/api/llm/chat', limit: 20, windowMs: MINUTE },
  { name: 'inference', match: (p) => p.startsWith('/api/v1/'), limit: 120, windowMs: MINUTE },
  { name: 'api', match: (p) => p.startsWith('/api/'), limit: 300, windowMs: MINUTE },
]
export const IP_CEILING = { name: 'ip-ceiling', limit: 1200, windowMs: MINUTE }

export function trustedProxyHops(env = process.env) {
  const raw = String(env.TRUSTED_PROXY_HOPS ?? '').trim()
  if (/^\d+$/.test(raw)) return Math.min(Number(raw), 5)
  return env.RENDER === 'true' ? 1 : 0
}

function normalizeIp(value) {
  let ip = String(value || '').trim()
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']')) // [v6]:port
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':')) // v4:port
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7)
  return net.isIP(ip) ? ip.toLowerCase() : ''
}

/** The client address, trusting exactly `hops` proxies in front of this process. */
export function getClientIp(req, hops = trustedProxyHops()) {
  const socketIp = normalizeIp(req.socket?.remoteAddress) || 'unknown'
  if (!hops) return socketIp
  const header = req.headers?.['x-forwarded-for']
  const forwarded = (Array.isArray(header) ? header.join(',') : String(header || '')).split(',').map((s) => s.trim()).filter(Boolean)
  const chain = [...forwarded, socketIp]
  const candidate = chain[Math.max(0, chain.length - 1 - hops)]
  // Malformed entries are never used as keys (they would let a client mint unlimited buckets).
  return normalizeIp(candidate) || socketIp
}

function credentialKey(req) {
  const auth = String(req.headers?.authorization || '')
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim()
  const apiKey = String(req.headers?.['x-api-key'] || req.headers?.['x-inferxe-key'] || '').trim()
  const secret = bearer || apiKey
  return secret ? crypto.createHash('sha256').update(secret).digest('hex').slice(0, 32) : null
}

/**
 * Fixed-window counters in this process. The default store: correct while Render runs a single gateway instance.
 */
export function createMemoryStore({ maxKeys = 50_000 } = {}) {
  const buckets = new Map()

  function hit(key, windowMs, t) {
    let b = buckets.get(key)
    if (!b || b.resetAt <= t) {
      if (buckets.size >= maxKeys) for (const [k, v] of buckets) if (v.resetAt <= t) buckets.delete(k)
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value) // still full: drop the oldest window
      b = { count: 0, resetAt: t + windowMs }
      buckets.set(key, b)
    }
    b.count += 1
    return { count: b.count, resetAt: b.resetAt }
  }

  return { hitMany: async (entries, t) => entries.map((e) => hit(e.key, e.windowMs, t)), size: () => buckets.size }
}

/**
 * Counters shared by every gateway instance: migration 017's public.rate_limit_hit (an atomic upsert per key; one
 * round trip per request for both keys). If the database cannot be reached, the hits go to an in-process store
 * instead: each instance still enforces the limits on its own traffic, so an outage neither removes limiting nor
 * refuses all traffic. One warning is logged per outage.
 */
export function createSupabaseStore(supabase, { fallback = createMemoryStore(), warn = console.warn } = {}) {
  let degraded = false
  return {
    async hitMany(entries, t) {
      try {
        const { data, error } = await supabase.rpc('rate_limit_hit', {
          p_keys: entries.map((e) => e.key),
          p_window_ms: entries.map((e) => e.windowMs),
        })
        if (error || !Array.isArray(data) || data.length !== entries.length) throw new Error(error?.message || 'unexpected response')
        const hits = data.map((row) => ({ count: Number(row.hit_count), resetAt: Date.parse(row.reset_at) }))
        if (hits.some((h) => !Number.isFinite(h.count) || !Number.isFinite(h.resetAt))) throw new Error('unexpected response')
        degraded = false
        return hits
      } catch (err) {
        if (!degraded) warn('[rate-limit] Shared store unavailable; enforcing per-instance limits:', err?.message || 'error')
        degraded = true
        return fallback.hitMany(entries, t)
      }
    },
    size: () => fallback.size(),
  }
}

/** The configured store: RATE_LIMIT_STORE=supabase (needs migration 017) or the in-process default. */
export function storeFromEnv(env = process.env, getSupabase) {
  if (String(env.RATE_LIMIT_STORE || '').trim().toLowerCase() !== 'supabase') return createMemoryStore()
  return createSupabaseStore(getSupabase())
}

export function createRateLimiter({ rules = DEFAULT_RULES, ipCeiling = IP_CEILING, now = () => Date.now(), maxKeys = 50_000, hops, store } = {}) {
  const counters = store || createMemoryStore({ maxKeys })
  const retryAfter = (hit, t) => Math.max(1, Math.ceil((hit.resetAt - t) / 1000))

  /** null when allowed; otherwise { rule, retryAfter } (seconds). */
  async function check(req, pathname) {
    const rule = rules.find((r) => r.match(pathname))
    if (!rule) return null
    const t = now()
    const ip = getClientIp(req, hops ?? trustedProxyHops())
    const cred = credentialKey(req)
    const [ceiling, own] = await counters.hitMany([
      { key: `${ipCeiling.name}|${ip}`, windowMs: ipCeiling.windowMs },
      { key: `${rule.name}|${cred ? `c:${cred}` : `ip:${ip}`}`, windowMs: rule.windowMs },
    ], t)
    if (ceiling.count > ipCeiling.limit) return { rule: ipCeiling.name, retryAfter: retryAfter(ceiling, t) }
    return own.count > rule.limit ? { rule: rule.name, retryAfter: retryAfter(own, t) } : null
  }

  /** Sends 429 and resolves true when the request is over its limit. */
  async function enforce(req, res, pathname) {
    const blocked = await check(req, pathname)
    if (!blocked) return false
    res.statusCode = 429
    res.setHeader('Retry-After', String(blocked.retryAfter))
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: false, error: 'Too many requests. Please slow down and try again shortly.', retry_after: blocked.retryAfter }))
    return true
  }

  return { check, enforce, size: () => counters.size() }
}
