/**
 * Verified-knowledge-base chat flow (lib/verifiedChat.ts): the chat widget's only answer path.
 *
 * Unit tests mock fetch. The end-to-end block runs the same frontend function against a real backend started in a
 * temporary environment (RAG_KNOWLEDGE_BASE=v2 on a copy of the v2 store): set VERIFIED_CHAT_E2E_URL to its /api/chat
 * URL. It is skipped otherwise.
 */
import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as authStore from '../../lib/authStore'
import {
  CHAT_ERRORS,
  VERIFIED_GREETING,
  askVerifiedAssistant,
  isPlainGreeting,
  type FetchLike,
} from '../../lib/verifiedChat'

const guest = { userRole: 'guest', currentPath: '/' }

function jsonResponse(status: number, body: unknown) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('plain greetings stay local', () => {
  it.each(['hi', 'Hello!', 'hey', 'good morning', 'thanks', 'who are you?', 'what can you do'])('"%s" is a greeting', (q) => {
    expect(isPlainGreeting(q)).toBe(true)
  })

  it.each(['hi, what does an H100 cost?', 'can you help me pick a GPU?', 'help me integrate the API', 'how are GPUs priced'])(
    '"%s" goes to the backend',
    (q) => {
      expect(isPlainGreeting(q)).toBe(false)
    },
  )

  it('answers a greeting without calling the backend', async () => {
    const fetchImpl = vi.fn() as unknown as FetchLike
    const res = await askVerifiedAssistant('Hello!', [], guest, { fetchImpl })
    expect(res).toEqual({ text: VERIFIED_GREETING, status: 'greeting', sources: [] })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('requests to the backend', () => {
  it('sends product questions to the chat endpoint with history, role and path', async () => {
    const fetchImpl = vi.fn(() => jsonResponse(200, { response: 'Use POST /api/v1/inference.', status: 'success', sources: [{ source_file: 'f' }] }))
    const res = await askVerifiedAssistant('How do I integrate the Inferxe API?', [{ role: 'user', content: 'hi' }], guest, {
      fetchImpl: fetchImpl as unknown as FetchLike,
      endpoint: '/api/chat',
    })
    expect(res).toEqual({ text: 'Use POST /api/v1/inference.', status: 'success', sources: [{ source_file: 'f' }] })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, { body: string; headers: Record<string, string> }]
    expect(url).toBe('/api/chat')
    expect(JSON.parse(init.body)).toEqual({
      message: 'How do I integrate the Inferxe API?',
      conversation_history: [{ role: 'user', content: 'hi' }],
      user_role: 'guest',
      current_path: '/',
      request_id: expect.any(String), // lets the backend recognise a retry of this message
    })
    expect(init.headers.Authorization).toBeUndefined() // guests send no credentials
  })

  it('questions the old widget intercepted now reach the backend', async () => {
    const fetchImpl = vi.fn(() => jsonResponse(200, { response: 'From verified docs.', status: 'success' }))
    for (const q of ['how to rent a gpu', 'what are the pricing of gpus', 'Does Inferxe support webhooks?', 'what did sahith build']) {
      expect((await askVerifiedAssistant(q, [], guest, { fetchImpl: fetchImpl as unknown as FetchLike })).text).toBe('From verified docs.')
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('attaches the signed-in session token', async () => {
    vi.spyOn(authStore, 'ensureFreshSession').mockResolvedValue({ token: 'jwt-token' } as Awaited<ReturnType<typeof authStore.ensureFreshSession>>)
    const fetchImpl = vi.fn(() => jsonResponse(200, { response: 'ok', status: 'success' }))
    await askVerifiedAssistant('What is my API usage?', [], { userRole: 'customer', currentPath: '/dashboard/app' }, {
      fetchImpl: fetchImpl as unknown as FetchLike,
    })
    const init = (fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1]
    expect(init.headers.Authorization).toBe('Bearer jwt-token')
  })

  it.each([
    ['server error', () => jsonResponse(500, { detail: 'boom' }), CHAT_ERRORS.server],
    ['empty answer', () => jsonResponse(200, { response: '  ' }), CHAT_ERRORS.invalidReply],
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch')), CHAT_ERRORS.backendDown],
  ])('%s gives an error reply, never a hardcoded answer', async (_name, impl, expected) => {
    const res = await askVerifiedAssistant('What GPUs are available?', [], guest,
      { fetchImpl: vi.fn(impl) as unknown as FetchLike, retryBackoffMs: 1 })
    expect(res.text).toBe(expected)
    expect(res.text).not.toMatch(/₹|H100|RTX 4090/)
  })

  it('shows the sign-in message the backend returns for 401/403', async () => {
    const fetchImpl = vi.fn(() => jsonResponse(403, { detail: 'Finish signing in to the Inferxe console before using the signed-in assistant.' }))
    const res = await askVerifiedAssistant('What is my usage?', [], { userRole: 'customer', currentPath: '/dashboard/app' }, {
      fetchImpl: fetchImpl as unknown as FetchLike,
    })
    expect(res.text).toContain('Finish signing in')
  })

  it('gives up after the timeout instead of hanging', async () => {
    const fetchImpl = ((_url: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as FetchLike
    const res = await askVerifiedAssistant('What is a KV cache?', [], guest, { fetchImpl, timeoutMs: 20 })
    expect(res.status).toBe('timeout')
    expect(res.text).toBe(CHAT_ERRORS.timeout)
  })
})

describe('error messages and the connection-level retry', () => {
  const call = (impl: () => unknown, opts: Record<string, unknown> = {}) => {
    const fetchImpl = vi.fn(impl) as unknown as FetchLike & { mock: { calls: unknown[][] } }
    return askVerifiedAssistant('What is the L4?', [], guest, { fetchImpl, retryBackoffMs: 1, ...opts })
      .then((res) => ({ res, calls: (fetchImpl as unknown as { mock: { calls: [string, { body: string }][] } }).mock.calls }))
  }
  const textBody = (status: number) => Promise.resolve({ ok: false, status, json: () => Promise.reject(new SyntaxError('not json')) })

  it.each([
    [413, { detail: 'Request body too large: the chat API accepts at most 64 KB.' }, 'http_413', CHAT_ERRORS.tooLarge],
    [429, { detail: 'Too many requests' }, 'http_429', CHAT_ERRORS.rateLimited],
    [503, { detail: 'The assistant is busy right now. Please retry in a few seconds.' }, 'busy', CHAT_ERRORS.busy],
    [503, { detail: 'Chat history storage is unavailable, so signed-in chat is temporarily disabled.' }, 'storage_error', CHAT_ERRORS.storage],
    [500, { detail: 'Failed to persist chat history for authenticated user.' }, 'storage_error', CHAT_ERRORS.storage],
    [500, { detail: 'Internal Server Error' }, 'http_500', CHAT_ERRORS.server],
    [503, { detail: 'Database service unavailable for user identity resolution.' }, 'http_503', CHAT_ERRORS.server],
    [422, { detail: [{ msg: 'field required' }] }, 'http_422', CHAT_ERRORS.server],
    [401, {}, 'http_401', CHAT_ERRORS.auth],
  ])('HTTP %i %j -> %s, answered by the chat service, so never retried', async (status, body, code, text) => {
    const { res, calls } = await call(() => jsonResponse(status, body))
    expect(res.status).toBe(code)
    expect(res.text).toBe(text)
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['network failure (connection refused)', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['dev proxy with no backend (empty 500)', () => textBody(500)],
    ['bad gateway with no body', () => textBody(502)],
    ['gateway timeout with no body', () => textBody(504)],
    ['Render gateway: backend starting', () => jsonResponse(503, { ok: false, error: 'Backend service is starting up or temporarily unavailable. Please retry.', detail: 'ECONNREFUSED' })],
  ])('%s: retried once with the same request id, then "backend down"', async (_name, impl) => {
    const { res, calls } = await call(impl)
    expect(calls).toHaveLength(2)
    expect(res.status).toBe('backend_unreachable')
    expect(res.text).toBe(CHAT_ERRORS.backendDown)
    const [a, b] = calls.map((c) => JSON.parse(c[1].body))
    expect(a.request_id).toBeTruthy()
    expect(b.request_id).toBe(a.request_id)
  })

  it('recovers when the backend is back for the retry', async () => {
    let n = 0
    const { res, calls } = await call(() => (++n === 1 ? textBody(500) : jsonResponse(200, { response: 'answer', status: 'grounded_extract' })))
    expect(calls).toHaveLength(2)
    expect(res.text).toBe('answer')
  })

  it('never retries a 2xx, even when its body cannot be read', async () => {
    const { res, calls } = await call(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('bad')) }))
    expect(calls).toHaveLength(1)
    expect(res.status).toBe('invalid_response')
    expect(res.text).toBe(CHAT_ERRORS.invalidReply)
  })

  it('each message gets its own request id', async () => {
    const ids: string[] = []
    const fetchImpl = vi.fn((_u: string, init: { body: string }) => {
      ids.push(JSON.parse(init.body).request_id)
      return jsonResponse(200, { response: 'ok' })
    }) as unknown as FetchLike
    await askVerifiedAssistant('one', [], guest, { fetchImpl })
    await askVerifiedAssistant('two', [], guest, { fetchImpl })
    expect(ids[0]).not.toBe(ids[1])
  })

  it('a timeout during the retry wait stops with the timeout message', async () => {
    const { res, calls } = await call(() => textBody(500), { retryBackoffMs: 200, timeoutMs: 50 })
    expect(calls).toHaveLength(1)
    expect(res.status).toBe('timeout')
  })
})

// ── End to end against a temporary v2 backend ────────────────────────────────────────────────────────────────

const E2E_URL = process.env.VERIFIED_CHAT_E2E_URL

/** fetch over node:http (the test setup replaces global fetch with a mock). */
const nodeFetch: FetchLike = (url, init) =>
  new Promise((resolve, reject) => {
    const req = http.request(url, { method: init.method, headers: init.headers }, (res) => {
      let raw = ''
      res.on('data', (c) => (raw += c))
      res.on('end', () =>
        resolve({ ok: (res.statusCode ?? 500) < 300, status: res.statusCode ?? 500, json: () => Promise.resolve(JSON.parse(raw || 'null')) }),
      )
    })
    req.on('error', reject)
    init.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')))
    req.end(init.body)
  })

const HARDCODED_TEXT = /How to Rent or Reserve a GPU|GPUs Available on Inferxe|RTX 4090|₹10,000|Sahith|sovereign Tier-IV/

type Turn = [role: 'user' | 'assistant', content: string]
/** `mustMatch` checks what the code guarantees, not the model's wording (its answers vary from run to run). */
const E2E_CASES: { q: string; status: string; history?: Turn[]; mustMatch?: RegExp }[] = [
  { q: 'How do I integrate the Inferxe API?', status: 'success|grounded_extract', mustMatch: /not been verified|hasn't been verified/ },
  { q: 'Does Inferxe support webhooks?', status: 'refusal_insufficient_evidence', mustMatch: /“webhooks”.*can't confirm/s },
  { q: 'How many GPU providers are currently active?', status: 'live_data_unavailable', mustMatch: /^I can't see live data/ },
  { q: 'What is the current H100 availability?', status: 'live_data_unavailable', mustMatch: /GPU availability/ },
  { q: 'What is the difference between the LLM Gateway and Playground?', status: 'partial_evidence', mustMatch: /doesn't mention “gateway”/ },
  { q: 'Tell me about the French Revolution.', status: 'refusal_out_of_scope' },
  // The old widget answered this with hardcoded rental steps; the verified entry says "Not yet" and the model may
  // not drop that negation (status_problems), so a caveat is always present.
  { q: 'how to rent a gpu', status: 'success|grounded_extract', mustMatch: /\b(not|isn\'t|no)\b/i },
  { q: 'What about the L40S?', status: 'success|grounded_extract', history: [['user', 'How much does an H100 cost per hour?'], ['assistant', 'See /pricing.']] },
  { q: 'Does it support webhooks?', status: 'refusal_insufficient_evidence', history: [['user', 'How do I integrate the Inferxe API?'], ['assistant', 'Use POST /api/v1/inference.']] },
  { q: 'Hello!', status: 'greeting' },
]

describe.skipIf(!E2E_URL)('end to end: widget flow -> temporary v2 backend', () => {
  it.each(E2E_CASES)('$q', async ({ q, status, history, mustMatch }) => {
    const turns = (history ?? []).map(([role, content]) => ({ role, content }))
    const res = await askVerifiedAssistant(q, turns, guest, { fetchImpl: nodeFetch, endpoint: E2E_URL })
    expect(res.status).toMatch(new RegExp(`^(${status})$`))
    if (mustMatch) expect(res.text).toMatch(mustMatch)
    expect(res.text).not.toMatch(HARDCODED_TEXT)
  }, 120_000)
})
