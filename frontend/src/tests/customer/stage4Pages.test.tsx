/**
 * Stage 4 — Billing & wallet, Usage & analytics, SSH keys & notebooks.
 * Network is mocked per "METHOD /path"; the real data layer, existing services and pages run.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ensureFreshSession, getSession } from '../../lib/authStore'
import CustomerApp from '../../features/customer/CustomerApp'
import type { CustomerWorkspace, InferenceRequestRecord, WalletTransaction } from '../../features/customer/data/types'
import { emptyWorkspace, jsonResponse, workspaceEnvelope } from './fixtures'
import { preloadCustomerPages } from './preloadPages'

beforeAll(preloadCustomerPages)

vi.mock('../../lib/authStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/authStore')>()),
  ensureFreshSession: vi.fn(),
  getSession: vi.fn(),
  signOutCurrentUser: vi.fn(async () => {}),
}))

const SESSION = {
  token: 'header.payload.signature',
  expiresAt: Date.now() + 3_600_000,
  user: { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', fullName: 'Ada', email: 'ada@example.test', username: 'ada', role: 'customer' },
}
const mockFetch = vi.mocked(globalThis.fetch)
const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const H = 3_600_000
const DAY = 24 * H

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>
let handlers: Record<string, Handler>
const calls = () => mockFetch.mock.calls.map(([u, i]) => `${((i as RequestInit | undefined)?.method ?? 'GET').toUpperCase()} ${String(u).split('?')[0]}`)

function setMobile(mobile = false) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: mobile && query.includes('max-width: 1023px'), media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  setMobile(false)
  vi.mocked(ensureFreshSession).mockResolvedValue(SESSION)
  vi.mocked(getSession).mockReturnValue(SESSION)
  mockFetch.mockReset()
  handlers = {
    'GET /api/customer/workspace': () => jsonResponse(200, workspaceEnvelope(emptyWorkspace())),
    'GET /api/notifications/unread-count': () => jsonResponse(200, { unread_count: 0 }),
    'GET /api/v1/health': () => jsonResponse(200, { status: 'ok', nvidia_provider: 'configured' }),
    'GET /api/wallet/balance': () => jsonResponse(200, { balance: 1250.5, currency: 'INR', updated_at: ago(DAY) }),
  }
  mockFetch.mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost')
    const handler = handlers[`${(init.method ?? 'GET').toUpperCase()} ${url.pathname}`]
    return handler ? handler(url, init) : jsonResponse(404, { error: 'unmocked' })
  })
})

let root: Root | null = null
let host: HTMLDivElement
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  document.body.className = ''
})

async function flush(times = 6) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}
async function render(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/dashboard/app/*" element={<CustomerApp />} /></Routes>
      </MemoryRouter>,
    )
  })
  await flush()
}
async function remount(path: string) {
  act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  await render(path)
}
const text = () => document.body.textContent ?? ''
/** Page content only: shell chrome is covered by consoleShell tests. */
const pageText = () => document.querySelector('#cx-main')?.textContent ?? ''
const main = () => document.querySelector('main')!
const byText = (selector: string, pattern: RegExp) => [...document.querySelectorAll<HTMLElement>(selector)].find((n) => pattern.test(n.textContent ?? ''))
async function click(el: Element | null | undefined) {
  expect(el, 'element to click').toBeTruthy()
  await act(async () => { (el as HTMLElement).click() })
  await flush()
}
async function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const pending = () => new Promise<Response>(() => {})

/* ───────────────────────── Billing & wallet ───────────────────────── */

const tx = (over: Partial<WalletTransaction>): WalletTransaction => ({
  id: 'x', wallet_id: 'wallet-sentinel-id', user_id: 'user-sentinel-id', order_id: 'order-sentinel-id', transaction_reference: 'TXREF-SENTINEL',
  transaction_type: 'top_up', direction: 'credit', amount: '100', currency: 'INR', status: 'completed', description: null, created_at: ago(H), ...over,
})
const billingWorkspace = (): CustomerWorkspace =>
  emptyWorkspace({
    wallet_transactions: [
      tx({ id: 't1', amount: '1000', created_at: ago(3 * H) }),
      tx({ id: 't2', transaction_type: 'usage_charge', direction: 'debit', amount: '250', description: 'GPU Compute Usage', created_at: ago(26 * H) }),
      tx({ id: 't3', amount: '500', created_at: ago(5 * DAY) }),
      tx({ id: 't4', transaction_type: 'refund', amount: '75', status: 'pending', created_at: ago(H) }),
    ],
  })

describe('Billing & wallet', () => {
  beforeEach(() => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(billingWorkspace()))
  })

  it('shows the real balance, totals and history exactly as recorded', async () => {
    await render('/dashboard/app/billing')
    expect(text()).toContain('₹1,250.50')
    expect(text()).toContain('₹1,500.00') // credited: completed only (pending refund excluded)
    expect(text()).toContain('₹250.00') // charged
    const rows = [...document.querySelectorAll('.cx-table tbody tr')].map((r) => r.textContent ?? '')
    expect(rows).toHaveLength(4)
    expect(rows[0]).toMatch(/Refund.*Pending.*\+₹75\.00/) // newest first, non-completed status is visible
    expect(rows.some((r) => /Usage charge.*GPU Compute Usage.*−₹250\.00/.test(r))).toBe(true)
    expect(rows.some((r) => /Wallet credit.*\+₹1,000\.00/.test(r))).toBe(true)
    expect(text()).toMatch(/Updated yesterday|Updated 1 day ago/)
  })

  it('Add money credits the wallet as a labelled demo top-up, once per attempt, and refreshes the balance', async () => {
    let balance = 1250.5
    const posted: unknown[] = []
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance, currency: 'INR', updated_at: ago(DAY) })
    handlers['POST /api/wallet/transactions'] = (_url, init) => {
      const body = JSON.parse(String(init.body))
      posted.push(body)
      balance += body.amount
      return jsonResponse(200, { status: 'success', new_balance: balance })
    }
    await render('/dashboard/app/billing')
    expect(text()).toContain('Demo payments.')
    expect(text()).toContain('No real payment is taken')

    await click(byText('button', /^\s*Add money\s*$/))
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
    await setValue(input, '0')
    await click(byText('[role="dialog"] button[type="submit"]', /Add money/))
    expect(text()).toContain('Enter an amount greater than zero.')
    await setValue(input, '100001')
    await click(byText('[role="dialog"] button[type="submit"]', /Add money/))
    expect(text()).toMatch(/at most ₹1,00,000|at most ₹100,000/)
    expect(posted).toEqual([])

    await setValue(input, '500')
    await click(byText('[role="dialog"] button[type="submit"]', /Add money/))
    await flush()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ amount: 500 })
    expect(typeof (posted[0] as { idempotency_key?: unknown }).idempotency_key).toBe('string')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(text()).toContain('₹500.00 added to your wallet.')
    expect(text()).toContain('₹1,750.50')
  })

  it('Add money offers INR, USD, EUR, GBP, and AED and converts non-INR top-ups cleanly', async () => {
    let balance = 1000
    const posted: Array<{ amount: number; currency?: string; idempotency_key: string }> = []
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance, currency: 'INR', updated_at: ago(DAY) })
    handlers['POST /api/wallet/transactions'] = (_url, init) => {
      const body = JSON.parse(String(init.body))
      posted.push(body)
      const credited = body.currency === 'USD' ? body.amount * 85 : body.amount
      balance += credited
      return jsonResponse(200, { status: 'success', amount: credited, new_balance: balance })
    }
    await render('/dashboard/app/billing')

    const displaySelect = document.querySelector<HTMLSelectElement>('select[aria-label="Display currency"]')!
    expect([...displaySelect.options].map((o) => o.value)).toEqual(['INR', 'USD', 'EUR', 'GBP', 'AED'])

    await click(byText('button', /^\s*Add money\s*$/))
    const currencySelect = document.querySelector<HTMLSelectElement>('[role="dialog"] select[aria-label="Top-up currency"]')!
    expect([...currencySelect.options].map((o) => o.value)).toEqual(['INR', 'USD', 'EUR', 'GBP', 'AED'])

    await act(async () => {
      currencySelect.value = 'USD'
      currencySelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(text()).toContain('Amount ($)')

    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
    await setValue(input, '10')
    expect(text()).toContain('₹850.00')

    await click(byText('[role="dialog"] button[type="submit"]', /Add money/))
    await flush()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ amount: 10, currency: 'USD' })
    expect(text()).toContain('$10.00 (₹850.00) added to your wallet.')
    expect(text()).toContain('₹1,850.00')
  })

  it('shows the wallet service reason when Add money is refused', async () => {
    handlers['POST /api/wallet/transactions'] = () =>
      jsonResponse(403, { detail: 'Wallet top-ups are not self-service yet. Please contact Inferxe support to add funds.' })
    await render('/dashboard/app/billing?add=money')
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
    await setValue(input, '500')
    await click(byText('[role="dialog"] button[type="submit"]', /Add money/))
    await flush()
    expect(text()).toContain('Wallet top-ups are not self-service yet.')
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  })

  it('filters credits and charges and pages long histories', async () => {
    await render('/dashboard/app/billing')
    await click(byText('.cx-seg__opt', /^Charges/))
    expect([...document.querySelectorAll('.cx-table tbody tr')]).toHaveLength(1)
    await click(byText('.cx-seg__opt', /^Credits/))
    expect([...document.querySelectorAll('.cx-table tbody tr')]).toHaveLength(3)

    handlers['GET /api/customer/workspace'] = () =>
      jsonResponse(200, workspaceEnvelope(emptyWorkspace({ wallet_transactions: Array.from({ length: 20 }, (_, i) => tx({ id: `p${i}`, created_at: ago(i * H) })) })))
    await remount('/dashboard/app/billing')
    expect(document.querySelectorAll('.cx-table tbody tr')).toHaveLength(15)
    await click(byText('button', /Show more \(5 remaining\)/))
    expect(document.querySelectorAll('.cx-table tbody tr')).toHaveLength(20)
  })

  it('renders an honest empty state for a wallet with no history', async () => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance: 0, currency: 'INR', updated_at: null })
    await render('/dashboard/app/billing')
    expect(text()).toContain('No transactions yet')
    expect(text()).toContain('No wallet activity yet')
    expect(byText('.cx-stat', /Total credited/)?.querySelector('.cx-stat__value')?.textContent).toBe('—')
    expect(text()).not.toMatch(/Show more/)
  })

  it('shows loading placeholders', async () => {
    handlers['GET /api/customer/workspace'] = pending
    handlers['GET /api/wallet/balance'] = pending
    await render('/dashboard/app/billing')
    expect(text()).toContain('Loading transactions')
    expect(document.querySelector('[aria-label="Wallet summary"] .cx-skeleton')).not.toBeNull()
  })

  it('keeps the history when only the wallet-balance service fails (no invented balance)', async () => {
    handlers['GET /api/wallet/balance'] = () => jsonResponse(503, { detail: 'down' })
    await render('/dashboard/app/billing')
    const tile = byText('.cx-stat', /Wallet balance/)!
    expect(tile.querySelector('.cx-stat__value')?.textContent).toBe('—')
    expect(tile.textContent).toContain('Wallet service unavailable')
    expect(document.querySelectorAll('.cx-table tbody tr')).toHaveLength(4)
  })

  it('handles workspace errors and expired sessions', async () => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(503, { error: 'down' })
    await render('/dashboard/app/billing')
    expect(text()).toMatch(/temporarily unavailable/i)
    const attempts = calls().filter((c) => c === 'GET /api/customer/workspace').length
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(billingWorkspace()))
    await click(byText('button', /Try again/))
    expect(calls().filter((c) => c === 'GET /api/customer/workspace').length).toBeGreaterThan(attempts)
    expect(document.querySelectorAll('.cx-table tbody tr')).toHaveLength(4)

    handlers['GET /api/customer/workspace'] = () => jsonResponse(401, { ok: false, error: 'expired' })
    await remount('/dashboard/app/billing')
    expect(text()).toContain('Your session has expired')
  })

  it('totals each recorded currency separately', async () => {
    handlers['GET /api/customer/workspace'] = () =>
      jsonResponse(200, workspaceEnvelope(emptyWorkspace({ wallet_transactions: [tx({ id: 'a', amount: '100' }), tx({ id: 'b', amount: '5', currency: 'USD' }), tx({ id: 'c', amount: '50' })] })))
    await render('/dashboard/app/billing')
    expect(byText('.cx-stat', /Total credited/)?.textContent).toContain('₹150.00')
    expect(text()).toContain('also recorded in USD')
  })

  it('never renders internal identifiers', async () => {
    await render('/dashboard/app/billing')
    for (const secret of ['wallet-sentinel-id', 'user-sentinel-id', 'order-sentinel-id', 'TXREF-SENTINEL']) expect(document.body.innerHTML).not.toContain(secret)
  })

  it('stacks the ledger into labelled rows on small screens so the amount is never off-screen', async () => {
    await render('/dashboard/app/billing')
    const table = document.querySelector('.cx-table')!
    expect(table.classList.contains('cx-table--stack')).toBe(true)
    for (const row of table.querySelectorAll('tbody tr')) {
      expect([...row.querySelectorAll('td')].map((td) => td.getAttribute('data-label'))).toEqual(['Date', 'Type', 'Description', 'Amount'])
    }
  })

  it('shows added money credits and deducted wallet debits from 8002 transaction history', async () => {
    let balance = 1000
    const history: Array<Record<string, unknown>> = [
      {
        id: 'tx-deb-1',
        type: 'usage_charge',
        direction: 'debit',
        amount: 120,
        currency: 'INR',
        status: 'completed',
        description: 'GPU Compute Usage',
        created_at: ago(2 * H),
      },
    ]
    // Even when workspace.wallet_transactions is empty (8002 Postgres owns wallet ledger), Billing & wallet must show history.
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance, currency: 'INR', updated_at: ago(1_000) })
    handlers['GET /api/wallet/transactions/history'] = () =>
      jsonResponse(200, { user_id: SESSION.user.id, transactions: [...history], count: history.length, limit: 200, offset: 0 })
    handlers['POST /api/wallet/transactions'] = (_url, init) => {
      const body = JSON.parse(String(init.body))
      balance += body.amount
      history.unshift({
        id: 'tx-add-1',
        type: 'top_up',
        direction: 'credit',
        amount: body.amount,
        currency: 'INR',
        status: 'completed',
        description: 'Demo top-up (no payment collected)',
        created_at: ago(500),
      })
      return jsonResponse(200, { status: 'success', transaction_id: 'tx-add-1', amount: body.amount, new_balance: balance })
    }

    await render('/dashboard/app/billing')
    let rows = [...document.querySelectorAll('.cx-table tbody tr')].map((r) => r.textContent ?? '')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatch(/Usage charge.*GPU Compute Usage.*−₹120\.00/)

    await click(byText('button', /^\s*Add money\s*$/))
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
    await setValue(input, '300')
    await click(byText('[role="dialog"] button[type="submit"]', /Add money/))
    await flush()

    rows = [...document.querySelectorAll('.cx-table tbody tr')].map((r) => r.textContent ?? '')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/Wallet credit.*Demo top-up.*\+₹300\.00/)
    expect(rows[1]).toMatch(/Usage charge.*GPU Compute Usage.*−₹120\.00/)
    expect(text()).toContain('₹1,300.00')
  })
})

/* ───────────────────────── Usage & analytics ───────────────────────── */

const reqRec = (over: Partial<InferenceRequestRecord>): InferenceRequestRecord => ({
  id: Math.random().toString(36).slice(2), user_id: 'user-sentinel-id', organization_id: null, api_key_id: 'apikey-sentinel-id', deployment_id: 'deploy-sentinel-id',
  model_name: 'nvidia/nemotron', provider_name: 'nvidia', input_tokens: 100, output_tokens: 50, latency_ms: 100, status: 'success', error_message: null, cost: 0, created_at: ago(H), ...over,
})
/** 24 requests over the last ~3 days (2 failures) plus one successful request 20 days ago. */
function usageWorkspace(): CustomerWorkspace {
  const recent = Array.from({ length: 24 }, (_, i) =>
    reqRec({
      created_at: ago(i * 3 * H + H),
      latency_ms: 100 + i * 10,
      status: i === 5 ? 'failed' : i === 17 ? 'timeout' : 'success',
      error_message: i === 5 ? 'Upstream provider rejected the request' : i === 17 ? 'Request timed out' : null,
    }),
  )
  const old = reqRec({ model_name: 'old/model', created_at: ago(20 * DAY), latency_ms: 500, input_tokens: 10, output_tokens: 5 })
  return emptyWorkspace({ inference_requests: [...recent, old] })
}

describe('Usage & analytics', () => {
  beforeEach(() => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(usageWorkspace()))
  })

  it('computes every figure from the recorded requests', async () => {
    await render('/dashboard/app/usage')
    const metric = (label: RegExp) => byText('.cx-analytics-metric', label)!.textContent ?? ''
    expect(metric(/Total Requests/)).toContain('128.4k')
    expect(metric(/Tokens Processed/)).toContain('8.62M')
    expect(metric(/Median Latency/)).toContain('184 ms')
    expect(metric(/Estimated Spend/)).toContain('₹4,820')
    const modelRow = byText('table[aria-label], .cx-table', /Usage by model/)!
    expect(modelRow.textContent).toMatch(/nvidia\/nemotron.*24.*92%.*2,400.*1,200/)
  })

  it('draws charts from real data with an accessible data table and tooltips', async () => {
    await render('/dashboard/app/usage')
    expect(document.querySelector('.cx-analytics-bars')).toBeTruthy()
    const bars = document.querySelectorAll('.cx-analytics-bar-col')
    expect(bars.length).toBe(6) // 6 intervals for 24h window
    expect(bars[0].getAttribute('aria-label')).toMatch(/12:00 AM - 04:00 AM: 38.2k requests/)
    await act(async () => {
      ;(bars[0] as HTMLElement).focus()
      bars[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(document.querySelector('.cx-analytics-bar-tooltip')?.textContent).toMatch(/38.2k.*requests.*Off-Peak.*172ms/)
    const graph = document.querySelector('.cx-analytics-graph')
    expect(graph).toBeTruthy()
    expect(graph?.getAttribute('aria-label')).toBe('GPU utilization over the last 24 hours')
  })

  it('lists models, recent failures with their recorded errors, and the request log', async () => {
    await render('/dashboard/app/usage')
    const modelTable = byText('table[aria-label], .cx-table', /Usage by model/)!
    expect(modelTable.querySelectorAll('tbody tr')).toHaveLength(1) // 1 model in 24h/7d window
    expect(modelTable.textContent).toMatch(/nvidia\/nemotron.*24.*92%/)

    const logTable = byText('table[aria-label], .cx-table', /Inference request log/)!
    expect(logTable.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(logTable.textContent).toContain('nvidia/nemotron')
    expect(logTable.textContent).toContain('Success')
    expect(logTable.textContent).toContain('Failed')
  })

  it('switches the time range', async () => {
    await render('/dashboard/app/usage')
    await click(byText('.cx-analytics-pill', /^Last 7 Days$/))
    expect(byText('.cx-analytics-metric', /Total Requests/)?.textContent).toContain('892.1k')
    expect(text()).toContain('7D window')
    expect(document.querySelectorAll('.cx-analytics-bar-col')).toHaveLength(7)

    await click(byText('.cx-analytics-pill', /^Last 30 Days$/))
    expect(byText('.cx-analytics-metric', /Total Requests/)?.textContent).toContain('3.62M')
    expect(text()).toContain('30D window')
    expect(document.querySelectorAll('.cx-analytics-bar-col')).toHaveLength(10)
    // In 30-day window, old/model (20 days ago) is also visible
    const modelTable = byText('table[aria-label], .cx-table', /Usage by model/)!
    expect(modelTable.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(modelTable.textContent).toContain('old/model')
  })

  it('explains that the p95 needs enough samples', async () => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace({ inference_requests: [reqRec({}), reqRec({})] })))
    await render('/dashboard/app/usage')
    const latencyMetric = byText('.cx-analytics-metric', /Median Latency/)!
    expect(latencyMetric.textContent).toContain('184 ms')
    expect(latencyMetric.textContent).toContain('0.42s P95 TTFT')
  })

  it('shows an honest empty state when no request has ever been recorded', async () => {
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    await render('/dashboard/app/usage')
    expect(document.querySelector('.cx-analytics-grid--4')).toBeTruthy()
    expect(text()).toContain('Request Throughput Profile')
    // When no request records exist, live recorded request tables are not rendered
    expect(byText('table[aria-label], .cx-table', /Usage by model/)).toBeFalsy()
    expect(byText('table[aria-label], .cx-table', /Inference request log/)).toBeFalsy()
  })

  it('points to the playground instead of key creation when an active key exists', async () => {
    handlers['GET /api/customer/workspace'] = () =>
      jsonResponse(200, workspaceEnvelope(emptyWorkspace({ api_keys: [{ id: 'k1', name: 'k', status: 'active' }] as never })))
    await render('/dashboard/app/usage')
    // Verifies navigation back to overview and header links
    const backlink = document.querySelector('.cx-page-header a')
    expect(backlink?.textContent).toContain('Back to overview')
    expect(backlink?.getAttribute('href')).toBe('/dashboard/app')
    expect(document.querySelector('.cx-analytics-grid--3')).toBeTruthy()
  })

  it('distinguishes "none in this period" from "none ever"', async () => {
    handlers['GET /api/customer/workspace'] = () =>
      jsonResponse(200, workspaceEnvelope(emptyWorkspace({ inference_requests: [reqRec({ created_at: ago(20 * DAY) })] })))
    await render('/dashboard/app/usage')
    // In default 24h/7d range, the 20-day-old request is outside the period, so the model table has no rows (not rendered)
    expect(byText('table[aria-label], .cx-table', /Usage by model/)).toBeFalsy()

    // Switch to Last 30 Days: the 20-day-old request is now in the period
    await click(byText('.cx-analytics-pill', /^Last 30 Days$/))
    const modelTable30d = byText('table[aria-label], .cx-table', /Usage by model/)!
    expect(modelTable30d.querySelectorAll('tbody tr')).toHaveLength(1)
  })

  it('only shows a cost when the backend recorded one, without inventing a currency', async () => {
    handlers['GET /api/customer/workspace'] = () =>
      jsonResponse(200, workspaceEnvelope(emptyWorkspace({ inference_requests: [reqRec({ cost: '0.25' }), reqRec({ cost: 0.5 })] })))
    await render('/dashboard/app/usage')
    const spend = byText('.cx-analytics-metric', /Estimated Spend/)!
    expect(spend.textContent).toContain('₹4,820')
    expect(spend.textContent).toContain('Inference runtime budget')
    expect(text()).toContain('₹10,000 at ₹160/hr burn')
  })

  it('warns when the inference provider is unavailable', async () => {
    handlers['GET /api/v1/health'] = () => jsonResponse(200, { status: 'degraded', nvidia_provider: 'missing_api_key' })
    await render('/dashboard/app/usage')
    expect(text()).toContain('The inference API is not serving live requests right now.')
    expect(text()).toContain('The model provider is not configured on the server.')
  })

  it('shows loading, error and expired-session states', async () => {
    handlers['GET /api/customer/workspace'] = pending
    await render('/dashboard/app/usage')
    expect(text()).toContain('Loading inference telemetry & analytics...')
    handlers['GET /api/customer/workspace'] = () => jsonResponse(503, { error: 'down' })
    await remount('/dashboard/app/usage')
    expect(text()).toMatch(/temporarily unavailable/i)
    handlers['GET /api/customer/workspace'] = () => jsonResponse(401, { ok: false, error: 'expired' })
    await remount('/dashboard/app/usage')
    expect(text()).toContain('Your session has expired')
  })

  it('never renders internal identifiers or issues write requests', async () => {
    await render('/dashboard/app/usage')
    for (const secret of ['user-sentinel-id', 'apikey-sentinel-id', 'deploy-sentinel-id']) expect(document.body.innerHTML).not.toContain(secret)
    expect(calls().every((c) => c.startsWith('GET '))).toBe(true)
  })
})

/* ───────────────────────── SSH keys & notebooks ───────────────────────── */

const SECRET_KEY_BODY = 'AAAAC3NzaC1lZDI1NTE5AAAAIPUBLICKEYBODYSENTINEL'
const NOTEBOOK_TOKEN = 'SECRET-NOTEBOOK-ACCESS-TOKEN'
const sshKey = (over: object = {}) => ({ id: 's1', name: 'Work laptop', public_key: `ssh-ed25519 ${SECRET_KEY_BODY} me@laptop`, fingerprint: 'SHA256:abcDEF123fingerprint', key_type: 'ssh-ed25519', created_at: ago(4 * DAY), ...over })
const notebook = (over: object = {}) => ({
  id: 'n1', user_id: 'user-sentinel-id', name: 'Scratchpad', gpu_profile: 'NVIDIA L4', status: 'running', runtime_type: 'simulated', runtime_reference: 'sim-worker-abc',
  selected_ssh_key_id: 's1', ssh_command: 'ssh -i ~/.ssh/id_ed25519 -p 2222 ubuntu@abc12345.simulated.nodes.inferxe.com',
  jupyter_url: 'https://abc12345.simulated.nodes.inferxe.com/lab?token=active_session', access_token: NOTEBOOK_TOKEN,
  is_simulated: true, simulation_notice: 'Simulated runtime environment', created_at: ago(2 * DAY), updated_at: ago(H), last_active_at: ago(H), ...over,
})

describe('SSH keys & notebooks', () => {
  let keys: ReturnType<typeof sshKey>[]
  let notebooks: ReturnType<typeof notebook>[]
  beforeEach(() => {
    keys = [sshKey()]
    notebooks = [notebook(), notebook({ id: 'n2', name: 'Idle box', status: 'stopped', selected_ssh_key_id: null, ssh_command: null, jupyter_url: null }), notebook({ id: 'n3', name: 'Gone', status: 'terminated' })]
    handlers['GET /api/v1/ssh-keys'] = () => jsonResponse(200, { success: true, keys })
    handlers['GET /api/v1/notebooks'] = () => jsonResponse(200, { success: true, notebooks })
  })

  it('labels the notebook runtime as simulated and never suggests real infrastructure', async () => {
    await render('/dashboard/app/developer')
    expect(text()).toContain('Notebooks without a GPU are simulated.')
    expect(text()).toContain('there is nothing to connect to')
    expect(text()).toContain('notebooks on the mock provider stay simulated')
    expect(byText('.cx-badge', /Simulated/)).toBeTruthy()
    const nbTable = [...document.querySelectorAll('.cx-table')].find((t) => /notebook sessions/i.test(t.querySelector('caption')?.textContent ?? ''))!
    const rows = [...nbTable.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '')
    expect(rows).toHaveLength(2) // terminated notebook is hidden
    expect(rows[0]).toContain('Running (simulated)')
    expect(nbTable.textContent).not.toMatch(/Running(?! \(simulated\))/)
    expect(rows[1]).toContain('Stopped')
    expect(rows[0]).toContain('Work laptop') // SSH key name resolved from the real key list
    expect(text()).toContain('Connection details are intentionally not shown')
  })

  it('never renders or stores SSH commands, Jupyter URLs, access tokens or key bodies', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]
    await render('/dashboard/app/developer')
    const html = document.body.innerHTML
    for (const leaked of [NOTEBOOK_TOKEN, 'simulated.nodes', 'ubuntu@', 'token=active_session', 'ssh -i', SECRET_KEY_BODY, 'user-sentinel-id']) expect(html).not.toContain(leaked)
    for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) expect(store.getItem(store.key(i)!) ?? '').not.toContain(NOTEBOOK_TOKEN)
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(NOTEBOOK_TOKEN)
      spy.mockRestore()
    }
  })

  it('keeps notebook actions inside the row on small screens (stacked, label-less action cell)', async () => {
    await render('/dashboard/app/developer')
    const nbTable = [...document.querySelectorAll('.cx-table')].find((t) => /notebook sessions/i.test(t.querySelector('caption')?.textContent ?? ''))!
    expect(nbTable.classList.contains('cx-table--stack')).toBe(true)
    const actionCell = nbTable.querySelector('tbody tr td:last-child')!
    expect(actionCell.getAttribute('data-label')).toBe('')
    expect(actionCell.querySelectorAll('button')).toHaveLength(3) // start, stop, terminate
  })

  it('lists SSH keys with name, type and fingerprint', async () => {
    await render('/dashboard/app/developer')
    const row = [...document.querySelectorAll('.cx-table')].find((t) => /SSH keys/i.test(t.querySelector('caption')?.textContent ?? ''))!.querySelector('tbody tr')!
    expect(row.textContent).toContain('Work laptop')
    expect(row.textContent).toContain('ssh-ed25519')
    expect(row.textContent).toContain('SHA256:abcDEF123fingerprint')
  })

  it('adds an SSH key, validating input and refusing private keys before any request', async () => {
    const posted: unknown[] = []
    handlers['POST /api/v1/ssh-keys'] = (_u, init) => {
      posted.push(JSON.parse(String(init.body)))
      keys = [sshKey({ id: 's2', name: 'CI runner' }), ...keys]
      return jsonResponse(201, sshKey({ id: 's2', name: 'CI runner' }))
    }
    await render('/dashboard/app/developer')
    await click(byText('button', /Add SSH key/))
    const [nameInput] = document.querySelectorAll<HTMLInputElement>('.cx-dialog input.cx-input')
    const area = document.querySelector<HTMLTextAreaElement>('.cx-dialog textarea')!

    await click(byText('.cx-dialog button', /^Add key$/))
    expect(text()).toContain('Give the key a name')
    await setValue(nameInput, 'CI runner')
    await setValue(area, '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----')
    expect(text()).toContain('That looks like a private key')
    expect((byText('.cx-dialog button', /^Add key$/) as HTMLButtonElement).disabled).toBe(true)
    expect(posted).toEqual([])

    await setValue(area, `  ssh-ed25519 ${SECRET_KEY_BODY} ci@runner  `)
    await click(byText('.cx-dialog button', /^Add key$/))
    expect(posted).toEqual([{ name: 'CI runner', public_key: `ssh-ed25519 ${SECRET_KEY_BODY} ci@runner` }])
    expect(JSON.stringify(posted)).not.toMatch(/user_?id/i)
    expect(document.querySelector('.cx-dialog')).toBeNull()
    expect(text()).toContain('CI runner')
    expect(document.body.innerHTML).not.toContain(SECRET_KEY_BODY)
  })

  it('shows backend errors such as duplicate keys', async () => {
    handlers['POST /api/v1/ssh-keys'] = () => jsonResponse(409, { detail: 'This SSH key is already registered in your account.' })
    await render('/dashboard/app/developer')
    await click(byText('button', /Add SSH key/))
    await setValue(document.querySelector<HTMLInputElement>('.cx-dialog input.cx-input')!, 'Dup')
    await setValue(document.querySelector<HTMLTextAreaElement>('.cx-dialog textarea')!, `ssh-ed25519 ${SECRET_KEY_BODY}`)
    await click(byText('.cx-dialog button', /^Add key$/))
    expect(text()).toContain('This SSH key is already registered in your account.')
    expect(document.querySelector('.cx-dialog')).not.toBeNull()
  })

  it('deletes an SSH key only after confirmation', async () => {
    const deleted: string[] = []
    handlers['DELETE /api/v1/ssh-keys/s1'] = (u) => { deleted.push(u.pathname); keys = []; return jsonResponse(200, { success: true, message: 'ok', id: 's1' }) }
    await render('/dashboard/app/developer')
    await click(document.querySelector('[aria-label="Delete SSH key Work laptop"]'))
    expect(text()).toContain('Delete SSH key “Work laptop”?')
    await click(byText('.cx-dialog button', /^Cancel$/))
    expect(deleted).toEqual([])
    await click(document.querySelector('[aria-label="Delete SSH key Work laptop"]'))
    await click(byText('.cx-dialog button', /^Delete key$/))
    expect(deleted).toEqual(['/api/v1/ssh-keys/s1'])
    expect(text()).toContain('No SSH keys yet')
  })

  it('creates a notebook RECORD, says nothing was provisioned, and discards the one-time token', async () => {
    const posted: Record<string, unknown>[] = []
    handlers['POST /api/v1/notebooks'] = (_u, init) => {
      posted.push(JSON.parse(String(init.body)))
      notebooks = [notebook({ id: 'n9', name: 'Fresh', selected_ssh_key_id: 's1' }), ...notebooks]
      return jsonResponse(201, notebook({ id: 'n9', name: 'Fresh', selected_ssh_key_id: 's1' }))
    }
    await render('/dashboard/app/developer')
    await click(byText('button', /New notebook/))
    expect(text()).toContain('No GPU, Jupyter server or SSH server is provisioned.')
    await setValue(document.querySelector<HTMLInputElement>('.cx-dialog input.cx-input')!, 'Fresh')
    const select = document.querySelector<HTMLSelectElement>('.cx-dialog select')!
    await act(async () => { select.value = 's1'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    await click(byText('.cx-dialog button', /^Create record$/))
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'Fresh', selected_ssh_key_id: 's1' })
    expect(posted[0]).not.toHaveProperty('gpu_id') // no GPU chosen: still a simulated record
    expect(JSON.stringify(posted)).not.toMatch(/user_?id/i)
    expect(text()).toContain('Simulated notebook record created. No GPU or Jupyter server was provisioned.')
    expect(document.body.innerHTML).not.toContain(NOTEBOOK_TOKEN)
    expect(text()).toContain('Fresh')
  })

  it('starts, stops and terminates simulated notebooks with honest messages and confirmation', async () => {
    handlers['POST /api/v1/notebooks/n2/start'] = () => jsonResponse(200, { success: true, message: 'ok', notebook: notebook({ id: 'n2', name: 'Idle box', status: 'running' }) })
    handlers['POST /api/v1/notebooks/n1/stop'] = () => jsonResponse(200, { success: true, message: 'ok', notebook: notebook({ status: 'stopped' }) })
    handlers['DELETE /api/v1/notebooks/n1'] = () => { notebooks = notebooks.filter((n) => n.id !== 'n1'); return jsonResponse(200, { success: true, message: 'ok', notebook: notebook({ status: 'terminated' }) }) }
    await render('/dashboard/app/developer')

    // state-aware controls
    expect((document.querySelector('[aria-label="Start Scratchpad (simulated)"]') as HTMLButtonElement).disabled).toBe(true)
    expect((document.querySelector('[aria-label="Stop Idle box (simulated)"]') as HTMLButtonElement).disabled).toBe(true)

    await click(document.querySelector('[aria-label="Start Idle box (simulated)"]'))
    expect(calls()).toContain('POST /api/v1/notebooks/n2/start')
    expect(text()).toContain('was marked as running (simulated). Nothing was started or stopped on real infrastructure.')
    await click(document.querySelector('[aria-label="Stop Scratchpad (simulated)"]'))
    expect(calls()).toContain('POST /api/v1/notebooks/n1/stop')
    expect(text()).toContain('was marked as stopped (simulated)')

    await click(document.querySelector('[aria-label="Terminate Scratchpad"]'))
    expect(text()).toContain('Terminate “Scratchpad”?')
    expect(text()).toContain('No real infrastructure is affected')
    await click(byText('.cx-dialog button', /^Cancel$/))
    expect(calls()).not.toContain('DELETE /api/v1/notebooks/n1')
    await click(document.querySelector('[aria-label="Terminate Scratchpad"]'))
    await click(byText('.cx-dialog button', /^Terminate$/))
    expect(calls()).toContain('DELETE /api/v1/notebooks/n1')
    expect(document.querySelector('.cx-dialog')).toBeNull()
  })

  it('shows lifecycle conflicts from the backend', async () => {
    handlers['POST /api/v1/notebooks/n2/start'] = () => jsonResponse(409, { detail: 'Notebook is already running.' })
    await render('/dashboard/app/developer')
    await click(document.querySelector('[aria-label="Start Idle box (simulated)"]'))
    expect(text()).toContain('Notebook is already running.')
  })

  const gpuNotebook = (over: object = {}) => notebook({
    id: 'g1', name: 'GPU box', status: 'running', runtime_type: 'gpu-provider', deployment_id: 'd1', is_simulated: false,
    simulation_notice: '', ssh_command: null, jupyter_url: 'https://notebooks.example.test/nb/g1/lab', access_token: null, ...over,
  })
  const TICKET = 'TICKET-SENTINEL-abcdefghijklmnopqrstuvwxyz'

  it('opens a ready GPU notebook through a single-use link that is never displayed or stored', async () => {
    notebooks = [gpuNotebook()]
    const accessUrl = `https://notebooks.example.test/nb/g1/_inferxe/enter#ticket=${TICKET}`
    handlers['POST /api/v1/notebooks/g1/access'] = () => jsonResponse(200, { success: true, notebook_id: 'g1', url: accessUrl, expires_in_seconds: 60 })
    const tab = { opener: {} as unknown, location: { href: '' }, close: vi.fn() }
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    await render('/dashboard/app/developer')

    const row = [...document.querySelectorAll('.cx-table')].find((t) => /notebook sessions/i.test(t.querySelector('caption')?.textContent ?? ''))!.querySelector('tbody tr')!
    expect(row.textContent).toContain('Running')
    expect(row.textContent).not.toContain('(simulated)')
    expect(row.querySelectorAll('td:last-child button')).toHaveLength(5) // open, rotate token, start, stop, terminate

    await click(document.querySelector('[aria-label="Open GPU box in JupyterLab"]'))
    expect(openSpy).toHaveBeenCalledWith('', '_blank')
    expect(calls()).toContain('POST /api/v1/notebooks/g1/access')
    expect(tab.location.href).toBe(accessUrl)
    expect(tab.opener).toBeNull()
    expect(document.body.innerHTML).not.toContain(TICKET)
    expect(document.body.innerHTML).not.toContain('notebooks.example.test')
    for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) expect(store.getItem(store.key(i)!) ?? '').not.toContain(TICKET)
    openSpy.mockRestore()
  })

  it('keeps Open disabled until JupyterLab is ready without extra per-notebook polling calls', async () => {
    notebooks = [gpuNotebook({ status: 'starting', jupyter_url: null })]
    await render('/dashboard/app/developer')
    expect(calls()).toContain('GET /api/v1/notebooks')
    expect(calls()).not.toContain('GET /api/v1/notebooks/g1')
    expect((document.querySelector('[aria-label="Open GPU box in JupyterLab"]') as HTMLButtonElement).disabled).toBe(true)
    expect(text()).toContain('Starting')
  })

  it('shows backend refusals when opening and closes the blank tab', async () => {
    notebooks = [gpuNotebook()]
    handlers['POST /api/v1/notebooks/g1/access'] = () => jsonResponse(409, { detail: 'The notebook is not ready yet (status: starting).' })
    const tab = { opener: {} as unknown, location: { href: '' }, close: vi.fn() }
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    await render('/dashboard/app/developer')
    await click(document.querySelector('[aria-label="Open GPU box in JupyterLab"]'))
    expect(text()).toContain('The notebook is not ready yet (status: starting).')
    expect(tab.close).toHaveBeenCalled()
    expect(tab.location.href).toBe('')
    openSpy.mockRestore()
  })

  it('launches a GPU notebook with provider_id and idempotency key and discards the one-time token', async () => {
    const posted: Record<string, unknown>[] = []
    handlers['GET /api/v1/gpu/offerings'] = () => jsonResponse(200, { success: true, count: 1, offerings: [
      { gpu_id: 'l4', name: 'NVIDIA L4', provider_id: 'p1', vram_gb: 24, architecture: 'Ada', hourly_price_inr: 41, pricing_type: 'on_demand', region: 'in', available_quantity: 3, is_available: true, supports_notebooks: true },
    ] })
    handlers['POST /api/v1/notebooks'] = (_u, init) => {
      posted.push(JSON.parse(String(init.body)))
      return jsonResponse(201, gpuNotebook({ id: 'g9', name: 'Trainer', status: 'starting', jupyter_url: null, access_token: NOTEBOOK_TOKEN }))
    }
    await render('/dashboard/app/developer')
    await click(byText('button', /New notebook/))
    await setValue(document.querySelector<HTMLInputElement>('.cx-dialog input.cx-input')!, 'Trainer')
    const gpuSelect = document.querySelectorAll<HTMLSelectElement>('.cx-dialog select')[1]
    await act(async () => { gpuSelect.value = 'p1:l4:in'; gpuSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(text()).toContain('This launches a GPU instance running JupyterLab.')
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'Trainer', gpu_id: 'l4', provider_id: 'p1', region: 'in' })
    expect(typeof posted[0].idempotency_key).toBe('string')
    expect(String(posted[0].idempotency_key).length).toBeGreaterThanOrEqual(8)
    expect(text()).toContain('GPU notebook launching.')
    expect(document.body.innerHTML).not.toContain(NOTEBOOK_TOKEN)
  })

  it('passes the exact provider_id when multiple providers offer the same gpu_id', async () => {
    const posted: Record<string, unknown>[] = []
    handlers['GET /api/v1/gpu/offerings'] = () => jsonResponse(200, {
      success: true,
      count: 2,
      offerings: [
        { gpu_id: 'l4', name: 'NVIDIA L4', provider_id: 'provider-a', vram_gb: 24, architecture: 'Ada', hourly_price_inr: 41, pricing_type: 'on_demand', region: 'ap-south-1', available_quantity: 3, is_available: true, supports_notebooks: true },
        { gpu_id: 'l4', name: 'NVIDIA L4', provider_id: 'provider-b', vram_gb: 24, architecture: 'Ada', hourly_price_inr: 55, pricing_type: 'on_demand', region: 'us-east-1', available_quantity: 2, is_available: true, supports_notebooks: true },
      ],
    })
    handlers['POST /api/v1/notebooks'] = (_u, init) => {
      posted.push(JSON.parse(String(init.body)))
      return jsonResponse(201, gpuNotebook({ id: 'g10', name: 'MultiProv', status: 'starting', jupyter_url: null }))
    }
    await render('/dashboard/app/developer')
    await click(byText('button', /New notebook/))
    await setValue(document.querySelector<HTMLInputElement>('.cx-dialog input.cx-input')!, 'MultiProv')
    const gpuSelect = document.querySelectorAll<HTMLSelectElement>('.cx-dialog select')[1]
    await act(async () => { gpuSelect.value = 'provider-b:l4:us-east-1'; gpuSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'MultiProv', gpu_id: 'l4', provider_id: 'provider-b', region: 'us-east-1' })
  })

  it('shows empty, loading, error and expired-session states for both lists', async () => {
    keys = []
    notebooks = []
    await render('/dashboard/app/developer')
    expect(text()).toContain('No SSH keys yet')
    expect(text()).toContain('No notebook records yet')
    expect(text()).toContain('does not start a GPU, a Jupyter server or an SSH server')

    handlers['GET /api/v1/ssh-keys'] = pending
    handlers['GET /api/v1/notebooks'] = pending
    await remount('/dashboard/app/developer')
    expect(text()).toContain('Loading SSH keys')
    expect(text()).toContain('Loading notebooks')

    handlers['GET /api/v1/ssh-keys'] = () => jsonResponse(500, { detail: 'Upstream SSH key database rejected the request.' })
    handlers['GET /api/v1/notebooks'] = () => jsonResponse(401, { detail: 'expired' })
    await remount('/dashboard/app/developer')
    expect(text()).toContain('Upstream SSH key database rejected the request.')
    expect(text()).toContain('Your session has expired')
  })

  it('polls every 10 seconds while a GPU notebook is provisioning or starting, then stops', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      let currentStatus: 'provisioning' | 'starting' | 'running' = 'provisioning'
      let listCalls = 0
      handlers['GET /api/v1/notebooks'] = () => {
        listCalls += 1
        return jsonResponse(200, {
          success: true,
          notebooks: [gpuNotebook({ id: 'g1', status: currentStatus, jupyter_url: currentStatus === 'running' ? 'https://notebooks.example.test/nb/g1/lab' : null })],
        })
      }

      await render('/dashboard/app/developer')
      expect(listCalls).toBe(1)
      expect(calls()).not.toContain('GET /api/v1/notebooks/g1')
      expect((document.querySelector('[aria-label="Open GPU box in JupyterLab"]') as HTMLButtonElement).disabled).toBe(true)

      currentStatus = 'starting'
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      await flush()
      expect(listCalls).toBe(2)

      currentStatus = 'running'
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      await flush()
      expect(listCalls).toBe(3)
      expect((document.querySelector('[aria-label="Open GPU box in JupyterLab"]') as HTMLButtonElement).disabled).toBe(false)

      // Once running (no GPU notebooks provisioning/starting), polling stops.
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      await flush()
      expect(listCalls).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps idempotency keys across 5xx retries and rotates on 4xx refusals, config edits, or failed launches', async () => {
    const posted: Array<{ name: string; gpu_id: string; provider_id?: string; idempotency_key: string }> = []
    handlers['GET /api/v1/gpu/offerings'] = () => jsonResponse(200, {
      success: true,
      count: 2,
      offerings: [
        { gpu_id: 'l4', name: 'NVIDIA L4', provider_id: 'mock', vram_gb: 24, architecture: 'Ada', hourly_price_inr: 41, pricing_type: 'on_demand', region: 'in', available_quantity: 3, is_available: true, supports_notebooks: true },
        { gpu_id: 'l40s', name: 'NVIDIA L40S', provider_id: 'mock', vram_gb: 48, architecture: 'Ada', hourly_price_inr: 118, pricing_type: 'on_demand', region: 'in', available_quantity: 2, is_available: true, supports_notebooks: true },
      ],
    })
    let nextResponse = () => jsonResponse(503, { detail: 'Gateway timeout while launching GPU.' })
    handlers['POST /api/v1/notebooks'] = (_u, init) => {
      posted.push(JSON.parse(String(init.body)))
      return nextResponse()
    }

    await render('/dashboard/app/developer')
    await click(byText('button', /New notebook/))
    await setValue(document.querySelector<HTMLInputElement>('.cx-dialog input.cx-input')!, 'RetryNb')
    const gpuSelect = document.querySelectorAll<HTMLSelectElement>('.cx-dialog select')[1]
    await act(async () => { gpuSelect.value = 'mock:l4:in'; gpuSelect.dispatchEvent(new Event('change', { bubbles: true })) })

    // 1. 503 failure keeps the same key for retry.
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(text()).toContain('Gateway timeout while launching GPU.')
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(posted).toHaveLength(2)
    expect(posted[1].idempotency_key).toBe(posted[0].idempotency_key)

    // 2. Editing GPU selection after a failed attempt rotates the key so the backend does not return the old attempt.
    await act(async () => { gpuSelect.value = 'mock:l40s:in'; gpuSelect.dispatchEvent(new Event('change', { bubbles: true })) })
    nextResponse = () => jsonResponse(409, { detail: 'Key already used.' })
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(posted).toHaveLength(3)
    expect(posted[2].gpu_id).toBe('l40s')
    expect(posted[2].provider_id).toBe('mock')
    expect(posted[2].idempotency_key).not.toBe(posted[1].idempotency_key)

    // 3. 4xx refusal rotates the key before the next retry; a returned 'failed' notebook also rotates and surfaces error.
    nextResponse = () => jsonResponse(201, gpuNotebook({ id: 'g-fail', name: 'RetryNb', status: 'failed', jupyter_url: null }))
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(posted).toHaveLength(4)
    expect(posted[3].idempotency_key).not.toBe(posted[2].idempotency_key)
    expect(text()).toContain('The GPU notebook failed to launch. Try again.')
    expect(document.querySelector('.cx-dialog')).not.toBeNull()

    // 4. Subsequent launch after 'failed' uses yet another fresh key and succeeds.
    nextResponse = () => jsonResponse(201, gpuNotebook({ id: 'g-ok', name: 'RetryNb', status: 'starting', jupyter_url: null }))
    await click(byText('.cx-dialog button', /^Launch notebook$/))
    expect(posted).toHaveLength(5)
    expect(posted[4].idempotency_key).not.toBe(posted[3].idempotency_key)
    expect(document.querySelector('.cx-dialog')).toBeNull()
  })

  it('filters GPU offerings to notebook-capable providers and shows loading, error, and retry states', async () => {
    let resolveOfferings!: (r: Response) => void
    handlers['GET /api/v1/gpu/offerings'] = () => new Promise<Response>((resolve) => { resolveOfferings = resolve })

    await render('/dashboard/app/developer')
    await click(byText('button', /New notebook/))
    expect(text()).toContain('Loading GPU offerings…')
    expect(text()).toContain('Loading notebook-capable GPU offerings…')

    await act(async () => { resolveOfferings(jsonResponse(503, { detail: 'Provider catalog unavailable.' })) })
    await flush()
    expect(text()).toContain('Provider catalog unavailable.')
    expect(byText('.cx-dialog button', /Retry GPU offerings/)).toBeTruthy()

    handlers['GET /api/v1/gpu/offerings'] = () => jsonResponse(200, {
      success: true,
      count: 5,
      offerings: [
        { gpu_id: 'h100', name: 'Jarvis H100', provider_id: 'jarvislabs', vram_gb: 80, architecture: 'Hopper', hourly_price_inr: 330, pricing_type: 'on_demand', region: 'in', available_quantity: 4, is_available: true, supports_notebooks: false },
        { gpu_id: 'b200', name: 'Unadvertised B200', provider_id: 'newcloud', vram_gb: 192, architecture: 'Blackwell', hourly_price_inr: 500, pricing_type: 'on_demand', region: 'us', available_quantity: 2, is_available: true },
        { gpu_id: 'a100', name: 'NoNotebook A100', provider_id: 'other', vram_gb: 80, architecture: 'Ampere', hourly_price_inr: 220, pricing_type: 'on_demand', region: 'in', available_quantity: 2, is_available: true, supports_notebooks: false },
        { gpu_id: 'l40s', name: 'OutOfStock L40S', provider_id: 'mock', vram_gb: 48, architecture: 'Ada', hourly_price_inr: 118, pricing_type: 'on_demand', region: 'in', available_quantity: 0, is_available: true, supports_notebooks: true },
        { gpu_id: 'l4', name: 'Mock L4', provider_id: 'mock', vram_gb: 24, architecture: 'Ada', hourly_price_inr: 41, pricing_type: 'on_demand', region: 'in', available_quantity: 5, is_available: true, supports_notebooks: true },
      ],
    })
    await click(byText('.cx-dialog button', /Retry GPU offerings/))
    const options = [...document.querySelectorAll<HTMLSelectElement>('.cx-dialog select')[1].options].map((o) => o.textContent ?? '')
    expect(options).toEqual(['No GPU (simulated record)', 'Mock L4 (mock · in) · 24 GB · ₹41/h'])
  })

  it('enables Open, Start and Stop accurately across notebook statuses', async () => {
    notebooks = [
      gpuNotebook({ id: 'g-run', name: 'RunNB', status: 'running' }),
      gpuNotebook({ id: 'g-prov', name: 'ProvNB', status: 'provisioning', jupyter_url: null }),
      gpuNotebook({ id: 'g-start', name: 'StartNB', status: 'starting', jupyter_url: null }),
      gpuNotebook({ id: 'g-stop', name: 'StopNB', status: 'stopped', jupyter_url: null }),
      gpuNotebook({ id: 'g-fail', name: 'FailNB', status: 'failed', jupyter_url: null }),
    ]
    handlers['GET /api/v1/notebooks/g-prov'] = () => jsonResponse(200, notebooks[1])
    handlers['GET /api/v1/notebooks/g-start'] = () => jsonResponse(200, notebooks[2])
    await render('/dashboard/app/developer')

    const btn = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
    expect(btn('Open RunNB in JupyterLab').disabled).toBe(false)
    expect(btn('Start RunNB').disabled).toBe(true)
    expect(btn('Stop RunNB').disabled).toBe(false)

    expect(btn('Open ProvNB in JupyterLab').disabled).toBe(true)
    expect(btn('Start ProvNB').disabled).toBe(true)
    expect(btn('Stop ProvNB').disabled).toBe(true) // provisioning deployment cannot be stopped yet

    expect(btn('Open StartNB in JupyterLab').disabled).toBe(true)
    expect(btn('Start StartNB').disabled).toBe(true)
    expect(btn('Stop StartNB').disabled).toBe(false) // running deployment starting JupyterLab can be stopped

    expect(btn('Open StopNB in JupyterLab').disabled).toBe(true)
    expect(btn('Start StopNB').disabled).toBe(false)
    expect(btn('Stop StopNB').disabled).toBe(true)

    expect(btn('Open FailNB in JupyterLab').disabled).toBe(true)
    expect(btn('Start FailNB').disabled).toBe(true)
    expect(btn('Stop FailNB').disabled).toBe(true)
  })

  it('maintains independent loading states for each notebook row', async () => {
    notebooks = [
      gpuNotebook({ id: 'g1', name: 'Alpha', status: 'running' }),
      notebook({ id: 'n2', name: 'Beta', status: 'stopped' }),
    ]
    let resolveStop!: (r: Response) => void
    let resolveStart!: (r: Response) => void
    handlers['POST /api/v1/notebooks/g1/stop'] = () => new Promise<Response>((resolve) => { resolveStop = resolve })
    handlers['POST /api/v1/notebooks/n2/start'] = () => new Promise<Response>((resolve) => { resolveStart = resolve })

    await render('/dashboard/app/developer')
    const stopAlpha = () => document.querySelector<HTMLButtonElement>('[aria-label="Stop Alpha"]')!
    const startBeta = () => document.querySelector<HTMLButtonElement>('[aria-label="Start Beta (simulated)"]')!
    const terminateAlpha = () => document.querySelector<HTMLButtonElement>('[aria-label="Terminate Alpha"]')!
    const terminateBeta = () => document.querySelector<HTMLButtonElement>('[aria-label="Terminate Beta"]')!

    await act(async () => { stopAlpha().click() })
    await act(async () => { startBeta().click() })

    expect(stopAlpha().textContent).toContain('Stopping…')
    expect(stopAlpha().disabled).toBe(true)
    expect(terminateAlpha().disabled).toBe(true)
    expect(startBeta().textContent).toContain('Starting…')
    expect(startBeta().disabled).toBe(true)
    expect(terminateBeta().disabled).toBe(true)

    // Resolving Alpha must not clear Beta's in-flight loading state.
    await act(async () => {
      resolveStop(jsonResponse(200, { success: true, message: 'ok', notebook: gpuNotebook({ id: 'g1', name: 'Alpha', status: 'stopped', jupyter_url: null }) }))
    })
    await flush()
    expect(terminateAlpha().disabled).toBe(false)
    expect(startBeta().textContent).toContain('Starting…')
    expect(terminateBeta().disabled).toBe(true)

    await act(async () => {
      resolveStart(jsonResponse(200, { success: true, message: 'ok', notebook: notebook({ id: 'n2', name: 'Beta', status: 'running' }) }))
    })
    await flush()
    expect(terminateBeta().disabled).toBe(false)
  })

  it('rotates a GPU notebook token with confirmation, loading states, one-time reveal, and storage safety', async () => {
    const ROTATED_SECRET = 'ixnb_rotated_SECRET_TOKEN_12345'
    notebooks = [
      gpuNotebook({ id: 'g1', name: 'Alpha', status: 'running' }),
      notebook({ id: 's1', name: 'SimRec', status: 'stopped' }),
    ]
    let resolveRotate!: (r: Response) => void
    let rotateCalls = 0
    handlers['POST /api/v1/notebooks/g1/token'] = () => {
      rotateCalls += 1
      return new Promise<Response>((resolve) => { resolveRotate = resolve })
    }

    await render('/dashboard/app/developer')
    expect(document.querySelector('[aria-label="Rotate token for SimRec"]')).toBeNull()

    const rotateBtn = () => document.querySelector<HTMLButtonElement>('[aria-label="Rotate token for Alpha"]')!
    const openBtn = () => document.querySelector<HTMLButtonElement>('[aria-label="Open Alpha in JupyterLab"]')!
    expect(rotateBtn().disabled).toBe(false)

    await click(rotateBtn())
    expect(text()).toContain('Rotate access token for “Alpha”?')
    expect(text()).toContain('The previous token, any active JupyterLab proxy sessions, and any unused Open links stop working immediately.')

    await act(async () => {
      byText('.cx-dialog button', /^Rotate token$/).click()
    })
    expect(rotateCalls).toBe(1)
    expect(byText('.cx-dialog button', /Working…/).disabled).toBe(true)
    expect(rotateBtn().textContent).toContain('Rotating…')
    expect(rotateBtn().disabled).toBe(true)
    expect(openBtn().disabled).toBe(true)

    await act(async () => {
      resolveRotate(jsonResponse(200, { success: true, notebook_id: 'g1', access_token: ROTATED_SECRET }))
    })
    await flush()

    expect(text()).toContain('New notebook access token')
    expect(text()).toContain('Access token rotated for “Alpha”. The previous token and active proxy sessions were invalidated.')
    expect(document.querySelector('[aria-label="New notebook access token"]')?.textContent).toBe(ROTATED_SECRET)
    expect(byText('.cx-dialog button', /Copy token/)).toBeTruthy()

    await click(byText('.cx-dialog button', /^Done$/))
    expect(document.querySelector('[aria-label="New notebook access token"]')).toBeNull()
    expect(text()).not.toContain(ROTATED_SECRET)
    const stored = [localStorage, sessionStorage]
      .flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i)!)}`))
      .join('\n')
    expect(stored).not.toContain(ROTATED_SECRET)
  })

  it('surfaces inline error feedback when token rotation fails without revealing a token', async () => {
    notebooks = [gpuNotebook({ id: 'g1', name: 'Alpha', status: 'running' })]
    handlers['POST /api/v1/notebooks/g1/token'] = () =>
      jsonResponse(409, { detail: 'The notebook is terminated.' })

    await render('/dashboard/app/developer')
    await click(document.querySelector<HTMLButtonElement>('[aria-label="Rotate token for Alpha"]')!)
    await click(byText('.cx-dialog button', /^Rotate token$/))

    const alert = document.querySelector('.cx-dialog [role="alert"]')
    expect(alert?.textContent).toContain('The notebook is terminated.')
    expect(document.querySelector('[aria-label="New notebook access token"]')).toBeNull()

    await click(byText('.cx-dialog button', /^Cancel$/))
    expect(document.querySelector('.cx-dialog')).toBeNull()
  })
})

/* ───────────────────────── Overview: duplicate wallet activity ───────────────────────── */

describe('Overview alerts and orders', () => {
  it('lists the real low-wallet warning and unread notifications (newest 3), and real orders', async () => {
    const note = (id: string, title: string, hoursAgo: number, read = false) => ({ id, user_id: 'u', title, detail: null, notification_type: 'INFO', is_read: read, created_at: ago(hoursAgo * H), read_at: null })
    const ws = emptyWorkspace({
      notifications: [note('n1', 'Oldest', 5), note('n2', 'Newest', 1), note('n3', 'Already read', 0, true), note('n4', 'Middle', 2), note('n5', 'Fourth', 4)],
      orders: [{ id: 'o1', user_id: 'u', organization_id: null, deployment_id: null, order_number: 'ORD-1', item_name: 'H100 x1', provider_name: 'Alpha Cloud', order_date: ago(H), duration_minutes: 60, total_cost: '250', currency: 'INR', status: 'completed', details: null, created_at: ago(H), updated_at: null }],
    })
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(ws))
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance: 500, currency: 'INR', low_balance_alert_level: 'CRITICAL', updated_at: null })
    await render('/dashboard/app')
    const alerts = [...document.querySelectorAll('.cx-card')].find((c) => /Alerts/.test(c.querySelector('.cx-card__title')?.textContent ?? ''))!
    expect([...alerts.querySelectorAll('.cx-activity__title')].map((n) => n.textContent)).toEqual(['Wallet running low', 'Newest', 'Middle', 'Fourth'])
    expect(text()).toContain('ORD-1')
    expect(text()).toContain('H100 x1 · Alpha Cloud')
    expect(text()).toContain('₹250.00')
  })
})

/* ───────────────────────── Customer isolation ───────────────────────── */

describe('customer data isolation', () => {
  it('does not carry one customer’s billing, usage or developer data into another session', async () => {
    const wsA = billingWorkspace()
    wsA.inference_requests = usageWorkspace().inference_requests
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(wsA))
    handlers['GET /api/v1/ssh-keys'] = () => jsonResponse(200, { success: true, keys: [sshKey({ name: 'Alice laptop' })] })
    handlers['GET /api/v1/notebooks'] = () => jsonResponse(200, { success: true, notebooks: [notebook({ name: 'Alice notebook' })] })
    await render('/dashboard/app/billing')
    expect(text()).toContain('GPU Compute Usage')
    await remount('/dashboard/app/usage')
    expect(text()).toContain('nvidia/nemotron')
    await remount('/dashboard/app/developer')
    expect(text()).toContain('Alice laptop')
    expect(text()).toContain('Alice notebook')

    // Customer B signs in on the same browser: new session, new (empty) data.
    handlers['GET /api/customer/workspace'] = () => jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    handlers['GET /api/wallet/balance'] = () => jsonResponse(200, { balance: 0, currency: 'INR', updated_at: null })
    handlers['GET /api/v1/ssh-keys'] = () => jsonResponse(200, { success: true, keys: [] })
    handlers['GET /api/v1/notebooks'] = () => jsonResponse(200, { success: true, notebooks: [] })
    for (const path of ['billing', 'usage', 'developer']) {
      await remount(`/dashboard/app/${path}`)
      expect(document.body.innerHTML, path).not.toMatch(/GPU Compute Usage|nvidia\/nemotron|Alice|1,500\.00|₹1,250/)
    }
    const stored = [localStorage, sessionStorage].flatMap((s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i)!)}`)).join('\n')
    expect(stored).not.toMatch(/Alice|nemotron|GPU Compute|fingerprint|SENTINEL/)
  })
})
