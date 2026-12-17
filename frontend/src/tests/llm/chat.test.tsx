/** LLM portal Playground on the unified gateway: Playground UI (suggestions, model picker, composer), session auth, reply details and helpers. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { ensureFreshSession } from '../../lib/authStore'
import { ChatPanel } from '../../features/llm/components/ChatPanel'
import { fetchUsage, formatPrice, trimHistory, type ChatMessage } from '../../features/llm/data/chatClient'
import { jsonResponse } from '../customer/fixtures'

vi.mock('../../lib/authStore', () => ({
  ensureFreshSession: vi.fn(),
}))

const mockSession = vi.mocked(ensureFreshSession)
const mockFetch = vi.mocked(globalThis.fetch)
let root: Root | null = null
let host: HTMLDivElement

const SESSION = { token: 'cognito.id.token', expiresAt: Date.now() + 3_600_000, user: { id: 'u1', role: 'customer' } }
const MODELS = {
  default_model: 'nvidia/nemotron',
  currency: 'INR',
  models: [
    { id: 'nvidia/nemotron', provider: 'nvidia', enabled: true, tags: [], input_inr_per_1m: 0, output_inr_per_1m: 0 },
    { id: 'groq/openai/gpt-oss-20b', provider: 'groq', enabled: true, tags: [], input_inr_per_1m: 17.34, output_inr_per_1m: 36.72 },
    { id: 'gemini/gemini-3.5-flash-lite', provider: 'gemini', enabled: true, tags: [], input_inr_per_1m: 30.6, output_inr_per_1m: 255 },
    { id: 'cerebras/llama3.1-8b', provider: 'cerebras', enabled: false, tags: [], input_inr_per_1m: 10.2, output_inr_per_1m: 10.2 },
  ],
}

const ROUTED = {
  object: 'list',
  data: [
    { id: 'groq/openai/gpt-oss-20b', owned_by: 'groq', enabled: true, model: 'openai/gpt-oss-20b' },
    { id: 'openai/gpt-oss-20b', owned_by: 'inferxe-router', enabled: true, providers: ['groq/openai/gpt-oss-20b', 'openrouter/openai/gpt-oss-20b'] },
    { id: 'auto', owned_by: 'inferxe-router', enabled: true, providers: ['groq/openai/gpt-oss-20b', 'openrouter/openai/gpt-oss-20b'] },
  ],
}

type Body = { model: string; messages: ChatMessage[]; max_tokens: number; stream: boolean; route: string }

/** A streamed reply in the OpenAI chunk format, as POST /api/v1/chat/completions sends it. */
function sse(text: string, final: Record<string, unknown>) {
  const chunks = [...text].map((ch) => ({ choices: [{ index: 0, delta: { content: ch } }] }))
  const events = [...chunks, { choices: [], ...final }]
  return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

/** Fake gateway: models and streamed answers as the server would; `reply` overrides the answer. */
function gateway(reply?: (body: Body) => Response, models = MODELS) {
  const bodies: Body[] = []
  mockFetch.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.endsWith('/api/v1/inference/models')) return jsonResponse(200, models)
    if (url.endsWith('/api/v1/models')) return jsonResponse(200, ROUTED)
    const body = JSON.parse(String(init?.body)) as Body
    bodies.push(body)
    if (reply) return reply(body)
    const provider = body.model.includes('/') && body.model !== 'openai/gpt-oss-20b' ? body.model.split('/')[0] : 'groq'
    return sse(`Hello from ${provider}`, {
      provider,
      model: body.model,
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      latency_ms: 840,
      cost: 0.000392,
      currency: 'INR',
      attempts: [{ provider, status: 'success' }],
    })
  })
  return bodies
}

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

describe('LLM portal Playground', () => {
  it('loads the customer-scoped usage summary and sanitized request details', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, {
      requests: 1,
      successful: 1,
      failed: 0,
      input_tokens: 12,
      output_tokens: 5,
      cost: 0.0004,
      avg_latency_ms: 840,
      records: [{
        id: 'request-1',
        created_at: '2026-12-10T10:00:00Z',
        model: 'groq/model',
        provider: 'groq',
        input_tokens: 12,
        output_tokens: 5,
        total_tokens: 17,
        latency_ms: 840,
        status: 'success',
        cost: 0.0004,
        error_message: null,
      }],
    }))

    const usage = await fetchUsage()

    expect(usage).toMatchObject({
      requests: 1,
      successful: 1,
      tokens: 17,
      records: [{ id: 'request-1', totalTokens: 17, model: 'groq/model' }],
    })
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain('/api/v1/usage?limit=1000&include_records=true')
    expect((mockFetch.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBe('Bearer cognito.id.token')
  })

  it('renders the Playground stage with suggestion cards and streams via POST /api/v1/chat/completions', async () => {
    const bodies = gateway()
    await render()

    expect(host.querySelector('.llm-playground')).not.toBeNull()
    expect(host.textContent).toContain('Try a prompt to get started')
    expect(host.querySelectorAll('.llm-playground__suggestion')).toHaveLength(4)

    await type('hello')
    await submit()
    expect(host.textContent).toContain('Hello from')
    expect(host.textContent).toContain('Answered by auto')
    expect(host.textContent).toContain('17 tokens')

    expect(bodies[0].model).toBe('auto')
    expect(bodies[0].messages).toEqual([{ role: 'user', content: 'hello' }])
    expect(bodies[0].stream).toBe(true)
    for (const [input, init] of mockFetch.mock.calls) {
      expect(String(input)).toContain('/api/v1/')
      expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer cognito.id.token')
    }
  })

  it('starts a fresh conversation when New chat or a suggestion card is clicked', async () => {
    const bodies = gateway()
    await render()

    const firstSuggestion = host.querySelector<HTMLButtonElement>('.llm-playground__suggestion')!
    await act(async () => {
      firstSuggestion.click()
    })
    await flush()
    expect(bodies).toHaveLength(1)
    expect(host.textContent).toContain('2 messages')

    const newChatBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('New chat'))!
    await act(async () => {
      newChatBtn.click()
    })
    await flush()
    expect(host.textContent).toContain('Try a prompt to get started')
  })

  it('sends the pinned model when launched from catalog and clears error on retry', async () => {
    let fail = true
    const bodies = gateway(() =>
      fail
        ? jsonResponse(503, { detail: "Provider 'groq' is not enabled on this server." })
        : sse('ok', { provider: 'groq', model: 'groq/openai/gpt-oss-20b', usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    )
    await render('groq/openai/gpt-oss-20b')
    expect(host.textContent).toContain('groq/openai/gpt-oss-20b')
    await type('hi')
    await submit()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Provider 'groq' is not enabled")
    expect(bodies[0].model).toBe('groq/openai/gpt-oss-20b')

    fail = false
    await type('again')
    await submit()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('ok')
  })

  it('routes a pinned model to the gateway and shows provider metadata', async () => {
    const bodies = gateway((body) =>
      sse('hi', {
        provider: 'groq',
        model: 'groq/openai/gpt-oss-20b',
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        cost: 0.0001,
        attempts: [{ provider: 'openrouter', status: 'failed' }, { provider: 'groq', status: 'success' }],
        route: body.route,
      }),
    )
    await render('openai/gpt-oss-20b')
    await type('hi')
    await submit()
    expect(bodies[0]).toMatchObject({ model: 'openai/gpt-oss-20b', route: 'cheapest', stream: true })
    const meta = host.querySelector('.chat-msg__meta')!.textContent ?? ''
    expect(meta).toContain('groq')
    expect(meta).toContain('Answered by groq/openai/gpt-oss-20b')
    expect(meta).toContain('4 tokens')
  })

  it('shows an error sent mid-stream instead of a partial reply', async () => {
    gateway(
      () =>
        new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'par' } }] })}\n\ndata: ${JSON.stringify({ error: { message: 'The provider stopped answering mid-reply. Retry the request.' } })}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    )
    await render()
    await type('hi')
    await submit()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('stopped answering mid-reply')
    expect(host.querySelectorAll('.chat-msg--assistant')).toHaveLength(0)
  })

  it('renders the reply metadata cleanly when the model returns empty content', async () => {
    gateway(() => sse('', { provider: 'openrouter', model: 'openrouter/x', usage: { prompt_tokens: 29, completion_tokens: 200, total_tokens: 229 } }))
    await render()
    await type('hi')
    await submit()
    expect(host.textContent).toContain('Answered by openrouter/x')
    expect(host.textContent).toContain('229 tokens')
  })

  it('says the session expired on a 401 without a server message', async () => {
    gateway(() => jsonResponse(401, {}))
    await render()
    await type('hi')
    await submit()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your session has expired')
  })

  it('never calls the server without a signed-in session', async () => {
    mockSession.mockResolvedValue(null)
    await render()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Sign in to use the LLM portal')
    expect(host.querySelector<HTMLTextAreaElement>('#chat-input')!.disabled).toBe(true)
  })

  it('says so when no provider is configured', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, { ...MODELS, models: MODELS.models.map((m) => ({ ...m, enabled: false })) }),
    )
    await render()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('No model provider is configured')
  })

  it('shows a demo-mode notice when the default model is simulated', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(200, { ...MODELS, models: [{ ...MODELS.models[0], provider: 'demo' }] }),
    )
    await render()
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Demo mode')
  })
})

describe('prompt and formatting helpers', () => {
  it('keeps the latest turns within the size limits and starts on a user turn', () => {
    const long: ChatMessage[] = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }))
    long.push({ role: 'user', content: 'last' })
    const kept = trimHistory(long)
    expect(kept.length).toBeLessThanOrEqual(20)
    expect(kept[0].role).toBe('user')
    expect(kept.at(-1)!.content).toBe('last')
    expect(trimHistory([{ role: 'user', content: 'x'.repeat(9000) }])[0].content.length).toBe(4000)
  })

  it('never shows a tiny price as zero', () => {
    expect(formatPrice(0)).toBe('₹0.00')
    expect(formatPrice(0.000392)).toBe('₹0.000392')
    expect(formatPrice(1071)).toBe('₹1,071.00')
    expect(formatPrice(17.34)).toBe('₹17.34')
  })
})
