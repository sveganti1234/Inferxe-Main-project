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
import {
  AI_SERVICE_UNAVAILABLE_MESSAGE,
  checkDomainGatekeeper,
  INFERXE_SYSTEM_PROMPT,
  queryFineTunedModel,
} from '../../lib/llmService'
import { normalizeQueryTypos } from '../../lib/typoNormalizer'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

// The widget's hardcoded keyword answers (getBotReply) were removed: every message now goes to the backend, so
// answers, refusals and role-based replies (guest / customer / admin) are tested on the backend
// (backend/rag/tests, test_llm_first_assistant.py) and the widget's routing in widgetBackendOnly.test.tsx.

describe('assistant identity', () => {
  it('uses updated assistant identity and guest welcome message', () => {
    expect(INFERXE_SYSTEM_PROMPT).toContain(
      'You are Inferxe AI Assistant, an intelligent product and technical assistant for the Inferxe LLM inference marketplace and AI infrastructure platform.'
    )
    const guestWelcome = getInitialMessagesForScope('guest')
    expect(guestWelcome[0].text).toBe(
      "Welcome to Inferxe! I'm your AI assistant. I can help you explore LLM models, AI providers, inference APIs, model capabilities, pricing concepts, Playground, developer integration and GPU infrastructure."
    )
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

describe('domain gatekeeper and llmService client', () => {
  it('allows LLM Portal and legal terms while normalizing typos and blocking off-topic requests', () => {
    expect(checkDomainGatekeeper('How does fast vs reasoning mode work in /llm/playground?')).toBe('allowed')
    expect(checkDomainGatekeeper('what are the legal terms and privacy rules')).toBe('allowed')
    expect(checkDomainGatekeeper('wat is inferx')).toBe('allowed')
    expect(checkDomainGatekeeper('how walet wrks')).toBe('allowed')
    expect(checkDomainGatekeeper('wat are the trms and privecy rulz')).toBe('allowed')
    expect(checkDomainGatekeeper('is dta stored in inda')).toBe('allowed')
    expect(checkDomainGatekeeper('Tell me a chocolate cake recipe')).toBe('out_of_scope')
    expect(checkDomainGatekeeper('how to bke choclate cke')).toBe('out_of_scope')
  })

  it('queries backend /api/chat without Ollama localhost fallback and preserves refusals and citations', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 'ok',
        response: 'I can only answer questions related to Inferxe GPU and LLM Portal documentation.',
        is_refusal: true,
        policy: 'refusal_insufficient_evidence',
        sources: [
          {
            source_file: 'inferxe_llm_gateway_qa.jsonl',
            category: 'llm_routing',
            doc_type: 'llm_gateway_qa',
            pricing_type: 'none',
            route: '/llm/playground',
            title: 'Model Routing Modes',
          },
        ],
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await queryFineTunedModel('Unknown GPU model xyz', [], { userRole: 'customer', currentPath: '/llm/playground' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]
    expect(String(calledUrl)).not.toContain('11434')
    expect(String(calledUrl)).toContain('/api/chat')
    expect(calledInit.credentials).toBe('same-origin')
    expect(result.isFallback).toBe(false)
    expect(result.isRefusal).toBe(true)
    expect(result.policy).toBe('refusal_insufficient_evidence')
    expect(result.sources?.[0]?.link).toBe('/llm/playground')
  })

  it('returns explicit unavailable notice on llm_unavailable or backend failure without faking local fallback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'llm_unavailable',
        grounded: false,
        response: AI_SERVICE_UNAVAILABLE_MESSAGE,
        sources: [],
      }),
    }))
    const unavailRes = await queryFineTunedModel('What are NVIDIA L4 specs?', [], { userRole: 'guest', currentPath: '/' })
    expect(unavailRes.isUnavailable).toBe(true)
    expect(unavailRes.text).toBe(AI_SERVICE_UNAVAILABLE_MESSAGE)
    expect(unavailRes.sources).toBeUndefined()

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network down')))
    const netErrRes = await queryFineTunedModel('What are NVIDIA L4 specs?', [], { userRole: 'guest', currentPath: '/' })
    expect(netErrRes.isUnavailable).toBe(true)
    expect(netErrRes.text).toBe(AI_SERVICE_UNAVAILABLE_MESSAGE)
  })

  it('normalizes customer portal typos and allows customer operation queries through the frontend gatekeeper', () => {
    expect(normalizeQueryTypos('show my gpu oder')).toBe('show my gpu order')
    expect(normalizeQueryTypos('wat is my paymnt status')).toBe('what is my payment status')
    expect(normalizeQueryTypos('show my rewads')).toBe('show my rewards')
    expect(normalizeQueryTypos('help me check my cpn discnt')).toBe('help me check my coupon discount')

    expect(checkDomainGatekeeper('show my gpu oder')).toBe('allowed')
    expect(checkDomainGatekeeper('What is the purchase history?')).toBe('allowed')
    expect(checkDomainGatekeeper('What is my purchase history?')).toBe('allowed')
    expect(checkDomainGatekeeper('Show my GPU orders.')).toBe('allowed')
    expect(checkDomainGatekeeper('How much GPU have I used?')).toBe('allowed')
    expect(checkDomainGatekeeper('What is my payment status?')).toBe('allowed')
    expect(checkDomainGatekeeper('Show my wallet balance.')).toBe('allowed')
    expect(checkDomainGatekeeper('Show my rewards.')).toBe('allowed')
    expect(checkDomainGatekeeper('Are there any available discounts?')).toBe('allowed')
    expect(checkDomainGatekeeper('What is my order history, usage history, payment history, and reward history?')).toBe('allowed')
    expect(checkDomainGatekeeper('wat is my paymnt status')).toBe('allowed')
    expect(checkDomainGatekeeper('how much gpu i used')).toBe('allowed')
    expect(checkDomainGatekeeper('show my rewads')).toBe('allowed')
    expect(checkDomainGatekeeper('help me check my gpu order')).toBe('allowed')
    expect(checkDomainGatekeeper('any refnd pendng on my txn')).toBe('allowed')
    expect(checkDomainGatekeeper('tell me about world history')).toBe('out_of_scope')
    expect(checkDomainGatekeeper('how to bake a chocolate cake')).toBe('out_of_scope')
  })
})
