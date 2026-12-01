/**
 * Sign-in / sign-up open as a popup over the public page the visitor is on; a direct visit to /login
 * still gets the full-screen page.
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
  it('opens the popup from the single navbar Sign in button, reaches sign-up, and closes back', async () => {
    await renderApp('/pricing')
    // The navbar has only Sign in; sign-up is reached from inside the popup.
    expect(host.querySelector('a.nav__signin')).toBeNull()
    const signIn = () => host.querySelector<HTMLAnchorElement>('a.nav__cta')
    expect(await waitFor(() => !!signIn())).toBe(true)

    await act(async () => { signIn()!.click() })
    expect(await waitFor(() => modal()?.textContent?.includes('Sign in to Inferxe') ?? false)).toBe(true)
    // The public page stays rendered underneath (navbar + main), not replaced by the full auth screen.
    expect(host.querySelector('#main')).not.toBeNull()
    expect(host.querySelector('.auth-page--split')).toBeNull()

    // Switching to sign-up stays inside the popup.
    const signUp = modal()!.querySelector<HTMLAnchorElement>('a[href="/signup"]')!
    await act(async () => { signUp.click() })
    expect(await waitFor(() => modal()?.textContent?.includes('Create your account') ?? false)).toBe(true)

    await act(async () => { document.querySelector<HTMLButtonElement>('.auth-modal__close')!.click() })
    expect(await waitFor(() => !modal())).toBe(true)
    expect(host.querySelector('#main')).not.toBeNull()
  })

  it('shows the registration form on Sign up even when an older sign-up is still unverified', async () => {
    localStorage.setItem('inferxe_pending_signup_verification', JSON.stringify({
      username: 'cust_old', email: 'old@example.test', createdAt: Date.now(),
    }))
    await renderApp('/pricing')
    const signIn = () => host.querySelector<HTMLAnchorElement>('a.nav__cta')
    expect(await waitFor(() => !!signIn())).toBe(true)
    await act(async () => { signIn()!.click() })
    expect(await waitFor(() => !!modal()?.querySelector('a[href="/signup"]'))).toBe(true)
    const signUp = modal()!.querySelector<HTMLAnchorElement>('a[href="/signup"]')!
    await act(async () => { signUp.click() })
    expect(await waitFor(() => modal()?.textContent?.includes('Create your account') ?? false)).toBe(true)
    expect(modal()!.textContent).not.toContain('Verify your email')
  })

  it('still resumes verification when asked for that email', async () => {
    localStorage.setItem('inferxe_pending_signup_verification', JSON.stringify({
      username: 'cust_old', email: 'old@example.test', createdAt: Date.now(),
    }))
    await renderApp('/signup?email=old%40example.test')
    expect(await waitFor(() => host.textContent?.includes('Verify your email') ?? false)).toBe(true)
  })

  it('shows the full-screen page on a direct visit to /login', async () => {
    await renderApp('/login')
    expect(await waitFor(() => !!host.querySelector('.auth-page form.auth-form'))).toBe(true)
    expect(modal()).toBeNull()
  })
})
