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

  it('shows the wallet balance, the count of enabled models, and empty usage sections', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/wallet/balance')) return jsonResponse(200, { balance: 2450, currency: 'INR' })
      if (url.includes('/api/v1/inference/models'))
        return jsonResponse(200, {
          default_model: 'a/x',
          models: [
            { id: 'a/x', provider: 'nvidia', enabled: true },
            { id: 'groq/y', provider: 'groq', enabled: true },
            { id: 'cerebras/z', provider: 'cerebras', enabled: false },
          ],
        })
      return jsonResponse(404, {})
    })
    await render()
    const text = host.textContent ?? ''
    expect(text).toContain('₹2,450.00')
    expect(text).toContain('2 models available')
    expect(host.querySelectorAll('.ov-stat__value')).toHaveLength(4)
    expect([...host.querySelectorAll('.ov-stat__value')].slice(1).map((el) => el.textContent)).toEqual(['—', '—', '—'])
    expect(host.querySelectorAll('.ov-empty')).toHaveLength(3)
    expect(host.querySelector('.ov-step.is-done')?.textContent).toContain('Add credits')
  })

  it('says the balance is unavailable instead of inventing one', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(503, {}))
    await render()
    expect(host.textContent).toContain('Balance unavailable')
    expect(host.querySelector('.ov-step.is-done')).toBeNull()
  })
})
