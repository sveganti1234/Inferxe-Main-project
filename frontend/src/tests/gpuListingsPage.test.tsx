/**
 * GPU Listings page (/dashboard/provider/listings) against the admin gpu_listings API:
 * load, persistent Pause / Maintenance / Edit / Remove, provider-required creation, error + retry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import MarketplaceWorkspace from '../pages/dashboard/MarketplaceWorkspace'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)
const L1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const P1 = '11111111-1111-4111-8111-111111111111'
const V1 = '2026-12-01T00:00:00.000000+00:00'
const V2 = '2026-12-02T00:00:00.000000+00:00'

const row = (over: Record<string, unknown> = {}) => ({
  id: L1, name: 'NVIDIA L40S', gpu_model: 'L40S', vram: '48 GB', region: 'Mumbai, IN', quantity: 8, price: 100,
  currency: 'INR', status: 'available', provider_id: P1, provider_name: 'Live DC', customer_visible: true, updated_at: V1,
  ...over,
})

type Call = { url: string; method: string; body: Record<string, unknown> | null }
let calls: Call[] = []
let root: Root
let host: HTMLDivElement

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

function setFieldValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

/** Routes the admin listings API; everything else 404s (unrelated panels degrade on their own). */
function mockApi(handlers: {
  get?: () => Response
  patch?: (body: Record<string, unknown>) => Response
  post?: (body: Record<string, unknown>) => Response
  del?: () => Response
}) {
  mockFetch.mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = (init?.method || 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ url, method, body })
    if (url.endsWith('/verify')) {
      return jsonResponse(200, {
        ok: true,
        valid: true,
        user: { id: 'admin-1', email: 'admin@inferxe.com', role: 'superadmin', fullName: 'Inferxe Admin', username: 'admin' },
      })
    }
    if (url === '/api/admin/data/gpu-listings' && method === 'GET') {
      return handlers.get ? handlers.get() : jsonResponse(200, { ok: true, listings: [row()], eligible_providers: [{ id: P1, name: 'Live DC' }] })
    }
    if (url === `/api/admin/data/gpu-listings/${L1}` && method === 'PATCH') {
      return handlers.patch
        ? handlers.patch(body!)
        : jsonResponse(200, {
            ok: true,
            listing: row({ ...body, expected_updated_at: undefined, updated_at: V2, customer_visible: (body!.status ?? 'available') === 'available' }),
            previous: { price: 100, quantity: 8, status: 'available' },
          })
    }
    if (url.split('?')[0] === `/api/admin/data/gpu-listings/${L1}` && method === 'DELETE') {
      if (handlers.del) return handlers.del()
      return jsonResponse(200, { ok: true, action: 'deleted', listing_id: L1, message: '"NVIDIA L40S" was permanently deleted.' })
    }
    if (url === '/api/admin/data/gpu-listings' && method === 'POST') {
      if (handlers.post) return handlers.post(body!)
      return jsonResponse(201, {
        ok: true,
        listing: row({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: body!.name, provider_id: body!.provider_id }),
      })
    }
    return jsonResponse(404, { ok: false })
  })
}

async function renderPage() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/dashboard/provider/listings']}>
        <Routes>
          <Route path="/dashboard/*" element={<MarketplaceWorkspace />} />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flushUi()
}

const panel = () => host.querySelector('[role="tabpanel"][aria-label="GPU Listings Workspace"]')!
const rowEl = () => [...panel().querySelectorAll('tbody tr')].find((tr) => tr.textContent?.includes('NVIDIA L40S'))
const button = (scope: Element, text: string) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === text || b.getAttribute('aria-label') === text) as HTMLButtonElement
const writes = () => calls.filter((c) => c.method !== 'GET' && c.url.startsWith('/api/admin/data/gpu-listings'))

beforeEach(() => {
  calls = []
  localStorage.clear()
  const exp = Math.floor(Date.now() / 1000) + 3600
  localStorage.setItem('inferxe_auth_session', JSON.stringify({
    token: 'admin-cookie-session',
    expiresAt: exp * 1000,
    user: { id: 'admin-1', fullName: 'Inferxe Admin', email: 'admin@inferxe.com', username: 'admin', role: 'superadmin' },
  }))
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }
  vi.stubGlobal('IntersectionObserver', NoopObserver)
  vi.stubGlobal('ResizeObserver', NoopObserver)
  mockFetch.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('GPU Listings page persistence', () => {
  it('loads real listings (no sample data) with provider and catalogue visibility', async () => {
    mockApi({})
    await renderPage()
    expect(rowEl()?.textContent).toContain('Live DC')
    expect(rowEl()?.textContent).toContain('In customer catalogue')
    expect(panel().textContent).not.toContain('NVIDIA H200') // former browser-storage seed
    expect(localStorage.getItem('inferxe_demo_provider_listings_v1')).toBeNull()
    expect(JSON.parse(localStorage.getItem('inferxe_admin_gpu_listings_cache_v1') || '[]')[0].id).toBe(L1)
  })

  it('Pause and Maintenance are saved to the backend and the row reflects the saved state', async () => {
    mockApi({})
    await renderPage()
    await act(async () => button(rowEl()!, 'Pause').click())
    await flushUi(3)
    expect(writes()).toEqual([
      { url: `/api/admin/data/gpu-listings/${L1}`, method: 'PATCH', body: { status: 'paused', expected_updated_at: V1 } },
    ])
    expect(rowEl()?.textContent).toContain('Paused')
    expect(rowEl()?.textContent).toContain('Hidden from customers')

    await act(async () => button(rowEl()!, 'Put NVIDIA L40S into maintenance').click())
    await flushUi(3)
    expect(writes()[1].body).toEqual({ status: 'maintenance', expected_updated_at: V2 }) // the saved row's new version
    expect(rowEl()?.textContent).toContain('Maintenance')
  })

  it('keeps the row unchanged when the backend rejects a status change', async () => {
    mockApi({ patch: () => jsonResponse(503, { ok: false, error: 'Database unavailable' }) })
    await renderPage()
    await act(async () => button(rowEl()!, 'Pause').click())
    await flushUi(3)
    expect(rowEl()?.textContent).toContain('Available')
    expect(rowEl()?.textContent).toContain('In customer catalogue')
  })

  it('Edit saves price, quantity and status to gpu_listings, then sends the price notification', async () => {
    mockApi({})
    await renderPage()
    await act(async () => button(rowEl()!, 'Edit').click())
    const modal = [...document.querySelectorAll('.mw-modal')].find((m) => m.textContent?.includes('Edit Listing'))!
    const [quantityInput, priceInput] = [...modal.querySelectorAll('input[type="number"]')] as HTMLInputElement[]
    await act(async () => {
      setFieldValue(quantityInput, '6')
      setFieldValue(priceInput, '125')
    })
    await act(async () => modal.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flushUi(3)
    expect(writes()[0]).toEqual({
      url: `/api/admin/data/gpu-listings/${L1}`,
      method: 'PATCH',
      body: { price: 125, quantity: 6, expected_updated_at: V1 }, // status untouched, so not sent
    })
    const notice = calls.find((c) => c.url.endsWith('/api/notifications/price-update'))
    expect(notice?.body).toMatchObject({ gpu_id: L1, new_price: 125, gpu_name: 'NVIDIA L40S', old_price: 100 })
    expect(rowEl()?.textContent).toContain('125')
  })

  it('Remove asks for confirmation, deletes in the backend and drops the row', async () => {
    mockApi({})
    await renderPage()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await act(async () => button(rowEl()!, 'Remove NVIDIA L40S').click())
    expect(writes()).toEqual([])
    await act(async () => button(rowEl()!, 'Remove NVIDIA L40S').click())
    await flushUi(3)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(writes()).toEqual([
      { url: `/api/admin/data/gpu-listings/${L1}?expected_updated_at=${encodeURIComponent(V1)}`, method: 'DELETE', body: null },
    ])
    expect(rowEl()).toBeUndefined()
  })

  it('creating a listing requires choosing an eligible provider and sends it', async () => {
    mockApi({})
    await renderPage()
    await act(async () => button(panel(), 'Add GPU Listing').click())
    const form = panel().querySelector('form.mw-listing-form') as HTMLFormElement
    const save = button(form, 'Save Listing')
    expect(save.disabled).toBe(true)
    const providerSelect = form.querySelector('select') as HTMLSelectElement
    expect([...providerSelect.options].map((o) => o.textContent)).toEqual(['Select provider…', 'Live DC'])

    await act(async () => setFieldValue(providerSelect, P1))
    expect(save.disabled).toBe(false)
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flushUi(3)
    const post = writes().find((c) => c.method === 'POST')!
    expect(post.body?.provider_id).toBe(P1)
    expect(post.body?.listing_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(panel().querySelectorAll('tbody tr').length).toBe(2)
  })

  it('shows an error with Retry instead of sample data when listings cannot load', async () => {
    let fail = true
    mockApi({
      get: () => (fail
        ? jsonResponse(503, { ok: false, error: 'Database unavailable' })
        : jsonResponse(200, { ok: true, listings: [row()], eligible_providers: [] })),
    })
    await renderPage()
    expect(panel().textContent).toContain('Could not load GPU listings: Database unavailable')
    expect(panel().querySelector('tbody')).toBeNull()

    fail = false
    await act(async () => button(panel(), 'Retry').click())
    await flushUi(3)
    expect(rowEl()).toBeTruthy()
  })

  async function openEditAndSetPrice(price: string) {
    await act(async () => button(rowEl()!, 'Edit').click())
    const modal = [...document.querySelectorAll('.mw-modal')].find((m) => m.textContent?.includes('Edit Listing'))!
    const priceInput = modal.querySelectorAll('input[type="number"]')[1] as HTMLInputElement
    await act(async () => setFieldValue(priceInput, price))
    await act(async () => modal.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await flushUi(3)
  }

  it('a stale edit is refused: the row shows the other admin\'s change and nothing is overwritten', async () => {
    mockApi({
      patch: () => jsonResponse(409, {
        ok: false,
        code: 'LISTING_CHANGED',
        error: 'This listing was changed by another administrator.',
        listing: row({ status: 'paused', customer_visible: false, updated_at: V2 }),
      }),
    })
    await renderPage()
    await openEditAndSetPrice('150')
    expect(writes()).toHaveLength(1)
    expect(rowEl()?.textContent).toContain('Paused')
    expect(rowEl()?.textContent).toContain('100')
    expect(document.querySelector('.mw-modal')?.textContent ?? '').not.toContain('Edit Listing')
    expect(calls.some((c) => c.url.endsWith('/api/notifications/price-update'))).toBe(false)
  })

  it('saving an edit with no changes sends nothing', async () => {
    mockApi({})
    await renderPage()
    await openEditAndSetPrice('100')
    expect(writes()).toEqual([])
  })

  it('retrying a failed create reuses the same listing id, and a replayed create adds one row', async () => {
    let attempts = 0
    mockApi({
      post: (body) => {
        attempts += 1
        if (attempts === 1) return jsonResponse(503, { ok: false, error: 'Gateway timeout' })
        return jsonResponse(200, { ok: true, duplicate: true, listing: row({ id: body.listing_id, name: body.name }) })
      },
    })
    await renderPage()
    await act(async () => button(panel(), 'Add GPU Listing').click())
    const form = panel().querySelector('form.mw-listing-form') as HTMLFormElement
    await act(async () => setFieldValue(form.querySelector('select') as HTMLSelectElement, P1))
    for (let i = 0; i < 2; i++) {
      await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
      await flushUi(3)
    }
    const posts = writes().filter((c) => c.method === 'POST')
    expect(posts).toHaveLength(2)
    expect(posts[1].body?.listing_id).toBe(posts[0].body?.listing_id)
    expect(panel().querySelectorAll('tbody tr').length).toBe(2)
  })

  it('removing a listing that is already gone drops the row instead of failing', async () => {
    mockApi({ del: () => jsonResponse(404, { ok: false, error: 'GPU listing was not found.' }) })
    await renderPage()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await act(async () => button(rowEl()!, 'Remove NVIDIA L40S').click())
    await flushUi(3)
    expect(rowEl()).toBeUndefined()
  })

  it.each(['admin', 'superadmin'] as const)('%s sees every listing control enabled and can use them', async (role) => {
    const session = JSON.parse(localStorage.getItem('inferxe_auth_session')!)
    session.user.role = role
    localStorage.setItem('inferxe_auth_session', JSON.stringify(session))
    mockApi({})
    await renderPage()

    expect(button(panel(), 'Add GPU Listing')?.disabled).toBe(false)
    for (const label of ['Pause', 'Put NVIDIA L40S into maintenance', 'Edit', 'Remove NVIDIA L40S']) {
      expect(button(rowEl()!, label)?.disabled, `${role}: ${label}`).toBe(false)
    }
    await act(async () => button(rowEl()!, 'Pause').click())
    await flushUi(3)
    expect(rowEl()?.textContent).toContain('Paused')
    await act(async () => button(rowEl()!, 'Publish').click())
    await flushUi(3)
    expect(writes().map((c) => c.body?.status)).toEqual(['paused', 'available'])
    expect(rowEl()?.textContent).toContain('In customer catalogue')
  })

  it('a stale remove is refused: nothing is removed and the row shows the other admin’s change', async () => {
    mockApi({
      del: () => jsonResponse(409, {
        ok: false,
        code: 'LISTING_CHANGED',
        error: 'This listing was changed by another administrator.',
        listing: row({ price: 140, updated_at: V2 }),
      }),
    })
    await renderPage()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await act(async () => button(rowEl()!, 'Remove NVIDIA L40S').click())
    await flushUi(3)
    expect(rowEl()).toBeTruthy()
    expect(rowEl()?.textContent).toContain('140')
  })
})

describe('GPU Listings catalogue activation (migration 043)', () => {
  /** A stateful listings API whose GET reflects the persisted catalogue activation. */
  function mockCatalogue(initiallyActive: boolean, catalogueResponse?: () => Response) {
    let active = initiallyActive
    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      const method = (init?.method || 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      calls.push({ url, method, body })
      if (url === '/api/admin/data/gpu-listings' && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          listings: [row({ catalogue_active: active, customer_visible: active })],
          eligible_providers: [{ id: P1, name: 'Live DC' }],
        })
      }
      if (url === `/api/admin/data/gpu-listings/${L1}/catalogue` && method === 'PATCH') {
        if (catalogueResponse) return catalogueResponse()
        active = body.active
        return jsonResponse(200, { ok: true, listing: { id: L1, status: 'available', catalogue_activated_at: active ? V2 : null } })
      }
      return jsonResponse(404, { ok: false })
    })
  }

  it('activation asks for confirmation, is saved, and the row shows the persisted state', async () => {
    mockCatalogue(false)
    await renderPage()
    expect(rowEl()?.textContent).toContain('Hidden from customers')
    expect(rowEl()?.textContent).toContain('Not activated for the catalogue')

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await act(async () => button(rowEl()!, 'Activate NVIDIA L40S in the customer catalogue').click())
    expect(writes()).toEqual([])
    await act(async () => button(rowEl()!, 'Activate NVIDIA L40S in the customer catalogue').click())
    await flushUi(3)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(writes()).toEqual([{ url: `/api/admin/data/gpu-listings/${L1}/catalogue`, method: 'PATCH', body: { active: true } }])
    expect(rowEl()?.textContent).toContain('In customer catalogue')
    expect(button(rowEl()!, 'Deactivate NVIDIA L40S in the customer catalogue')).toBeTruthy()
  })

  it('deactivation keeps the listing and hides it from customers', async () => {
    mockCatalogue(true)
    await renderPage()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await act(async () => button(rowEl()!, 'Deactivate NVIDIA L40S in the customer catalogue').click())
    await flushUi(3)
    expect(writes()[0].body).toEqual({ active: false })
    expect(rowEl()).toBeTruthy()
    expect(rowEl()?.textContent).toContain('Hidden from customers')
  })

  it('a refused activation changes nothing on screen', async () => {
    mockCatalogue(false, () => jsonResponse(409, { ok: false, code: 'MIGRATION_043_REQUIRED', error: 'Catalogue activation needs database migration 043.' }))
    await renderPage()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await act(async () => button(rowEl()!, 'Activate NVIDIA L40S in the customer catalogue').click())
    await flushUi(3)
    expect(rowEl()?.textContent).toContain('Not activated for the catalogue')
    expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/admin/data/gpu-listings')).toHaveLength(1)
  })

  it('without a known activation state (before 043) no activation control is shown', async () => {
    mockApi({})
    await renderPage()
    expect(button(rowEl()!, 'Activate NVIDIA L40S in the customer catalogue')).toBeUndefined()
    expect(button(rowEl()!, 'Deactivate NVIDIA L40S in the customer catalogue')).toBeUndefined()
  })
})
