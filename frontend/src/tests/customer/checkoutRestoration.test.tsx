import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import CheckoutPage, { deploymentsUrlForCheckout } from '../../features/customer/pages/CheckoutPage'
import * as serviceClients from '../../features/customer/data/serviceClients'

// GPU checkout moved to the Deployments page (deployment service: quote, wallet hold, settlement, order). The old
// checkout page only forwards old links; it never prices, quotes or creates an order.
describe('Retired GPU checkout page', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
  })

  async function renderCheckout(initialUrl: string) {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[initialUrl]}>
          <Routes>
            <Route path="/dashboard/app/checkout" element={<CheckoutPage />} />
            <Route path="/dashboard/app/deployments" element={<div>Deployments Mock</div>} />
          </Routes>
        </MemoryRouter>,
      )
    })
  }

  it('explains the move and links to Deployments with the GPU and coupon carried over', async () => {
    await renderCheckout('/dashboard/app/checkout?gpu=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa&coupon=inferxe10')
    expect(container.textContent).toContain('GPU checkout has moved to Deployments')
    const link = container.querySelector('a') as HTMLAnchorElement
    expect(link.textContent).toContain('Continue to Deployments')
    const url = new URL(link.getAttribute('href') ?? '', 'http://x')
    expect(url.pathname).toBe('/dashboard/app/deployments')
    expect(url.searchParams.get('listing_id')).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    expect(url.searchParams.get('coupon')).toBe('INFERXE10')
    expect(url.searchParams.get('action')).toBe('new')
  })

  it('never quotes or creates an order and offers no payment method choice', async () => {
    const createSpy = vi.spyOn(serviceClients, 'createOrder')
    await renderCheckout('/dashboard/app/checkout')
    expect(createSpy).not.toHaveBeenCalled()
    expect(container.querySelector('input[type="radio"]')).toBeNull()
    expect(container.textContent).not.toMatch(/credit card/i)
  })

  it('builds a plain Deployments link when the old URL has no GPU or coupon', () => {
    expect(deploymentsUrlForCheckout(new URLSearchParams())).toBe('/dashboard/app/deployments?action=new')
    expect(deploymentsUrlForCheckout(new URLSearchParams('id=abc'))).toBe('/dashboard/app/deployments?action=new&listing_id=abc')
  })
})
