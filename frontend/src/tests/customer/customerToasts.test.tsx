import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CustomerToastViewport } from '../../features/customer/ui/CustomerToast'
import * as serviceClients from '../../features/customer/data/serviceClients'
import type { NotificationItem } from '../../features/customer/data/types'

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  vi.restoreAllMocks()
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  sessionStorage.clear()
  vi.useRealTimers()
})

function makeNotification(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: `notif_${Math.random().toString(36).slice(2, 9)}`,
    title: 'Notification Title',
    detail: 'Notification detail description',
    message: 'Notification detail description',
    notification_type: 'SECURITY_KEY',
    is_read: false,
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

async function flush(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

describe('Customer Portal Real-Time Notification Toasts', () => {
  it('does not display toasts for pre-existing notifications on initial load/refresh', async () => {
    const existing = [
      makeNotification({ id: 'old-1', title: 'Old Key Created' }),
      makeNotification({ id: 'old-2', title: 'Old Topup' }),
    ]

    vi.spyOn(serviceClients, 'fetchNotifications').mockResolvedValue({
      total: 2,
      unread_count: 2,
      items: existing,
    })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="customer_alice" />)
    })
    await flush()

    // No toast cards should be rendered on initial load
    const toasts = host.querySelectorAll('[data-testid="customer-toast"]')
    expect(toasts.length).toBe(0)
  })

  it('displays a toast popup when a new notification arrives', async () => {
    const initialItems = [makeNotification({ id: 'init-1', title: 'Initial' })]
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')

    // Initial sync
    fetchSpy.mockResolvedValueOnce({
      total: 1,
      unread_count: 1,
      items: initialItems,
    })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="customer_alice" />)
    })
    await flush()
    expect(host.querySelectorAll('[data-testid="customer-toast"]').length).toBe(0)

    // Now a new notification arrives (e.g. API key created)
    const newNotif = makeNotification({
      id: 'new-key-1',
      title: 'API Key Created',
      detail: 'A new API key "Bot Key" was successfully generated.',
      notification_type: 'SECURITY_KEY',
    })

    fetchSpy.mockResolvedValueOnce({
      total: 2,
      unread_count: 2,
      items: [newNotif, ...initialItems],
    })

    // Announce notification change
    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    // Exactly 1 new toast rendered
    const toasts = host.querySelectorAll('[data-testid="customer-toast"]')
    expect(toasts.length).toBe(1)
    expect(toasts[0]?.getAttribute('data-notification-id')).toBe('new-key-1')
    expect(toasts[0]?.textContent).toContain('API Key Created')
    expect(toasts[0]?.textContent).toContain('A new API key "Bot Key"')
  })

  it('supports various notification types with correct tone styling', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')

    fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="customer_alice" />)
    })
    await flush()

    // New warning notification (GPU deployment failed)
    const failedNotif = makeNotification({
      id: 'deploy-fail-1',
      title: 'GPU Deployment Failed',
      detail: 'Insufficient compute resources in region.',
      notification_type: 'GPU_DEPLOYMENT_FAILED',
    })

    fetchSpy.mockResolvedValueOnce({
      total: 1,
      unread_count: 1,
      items: [failedNotif],
    })

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    const toast = host.querySelector('[data-testid="customer-toast"]')
    expect(toast).toBeTruthy()
    expect(toast?.classList.contains('cx-toast--warning')).toBe(true)
    expect(toast?.textContent).toContain('GPU Deployment Failed')
  })

  it('manually dismisses toast when close button is clicked', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')

    fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="customer_alice" />)
    })
    await flush()

    const notif = makeNotification({ id: 'dismiss-me', title: 'Recharge Complete' })
    fetchSpy.mockResolvedValueOnce({ total: 1, unread_count: 1, items: [notif] })

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    expect(host.querySelectorAll('[data-testid="customer-toast"]').length).toBe(1)

    // Click close button
    const closeBtn = host.querySelector<HTMLButtonElement>('.cx-toast__close')
    expect(closeBtn).toBeTruthy()
    await act(async () => {
      closeBtn?.click()
    })
    await flush()

    expect(host.querySelectorAll('[data-testid="customer-toast"]').length).toBe(0)
  })

  it('prevents duplicate toasts when notification change event fires multiple times', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')

    fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="customer_alice" />)
    })
    await flush()

    const notif = makeNotification({ id: 'single-toast-id', title: 'Top-Up ₹1,000' })
    fetchSpy.mockResolvedValue({ total: 1, unread_count: 1, items: [notif] })

    // Fire event 3 times rapidly
    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
      window.dispatchEvent(new Event('inferxe_notifications_change'))
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    // Exactly 1 toast, never duplicates
    const toasts = host.querySelectorAll('[data-testid="customer-toast"]')
    expect(toasts.length).toBe(1)
  })

  it('isolates seen notification state per customer userId', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')
    fetchSpy.mockResolvedValue({ total: 0, unread_count: 0, items: [] })

    // Render for Alice
    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="alice@example.com" />)
    })
    await flush()

    // Check Alice session key in sessionStorage
    expect(sessionStorage.getItem('inferxe_seen_notifications_alice_example_com')).toBeTruthy()
    expect(sessionStorage.getItem('inferxe_seen_notifications_bob_example_com')).toBeNull()

    // Switch to Bob
    await act(async () => {
      root?.render(<CustomerToastViewport userId="bob@example.com" />)
    })
    await flush()

    expect(sessionStorage.getItem('inferxe_seen_notifications_bob_example_com')).toBeTruthy()
  })

  it('does not fetch or store seen state before userId resolves, preventing cross-customer leaks', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications').mockResolvedValue({
      total: 0,
      unread_count: 0,
      items: [],
    })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId={null} />)
    })
    await flush()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('inferxe_seen_notifications_default_customer')).toBeNull()
  })

  it('renders GPU deployment lifecycle notifications with backend title, message, timestamp, tone, and syncs unread count', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')
    const syncedEvents: Array<{ unreadCount?: number; hasNew?: boolean }> = []
    const onSynced = (e: Event) => {
      syncedEvents.push((e as CustomEvent<{ unreadCount?: number; hasNew?: boolean }>).detail)
    }
    window.addEventListener('inferxe_notifications_synced', onSynced)

    try {
      fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })

      await act(async () => {
        root = createRoot(host)
        root.render(<CustomerToastViewport userId="cust-sub-alice" />)
      })
      await flush()

      const lifecycleNotifs: NotificationItem[] = [
        makeNotification({
          id: 'gpu-init-1',
          title: 'GPU Deployment Initiated',
          detail: 'Deployment "Train-A" (NVIDIA H100) has been initiated and is provisioning.',
          message: 'Deployment "Train-A" (NVIDIA H100) has been initiated and is provisioning.',
          notification_type: 'GPU_DEPLOYMENT',
        }),
        makeNotification({
          id: 'gpu-run-1',
          title: 'GPU Deployment Running',
          detail: 'Deployment "Train-A" (NVIDIA H100) is now running and ready.',
          message: 'Deployment "Train-A" (NVIDIA H100) is now running and ready.',
          notification_type: 'GPU_DEPLOYMENT',
        }),
        makeNotification({
          id: 'gpu-timeout-1',
          title: 'GPU Deployment Timed Out',
          detail: 'Deployment "Train-A" timed out.',
          message: 'Deployment "Train-A" timed out.',
          notification_type: 'GPU_DEPLOYMENT_FAILED',
        }),
        makeNotification({
          id: 'gpu-stop-1',
          title: 'GPU Deployment Stopped',
          detail: 'Deployment "Train-A" has been stopped.',
          message: 'Deployment "Train-A" has been stopped.',
          notification_type: 'GPU_DEPLOYMENT',
        }),
      ]

      fetchSpy.mockResolvedValueOnce({
        total: 4,
        unread_count: 4,
        items: lifecycleNotifs,
      })

      await act(async () => {
        window.dispatchEvent(new Event('inferxe_notifications_change'))
      })
      await flush()

      const rendered = host.querySelectorAll('[data-testid="customer-toast"]')
      expect(rendered.length).toBe(4)

      const runToast = host.querySelector('[data-notification-id="gpu-run-1"]')
      expect(runToast?.classList.contains('cx-toast--success')).toBe(true)
      expect(runToast?.textContent).toContain('GPU Deployment Running')
      expect(runToast?.textContent).toContain('is now running and ready')
      expect(runToast?.querySelector('[data-testid="customer-toast-time"]')?.textContent?.trim().length).toBeGreaterThan(0)

      const timeoutToast = host.querySelector('[data-notification-id="gpu-timeout-1"]')
      expect(timeoutToast?.classList.contains('cx-toast--warning')).toBe(true)

      expect(syncedEvents.some((e) => e.unreadCount === 4 && e.hasNew === true)).toBe(true)
    } finally {
      window.removeEventListener('inferxe_notifications_synced', onSynced)
    }
  })

  it('auto-dismisses toasts after 5 seconds', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')
    fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })

    await act(async () => {
      root = createRoot(host)
      root.render(<CustomerToastViewport userId="cust-sub-timer" />)
      await Promise.resolve()
    })

    const resumed = makeNotification({
      id: 'gpu-resume-1',
      title: 'GPU Deployment Resumed',
      detail: 'Deployment "Train-A" is resuming.',
      message: 'Deployment "Train-A" is resuming.',
      notification_type: 'GPU_DEPLOYMENT',
    })
    fetchSpy.mockResolvedValueOnce({ total: 1, unread_count: 1, items: [resumed] })

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
      await Promise.resolve()
    })

    expect(host.querySelectorAll('[data-testid="customer-toast"]').length).toBe(1)

    await act(async () => {
      vi.advanceTimersByTime(5100)
      await Promise.resolve()
    })

    expect(host.querySelectorAll('[data-testid="customer-toast"]').length).toBe(0)
  })

  it('renders payment, admin credit, exhausted wallet, and refund notifications with distinct tones and unread sync', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')
    const syncedEvents: Array<{ unreadCount?: number; hasNew?: boolean }> = []
    const onSynced = (e: Event) => {
      syncedEvents.push((e as CustomEvent<{ unreadCount?: number; hasNew?: boolean }>).detail)
    }
    window.addEventListener('inferxe_notifications_synced', onSynced)

    try {
      fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })
      await act(async () => {
        root = createRoot(host)
        root.render(<CustomerToastViewport userId="cust-wallet-pay" />)
      })
      await flush()

      const items: NotificationItem[] = [
        makeNotification({
          id: 'pay-ok-1',
          title: 'Payment Successful',
          detail: 'Payment of ₹1,500.00 succeeded via Paytm (Order IXW123, Gateway TXN PTM-1).',
          message: 'Payment of ₹1,500.00 succeeded via Paytm (Order IXW123, Gateway TXN PTM-1).',
          notification_type: 'PAYMENT_SUCCESS',
        }),
        makeNotification({
          id: 'wal-exhaust-1',
          title: 'Wallet Balance Exhausted',
          detail: 'Your wallet balance has reached ₹0.00.',
          message: 'Your wallet balance has reached ₹0.00.',
          notification_type: 'WALLET_EXHAUSTED',
        }),
        makeNotification({
          id: 'wal-admin-1',
          title: 'Wallet Credited by Admin',
          detail: '₹500.00 was credited to your wallet by an administrator. Transaction ID: tx-adm. Updated balance: ₹500.00.',
          message: '₹500.00 was credited to your wallet by an administrator. Transaction ID: tx-adm. Updated balance: ₹500.00.',
          notification_type: 'WALLET_ADMIN_CREDIT',
        }),
        makeNotification({
          id: 'pay-declined-1',
          title: 'Payment Declined',
          detail: 'Payment of ₹300.00 for order IXW999 was declined. No funds were added.',
          message: 'Payment of ₹300.00 for order IXW999 was declined. No funds were added.',
          notification_type: 'PAYMENT_DECLINED',
        }),
      ]

      fetchSpy.mockResolvedValueOnce({ total: 4, unread_count: 4, items })
      await act(async () => {
        window.dispatchEvent(new Event('inferxe_notifications_change'))
      })
      await flush()

      expect(host.querySelectorAll('[data-testid="customer-toast"]').length).toBe(4)
      expect(host.querySelector('[data-notification-id="pay-ok-1"]')?.classList.contains('cx-toast--success')).toBe(true)
      expect(host.querySelector('[data-notification-id="wal-admin-1"]')?.classList.contains('cx-toast--success')).toBe(true)
      expect(host.querySelector('[data-notification-id="wal-exhaust-1"]')?.classList.contains('cx-toast--warning')).toBe(true)
      expect(host.querySelector('[data-notification-id="pay-declined-1"]')?.classList.contains('cx-toast--warning')).toBe(true)
      expect(syncedEvents.some((e) => e.unreadCount === 4 && e.hasNew === true)).toBe(true)
    } finally {
      window.removeEventListener('inferxe_notifications_synced', onSynced)
    }
  })

  it('adapts toast container and notification types when switching between Dark (forest) and Light themes', async () => {
    const fetchSpy = vi.spyOn(serviceClients, 'fetchNotifications')
    fetchSpy.mockResolvedValueOnce({ total: 0, unread_count: 0, items: [] })

    const shell = document.createElement('div')
    shell.className = 'cx-app'
    shell.setAttribute('data-cx-theme', 'forest')
    host.appendChild(shell)

    await act(async () => {
      root = createRoot(shell)
      root.render(<CustomerToastViewport userId="cust-theme-switch" />)
    })
    await flush()

    const items: NotificationItem[] = [
      makeNotification({ id: 't-gpu', title: 'GPU Running', notification_type: 'GPU_DEPLOYMENT' }),
      makeNotification({ id: 't-pay', title: 'Payment Initiated', notification_type: 'PAYMENT_INITIATED' }),
      makeNotification({ id: 't-wal', title: 'Wallet Credited by Admin', notification_type: 'WALLET_ADMIN_CREDIT' }),
      makeNotification({ id: 't-sec', title: 'API Key Created', notification_type: 'SECURITY_KEY' }),
    ]
    fetchSpy.mockResolvedValueOnce({ total: 4, unread_count: 4, items })

    await act(async () => {
      window.dispatchEvent(new Event('inferxe_notifications_change'))
    })
    await flush()

    expect(shell.getAttribute('data-cx-theme')).toBe('forest')
    expect(shell.querySelectorAll('[data-testid="customer-toast"]').length).toBe(4)

    await act(async () => {
      shell.setAttribute('data-cx-theme', 'light')
    })

    expect(shell.getAttribute('data-cx-theme')).toBe('light')
    expect(shell.querySelector('[data-notification-id="t-gpu"]')?.classList.contains('cx-toast--success')).toBe(true)
    expect(shell.querySelector('[data-notification-id="t-pay"]')?.classList.contains('cx-toast--info')).toBe(true)
    expect(shell.querySelector('[data-notification-id="t-wal"]')?.classList.contains('cx-toast--success')).toBe(true)
    expect(shell.querySelector('[data-notification-id="t-sec"]')?.classList.contains('cx-toast--neutral')).toBe(true)
  })
})
