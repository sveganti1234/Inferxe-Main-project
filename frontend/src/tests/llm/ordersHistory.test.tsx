import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import OrdersHistoryPage from '../../features/llm/pages/OrdersHistoryPage'
import type { InferenceUsageRecord, UsageSummary } from '../../features/llm/data/chatClient'
import type { WalletTransactionPage } from '../../features/llm/data/ordersHistoryClient'
import { fetchUsage } from '../../features/llm/data/chatClient'
import {
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  fetchWalletTransactionPage,
} from '../../features/llm/data/ordersHistoryClient'

vi.mock('../../features/llm/data/chatClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/llm/data/chatClient')>()
  return {
    ...actual,
    fetchUsage: vi.fn(),
  }
})

vi.mock('../../features/llm/data/ordersHistoryClient', () => ({
  fetchPaymentOrders: vi.fn(),
  fetchPaymentOrderStatus: vi.fn(),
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
  createdAt: '2026-12-11T10:00:00Z',
  model: 'meta-llama/llama-3.3-70b',
  provider: 'Groq',
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  latencyMs: 450,
  cost: 0.0025,
  status: 'failed',
  errorMessage: 'Provider request failed [REDACTED]',
}

const interruptedRecord: InferenceUsageRecord = {
  ...successfulRecord,
  id: 'order-0003',
  createdAt: '2026-12-12T10:00:00Z',
  model: 'deepseek/deepseek-r1',
  provider: 'OpenRouter',
  inputTokens: 40,
  outputTokens: 10,
  totalTokens: 50,
  latencyMs: null,
  cost: 0.5,
  status: 'interrupted',
  errorMessage: null,
}

const summary: UsageSummary = {
  requests: 2,
  successful: 1,
  failed: 1,
  inputTokens: 120,
  outputTokens: 80,
  tokens: 200,
  cost: 0.1275,
  avgLatencyMs: 825,
  records: [failedRecord, successfulRecord],
}

const transactions: WalletTransactionPage = {
  transactions: [
    {
      id: 'tx-0001',
      type: 'top_up',
      direction: 'credit',
      amount: 500,
      currency: 'INR',
      status: 'completed',
      description: 'Wallet credit',
      balanceAfter: 500,
      createdAt: '2026-12-11T12:00:00Z',
    },
    {
      id: 'tx-0002',
      type: 'llm_usage',
      direction: 'debit',
      amount: 25,
      currency: 'INR',
      status: 'completed',
      description: 'LLM inference usage',
      balanceAfter: 475,
      createdAt: '2026-12-12T12:00:00Z',
      usageCategory: 'LLM',
      transactionReference: 'ref-llm-01',
    },
  ],
  count: 2,
  limit: 20,
  offset: 0,
}

let root: Root | null = null
let host: HTMLDivElement

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

function setSelectValue(selector: string, value: string) {
  const select = host.querySelector<HTMLSelectElement>(selector)!
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
  setter.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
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
  window.localStorage.clear()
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
      gateway_txn_id: 'TXN123456',
    }],
    table_ready: true,
  })
  vi.mocked(fetchPaymentOrderStatus).mockResolvedValue({
    order_id: 'paytm-pending',
    amount: '250.00',
    currency: 'INR',
    status: 'success',
    created_at: '2026-12-12T10:00:00Z',
    credited_at: '2026-12-12T10:02:00Z',
    gateway_txn_id: 'TXN999',
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.clearAllMocks()
})

describe('LLM Orders & History page', () => {
  it('shows real inference summary and opens request details without a permanent refresh banner', async () => {
    await renderPage()

    expect(host.textContent).toContain('Total Orders')
    expect(host.textContent).toContain('200')
    expect(host.textContent).toContain('50% success rate')
    expect(host.textContent).toContain('Usage only')
    expect(host.textContent).not.toContain('History refreshed from the inference service.')
    expect(host.querySelector('[aria-label="View details for order order-0002"]')).not.toBeNull()

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="View details for order order-0002"]')!.click()
    })
    expect(host.textContent).toContain('Inference order details')
    expect(host.textContent).toContain('Input tokens')
    expect(host.textContent).toContain('Recorded at')
    expect(host.textContent).toContain('Provider request failed [REDACTED]')
    expect(host.textContent).toContain('Try model in Playground')
  })

  it('shows transient confirmation when user manually refreshes', async () => {
    await renderPage()

    await act(async () => {
      host.querySelector<HTMLButtonElement>('header button')!.click()
    })
    await flush()

    expect(host.textContent).toContain('History refreshed from the inference service.')
  })

  it('filters inference records by status, dynamic model dropdown, and supports sorting', async () => {
    vi.mocked(fetchUsage).mockResolvedValueOnce({
      ...summary,
      requests: 3,
      records: [failedRecord, successfulRecord, interruptedRecord],
    })
    await renderPage()

    // Status filter: interrupted
    await act(async () => setSelectValue('[aria-label="Filter by status"]', 'interrupted'))
    expect(host.textContent).toContain('1 matching')
    expect(host.querySelector('[aria-label="View details for order order-0003"]')).not.toBeNull()

    // Clear and filter by model
    await act(async () => {
      const clearBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Clear'))!
      clearBtn.click()
    })
    expect(host.textContent).toContain('3 matching')

    await act(async () => setSelectValue('[aria-label="Filter by model"]', 'meta-llama/llama-3.3-70b'))
    expect(host.textContent).toContain('1 matching')
    expect(host.querySelector('[aria-label="View details for order order-0002"]')).not.toBeNull()

    // Clear and sort by highest cost -> order-0003 (0.5) should come first
    await act(async () => {
      const clearBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Clear'))!
      clearBtn.click()
    })
    await act(async () => setSelectValue('[aria-label="Sort inference records"]', 'cost_desc'))
    const firstRowId = host.querySelector('tbody tr code')?.textContent
    expect(firstRowId).toContain('order-0003')
  })

  it('renders the empty state when no inference records exist', async () => {
    await renderPage()

    vi.mocked(fetchUsage).mockResolvedValueOnce({
      ...summary,
      requests: 0,
      successful: 0,
      failed: 0,
      tokens: 0,
      cost: 0,
      avgLatencyMs: null,
      records: [],
    })
    await act(async () => host.querySelector<HTMLButtonElement>('header button')!.click())
    await flush()
    expect(host.textContent).toContain('No inference records yet.')
  })

  it('shows wallet transactions with direction filter and checks pending Paytm payment orders', async () => {
    vi.mocked(fetchPaymentOrders).mockResolvedValueOnce({
      orders: [{
        order_id: 'paytm-pending',
        amount: '250.00',
        currency: 'INR',
        status: 'pending',
        created_at: '2026-12-12T10:00:00Z',
        credited_at: null,
      }],
      table_ready: true,
    })

    await renderPage()

    await act(async () => {
      host.querySelector<HTMLButtonElement>('#llm-payments-tab')!.click()
    })
    await flush()

    expect(fetchWalletTransactionPage).toHaveBeenCalledWith(20, 0, expect.any(AbortSignal))
    expect(fetchPaymentOrders).toHaveBeenCalled()
    expect(host.textContent).toContain('Wallet credit')
    expect(host.textContent).toContain('LLM inference usage')
    expect(host.textContent).toContain('paytm-pending')
    expect(host.textContent).toContain('Paytm')
    expect(host.textContent).toContain('Credits (this page)')

    // Filter wallet transactions to Credits only
    await act(async () => {
      const creditsBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Credits ('))!
      creditsBtn.click()
    })
    expect(host.textContent).toContain('Wallet credit')
    expect(host.textContent).not.toContain('LLM inference usage')

    // Check status of pending payment order
    await act(async () => {
      const checkBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Check status'))!
      checkBtn.click()
    })
    await flush()
    expect(fetchPaymentOrderStatus).toHaveBeenCalledWith('paytm-pending')
    expect(host.textContent).toContain('Payment order paytm-pending confirmed.')
  })

  it('reports an unavailable inference service instead of displaying invented records', async () => {
    vi.mocked(fetchUsage).mockRejectedValueOnce(new Error('Usage is unavailable.'))
    await renderPage()

    expect(host.textContent).toContain('Usage is unavailable.')
    expect(host.textContent).toContain('Inference history is unavailable.')
    expect(host.textContent).not.toContain('order-0001')
  })
})
