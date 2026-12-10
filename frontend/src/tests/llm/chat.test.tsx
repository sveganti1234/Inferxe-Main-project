/** LLM portal chat: needs a signed-in session, sends the conversation, and shows the model that answered. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { ensureFreshSession } from '../../lib/authStore'
import { ChatPanel } from '../../features/llm/components/ChatPanel'
import { trimHistory, type ChatMessage } from '../../features/llm/data/chatClient'
import { jsonResponse } from '../customer/fixtures'

vi.mock('../../lib/authStore', () => ({
  ensureFreshSession: vi.fn(),
}))

const mockSession = vi.mocked(ensureFreshSession)
const mockFetch = vi.mocked(globalThis.fetch)
let root: Root | null = null
let host: HTMLDivElement

const ROUTES = { fast: 'org/fast', code: 'org/coder', reasoning: 'org/thinker' }
const SESSION = { token: 'cognito.id.token', expiresAt: Date.now() + 3_600_000, user: { id: 'u1', role: 'customer' } }

async function flush(times = 5) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

async function render(model?: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter>
        <ChatPanel model={model} />
      </MemoryRouter>,
    )
  })
  await flush()
}

async function type(text: string) {
  const input = host.querySelector<HTMLTextAreaElement>('#chat-input')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submit() {
  await act(async () => {
    host.querySelector('form.chat-composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await flush()
}

beforeEach(() => {
  mockFetch.mockReset()
  mockSession.mockReset()
  mockSession.mockResolvedValue(SESSION as never)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('LLM portal chat', () => {
  it('sends the Cognito session token to /api/llm/chat and labels each reply with its model', async () => {
    const bodies: { messages: ChatMessage[] }[] = []
    const urls: string[] = []
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/api/llm/chat/models')) return jsonResponse(200, { enabled: true, demo: false, default_model: 'org/fast', routes: ROUTES })
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      const coding = body.messages.at(-1).content.includes('Python')
      return jsonResponse(200, {
        reply: coding ? 'def f(): pass' : 'Hello!',
        model: coding ? 'org/coder' : 'org/fast',
        route: coding ? 'code' : 'fast',
        route_label: coding ? 'Code' : 'Quick answer',
        provider: 'nvidia',
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })
    })
    await render()
    expect(host.querySelector('.llm-playground')).not.toBeNull()
    expect(host.textContent).toContain('Try a prompt to get started')

    await type('hello')
    await submit()
    expect(host.textContent).toContain('Hello!')
    expect(host.textContent).toContain('Answered by org/fast')

    await type('Write a Python function')
    await submit()
    expect(host.textContent).toContain('Answered by org/coder')

    expect(bodies[1].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(urls.every((u) => u.includes('/api/llm/chat'))).toBe(true) // never the GPU inference API
    for (const [, init] of mockFetch.mock.calls) {
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(headers.Authorization).toBe('Bearer cognito.id.token')
    }
  })

  it('never calls the server without a signed-in session', async () => {
    mockSession.mockResolvedValue(null)
    await render()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Sign in to use the LLM portal')
    expect(host.querySelector<HTMLTextAreaElement>('#chat-input')!.disabled).toBe(true)
  })

  it('shows the server error when a message is refused', async () => {
    mockFetch.mockImplementation(async (input) =>
      String(input).endsWith('/models')
        ? jsonResponse(200, { enabled: true, demo: false, default_model: 'org/fast', routes: ROUTES })
        : jsonResponse(429, { detail: 'The chat is busy. Try again in 5 seconds.' }),
    )
    await render()
    await type('hi')
    await submit()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('The chat is busy')
  })

  it('shows a demo-mode notice when the server is simulating replies', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { enabled: true, demo: true, default_model: 'org/fast', routes: ROUTES }))
    await render()
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Demo mode')
  })
})

describe('LLM portal chat pinned from the marketplace', () => {
  it('sends the picked model with every message and hides the route cards', async () => {
    const bodies: { model?: string }[] = []
    mockFetch.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/models')) return jsonResponse(200, { enabled: true, demo: false, default_model: 'org/fast', routes: ROUTES, models: ['org/fast', 'org/thinker'] })
      bodies.push(JSON.parse(String(init?.body)))
      return jsonResponse(200, { reply: 'ok', model: 'org/thinker', route: 'selected', route_label: 'Your pick', provider: 'nvidia', usage: { total_tokens: 1 } })
    })
    await render('org/thinker')
    expect(host.textContent).toContain('org/thinker')
    await type('hello')
    await submit()
    expect(bodies[0].model).toBe('org/thinker')
    expect(host.textContent).toContain('Answered by org/thinker')
  })
})

describe('trimHistory', () => {
  it('keeps the latest turns within the server limits and starts on a user turn', () => {
    const long: ChatMessage[] = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }))
    long.push({ role: 'user', content: 'last' })
    const kept = trimHistory(long)
    expect(kept.length).toBeLessThanOrEqual(20)
    expect(kept[0].role).toBe('user')
    expect(kept.at(-1)!.content).toBe('last')
    expect(trimHistory([{ role: 'user', content: 'x'.repeat(9000) }])[0].content.length).toBe(4000)
  })
})
