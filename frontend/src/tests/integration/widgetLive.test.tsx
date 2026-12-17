/**
 * Live end-to-end test of the real chat widget (GlobalBotCompanion -> verifiedChat -> Vite /api/chat proxy ->
 * notifications /api/chat -> v2 RAG) against an ISOLATED backend: backend/rag/evaluation/isolated_chat_server.py
 * (no project .env, no Supabase, history recorded in memory). Skipped unless WIDGET_LIVE_URL is set.
 *
 *   python -m backend.rag.evaluation.isolated_chat_server 8012                 (repository root)
 *   NOTIFICATIONS_PORT=8012 npx vite --port 5180 --strictPort                  (frontend/)
 *   WIDGET_LIVE_URL=http://127.0.0.1:5180 WIDGET_LIVE_BACKEND=http://127.0.0.1:8012 \
 *     npx vitest run src/tests/integration/widgetLive.test.tsx
 *
 * Guest only: signed-in chat needs Cognito, which the isolated backend cannot reach.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
// @ts-ignore  no @types/node in this project
import http from 'node:http'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { GlobalBotCompanion } from '../../components/bot/GlobalBotCompanion'
import { SCOPE_STORAGE_KEYS } from '../../lib/chatStore'

// @ts-ignore  process exists in the vitest (node) runtime
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const BASE = env.WIDGET_LIVE_URL
const BACKEND = env.WIDGET_LIVE_BACKEND
const TURN_TIMEOUT_MS = 60_000

type Reply = { ok: boolean; status: number; json(): Promise<unknown> }

/** Real HTTP (setup.ts replaces global fetch with a mock): relative widget URLs go to the isolated Vite server. */
function httpFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  const target = new URL(url, BASE)
  return new Promise((resolve, reject) => {
    const req = http.request(target, { method: init.method ?? 'GET', headers: init.headers ?? {} }, (res: any) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (body += chunk))
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(body) }))
    })
    req.on('error', reject)
    req.end(init.body)
  })
}

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  vi.mocked(globalThis.fetch).mockImplementation(httpFetch as unknown as typeof fetch)
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  Element.prototype.scrollIntoView = vi.fn()
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  host.remove()
  vi.unstubAllEnvs()
})

async function openWidget() {
  root = createRoot(host)
  await act(async () => {
    root!.render(<MemoryRouter initialEntries={['/']}><GlobalBotCompanion /></MemoryRouter>)
  })
  const launcher = host.querySelector('[aria-label="Chat with Inferxe AI"]') as HTMLElement
  await act(async () => launcher.click())
}

const stored = () => JSON.parse(localStorage.getItem(SCOPE_STORAGE_KEYS.guest) ?? '[]') as { sender: string; text: string }[]
const panelText = () => host.querySelector('[aria-label="Inferxe AI Chat Window"]')?.textContent ?? ''

/** Types into the real input, clicks Send, waits for the widget's new reply; returns its text. */
async function say(text: string): Promise<string> {
  const count = stored().length
  const input = host.querySelector('[aria-label="Message the Inferxe assistant"]') as HTMLInputElement
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => (host.querySelector('[aria-label="Send prompt"]') as HTMLElement).click())
  const started = Date.now()
  for (;;) {
    await act(async () => { await new Promise((r) => setTimeout(r, 250)) })
    const messages = stored()
    const last = messages[messages.length - 1]
    if (messages.length >= count + 2 && last.sender !== 'user') return last.text
    if (Date.now() - started > TURN_TIMEOUT_MS) throw new Error(`no reply to "${text}"`)
  }
}

async function saved(): Promise<{ count: number; records: { session_id: string; question: string; user_id: string | null; organization_id: string | null }[] }> {
  return (await (await httpFetch(`${BACKEND}/__isolated/saved`)).json()) as never
}

/** The X-Inferxe-Data-Isolation header of backend/rag/evaluation/isolated_chat_server.py (passed through Vite). */
function isolationHeader(base: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    http.get(new URL('/api/chat/health', base), (res: any) => {
      res.resume()
      resolve(res.headers['x-inferxe-data-isolation'])
    }).on('error', reject)
  })
}

describe.skipIf(!BASE || !BACKEND)('chat widget, live against the isolated backend', () => {
  // A dev server may write to shared or production Supabase: run only against a server that proves it is isolated.
  beforeAll(async () => {
    for (const target of [BASE as string, BACKEND as string]) {
      if ((await isolationHeader(target)) !== 'isolated') {
        throw new Error('[test-safety] the target did not identify itself as isolated (X-Inferxe-Data-Isolation); ' +
          'start backend/rag/evaluation/isolated_chat_server.py and point WIDGET_LIVE_URL/WIDGET_LIVE_BACKEND at it.')
      }
    }
  })

  it('variant clarification, short reply, follow-up price, topic change', async () => {
    const start = (await saved()).count
    await openWidget()
    expect(await say('What are the specs of the H100?')).toContain('Which one do you mean?')
    const nvl = await say('NVL')
    expect(nvl).toContain('94 GB HBM3')
    expect(nvl).not.toContain('80 GB HBM3')
    expect(panelText()).toContain('94 GB HBM3')          // rendered in the widget, not only stored
    const price = await say('What about its price?')
    expect(price).not.toContain('₹275')                 // the NVL has no planning list rate: never the SXM's
    const topic = await say('How do I create an API key?')
    expect(topic).toContain('API key')
    expect(topic).not.toContain('HBM3')
    const rows = (await saved()).records.slice(start)
    expect(rows.map((r) => r.question)).toEqual(['What are the specs of the H100?', 'NVL', 'What about its price?', 'How do I create an API key?'])
    expect(rows.every((r) => r.user_id === null && r.organization_id === null)).toBe(true)
    // one conversation, one server session (signed token kept by the widget and sent back)
    expect(new Set(rows.map((r) => r.session_id)).size).toBe(1)
  }, 5 * TURN_TIMEOUT_MS)

  it('model clarification, ambiguous reply, then the model', async () => {
    await openWidget()
    expect(await say('Is the H100 suitable for this model?')).toContain('Which model do you want to run')
    expect(await say('not sure')).toContain("I need the model's name")
    expect(await say('Qwen 72B')).toContain('Qwen2.5-72B-Instruct-AWQ')
  }, 4 * TURN_TIMEOUT_MS)

  it('comparison follow-ups keep their GPUs', async () => {
    await openWidget()
    expect(await say('What are the specs of the L40S?')).toContain('0.864 TB/s')
    const table = await say('Compare it with the L4.')
    expect(table).toContain('NVIDIA L40S')
    expect(table).toContain('NVIDIA L4')
    expect(host.querySelector('[aria-label="Inferxe AI Chat Window"] table')?.textContent ?? panelText()).toContain('NVIDIA L4')
    expect(await say('Which has better bandwidth?')).toContain('L40S has the most memory bandwidth')
  }, 4 * TURN_TIMEOUT_MS)
})
