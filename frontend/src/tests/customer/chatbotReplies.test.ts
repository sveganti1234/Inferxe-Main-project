import { describe, it, expect, vi, afterEach } from 'vitest'
import * as authStore from '../../lib/authStore'
import {
  clearScopeMessages,
  getInitialMessagesForScope,
  getQuickPromptsForScope,
  loadScopeMessages,
  resolveChatScope,
  saveScopeMessages,
} from '../../lib/chatStore'
import { VERIFIED_GREETING } from '../../lib/verifiedChat'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

// The widget's hardcoded keyword answers (getBotReply) were removed: every message now goes to the backend, so
// answers, refusals and role-based replies (guest / customer / admin) are tested on the backend
// (backend/rag/tests, test_llm_first_assistant.py) and the widget's routing in widgetBackendOnly.test.tsx.

describe('assistant identity', () => {
  it('uses canonical verified greeting for guest welcome message', () => {
    const guestWelcome = getInitialMessagesForScope('guest')
    expect(guestWelcome[0].text).toBe(VERIFIED_GREETING)
  })
})

describe('Authenticated Customer, Admin, and Guest history isolation', () => {
  it('isolates chat scopes and history across guest, customer, and admin', () => {
    localStorage.clear()
    vi.spyOn(authStore, 'getSession').mockReturnValue(null)
    expect(resolveChatScope('/')).toBe('guest')
    expect(resolveChatScope('/dashboard/app')).toBe('guest')

    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: 'hdr.pl.sig',
      expiresAt: Date.now() + 60_000,
      user: { id: 'cust-1', fullName: 'Cust', email: 'c@example.test', username: 'cust', role: 'customer' },
    })
    expect(resolveChatScope('/dashboard/app')).toBe('customer')
    expect(resolveChatScope('/llm/playground')).toBe('customer')
    expect(resolveChatScope('/')).toBe('guest')

    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: 'hdr.pl.sig',
      expiresAt: Date.now() + 60_000,
      user: { id: 'adm-1', fullName: 'Adm', email: 'a@example.test', username: 'adm', role: 'admin' },
    })
    expect(resolveChatScope('/dashboard')).toBe('admin')
    expect(resolveChatScope('/dashboard/users')).toBe('admin')

    saveScopeMessages('guest', [{ id: 'g1', sender: 'user', text: 'guest secret', time: 'now', timestamp: Date.now() }])
    saveScopeMessages('customer', [{ id: 'c1', sender: 'user', text: 'customer secret', time: 'now', timestamp: Date.now() }])
    saveScopeMessages('admin', [{ id: 'a1', sender: 'user', text: 'admin secret', time: 'now', timestamp: Date.now() }])

    expect(loadScopeMessages('guest').map((m) => m.text)).toContain('guest secret')
    expect(loadScopeMessages('guest').map((m) => m.text)).not.toContain('customer secret')
    expect(loadScopeMessages('customer').map((m) => m.text)).not.toContain('admin secret')
    expect(loadScopeMessages('admin').map((m) => m.text)).toContain('admin secret')

    clearScopeMessages('guest')
    expect(loadScopeMessages('customer').map((m) => m.text)).toContain('customer secret')

    const llmPrompts = getQuickPromptsForScope('customer', '/llm/playground')
    expect(llmPrompts.some((p) => p.toLowerCase().includes('llm'))).toBe(true)
  })
})
