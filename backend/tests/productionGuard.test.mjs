import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEV_REF_VAR,
  PRODUCTION_HOSTS_VAR,
  ProductionGuardError,
  assertRestUrlAllowed,
  isProductionGuardActive,
} from '../lib/productionGuard.js'
import { getSupabaseAdminClient } from '../lib/supabase.js'
import { updateCustomerHeartbeat } from '../database/supabaseCustomerService.js'
import { upsertCognitoProfile } from '../database/supabaseProfiles.js'
import { TestSafetyError } from '../lib/testSafety.js'

// Fake project references only; nothing is contacted (the guard refuses first, and the test guard blocks the rest).
const DEV = 'aaaabbbbccccdddd0001'
const PROD = 'ppppqqqqrrrrssss0002'
const OTHER = 'zzzzyyyyxxxxwwww0003'
const DEV_ENV = { INFERXE_ENV: 'development', [DEV_REF_VAR]: DEV, [PRODUCTION_HOSTS_VAR]: `${PROD}.supabase.co` }
const FAKE_KEY = `sb_secret_${'f'.repeat(32)}`

function refused(fn) {
  let error
  try {
    fn()
  } catch (e) {
    error = e
  }
  assert.ok(error instanceof ProductionGuardError, `expected ProductionGuardError, got ${error}`)
  for (const secret of [DEV, PROD, OTHER]) assert.ok(!error.message.includes(secret), 'never names a project')
  return error
}

async function refusedAsync(fn) {
  const error = await fn().then(() => null, (e) => e)
  assert.ok(error instanceof ProductionGuardError, `expected ProductionGuardError, got ${error}`)
  return error
}

function withEnv(values, fn) {
  const saved = {}
  for (const k of Object.keys(values)) saved[k] = process.env[k]
  Object.assign(process.env, values)
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const result = fn()
    if (result && typeof result.then === 'function') return result.finally(restore)
    restore()
    return result
  } catch (e) {
    restore()
    throw e
  }
}

test('REST: only the exact development project is allowed', () => {
  assertRestUrlAllowed(`https://${DEV}.supabase.co`, 'test', DEV_ENV)
  assertRestUrlAllowed(`https://${DEV}.supabase.co/rest/v1/`, 'test', DEV_ENV)
  assert.match(refused(() => assertRestUrlAllowed(`https://${PROD}.supabase.co`, 'test', DEV_ENV)).message, /PRODUCTION/)
  refused(() => assertRestUrlAllowed(`https://${OTHER}.supabase.co`, 'test', DEV_ENV))
})

test('REST: production tricks, other hosts and malformed URLs are refused', () => {
  for (const url of [
    `https://${PROD.toUpperCase()}.supabase.co`, `https://${PROD}.supabase.co.`,
    `https://${DEV}.supabase.co@${PROD}.supabase.co`, `https://user:pw@${DEV}.supabase.co`,
    `https://${DEV}.supabase.co.evil.example`, `https://x${DEV}.supabase.co`, `https://${DEV}.supabase.com`,
    `http://${DEV}.supabase.co`, `https://${DEV}.supabase.co:8443`, 'https://203.0.113.10', 'not a url', '',
  ]) refused(() => assertRestUrlAllowed(url, 'test', DEV_ENV))
})

test('REST: the loopback mock stays allowed', () => {
  assertRestUrlAllowed('http://127.0.0.1:5174', 'test', DEV_ENV)
  assertRestUrlAllowed('http://localhost:5174', 'test', DEV_ENV)
})

test('missing or invalid configuration refuses everything in development', () => {
  for (const env of [
    { INFERXE_ENV: 'development' },
    { INFERXE_ENV: 'development', [DEV_REF_VAR]: DEV },
    { INFERXE_ENV: 'development', [PRODUCTION_HOSTS_VAR]: `${PROD}.supabase.co` },
    { ...DEV_ENV, [DEV_REF_VAR]: 'short' },
    { ...DEV_ENV, [PRODUCTION_HOSTS_VAR]: 'prod.example.com' },
    { ...DEV_ENV, [PRODUCTION_HOSTS_VAR]: `${DEV}.supabase.co` },
    { [DEV_REF_VAR]: DEV },
  ]) refused(() => assertRestUrlAllowed(`https://${DEV}.supabase.co`, 'test', env))
})

test('Render production mode is unaffected', () => {
  const render = { INFERXE_ENV: 'production', NODE_ENV: 'production' }
  assert.equal(isProductionGuardActive(render), false)
  assert.equal(isProductionGuardActive({}), false)
  assertRestUrlAllowed(`https://${PROD}.supabase.co`, 'test', render)
})

const CONNECTION_ENV = { ...DEV_ENV, SUPABASE_SERVICE_ROLE_KEY: FAKE_KEY, SUPABASE_SECRET_KEY: '', INFERXE_LOCAL_MOCK_SUPABASE: '' }

test('connection point lib/supabase.js getSupabaseAdminClient', () => {
  withEnv({ ...CONNECTION_ENV, SUPABASE_URL: `https://${PROD}.supabase.co` }, () => refused(() => getSupabaseAdminClient()))
  // Development passes the production guard; the test-network guard then stops it (no live mode).
  withEnv({ ...CONNECTION_ENV, SUPABASE_URL: `https://${DEV}.supabase.co` }, () =>
    assert.throws(() => getSupabaseAdminClient(), TestSafetyError))
  withEnv({ ...CONNECTION_ENV, SUPABASE_URL: '', INFERXE_LOCAL_MOCK_SUPABASE: '1' }, () =>
    assert.ok(getSupabaseAdminClient()))  // loopback mock preserved
})

test('connection point database/supabaseCustomerService.js getSupabaseConfig', async () => {
  await withEnv({ ...CONNECTION_ENV, SUPABASE_URL: `https://${PROD}.supabase.co` }, () =>
    refusedAsync(() => updateCustomerHeartbeat({ cognito_sub: 'fake-sub' })))
  await withEnv({ ...CONNECTION_ENV, SUPABASE_URL: `https://${DEV}.supabase.co` }, async () => {
    const error = await updateCustomerHeartbeat({ cognito_sub: 'fake-sub' }).then(() => null, (e) => e)
    assert.ok(error instanceof TestSafetyError, `development passes the production guard, got ${error}`)
  })
})

test('connection point database/supabaseProfiles.js upsertCognitoProfile (guarded even with an injected fetch)', async () => {
  const claims = { sub: 'fake-sub', email: 'fake@example.com' }
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  await withEnv(DEV_ENV, () => refusedAsync(() =>
    upsertCognitoProfile(claims, { supabaseUrl: `https://${PROD}.supabase.co`, serviceRoleKey: FAKE_KEY, secretKey: '', fetchImpl })))
  assert.equal(calls, 0, 'production was never requested')
  await withEnv(DEV_ENV, () =>
    upsertCognitoProfile(claims, { supabaseUrl: `https://${DEV}.supabase.co`, serviceRoleKey: FAKE_KEY, secretKey: '', fetchImpl })
      .catch(() => {}))  // the fake response shape does not matter: only that the request was allowed
  assert.ok(calls > 0, 'development was allowed')
})
