/** Inviting a user without working AWS settings says what to fix and saves nothing. No network: the AWS client is mocked. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider'
import { createSupabaseApiMiddleware } from '../supabaseApi.js'

const ENV = ['AWS_COGNITO_USER_POOL_ID', 'AWS_REGION', 'AWS_COGNITO_REGION', 'COGNITO_REGION']

async function invite(t, region) {
  const saved = ENV.map((k) => [k, process.env[k]])
  t.after(() => saved.forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v))))
  ENV.forEach((k) => delete process.env[k])
  process.env.AWS_COGNITO_USER_POOL_ID = 'ap-south-1_test'
  if (region) process.env.AWS_REGION = region

  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: null, error: null }), insert: () => assert.fail('nothing may be saved') }
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
    full_name: 'New User', email: 'new@example.test', role: 'customer', status: 'active', model_access: 'all', provider_access: 'all',
    selected_models: [], selected_providers: [], api_access: true, analytics_access: true, monthly_spend_limit: null, rate_limit: '', internal_note: '',
  }))]), { method: 'POST', url: '/api/admin/data/users', headers: { 'content-type': 'application/json' } })
  const res = { body: '', setHeader() {}, end(chunk = '') { this.body += chunk } }
  await createSupabaseApiMiddleware({ supabase: { from: () => query }, admin: { email: 'admin@example.test' } })(req, res, () => {})
  return { status: res.statusCode, error: JSON.parse(res.body).error }
}

test('a missing AWS region is named in the error', async (t) => {
  const result = await invite(t, null)
  assert.equal(result.status, 503)
  assert.match(result.error, /AWS_REGION/)
})

test('missing or refused AWS credentials are named in the error', async (t) => {
  t.mock.method(CognitoIdentityProviderClient.prototype, 'send', async () => {
    throw Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' })
  })
  const result = await invite(t, 'ap-south-1')
  assert.equal(result.status, 503)
  assert.match(result.error, /AWS credentials/)
})
