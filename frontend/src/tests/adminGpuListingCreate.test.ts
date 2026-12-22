import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createAdminGpuListing,
  updateAdminGpuPrice,
  fetchAdminGpuListings,
  removeAdminGpuListing,
  updateAdminGpuListing,
  type GpuListingCreateResponse,
} from '../lib/adminNotificationService'
import * as authStore from '../lib/authStore'

const mockFetch = vi.fn()
const TEST_ADMIN_TOKEN =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhZG1pbl91c3JfMDAxIiwicm9sZSI6ImFkbWluIiwiZXhwIjo0MTAyNDQ0ODAwfQ.test_sig'

function mockJsonResponse(status: number, body: unknown) {
  mockFetch.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  )
}

describe('GPU Listing Creation Notification Integration Tests', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    vi.stubGlobal('fetch', mockFetch)
    vi.restoreAllMocks()
    localStorage.clear()

    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: TEST_ADMIN_TOKEN,
      user: { id: 'admin_usr_001', email: 'admin@inferxe.com', role: 'admin' },
      expiresAt: Date.now() + 3600000,
    })
  })

  it('1. Successfully calls POST /api/notifications/gpu-listing and dispatches notification refresh', async () => {
    const eventSpy = vi.fn()
    window.addEventListener('inferxe_notifications_change', eventSpy)

    const expectedResponse: GpuListingCreateResponse = {
      status: 'success',
      message: "New GPU listing 'NVIDIA L4' added to inventory.",
      listing: {
        id: 'gpu-new-101',
        name: 'NVIDIA L4',
        gpu_model: 'L4',
        gpu: 'L4',
        vram: '24 GB',
        region: 'Hyderabad, IN',
        price: 60.0,
        quantity: 4,
        currency: 'INR',
        billing_unit: 'hr',
        status: 'Available',
        updated_at: new Date().toISOString(),
      },
      admin_notifications_created: 1,
    }
    mockJsonResponse(200, expectedResponse)

    const result = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: 'NVIDIA L4',
      gpu_model: 'L4',
      vram: '24 GB',
      region: 'Hyderabad, IN',
      price: 60.0,
      quantity: 4,
      idempotency_key: 'idem_create_l4_101',
    })

    expect(result.ok).toBe(true)
    expect(result.data?.status).toBe('success')
    expect(result.data?.listing?.id).toBe('gpu-new-101')
    expect(result.data?.admin_notifications_created).toBe(1)

    // Primary persist call hits admin gpu-listings; optional audit may also fire at notifications.
    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(1)
    const [calledUrl, calledInit] = mockFetch.mock.calls[0]
    expect(calledUrl).toContain('/api/admin/data/gpu-listings')
    expect(calledInit.method).toBe('POST')
    expect(calledInit.headers).toEqual(
      expect.objectContaining({
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        'Content-Type': 'application/json',
      })
    )

    const parsedBody = JSON.parse(calledInit.body)
    expect(parsedBody).toEqual({
      name: 'NVIDIA L4',
      gpu_model: 'L4',
      vram: '24 GB',
      region: 'Hyderabad, IN',
      price: 60,
      quantity: 4,
      currency: 'INR',
      billing_unit: 'hr',
      provider_id: '11111111-1111-4111-8111-111111111111',
      idempotency_key: 'idem_create_l4_101',
    })

    // Verify notification refresh event was dispatched
    expect(eventSpy).toHaveBeenCalled()
    window.removeEventListener('inferxe_notifications_change', eventSpy)
  })

  it('2. Handles backend API failure cleanly without crashing or dispatching refresh', async () => {
    const eventSpy = vi.fn()
    window.addEventListener('inferxe_notifications_change', eventSpy)

    mockJsonResponse(500, { detail: 'Database transaction rolled back: foreign key constraint failed' })

    const result = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: 'NVIDIA H100',
      price: 250,
      quantity: 2,
    })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('Database transaction rolled back')
    expect(result.data).toBeUndefined()

    // On failure, inferxe_notifications_change should NOT be dispatched
    expect(eventSpy).not.toHaveBeenCalled()
    window.removeEventListener('inferxe_notifications_change', eventSpy)
  })

  it('3. Preserves idempotency key across retry attempts to prevent duplicate listings and notifications', async () => {
    const sharedIdemKey = 'gpu_create_l4_retry_key_001'

    // First attempt fails with network error
    mockFetch.mockRejectedValueOnce(new Error('Network error'))
    const attempt1 = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: 'NVIDIA L4',
      price: 60,
      idempotency_key: sharedIdemKey,
    })
    expect(attempt1.ok).toBe(false)

    // Second retry attempt with same idempotency key succeeds with skipped/duplicate
    mockJsonResponse(200, {
      status: 'skipped',
      message: 'Duplicate listing creation event ignored.',
      event_id: 'evt_dup_001',
    })
    const attempt2 = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: 'NVIDIA L4',
      price: 60,
      idempotency_key: sharedIdemKey,
    })
    expect(attempt2.ok).toBe(true)
    expect(attempt2.data?.status).toBe('skipped')

    // Primary persist calls must have passed the exact same idempotency_key
    const persistCalls = mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/admin/data/gpu-listings'))
    expect(persistCalls.length).toBe(2)
    const body1 = JSON.parse(persistCalls[0][1].body)
    const body2 = JSON.parse(persistCalls[1][1].body)
    expect(body1.idempotency_key).toBe(sharedIdemKey)
    expect(body2.idempotency_key).toBe(sharedIdemKey)
  })

  it('4. Rejects request client-side if name is empty or price is non-positive', async () => {
    const emptyNameRes = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: '',
      price: 100,
    })
    expect(emptyNameRes.ok).toBe(false)
    expect(emptyNameRes.error).toContain('GPU Name / Model is required')

    const invalidPriceRes = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: 'NVIDIA L4',
      price: -5,
    })
    expect(invalidPriceRes.ok).toBe(false)
    expect(invalidPriceRes.error).toContain('valid number greater than 0')

    const noProviderRes = await createAdminGpuListing({ provider_id: '  ', name: 'NVIDIA L4', price: 60 })
    expect(noProviderRes.ok).toBe(false)
    expect(noProviderRes.error).toContain('approved, active provider')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('5. Rejects request client-side if admin session is missing', async () => {
    vi.spyOn(authStore, 'getSession').mockReturnValue(null)

    const result = await createAdminGpuListing({
      provider_id: '11111111-1111-4111-8111-111111111111',
      name: 'NVIDIA L4',
      price: 60,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('Unauthenticated')
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('Admin GPU listing management (gpu_listings)', () => {
  const LISTING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

  beforeEach(() => {
    mockFetch.mockReset()
    vi.stubGlobal('fetch', mockFetch)
    vi.restoreAllMocks()
    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: TEST_ADMIN_TOKEN,
      user: { id: 'admin_usr_001', email: 'admin@inferxe.com', role: 'admin' },
      expiresAt: Date.now() + 3600000,
    })
  })

  it('loads listings and eligible providers from GET /api/admin/data/gpu-listings', async () => {
    mockJsonResponse(200, {
      ok: true,
      listings: [{ id: LISTING_ID, name: 'NVIDIA L40S', status: 'available', customer_visible: true }],
      eligible_providers: [{ id: 'p1', name: 'Live DC' }],
    })
    const res = await fetchAdminGpuListings()
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.listings[0].customer_visible).toBe(true)
    expect(res.eligibleProviders).toEqual([{ id: 'p1', name: 'Live DC' }])
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('/api/admin/data/gpu-listings')
    expect(init.method).toBe('GET')
    expect(init.headers).toEqual(expect.objectContaining({ Authorization: `Bearer ${TEST_ADMIN_TOKEN}` }))
  })

  it('reports a server error and an unexpected payload as failures', async () => {
    mockJsonResponse(503, { ok: false, error: 'Database unavailable' })
    expect(await fetchAdminGpuListings()).toEqual({ ok: false, error: 'Database unavailable' })
    mockJsonResponse(200, { ok: true })
    expect((await fetchAdminGpuListings()).ok).toBe(false)
  })

  it('PATCHes price, quantity and status to the listing and returns the saved row', async () => {
    mockJsonResponse(200, {
      ok: true,
      listing: { id: LISTING_ID, price: 125, quantity: 6, status: 'paused' },
      previous: { price: 100, quantity: 8, status: 'available' },
    })
    const res = await updateAdminGpuListing(LISTING_ID, { price: 125, quantity: 6, status: 'paused' })
    expect(res.ok).toBe(true)
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe(`/api/admin/data/gpu-listings/${LISTING_ID}`)
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body)).toEqual({ price: 125, quantity: 6, status: 'paused' })
  })

  it('DELETEs the listing and passes through deleted vs retired', async () => {
    mockJsonResponse(200, { ok: true, action: 'retired', message: 'kept for deployments' })
    const res = await removeAdminGpuListing(LISTING_ID)
    expect(res).toEqual({ ok: true, action: 'retired', message: 'kept for deployments' })
    expect(mockFetch.mock.calls[0][1].method).toBe('DELETE')
  })

  it('returns the current listing as a conflict when the server refuses a stale edit', async () => {
    mockJsonResponse(409, { ok: false, code: 'LISTING_CHANGED', error: 'changed', listing: { id: LISTING_ID, status: 'paused' } })
    const res = await updateAdminGpuListing(LISTING_ID, { price: 150, expected_updated_at: '2026-12-01T00:00:00Z' })
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.conflict).toMatchObject({ id: LISTING_ID, status: 'paused' })
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).expected_updated_at).toBe('2026-12-01T00:00:00Z')
  })

  it('treats removing an already-removed listing (404) as done', async () => {
    mockJsonResponse(404, { ok: false, error: 'GPU listing was not found.' })
    expect(await removeAdminGpuListing(LISTING_ID)).toMatchObject({ ok: true, action: 'gone' })
  })

  it('sends the listing name and previous price with the price notification', async () => {
    mockJsonResponse(200, { status: 'success', message: 'ok' })
    await updateAdminGpuPrice(LISTING_ID, 125, { idempotencyKey: 'k', gpuName: 'NVIDIA L40S', oldPrice: 100 })
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
      gpu_id: LISTING_ID, new_price: 125, idempotency_key: 'k', gpu_name: 'NVIDIA L40S', old_price: 100,
    })
  })

  it('sends the version with Remove and returns the current listing when the server refuses', async () => {
    mockJsonResponse(409, { ok: false, code: 'LISTING_CHANGED', error: 'changed', listing: { id: LISTING_ID, price: 140 } })
    const res = await removeAdminGpuListing(LISTING_ID, '2026-12-01T00:00:00.000000+00:00')
    expect(mockFetch.mock.calls[0][0]).toBe(
      `/api/admin/data/gpu-listings/${LISTING_ID}?expected_updated_at=${encodeURIComponent('2026-12-01T00:00:00.000000+00:00')}`,
    )
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.conflict).toMatchObject({ id: LISTING_ID, price: 140 })
  })

  it('never calls the API without an admin session', async () => {
    vi.spyOn(authStore, 'getSession').mockReturnValue(null)
    expect((await updateAdminGpuListing(LISTING_ID, { price: 5 })).ok).toBe(false)
    expect((await removeAdminGpuListing(LISTING_ID)).ok).toBe(false)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
