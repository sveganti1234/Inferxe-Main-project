import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import Pricing from '../pages/Pricing'
import {
  SUPPORTED_CURRENCIES,
  convertFromInr,
  convertToInr,
  formatMoney,
  maxTopUpInCurrency,
  setPreferredCurrency,
} from '../lib/currency'

let host: HTMLDivElement
let root: Root | null = null

beforeEach(() => {
  localStorage.clear()
  setPreferredCurrency('INR')
  if (typeof globalThis.IntersectionObserver === 'undefined') {
    globalThis.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
  }
  window.matchMedia =
    window.matchMedia ||
    ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  host.remove()
  localStorage.clear()
})

describe('5-currency utility (INR, USD, EUR, GBP, AED)', () => {
  it('supports the exact 5 currencies and converts accurately between INR and each target', () => {
    expect(SUPPORTED_CURRENCIES).toEqual(['INR', 'USD', 'EUR', 'GBP', 'AED'])
    expect(convertToInr(10, 'USD')).toBe(850)
    expect(convertToInr(10, 'EUR')).toBe(920)
    expect(convertToInr(10, 'GBP')).toBe(1080)
    expect(convertToInr(10, 'AED')).toBeCloseTo(231.5, 2)
    expect(convertFromInr(850, 'USD')).toBe(10)
    expect(maxTopUpInCurrency('INR')).toBe(100_000)
    expect(maxTopUpInCurrency('USD')).toBeLessThanOrEqual(100_000 / 85)
    expect(formatMoney(100, 'USD')).toContain('$100.00')
    expect(formatMoney(100, 'EUR')).toContain('€100.00')
    expect(formatMoney(100, 'GBP')).toContain('£100.00')
    expect(formatMoney(100, 'AED')).toContain('AED')
  })

  it('Pricing page provides INR, USD, EUR, GBP, and AED options and updates displayed prices', async () => {
    await act(async () => {
      root = createRoot(host)
      root.render(
        <MemoryRouter initialEntries={['/pricing']}>
          <Pricing />
        </MemoryRouter>,
      )
    })

    const pricingGroup = host.querySelector('[role="group"][aria-label="Pricing currency"]')
    expect(pricingGroup).not.toBeNull()
    const buttons = [...pricingGroup!.querySelectorAll('button')]
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      '₹ INR',
      '$ USD',
      '€ EUR',
      '£ GBP',
      'AED',
    ])

    // Default is INR
    expect(host.textContent).toContain('Indicative provider on-demand range (INR/hr)')

    // Switch through USD, EUR, GBP, AED
    for (const [label, expectedCode] of [
      ['$ USD', 'USD'],
      ['€ EUR', 'EUR'],
      ['£ GBP', 'GBP'],
      ['AED', 'AED'],
    ] as const) {
      const btn = buttons.find((b) => b.textContent?.trim() === label)!
      await act(async () => {
        btn.click()
      })
      expect(btn.getAttribute('aria-pressed')).toBe('true')
      expect(host.textContent).toContain(`(${expectedCode}/hr)`)
      expect(host.textContent).toContain(`Estimated monthly infrastructure cost (${expectedCode})`)
    }
  })
})
