import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'

// GPU and LLM wishlists end to end: the real customer API handler against the local Supabase REST mock,
// served on loopback. Regression for saved-listing lookups that returned every row instead of filtering by id.

const savedEnv = process.env.INFERXE_LOCAL_MOCK_SUPABASE
process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
const { createMockSupabaseMiddleware } = await import('../dev/mockSupabaseRest.js')
const { handleCustomerApi } = await import('../api/supabaseApi.js')
const mock = createMockSupabaseMiddleware()
if (savedEnv === undefined) delete process.env.INFERXE_LOCAL_MOCK_SUPABASE
else process.env.INFERXE_LOCAL_MOCK_SUPABASE = savedEnv

// Test-only verifier: the bearer token is the user id. Production always verifies the Cognito token.
const authenticate = async (req) => ({ sub: String(req.headers.authorization || '').replace('Bearer ', '') })

let server
let baseUrl
let supabase

test.before(async () => {
  server = http.createServer((req, res) => {
    mock(req, res, () => {
      const path = req.url.split('?')[0]
      if (path.startsWith('/api/customer')) return handleCustomerApi(req, res, path, { authenticate, supabase })
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
  supabase = createClient(baseUrl, 'local-mock-service-key', { auth: { persistSession: false, autoRefreshToken: false } })
  await supabase.from('gpu_listings').insert([
    { id: 'wishlist-l40s', provider_id: null, name: 'NVIDIA L40S', gpu_model: 'L40S', status: 'available', hourly_price: 100, currency: 'INR' },
    { id: 'wishlist-h100', provider_id: null, name: 'NVIDIA H100', gpu_model: 'H100', status: 'available', hourly_price: 275, currency: 'INR' },
  ])
  for (const userId of ['wl-user-a', 'wl-owner', 'wl-other', 'wl-user-c', 'wl-llm-owner', 'wl-llm-other']) {
    await supabase.from('profiles').upsert({
      user_id: userId,
      email: `${userId}@example.test`,
      full_name: userId,
      role: 'customer',
      status: 'active',
    })
  }
})

test.after(() => new Promise((resolve) => server.close(resolve)))

async function api(user, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, json: await response.json().catch(() => null) }
}

const savedRows = async (user) => (await api(user, 'GET', '/api/customer/workspace')).json.workspace.saved_gpu_listings

test('saving a GPU listing succeeds, persists, and is idempotent', async () => {
  const { json } = await api('wl-user-a', 'GET', '/api/customer/workspace')
  const listingId = json.workspace.gpu_listings[0].id

  const first = await api('wl-user-a', 'POST', '/api/customer/saved-listings', { listing_id: listingId })
  assert.equal(first.status, 201, JSON.stringify(first.json))
  assert.equal(first.json.saved_listing.listing_id, listingId)
  assert.equal(first.json.saved_listing.user_id, 'wl-user-a')

  const again = await api('wl-user-a', 'POST', '/api/customer/saved-listings', { listing_id: listingId })
  assert.equal(again.status, 201)
  assert.equal(again.json.saved_listing.id, first.json.saved_listing.id, 'saving twice returns the same row')
  assert.deepEqual((await savedRows('wl-user-a')).map((r) => r.listing_id), [listingId], 'no duplicate entry')

  const removed = await api('wl-user-a', 'DELETE', `/api/customer/saved-listings/${encodeURIComponent(listingId)}`)
  assert.equal(removed.status, 200)
  assert.deepEqual(await savedRows('wl-user-a'), [])
})

test("one customer's wishlist is invisible to and cannot be removed by another customer", async () => {
  const { json } = await api('wl-owner', 'GET', '/api/customer/workspace')
  const listingId = json.workspace.gpu_listings[1].id
  assert.equal((await api('wl-owner', 'POST', '/api/customer/saved-listings', { listing_id: listingId })).status, 201)

  assert.deepEqual(await savedRows('wl-other'), [], 'another customer sees none of the rows')
  const foreignDelete = await api('wl-other', 'DELETE', `/api/customer/saved-listings/${encodeURIComponent(listingId)}`)
  assert.equal(foreignDelete.status, 200, 'a delete only ever touches the caller’s own rows')
  assert.deepEqual((await savedRows('wl-owner')).map((r) => r.listing_id), [listingId], "the owner's row survives")
})

test('saving an unknown listing is a 404, not the generic unavailable error', async () => {
  const result = await api('wl-user-c', 'POST', '/api/customer/saved-listings', { listing_id: 'no-such-listing' })
  assert.equal(result.status, 404)
  assert.equal(result.json.error, 'GPU listing was not found.')
})

test('LLM model wishlists persist per customer and support idempotent save and scoped removal', async () => {
  const item = {
    model_id: 'meta-llama/llama-3.1-8b-instruct',
    model_name: 'Llama 3.1 8B',
    provider: 'openrouter',
    playground_model_id: 'openrouter/meta-llama/llama-3.1-8b-instruct',
  }
  const first = await api('wl-llm-owner', 'POST', '/api/customer/llm-wishlist', item)
  assert.equal(first.status, 201, JSON.stringify(first.json))
  assert.equal(first.json.item.user_id, 'wl-llm-owner')

  const duplicate = await api('wl-llm-owner', 'POST', '/api/customer/llm-wishlist', item)
  assert.equal(duplicate.status, 201)
  assert.equal(duplicate.json.item.model_id, item.model_id)

  const ownerList = await api('wl-llm-owner', 'GET', '/api/customer/llm-wishlist')
  assert.deepEqual(ownerList.json.items.map((saved) => saved.model_id), [item.model_id])
  assert.deepEqual((await api('wl-llm-other', 'GET', '/api/customer/llm-wishlist')).json.items, [])

  assert.equal(
    (await api('wl-llm-other', 'DELETE', `/api/customer/llm-wishlist/${encodeURIComponent(item.model_id)}`)).status,
    200,
  )
  assert.deepEqual((await api('wl-llm-owner', 'GET', '/api/customer/llm-wishlist')).json.items.map((saved) => saved.model_id), [item.model_id])

  assert.equal(
    (await api('wl-llm-owner', 'DELETE', `/api/customer/llm-wishlist/${encodeURIComponent(item.model_id)}`)).status,
    200,
  )
  assert.deepEqual((await api('wl-llm-owner', 'GET', '/api/customer/llm-wishlist')).json.items, [])
})

test('the mock refuses an unfiltered saved-listings delete instead of wiping every wishlist', async () => {
  const response = await fetch(`${baseUrl}/rest/v1/saved_gpu_listings`, { method: 'DELETE' })
  assert.equal(response.status, 400)
})
