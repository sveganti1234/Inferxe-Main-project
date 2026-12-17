/** LLM Portal notifications Phase 1: shell bell, toast viewport, shared inbox, theme sync, and user isolation. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import LlmPortalApp from '../../features/llm/LlmPortalApp'
import { isNotificationVisibleInPortal } from '../../features/customer/data/notificationPortal'
import { fetchNotifications } from '../../features/customer/data/serviceClients'
import { CustomerToastViewport } from '../../features/customer/ui/CustomerToast'
import { notificationVisual } from '../../features/customer/ui/notificationVisuals'
import { ensureFreshSession, getSession } from '../../lib/authStore'
import { jsonResponse } from '../customer/fixtures'

vi.mock('../../lib/authStore', async () => {
  const actual = await vi.importActual<typeof import('../../lib/authStore')>('../../lib/authStore')
  return {
    ...actual,
    ensureFreshSession: vi.fn(),
    getSession: vi.fn(),
    performSignOut: vi.fn(async () => {}),
  }
})

const mockFetch = vi.mocked(globalThis.fetch)
let root: Root | null = null
let host: HTMLDivElement

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}

interface NotifRecord {
  id: string
  user_id: string
  title: string
  message: string
  detail?: string
  notification_type: string
  metadata?: Record<string, unknown>
  is_read: boolean
  created_at: string
}

function makeNotificationsFixture(userId: string): NotifRecord[] {
  return [
    {
      id: 'n-key-1',
      user_id: userId,
      title: 'API Key Created',
      message: 'Your new API key was successfully created.',
      notification_type: 'SECURITY_KEY',
      metadata: { portal: 'llm', credential_type: 'llm_api_key', action: 'created' },
      is_read: false,
      created_at: new Date().toISOString(),
    },
    {
      id: 'n-llm-1',
      user_id: userId,
      title: 'Provider Fallback Used',
      message: 'Primary provider unavailable; request answered via fallback provider.',
      notification_type: 'LLM_PROVIDER_FALLBACK',
      is_read: false,
      created_at: new Date(Date.now() - 30_000).toISOString(),
    },
    {
      id: 'n-gpu-1',
      user_id: userId,
      title: 'GPU Deployment Running',
      message: 'Deployment "h100-pod" is now running and ready.',
      notification_type: 'GPU_DEPLOYMENT',
      is_read: false,
      created_at: new Date(Date.now() - 60_000).toISOString(),
    },
    {
      id: 'n-gpu-price-1',
      user_id: userId,
      title: 'GPU Price Updated',
      message: 'Hourly GPU pricing updated.',
      notification_type: 'GPU_PRICE_INCREASE',
      is_read: false,
      created_at: new Date(Date.now() - 90_000).toISOString(),
    },
    {
      id: 'n-maint-1',
      user_id: userId,
      title: 'Scheduled GPU Maintenance',
      message: 'Cluster maintenance window.',
      notification_type: 'MAINTENANCE',
      is_read: false,
      created_at: new Date(Date.now() - 100_000).toISOString(),
    },
    {
      id: 'n-wal-1',
      user_id: userId,
      title: 'Wallet Recharged',
      message: '₹1,000.00 credited to your wallet.',
      notification_type: 'PAYMENT_SUCCESS',
      is_read: true,
      created_at: new Date(Date.now() - 120_000).toISOString(),
    },
  ]
}

function visibleInLlm(n: NotifRecord): boolean {
  const t = n.notification_type.toUpperCase()
  return (
    t.startsWith('LLM_') ||
    t.startsWith('INFERENCE_') ||
    t.startsWith('MODEL_') ||
    t.startsWith('WALLET_') ||
    t.startsWith('PAYMENT_') ||
    (t === 'SECURITY_KEY' && !n.title.toLowerCase().startsWith('ssh key'))
  )
}

async function renderPortal(initialEntry = '/llm') {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/llm/*" element={<LlmPortalApp />} />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flush()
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
  const sess = {
    token: 'test-token',
    expiresAt: Date.now() + 3_600_000,
    user: { id: 'cust-llm-1', fullName: 'Ada Lovelace', email: 'ada@inferxe.test', username: 'ada', role: 'customer' },
  }
  vi.mocked(ensureFreshSession).mockResolvedValue(sess as never)
  vi.mocked(getSession).mockReturnValue(sess as never)
  mockFetch.mockReset()
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('LLM Portal notifications (Phase 1)', () => {
  it('filters GPU-only notifications out of LLM Portal unread counts, inbox, toasts, and mark-all-as-read', async () => {
    let items = makeNotificationsFixture('cust-llm-1')
    mockFetch.mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method || 'GET').toUpperCase()
      const portal = url.searchParams.get('portal')
      const matches = (n: NotifRecord) => (portal === 'llm' ? visibleInLlm(n) : true)

      if (url.pathname === '/api/customer/llm-wishlist') return jsonResponse(200, { ok: true, items: [] })
      if (url.pathname.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 1500, currency: 'INR' })
      if (url.pathname.includes('/api/v1/health')) return jsonResponse(200, { status: 'healthy' })
      if (url.pathname === '/api/notifications/unread-count') {
        return jsonResponse(200, { unread_count: items.filter((i) => !i.is_read && matches(i)).length })
      }
      if (url.pathname === '/api/notifications/read-all' && method === 'PATCH') {
        let updated = 0
        items = items.map((i) => {
          if (!i.is_read && matches(i)) {
            updated += 1
            return { ...i, is_read: true }
          }
          return i
        })
        return jsonResponse(200, { updated_count: updated })
      }
      if (/\/api\/notifications\/[^/]+\/read/.test(url.pathname) && method === 'PATCH') {
        const id = url.pathname.split('/')[3]
        items = items.map((i) => (i.id === id ? { ...i, is_read: true } : i))
        return jsonResponse(200, { ok: true })
      }
      if (url.pathname === '/api/notifications') {
        const unreadOnly = url.searchParams.get('unread_only') === 'true'
        const scoped = items.filter(matches)
        const filtered = unreadOnly ? scoped.filter((i) => !i.is_read) : scoped
        return jsonResponse(200, {
          items: filtered,
          total: filtered.length,
          unread_count: scoped.filter((i) => !i.is_read).length,
        })
      }
      return jsonResponse(404, {})
    })

    await renderPortal('/llm')

    // Notifications is removed from the LLM sidebar and accessed exclusively via the topbar bell
    expect(host.querySelector('.llm-nav a[href="/llm/notifications"]')).toBeNull()

    // Only LLM-relevant unread items count (n-key-1 + n-llm-1 = 2), NOT GPU deployment / pricing / maintenance
    const bellLink = host.querySelector<HTMLAnchorElement>('a.llm-iconbtn[href="/llm/notifications"]')
    expect(bellLink).not.toBeNull()
    expect(bellLink?.querySelector('.cx-iconbtn__count')?.textContent).toBe('2')

    // Ensure portal=llm was sent to the server
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes('/api/notifications/unread-count?portal=llm'))).toBe(true)

    // Navigate via bell click to /llm/notifications
    await act(async () => {
      bellLink!.click()
    })
    await flush()

    expect(host.textContent).toContain('Notifications')
    expect(host.textContent).toContain('API Key Created')
    expect(host.textContent).toContain('Provider Fallback Used')
    expect(host.textContent).toContain('Wallet Recharged')
    expect(host.textContent).not.toContain('GPU Deployment Running')
    expect(host.textContent).not.toContain('GPU Price Updated')
    expect(host.textContent).not.toContain('Scheduled GPU Maintenance')
    expect(host.querySelectorAll('.cx-inbox__item')).toHaveLength(3)

    // Mark single item as read
    const markFirst = host.querySelector<HTMLButtonElement>('button[aria-label*="API Key Created"][aria-label*="Mark"]')
    expect(markFirst).not.toBeNull()
    await act(async () => {
      markFirst!.click()
    })
    await flush()
    expect(host.querySelector('a.llm-iconbtn .cx-iconbtn__count')?.textContent).toBe('1')

    // Mark all as read sends portal=llm and clears LLM unread badge while preserving hidden GPU unread rows!
    const markAllBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Mark all as read'))
    expect(markAllBtn).toBeDefined()
    await act(async () => {
      markAllBtn!.click()
    })
    await flush()
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes('/api/notifications/read-all?portal=llm'))).toBe(true)
    expect(host.querySelector('a.llm-iconbtn .cx-iconbtn__count')).toBeNull()
    expect(items.find((i) => i.id === 'n-gpu-1')?.is_read).toBe(false)
    expect(items.find((i) => i.id === 'n-gpu-price-1')?.is_read).toBe(false)
    expect(items.find((i) => i.id === 'n-maint-1')?.is_read).toBe(false)
  })

  it('defensively drops leaked GPU notifications on the client without triggering GPU toasts in LLM Portal', async () => {
    const items: NotifRecord[] = []
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 0, currency: 'INR' })
      if (url.includes('/api/v1/health')) return jsonResponse(200, { status: 'healthy' })
      if (url.includes('/api/notifications/unread-count')) {
        return jsonResponse(200, { unread_count: items.filter((i) => !i.is_read && visibleInLlm(i)).length })
      }
      if (url.includes('/api/notifications')) {
        // Deliberately return unfiltered items to verify the client safety filter
        return jsonResponse(200, {
          items,
          total: items.length,
          unread_count: items.filter((i) => !i.is_read).length,
        })
      }
      return jsonResponse(404, {})
    })

    await renderPortal('/llm')
    items.unshift(
      {
        id: 'leaked-gpu-1',
        user_id: 'cust-llm-1',
        title: 'GPU Deployment Running',
        message: 'H100 node ready',
        notification_type: 'GPU_DEPLOYMENT',
        is_read: false,
        created_at: new Date().toISOString(),
      },
      {
        id: 'llm-ok-1',
        user_id: 'cust-llm-1',
        title: 'Rate Limit Reached',
        message: 'Retry shortly',
        notification_type: 'LLM_RATE_LIMIT',
        is_read: false,
        created_at: new Date().toISOString(),
      },
    )

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    expect(host.querySelector('[data-notification-id="leaked-gpu-1"]')).toBeNull()
    expect(host.querySelector('[data-notification-id="llm-ok-1"]')).not.toBeNull()
    expect(host.querySelector('a.llm-iconbtn .cx-iconbtn__count')?.textContent).toBe('1')
  })

  it('hides bell count when unread is 0, pops toast on new notifications, and supports dark/light themes', async () => {
    const items: NotifRecord[] = []
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 0, currency: 'INR' })
      if (url.includes('/api/v1/health')) return jsonResponse(200, { status: 'healthy' })
      if (url.includes('/api/notifications/unread-count')) {
        return jsonResponse(200, { unread_count: items.filter((i) => !i.is_read).length })
      }
      if (url.includes('/api/notifications')) {
        return jsonResponse(200, {
          items,
          total: items.length,
          unread_count: items.filter((i) => !i.is_read).length,
        })
      }
      return jsonResponse(404, {})
    })

    await renderPortal('/llm/notifications')
    expect(host.querySelector('a.llm-iconbtn .cx-iconbtn__count')).toBeNull()

    // Simulate a newly created API key triggering a notification update
    items.unshift({
      id: 'n-new-key',
      user_id: 'cust-llm-1',
      title: 'API Key Created',
      message: 'Your new API key was successfully created.',
      notification_type: 'SECURITY_KEY',
      metadata: { portal: 'llm', credential_type: 'llm_api_key', action: 'created' },
      is_read: false,
      created_at: new Date().toISOString(),
    })

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    const toast = host.querySelector('[data-notification-id="n-new-key"]')
    expect(host.querySelectorAll('.cx-toast-viewport')).toHaveLength(1)
    expect(toast).not.toBeNull()
    expect(toast?.textContent).toContain('API Key Created')
    expect(host.querySelector('a.llm-iconbtn .cx-iconbtn__count')?.textContent).toBe('1')

    // Theme switching propagates cleanly to both .llm-app and hosted inbox
    expect(host.querySelector('.llm-app')?.getAttribute('data-llm-theme')).toBe('forest')
    expect(host.querySelector('.llm-models-host')?.getAttribute('data-cx-theme')).toBe('forest')
    const themeBtn = host.querySelector<HTMLButtonElement>('button[aria-label*="Switch to the light theme"]')
    expect(themeBtn).not.toBeNull()
    await act(async () => {
      themeBtn!.click()
    })
    await flush()
    expect(host.querySelector('.llm-app')?.getAttribute('data-llm-theme')).toBe('light')
    expect(host.querySelector('.llm-models-host')?.getAttribute('data-cx-theme')).toBe('light')
  })

  it('isolates seen-notification state per userId when switching users', async () => {
    const itemsA: NotifRecord[] = [
      {
        id: 'shared-check-1',
        user_id: 'user-a',
        title: 'API Key Revoked',
        message: 'Key revoked for A.',
        notification_type: 'SECURITY_KEY',
        is_read: false,
        created_at: new Date().toISOString(),
      },
    ]
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 0, currency: 'INR' })
      if (url.includes('/api/v1/health')) return jsonResponse(200, { status: 'healthy' })
      if (url.includes('/api/notifications/unread-count')) return jsonResponse(200, { unread_count: 1 })
      if (url.includes('/api/notifications')) return jsonResponse(200, { items: itemsA, total: 1, unread_count: 1 })
      return jsonResponse(404, {})
    })

    await renderPortal('/llm')
    expect(sessionStorage.getItem('inferxe_seen_notifications_cust-llm-1_llm')).toContain('shared-check-1')
    expect(sessionStorage.getItem('inferxe_seen_notifications_cust-llm-2_llm')).toBeNull()

    const sess2 = {
      token: 'token-2',
      expiresAt: Date.now() + 3_600_000,
      user: { id: 'cust-llm-2', fullName: 'Bob', email: 'bob@inferxe.test', username: 'bob', role: 'customer' },
    }
    vi.mocked(ensureFreshSession).mockResolvedValue(sess2 as never)
    vi.mocked(getSession).mockReturnValue(sess2 as never)
    await act(async () => {
      window.dispatchEvent(new Event('inferxe_auth_change'))
    })
    await flush()
    expect(sessionStorage.getItem('inferxe_seen_notifications_cust-llm-2_llm')).not.toBeNull()
  })

  it('maps LLM and security notification types cleanly without falling back to deployment failure labels', () => {
    expect(notificationVisual('SECURITY_KEY')).toMatchObject({ label: 'Security & Access', tone: 'neutral' })
    expect(notificationVisual('LLM_INFERENCE_SUCCESS')).toMatchObject({ label: 'Inference completed', tone: 'success' })
    expect(notificationVisual('LLM_INFERENCE_FAILED')).toMatchObject({ label: 'Inference failed', tone: 'warning' })
    expect(notificationVisual('LLM_INFERENCE_TIMEOUT')).toMatchObject({ label: 'Inference timed out', tone: 'warning' })
    expect(notificationVisual('LLM_MODEL_UNAVAILABLE')).toMatchObject({ label: 'Model unavailable', tone: 'warning' })
    expect(notificationVisual('LLM_MODEL_AVAILABLE')).toMatchObject({ label: 'Model available', tone: 'success' })
    expect(notificationVisual('LLM_MODEL_DEPLOYMENT_INITIATED')).toMatchObject({ label: 'Model deployment', tone: 'info' })
    expect(notificationVisual('LLM_MODEL_DEPLOYMENT_READY')).toMatchObject({ label: 'Model ready', tone: 'success' })
    expect(notificationVisual('LLM_MODEL_DEPLOYMENT_FAILED')).toMatchObject({ label: 'Deployment failed', tone: 'warning' })
    expect(notificationVisual('LLM_PROVIDER_UNAVAILABLE')).toMatchObject({ label: 'Provider unavailable', tone: 'warning' })
    expect(notificationVisual('LLM_PROVIDER_RECOVERED')).toMatchObject({ label: 'Provider recovered', tone: 'success' })
    expect(notificationVisual('LLM_PROVIDER_FALLBACK')).toMatchObject({ label: 'Provider fallback', tone: 'info' })
    expect(notificationVisual('LLM_RATE_LIMIT')).toMatchObject({ label: 'Rate limit', tone: 'warning' })
    expect(notificationVisual('LLM_HIGH_LATENCY')).toMatchObject({ label: 'High latency', tone: 'warning' })
  })

  it('strictly separates LLM API key notifications and GPU SSH key notifications across portals and toasts', async () => {
    const apiKeyCreated = {
      id: 'sec-api-1',
      title: 'API Key Created',
      message: 'Your new API key was successfully created.',
      notification_type: 'SECURITY_KEY',
      metadata: { portal: 'llm', credential_type: 'llm_api_key', action: 'created' },
      is_read: false,
      created_at: new Date().toISOString(),
    }
    const apiKeyLegacy = {
      id: 'sec-api-legacy',
      title: 'API Key Revoked',
      message: 'API key "Prod" was permanently revoked.',
      notification_type: 'SECURITY_KEY',
      metadata: { key_id: 'k1', key_prefix: 'inf_live_abc' },
      is_read: false,
      created_at: new Date().toISOString(),
    }
    const sshKeyAdded = {
      id: 'sec-ssh-1',
      title: 'SSH Key Added',
      message: 'SSH public key "Laptop" was registered.',
      notification_type: 'SECURITY_KEY',
      metadata: { portal: 'gpu', credential_type: 'ssh_key', ssh_key_id: 's1' },
      is_read: false,
      created_at: new Date().toISOString(),
    }
    const genericSecurity = {
      id: 'sec-generic',
      title: 'Security Notice',
      message: 'Legacy account alert.',
      notification_type: 'SECURITY_KEY',
      metadata: {},
      is_read: false,
      created_at: new Date().toISOString(),
    }

    // No SECURITY_KEY item appears in both portals
    expect(isNotificationVisibleInPortal(apiKeyCreated, 'llm')).toBe(true)
    expect(isNotificationVisibleInPortal(apiKeyCreated, 'gpu')).toBe(false)
    expect(isNotificationVisibleInPortal(apiKeyLegacy, 'llm')).toBe(true)
    expect(isNotificationVisibleInPortal(apiKeyLegacy, 'gpu')).toBe(false)
    expect(isNotificationVisibleInPortal(sshKeyAdded, 'gpu')).toBe(true)
    expect(isNotificationVisibleInPortal(sshKeyAdded, 'llm')).toBe(false)
    expect(isNotificationVisibleInPortal(genericSecurity, 'llm')).toBe(false)
    expect(isNotificationVisibleInPortal(genericSecurity, 'gpu')).toBe(true)

    // Defensive client guard drops misclassified rows even from fetchNotifications + GPU toast viewport
    let callNum = 0
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/notifications')) {
        callNum += 1
        if (callNum === 1) {
          return jsonResponse(200, { items: [], total: 0, unread_count: 0 })
        }
        return jsonResponse(200, {
          items: [apiKeyCreated, apiKeyLegacy, sshKeyAdded],
          total: 3,
          unread_count: 3,
        })
      }
      return jsonResponse(404, {})
    })

    host = document.createElement('div')
    document.body.appendChild(host)
    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="cust-gpu-iso" portal="gpu" />)
    })
    await flush()

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    // Only SSH Key toast renders in GPU Portal; API Key toasts are suppressed
    expect(host.querySelector('[data-notification-id="sec-ssh-1"]')).not.toBeNull()
    expect(host.querySelector('[data-notification-id="sec-api-1"]')).toBeNull()
    expect(host.querySelector('[data-notification-id="sec-api-legacy"]')).toBeNull()

    // Verify direct fetchNotifications client guard scopes properly
    const gpuPage = await fetchNotifications({ portal: 'gpu' })
    expect(gpuPage.items.map((i) => i.id)).toEqual(['sec-ssh-1'])
    const llmPage = await fetchNotifications({ portal: 'llm' })
    expect(llmPage.items.map((i) => i.id)).toEqual(['sec-api-1', 'sec-api-legacy'])
  })
})
