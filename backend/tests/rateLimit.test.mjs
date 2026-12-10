import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import test from 'node:test'

import { createMemoryStore, createRateLimiter, createSupabaseStore, DEFAULT_RULES, getClientIp, storeFromEnv, trustedProxyHops } from '../scripts/rateLimit.mjs'

const RENDER_PROXY = '10.214.0.7' // what Render's proxy looks like from inside the container

function req({ xff, socket = RENDER_PROXY, auth, apiKey } = {}) {
  const headers = {}
  if (xff !== undefined) headers['x-forwarded-for'] = xff
  if (auth) headers.authorization = auth
  if (apiKey) headers['x-api-key'] = apiKey
  return { headers, socket: { remoteAddress: socket } }
}

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

async function hammer(limiter, request, path, times) {
  let lastBlocked = null
  let allowed = 0
  for (let i = 0; i < times; i += 1) {
    const r = await limiter.check(request, path)
    if (r) lastBlocked = r
    else allowed += 1
  }
  return { allowed, lastBlocked }
}

test('client IP: Render appends the real address; spoofed left-hand entries are ignored', async () => {
  // Direct to Render: the client sends a fake header, Render appends the address it saw.
  assert.equal(getClientIp(req({ xff: '1.2.3.4, 203.0.113.9' }), 1), '203.0.113.9')
  assert.equal(getClientIp(req({ xff: '9.9.9.9, 8.8.8.8, 203.0.113.9' }), 1), '203.0.113.9')
  // Through Vercel: Vercel sets the browser address, Render appends Vercel's egress address.
  assert.equal(getClientIp(req({ xff: '198.51.100.20, 76.76.21.5' }), 1), '76.76.21.5')
  assert.equal(getClientIp(req({ xff: '198.51.100.20, 76.76.21.5' }), 2), '198.51.100.20')
  // No proxy trusted: only the socket counts, whatever the header says.
  assert.equal(getClientIp(req({ xff: '1.2.3.4' }), 0), RENDER_PROXY)
})

test('client IP: malformed or missing headers fall back to a real address, never to client text', async () => {
  assert.equal(getClientIp(req({ xff: 'not-an-ip' }), 1), RENDER_PROXY) // chain [not-an-ip, proxy]: pick is invalid
  assert.equal(getClientIp(req({ xff: '' }), 1), RENDER_PROXY)
  assert.equal(getClientIp(req({}), 1), RENDER_PROXY)
  assert.equal(getClientIp(req({ xff: '203.0.113.9:51234' }), 1), '203.0.113.9') // port stripped
  assert.equal(getClientIp(req({ xff: '[2001:db8::1]:443' }), 1), '2001:db8::1')
  assert.equal(getClientIp(req({ socket: '::ffff:192.0.2.1' }), 0), '192.0.2.1')
})

test('trusted hops: explicit setting, Render default, local default', async () => {
  assert.equal(trustedProxyHops({ TRUSTED_PROXY_HOPS: '2' }), 2)
  assert.equal(trustedProxyHops({ RENDER: 'true' }), 1)
  assert.equal(trustedProxyHops({}), 0)
  assert.equal(trustedProxyHops({ TRUSTED_PROXY_HOPS: 'abc', RENDER: 'true' }), 1)
  assert.equal(trustedProxyHops({ TRUSTED_PROXY_HOPS: '99' }), 5) // capped
})

test('guest chat is limited per client IP and recovers after the window', async () => {
  const c = clock()
  const limiter = createRateLimiter({ now: c.now, hops: 1 })
  const guest = req({ xff: '203.0.113.9' })
  const { allowed, lastBlocked } = await hammer(limiter, guest, '/api/chat', 25)
  assert.equal(allowed, 20)
  assert.equal(lastBlocked.rule, 'chat')
  assert.ok(lastBlocked.retryAfter >= 1 && lastBlocked.retryAfter <= 60)
  // another client is unaffected
  assert.equal(await limiter.check(req({ xff: '203.0.113.10' }), '/api/chat'), null)
  c.advance(60_000)
  assert.equal(await limiter.check(guest, '/api/chat'), null)
})

test('LLM portal chat is limited to 20 per minute per client IP', async () => {
  const c = clock()
  const limiter = createRateLimiter({ now: c.now, hops: 1 })
  const client = req({ xff: '203.0.113.9' })
  const { allowed, lastBlocked } = await hammer(limiter, client, '/api/llm/chat', 25)
  assert.equal(allowed, 20)
  assert.equal(lastBlocked.rule, 'llm-chat')
  assert.equal(await limiter.check(client, '/api/llm/chat/models'), null) // availability check is not an LLM call
  c.advance(60_000)
  assert.equal(await limiter.check(client, '/api/llm/chat'), null)
})

test('spoofing X-Forwarded-For does not create fresh buckets', async () => {
  const limiter = createRateLimiter({ now: clock().now, hops: 1 })
  let allowed = 0
  for (let i = 0; i < 40; i += 1) {
    // a new fake address on every request; Render still appends the real one
    if (!await limiter.check(req({ xff: `10.0.${i}.1, 203.0.113.9` }), '/api/chat')) allowed += 1
  }
  assert.equal(allowed, 20)
})

test('authenticated users are limited per credential, not per shared egress address', async () => {
  const limiter = createRateLimiter({ now: clock().now, hops: 1 })
  const egress = '76.76.21.5' // many users arrive from the same Vercel egress address
  const alice = req({ xff: `198.51.100.1, ${egress}`, auth: 'Bearer alice-token' })
  const bob = req({ xff: `198.51.100.2, ${egress}`, auth: 'Bearer bob-token' })
  assert.equal((await hammer(limiter, alice, '/api/v1/chat/completions', 130)).allowed, 120)
  assert.equal(await limiter.check(bob, '/api/v1/chat/completions'), null) // Bob keeps his own allowance
  const programmatic = req({ xff: egress, apiKey: 'ixk_live_example' })
  assert.equal((await hammer(limiter, programmatic, '/api/v1/chat/completions', 121)).allowed, 120)
})

test('a forged token cannot exhaust a real user\'s allowance, and rotating tokens hits the IP ceiling', async () => {
  const limiter = createRateLimiter({ now: clock().now, hops: 1, ipCeiling: { name: 'ip-ceiling', limit: 50, windowMs: 60_000 } })
  const attacker = '203.0.113.66'
  let blockedBy = null
  for (let i = 0; i < 60; i += 1) {
    const r = await limiter.check(req({ xff: attacker, auth: `Bearer fake-${i}` }), '/api/customer/profile')
    if (r) blockedBy = r.rule
  }
  assert.equal(blockedBy, 'ip-ceiling')
  // the victim, on another address with their own token, is untouched
  assert.equal(await limiter.check(req({ xff: '198.51.100.7', auth: 'Bearer victim-token' }), '/api/customer/profile'), null)
})

test('admin login and SSO have low limits; health, notebooks and non-API paths are not limited', async () => {
  const limiter = createRateLimiter({ now: clock().now, hops: 1 })
  const ip = req({ xff: '203.0.113.9' })
  assert.equal((await hammer(limiter, ip, '/api/admin/login', 25)).allowed, 20)
  assert.equal((await hammer(limiter, req({ xff: '203.0.113.8' }), '/api/sso/google/start', 35)).allowed, 30)
  for (const path of ['/healthz', '/', '/nb/123/lab', '/docs']) {
    assert.equal((await hammer(limiter, ip, path, 500)).allowed, 500, path)
  }
})

test('normal use of the customer console stays well inside the limits', async () => {
  const c = clock()
  const limiter = createRateLimiter({ now: c.now, hops: 1 })
  const user = req({ xff: '198.51.100.1, 76.76.21.5', auth: 'Bearer user-token' })
  // a busy console: about 4 API calls per second for 10 minutes
  for (let minute = 0; minute < 10; minute += 1) {
    for (let i = 0; i < 240; i += 1) assert.equal(await limiter.check(user, '/api/customer/workspace'), null)
    c.advance(60_000)
  }
})

test('enforce() answers 429 with Retry-After and a JSON body', async () => {
  const limiter = createRateLimiter({ now: clock().now, hops: 1, rules: [{ name: 'tiny', match: () => true, limit: 1, windowMs: 60_000 }] })
  const out = () => ({ statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v }, end(b) { this.body = b } })
  const r1 = out()
  assert.equal(await limiter.enforce(req({ xff: '203.0.113.9' }), r1, '/api/x'), false)
  const r2 = out()
  assert.equal(await limiter.enforce(req({ xff: '203.0.113.9' }), r2, '/api/x'), true)
  assert.equal(r2.statusCode, 429)
  assert.equal(r2.headers['retry-after'], '60')
  assert.equal(JSON.parse(r2.body).ok, false)
})

test('memory stays bounded when many addresses appear', async () => {
  const c = clock()
  const limiter = createRateLimiter({ now: c.now, hops: 0, maxKeys: 1000 })
  for (let i = 0; i < 5000; i += 1) await limiter.check(req({ socket: `10.${(i >> 8) & 255}.${i & 255}.1` }), '/api/chat')
  assert.ok(limiter.size() <= 1000, String(limiter.size()))
})

test('every rule has a positive limit and window', async () => {
  for (const r of DEFAULT_RULES) assert.ok(r.limit > 0 && r.windowMs > 0, r.name)
})

// ── shared store (migration 017): several gateway instances, one set of counters ─────────────────────────────────────

/** In-memory stand-in for public.rate_limit_hit with the same contract: one atomic increment per key, fixed windows. */
function fakeSharedDatabase(now) {
  const rows = new Map()
  let down = false
  return {
    setDown(value) { down = value },
    rows,
    async rpc(name, { p_keys, p_window_ms }) {
      assert.equal(name, 'rate_limit_hit')
      if (down) return { data: null, error: { message: 'connect ECONNREFUSED' } }
      const t = now()
      return {
        data: p_keys.map((key, i) => {
          let row = rows.get(key)
          if (!row || row.resetAt <= t) row = { count: 0, resetAt: t + p_window_ms[i] }
          row.count += 1
          rows.set(key, row)
          return { key, hit_count: row.count, reset_at: new Date(row.resetAt).toISOString() }
        }),
        error: null,
      }
    },
  }
}

test('shared store: two instances share one allowance per client (no doubling when scaled out)', async () => {
  const c = clock(Date.parse('2026-12-01T00:00:00Z'))
  const db = fakeSharedDatabase(c.now)
  const a = createRateLimiter({ now: c.now, hops: 1, store: createSupabaseStore(db) })
  const b = createRateLimiter({ now: c.now, hops: 1, store: createSupabaseStore(db) })
  const guest = req({ xff: '203.0.113.9' })
  let allowed = 0
  for (let i = 0; i < 30; i += 1) if (!(await (i % 2 ? a : b).check(guest, '/api/chat'))) allowed += 1
  assert.equal(allowed, 20, 'the 20/min chat limit holds across both instances')
  // per-credential and per-IP keys stay separate in the shared table too
  assert.equal(await a.check(req({ xff: '203.0.113.10' }), '/api/chat'), null)
  for (const key of db.rows.keys()) assert.ok(!key.includes('Bearer') && key.length <= 200, key)
  c.advance(60_000)
  assert.equal(await b.check(guest, '/api/chat'), null, 'window resets')
})

test('shared store: admin login limit and spoofed X-Forwarded-For hold across instances', async () => {
  const c = clock(Date.parse('2026-12-01T00:00:00Z'))
  const db = fakeSharedDatabase(c.now)
  const instances = [0, 1, 2].map(() => createRateLimiter({ now: c.now, hops: 1, store: createSupabaseStore(db) }))
  let allowed = 0
  for (let i = 0; i < 30; i += 1) {
    if (!(await instances[i % 3].check(req({ xff: `10.9.${i}.1, 203.0.113.50` }), '/api/admin/login'))) allowed += 1
  }
  assert.equal(allowed, 20)
})

test('shared store unavailable: each instance falls back to its own limits, never unlimited, never refusing all', async () => {
  const c = clock(Date.parse('2026-12-01T00:00:00Z'))
  const db = fakeSharedDatabase(c.now)
  const warnings = []
  const limiter = createRateLimiter({ now: c.now, hops: 1, store: createSupabaseStore(db, { warn: (...m) => warnings.push(m.join(' ')) }) })
  db.setDown(true)
  const guest = req({ xff: '203.0.113.9' })
  assert.equal((await hammer(limiter, guest, '/api/chat', 25)).allowed, 20)
  assert.equal(warnings.length, 1, 'one warning per outage')
  assert.ok(!warnings[0].includes('203.0.113.9'))
  db.setDown(false)
  assert.equal(await limiter.check(req({ xff: '203.0.113.77' }), '/api/chat'), null, 'back on the shared store')
})

test('shared store: a malformed database answer is treated as an outage', async () => {
  const limiter = createRateLimiter({ now: clock().now, hops: 1, store: createSupabaseStore({ rpc: async () => ({ data: [{}], error: null }) }, { warn: () => {} }) })
  assert.equal((await hammer(limiter, req({ xff: '203.0.113.9' }), '/api/chat', 25)).allowed, 20)
})

test('store selection: memory by default, Postgres only with RATE_LIMIT_STORE=supabase', async () => {
  let asked = 0
  const getSupabase = () => { asked += 1; return { rpc: async () => ({ data: null, error: { message: 'x' } }) } }
  assert.equal(typeof storeFromEnv({}, getSupabase).hitMany, 'function')
  assert.equal(asked, 0)
  storeFromEnv({ RATE_LIMIT_STORE: 'supabase' }, getSupabase)
  assert.equal(asked, 1)
  assert.equal(createMemoryStore().size(), 0)
})
