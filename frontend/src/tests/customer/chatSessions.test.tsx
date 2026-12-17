/**
 * Conversation session continuity in the widget: lib/chatStore.ts keeps one server session (id + signed token) per
 * chat scope and account, lib/verifiedChat.ts sends it with each message and returns the server's, and
 * GlobalBotCompanion stores it, sends it back, and drops it on reset, sign-out, account switch and expiry.
 * The server's own checks (signature, subject, organization) are tested in
 * backend/notifications/tests/test_chat_sessions.py.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { GlobalBotCompanion } from '../../components/bot/GlobalBotCompanion'
import { signOutCurrentUser } from '../../lib/authStore'
import {
  SCOPE_SESSION_KEYS,
  clearScopeMessages,
  loadScopeSession,
  saveScopeSession,
  type ChatSession,
} from '../../lib/chatStore'
import { askVerifiedAssistant, type FetchLike } from '../../lib/verifiedChat'

const DAY = 24 * 60 * 60 * 1000
const guestCtx = { userRole: 'guest', currentPath: '/' }
const session = (over: Partial<ChatSession> = {}): ChatSession =>
  ({ sessionId: 'sess_' + 'a'.repeat(32), token: 'tok.sig', expiresAt: Date.now() + DAY, owner: 'guest', ...over })

function reply(body: Record<string, unknown>) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('chatStore sessions', () => {
  it('keeps one session per scope and account', () => {
    saveScopeSession('guest', session())
    saveScopeSession('customer', session({ sessionId: 'sess_' + 'b'.repeat(32), owner: 'user-1' }))
    expect(loadScopeSession('guest', 'guest')?.sessionId).toBe('sess_' + 'a'.repeat(32))
    expect(loadScopeSession('customer', 'user-1')?.sessionId).toBe('sess_' + 'b'.repeat(32))
  })

  it('drops a session that belongs to another account (account switch)', () => {
    saveScopeSession('customer', session({ owner: 'user-1' }))
    expect(loadScopeSession('customer', 'user-2')).toBeNull()
    expect(localStorage.getItem(SCOPE_SESSION_KEYS.customer)).toBeNull()
  })

  it('drops an expired or malformed session', () => {
    saveScopeSession('guest', session({ expiresAt: Date.now() - 1 }))
    expect(loadScopeSession('guest', 'guest')).toBeNull()
    localStorage.setItem(SCOPE_SESSION_KEYS.guest, '{"sessionId": 5}')
    expect(loadScopeSession('guest', 'guest')).toBeNull()
    localStorage.setItem(SCOPE_SESSION_KEYS.guest, 'not json')
    expect(loadScopeSession('guest', 'guest')).toBeNull()
  })

  it('reset clears the scope session with its messages, and only that scope', () => {
    saveScopeSession('guest', session())
    saveScopeSession('customer', session({ owner: 'user-1' }))
    clearScopeMessages('guest')
    expect(loadScopeSession('guest', 'guest')).toBeNull()
    expect(loadScopeSession('customer', 'user-1')).not.toBeNull()
  })

  it('sign-out clears every scope session', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as Response)
    for (const scope of ['guest', 'customer', 'admin'] as const) saveScopeSession(scope, session({ owner: 'user-1' }))
    await signOutCurrentUser()
    for (const key of Object.values(SCOPE_SESSION_KEYS)) expect(localStorage.getItem(key)).toBeNull()
  })
})

describe('verifiedChat session fields', () => {
  it('sends the session and returns the server session', async () => {
    const fetchImpl = vi.fn<FetchLike>(() => reply({ response: 'ok', status: 'grounded_extract',
      session_id: 'sess_' + 'c'.repeat(32), session_token: 'new.tok', session_expires_at: 2_000_000_000 }))
    const result = await askVerifiedAssistant('What is the L4?', [], guestCtx,
      { fetchImpl, session: { sessionId: 'sess_' + 'a'.repeat(32), token: 'tok.sig' } })
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body)
    expect(body.session_id).toBe('sess_' + 'a'.repeat(32))
    expect(body.session_token).toBe('tok.sig')
    expect(result.session).toEqual({ sessionId: 'sess_' + 'c'.repeat(32), token: 'new.tok', expiresAt: 2_000_000_000_000 })
  })

  it('sends no session fields without a session, and returns none when the server issues none', async () => {
    const fetchImpl = vi.fn<FetchLike>(() => reply({ response: 'ok', session_id: 'sess_x', session_token: null }))
    const result = await askVerifiedAssistant('What is the L4?', [], guestCtx, { fetchImpl })
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body)
    expect('session_id' in body || 'session_token' in body).toBe(false)
    expect(result.session).toBeUndefined()
  })
})

describe('widget', () => {
  let root: Root | null = null
  let host: HTMLDivElement
  const bodies: Record<string, unknown>[] = []
  let issued = 0

  beforeEach(() => {
    bodies.length = 0
    issued = 0
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }))
    Element.prototype.scrollIntoView = vi.fn()
    // a server that continues a session when its id + token come back, and otherwise issues a new one
    vi.mocked(globalThis.fetch).mockImplementation((async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body)
      bodies.push(body)
      const sid = body.session_token === `tok-${body.session_id}` ? body.session_id : `sess_${String(++issued).padStart(32, '0')}`
      return { ok: true, status: 200, json: async () => ({ response: `answer ${bodies.length}`, status: 'grounded_extract',
        session_id: sid, session_token: `tok-${sid}`, session_expires_at: Math.floor((Date.now() + DAY) / 1000) }) }
    }) as unknown as typeof fetch)
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    act(() => root?.unmount())
    root = null
    host.remove()
  })

  async function open() {
    root = createRoot(host)
    await act(async () => root!.render(<MemoryRouter initialEntries={['/']}><GlobalBotCompanion /></MemoryRouter>))
    await act(async () => (host.querySelector('[aria-label="Chat with Inferxe AI"]') as HTMLElement).click())
  }

  async function say(text: string) {
    const input = host.querySelector('[aria-label="Message the Inferxe assistant"]') as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const before = bodies.length
    await act(async () => (host.querySelector('[aria-label="Send prompt"]') as HTMLElement).click())
    for (let i = 0; i < 40 && (bodies.length === before || host.textContent?.includes('typing')); i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 25)) })
    }
    await act(async () => { await new Promise((r) => setTimeout(r, 25)) })
  }

  it('keeps one session across messages and starts a new one after reset', async () => {
    await open()
    await say('What is the L4?')
    await say('And the L40S?')
    await say('Compare them')
    expect(bodies[0].session_id).toBeUndefined()
    expect(bodies[1].session_id).toBe(bodies[2].session_id)
    expect(bodies[1].session_token).toBe(`tok-${bodies[1].session_id}`)
    const kept = loadScopeSession('guest', 'guest')!
    expect(kept.sessionId).toBe(bodies[1].session_id)

    await act(async () => (host.querySelector('[aria-label="Restart conversation"]') as HTMLElement).click())
    expect(loadScopeSession('guest', 'guest')).toBeNull()
    await say('What is the H100?')
    expect(bodies[3].session_id).toBeUndefined()                       // reset: nothing sent
    expect(loadScopeSession('guest', 'guest')!.sessionId).not.toBe(kept.sessionId)
  })

  it("never sends another account's stored session", async () => {
    saveScopeSession('guest', session({ owner: 'user-1' }))
    await open()
    await say('What is the L4?')
    expect(bodies[0].session_id).toBeUndefined()
  })

  it('replaces the stored session when the server starts a new one (expiry, organization change)', async () => {
    saveScopeSession('guest', session({ token: 'stale' }))
    await open()
    await say('What is the L4?')
    expect(bodies[0].session_id).toBe('sess_' + 'a'.repeat(32))      // sent ...
    expect(loadScopeSession('guest', 'guest')!.sessionId).toBe('sess_' + '0'.repeat(31) + '1')  // ... replaced
  })
})
