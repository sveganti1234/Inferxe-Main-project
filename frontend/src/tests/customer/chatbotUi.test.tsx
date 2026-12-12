/**
 * Chatbot UI (Phase 10): Markdown pipe tables in bot messages (GPU comparisons) and the live backend status in the
 * widget header (lib/chatHealth.ts) instead of a fixed "Online".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { FormattedMessage, GlobalBotCompanion } from '../../components/bot/GlobalBotCompanion'
import { CHAT_HEALTH_ENDPOINT, OFFLINE_POLL_MS, probeChatHealth } from '../../lib/chatHealth'

const COMPARISON = [
  '| | NVIDIA L4 | NVIDIA L40S |',
  '|---|---|---|',
  '| Architecture | Ada Lovelace | Ada Lovelace |',
  '| Memory | 24 GB GDDR6 | 48 GB GDDR6 with ECC |',
  '| Inferxe planning list rate (indicative, not billed) | ₹60/hr ($0.72/hr) on-demand | **₹100/hr** on-demand |',
  '',
  'From the verified specs, the L40S has the most memory (48 GB GDDR6 with ECC).',
  '',
  'See [Pricing](/pricing) and `GET /api/v1/gpus`.',
].join('\n')

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  localStorage.clear()
  sessionStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  host.remove()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function render(node: React.ReactNode) {
  root = createRoot(host)
  act(() => root!.render(<MemoryRouter>{node}</MemoryRouter>))
}

describe('pipe tables in bot messages', () => {
  it('renders a comparison as a real table with header and row headers', () => {
    render(<FormattedMessage text={COMPARISON} />)
    const table = host.querySelector('.bot-msg-table-wrap table')!
    expect(table).toBeTruthy()
    expect([...table.querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['', 'NVIDIA L4', 'NVIDIA L40S'])
    const rows = [...table.querySelectorAll('tbody tr')]
    expect(rows).toHaveLength(3)
    expect(rows[1].querySelector('th[scope="row"]')!.textContent).toBe('Memory')
    expect([...rows[1].querySelectorAll('td')].map((td) => td.textContent)).toEqual(['24 GB GDDR6', '48 GB GDDR6 with ECC'])
    expect(host.textContent).not.toContain('|---|')
    expect(host.textContent).not.toMatch(/\| Memory \|/)
  })

  it('keeps inline formatting inside cells and around the table', () => {
    render(<FormattedMessage text={COMPARISON} />)
    expect(host.querySelector('td strong.bot-msg-strong')!.textContent).toBe('₹100/hr')
    expect(host.querySelector('a.bot-msg-link')!.getAttribute('href')).toBe('/pricing')
    expect(host.querySelector('code.bot-msg-code')!.textContent).toBe('GET /api/v1/gpus')
    expect([...host.querySelectorAll('p.bot-msg-p')].map((p) => p.textContent)[0]).toContain('the L40S has the most memory')
  })

  it('is a scrollable, keyboard-reachable region (narrow screens)', () => {
    render(<FormattedMessage text={COMPARISON} />)
    const wrap = host.querySelector('.bot-msg-table-wrap')!
    expect(wrap.getAttribute('role')).toBe('region')
    expect(wrap.getAttribute('tabindex')).toBe('0')
  })

  it('leaves non-table text, lists and lone pipes alone', () => {
    render(<FormattedMessage text={'• **Fast**: one\n• two\n| just one pipe line |\nPlain text.'} />)
    expect(host.querySelector('table')).toBeNull()
    expect(host.querySelectorAll('li')).toHaveLength(2)
    expect(host.textContent).toContain('| just one pipe line |')
  })

  it('a table without a separator row has no header', () => {
    render(<FormattedMessage text={'| a | b |\n| c | d |'} />)
    expect(host.querySelector('thead')).toBeNull()
    expect(host.querySelectorAll('tbody td')).toHaveLength(4)
  })
})

describe('probeChatHealth', () => {
  const res = (ok: boolean, body: unknown) => Promise.resolve({ ok, json: () => Promise.resolve(body) })
  it.each([
    ['ready', () => res(true, { status: 'ready' }), 'online'],
    ['degraded (store or embedding down)', () => res(true, { status: 'degraded' }), 'offline'],
    ['HTTP 500 / proxy without backend', () => res(false, {}), 'offline'],
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch')), 'offline'],
    ['unreadable body', () => Promise.resolve({ ok: true, json: () => Promise.reject(new SyntaxError('x')) }), 'offline'],
  ])('%s -> %s', async (_n, impl, expected) => {
    expect(await probeChatHealth(vi.fn(impl) as never)).toBe(expected)
  })

  it('probes the chat health route', async () => {
    const f = vi.fn(() => res(true, { status: 'ready' }))
    await probeChatHealth(f as never)
    expect((f.mock.calls[0] as unknown[])[0]).toBe(CHAT_HEALTH_ENDPOINT)
    expect(CHAT_HEALTH_ENDPOINT).toBe('/api/chat/health')
  })
})

describe('widget header status', () => {
  let healthy = true
  let gate: Promise<void> | null = null // while set, health probes wait for it (to observe "Connecting…")
  const statusText = () => host.querySelector('.bot-chat-header__status')?.textContent
  const statusAttr = () => host.querySelector('.bot-chat-header__status')?.getAttribute('data-status')
  const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    healthy = true
    gate = null
    vi.mocked(globalThis.fetch).mockImplementation((async (url: string) => {
      if (String(url).endsWith('/api/chat/health')) {
        if (gate) await gate
        if (!healthy) throw new TypeError('Failed to fetch')
        return { ok: true, json: async () => ({ status: 'ready' }) }
      }
      return { ok: true, json: async () => ({}) }
    }) as unknown as typeof fetch)
  })

  async function openWidget() {
    render(<GlobalBotCompanion />)
    await act(async () => (host.querySelector('[aria-label="Chat with Inferxe AI"]') as HTMLElement).click())
  }

  it('no longer shows the hardcoded "Online • Sovereign Mesh"', async () => {
    await openWidget()
    expect(host.textContent).not.toContain('Sovereign Mesh')
  })

  it('Connecting… until the first probe, then Online', async () => {
    let release = () => {}
    gate = new Promise((r) => { release = r })
    await openWidget()
    expect(statusText()).toBe('Connecting…')
    expect(statusAttr()).toBe('connecting')
    gate = null
    release()
    await flush()
    expect(statusText()).toBe('Online')
    expect(statusAttr()).toBe('online')
  })

  it('goes Offline when the backend stops and Online again after it restarts', async () => {
    await openWidget()
    await flush()
    healthy = false
    await flush(30_000) // next online poll
    expect(statusText()).toBe('Offline')
    healthy = true
    await flush(OFFLINE_POLL_MS) // offline polls are fast
    expect(statusText()).toBe('Online')
  })

  it('honours the browser going offline and online', async () => {
    await openWidget()
    await flush()
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    expect(statusText()).toBe('Offline')
    let release = () => {}
    gate = new Promise((r) => { release = r })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(statusText()).toBe('Connecting…')
    gate = null
    release()
    await flush()
    expect(statusText()).toBe('Online')
  })

  it('does not poll while the widget is closed', async () => {
    render(<GlobalBotCompanion />)
    await flush(120_000)
    const healthCalls = vi.mocked(globalThis.fetch).mock.calls.filter((c) => String(c[0]).endsWith('/api/chat/health'))
    expect(healthCalls).toHaveLength(0)
  })
})
