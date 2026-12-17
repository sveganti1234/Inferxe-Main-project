import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import OrdersHistoryPage from '../../features/llm/pages/OrdersHistoryPage'
import type { InferenceUsageRecord, UsageSummary } from '../../features/llm/data/chatClient'
import type { WalletTransactionPage } from '../../features/llm/data/ordersHistoryClient'
import { fetchUsage } from '../../features/llm/data/chatClient'
import { fetchPaymentOrders, fetchWalletTransactionPage } from '../../features/llm/data/ordersHistoryClient'

vi.mock('../../features/llm/data/chatClient', () => ({ fetchUsage: vi.fn() }))
vi.mock('../../features/llm/data/ordersHistoryClient', () => ({
  fetchPaymentOrders: vi.fn(),
  fetchWalletTransactionPage: vi.fn(),
}))

const successfulRecord: InferenceUsageRecord = {
  id: 'order-0001',
  createdAt: '2026-12-10T10:00:00Z',
  model: 'qwen/qwen3',
  provider: 'OpenRouter',
  inputTokens: 20,
  outputTokens: 30,
  totalTokens: 50,
  latencyMs: 1200,
  status: 'success',
  cost: 0.125,
  errorMessage: null,
}

const failedRecord: InferenceUsageRecord = {
  ...successfulRecord,
  id: 'order-0002',
  status: 'failed',
  errorMessage: 'Provider request failed [REDACTED]',
}

const summary: UsageSummary = {
  requests: 2,
  successful: 1,
  failed: 1,
  inputTokens: 40,
  outputTokens: 60,
  tokens: 100,
  cost: 0.25,
  avgLatencyMs: 1200,
  records: [failedRecord, successfulRecord],
}

const transactions: WalletTransactionPage = {
  transactions: [{
    id: 'tx-0001',
    type: 'top_up',
    direction: 'credit',
    amount: 500,
    currency: 'INR',
    status: 'completed',
    description: 'Wallet credit',
    balanceAfter: 500,
    createdAt: '2026-12-11T12:00:00Z',
  }],
  count: 1,
  limit: 20,
  offset: 0,
}

let root: Root | null = null
let host: HTMLDivElement

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function renderPage() {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter><OrdersHistoryPage /></MemoryRouter>)
  })
  await flush()
}

beforeEach(() => {
  vi.mocked(fetchUsage).mockResolvedValue(summary)
  vi.mocked(fetchWalletTransactionPage).mockResolvedValue(transactions)
  vi.mocked(fetchPaymentOrders).mockResolvedValue({
    orders: [{
      order_id: 'paytm-0001',
      amount: '500.00',
      currency: 'INR',
      status: 'success',
      created_at: '2026-12-11T12:00:00Z',
      credited_at: '2026-12-11T12:01:00Z',
    }],
    table_ready: true,
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.clearAllMocks()
})

describe('LLM Orders & History page', () => {
  it('shows real inference summary and opens request details', async () => {
    await renderPage()

    expect(host.textContent).toContain('Total Orders')
    expect(host.textContent).toContain('100')
    expect(host.querySelector('[aria-label="View details for order order-0002"]')).not.toBeNull()
    expect(host.textContent).toContain('Usage only')

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="View details for order order-0002"]')!.click()
    })
    expect(host.textContent).toContain('Inference order details')
    expect(host.textContent).toContain('Input tokens')
    expect(host.textContent).toContain('Recorded at')
    expect(host.textContent).toContain('Provider request failed [REDACTED]')
  })

  it('shows wallet transactions and verified payment orders in the payment tab', async () => {
    await renderPage()

    await act(async () => {
      host.querySelector<HTMLButtonElement>('#llm-payments-tab')!.click()
    })
    await flush()

    expect(fetchWalletTransactionPage).toHaveBeenCalledWith(20, 0, expect.any(AbortSignal))
    expect(fetchPaymentOrders).toHaveBeenCalled()
    expect(host.textContent).toContain('Wallet credit')
    expect(host.textContent).toContain('paytm-0001')
    expect(host.textContent).toContain('Paytm')
  })

  it('filters inference records by status and renders the empty state when no records exist', async () => {
    await renderPage()

    const status = host.querySelector<HTMLSelectElement>('select')!
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(status, 'success')
      status.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toContain('1 matching')
    expect(host.querySelector('[aria-label="View details for order order-0001"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="View details for order order-0002"]')).toBeNull()

    vi.mocked(fetchUsage).mockResolvedValueOnce({ ...summary, requests: 0, successful: 0, failed: 0, tokens: 0, cost: 0, records: [] })
    await act(async () => host.querySelector<HTMLButtonElement>('header button')!.click())
    await flush()
    expect(host.textContent).toContain('No inference records yet.')
  })

  it('reports an unavailable inference service instead of displaying invented records', async () => {
    vi.mocked(fetchUsage).mockRejectedValueOnce(new Error('Usage is unavailable.'))
    await renderPage()

    expect(host.textContent).toContain('Usage is unavailable.')
    expect(host.textContent).toContain('Inference history is unavailable.')
    expect(host.textContent).not.toContain('order-0001')
  })
})
