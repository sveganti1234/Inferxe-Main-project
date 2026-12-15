import '../../tests/support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import test from 'node:test'

const { recordAdminAuditLog } = await import('../adminSessionStore.js')

// Fake audit_logs table enforcing the real FK: actor_user_id must be NULL or an existing profiles.user_id.
function fakeClient(profileIds = []) {
  const rows = []
  return {
    rows,
    from(table) {
      assert.equal(table, 'audit_logs')
      return {
        async insert(row) {
          if (row.actor_user_id != null && !profileIds.includes(row.actor_user_id)) {
            return { error: { code: '23503', message: 'violates foreign key constraint audit_logs_actor_user_id_fkey' } }
          }
          rows.push(row)
          return { error: null }
        },
      }
    },
  }
}

const ADMIN_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

test('admin audit record is inserted and keeps the admin id in details, not actor_user_id', async () => {
  const client = fakeClient()
  const ok = await recordAdminAuditLog({
    action: 'admin.user.created', targetType: 'admin_user', targetId: 'new@inferxe.com',
    details: { actor_admin_id: ADMIN_ID, role: 'admin', password: 'never-stored' },
  }, client)
  assert.equal(ok, true)
  assert.equal(client.rows.length, 1)
  const row = client.rows[0]
  assert.equal('actor_user_id' in row, false)
  assert.deepEqual(row.details, { actor_admin_id: ADMIN_ID, role: 'admin' })
  assert.equal(row.action, 'admin.user.created')
})

test('admin_id in details and an explicit actorUserId are both recorded without touching actor_user_id', async () => {
  const client = fakeClient()
  assert.equal(await recordAdminAuditLog({ action: 'admin.session.revoked', details: { admin_id: ADMIN_ID } }, client), true)
  assert.equal(await recordAdminAuditLog({ action: 'admin.event', actorUserId: ADMIN_ID }, client), true)
  assert.equal(client.rows.length, 2)
  assert.ok(client.rows.every((r) => !('actor_user_id' in r)))
  assert.equal(client.rows[0].details.admin_id, ADMIN_ID)
  assert.equal(client.rows[1].details.actor_admin_id, ADMIN_ID)
})
