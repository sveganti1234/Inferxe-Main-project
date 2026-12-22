import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import OrdersPage, { cancelOutcomeMessage, cancelPolicyText, orderStatusLabel } from '../../features/customer/pages/OrdersPage'
import { WorkspaceProvider } from '../../features/customer/data/WorkspaceContext'
import { selectOrders, type OrderView } from '../../features/customer/data/marketplace'
import type { CustomerWorkspace, Order } from '../../features/customer/data/types'
import { CustomerApiError } from '../../features/customer/data/http'
import * as serviceClients from '../../features/customer/data/serviceClients'

// Order cancellation with the automatic wallet refund: the page explains the policy from the server-recorded
// start time, sends only the status, and reports what the server actually refunded.
vi.mock('../../lib/authStore', () => ({
  ensureFreshSession: vi.fn(async () => ({ token: 't', user: { id: 'cust-1' }, expiresAt: Date.now() + 3600000 })),
  getSession: vi.fn(() => ({ token: 't', user: { id: 'cust-1' }, expiresAt: Date.now() + 3600000 })),
}))

let mockUpdate: ReturnType<typeof vi.spyOn<typeof serviceClients, 'updateOrderStatus'>>
const inMinutes = (m: number) => new Date(Date.now() + m * 60000).toISOString()

function order(id: string, status: Order['status'], details: Record<string, unknown>): Order {
  return {
    id, user_id: 'cust-1', organization_id: null, deployment_id: null, order_number: `ORD-${id}`,
    item_name: 'NVIDIA L4 (24 GB)', provider_name: 'Mumbai', order_date: '2026-12-16T10:00:00Z', duration_minutes: 60,
    total_cost: 118, currency: 'INR', status, details: { payment_status: 'Paid (wallet)', ...details },
    created_at: '2026-12-16T10:00:00Z', updated_at: '2026-12-16T10:00:00Z',
  } as Order
}

function workspace(orders: Order[], deployments: Record<string, unknown>[] = []): CustomerWorkspace {
  return {
    profile: { user_id: 'cust-1', full_name: 'Test', email: 't@example.test', username: 't', avatar_path: null, role: 'customer', status: 'active', organization_id: null },
    organizations: [], organization_members: [], user_access_policies: [], gpu_providers: [], gpu_listings: [], saved_gpu_listings: [],
    deployments, orders, usage_records: [], wallet: null, wallet_transactions: [], api_keys: [], ssh_public_keys: [], notifications: [],
    order_reviews: [], notebook_sessions: [], inference_requests: [], customer_plans: [],
  } as CustomerWorkspace
}

const view = (o: Order): OrderView => selectOrders(workspace([o]))[0]

let root: Root | null = null

async function flush(times = 5) {
  for (let i = 0; i < times; i++) await act(async () => { await new Promise((r) => setTimeout(r, 15)) })
}

async function render(orders: Order[], deployments: Record<string, unknown>[] = []) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={['/dashboard/app/orders']}>
        <WorkspaceProvider loader={() => Promise.resolve(workspace(orders, deployments))}>
          <Routes><Route path="/dashboard/app/orders" element={<OrdersPage />} /></Routes>
        </WorkspaceProvider>
      </MemoryRouter>,
    )
  })
  await flush()
}

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === text) as HTMLButtonElement | undefined
async function click(el: HTMLElement | undefined | null) {
  expect(el).toBeTruthy()
  await act(async () => { el!.click() })
  await flush()
}
const text = () => document.body.textContent ?? ''

beforeEach(() => { mockUpdate = vi.spyOn(serviceClients, 'updateOrderStatus') })
afterEach(() => {
  vi.restoreAllMocks()
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('cancel policy and outcome text', () => {
  it('explains the full refund before the start, no refund after it, and nothing for a card order', () => {
    expect(cancelPolicyText(view(order('a', 'running', { payment_method: 'wallet', reservation_starts_at: inMinutes(10) }))))
      .toMatch(/^Cancelling before .+ refunds the full amount charged \(₹118, GST included\) to your wallet\.$/)
    expect(cancelPolicyText(view(order('b', 'running', { payment_method: 'wallet', reservation_starts_at: inMinutes(-1) }))))
      .toBe('This reservation has already started, so cancelling now does not refund the wallet charge.')
    // no server start time: never trusts the client-editable start_date
    expect(cancelPolicyText(view(order('c', 'running', { payment_method: 'wallet', start_date: '31 Dec 2099, 10:00' }))))
      .toMatch(/already started/)
    expect(cancelPolicyText(view(order('d', 'running', { payment_method: 'card' })))).toMatch(/simulated card/)
  })

  it('reports what the server did', () => {
    const o = view(order('a', 'running', {}))
    expect(cancelOutcomeMessage(o, { refunded: true, amount: 118, transaction_id: 'rf', reason: null })).toBe('Order ORD-a cancelled. ₹118.00 refunded to your wallet.')
    expect(cancelOutcomeMessage(o, { refunded: false, amount: 0, transaction_id: null, reason: 'reservation_started' })).toBe('Order ORD-a cancelled. No refund: the reservation had already started.')
    expect(cancelOutcomeMessage(o, { refunded: false, amount: 0, transaction_id: null, reason: 'already_refunded' })).toBe('Order ORD-a cancelled. Its wallet charge was already refunded.')
    expect(cancelOutcomeMessage(o, null)).toBe('Order ORD-a cancelled.')
  })
})

describe('Orders page cancellation', () => {
  it('cancels a running wallet order and shows the refund the server made', async () => {
    mockUpdate.mockResolvedValue({ refunded: true, amount: 118, transaction_id: 'rf-1', reason: null })
    await render([order('w1', 'running', { payment_method: 'wallet', reservation_starts_at: inMinutes(10) })])
    await click(document.querySelector<HTMLElement>('button[aria-label="View Details for ORD-w1"]'))
    await click(button('Cancel Order'))
    expect(text()).toContain('Cancel compute order ORD-w1?')
    expect(text()).toContain('refunds the full amount charged')
    await click(button('Cancel order'))
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith('w1', 'cancelled') // only the status: the server decides the refund
    expect(text()).toContain('Order ORD-w1 cancelled. ₹118.00 refunded to your wallet.')
  })

  it('shows the server refusal (e.g. payment still confirming) and keeps the order', async () => {
    mockUpdate.mockRejectedValue(new CustomerApiError('server', 'Payment for this order is still being confirmed. Please try again shortly.', 409))
    await render([order('w2', 'running', { payment_method: 'wallet', reservation_starts_at: inMinutes(10) })])
    await click(document.querySelector<HTMLElement>('button[aria-label="View Details for ORD-w2"]'))
    await click(button('Cancel Order'))
    await click(button('Cancel order'))
    expect(text()).toContain('Payment for this order is still being confirmed.')
    expect(text()).not.toContain('Order ORD-w2 cancelled.')
  })

  it('offers no cancel action for completed or cancelled orders', async () => {
    await render([order('c1', 'completed', { payment_method: 'wallet' }), order('c2', 'cancelled', { payment_method: 'wallet' })])
    for (const id of ['c1', 'c2']) {
      await click(document.querySelector<HTMLElement>(`button[aria-label="View Details for ORD-${id}"]`))
      expect(button('Cancel Order')).toBeUndefined()
      await click(button('Close'))
    }
  })

  it('restores an archived cancelled order as cancelled, never as completed', async () => {
    mockUpdate.mockResolvedValue(null)
    await render([order('a1', 'archived', { payment_method: 'wallet', cancelled_at: '2026-12-16T10:05:00Z' })])
    await click([...document.querySelectorAll('button')].find((b) => /Archived/.test(b.textContent || '')))
    await click(document.querySelector<HTMLElement>('button[aria-label="View Details for ORD-a1"]'))
    await click(button('Restore to History'))
    await click(button('Restore order'))
    expect(mockUpdate).toHaveBeenCalledWith('a1', 'cancelled')
  })
})

// ── Deployment-linked orders (reconciliation 2026-12-17): the deployment service owns their status ───────────────
const DEP = '0b9a1f0e-3c41-4f7a-9d55-1c2b3a4d5e6f'
const depOrder = (id: string, status: Order['status'], details: Record<string, unknown> = {}) =>
  ({ ...order(id, status, { payment_method: 'Prepaid Wallet', ...details }), deployment_id: DEP }) as Order
const dep = (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: DEP, status: 'terminated', metadata, ...extra })

describe('deployment-linked orders', () => {
  it('derives Ended only for a completed deployment order whose reservation ran out', () => {
    const now = Date.parse('2026-12-17T12:00:00Z')
    const ws = (o: Order, d: Record<string, unknown>[]) => selectOrders(workspace([o], d), now)[0]
    expect(ws(depOrder('e1', 'completed'), [dep({ reservation_expired: true })]).ended).toBe(true)
    expect(ws(depOrder('e2', 'completed'), [dep({ reserved_until: '2026-12-17T11:00:00Z' })]).ended).toBe(true)
    expect(ws(depOrder('e3', 'completed'), [dep({}, { reserved_until: '2026-12-17T11:59:59Z' })]).ended).toBe(true)
    expect(ws(depOrder('e4', 'completed'), [dep({ reserved_until: '2026-12-17T13:00:00Z' })]).ended).toBe(false) // stopped early
    expect(ws(depOrder('e5', 'running'), [dep({ reservation_expired: true })]).ended).toBe(false)
    expect(ws(depOrder('e6', 'completed'), []).ended).toBe(false) // deployment not loaded: plain Completed
    expect(ws(order('e7', 'completed', {}), [dep({ reservation_expired: true })]).ended).toBe(false) // not linked
    const ended = ws(depOrder('e8', 'completed'), [dep({ reservation_expired: true })])
    expect(orderStatusLabel(ended)).toBe('Ended')
    expect(ended.status).toBe('completed') // still counted under Completed
  })

  it('hides Cancel for a running deployment order and links to its deployment instead', async () => {
    await render([depOrder('d1', 'running')])
    await click(document.querySelector<HTMLElement>('button[aria-label="View Details for ORD-d1"]'))
    expect(button('Cancel Order')).toBeUndefined()
    const manage = [...document.querySelectorAll('a')].find((a) => (a.textContent || '').includes('Manage deployment'))
    expect(manage?.getAttribute('href')).toBe(`/dashboard/app/deployments?id=${DEP}`)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('shows Ended in the list for an expired deployment order', async () => {
    await render([depOrder('d2', 'completed')], [dep({ reservation_expired: true })])
    expect(text()).toContain('Ended')
  })

  it('restores an archived released deployment order as cancelled', async () => {
    mockUpdate.mockResolvedValue(null)
    await render([depOrder('d3', 'archived', { release_reason: 'Deployment did not run' })])
    await click([...document.querySelectorAll('button')].find((b) => /Archived/.test(b.textContent || '')))
    await click(document.querySelector<HTMLElement>('button[aria-label="View Details for ORD-d3"]'))
    await click(button('Restore to History'))
    await click(button('Restore order'))
    expect(mockUpdate).toHaveBeenCalledWith('d3', 'cancelled')
  })

  it('shows the server message when a change is refused as deployment-managed', async () => {
    mockUpdate.mockRejectedValue(new CustomerApiError('bad_request', 'This order belongs to a GPU deployment. Stop or terminate the deployment from the Deployments page; the order is updated automatically.', 409))
    await render([depOrder('d4', 'completed')])
    await click(document.querySelector<HTMLElement>('button[aria-label="View Details for ORD-d4"]'))
    await click(button('Archive Order'))
    await click(button('Archive order'))
    expect(text()).toContain('This order belongs to a GPU deployment.')
  })
})
