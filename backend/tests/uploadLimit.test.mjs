import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

// Single-upload limit: 50 MB in development (Supabase Free plan), 500 MB everywhere else, including production.
// The server is authoritative (signed-url refuses an oversized declared size) and reports the limit to the browser.
process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
const { createSupabaseApiMiddleware, maxSingleUploadBytes } = await import('../api/supabaseApi.js')

const MB = 1024 * 1024
const DEV = { INFERXE_ENV: 'development' }
const PROD = { INFERXE_ENV: 'production' }

function fakeSupabase() {
  return {
    rpc: async () => ({ data: 0, error: null }), // migration 016's customer_storage_used_bytes: nothing stored yet
    from() {
      const q = {
        select() { return q }, eq() { return q }, in() { return q }, order() { return q }, ilike() { return q },
        maybeSingle: async () => ({ data: { user_id: 'sub-a', status: 'active', role: 'customer', organization_id: null }, error: null }),
        then(res, rej) { return Promise.resolve({ data: [], error: null }).then(res, rej) },
      }
      return q
    },
    storage: {
      from() {
        return { createSignedUploadUrl: async (path) => ({ data: { signedUrl: 'https://signed.example/u', token: 't', path }, error: null }) }
      },
    },
  }
}

// Runs one request with exactly the given environment markers set (and the other guard variables removed).
async function withEnv(env, fn) {
  const keys = ['INFERXE_ENV', 'INFERXE_DEVELOPMENT_SUPABASE_REF']
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  for (const k of keys) delete process.env[k]
  Object.assign(process.env, env)
  try { return await fn() } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  }
}

async function call(method, url, body) {
  const mw = createSupabaseApiMiddleware({ authenticate: async () => ({ sub: 'sub-a' }), supabase: fakeSupabase() })
  const req = Readable.from(body ? [JSON.stringify(body)] : [])
  Object.assign(req, { method, url, headers: { authorization: 'Bearer x', 'content-type': 'application/json' } })
  const res = { statusCode: 0, body: '', setHeader() {}, end(c = '') { this.body += c } }
  const errors = console.error
  console.error = () => {}
  try { await mw(req, res, () => {}) } finally { console.error = errors }
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') }
}

const signedUpload = (env, size) => withEnv(env, () => call('POST', '/api/customer/storage/signed-url',
  { bucket: 'workspace-files', path: 'sub-a/data/file.bin', action: 'upload', size_bytes: size }))

test('the limit follows the environment: 50 MB in development, 500 MB in production and when unmarked', () => {
  assert.equal(maxSingleUploadBytes(DEV), 50 * MB)
  assert.equal(maxSingleUploadBytes({ INFERXE_DEVELOPMENT_SUPABASE_REF: 'abcdefghijklmnopqrst' }), 50 * MB)
  assert.equal(maxSingleUploadBytes(PROD), 500 * MB)
  assert.equal(maxSingleUploadBytes({ NODE_ENV: 'production' }), 500 * MB)
  assert.equal(maxSingleUploadBytes({}), 500 * MB)
})

test('development: 10 MB and exactly 50 MB accepted, above 50 MB refused with the limit in the message', async () => {
  assert.equal((await signedUpload(DEV, 10 * MB)).status, 200)
  assert.equal((await signedUpload(DEV, 50 * MB)).status, 200)
  const over = await signedUpload(DEV, 50 * MB + 1)
  assert.equal(over.status, 413)
  assert.equal(over.body.error, 'File size exceeds the maximum upload limit of 50 MB.')
})

test('production: unchanged 500 MB limit', async () => {
  assert.equal((await signedUpload(PROD, 51 * MB)).status, 200)
  assert.equal((await signedUpload(PROD, 500 * MB)).status, 200)
  const over = await signedUpload(PROD, 500 * MB + 1)
  assert.equal(over.status, 413)
  assert.equal(over.body.error, 'File size exceeds the maximum upload limit of 500 MB.')
})

test('the file listing reports the active limit to the browser', async () => {
  const dev = await withEnv(DEV, () => call('GET', '/api/customer/storage/files?folder=/'))
  assert.equal(dev.status, 200)
  assert.equal(dev.body.usage.max_upload_bytes, 50 * MB)
  const prod = await withEnv(PROD, () => call('GET', '/api/customer/storage/files?folder=/'))
  assert.equal(prod.body.usage.max_upload_bytes, 500 * MB)
})
