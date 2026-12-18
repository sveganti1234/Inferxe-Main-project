/**
 * The Cognito hosted-UI return URL: Login finishes a federated sign-in from `?code=`, so /login/callback (the URL the
 * environment template used to document) must render the sign-in page, not the "not found" page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

async function render(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
  })
  for (let i = 0; i < 50 && !document.querySelector('input[type="email"]'); i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
}

describe('login routes', () => {
  it.each(['/login', '/login/callback'])('%s renders the sign-in form', async (path) => {
    await render(path)
    expect(document.querySelector('input[type="email"]')).not.toBeNull()
    expect(document.querySelector('input[autocomplete="current-password"]')).not.toBeNull()
  })
})
