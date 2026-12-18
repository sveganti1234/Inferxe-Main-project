/**
 * Overview shows the restored portal dashboard (demo content + real name/wallet), and the new shell
 * controls (quick actions, theme, sidebar account) work. Network is mocked per "METHOD /path".
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ensureFreshSession, getSession } from '../../lib/authStore'
import CustomerApp from '../../features/customer/CustomerApp'
import { emptyWorkspace, jsonResponse, workspaceEnvelope } from './fixtures'
import { preloadCustomerPages } from './preloadPages'

beforeAll(preloadCustomerPages)

vi.mock('../../lib/authStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/authStore')>()),
  ensureFreshSession: vi.fn(),
  getSession: vi.fn(),
  signOutCurrentUser: vi.fn(async () => {}),
}))

const SESSION = {
  token: 'header.payload.signature',
  expiresAt: Date.now() + 3_600_000,
  user: { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', fullName: 'Test Customer', email: 'customer@example.test', username: 'cust_test', role: 'customer' },
}
const THEME_KEY = 'inferxe_console_theme_v1'
const mockFetch = vi.mocked(globalThis.fetch)
const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>
let handlers: Record<string, Handler>

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  Element.prototype.scrollIntoView = vi.fn()
  vi.mocked(ensureFreshSession).mockResolvedValue(SESSION)
  vi.mocked(getSession).mockReturnValue(SESSION)
  mockFetch.mockReset()
  handlers = {
    'GET /api/customer/workspace': () => jsonResponse(200, workspaceEnvelope(emptyWorkspace())),
    'GET /api/notifications/unread-count': () => jsonResponse(200, { unread_count: 0 }),
    'GET /api/v1/health': () => jsonResponse(200, { status: 'ok', nvidia_provider: 'configured' }),
    'GET /api/wallet/balance': () => jsonResponse(200, { balance: 0, currency: 'INR', updated_at: null }),
  }
  mockFetch.mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost')
    const handler = handlers[`${(init.method ?? 'GET').toUpperCase()} ${url.pathname}`]
    return handler ? handler(url, init) : jsonResponse(404, { error: 'unmocked' })
  })
})

let root: Root | null = null
let host: HTMLDivElement
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

async function flush(times = 6) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}
async function render(path = '/dashboard/app') {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/dashboard/app/*" element={<CustomerApp />} /></Routes>
      </MemoryRouter>,
    )
  })
  await flush()
}
const text = () => document.body.textContent ?? ''
async function click(el: Element | null | undefined) {
  expect(el, 'element to click').toBeTruthy()
  await act(async () => { (el as HTMLElement).click() })
  await flush(3)
}

describe('Overview composition (original layout, real data only)', () => {
  it('fills the original sections from real records and invents nothing', async () => {
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance: 1250.5, currency: 'INR', updated_at: ago(3_600_000) })
    await render()
    expect(text()).toMatch(/Hello, Test/)
    expect(text()).toContain('No GPUs running right now')
    expect(text()).toContain('₹1,250.50')
    expect(text()).toContain('0 of 0')
    expect(text()).not.toContain('Your GPUs & models')
    expect(text()).not.toContain('Recent orders')
    expect(text()).not.toContain('No orders yet')
    expect(text()).not.toContain('You are all caught up')
    expect([...document.querySelectorAll('.cx-stat__label')].some((el) => el.textContent === 'Free trial')).toBe(false)
    // nothing from the old hardcoded demo identity or stale instance names; Overview now includes Usage & Analytics
    expect(text()).not.toMatch(/qwen-chat-staging|llama-support-api|blackwell|novatech|62\.5|sahith|verdelo/i)
    expect(text()).toContain('Usage & Analytics')
    expect(text()).toContain('Current burn')
    expect(text()).toContain('GPUs by type')
    expect(text()).not.toMatch(/Your GPU fleet|Total Requests|Tokens Processed|Request Throughput|Prompt Input Tokens|Qwen2\.5|nemotron/i)
    expect(document.querySelector('.cx-announce')).toBeNull()
  })

  it('shows the newest unread platform notice as the announcement and marks it read on dismiss', async () => {
    const ws = emptyWorkspace({
      notifications: [
        { id: 'a1', user_id: 'u', title: 'Scheduled maintenance', detail: 'Mumbai cluster, Sunday 02:00 IST.', notification_type: 'MAINTENANCE', is_read: false, created_at: ago(3_600_000), read_at: null },
        { id: 'w1', user_id: 'u', title: 'Wallet recharged', detail: null, notification_type: 'WALLET_RECHARGE_SUCCESS', is_read: false, created_at: ago(60_000), read_at: null },
      ],
    })
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(ws))
    handlers['PATCH /api/notifications/a1/read'] = () => jsonResponse(200, { ok: true })
    await render()
    expect(document.querySelector('.cx-announce')?.textContent).toContain('Scheduled maintenance')
    expect(document.querySelector('.cx-announce')?.textContent).not.toContain('Wallet recharged')
    await click(document.querySelector('[aria-label="Dismiss announcement"]'))
    expect(document.querySelector('.cx-announce')).toBeNull()
    expect(mockFetch.mock.calls.some(([u, i]) => String(u).includes('/api/notifications/a1/read') && (i as RequestInit | undefined)?.method === 'PATCH')).toBe(true)
  })

  it('shows real burn, hours left and running-GPU counts once records carry them', async () => {
    const dep = (id: string, name: string, status: string, rate: number, currency: string | null) => ({ id, user_id: 'u', organization_id: null, listing_id: null, name, model_name: 'Llama 3.1 8B', gpu_model: 'L40S', region: 'Mumbai, IN', status, hourly_rate: rate, currency, endpoint_url: null, started_at: null, stopped_at: null, metadata: null, created_at: ago(3_600_000), updated_at: null })
    const ws = emptyWorkspace({
      deployments: [dep('d1', 'support-api', 'running', 100, 'INR'), dep('d2', 'chat', 'running', 60, 'INR'), dep('d3', 'eval', 'provisioning', 100, 'INR')],
      customer_plans: [{ user_id: 'u', tier: 'Sovereign', trial_started_at: ago(7_200_000), trial_ends_at: new Date(Date.now() + 3_600_000).toISOString(), updated_at: null }],
    })
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(ws))
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance: 10000, currency: 'INR', updated_at: null })
    await render()
    expect(text()).toContain('2 GPUs running · ₹160.00/hr')
    expect(text()).toContain('≈ 62.5 hrs left at current usage')
    expect(text()).toContain('₹160.00/hr current burn')
    expect(text()).toContain('2 of 3')
    expect(text()).not.toContain('Your GPUs & models')
    expect(text()).not.toContain('Recent orders')
    expect([...document.querySelectorAll('.cx-stat__label')].some((el) => el.textContent === 'Free trial')).toBe(false)
    expect(document.querySelector('.cx-quota')).toBeNull()
  })

  it('makes no request beyond the existing read-only sources', async () => {
    await render()
    const calls = mockFetch.mock.calls.map(([u, i]) => `${((i as RequestInit | undefined)?.method ?? 'GET').toUpperCase()} ${new URL(String(u), 'http://localhost').pathname}`)
    expect(calls.filter((c) => !c.startsWith('GET '))).toEqual([])
  })
})

describe('Shell controls', () => {
  it('a failed background refresh shows a stale-data notice instead of silently keeping old figures', async () => {
    let calls = 0
    handlers['GET /api/customer/workspace'] = () => (++calls === 1 ? jsonResponse(200, workspaceEnvelope(emptyWorkspace())) : jsonResponse(503, { ok: false, error: 'down' }))
    await render()
    expect(document.querySelector('.cx-stale')).toBeNull()
    await click(document.querySelector('[aria-label="Refresh overview"]'))
    await flush()
    expect(document.querySelector('.cx-stale')?.textContent).toMatch(/couldn’t refresh your workspace/i)
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    await click([...document.querySelectorAll('.cx-stale button')].find((b) => b.textContent === 'Retry'))
    await flush()
    expect(document.querySelector('.cx-stale')).toBeNull()
  })

  it('quick actions menu offers only real console destinations and closes on Escape', async () => {
    await render()
    await click(document.querySelector('[aria-label="Quick actions"]'))
    const items = [...document.querySelectorAll<HTMLAnchorElement>('.cx-menu--quick [role="menuitem"]')]
    expect(items.map((i) => i.getAttribute('href'))).toEqual(['/dashboard/app/api-keys', '/dashboard/app/deployments', '/dashboard/app/gpus', '/dashboard/app#usage-analytics'])
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await flush(25) // the menu fades out (120 ms) before it is removed
    expect(document.querySelector('.cx-menu--quick')).toBeNull()
  })

  it('theme control switches palette, persists the preference and restores it', async () => {
    await render()
    expect(document.querySelector('.cx-app')?.getAttribute('data-cx-theme')).toBe('forest')
    await click(document.querySelector('.cx-topbar__theme'))
    expect(document.querySelector('.cx-app')?.getAttribute('data-cx-theme')).toBe('light')
    expect(localStorage.getItem(THEME_KEY)).toBe('light')
    act(() => root!.unmount()); root = null; document.body.replaceChildren()
    await render()
    expect(document.querySelector('.cx-app')?.getAttribute('data-cx-theme')).toBe('light')
  })

  it('migrates the old graphite preference to the light theme', async () => {
    localStorage.setItem(THEME_KEY, 'graphite')
    await render()
    expect(document.querySelector('.cx-app')?.getAttribute('data-cx-theme')).toBe('light')
    expect(document.querySelector('.cx-topbar__theme')?.getAttribute('aria-label')).toBe('Switch to the dark theme')
  })

  it('breadcrumb starts with the current page’s sidebar group', async () => {
    await render()
    const crumbs = () => [...document.querySelectorAll('.cx-crumbs > :not(svg)')].map((n) => n.textContent)
    expect(crumbs()).toEqual(['General', 'Overview'])
    act(() => root!.unmount()); root = null; document.body.replaceChildren()
    await render('/dashboard/app/gpus')
    expect(crumbs()).toEqual(['Compute & AI', 'GPU Marketplace', 'Dedicated GPU'])
    act(() => root!.unmount()); root = null; document.body.replaceChildren()
    await render('/dashboard/app/gpus/serverless')
    expect(crumbs()).toEqual(['Compute & AI', 'GPU Marketplace', 'Serverless GPU'])
    act(() => root!.unmount()); root = null; document.body.replaceChildren()
    await render('/dashboard/app/gpus/serverless/endpoints')
    expect(crumbs()).toEqual(['Compute & AI', 'GPU Marketplace', 'Serverless GPU', 'My Endpoints'])
    act(() => root!.unmount()); root = null; document.body.replaceChildren()
    await render('/dashboard/app/billing')
    expect(crumbs()).toEqual(['Orders & Billing', 'Billing & Wallet'])
  })

  it('sidebar is organised into the five navigation groups with expandable GPU Marketplace submenu', async () => {
    await render()
    const groups = [...document.querySelectorAll('.cx-nav__group')].map((g) => ({
      label: g.querySelector('.cx-nav__label')?.textContent,
      items: [...g.querySelectorAll('.cx-nav__item .cx-nav__text')].map((n) => n.textContent),
    }))
    expect(groups).toEqual([
      { label: 'General', items: ['Overview'] },
      { label: 'Compute & AI', items: ['Dedicated GPU', 'Serverless GPU', 'Deployments', 'Wishlist', 'Workspace storage'] },
      { label: 'Orders & Billing', items: ['Orders & Purchase History', 'Billing & Wallet'] },
      { label: 'Development', items: ['API Keys', 'SSH Keys & Notebooks'] },
      { label: 'Settings & Support', items: ['Settings'] },
    ])
    expect(document.querySelector('.cx-nav__subtoggle .cx-nav__text')?.textContent).toBe('GPU Marketplace')
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/profile"]')).toBeNull()
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/notifications"]')).toBeNull()
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/help"]')).toBeNull()
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/rewards"]')).toBeNull()
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/checkout"]')).toBeNull()
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/settings"]')).not.toBeNull()
    expect(document.querySelector('a.cx-iconbtn[href="/dashboard/app/notifications"]')).not.toBeNull()
  })

  it('Chatbot & Help opens under Settings & Support breadcrumbs while hidden from the sidebar', async () => {
    await render('/dashboard/app/help')
    const crumbs = [...document.querySelectorAll('.cx-crumbs > :not(svg)')].map((n) => n.textContent)
    expect(crumbs).toEqual(['Settings & Support', 'Chatbot & Help'])
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/help"]')).toBeNull()
  })

  it('Settings route shows Settings & Support breadcrumb and active link', async () => {
    await render('/dashboard/app/settings')
    const crumbs = [...document.querySelectorAll('.cx-crumbs > :not(svg)')].map((n) => n.textContent)
    expect(crumbs).toEqual(['Settings & Support', 'Settings'])
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/settings"]')?.getAttribute('aria-current')).toBe('page')
  })

  it('Notifications remain accessible from the topbar bell while hidden from the sidebar', async () => {
    await render('/dashboard/app/notifications')
    const crumbs = [...document.querySelectorAll('.cx-crumbs > :not(svg)')].map((n) => n.textContent)
    expect(crumbs).toEqual(['Development', 'Notifications'])
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/notifications"]')).toBeNull()
    expect(document.querySelector('a.cx-iconbtn[href="/dashboard/app/notifications"]')).not.toBeNull()
  })

  it('SSH Keys & Notebooks lives under Development, with one SSH entry in the sidebar', async () => {
    await render('/dashboard/app/developer')
    const crumbs = [...document.querySelectorAll('.cx-crumbs > :not(svg)')].map((n) => n.textContent)
    expect(crumbs).toEqual(['Development', 'SSH Keys & Notebooks'])
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/developer"]')?.getAttribute('aria-current')).toBe('page')
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/playground"]')).toBeNull()
    expect(document.querySelector('.cx-nav a[href="/dashboard/app/ssh-keys"]')).toBeNull()
    const sshItems = [...document.querySelectorAll('.cx-nav__text')].filter((n) => /SSH/.test(n.textContent ?? ''))
    expect(sshItems.map((n) => n.textContent)).toEqual(['SSH Keys & Notebooks'])
  })

  it('sidebar groups collapse and expand, and the current route’s group stays open', async () => {
    await render('/dashboard/app/billing')
    const toggleFor = (name: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.cx-nav__toggle')].find((b) => b.textContent === name)!
    // General has a single item, so it is a plain label rather than a toggle.
    expect(toggleFor('General')).toBeUndefined()

    const compute = toggleFor('Compute & AI')
    expect(compute.getAttribute('aria-expanded')).toBe('true')
    await click(compute)
    expect(compute.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('a[href="/dashboard/app/gpus"]')).toBeNull()
    await click(compute)
    expect(compute.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('a[href="/dashboard/app/gpus"]')).not.toBeNull()

    // Expandable GPU Marketplace submenu toggles Dedicated GPU and Serverless GPU
    const gpuToggle = document.querySelector<HTMLButtonElement>('.cx-nav__subtoggle')!
    expect(gpuToggle.getAttribute('aria-expanded')).toBe('true')
    await click(gpuToggle)
    expect(gpuToggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('a[href="/dashboard/app/gpus"]')).toBeNull()
    expect(document.querySelector('a[href="/dashboard/app/gpus/serverless"]')).toBeNull()
    await click(gpuToggle)
    expect(gpuToggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('a[href="/dashboard/app/gpus"]')).not.toBeNull()
    expect(document.querySelector('a[href="/dashboard/app/gpus/serverless"]')).not.toBeNull()

    // The active link stays highlighted.
    expect(document.querySelector('a[href="/dashboard/app/billing"]')?.getAttribute('aria-current')).toBe('page')
  })

  it('ignores an invalid stored theme', async () => {
    localStorage.setItem(THEME_KEY, 'neon')
    await render()
    expect(document.querySelector('.cx-app')?.getAttribute('data-cx-theme')).toBe('forest')
  })

  it('sidebar shows the real signed-in customer and links to settings', async () => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    await render()
    const account = document.querySelector<HTMLAnchorElement>('.cx-sideaccount')!
    expect(account.textContent).toContain('Test Customer')
    expect(account.textContent).toContain('customer@example.test')
    expect(account.getAttribute('href')).toBe('/dashboard/app/settings')
  })

  it('still offers collapse, notifications and account sign-out; the assistant is the floating ghost only', async () => {
    await render()
    expect(document.querySelector('[aria-label="Collapse sidebar"]')).not.toBeNull()
    expect(document.querySelector('[aria-label^="Notifications"]')).not.toBeNull()
    expect(document.querySelector('[aria-label="Open the assistant"]')).toBeNull() // topbar chat button removed
    await click(document.querySelector('.cx-account__trigger'))
    expect([...document.querySelectorAll('[role="menuitem"]')].some((n) => /sign out/i.test(n.textContent ?? ''))).toBe(true)
  })
})
