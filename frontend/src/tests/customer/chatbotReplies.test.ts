import { describe, it, expect, vi, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { getBotReply, GlobalBotCompanion } from '../../components/bot/GlobalBotCompanion'
import * as authStore from '../../lib/authStore'
import { resolveChatScope, getQuickPromptsForScope } from '../../lib/chatStore'
import {
  AI_SERVICE_UNAVAILABLE_MESSAGE,
  checkDomainGatekeeper,
  queryFineTunedModel,
} from '../../lib/llmService'
import { normalizeQueryTypos } from '../../lib/typoNormalizer'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Chatbot query responses and intent handling', () => {
  it('accurately answers "how ot rent a gpu" (including typo tolerance)', () => {
    const reply = getBotReply('how ot rent a gpu')
    expect(reply).toContain('How to Rent or Reserve a GPU on Inferxe')
    expect(reply).toContain('/dashboard/app/gpus')
    expect(reply).toContain('GPU marketplace')
    expect(reply).not.toBe('Thanks for asking! I can help with Inferxe GPU sizing, the inference API, pricing estimates and the customer console. What model or workload are you planning?')
  })

  it('accurately answers "how to rent a gpu"', () => {
    const reply = getBotReply('how to rent a gpu')
    expect(reply).toContain('How to Rent or Reserve a GPU on Inferxe')
    expect(reply).toContain('/dashboard/app/gpus')
  })

  it('accurately answers "what gpus are avalible in this web site" (with typo)', () => {
    const reply = getBotReply('what gpus are avalible in this web site')
    expect(reply).toContain('GPUs Available on Inferxe')
    expect(reply).toContain('NVIDIA H100')
    expect(reply).toContain('NVIDIA L40S')
    expect(reply).toContain('NVIDIA L4')
    expect(reply).toContain('RTX 4090')
    expect(reply).toContain('/dashboard/app/gpus')
  })

  it('accurately answers "what are the pricing of gpus"', () => {
    const reply = getBotReply('what are the pricing of gpus')
    expect(reply).toContain('Inferxe GPU Pricing & Planning Rates')
    expect(reply).toContain('NVIDIA L4')
    expect(reply).toContain('NVIDIA L40S')
    expect(reply).toContain('NVIDIA H100')
    expect(reply).toContain('RTX 4090')
    expect(reply).not.toBe('Thanks for asking! I can help with Inferxe GPU sizing, the inference API, pricing estimates and the customer console. What model or workload are you planning?')
  })

  it('answers specific GPU specifications for H100, A100, RTX 4090, L4', () => {
    const h100Reply = getBotReply('h100 specs')
    expect(h100Reply).toContain('NVIDIA H100 SXM5')
    expect(h100Reply).toContain('80 GB HBM3')

    const a100Reply = getBotReply('a100 specs')
    expect(a100Reply).toContain('NVIDIA A100')
    expect(a100Reply).toContain('HBM2')

    const rtxReply = getBotReply('4090 specs')
    expect(rtxReply).toContain('RTX 4090')
    expect(rtxReply).toContain('24 GB GDDR6X')

    const l4Reply = getBotReply('nvidia l4 specs')
    expect(l4Reply).toContain('NVIDIA L4')
    expect(l4Reply).toContain('24 GB')
  })

  it('answers GPU comparison queries', () => {
    const comparisonReply = getBotReply('compare h100 and a100')
    expect(comparisonReply).toContain('NVIDIA H100 vs A100')
    expect(comparisonReply).toContain('3.35 TB/s')
    expect(comparisonReply).toContain('2.0 TB/s')
  })

  it('answers model catalog queries', () => {
    const modelsReply = getBotReply('what models are supported')
    // the models the LLM catalog actually lists, and which of them Inferxe serves
    expect(modelsReply).toContain('Llama 3.1 8B and 70B')
    expect(modelsReply).toContain('Qwen2.5 7B, 14B and 32B')
    expect(modelsReply).toContain('not served yet')
    expect(modelsReply).not.toMatch(/DeepSeek|Gemma|Mixtral|estimator/)
  })

  it('recommends GPU based on model parameter size', () => {
    const recReply = getBotReply('which gpu for 70b')
    expect(recReply).toContain('70B')
    expect(recReply).toContain('H100')
  })

  it('refuses out of scope queries', () => {
    const cakeReply = getBotReply('how to bake a chocolate cake')
    expect(cakeReply).toContain('I can only answer questions related to GPU infrastructure')
  })

  it('answers customer support queries concisely without Q&A wrappers or H100 pricing leaks', () => {
    const reply = getBotReply('how to connect with the customer support', '/')
    expect(reply).toContain('/contact')
    expect(reply).toContain('/dashboard/app/help')
    expect(reply).not.toContain('CUSTOMER INQUIRY')
    expect(reply).not.toContain('Question:')
    expect(reply).not.toContain('Source:')
    expect(reply).not.toContain('H100')
  })

  it('answers LLM Customer Portal queries when visiting /llm routes', () => {
    const playgroundReply = getBotReply('what features are in llm playground', '/llm/playground')
    expect(playgroundReply).toContain('/llm/playground')
    expect(playgroundReply).toContain('POST /api/llm/chat')
    expect(playgroundReply).toContain('Planned')

    const plannedReply = getBotReply('is fine-tuning live on inferxe llm portal', '/llm')
    expect(plannedReply).toContain('Planned')
    expect(plannedReply).toContain('/llm/playground')
  })

  it('recognizes superadmin role alongside admin', () => {
    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: 'tok',
      user: {
        id: 'admin-1',
        email: 'super@inferxe.com',
        fullName: 'Super Admin',
        role: 'superadmin',
      },
    } as ReturnType<typeof authStore.getSession>)

    const adminReply = getBotReply('give me admin features', '/dashboard')
    expect(adminReply).toContain('Inferxe Administration Features')
    expect(adminReply).not.toContain('restricted to Administrator accounts')
  })

  it('routes /llm paths to customer chat scope with LLM quick prompts', () => {
    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: 'tok',
      user: {
        id: 'cust-1',
        email: 'cust@inferxe.com',
        fullName: 'Customer',
        role: 'customer',
      },
    } as ReturnType<typeof authStore.getSession>)
    expect(resolveChatScope('/llm/playground')).toBe('customer')

    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: 'tok',
      user: {
        id: 'admin-1',
        email: 'super@inferxe.com',
        fullName: 'Super Admin',
        role: 'superadmin',
      },
    } as ReturnType<typeof authStore.getSession>)
    expect(resolveChatScope('/dashboard/users')).toBe('admin')

    const llmPrompts = getQuickPromptsForScope('customer', '/llm/playground')
    expect(llmPrompts.some((p) => p.toLowerCase().includes('llm'))).toBe(true)
  })

  it('allows LLM Portal terms in domain gatekeeper while blocking off-topic requests', () => {
    expect(checkDomainGatekeeper('How does fast vs reasoning mode work in /llm/playground?')).toBe('allowed')
    expect(checkDomainGatekeeper('Tell me a chocolate cake recipe')).toBe('out_of_scope')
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
    // Verify queryFineTunedModel preserves backend refusals without falling back to localhost:11434
    expect(result.isRefusal).toBe(true)
    expect(result.policy).toBe('refusal_insufficient_evidence')
    expect(result.sources?.[0]?.link).toBe('/llm/playground')
  })

  it('answers navigation questions about accessing GPUs and LLMs without leaking 14B sizing', () => {
    const reply = getBotReply('how to acces the gpus and llm in this website', '/')
    expect(reply).toContain('/dashboard/app/gpus')
    expect(reply).toContain('/llm')
    expect(reply).toContain('/llm/playground')
    expect(reply).not.toContain('14B')
  })

  it('guides users with legal terms, privacy rules, and proper website usage', () => {
    const termsReply = getBotReply('what are the terms and legal rules of this website', '/')
    expect(termsReply).toContain('/terms')
    expect(termsReply.toLowerCase()).toContain('planning')

    const privacyReply = getBotReply('what is the privacy policy and cookies', '/')
    expect(privacyReply).toContain('/privacy')
    expect(privacyReply).toContain('/contact')

    const guideReply = getBotReply('how to use this website properly', '/')
    expect(guideReply).toContain('/terms')
    expect(guideReply).toContain('/privacy')

    expect(checkDomainGatekeeper('what are the legal terms and privacy rules')).toBe('allowed')
  })

  it('normalizes misspelled domain queries while keeping out-of-scope refusals intact', () => {
    expect(checkDomainGatekeeper('wat is inferx')).toBe('allowed')
    expect(checkDomainGatekeeper('how walet wrks')).toBe('allowed')
    expect(checkDomainGatekeeper('wat are the trms and privecy rulz')).toBe('allowed')
    expect(checkDomainGatekeeper('is dta stored in inda')).toBe('allowed')
    expect(checkDomainGatekeeper('how to bke choclate cke')).toBe('out_of_scope')

    const navTypo = getBotReply('hw to aces gpus and llms', '/')
    expect(navTypo).toContain('/dashboard/app/gpus')
    expect(navTypo).toContain('/llm')

    const privacyTypo = getBotReply('wat are the trms and privecy rulz', '/')
    expect(privacyTypo).toContain('/privacy')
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

  it('hides Sources section in GlobalBotCompanion UI while preserving response, timestamp, error state, and internal source metadata', async () => {
    localStorage.clear()
    sessionStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.spyOn(authStore, 'ensureFreshSession').mockResolvedValue(null)
    vi.spyOn(authStore, 'getSession').mockReturnValue(null)

    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          grounded: true,
          response: 'NVIDIA L4 has 24 GB GDDR6 VRAM.',
          sources: [
            { title: 'NVIDIA L4 Specs', route: '/gpus', source_file: 'dataset_1_nvidia_gpu_hardware_specs.json', category: 'gpu_hardware' },
            { title: 'Provider Docs', source_file: 'https://inferxe.com/docs/runtimes', category: 'unified_api' },
            { title: 'Dataset QA', source_file: 'dataset_5_chatbot_grounding_qa_knowledge_base.jsonl', category: 'hardware_specs' },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'llm_unavailable',
          grounded: false,
          response: AI_SERVICE_UNAVAILABLE_MESSAGE,
          sources: [],
        }),
      })
    vi.stubGlobal('fetch', fetchMock)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/'] }, React.createElement(GlobalBotCompanion)))
    })

    const launcher = container.querySelector('.bot-chat-launcher') as HTMLElement
    expect(launcher).not.toBeNull()
    await act(async () => {
      launcher.click()
    })

    const input = container.querySelector('.bot-chat-input') as HTMLInputElement
    const sendBtn = container.querySelector('.bot-chat-send-btn') as HTMLButtonElement
    const setReactInput = (val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, val)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }

    await act(async () => {
      setReactInput('What are the specifications of NVIDIA L4?')
    })
    await act(async () => {
      sendBtn.click()
    })

    expect(container.textContent).toContain('NVIDIA L4 has 24 GB GDDR6 VRAM.')
    expect(container.querySelector('.bot-chat-msg__time')?.textContent?.trim()).not.toBe('')
    expect(container.textContent).not.toContain('Sources:')
    expect(container.querySelector('.bot-msg-sources')).toBeNull()
    expect(container.querySelectorAll('.bot-msg-source-chip')).toHaveLength(0)
    expect(container.textContent).not.toContain('NVIDIA L4 Specs')
    expect(container.textContent).not.toContain('Provider Docs')
    expect(container.textContent).not.toContain('Dataset QA')

    // Confirm backend source metadata is still preserved internally in chatStore
    const storedRaw = localStorage.getItem('inferxe_chat_history_guest_v1') || '[]'
    const storedMsgs = JSON.parse(storedRaw) as Array<{ sources?: Array<{ title: string }> }>
    expect(storedMsgs.some((m) => Array.isArray(m.sources) && m.sources.length === 3)).toBe(true)

    await act(async () => {
      setReactInput('What is H100 TDP?')
    })
    await act(async () => {
      sendBtn.click()
    })

    expect(container.textContent).toContain(AI_SERVICE_UNAVAILABLE_MESSAGE)
    expect(container.querySelector('.bot-chat-msg--error')).not.toBeNull()

    await act(async () => {
      root.unmount()
    })
    container.remove()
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
    expect(checkDomainGatekeeper('Show my GPU oder.')).toBe('allowed')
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

  it('routes customer payment and order queries from GlobalBotCompanion UI to /api/chat rather than static local intercept', async () => {
    localStorage.clear()
    sessionStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.spyOn(authStore, 'ensureFreshSession').mockResolvedValue({
      token: 'cognito-tok-alice',
      email: 'alice@example.test',
      name: 'Alice',
      role: 'customer',
      userId: 'sub-alice',
      expiresAt: Date.now() + 60_000,
    })
    vi.spyOn(authStore, 'getSession').mockReturnValue({
      token: 'cognito-tok-alice',
      email: 'alice@example.test',
      name: 'Alice',
      role: 'customer',
      userId: 'sub-alice',
      expiresAt: Date.now() + 60_000,
    })

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'success',
        grounded: true,
        response: 'Your wallet balance is INR 4,640.00.',
        sources: [],
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/dashboard/app/billing'] }, React.createElement(GlobalBotCompanion)))
    })

    const launcher = container.querySelector('.bot-chat-launcher') as HTMLElement
    await act(async () => {
      launcher.click()
    })

    const input = container.querySelector('.bot-chat-input') as HTMLInputElement
    const sendBtn = container.querySelector('.bot-chat-send-btn') as HTMLButtonElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, 'wat is my paymnt status')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      sendBtn.click()
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Your wallet balance is INR 4,640.00.')

    await act(async () => {
      root.unmount()
    })
    container.remove()
  })
})
