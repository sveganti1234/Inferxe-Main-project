/**
 * Customer Toast Notification Hook
 * =================================
 * Observes customer notifications from the notification service and manages real-time
 * bottom-right toast popups for newly arrived notifications.
 *
 * Guarantees:
 * - Shows toasts only for NEW notifications arriving after initial page load / refresh.
 * - Deduplicates: never fires duplicate toasts for the same notification ID.
 * - Auto-dismisses each toast after 5 seconds with manual close option.
 * - Isolated per authenticated customer ID.
 * - Zero impact on existing notification bell, unread count badge, or history list.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { formatDateTime, formatRelativeTime } from '../data/selectors'
import { fetchNotifications } from '../data/serviceClients'
import type { NotificationItem, NotificationPortal } from '../data/types'
import { notificationVisual } from './notificationVisuals'

export interface CustomerToastItem {
  id: string
  title: string
  message: string
  tone: 'success' | 'warning' | 'info' | 'neutral'
  icon: ReactNode
  createdAt: number
  createdAtIso?: string
  createdAtLabel: string
  createdAtTitle: string
}

const TOAST_DURATION_MS = 5000
const POLL_INTERVAL_MS = 6000
const MAX_VISIBLE_TOASTS = 4

function getSessionSeenKey(userId: string, portal?: NotificationPortal): string {
  const safeId = userId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const suffix = portal === 'gpu' || portal === 'llm' ? `_${portal}` : ''
  return `inferxe_seen_notifications_${safeId}${suffix}`
}

function loadSeenIdsFromSession(userId?: string | null, portal?: NotificationPortal): Set<string> {
  if (typeof window === 'undefined' || !userId) return new Set()
  try {
    const raw = sessionStorage.getItem(getSessionSeenKey(userId, portal))
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) return new Set(arr)
    }
  } catch {
    // sessionStorage unavailable
  }
  return new Set()
}

function saveSeenIdsToSession(userId: string | null | undefined, set: Set<string>, portal?: NotificationPortal): void {
  if (typeof window === 'undefined' || !userId) return
  try {
    const arr = Array.from(set).slice(-200) // keep last 200 IDs
    sessionStorage.setItem(getSessionSeenKey(userId, portal), JSON.stringify(arr))
  } catch {
    // storage failed
  }
}

function resolveToastTone(
  item: NotificationItem,
  baseTone: 'success' | 'warning' | 'info' | 'neutral',
): 'success' | 'warning' | 'info' | 'neutral' {
  const nType = (item.notification_type ?? '').toUpperCase()
  const titleLower = (item.title ?? '').toLowerCase()
  if (nType.includes('DEPLOY') || nType.includes('GPU')) {
    if (titleLower.includes('fail') || titleLower.includes('timed out') || titleLower.includes('timeout')) {
      return 'warning'
    }
    if (titleLower.includes('running') || titleLower.includes('ready') || titleLower.includes('resumed')) {
      return 'success'
    }
  }
  if (
    nType === 'PAYMENT_SUCCESS' ||
    nType === 'WALLET_ADMIN_CREDIT' ||
    nType === 'WALLET_RECHARGE_SUCCESS' ||
    nType === 'WALLET_REFUND' ||
    nType === 'LLM_INFERENCE_SUCCESS' ||
    nType === 'LLM_MODEL_AVAILABLE' ||
    nType === 'LLM_MODEL_DEPLOYMENT_READY' ||
    nType === 'LLM_PROVIDER_RECOVERED'
  ) {
    return 'success'
  }
  if (
    nType.includes('FAIL') ||
    nType.includes('DECLIN') ||
    nType.includes('EXHAUST') ||
    nType.includes('TIMEOUT') ||
    nType.includes('UNAVAILABLE') ||
    nType.includes('EXCEED') ||
    nType === 'LOW_WALLET_BALANCE' ||
    nType === 'LLM_INSUFFICIENT_BALANCE' ||
    nType === 'LLM_RATE_LIMIT' ||
    nType === 'LLM_HIGH_LATENCY'
  ) {
    return 'warning'
  }
  return baseTone
}

export function useCustomerNotificationToasts(userId?: string | null, portal?: NotificationPortal) {
  const [toasts, setToasts] = useState<CustomerToastItem[]>([])
  const seenIdsRef = useRef<Set<string>>(loadSeenIdsFromSession(userId, portal))
  const initializedRef = useRef<boolean>(false)
  const isFetchingRef = useRef<boolean>(false)
  const pendingRecheckRef = useRef<boolean>(false)
  const lastUnreadCountRef = useRef<number | null>(null)
  const timersRef = useRef<Map<string, number>>(new Map())

  // Dismiss a toast by ID
  const dismissToast = useCallback((id: string) => {
    const timer = timersRef.current.get(id)
    if (timer) {
      window.clearTimeout(timer)
      timersRef.current.delete(id)
    }
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  // Add a new toast and schedule its 5-second auto-dismiss
  const addToast = useCallback((item: NotificationItem) => {
    const id = item.id
    if (!id || seenIdsRef.current.has(id)) return

    seenIdsRef.current.add(id)
    saveSeenIdsToSession(userId, seenIdsRef.current, portal)

    const visual = notificationVisual(item.notification_type)
    const title = item.title?.trim() || visual.label || 'Notification'
    const message = (item.detail || item.message || '').trim()
    const tone = resolveToastTone(item, visual.tone)
    const createdAtLabel = item.created_at ? (formatRelativeTime(item.created_at) || 'Just now') : 'Just now'
    const createdAtTitle = item.created_at ? formatDateTime(item.created_at) : ''

    const newToast: CustomerToastItem = {
      id,
      title,
      message,
      tone,
      icon: visual.icon,
      createdAt: Date.now(),
      createdAtIso: item.created_at ?? undefined,
      createdAtLabel,
      createdAtTitle,
    }

    setToasts((prev) => {
      const filtered = prev.filter((t) => t.id !== id)
      return [newToast, ...filtered].slice(0, MAX_VISIBLE_TOASTS)
    })

    // Auto-dismiss after 5 seconds
    const timer = window.setTimeout(() => {
      dismissToast(id)
    }, TOAST_DURATION_MS)
    timersRef.current.set(id, timer)
  }, [dismissToast, portal, userId])

  // Sync notifications from backend
  const checkNewNotifications = useCallback(async () => {
    if (!userId) return
    if (isFetchingRef.current) {
      pendingRecheckRef.current = true
      return
    }
    isFetchingRef.current = true

    try {
      const page = await fetchNotifications({ limit: 15, portal })
      const items = page.items || []
      let hasNew = false

      if (!initializedRef.current) {
        // Initial sync on mount/refresh: mark all existing notifications as seen
        items.forEach((item) => {
          if (item.id) seenIdsRef.current.add(item.id)
        })
        saveSeenIdsToSession(userId, seenIdsRef.current, portal)
        initializedRef.current = true
      } else {
        // Subsequent sync: trigger toasts chronologically (oldest new first so newest ends up on top)
        const newItems = items.filter((item) => item.id && !seenIdsRef.current.has(item.id))
        if (newItems.length > 0) {
          hasNew = true
          for (const item of [...newItems].reverse()) {
            addToast(item)
          }
        }
      }

      if (hasNew || lastUnreadCountRef.current !== page.unread_count) {
        lastUnreadCountRef.current = page.unread_count
        window.dispatchEvent(
          new CustomEvent('inferxe_notifications_synced', {
            detail: { unreadCount: page.unread_count, hasNew, portal },
          }),
        )
      }
    } catch {
      // Background check failed; fail silently without interrupting UX
    } finally {
      isFetchingRef.current = false
      if (pendingRecheckRef.current) {
        pendingRecheckRef.current = false
        void checkNewNotifications()
      }
    }
  }, [addToast, portal, userId])

  // Reset when user identity or portal scope changes
  useEffect(() => {
    seenIdsRef.current = loadSeenIdsFromSession(userId, portal)
    initializedRef.current = false
    pendingRecheckRef.current = false
    lastUnreadCountRef.current = null
    setToasts([])
    timersRef.current.forEach((t) => window.clearTimeout(t))
    timersRef.current.clear()

    if (!userId) return
    // Trigger initial sync once the customer's profile.user_id is known
    void checkNewNotifications()
  }, [portal, userId, checkNewNotifications])

  // Listen to platform notifications change event and focus
  useEffect(() => {
    if (!userId) return
    const handleEvent = () => {
      void checkNewNotifications()
    }

    window.addEventListener('inferxe_notifications_change', handleEvent)
    window.addEventListener('focus', handleEvent)

    // Periodic poll
    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void checkNewNotifications()
    }, POLL_INTERVAL_MS)

    return () => {
      window.removeEventListener('inferxe_notifications_change', handleEvent)
      window.removeEventListener('focus', handleEvent)
      window.clearInterval(interval)
    }
  }, [checkNewNotifications])

  // Cleanup all timers on unmount
  useEffect(() => {
    const timers = timersRef.current
    return () => {
      timers.forEach((t) => window.clearTimeout(t))
      timers.clear()
    }
  }, [])

  return {
    toasts,
    dismissToast,
  }
}
