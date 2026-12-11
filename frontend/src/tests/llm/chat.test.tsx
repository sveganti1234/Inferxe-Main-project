/** LLM portal Playground on the unified gateway: session auth, model switching, reply details, usage and errors. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureFreshSession } from '../../lib/authStore'
import { ChatPanel } from '../../features/llm/components/ChatPanel'
import { formatPrice, trimHistory, type ChatMessage } from '../../features/llm/data/chatClient'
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
    { id: 'nvidia/nemotron', provider: 'nvidia', enabled: true, input_inr_per_1m: 0, output_inr_per_1m: 0 },
    { id: 'groq/openai/gpt-oss-20b', provider: 'groq', enabled: true, input_inr_per_1m: 17.34, output_inr_per_1m: 36.72 },
    { id: 'gemini/gemini-3.5-flash-lite', provider: 'gemini', enabled: true, input_inr_per_1m: 30.6, output_inr_per_1m: 255 },
    { id: 'cerebras/llama3.1-8b', provider: 'cerebras', enabled: false, input_inr_per_1m: 10.2, output_inr_per_1m: 10.2 },
  ],
}
const USAGE = { success: true, requests: 3, input_tokens: 100, output_tokens: 50, cost: 0.0042 }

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

/** Fake gateway: models, usage and streamed answers as the server would; `reply` overrides the answer. */
function gateway(reply?: (body: Body) => Response) {
  const bodies: Body[] = []
  mockFetch.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.endsWith('/api/v1/inference/models')) return jsonResponse(200, MODELS)
    if (url.endsWith('/api/v1/models')) return jsonResponse(200, ROUTED)
    if (url.includes('/api/v1/usage')) return jsonResponse(200, USAGE)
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
    root.render(<ChatPanel model={model} />)
  })
  await flush()
}

const select = () => host.querySelector<HTMLSelectElement>('#chat-model')!

async function pick(model: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    setter.call(select(), model)
    select().dispatchEvent(new Event('change', { bubbles: true }))
  })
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
  it('lists enabled models with provider and price, hides unconfigured providers, and defaults to the server default', async () => {
    gateway()
    await render()
    const options = [...select().options].map((o) => o.textContent ?? '')
    expect(options).toHaveLength(5)
    expect(options[1]).toContain('groq · openai/gpt-oss-20b')
    expect(options[3]).toContain('Any provider · openai/gpt-oss-20b (groq, openrouter)')
    expect(options[4]).toContain('Auto · any model')
    expect(options[1]).toContain('₹17.34 in / ₹36.72 out per 1M tokens')
    expect(options.some((o) => o.includes('cerebras'))).toBe(false)
    expect(select().value).toBe('nvidia/nemotron')
  })

  it('streams each reply from POST /api/v1/chat/completions with the session token, switches models, and shows reply details', async () => {
    const bodies = gateway()
    await render()

    await type('hello')
    await submit()
    expect(host.textContent).toContain('Hello from nvidia')
    expect(host.textContent).toContain('Answered by nvidia/nemotron')

    await pick('groq/openai/gpt-oss-20b')
    await type('and you?')
    await submit()
    const last = [...host.querySelectorAll('.chat-msg__meta')].at(-1)!.textContent ?? ''
    expect(last).toContain('groq')
    expect(last).toContain('Answered by groq/openai/gpt-oss-20b')
    expect(last).toContain('12 in + 5 out tokens')
    expect(last).toContain('0.84 s')
    expect(last).toContain('₹0.000392')

    expect(bodies.map((b) => b.model)).toEqual(['nvidia/nemotron', 'groq/openai/gpt-oss-20b'])
    expect(bodies[0].messages).toEqual([{ role: 'user', content: 'hello' }])
    expect(bodies[1].messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Hello from nvidia' },
      { role: 'user', content: 'and you?' },
    ])
    expect(bodies.every((b) => b.stream)).toBe(true)
    expect(host.textContent).toContain('Your usage: 3 requests, 150 tokens, ₹0.0042')

    for (const [input, init] of mockFetch.mock.calls) {
      expect(String(input)).toContain('/api/v1/')
      expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer cognito.id.token')
    }
  })

  it('preselects a model opened from the Models page', async () => {
    const bodies = gateway()
    await render('gemini/gemini-3.5-flash-lite')
    expect(select().value).toBe('gemini/gemini-3.5-flash-lite')
    await type('hi')
    await submit()
    expect(bodies[0].model).toBe('gemini/gemini-3.5-flash-lite')
  })

  it('refuses a model whose provider is not configured, but lets the customer pick another', async () => {
    const bodies = gateway()
    await render('cerebras/llama3.1-8b')
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('cerebras/llama3.1-8b is not available right now')
    expect(host.querySelector<HTMLTextAreaElement>('#chat-input')!.disabled).toBe(true)
    await pick('groq/openai/gpt-oss-20b')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    await type('hi')
    await submit()
    expect(bodies[0].model).toBe('groq/openai/gpt-oss-20b')
  })

  it('shows the gateway error when a provider fails, and keeps the conversation usable', async () => {
    let fail = true
    gateway(() =>
      fail
        ? jsonResponse(503, { detail: "Provider 'groq' is not enabled on this server." })
        : sse('ok', { provider: 'groq', model: 'groq/openai/gpt-oss-20b', usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    )
    await render('groq/openai/gpt-oss-20b')
    await type('hi')
    await submit()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Provider 'groq' is not enabled")
    fail = false
    await type('again')
    await submit()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('ok')
  })

  it('routes a model to any provider with the chosen route, and says when it fell back', async () => {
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
    const route = host.querySelector<HTMLSelectElement>('#chat-route')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(route, 'fastest')
      route.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await type('hi')
    await submit()
    expect(bodies[0]).toMatchObject({ model: 'openai/gpt-oss-20b', route: 'fastest', stream: true })
    const meta = host.querySelector('.chat-msg__meta')!.textContent ?? ''
    expect(meta).toContain('Answered by groq/openai/gpt-oss-20b')
    expect(meta).toContain('after openrouter failed')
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

  it('explains an empty reply instead of showing a blank message', async () => {
    gateway(() => sse('', { provider: 'openrouter', model: 'openrouter/x', usage: { prompt_tokens: 29, completion_tokens: 200 } }))
    await render()
    await type('hi')
    await submit()
    expect(host.textContent).toContain('The model returned no text')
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
    mockFetch.mockImplementation(async (input) =>
      String(input).endsWith('/models')
        ? jsonResponse(200, { ...MODELS, models: MODELS.models.map((m) => ({ ...m, enabled: false })) })
        : jsonResponse(200, USAGE),
    )
    await render()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('No model provider is configured')
  })

  it('shows a demo-mode notice when the default model is simulated', async () => {
    mockFetch.mockImplementation(async (input) =>
      String(input).endsWith('/models')
        ? jsonResponse(200, { ...MODELS, models: [{ ...MODELS.models[0], provider: 'demo' }] })
        : jsonResponse(200, USAGE),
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
