import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LlmPortalApp from '../../features/llm/LlmPortalApp'
import { ensureFreshSession, getSession } from '../../lib/authStore'
import { jsonResponse } from '../customer/fixtures'

vi.mock('../../lib/authStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/authStore')>()),
  ensureFreshSession: vi.fn(),
  getSession: vi.fn(),
  signOutCurrentUser: vi.fn(async () => {}),
}))

const mockFetch = vi.mocked(globalThis.fetch)

const SESSION = {
  token: 'cognito.jwt.token',
  expiresAt: Date.now() + 3_600_000,
  user: {
    id: 'user-llm-1',
    fullName: 'Ada Lovelace',
    email: 'ada@example.test',
    username: 'ada',
    role: 'customer',
  },
}

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>
let handlers: Record<string, Handler>
let root: Root | null = null
let host: HTMLDivElement

async function flush(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

async function renderLlm(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/llm/*" element={<LlmPortalApp />} />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flush()
}

const byText = (selector: string, pattern: RegExp) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((n) => pattern.test((n.textContent ?? '').trim()))

async function click(el: Element | null | undefined) {
  expect(el, 'element to click').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}

async function setValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  // LlmShell uses useMediaQuery (window.matchMedia), which jsdom lacks; same stub as llmPortalPage.test.tsx.
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  vi.mocked(ensureFreshSession).mockResolvedValue(SESSION)
  vi.mocked(getSession).mockReturnValue(SESSION)
  mockFetch.mockReset()

  let walletBalance = 420.5
  let txList = [
    {
      id: 'tx-1',
      type: 'top_up',
      direction: 'credit',
      amount: 500,
      currency: 'INR',
      status: 'completed',
      description: 'Demo top-up',
      balance_after: 500,
      created_at: '2026-12-10T10:00:00Z',
    },
    {
      id: 'tx-2',
      type: 'llm_usage',
      direction: 'debit',
      amount: 79.5,
      currency: 'INR',
      status: 'completed',
      description: 'LLM inference · groq/openai/gpt-oss-20b (18000 tok)',
      balance_after: 420.5,
      created_at: '2026-12-11T12:00:00Z',
    },
  ]

  handlers = {
    'GET /api/wallet/balance': () =>
      jsonResponse(200, {
        user_id: 'user-llm-1',
        balance: walletBalance,
        currency: 'INR',
        low_balance_alert_level: 'NORMAL',
        updated_at: '2026-12-11T12:00:00Z',
      }),
    'GET /api/wallet/transactions/history': () =>
      jsonResponse(200, {
        user_id: 'user-llm-1',
        transactions: txList,
        count: txList.length,
        limit: 20,
        offset: 0,
      }),
    'GET /api/wallet/payments/config-status': () =>
      jsonResponse(200, {
        configured: false,
        provider: 'paytm',
        env: 'staging',
        missing: ['PAYTM_MID', 'PAYTM_MERCHANT_KEY'],
        table_ready: true,
        max_amount: '100000',
      }),
    'GET /api/wallet/payments/orders': () =>
      jsonResponse(200, { orders: [], table_ready: true }),
    'GET /api/workspace/settings': () =>
      jsonResponse(200, {
        user_id: 'user-llm-1',
        monthly_budget: 2000,
        budget_configured: true,
        spending_alerts_enabled: true,
        weekly_report_enabled: false,
        cors_origins: 'http://localhost:3000',
        current_month_spend: 79.5,
        updated_at: '2026-12-10T10:00:00Z',
      }),
    'POST /api/workspace/settings': (_u, init) => {
      const body = JSON.parse(String(init.body)) as { monthly_budget: number; spending_alerts_enabled: boolean }
      return jsonResponse(200, {
        status: 'success',
        monthly_budget: body.monthly_budget,
        budget_configured: true,
        spending_alerts_enabled: body.spending_alerts_enabled,
        weekly_report_enabled: false,
        cors_origins: 'http://localhost:3000',
        current_month_spend: 79.5,
        updated_at: '2026-12-12T10:00:00Z',
      })
    },
    'GET /api/v1/usage': () =>
      jsonResponse(200, {
        success: true,
        currency: 'INR',
        unbilled_inr: 0.0042,
        requests: 12,
        successful: 11,
        failed: 1,
        input_tokens: 14000,
        output_tokens: 4000,
        cost: 79.5042,
        avg_latency_ms: 420,
        by_model: {
          'groq/openai/gpt-oss-20b': { requests: 12, input_tokens: 14000, output_tokens: 4000, cost: 79.5042 },
        },
      }),
    'GET /api/v1/models': () =>
      jsonResponse(200, {
        object: 'list',
        data: [
          {
            id: 'groq/openai/gpt-oss-20b',
            owned_by: 'groq',
            enabled: true,
            model: 'openai/gpt-oss-20b',
            tags: ['reasoning', 'fast'],
            free: false,
            input_inr_per_1m: 17.34,
            output_inr_per_1m: 36.72,
          },
          {
            id: 'openrouter/nvidia/nemotron-3.5-lightning:free',
            owned_by: 'openrouter',
            enabled: true,
            model: 'nvidia/nemotron-3.5-lightning:free',
            tags: ['fast'],
            free: true,
            input_inr_per_1m: 0,
            output_inr_per_1m: 0,
          },
        ],
      }),
    'POST /api/wallet/transactions': (_u, init) => {
      const body = JSON.parse(String(init.body)) as { amount: number }
      walletBalance += body.amount
      txList = [
        {
          id: 'tx-3',
          type: 'top_up',
          direction: 'credit',
          amount: body.amount,
          currency: 'INR',
          status: 'completed',
          description: 'Demo top-up',
          balance_after: walletBalance,
          created_at: '2026-12-12T10:05:00Z',
        },
        ...txList,
      ]
      return jsonResponse(200, { status: 'success', amount: body.amount, remaining_balance: walletBalance })
    },
  }

  mockFetch.mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost')
    const handler = handlers[`${(init.method ?? 'GET').toUpperCase()} ${url.pathname}`]
    return handler ? handler(url, init) : jsonResponse(404, { error: 'unmocked' })
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('LLM Portal Billing (/llm/billing) & Overview integration', () => {
  it('renders credit balance, LLM spend breakdown, live per-token pricing, and transaction history', async () => {
    await renderLlm('/llm/billing')
    const text = document.body.textContent ?? ''

    expect(text).toContain('Billing & credits')
    expect(text).toContain('₹420.50')
    expect(text).toContain('groq/openai/gpt-oss-20b')
    expect(text).toContain('₹17.34')
    expect(text).toContain('Free pool')
    expect(text).toContain('Demo top-up')
    expect(text).toContain('LLM usage')

    // Filter transactions to Charges only
    await click(byText('button', /Charges · 1/))
    expect(document.body.textContent ?? '').toContain('LLM inference')
    expect(document.body.textContent ?? '').not.toContain('Demo top-up')

    // Filter pricing table to Free endpoints only
    await click(byText('button', /^Free$/))
    expect(document.body.textContent ?? '').toContain('nemotron-3.5-lightning:free')
  })

  it('adds credits via preset amount and refreshes wallet balance and ledger', async () => {
    await renderLlm('/llm/billing')
    await click(byText('button', /Add credits/))
    await click(byText('button', /₹500/))
    await click(document.querySelector('form.cx-form button[type="submit"]'))

    const text = document.body.textContent ?? ''
    expect(text).toContain('₹500.00 added to your wallet')
    expect(text).toContain('₹920.50')
  })

  it('shows validation and server errors inside the Add credits dialog', async () => {
    handlers['POST /api/wallet/transactions'] = () =>
      jsonResponse(403, { detail: 'Wallet top-ups are not self-service yet. Please contact Inferxe support to add funds.' })

    await renderLlm('/llm/billing')
    await click(byText('button', /Add credits/))
    await click(document.querySelector('form.cx-form button[type="submit"]'))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Enter a valid amount')

    await click(byText('button', /₹500/))
    await click(document.querySelector('form.cx-form button[type="submit"]'))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Wallet top-ups are not self-service yet')
  })

  it('updates monthly spend limit from billing page', async () => {
    await renderLlm('/llm/billing')
    await click(byText('button', /^Edit$/))
    const input = document.querySelector<HTMLInputElement>('form.cx-form input[placeholder="2500"]')!
    await setValue(input, '3500')
    await click(byText('button', /Save limit/))

    expect(document.body.textContent ?? '').toContain('₹3,500.00')
  })

  it('wires OverviewPage Add credits link to /llm/billing?add=money and displays real usage stats', async () => {
    await renderLlm('/llm')
    const text = document.body.textContent ?? ''
    expect(text).toContain('₹420.50')
    expect(text).toContain('18,000')
    expect(text).toContain('12')
    expect(text).toContain('groq/openai/gpt-oss-20b')

    const addLink = byText('a', /Add credits/)
    expect(addLink?.getAttribute('href')).toBe('/llm/billing?add=money')
  })
})
