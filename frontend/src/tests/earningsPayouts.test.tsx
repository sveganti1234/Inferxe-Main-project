/** Earnings & Payouts: combined totals are GPU + LLM, time prices agree, filters apply, and Mark Paid pays the chosen settlement. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('../lib/authStore', async (original) => ({ ...(await original<typeof import('../lib/authStore')>()), getSession: () => ({ token: 't', user: {} }) }))

import EarningsPayouts, { timeRates } from '../components/dashboard/EarningsPayouts'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)
const P1 = '11111111-1111-4111-8111-111111111111'
const settlement = (id: string, status: 'pending' | 'paid') => ({
  id, settlement_no: `GPU-202611-${id}`, portal: 'gpu', provider_id: P1, provider_name: 'Yotta', period_start: '2026-11-01',
  gross: 100, platform_fee: 12, net: 88, status, paid_at: status === 'paid' ? '2026-12-02T00:00:00Z' : null,
})
const payload = () => ({
  ok: true,
  fee_rate: 0.12,
  gpu: [
    { month: '2026-11', provider_id: P1, provider_name: 'Yotta', gpu_model: 'L4', gross: 100, awaiting: 41, runs: 2, run_seconds: 3600, billed_seconds: 7200 },
    { month: '2026-12', provider_id: null, provider_name: null, gpu_model: 'H100', gross: 50, awaiting: 0, runs: 1, run_seconds: 60, billed_seconds: 3600 },
  ],
  llm: [{ month: '2026-12', model: 'groq/x', upstream: 'groq', requests: 3, failed: 1, input_tokens: 10, output_tokens: 20, exec_ms: 4000, revenue: 25, margin: 3.26 }],
  gpu_rates: [{ listing_id: 'L1', name: 'NVIDIA L4', gpu_model: 'L4', provider_name: 'Yotta', hourly_price: 72, status: 'available' }],
  providers: [{ id: P1, name: 'Yotta' }],
  settlements: [settlement('A', 'pending'), settlement('B', 'paid')],
  settlements_ready: true,
  warnings: [],
})

const CATALOG = [
  { id: 'groq/x', provider: 'groq', enabled: true, free: false, input_inr_per_1m: 9, output_inr_per_1m: 45 },
  { id: 'openrouter/google/gemma-4-31b-it:free', provider: 'openrouter', enabled: true, free: true, input_inr_per_1m: 0, output_inr_per_1m: 0 },
  { id: 'nvidia/nemotron-3.5-bolt-e4b', provider: 'nvidia', enabled: true, free: false, input_inr_per_1m: 0, output_inr_per_1m: 0 },
]
let posts: string[]
let host: HTMLElement
let root: Root

beforeEach(async () => {
  posts = []
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  mockFetch.mockReset()
  mockFetch.mockImplementation(async (input, init) => {
    if (init?.method === 'POST') posts.push(String(input))
    if (String(input).includes('/api/v1/admin/llm/models')) return jsonResponse(200, { success: true, models: CATALOG })
    return jsonResponse(200, payload())
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(<EarningsPayouts />))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const metric = (label: string) =>
  [...host.querySelectorAll('.mw-metric')].find((m) => m.querySelector('.mw-metric-top span')?.textContent === label)?.querySelector('strong')?.textContent
const tab = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === name)!

describe('Earnings & Payouts', () => {
  it('adds GPU gross and LLM revenue once each, and takes 12% of GPU gross as the fee', () => {
    expect(metric('Total Gross Earnings')).toBe('₹175.00')
    expect(metric('Total Net Payout')).toBe('₹132.00')
    expect(metric('Pending Payout')).toBe('₹88.00')
    expect(metric('Total Platform Fees')).toBe('₹21.26')
  })

  it('filters GPU earnings by provider, including usage no provider can be paid for', async () => {
    await act(async () => tab('GPU Earnings').click())
    expect(metric('Gross Earnings')).toBe('₹150.00')
    const provider = host.querySelector<HTMLSelectElement>('[aria-label="Provider"]')!
    await act(async () => {
      provider.value = '__none__'
      provider.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(metric('Gross Earnings')).toBe('₹50.00')
    expect(metric('Platform Fee (12%)')).toBe('₹6.00')
  })

  it('shows per-second, per-minute and per-hour prices that agree with the hourly rate', async () => {
    expect(timeRates(72)).toEqual({ perSecond: 0.02, perMinute: 1.2, perHour: 72 })
    await act(async () => tab('GPU Earnings').click())
    expect(host.textContent).toContain('₹0.0200')
    expect(host.textContent).toContain('₹1.20')
  })

  it('lists every integrated model, unused NVIDIA and free ones included, and labels them', async () => {
    await act(async () => tab('LLM Earnings').click())
    const rows = [...host.querySelectorAll('tr')].map((tr) => tr.textContent ?? '')
    const row = (id: string) => rows.find((t) => t.startsWith(id))
    expect(row('groq/x')).toContain('Paid')
    expect(row('groq/x')).toContain('₹9.00 / ₹45.00')
    expect(row('openrouter/google/gemma-4-31b-it:free')).toContain('Free')
    expect(row('nvidia/nemotron-3.5-bolt-e4b')).toContain('Unpriced')
    expect(row('nvidia/nemotron-3.5-bolt-e4b')).toContain('Enabled')
    expect(metric('Inference Requests')).toBe('3')
  })

  it('Mark Paid pays only the chosen pending settlement', async () => {
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.trim() === 'Mark Paid')
    expect(buttons).toHaveLength(1)
    await act(async () => buttons[0].click())
    expect(posts).toEqual(['/api/admin/data/earnings/settlements/A/paid'])
  })
})
