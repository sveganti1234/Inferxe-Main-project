import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'

import { triggerSuperAdminGovernanceNotification } from '../auth/adminAuth.js'

// Like supabase-js query builders: awaitable (then) but WITHOUT .catch(), and errors come back as { error }.
function realisticSupabase({ superadmins, profiles = [], failInsert = false }) {
  const tables = { admin_users: superadmins, profiles, notifications: [] }
  return {
    tables,
    from(table) {
      let op = 'select'
      let payload
      let options = {}
      const filters = []
      const run = async () => {
        if (op === 'select') {
          return { data: tables[table].filter((r) => filters.every(([k, v]) => r[k] === v)), error: null }
        }
        if (table === 'notifications' && failInsert) return { data: null, error: { code: '23503' } }
        if (op === 'upsert') {
          const existing = tables[table].find((r) => r.user_id === payload.user_id)
          if (existing && options.ignoreDuplicates) return { data: null, error: null }
          if (existing) Object.assign(existing, payload)
          else tables[table].push({ ...payload })
          return { data: null, error: null }
        }
        tables[table].push({ ...payload })
        return { data: null, error: null }
      }
      const b = {
        select() { return b },
        eq(k, v) { filters.push([k, v]); return b },
        insert(p) { op = 'insert'; payload = p; return b },
        upsert(p, o = {}) { op = 'upsert'; payload = p; options = o; return b },
        then(onFulfilled, onRejected) { return run().then(onFulfilled, onRejected) },
      }
      return b
    },
  }
}

async function closedPort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const SA1 = { id: 'd9a494cb-1e8d-4bca-8142-19687fa9138b', email: 'admin@inferxe.com', role: 'superadmin', is_active: true }
const SA2 = { id: 'e1111111-1111-4111-8111-111111111111', email: 'second@inferxe.com', role: 'superadmin', is_active: true }

test('fallback stores one notification per active superadmin when the notifications service is down', async (t) => {
  const saved = process.env.NOTIFICATIONS_PORT
  process.env.NOTIFICATIONS_PORT = String(await closedPort())
  t.after(() => { saved === undefined ? delete process.env.NOTIFICATIONS_PORT : (process.env.NOTIFICATIONS_PORT = saved) })

  const existingProfile = { user_id: SA2.id, email: SA2.email, full_name: 'Second Admin', role: 'admin' }
  const supabase = realisticSupabase({ superadmins: [SA1, SA2], profiles: [existingProfile] })
  const ok = await triggerSuperAdminGovernanceNotification({
    event: 'SUPERADMIN_ADMIN_CREATED',
    actorAdmin: { id: SA1.id, email: SA1.email },
    targetAdminId: 'new-admin-id',
    targetEmail: 'new@inferxe.com',
    req: { headers: {} },
    supabaseClient: supabase,
  })

  assert.equal(ok, true)
  assert.deepEqual(supabase.tables.notifications.map((n) => n.user_id).sort(), [SA1.id, SA2.id].sort())
  assert.ok(supabase.tables.notifications.every((n) => n.notification_type === 'SUPERADMIN_ADMIN_CREATED'))
  // An existing profile is never overwritten (it used to get the actor's email); a missing one gets its own email.
  assert.deepEqual(supabase.tables.profiles.find((p) => p.user_id === SA2.id), existingProfile)
  assert.equal(supabase.tables.profiles.find((p) => p.user_id === SA1.id).email, SA1.email)
})

test('fallback reports failure when nothing could be stored', async (t) => {
  const saved = process.env.NOTIFICATIONS_PORT
  process.env.NOTIFICATIONS_PORT = String(await closedPort())
  t.after(() => { saved === undefined ? delete process.env.NOTIFICATIONS_PORT : (process.env.NOTIFICATIONS_PORT = saved) })

  const supabase = realisticSupabase({ superadmins: [SA1], failInsert: true })
  const ok = await triggerSuperAdminGovernanceNotification({
    event: 'SUPERADMIN_ADMIN_DELETED',
    actorAdmin: { id: SA1.id, email: SA1.email },
    targetAdminId: 'old-admin-id',
    targetEmail: 'old@inferxe.com',
    req: { headers: {} },
    supabaseClient: supabase,
  })
  assert.equal(ok, false)
})
