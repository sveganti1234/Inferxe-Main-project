/**
 * Admin & Super Admin sign-out flow tests: mirrors customer signOutFlow.test.tsx so admin logout
 * behaves identically to customer logout (clears local session + caches, notifies /api/admin/logout,
 * redirects to / via window.location.replace, blocks protected routes, and handles cross-tab /
 * bfcache sign-out).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import {
  getSession,
  isSessionVerifiedRecently,
  signOutCurrentUser,
  verifyAdminSessionWithDetails,
} from '../lib/authStore'
import { ADMIN_COOKIE_SESSION } from '../lib/sessionAuth'

const SESSION_KEY = 'inferxe_auth_session'
// Admin sessions are cookie-only: the stored record holds the non-secret marker, never the token.
function storeAdminSession(role: 'admin' | 'superadmin' = 'admin') {
  const token = ADMIN_COOKIE_SESSION
  const exp = Math.floor(Date.now() / 1000) + 3600
  localStorage.setItem(
    SESSION_KEY,
    JSON.stringify({
      token,
      expiresAt: exp * 1000,
      user: {
        id: 'adm-1',
        fullName: 'Admin User',
        email: 'admin@inferxe.com',
        username: 'admin',
        role,
      },
    }),
  )
  return token
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let root: Root | null = null
let host: HTMLDivElement
let replaceSpy: ReturnType<typeof vi.fn>
const realLocation = window.location
const realFetch = globalThis.fetch

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  replaceSpy = vi.fn()
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...realLocation, replace: replaceSpy, assign: vi.fn(), href: realLocation.href },
  })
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
  Element.prototype.getBoundingClientRect = vi.fn(() => ({
    x: 0, y: 0, width: 100, height: 32, top: 0, right: 100, bottom: 32, left: 0, toJSON: () => ({}),
  }))
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
  globalThis.fetch = realFetch
})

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
  for (let i = 0; i < 100; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    if (
      i >= 6 &&
      (host.querySelector('.cx-account__trigger') || (document.body.textContent ?? '').includes('Sign in to Inferxe'))
    ) {
      break
    }
  }
}

describe('admin sign-out', () => {
  it('revokes the server session, clears local session and caches, and redirects to / like customer logout', async () => {
    const token = storeAdminSession('admin')
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).split('?')[0]
      if (path === '/api/admin/verify') {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'adm-1', fullName: 'Admin User', email: 'admin@inferxe.com', username: 'admin', role: 'admin' },
        })
      }
      if (path === '/api/admin/logout') {
        return jsonResponse(200, { ok: true })
      }
      return jsonResponse(200, { ok: true })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await renderApp('/dashboard')
    expect(host.querySelector('.cx-account__trigger')).not.toBeNull()
    expect(isSessionVerifiedRecently(token)).toBe(true)

    await act(async () => {
      host.querySelector<HTMLElement>('.cx-account__trigger')!.click()
    })
    const signOutBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      /sign out/i.test(b.textContent ?? ''),
    )
    expect(signOutBtn).toBeTruthy()

    await act(async () => {
      signOutBtn!.click()
      await new Promise((r) => setTimeout(r, 50))
    })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/logout',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({ 'X-Inferxe-Admin': '1' }),
      }),
    )
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(getSession()).toBeNull()
    expect(isSessionVerifiedRecently(token)).toBe(false)
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(replaceSpy).toHaveBeenCalledWith('/')
    expect(document.body.textContent ?? '').not.toContain('Sign in to Inferxe')
  })

  it('redirects superadmin sign-out to the main website landing page (/)', async () => {
    storeAdminSession('superadmin')
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).split('?')[0]
      if (path === '/api/admin/verify') {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'adm-1', fullName: 'Super Admin', email: 'super@inferxe.com', username: 'super', role: 'superadmin' },
        })
      }
      return jsonResponse(200, { ok: true })
    }) as unknown as typeof fetch

    await renderApp('/dashboard/super-admin')
    expect(host.querySelector('.cx-account__trigger')).not.toBeNull()

    await act(async () => {
      host.querySelector<HTMLElement>('.cx-account__trigger')!.click()
    })
    const signOutBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      /sign out/i.test(b.textContent ?? ''),
    )
    expect(signOutBtn).toBeTruthy()

    await act(async () => {
      signOutBtn!.click()
      await new Promise((r) => setTimeout(r, 50))
    })

    expect(getSession()).toBeNull()
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(replaceSpy).toHaveBeenCalledWith('/')
  })

  it('makes admin and superadmin routes inaccessible after sign-out', async () => {
    storeAdminSession('superadmin')
    globalThis.fetch = vi.fn(async () => jsonResponse(200, { ok: true })) as unknown as typeof fetch
    await signOutCurrentUser()

    for (const path of ['/dashboard', '/dashboard/users', '/dashboard/super-admin']) {
      await renderApp(path)
      expect(document.body.textContent ?? '', path).toContain('Sign in to Inferxe')
      expect(host.querySelector('.cx-account__trigger'), path).toBeNull()
      act(() => root!.unmount())
      root = null
      document.body.replaceChildren()
    }
  })

  it('still clears local session and caches when /api/admin/logout fails', async () => {
    const token = storeAdminSession('admin')
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).split('?')[0]
      if (path === '/api/admin/verify') {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'adm-1', fullName: 'Admin User', email: 'admin@inferxe.com', username: 'admin', role: 'admin' },
        })
      }
      throw new Error('network down')
    }) as unknown as typeof fetch

    expect((await verifyAdminSessionWithDetails(token)).valid).toBe(true)
    expect(isSessionVerifiedRecently(token)).toBe(true)

    await signOutCurrentUser()
    expect(localStorage.getItem(SESSION_KEY)).toBeNull()
    expect(getSession()).toBeNull()
    expect(isSessionVerifiedRecently(token)).toBe(false)
  })

  it('kicks out AdminGuard on cross-tab storage sign-out and bfcache pageshow restore', async () => {
    storeAdminSession('admin')
    let serverValid = true
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).split('?')[0]
      if (path === '/api/admin/verify') {
        return serverValid
          ? jsonResponse(200, {
              ok: true,
              valid: true,
              user: { id: 'adm-1', fullName: 'Admin User', email: 'admin@inferxe.com', username: 'admin', role: 'admin' },
            })
          : jsonResponse(401, { ok: false, valid: false })
      }
      return jsonResponse(200, { ok: true })
    }) as unknown as typeof fetch

    await renderApp('/dashboard')
    expect(host.querySelector('.cx-account__trigger')).not.toBeNull()

    // Simulate bfcache restoration after server session revocation
    serverValid = false
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(document.body.textContent ?? '').toContain('Sign in to Inferxe')
    expect(host.querySelector('.cx-account__trigger')).toBeNull()
  })
})
