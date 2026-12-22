import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'

// Customer Management → View Details modal, with the ID formats the API really returns:
// the list's display ID is `cst_` + the first 16 characters of profiles.user_id; account, wallet and plan
// APIs only accept the full user_id. Regression: the modal used to send the display ID and every account tab 404'd.
vi.mock('../components/dashboard/DashboardLayout', () => ({ DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../lib/customerService', () => ({
  fetchCustomers: vi.fn(),
  fetchCustomerSummary: vi.fn(async () => ({ total: 1, online: 0, active: 1, inactive: 0 })),
  fetchCustomerDetails: vi.fn(),
  fetchCustomerAccount: vi.fn(),
  updateCustomerPlan: vi.fn(),
  creditCustomerWallet: vi.fn(),
  exportCustomersCsv: vi.fn(),
  syncCognitoCustomers: vi.fn(),
}))

import CustomerManagement from '../pages/dashboard/CustomerManagement'
import { CustomerDetailsModal } from '../components/dashboard/CustomerDetailsModal'
import {
  exportCustomersCsv,
  syncCognitoCustomers,
  fetchCustomers,
  fetchCustomerAccount,
  fetchCustomerDetails,
  type CustomerAccount,
  type CustomerDetailsRecord,
} from '../lib/customerService'

const USER_ID = '3f2a9c1e-7b4d-4e8a-9c1e-2b4d6f8a0c1e' // profiles.user_id (Cognito sub)
const DISPLAY_ID = `cst_${USER_ID.slice(0, 16)}` // what the list shows as customer_id

const mockAccount = vi.mocked(fetchCustomerAccount)
const mockDetails = vi.mocked(fetchCustomerDetails)
const mockList = vi.mocked(fetchCustomers)

const details = {
  customer_id: DISPLAY_ID, cognito_sub: USER_ID, full_name: 'Asha Rao', email: 'asha@example.test', phone_number: null,
  organization: 'Acme', role: 'customer', registration_date: '2026-11-01T00:00:00Z', last_login_at: null, last_active_at: null,
  last_heartbeat_at: null, account_status: 'pending', activity_status: 'Active', login_count: 3, created_at: '2026-11-01T00:00:00Z',
  updated_at: null, previous_logins: [], activity_logs: [],
} as CustomerDetailsRecord

const account = {
  profile: { ...details, customer_id: USER_ID, auth_provider: 'cognito' },
  wallet: { balance: 1200, currency: 'INR', low_balance_alert_level: 'NORMAL', updated_at: null },
  transactions: [],
  payment_orders: [],
  spend: { month_start: '2026-12-01T00:00:00Z', currency: 'INR', this_month: 250, admin_spend_limit: null, customer_budget: null },
  deployments: [{ id: 'd1', name: 'trainer', model: 'Llama', gpu: 'L40S', region: 'Mumbai', status: 'running', hourly_rate: 100, currency: 'INR', runtime_hours: 5.5, created_at: null }],
  plan: { tier: 'Pro', trial_started_at: null, trial_ends_at: null, trial_status: 'none', updated_at: '2026-12-01T00:00:00Z' },
  history: [{ id: 'h1', action: 'admin.plan.updated', administrator_email: 'admin@x.test', details: { tier: 'Pro', reason: 'Pilot' }, created_at: '2026-12-01T00:00:00Z' }],
  gpu_usage: { total_deployments: 1, active_deployments: 1, total_gpu_hours: 5.5, total_charges_inr: 340, charges: [] },
  llm_usage: {
    total_requests: 3, successful_requests: 2, failed_requests: 1, input_tokens: 1500, output_tokens: 300, total_cost_inr: 0.5,
    models: [{ model: 'llama-3.1-8b', provider: 'groq', requests: 2, failed: 0, input_tokens: 1500, output_tokens: 300, cost: 0.5, last_used_at: null }],
    recent_requests: [],
  },
  access_policy: null,
  warnings: [],
} as unknown as CustomerAccount

// jsdom has no IntersectionObserver (used by the page's animated counters).
globalThis.IntersectionObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return [] }
} as unknown as typeof IntersectionObserver

let host: HTMLDivElement
let root: Root
const text = () => host.textContent || ''
const tab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === label)!
const buttonByText = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out; page text: ${text().slice(0, 300)}`)
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
}
const renderModal = (customerId: string, onClose = vi.fn()) =>
  act(async () => {
    root.render(<CustomerDetailsModal customerId={customerId} renderStatusBadge={(s) => <span>{s}</span>} onClose={onClose} />)
  })

beforeEach(() => {
  mockAccount.mockReset()
  mockDetails.mockReset()
  mockList.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('CustomerDetailsModal', () => {
  it('opened with the cst_ display ID, loads the account with the full user_id and shows every section', async () => {
    mockDetails.mockResolvedValue(details)
    mockAccount.mockResolvedValue(account)
    await renderModal(DISPLAY_ID)
    await until(() => mockAccount.mock.calls.length > 0)
    expect(mockDetails).toHaveBeenCalledWith(DISPLAY_ID)
    expect(mockAccount).toHaveBeenCalledWith(USER_ID)
    expect(mockAccount).not.toHaveBeenCalledWith(DISPLAY_ID)

    expect(host.querySelector('[role="dialog"]')!.getAttribute('aria-modal')).toBe('true')
    expect(text()).toContain('Asha Rao')
    expect(text()).toContain('asha@example.test')
    expect(text()).toContain(`ID ${DISPLAY_ID}`)
    // The stored account status in the shared badge, not "active".
    expect(host.querySelector<HTMLElement>('header [data-account-status]')!.dataset.accountStatus).toBe('pending')
    expect(host.querySelector('header [data-account-status]')!.textContent).toBe('Pending')
    expect(host.querySelectorAll('[role="tab"]')).toHaveLength(8)

    await act(async () => tab('GPU Usage').click())
    await until(() => text().includes('5.5 h'))
    expect(text()).toContain('trainer')
    expect(text()).toContain('₹340')

    await act(async () => tab('LLM Usage').click())
    expect(text()).toContain('llama-3.1-8b')
    expect(text()).toContain('1,500')
    expect(text()).toMatch(/Requests\s*3/)
    expect(text()).toMatch(/Successful\s*2/)
    expect(text()).toMatch(/Failed\s*1/)
    expect(text()).not.toContain('did not return LLM usage')

    await act(async () => tab('Account & Access').click())
    expect(text()).toContain('No custom access policy: platform defaults apply.')

    await act(async () => tab('Subscription & Plan').click())
    expect(text()).toContain('Tier: Pro')
    expect(text()).toContain('“Pilot”')

    await act(async () => tab('Admin Actions').click())
    expect(host.querySelector('form[aria-label="Credit customer wallet"]')).not.toBeNull()
    expect(host.querySelector('form[aria-label="Assign plan and trial"]')).not.toBeNull()
  })

  it('an API server that predates LLM usage gets an explicit message, not a blank tab', async () => {
    mockDetails.mockResolvedValue(details)
    const { llm_usage: _omit, ...oldServerAccount } = account as CustomerAccount & { llm_usage?: unknown }
    mockAccount.mockResolvedValue(oldServerAccount as CustomerAccount)
    await renderModal(USER_ID)
    await until(() => mockAccount.mock.calls.length > 0)
    await act(async () => tab('LLM Usage').click())
    expect(text()).toContain('The API server did not return LLM usage')
  })

  it('Retry after a failed details load reloads the details and then the account', async () => {
    mockDetails.mockRejectedValueOnce(new Error('Failed to load customer details: Bad Gateway')).mockResolvedValueOnce(details)
    mockAccount.mockResolvedValue(account)
    await renderModal(DISPLAY_ID)
    await until(() => text().includes('Bad Gateway'))
    expect(mockAccount).not.toHaveBeenCalled()

    await act(async () => buttonByText('Retry')!.click())
    await until(() => mockAccount.mock.calls.length === 1)
    expect(mockDetails).toHaveBeenCalledTimes(2)
    expect(mockAccount).toHaveBeenCalledWith(USER_ID)
    expect(text()).toContain('Asha Rao')
  })

  it('Retry after a failed account load reloads both requests; the profile stays usable meanwhile', async () => {
    mockDetails.mockResolvedValue(details)
    mockAccount.mockRejectedValueOnce(new Error('Account service down')).mockResolvedValueOnce(account)
    await renderModal(USER_ID)
    await until(() => mockAccount.mock.calls.length === 1)
    expect(text()).toContain('Acme')

    await act(async () => tab('Wallet & Billing').click())
    await until(() => text().includes('Account service down'))
    await act(async () => buttonByText('Retry')!.click())
    await until(() => text().includes('Spent this month'))
    expect(mockDetails).toHaveBeenCalledTimes(2)
    expect(mockAccount.mock.calls).toEqual([[USER_ID], [USER_ID]])
  })

  it('closes on Escape and on the close button', async () => {
    mockDetails.mockResolvedValue(details)
    mockAccount.mockResolvedValue(account)
    const onClose = vi.fn()
    await renderModal(USER_ID, onClose)
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Close customer details"]')!.click())
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

describe('Customer Management → View Details', () => {
  it('opens the modal with the full user_id from the row, not the cst_ display ID', async () => {
    mockList.mockResolvedValue({
      customers: [{ ...details, account_status: 'active' }],
      pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
    } as unknown as Awaited<ReturnType<typeof fetchCustomers>>)
    mockDetails.mockResolvedValue(details)
    mockAccount.mockResolvedValue(account)
    await act(async () => {
      root.render(<MemoryRouter><CustomerManagement /></MemoryRouter>)
    })
    await until(() => text().includes('View Details'))
    await act(async () => buttonByText('View Details')!.click())
    await until(() => mockAccount.mock.calls.length > 0)
    expect(mockDetails).toHaveBeenCalledWith(USER_ID)
    expect(mockAccount).toHaveBeenCalledWith(USER_ID)
  })

  async function renderPage() {
    mockList.mockResolvedValue({
      customers: [{ ...details, account_status: 'active' }],
      pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
    } as unknown as Awaited<ReturnType<typeof fetchCustomers>>)
    await act(async () => {
      root.render(<MemoryRouter><CustomerManagement /></MemoryRouter>)
    })
    await until(() => text().includes('View Details'))
  }

  it('Sync Cognito shows the backend reason when it cannot run, never a "0 synced" success', async () => {
    vi.mocked(syncCognitoCustomers).mockRejectedValueOnce(new Error('Cognito sync is not configured: no AWS credentials are available to the backend.'))
    await renderPage()
    const sync = [...host.querySelectorAll('button')].find((b) => /Sync/i.test(b.textContent || ''))!
    await act(async () => sync.click())
    await until(() => text().includes('no AWS credentials'))
    expect(text()).not.toContain('sync complete')
  })

  it('Sync Cognito reports created, existing and skipped counts', async () => {
    vi.mocked(syncCognitoCustomers).mockResolvedValueOnce({
      ok: true, syncedCount: 9, eligibleCount: 5, existingCount: 3, newCount: 2, skippedCount: 4, conflictCount: 0, failedCount: 0,
    })
    await renderPage()
    const sync = [...host.querySelectorAll('button')].find((b) => /Sync/i.test(b.textContent || ''))!
    await act(async () => sync.click())
    await until(() => text().includes('2 new profiles created'))
    expect(text()).toContain('3 already present')
  })

  it('Export Snapshot downloads the JSON customer snapshot for the current account tab', async () => {
    await renderPage()
    await act(async () => buttonByText('Export Snapshot')!.click())
    expect(vi.mocked(exportCustomersCsv)).toHaveBeenCalledWith('real', 'json')
    expect(text()).not.toContain('Backup Database')
  })
})
