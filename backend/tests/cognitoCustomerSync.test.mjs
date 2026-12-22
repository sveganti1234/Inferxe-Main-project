import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import test from 'node:test'

// Admin "Sync Cognito": creates profiles only for confirmed, enabled, email-verified Cognito users who have none;
// never modifies existing profiles; reports missing AWS credentials/permissions as errors, never as "0 synced".
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'

const { syncCognitoCustomers, listCognitoUsers, cognitoSyncConfig } = await import('../database/cognitoCustomerSync.js')
const svc = await import('../database/supabaseCustomerService.js')

const ENV = { COGNITO_USER_POOL_ID: 'ap-south-1_TestPool', COGNITO_REGION: 'ap-south-1' }
const user = (sub, extra = {}) => ({ sub, email: `${sub}@example.test`, email_verified: true, name: `User ${sub}`, phone_number: null, status: 'CONFIRMED', enabled: true, ...extra })

test('creates only missing eligible profiles, counts conflicts and failures, and audits the run', async () => {
  const created = []
  const audits = []
  const result = await syncCognitoCustomers({
    adminEmail: 'admin@x.test',
    env: ENV,
    client: {},
    listUsers: async () => [
      user('existing'),
      user('new-1'),
      user('new-2'),
      user('conflict'),
      user('broken'),
      user('unconfirmed', { status: 'UNCONFIRMED' }),
      user('disabled', { enabled: false }),
      user('unverified', { email_verified: false }),
      user('no-email', { email: null }),
    ],
    existingIds: async (ids) => {
      assert.deepEqual(ids, ['existing', 'new-1', 'new-2', 'conflict', 'broken'], 'only eligible users are looked up')
      return new Set(['existing'])
    },
    createProfile: async (p) => {
      if (p.cognito_sub === 'conflict') throw Object.assign(new Error('taken'), { code: 'PROFILE_LINK_REFUSED' })
      if (p.cognito_sub === 'broken') throw new Error('HTTP 500')
      created.push(p)
    },
    audit: async (entry) => { audits.push(entry) },
  })
  assert.deepEqual(created.map((p) => p.cognito_sub), ['new-1', 'new-2'], 'existing profiles are never written')
  assert.deepEqual(created[0], { cognito_sub: 'new-1', email: 'new-1@example.test', full_name: 'User new-1', phone_number: null })
  assert.deepEqual(result, { syncedCount: 9, eligibleCount: 5, existingCount: 1, newCount: 2, skippedCount: 4, conflictCount: 1, failedCount: 1 })
  assert.equal(audits.length, 1)
  assert.equal(audits[0].action, 'admin.customers.cognito_synced')
  assert.equal(audits[0].details.administrator_email, 'admin@x.test')
  assert.equal(audits[0].details.newCount, 2)
})

test('missing pool configuration is a 503, not an empty sync', () => {
  assert.throws(() => cognitoSyncConfig({}), (e) => e.statusCode === 503 && e.code === 'COGNITO_SYNC_NOT_CONFIGURED')
  assert.deepEqual(cognitoSyncConfig({ COGNITO_USER_POOL_ID: 'ap-south-1_X' }), { userPoolId: 'ap-south-1_X', region: 'ap-south-1' }, 'region falls back to the pool prefix')
})

test('AWS credential and permission failures become clear 503 errors', async () => {
  const failing = (name, message = 'x') => ({ send: async () => { throw Object.assign(new Error(message), { name }) } })
  await assert.rejects(listCognitoUsers({ client: failing('CredentialsProviderError', 'Could not load credentials from any providers'), userPoolId: 'p' }),
    (e) => e.statusCode === 503 && e.code === 'COGNITO_SYNC_NO_CREDENTIALS')
  await assert.rejects(listCognitoUsers({ client: failing('AccessDeniedException'), userPoolId: 'p' }),
    (e) => e.statusCode === 503 && e.code === 'COGNITO_SYNC_ACCESS_DENIED')
  await assert.rejects(listCognitoUsers({ client: failing('ResourceNotFoundException'), userPoolId: 'p' }),
    (e) => e.code === 'COGNITO_SYNC_POOL_NOT_FOUND')
})

test('pages through ListUsers and maps attributes', async () => {
  const pages = [
    { Users: [{ UserStatus: 'CONFIRMED', Enabled: true, Attributes: [{ Name: 'sub', Value: 's1' }, { Name: 'email', Value: 'a@x.test' }, { Name: 'email_verified', Value: 'true' }, { Name: 'given_name', Value: 'Asha' }, { Name: 'family_name', Value: 'Rao' }] }], PaginationToken: 't2' },
    { Users: [{ UserStatus: 'UNCONFIRMED', Enabled: false, Attributes: [{ Name: 'sub', Value: 's2' }] }] },
  ]
  const tokens = []
  const client = { send: async (cmd) => { tokens.push(cmd.input.PaginationToken); return pages.shift() } }
  const users = await listCognitoUsers({ client, userPoolId: 'p' })
  assert.deepEqual(tokens, [undefined, 't2'])
  assert.deepEqual(users[0], { sub: 's1', email: 'a@x.test', email_verified: true, name: 'Asha Rao', phone_number: null, status: 'CONFIRMED', enabled: true })
  assert.equal(users[1].enabled, false)
})

test('profile creation inserts once, never patches, and a 409 is a refused link', async () => {
  const real = globalThis.fetch
  const calls = []
  let status = 201
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return new Response(null, { status }) }
  try {
    await svc.createDirectoryCustomerProfile({ cognito_sub: 'sub-1', email: ' Asha@Example.Test ', full_name: 'Asha Rao' })
    assert.equal(calls[0].init.method, 'POST')
    const body = JSON.parse(calls[0].init.body)
    assert.equal(body.email, 'asha@example.test')
    assert.equal(body.role, 'customer')
    assert.equal(body.status, 'active')

    status = 409
    await assert.rejects(svc.createDirectoryCustomerProfile({ cognito_sub: 'sub-2', email: 'b@x.test' }), (e) => e.code === 'PROFILE_LINK_REFUSED')
    status = 500
    await assert.rejects(svc.createDirectoryCustomerProfile({ cognito_sub: 'sub-3', email: 'c@x.test' }), /HTTP 500/)
    assert.ok(calls.every((c) => c.init.method === 'POST'))
  } finally { globalThis.fetch = real }
})

test('existing-profile lookup batches ids into PostgREST in-filters', async () => {
  const real = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => { urls.push(new URL(String(url))); return new Response(JSON.stringify([{ user_id: 'id-3' }]), { status: 200 }) }
  try {
    const ids = Array.from({ length: 150 }, (_, i) => `id-${i}`)
    const found = await svc.findExistingProfileIds(ids)
    assert.equal(urls.length, 2)
    assert.match(urls[0].searchParams.get('user_id'), /^in\.\("id-0","id-1",/)
    assert.ok(found.has('id-3'))
    assert.equal((await svc.findExistingProfileIds([])).size, 0)
  } finally { globalThis.fetch = real }
})
