import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { jsonResponse } from './customer/fixtures'

let root: Root | null = null
let host: HTMLDivElement

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
  }
  return check()
}

async function renderApp(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>,
    )
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  Element.prototype.scrollIntoView = vi.fn()
  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  vi.stubGlobal('IntersectionObserver', NoopObserver)
  vi.stubGlobal('ResizeObserver', NoopObserver)
  vi.mocked(globalThis.fetch).mockReset()
  vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
    const path = String(input).split('?')[0]
    if (path.endsWith('/api/v1/gpus')) return jsonResponse(200, { success: true, count: 0, gpus: [] })
    if (path.endsWith('/api/v1/gpu/offerings')) return jsonResponse(200, { success: true, count: 0, offerings: [] })
    if (path.endsWith('/api/v1/llm/pricing')) {
      return jsonResponse(200, { success: true, currency: 'INR', unit: 'per_1m_tokens', count: 0, models: [] })
    }
    return jsonResponse(404, { ok: false })
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('Pricing dropdown navigation', () => {
  it('opens on desktop click and hover with GPU Pricing and LLM Pricing options', async () => {
    await renderApp('/')
    expect(await waitFor(() => Boolean(host.querySelector('nav.nav__links')))).toBe(true)

    const pricingBtn = Array.from(host.querySelectorAll('nav.nav__links button.nav__link')).find(
      (b) => b.textContent?.trim() === 'Pricing',
    ) as HTMLButtonElement
    expect(pricingBtn).toBeTruthy()
    expect(pricingBtn.getAttribute('aria-expanded')).toBe('false')

    // Click to open
    await act(async () => {
      pricingBtn.click()
    })
    expect(pricingBtn.getAttribute('aria-expanded')).toBe('true')
    const panel = host.querySelector('.nav__panel')
    expect(panel).not.toBeNull()
    const links = Array.from(panel!.querySelectorAll('a.nav__leaf'))
    expect(links.map((a) => a.querySelector('strong')?.textContent?.trim())).toEqual([
      'GPU Pricing',
      'LLM Pricing',
    ])
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/pricing', '/llm-pricing'])

    // Click again to close
    await act(async () => {
      pricingBtn.click()
    })
    expect(pricingBtn.getAttribute('aria-expanded')).toBe('false')

    // Hover to open
    const group = pricingBtn.closest('.nav__group') as HTMLElement
    await act(async () => {
      group.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(await waitFor(() => pricingBtn.getAttribute('aria-expanded') === 'true')).toBe(true)

    // Escape to close
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(pricingBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('navigates to GPU Pricing (/pricing) and LLM Pricing (/llm-pricing) from desktop dropdown', async () => {
    await renderApp('/')
    expect(await waitFor(() => Boolean(host.querySelector('nav.nav__links')))).toBe(true)

    const pricingBtn = Array.from(host.querySelectorAll('nav.nav__links button.nav__link')).find(
      (b) => b.textContent?.trim() === 'Pricing',
    ) as HTMLButtonElement

    // Navigate to LLM Pricing
    await act(async () => {
      pricingBtn.click()
    })
    const llmLink = host.querySelector('.nav__panel a[href="/llm-pricing"]') as HTMLAnchorElement
    await act(async () => {
      llmLink.click()
    })
    expect(await waitFor(() => host.querySelector('main h1')?.textContent?.trim() === 'Find Your Model. Know Your Price.')).toBe(true)
    expect(host.textContent).toContain('Live token rates')
    expect(pricingBtn.classList.contains('is-active')).toBe(true)
    expect(pricingBtn.getAttribute('aria-expanded')).toBe('false')

    // Navigate to GPU Pricing
    await act(async () => {
      pricingBtn.click()
    })
    const gpuLink = host.querySelector('.nav__panel a[href="/pricing"]') as HTMLAnchorElement
    await act(async () => {
      gpuLink.click()
    })
    expect(await waitFor(() => host.querySelector('main h1')?.textContent?.trim() === 'Find Your GPU. Know Your Price.')).toBe(true)
    expect(pricingBtn.classList.contains('is-active')).toBe(true)
    expect(pricingBtn.getAttribute('aria-expanded')).toBe('false')
  })

  it('supports mobile click dropdown toggle and navigation', async () => {
    await renderApp('/')
    expect(await waitFor(() => Boolean(host.querySelector('.nav__burger')))).toBe(true)

    const burger = host.querySelector('.nav__burger') as HTMLButtonElement
    await act(async () => {
      burger.click()
    })
    expect(await waitFor(() => Boolean(host.querySelector('.mnav')))).toBe(true)

    const mobilePricingBtn = Array.from(host.querySelectorAll('.mnav button.mnav__toggle')).find(
      (b) => b.textContent?.trim() === 'Pricing',
    ) as HTMLButtonElement
    expect(mobilePricingBtn).toBeTruthy()
    expect(mobilePricingBtn.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.mnav a[href="/llm-pricing"]')).toBeNull()

    // Click to expand Pricing on mobile
    await act(async () => {
      mobilePricingBtn.click()
    })
    expect(mobilePricingBtn.getAttribute('aria-expanded')).toBe('true')
    const gpuMobileLink = host.querySelector('.mnav a[href="/pricing"]') as HTMLAnchorElement
    const llmMobileLink = host.querySelector('.mnav a[href="/llm-pricing"]') as HTMLAnchorElement
    expect(gpuMobileLink?.textContent?.trim()).toBe('GPU Pricing')
    expect(llmMobileLink?.textContent?.trim()).toBe('LLM Pricing')

    // Click LLM Pricing link -> navigates and closes mobile menu
    await act(async () => {
      llmMobileLink.click()
    })
    expect(await waitFor(() => host.querySelector('main h1')?.textContent?.trim() === 'Find Your Model. Know Your Price.')).toBe(true)
    expect(await waitFor(() => !host.querySelector('.mnav'))).toBe(true)
  })

  it('opens the existing LLM Portal sign-in modal when clicking Launch Model', async () => {
    await renderApp('/llm-pricing')
    expect(await waitFor(() => Boolean(host.querySelector('button.prx-hero__btn--primary')))).toBe(true)

    const launchBtn = host.querySelector('button.prx-hero__btn--primary') as HTMLButtonElement
    expect(launchBtn.textContent?.trim()).toBe('Launch Model')

    await act(async () => {
      launchBtn.click()
    })
    expect(
      await waitFor(() => (document.querySelector('.auth-modal')?.textContent ?? '').includes('Sign in to Inferxe')),
    ).toBe(true)
  })
})
