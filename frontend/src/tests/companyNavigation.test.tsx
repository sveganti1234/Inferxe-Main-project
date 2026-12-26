import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { BrowserRouter, MemoryRouter } from 'react-router-dom'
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
  vi.mocked(globalThis.fetch).mockImplementation(async () => jsonResponse(404, { ok: false }))
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

describe('Continuous Company page, Scroll Spy, and Contact', () => {
  it('renders Company as a direct link in the primary navbar without a dropdown', async () => {
    await renderApp('/company')
    expect(await waitFor(() => Boolean(host.querySelector('main h1')))).toBe(true)

    const nav = host.querySelector('nav.nav__links')
    expect(nav).not.toBeNull()

    const directCompanyLink = nav!.querySelector('a[href="/company"]')
    expect(directCompanyLink?.textContent?.trim()).toBe('Company')

    const dropdownButtons = Array.from(nav!.querySelectorAll('button.nav__link')).map((b) => b.textContent?.trim())
    expect(dropdownButtons).toEqual(['Product', 'Pricing'])
  })

  it('renders all 9 sections in exact order with the 7-item sidebar on one continuous Company page with Overview active at top', async () => {
    await renderApp('/company')
    expect(await waitFor(() => host.querySelectorAll('.company-section').length === 9)).toBe(true)

    const sectionIds = Array.from(host.querySelectorAll('.company-section')).map((el) => el.id)
    expect(sectionIds).toEqual([
      'overview',
      'our-products',
      'about-inferxe',
      'how-it-works',
      'why-inferxe',
      'customer-stories',
      'support',
      'product-updates',
      'contact',
    ])

    const sidebarLabels = Array.from(host.querySelectorAll('.company-sidebar__link')).map((el) => el.textContent?.trim())
    expect(sidebarLabels).toEqual([
      'Overview',
      'Products',
      'How It Works',
      'Why Inferxe',
      'Resources',
      'About',
      'Contact',
    ])

    const active = host.querySelectorAll('.company-sidebar__link.is-active')
    expect(active.length).toBe(1)
    expect(active[0].textContent?.trim()).toBe('Overview')
    expect(active[0].getAttribute('aria-current')).toBe('location')
  })

  it('automatically updates active sidebar item via Scroll Spy when scrolling down and up, and activates Contact at bottom', async () => {
    await renderApp('/company')
    expect(await waitFor(() => host.querySelectorAll('.company-section').length === 9)).toBe(true)

    const sectionTops: Record<string, number> = {
      overview: 420,
      'our-products': 650,
      'about-inferxe': 900,
      'how-it-works': 1600,
      'why-inferxe': 1950,
      'customer-stories': 2300,
      support: 2800,
      'product-updates': 3400,
      contact: 3900,
    }

    let currentScrollY = 0
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => currentScrollY })
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => 800 })
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () => 4800 })

    for (const [id, absTop] of Object.entries(sectionTops)) {
      const el = document.getElementById(id)!
      el.getBoundingClientRect = () =>
        ({
          top: absTop - currentScrollY,
          bottom: absTop - currentScrollY + 500,
          left: 0,
          right: 800,
          width: 800,
          height: 500,
          x: 0,
          y: absTop - currentScrollY,
          toJSON: () => ({}),
        }) as DOMRect
    }

    const scrollToY = async (y: number) => {
      currentScrollY = y
      await act(async () => {
        window.dispatchEvent(new Event('scroll'))
        await new Promise((r) => setTimeout(r, 30))
      })
    }

    // Scroll down into About Inferxe (sidebar label 'About')
    await scrollToY(800)
    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('About')

    // Scroll down into How It Works
    await scrollToY(1500)
    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('How It Works')

    // Scroll down into Support (grouped under 'Resources')
    await scrollToY(2700)
    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('Resources')

    // Scroll UP back to About Inferxe
    await scrollToY(820)
    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('About')

    // Scroll to the very bottom -> Contact must activate
    await scrollToY(4000)
    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('Contact')

    // Scroll back to top -> Overview must activate
    await scrollToY(0)
    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('Overview')
  })

  it('supports click-to-scroll on sidebar items and browser back/forward navigation', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    window.history.replaceState({}, '', '/company')
    await act(async () => {
      root = createRoot(host)
      root.render(
        <BrowserRouter>
          <App />
        </BrowserRouter>,
      )
    })

    expect(await waitFor(() => host.querySelectorAll('.company-section').length === 9)).toBe(true)

    const scrollSpy = vi.mocked(Element.prototype.scrollIntoView)
    scrollSpy.mockClear()

    // Click Resources in the sidebar (it links to the first grouped section, Customer Stories)
    const resourcesLink = host.querySelector<HTMLAnchorElement>('.company-sidebar a[href="#customer-stories"]')!
    await act(async () => {
      resourcesLink.click()
    })

    expect(host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim()).toBe('Resources')
    expect(window.location.hash).toBe('#customer-stories')
    expect(scrollSpy).toHaveBeenCalled()

    // Browser Back returns to initial Company state
    await act(async () => {
      window.history.back()
    })
    expect(
      await waitFor(() => host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim() === 'Overview'),
    ).toBe(true)
  })

  it.each([
    ['/company/about', 'about-inferxe', 'About'],
    ['/company/how-it-works', 'how-it-works', 'How It Works'],
    ['/company/customer-stories', 'customer-stories', 'Resources'],
    ['/company/support', 'support', 'Resources'],
    ['/company/updates', 'product-updates', 'Resources'],
  ])('redirects legacy route %s to /company#%s with %s highlighted', async (legacyPath, expectedHash, expectedLabel) => {
    await renderApp(legacyPath)
    const ok = await waitFor(
      () =>
        host.querySelectorAll('.company-section').length === 9 &&
        host.querySelector('.company-sidebar__link.is-active')?.textContent?.trim() === expectedLabel,
    )
    expect(ok, `${legacyPath} did not redirect to #${expectedHash}`).toBe(true)
    expect(document.getElementById(expectedHash)).not.toBeNull()
  })

  it('redirects unknown /company/:section routes back to /company', async () => {
    await renderApp('/company/does-not-exist')
    const ok = await waitFor(
      () =>
        host.querySelector('main h1')?.getAttribute('aria-label') === 'One platform for GPU compute and LLM inference.' &&
        host.querySelectorAll('.company-section').length === 9,
    )
    expect(ok).toBe(true)
  })

  it('renders updated Company footer links', async () => {
    await renderApp('/company')
    expect(await waitFor(() => Boolean(host.querySelector('footer')))).toBe(true)

    const companyFooter = host.querySelector('footer nav[aria-label="Company"]')
    expect(companyFooter).not.toBeNull()
    const hrefs = Array.from(companyFooter!.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(['/company', '/company#about-inferxe', '/company#support', '/contact'])
  })

  it('renders Company as a direct link in mobile navigation without nested items', async () => {
    await renderApp('/')
    expect(await waitFor(() => Boolean(host.querySelector('button.nav__burger')))).toBe(true)

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.nav__burger')!.click()
    })

    const mobileNav = host.querySelector('.mnav')
    expect(mobileNav).not.toBeNull()
    const mobileCompanyLink = mobileNav!.querySelector('a.mnav__link--top[href="/company"]')
    expect(mobileCompanyLink?.textContent?.trim()).toBe('Company')
  })

  it('preserves Contact form fields and validation both on /company#contact and standalone /contact', async () => {
    for (const route of ['/company', '/contact']) {
      await renderApp(route)
      expect(await waitFor(() => Boolean(host.querySelector('#cf-name')))).toBe(true)

      expect(host.querySelector('#cf-email')).not.toBeNull()
      expect(host.querySelector('#cf-company')).not.toBeNull()
      expect(host.querySelector('#cf-role')).not.toBeNull()
      expect(host.querySelector('#cf-interest')).not.toBeNull()
      expect(host.querySelector('#cf-msg')).not.toBeNull()
      expect(host.querySelector('input[type="checkbox"]')).not.toBeNull()

      await act(async () => {
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })

      const text = host.textContent ?? ''
      expect(text).toContain('Please tell us your name.')
      expect(text).toContain('An email is required so we can reply.')
      expect(text).toContain('Choose what you are interested in.')
      expect(text).toContain('Please confirm so we may contact you about this enquiry.')

      await act(async () => root!.unmount())
      root = null
      host.remove()
    }
  })
})
