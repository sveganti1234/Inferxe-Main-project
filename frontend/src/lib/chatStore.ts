/**
 * chatStore.ts
 * ============
 * Role-isolated, persistent chat storage with automatic 1-day (24-hour) TTL data retention.
 * 
 * Features:
 * 1. Scope Isolation:
 *    - 'guest': Public website visitors & unauthenticated chat.
 *    - 'customer': Customer portal & workspace conversations.
 *    - 'admin': Admin console & cluster telemetry queries.
 * 2. 1-Day TTL: Messages older than 24 hours are automatically pruned.
 * 3. Zero Leakage: Admin data never touches customer/guest storage, and vice versa.
 * 4. Session Resilience: Previous role data is restored when logging back into that role.
 */

import { getSession, getPortalRole, isAdminPortalRole } from './authStore'
import { isLlmPortalPath } from '../features/llm/paths'
import type { SourceReference } from './llmService'

export type ChatScope = 'guest' | 'customer' | 'admin'

export interface ChatMessage {
  id: string
  sender: 'user' | 'bot'
  text: string
  time: string
  timestamp: number // Epoch timestamp in ms for 1-day TTL calculation
  sources?: SourceReference[]
  isError?: boolean
}

// 1 Day Data Retention in milliseconds (24 hours = 86,400,000 ms)
export const CHAT_RETENTION_MS = 24 * 60 * 60 * 1000

export const SCOPE_STORAGE_KEYS: Record<ChatScope, string> = {
  guest: 'inferxe_chat_history_guest_v1',
  customer: 'inferxe_chat_history_customer_v1',
  admin: 'inferxe_chat_history_admin_v1',
}

export const GUEST_QUICK_PROMPTS = [
  'What is an LLM?',
  'How does Inferxe Inference Gateway work?',
  'Compare GPT vs Claude',
  'How do I call the inference API?',
  'Which GPU for 14B model?',
]

export const CUSTOMER_QUICK_PROMPTS = [
  'Which models are supported on Inferxe?',
  'How does the Inference Gateway work?',
  'How does token pricing work?',
  'Difference between LLM inference and GPU rental',
  'Which GPU for 14B model?',
]

export const ADMIN_QUICK_PROMPTS = [
  'how provider analysis works in this web site',
  'give me admin feratures and details',
  'Cluster GPU node telemetry status',
  'User directory and spend quotas',
  'Provider settlement margins',
]

export const LLM_QUICK_PROMPTS = [
  'How does the LLM Portal work?',
  'How does model routing work in /llm/playground?',
  'Which models are available in /llm?',
  'How do I call the inference API?',
  'Are fine-tuning and deployments live in /llm?',
]

function isLlmContextPath(pathname: string): boolean {
  return (
    isLlmPortalPath(pathname) ||
    pathname.startsWith('/llm/models') ||
    pathname.startsWith('/dashboard/app/playground') ||
    pathname.startsWith('/dashboard/app/api-keys') ||
    pathname.startsWith('/dashboard/app/usage') ||
    pathname.startsWith('/docs/inference-api') ||
    pathname.startsWith('/docs/api-keys') ||
    pathname.startsWith('/docs/llm-')
  )
}

export function getQuickPromptsForScope(scope: ChatScope, pathname: string = '/'): string[] {
  switch (scope) {
    case 'admin':
      return ADMIN_QUICK_PROMPTS
    case 'customer':
      return isLlmContextPath(pathname) ? LLM_QUICK_PROMPTS : CUSTOMER_QUICK_PROMPTS
    case 'guest':
    default:
      return isLlmContextPath(pathname) ? LLM_QUICK_PROMPTS : GUEST_QUICK_PROMPTS
  }
}

export function getInitialMessagesForScope(scope: ChatScope): ChatMessage[] {
  const now = Date.now()
  const timeStr = 'Just now'

  switch (scope) {
    case 'admin':
      return [
        {
          id: `welcome-admin-${now}`,
          sender: 'bot',
          text: "Welcome to the Inferxe Administration Console. I can assist you with cluster health, provider analysis, user management, and sovereign node telemetry.",
          time: timeStr,
          timestamp: now,
        },
      ]
    case 'customer':
      return [
        {
          id: `welcome-customer-${now}`,
          sender: 'bot',
          text: "Welcome to Inferxe! I'm your AI assistant. I can help you explore LLM models, AI providers, inference APIs, model capabilities, pricing concepts, Playground, developer integration and GPU infrastructure (note: deployments and live wallet payments are not available yet).",
          time: timeStr,
          timestamp: now,
        },
      ]
    case 'guest':
    default:
      return [
        {
          id: `welcome-guest-${now}`,
          sender: 'bot',
          text: "Welcome to Inferxe! I'm your AI assistant. I can help you explore LLM models, AI providers, inference APIs, model capabilities, pricing concepts, Playground, developer integration and GPU infrastructure.",
          time: timeStr,
          timestamp: now,
        },
      ]
  }
}

/**
 * Determines the active chat scope based on the current URL pathname and authentication session.
 */
export function resolveChatScope(pathname: string): ChatScope {
  const isInsideWorkspace = pathname.startsWith('/dashboard') || isLlmPortalPath(pathname)
  if (!isInsideWorkspace) {
    return 'guest'
  }

  const session = getSession()
  if (!session) {
    return 'guest'
  }

  const portalRole = getPortalRole(session.user?.role)
  // Admin & Superadmin portal routes or admin roles
  if (
    isAdminPortalRole(session.user?.role) ||
    portalRole === 'admin' ||
    pathname === '/dashboard' ||
    pathname.startsWith('/dashboard/provider') ||
    pathname.startsWith('/dashboard/users')
  ) {
    return 'admin'
  }

  return 'customer'
}

/**
 * Loads messages for a specific scope from localStorage, automatically pruning messages older than 1 day.
 */
export function loadScopeMessages(scope: ChatScope): ChatMessage[] {
  try {
    const key = SCOPE_STORAGE_KEYS[scope]
    const raw = localStorage.getItem(key)
    if (!raw) {
      const initial = getInitialMessagesForScope(scope)
      saveScopeMessages(scope, initial)
      return initial
    }

    const parsed = JSON.parse(raw) as ChatMessage[]
    if (!Array.isArray(parsed) || parsed.length === 0) {
      const initial = getInitialMessagesForScope(scope)
      saveScopeMessages(scope, initial)
      return initial
    }

    const now = Date.now()
    // 1-Day TTL Filter: Keep only messages sent within the last 24 hours
    const validMessages = parsed.filter((m) => {
      const msgTime = m.timestamp || now
      return now - msgTime < CHAT_RETENTION_MS
    })

    if (validMessages.length === 0) {
      const initial = getInitialMessagesForScope(scope)
      saveScopeMessages(scope, initial)
      return initial
    }

    // If any expired messages were dropped, update localStorage
    if (validMessages.length !== parsed.length) {
      saveScopeMessages(scope, validMessages)
    }

    return validMessages
  } catch (err) {
    console.error(`Error loading chat messages for scope ${scope}:`, err)
    return getInitialMessagesForScope(scope)
  }
}

/**
 * Saves messages for a specific scope to localStorage, ensuring 1-day TTL enforcement.
 */
export function saveScopeMessages(scope: ChatScope, messages: ChatMessage[]): void {
  try {
    const key = SCOPE_STORAGE_KEYS[scope]
    const now = Date.now()
    const sanitized = messages
      .map((m) => ({
        ...m,
        timestamp: m.timestamp || now,
      }))
      .filter((m) => now - m.timestamp < CHAT_RETENTION_MS)

    localStorage.setItem(key, JSON.stringify(sanitized))
  } catch (err) {
    console.error(`Failed to save chat messages for scope ${scope}:`, err)
  }
}

/**
 * Clears messages for ONLY the given scope, restarting with that scope's welcome message.
 */
export function clearScopeMessages(scope: ChatScope): ChatMessage[] {
  try {
    localStorage.removeItem(SCOPE_STORAGE_KEYS[scope])
  } catch {
    /* ignore */
  }
  clearScopeSession(scope) // a restarted conversation is a new server session
  const fresh = getInitialMessagesForScope(scope)
  saveScopeMessages(scope, fresh)
  return fresh
}

// ── Server conversation session (signed token from /api/chat) ───────────────────────────────────────────────────
// One per scope, next to that scope's messages. The server decides whether a token continues a session (it must
// match the signed-in user and organization); the owner check here only avoids sending a token that cannot match.

export const SCOPE_SESSION_KEYS: Record<ChatScope, string> = {
  guest: 'inferxe_chat_session_guest_v1',
  customer: 'inferxe_chat_session_customer_v1',
  admin: 'inferxe_chat_session_admin_v1',
}

export interface ChatSession {
  sessionId: string
  token: string
  /** Epoch ms; the server's absolute session expiry (one day). */
  expiresAt: number
  /** Signed-in user id, or 'guest': a session never carries over to another account. */
  owner: string
}

export function loadScopeSession(scope: ChatScope, owner: string, now = Date.now()): ChatSession | null {
  try {
    const raw = localStorage.getItem(SCOPE_SESSION_KEYS[scope])
    const s = raw ? (JSON.parse(raw) as Partial<ChatSession>) : null
    if (s && typeof s.sessionId === 'string' && typeof s.token === 'string' && typeof s.expiresAt === 'number'
      && s.owner === owner && s.expiresAt > now) {
      return s as ChatSession
    }
    if (raw) localStorage.removeItem(SCOPE_SESSION_KEYS[scope]) // expired, malformed or someone else's
  } catch {
    /* storage unavailable: no session */
  }
  return null
}

export function saveScopeSession(scope: ChatScope, session: ChatSession): void {
  try {
    localStorage.setItem(SCOPE_SESSION_KEYS[scope], JSON.stringify(session))
  } catch {
    /* storage unavailable: the next message starts a new session */
  }
}

export function clearScopeSession(scope: ChatScope): void {
  try {
    localStorage.removeItem(SCOPE_SESSION_KEYS[scope])
  } catch {
    /* ignore */
  }
}

export function clearAllScopeSessions(): void {
  for (const scope of ['guest', 'customer', 'admin'] as const) {
    clearScopeSession(scope)
  }
}

// Clear server session tokens when authStore removes the session record (e.g. sign-out),
// avoiding coupling authStore to chatStore while keeping logout cleanup guaranteed.
if (typeof window !== 'undefined') {
  window.addEventListener('inferxe_auth_change', () => {
    if (!getSession()) {
      clearAllScopeSessions()
    }
  })
}
