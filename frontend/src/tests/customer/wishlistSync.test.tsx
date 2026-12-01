/**
 * Wishlist ⇄ GPU Marketplace: one data source (the workspace's saved_gpu_listings from the customer API).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import type { CustomerWorkspace } from '../../features/customer/data/types'
import { WISHLIST_STORAGE_KEY } from '../../features/customer/data/marketplace'
import { CustomerApiError } from '../../features/customer/data/http'
import { emptyWorkspace } from './fixtures'

const unsaveGpuListing = vi.fn(async (_id: string) => {})
vi.mock('../../features/customer/data/serviceClients', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/customer/data/serviceClients')>()
  return { ...actual, unsaveGpuListing: (id: string) => unsaveGpuListing(id) }
})

const { default: WishlistPage } = await import('../../features/customer/pages/WishlistPage')
const { WorkspaceProvider } = await import('../../features/customer/data/WorkspaceContext')

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const listing = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, provider_id: 'prov-1', name, gpu_model: name, vram: '80 GB', architecture: 'Hopper', bandwidth: null, tflops: null,
  region: 'Mumbai, IN', quantity: 4, hourly_price: 275, currency: 'INR', status: 'available',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...extra,
})

function workspaceWith(saved: string[]): CustomerWorkspace {
  return emptyWorkspace({
    gpu_providers: [{ id: 'prov-1', name: 'Yotta NM1', slug: 'yotta', region: 'Mumbai, IN', status: 'active', created_at: null, updated_at: null }],
    gpu_listings: [listing('gpu-h100', 'NVIDIA H100'), listing('gpu-l4', 'NVIDIA L4', { vram: '24 GB', hourly_price: 60 })],
    saved_gpu_listings: saved.map((listingId, i) => ({ id: `s${i}`, user_id: 'usr-1', listing_id: listingId, created_at: '2026-11-01T00:00:00Z' })),
  } as unknown as Partial<CustomerWorkspace>)
}

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  unsaveGpuListing.mockReset()
  unsaveGpuListing.mockImplementation(async () => {})
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  if (root) act(() => root?.unmount())
  root = null
  host.remove()
})

async function render(loader: () => Promise<CustomerWorkspace>) {
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={['/dashboard/app/wishlist']}>
        <WorkspaceProvider loader={loader}>
          <Routes>
            <Route path="/dashboard/app/wishlist" element={<WishlistPage />} />
          </Routes>
        </WorkspaceProvider>
      </MemoryRouter>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}

const titles = () => [...host.querySelectorAll('.cx-wishlist-card__title')].map((n) => n.textContent)

describe('Wishlist uses the saved listings from the customer API', () => {
  it('shows exactly the saved live listings with provider, region, VRAM, price and availability', async () => {
    await render(async () => workspaceWith(['gpu-h100']))
    expect(titles()).toEqual(['NVIDIA H100'])
    const card = host.querySelector('.cx-wishlist-card')!
    expect(card.querySelector('.cx-wishlist-card__provider')?.textContent).toBe('Yotta NM1')
    expect(card.querySelector('.cx-wishlist-card__sub')?.textContent).toBe('80 GB VRAM · Mumbai, IN')
    expect(card.textContent).toContain('/hr')
    expect(card.textContent).toContain('available')
  })

  it('ignores browser-local ids for live listings (no phantom favourites)', async () => {
    localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(['gpu-l4', 'sample-gpu-101']))
    await render(async () => workspaceWith([]))
    expect(titles()).toEqual([])
    expect(host.textContent).toContain('Your Wishlist is Empty')
  })

  it('Remove deletes through the API, hides the card, and never re-adds it locally', async () => {
    let saved = ['gpu-h100', 'gpu-l4']
    await render(async () => workspaceWith(saved))
    unsaveGpuListing.mockImplementation(async (id: string) => { saved = saved.filter((s) => s !== id) })
    const remove = host.querySelectorAll<HTMLButtonElement>('.cx-wishlist-btn-remove')[0]
    await act(async () => { remove.click() })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(unsaveGpuListing).toHaveBeenCalledWith('gpu-h100')
    expect(titles()).toEqual(['NVIDIA L4'])
    expect(host.textContent).toContain('Removed NVIDIA H100 from your wishlist.')
    expect(localStorage.getItem(WISHLIST_STORAGE_KEY)).toBeNull()
  })

  it('a failed removal keeps the card and shows the error', async () => {
    await render(async () => workspaceWith(['gpu-h100']))
    unsaveGpuListing.mockRejectedValue(new CustomerApiError('unavailable', 'Removal failed upstream.', 503))
    await act(async () => { host.querySelector<HTMLButtonElement>('.cx-wishlist-btn-remove')!.click() })
    expect(titles()).toEqual(['NVIDIA H100'])
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Removal failed upstream.')
  })

  it('lists saved listings that were withdrawn so they can still be removed', async () => {
    await render(async () => workspaceWith(['gpu-gone']))
    expect(host.textContent).toContain('No longer available')
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Remove unavailable saved listing 1"]')!.click() })
    expect(unsaveGpuListing).toHaveBeenCalledWith('gpu-gone')
  })

  it('shows an error state (not an empty wishlist) when the workspace cannot load', async () => {
    await render(async () => { throw new CustomerApiError('unavailable', 'down', 503) })
    expect(host.textContent).not.toContain('Your Wishlist is Empty')
    expect(host.textContent).toMatch(/temporarily unavailable/i)
  })
})
