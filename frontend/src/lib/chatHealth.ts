/**
 * chatHealth.ts
 * =============
 * Live chatbot status for the widget header, from the backend's readiness route (GET /api/chat/health: vector store
 * opens, embedding service reachable). Polled only while the chat window is open; faster while offline, so a
 * restarted backend is noticed within seconds. Chat results also report in (a reply proves the backend is up; a
 * connection-level failure proves it is not), and the browser's own online/offline events are honoured.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { RAG_CHAT_ENDPOINT } from './apiConfig'

export type ChatbotStatus = 'connecting' | 'online' | 'offline'

export const CHAT_HEALTH_ENDPOINT = `${RAG_CHAT_ENDPOINT.replace(/\/+$/, '')}/health`
export const ONLINE_POLL_MS = 30_000
export const OFFLINE_POLL_MS = 5_000 // doubles while offline, up to ONLINE_POLL_MS
const PROBE_TIMEOUT_MS = 5_000

type HealthFetch = (url: string, init: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>

/** 'online' only when the chatbot can answer: the readiness route says "ready". */
export async function probeChatHealth(
  fetchImpl: HealthFetch = fetch as unknown as HealthFetch,
  endpoint = CHAT_HEALTH_ENDPOINT,
): Promise<'online' | 'offline'> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const res = await fetchImpl(endpoint, { signal: controller.signal })
    if (!res.ok) return 'offline'
    const data = (await res.json().catch(() => null)) as { status?: unknown } | null
    return data?.status === 'ready' ? 'online' : 'offline'
  } catch {
    return 'offline'
  } finally {
    clearTimeout(timer)
  }
}

export function useChatbotStatus(active: boolean, fetchImpl?: HealthFetch) {
  const [status, setStatus] = useState<ChatbotStatus>('connecting')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const failures = useRef(0)
  const probeRef = useRef<() => void>(() => {})
  const activeRef = useRef(active)
  activeRef.current = active

  const schedule = useCallback((next: 'online' | 'offline') => {
    if (timer.current) clearTimeout(timer.current)
    failures.current = next === 'online' ? 0 : failures.current + 1
    if (!activeRef.current) return // closed widget: no polling; the next open probes at once
    const delay = next === 'online' ? ONLINE_POLL_MS : Math.min(OFFLINE_POLL_MS * 2 ** (failures.current - 1), ONLINE_POLL_MS)
    timer.current = setTimeout(() => probeRef.current(), delay)
  }, [])

  useEffect(() => {
    if (!active) return
    let cancelled = false
    probeRef.current = async () => {
      const next = await probeChatHealth(fetchImpl)
      if (cancelled) return
      setStatus(next)
      schedule(next)
    }
    probeRef.current()
    const goOffline = () => { setStatus('offline'); schedule('offline') }
    const goOnline = () => { setStatus('connecting'); probeRef.current() }
    window.addEventListener('offline', goOffline)
    window.addEventListener('online', goOnline)
    return () => {
      cancelled = true
      if (timer.current) clearTimeout(timer.current)
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
    }
  }, [active, fetchImpl, schedule])

  /** Evidence from a chat request: a reply means online; a connection-level failure means offline (re-probe soon). */
  const report = useCallback((next: 'online' | 'offline') => {
    setStatus(next)
    schedule(next)
  }, [schedule])

  return { status, report }
}

export const CHATBOT_STATUS_LABEL: Record<ChatbotStatus, string> = {
  connecting: 'Connecting…',
  online: 'Online',
  offline: 'Offline',
}
