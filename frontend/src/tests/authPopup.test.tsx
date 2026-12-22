/**
 * Sign-in / sign-up always open as a popup: over the public page the visitor is on, or over the homepage on a
 * direct visit, a refresh or a redirect from a protected page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)
let root: Root | null = null
let host: HTMLDivElement

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
  return check()
}

async function renderApp(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
  })
}

const modal = () => document.querySelector('.auth-modal [role="dialog"]')

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }
  vi.stubGlobal('IntersectionObserver', NoopObserver)
  vi.stubGlobal('ResizeObserver', NoopObserver)
  mockFetch.mockReset()
  mockFetch.mockImplementation(async () => jsonResponse(404, { ok: false, error: 'Not mocked' }))
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('auth popup', () => {
  it('opens the popup from Get started → GPU Portal and closes back', async () => {
    await renderApp('/pricing')
    expect(host.querySelector('a.nav__signin')).toBeNull()
    const cta = () => host.querySelector<HTMLButtonElement>('button.nav__cta')
    expect(await waitFor(() => !!cta())).toBe(true)
    expect(cta()!.textContent).toContain('Get started')

    await act(async () => { cta()!.click() })
    const portalLink = (label: string) =>
      Array.from(host.querySelectorAll<HTMLAnchorElement>('a.nav__cta-item')).find((a) => a.textContent?.includes(label)) ?? null
    expect(await waitFor(() => !!portalLink('GPU Portal') && !!portalLink('LLM Portal'))).toBe(true)

    await act(async () => { portalLink('GPU Portal')!.click() })
    expect(await waitFor(() => modal()?.textContent?.includes('Sign in to Inferxe') ?? false)).toBe(true)
    // The public page stays rendered underneath (navbar + main), not replaced by the full auth screen.
    expect(host.querySelector('#main')).not.toBeNull()
    expect(host.querySelector('.auth-page--split')).toBeNull()

    await act(async () => { document.querySelector<HTMLButtonElement>('.auth-modal__close')!.click() })
    expect(await waitFor(() => !modal())).toBe(true)
    expect(host.querySelector('#main')).not.toBeNull()
  })

  it('shows the registration form on Create an account even when an older sign-up is still unverified', async () => {
    localStorage.setItem('inferxe_pending_signup_verification', JSON.stringify({
      username: 'cust_old', email: 'old@example.test', createdAt: Date.now(),
    }))
    await renderApp('/')
    const signup = () => host.querySelector<HTMLAnchorElement>('a.hero__cta-primary[href="/signup"]')
    expect(await waitFor(() => !!signup())).toBe(true)
    await act(async () => { signup()!.click() })
    expect(await waitFor(() => modal()?.textContent?.includes('Create your account') ?? false)).toBe(true)
    expect(modal()!.textContent).not.toContain('Verify your email')
  })

  it('still resumes verification when asked for that email', async () => {
    localStorage.setItem('inferxe_pending_signup_verification', JSON.stringify({
      username: 'cust_old', email: 'old@example.test', createdAt: Date.now(),
    }))
    await renderApp('/signup?email=old%40example.test')
    expect(await waitFor(() => modal()?.textContent?.includes('Verify your email') ?? false)).toBe(true)
  })

  it.each([
    ['/login', 'Sign in to Inferxe'],
    ['/signup', 'Create your account'],
    ['/forgot-password', 'Reset your password'],
    ['/dashboard/users', 'Sign in to Inferxe'], // signed out: the guard redirects to /login
  ])('a direct visit to %s opens the popup over the homepage and closes to it', async (path, title) => {
    await renderApp(path)
    expect(await waitFor(() => modal()?.textContent?.includes(title) ?? false)).toBe(true)
    expect(await waitFor(() => !!host.querySelector('#main .hero__cta-primary'))).toBe(true)

    await act(async () => { document.querySelector<HTMLButtonElement>('.auth-modal__close')!.click() })
    expect(await waitFor(() => !modal())).toBe(true)
    expect(host.querySelector('#main .hero__cta-primary')).not.toBeNull()
  })
})
