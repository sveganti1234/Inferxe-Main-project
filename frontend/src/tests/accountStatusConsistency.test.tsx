/**
 * Account status (profiles.status) is shown identically on the User Directory and Customer Management:
 * the same five values, labels and badge, and filters that match one status exactly. Activity status
 * (Online / Active / Inactive 5d+) is a separate column on Customer Management and is not mixed in.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../components/dashboard/DashboardLayout', () => ({ DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../lib/authStore', async (original) => ({ ...(await original<typeof import('../lib/authStore')>()), getSession: () => ({ token: 't', user: {} }) }))
vi.mock('../lib/customerService', () => ({
  fetchCustomers: vi.fn(),
  fetchCustomerSummary: vi.fn(async () => ({ total: 5, online: 0, active: 0, inactive: 5 })),
  fetchCustomerDetails: vi.fn(),
  fetchCustomerAccount: vi.fn(),
  updateCustomerPlan: vi.fn(),
  creditCustomerWallet: vi.fn(),
  exportCustomersCsv: vi.fn(),
  syncCognitoCustomers: vi.fn(),
}))

import UsersList from '../pages/dashboard/UsersList'
import CustomerManagement from '../pages/dashboard/CustomerManagement'
import { AccountStatusBadge } from '../components/dashboard/AccountStatusBadge'
import { toAccountStatus, ACCOUNT_STATUS_LABELS } from '../lib/accountStatus'
import { fetchCustomers } from '../lib/customerService'
import { jsonResponse } from './customer/fixtures'

globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } } as unknown as typeof IntersectionObserver

// One customer per stored status, plus a value outside the profiles.status constraint.
const STORED = ['active', 'inactive', 'pending', 'suspended', 'archived'] as const
const EXPECTED: Record<(typeof STORED)[number], { value: string; label: string }> = {
  active: { value: 'active', label: 'Active' },
  inactive: { value: 'inactive', label: 'Inactive' },
  pending: { value: 'pending', label: 'Pending' },
  suspended: { value: 'suspended', label: 'Suspended' },
  archived: { value: 'unknown', label: 'Unknown' },
}
const nameOf = (s: string) => `Customer ${s}`
const idOf = (s: string) => `3f2a9c1e-7b4d-4e8a-9c1e-${s.padEnd(12, '0').slice(0, 12)}`

/** What /api/admin/data/users returns (raw profiles.status: the frontend must cope with any value). */
const directoryRows = STORED.map((s) => ({
  user_id: idOf(s), full_name: nameOf(s), email: `${s}@example.test`, role: 'customer', status: s,
  created_at: '2026-12-01T00:00:00Z', access_policy: {},
}))
/** What /api/admin/customers returns for the same profiles (backend toAccountStatus already applied). */
const customerRows = STORED.map((s) => ({
  customer_id: `cst_${idOf(s).slice(0, 16)}`, cognito_sub: idOf(s), full_name: nameOf(s), email: `${s}@example.test`,
  phone_number: null, organization: null, role: 'customer', registration_date: '2026-12-01T00:00:00Z',
  last_login_at: null, last_active_at: null, last_heartbeat_at: null, account_status: toAccountStatus(s),
  activity_status: 'Inactive', login_count: 0, created_at: '2026-12-01T00:00:00Z', updated_at: null,
}))

let host: HTMLElement
let root: Root
const text = () => host.textContent || ''
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out; text: ${text().slice(0, 200)}`)
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
}
/** The account-status badge in the table row of the named customer. */
function badgeFor(name: string) {
  const row = [...host.querySelectorAll('tbody tr')].find((tr) => (tr.textContent || '').includes(name))
  const badge = row?.querySelector<HTMLElement>('[data-account-status]')
  return badge ? { value: badge.dataset.accountStatus, label: badge.textContent } : null
}
const visibleNames = () => STORED.map(nameOf).filter((n) => [...host.querySelectorAll('tbody tr')].some((tr) => (tr.textContent || '').includes(n)))
const chip = (group: Element | Document, label: string) =>
  [...group.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)!

async function renderDirectory() {
  vi.mocked(globalThis.fetch).mockImplementation(async () => jsonResponse(200, { ok: true, users: directoryRows }))
  await act(async () => root.render(<MemoryRouter><UsersList /></MemoryRouter>))
  await until(() => visibleNames().length === STORED.length)
}
async function renderCustomerManagement() {
  vi.mocked(fetchCustomers).mockImplementation(async (p) => {
    const rows = p.accountStatus && p.accountStatus !== 'all' ? customerRows.filter((c) => c.account_status === p.accountStatus) : customerRows
    return { customers: rows, pagination: { total: rows.length, page: 1, limit: 20, totalPages: 1 } } as unknown as Awaited<ReturnType<typeof fetchCustomers>>
  })
  await act(async () => root.render(<MemoryRouter><CustomerManagement /></MemoryRouter>))
  await until(() => visibleNames().length === STORED.length)
}

beforeEach(() => {
  vi.mocked(fetchCustomers).mockReset()
  vi.mocked(globalThis.fetch).mockReset()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('shared account status', () => {
  it('maps every stored value to itself and anything else to Unknown (never Active)', () => {
    for (const s of STORED) expect(toAccountStatus(s)).toBe(EXPECTED[s].value)
    for (const v of [null, undefined, '', 'ACTIVE', 'deleted', 1]) expect(toAccountStatus(v)).toBe('unknown')
    expect(Object.keys(ACCOUNT_STATUS_LABELS).sort()).toEqual(['active', 'inactive', 'pending', 'suspended', 'unknown'])
  })

  it('renders one badge per status with its label and colour class', async () => {
    await act(async () => root.render(<div>{STORED.map((s) => <AccountStatusBadge key={s} status={s} />)}</div>))
    const badges = [...host.querySelectorAll<HTMLElement>('[data-account-status]')]
    expect(badges.map((b) => [b.dataset.accountStatus, b.textContent, b.className])).toEqual(
      STORED.map((s) => [EXPECTED[s].value, EXPECTED[s].label, `dash-status-dot dash-status-dot--${EXPECTED[s].value}`]),
    )
  })
})

describe('User Directory and Customer Management show identical account statuses', () => {
  it('each customer has the same status value and label on both pages', async () => {
    await renderDirectory()
    const directory = Object.fromEntries(STORED.map((s) => [s, badgeFor(nameOf(s))]))
    act(() => root.unmount())
    root = createRoot(host)
    await renderCustomerManagement()
    const management = Object.fromEntries(STORED.map((s) => [s, badgeFor(nameOf(s))]))

    for (const s of STORED) {
      expect(directory[s], `User Directory: ${s}`).toEqual(EXPECTED[s])
      expect(management[s], `Customer Management: ${s}`).toEqual(EXPECTED[s])
    }
    // The activity column is separate: these customers are all activity "Inactive (5d+)" whatever their account status.
    expect(text()).toContain('Inactive (5d+)')
  })

  it('User Directory status filters each match exactly one status (Inactive no longer includes Suspended)', async () => {
    await renderDirectory()
    for (const [label, only] of [['Active', 'active'], ['Inactive', 'inactive'], ['Pending', 'pending'], ['Suspended', 'suspended']] as const) {
      await act(async () => chip(host, label).click())
      expect(visibleNames(), label).toEqual([nameOf(only)])
    }
    await act(async () => chip(host, 'All Users').click())
    expect(visibleNames()).toHaveLength(STORED.length)
  })

  it('Customer Management account filters use the same labels and request that exact status', async () => {
    await renderCustomerManagement()
    const group = host.querySelector('[aria-label="Account status filter"]')!
    expect([...group.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['All Accounts', 'Active', 'Inactive', 'Pending', 'Suspended'])
    for (const [label, only] of [['Active', 'active'], ['Inactive', 'inactive'], ['Pending', 'pending'], ['Suspended', 'suspended']] as const) {
      await act(async () => chip(group, label).click())
      await until(() => vi.mocked(fetchCustomers).mock.lastCall?.[0].accountStatus === only)
      await until(() => visibleNames().length === 1)
      expect(visibleNames(), label).toEqual([nameOf(only)])
    }
  })
})
