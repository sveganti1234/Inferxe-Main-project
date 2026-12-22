/** Users Directory: access can be revoked and restored and limits edited; administrator rows offer neither. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../components/dashboard/DashboardLayout', () => ({ DashboardLayout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../components/ui/Counter', () => ({
  Counter: ({ to, prefix = '', suffix = '' }: { to: number; prefix?: string; suffix?: string }) => <span>{prefix}{to}{suffix}</span>,
}))
vi.mock('../lib/authStore', async (original) => ({ ...(await original<typeof import('../lib/authStore')>()), getSession: () => ({ token: 't', user: {} }) }))

import UsersList from '../pages/dashboard/UsersList'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)
globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } } as unknown as typeof IntersectionObserver

const row = (user_id: string, full_name: string, role: string, status: string) =>
  ({ user_id, full_name, role, status, email: `${user_id}@example.test`, created_at: '2026-12-01T00:00:00Z', access_policy: {} as Record<string, unknown> })
let users: ReturnType<typeof row>[]
let patches: unknown[]
let refusal: string | null
let host: HTMLElement
let root: Root

beforeEach(async () => {
  patches = []
  refusal = null
  users = [row('c1', 'Asha', 'customer', 'active'), row('a1', 'Boss', 'admin', 'active')]
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  mockFetch.mockReset()
  mockFetch.mockImplementation(async (input, init) => {
    if (init?.method === 'PATCH') {
      const user = users.find((u) => String(input).endsWith(`/${u.user_id}`))!
      const { status, ...limits } = JSON.parse(String(init.body))
      patches.push(JSON.parse(String(init.body)))
      if (refusal) return jsonResponse(403, { ok: false, error: refusal })
      if (status) user.status = status
      Object.assign(user.access_policy, limits)
    }
    return jsonResponse(200, { ok: true, users })
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(<MemoryRouter><UsersList /></MemoryRouter>))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)

describe('Users Directory access buttons', () => {
  it('revokes a customer, then restores them', async () => {
    await act(async () => button('Revoke access for Asha')!.click())
    expect(users[0].status).toBe('inactive')
    expect(button('Revoke access for Asha')).toBeNull()
    await act(async () => button('Reactivate access for Asha')!.click())
    expect(users[0].status).toBe('active')
    expect(button('Revoke access for Asha')).not.toBeNull()
  })

  it('offers no access button for administrators and does not count them as customers', () => {
    expect(host.textContent).toContain('Boss')
    expect(button('Revoke access for Boss')).toBeNull()
    expect(button('Reactivate access for Boss')).toBeNull()
    expect(button('Edit limits for Boss')).toBeNull()

    const cardCount = (title: string) => {
      const card = [...host.querySelectorAll('.dash-stat-card')].find((el) => el.textContent?.includes(title))
      return card?.querySelector('.dash-stat-value')?.textContent?.trim()
    }
    expect(cardCount('Customer Profiles')).toBe('1')
    expect(cardCount('Active Accounts')).toBe('1')
  })
})

describe('Users Directory limits', () => {
  const field = <T extends HTMLElement>(id: string) => host.querySelector<T>(`#edit-limits-${id}`)!
  const type = (el: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
  const open = () => act(async () => button('Edit limits for Asha')!.click())
  const save = () => act(async () => host.querySelector<HTMLButtonElement>('[role="dialog"] [type="submit"]')!.click())

  it('saves both limits, then removes the spend limit alone', async () => {
    await open()
    await type(field<HTMLInputElement>('spend'), '2500.50')
    await type(field<HTMLSelectElement>('rate'), '60 RPM (Standard Developer)')
    await save()
    expect(patches).toEqual([{ monthly_spend_limit: 2500.5, rate_limit: '60 RPM (Standard Developer)' }])
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain('60 RPM')

    await open()
    expect(field<HTMLInputElement>('spend').value).toBe('2500.5')
    await type(field<HTMLInputElement>('spend'), '')
    await save()
    expect(patches[1]).toEqual({ monthly_spend_limit: null })
  })

  it('sends nothing when nothing changed or the amount is negative, and shows a refusal', async () => {
    await open()
    await save()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    await open()
    await type(field<HTMLInputElement>('spend'), '-5')
    await save()
    expect(patches).toEqual([])
    refusal = 'You cannot manage users.'
    await type(field<HTMLInputElement>('spend'), '0')
    await save()
    expect(patches).toEqual([{ monthly_spend_limit: 0 }])
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(refusal)
  })
})
