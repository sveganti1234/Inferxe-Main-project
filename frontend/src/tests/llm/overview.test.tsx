/** LLM portal overview: the real wallet balance in ₹, and empty states (never sample numbers) for untracked usage. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { ensureFreshSession } from '../../lib/authStore'
import OverviewPage, { formatInr } from '../../features/llm/pages/OverviewPage'
import { jsonResponse } from '../customer/fixtures'

vi.mock('../../lib/authStore', () => ({
  ensureFreshSession: vi.fn(),
}))

const mockFetch = vi.mocked(globalThis.fetch)
let root: Root | null = null
let host: HTMLDivElement

async function render() {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter>
        <OverviewPage />
      </MemoryRouter>,
    )
  })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

beforeEach(() => {
  mockFetch.mockReset()
  vi.mocked(ensureFreshSession).mockResolvedValue({ token: 't', expiresAt: Date.now() + 3_600_000, user: { id: 'u1', role: 'customer' } } as never)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('LLM portal overview', () => {
  it('formats rupees the Indian way', () => {
    expect(formatInr(245000)).toBe('₹2,45,000.00')
    expect(formatInr(12.5)).toBe('₹12.50')
  })

  it('shows the wallet balance and empty usage sections', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 2450, currency: 'INR' })
      return jsonResponse(404, {})
    })
    await render()
    const text = host.textContent ?? ''
    expect(text).toContain('₹2,450.00')
    expect(host.querySelectorAll('.ov-stat__value')).toHaveLength(4)
    expect([...host.querySelectorAll('.ov-stat__value')].slice(1).map((el) => el.textContent)).toEqual(['—', '—', '—'])
    expect(host.querySelectorAll('.ov-empty')).toHaveLength(3)
    expect(text).not.toContain('Get started')
  })

  it('fills the daily chart and recent requests from real usage records', async () => {
    const now = new Date().toISOString()
    const rec = (id: string, model: string, cost: number, status = 'success') => ({
      id, created_at: now, model, provider: 'groq', input_tokens: 80, output_tokens: 20, total_tokens: 100,
      latency_ms: 300, status, cost, error_message: null,
    })
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 499.81, currency: 'INR', low_balance_alert_level: 'NORMAL' })
      if (url.includes('/usage')) {
        expect(url).toContain('include_records=true')
        return jsonResponse(200, {
          success: true, currency: 'INR', unbilled_inr: 0, requests: 2, successful: 1, failed: 1,
          input_tokens: 160, output_tokens: 40, cost: 0.04, avg_latency_ms: 300,
          by_model: { 'groq/openai/gpt-oss-20b': { requests: 2, input_tokens: 160, output_tokens: 40, cost: 0.04 } },
          records: [rec('a', 'groq/openai/gpt-oss-20b', 0.04), rec('b', 'gemini/open', 0, 'failed')],
        })
      }
      return jsonResponse(404, {})
    })
    await render()
    expect(host.querySelectorAll('.ov-empty')).toHaveLength(0)
    expect(host.querySelectorAll('.ov-chart__col')).toHaveLength(14)
    expect(host.querySelectorAll('.ov-recent__row')).toHaveLength(2)
    expect(host.querySelector('.ov-dot--bad')).not.toBeNull()
    expect(host.querySelector('.ov-chart__readout')?.textContent).toContain('2 requests')
    expect(host.textContent).not.toContain('Low balance')
    expect(host.querySelector('.ov-ring')?.textContent).toContain('50%')
    expect(host.querySelectorAll('.ov-fx')).toHaveLength(4)
  })

  it('says the balance is unavailable instead of inventing one', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(503, {}))
    await render()
    expect(host.textContent).toContain('Balance unavailable')
  })
})
