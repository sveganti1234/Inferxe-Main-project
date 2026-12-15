import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import SettingsPage, {
  SETTINGS_STORAGE_KEY,
  DEFAULT_WORKSPACE_SETTINGS,
} from '../../features/customer/pages/SettingsPage'
import { WorkspaceProvider } from '../../features/customer/data/WorkspaceContext'
import type { CustomerWorkspace } from '../../features/customer/data/types'

const mockWorkspace: CustomerWorkspace = {
  customer: {
    id: 'cust-1',
    name: 'Vegantisahith',
    email: 'vegantisahith@gmail.com',
    status: 'active',
  },
  profile: {
    id: 'prof-1',
    customer_id: 'cust-1',
    user_id: 'usr-1',
    full_name: 'Vegantisahith',
    email: 'vegantisahith@gmail.com',
    avatar_url: null,
    is_active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  organizations: [
    {
      id: 'org-1',
      name: 'Customer Workspace',
      slug: 'cust-ws',
      status: 'active',
      billing_email: 'vegantisahith@gmail.com',
      created_at: '2026-01-01T00:00:00Z',
    },
  ],
  wallet_accounts: [{ id: 'w-1', balance: 10000, currency: 'INR' }],
  deployments: [],
  instances: [],
  user_access_policies: [],
  gpu_providers: [],
  saved_gpu_listings: [],
  gpu_listings: [],
  inference_requests: [],
}

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(DEFAULT_WORKSPACE_SETTINGS))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  host.remove()
  vi.restoreAllMocks()
})

const renderSettings = async (entry = '/dashboard/app/settings?section=workspace') => {
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <WorkspaceProvider loader={async () => mockWorkspace}>
          <Routes>
            <Route path="/dashboard/app/settings" element={<SettingsPage />} />
          </Routes>
        </WorkspaceProvider>
      </MemoryRouter>,
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('Unified Settings (Account & Workspace)', () => {
  it('renders breadcrumb, unified Settings header, tabs, and backlink', async () => {
    await renderSettings()

    const breadcrumb = host.querySelector('.cx-page-breadcrumb')
    expect(breadcrumb?.textContent).toContain('Customer Portal')
    expect(breadcrumb?.textContent).toContain('Settings')
    expect(breadcrumb?.textContent).toContain('Workspace Settings')

    const header = host.querySelector('.cx-page-header')
    expect(header?.querySelector('h1')?.textContent).toBe('Settings')

    const backLink = header?.querySelector('a')
    expect(backLink?.textContent).toContain('Back to overview')
    expect(backLink?.getAttribute('href')).toBe('/dashboard/app')

    expect(host.querySelector('#cx-settings-tab-account')?.textContent).toContain('Account Settings')
    expect(host.querySelector('#cx-settings-tab-workspace')?.getAttribute('aria-selected')).toBe('true')
  })

  it('defaults to Account Settings and switches smoothly between Account and Workspace tabs without duplicating headers', async () => {
    await renderSettings('/dashboard/app/settings')

    expect(host.querySelector('#cx-settings-tab-account')?.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelectorAll('h1')).toHaveLength(1)
    expect(host.textContent).toContain('Profile Credentials')
    expect(host.textContent).toContain('Change Account Password')

    const workspaceTab = host.querySelector('#cx-settings-tab-workspace') as HTMLButtonElement
    await act(async () => {
      workspaceTab.click()
    })

    expect(workspaceTab.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelectorAll('h1')).toHaveLength(1)
    expect(host.textContent).toContain('Workspace Preferences')
    expect(host.textContent).toContain('Organization & Account')
  })

  it('renders Workspace Preferences card with inputs and checkboxes', async () => {
    await renderSettings()

    expect(host.textContent).toContain('Workspace Preferences')
    expect(host.textContent).toContain('Local settings')
    expect(host.textContent).toContain('Monthly Spending Limit (₹)')
    expect(host.textContent).toContain('Allowed API CORS Origins')
    expect(host.textContent).toContain('Spending & Over-quota Notifications')
    expect(host.textContent).toContain('Weekly Summary Telemetry Report')
    expect(host.textContent).toContain('Users Directory')

    const limitInput = host.querySelector('#cx-monthly-limit') as HTMLInputElement
    expect(limitInput).toBeTruthy()
    expect(limitInput.value).toBe('10000')

    const corsInput = host.querySelector('#cx-cors-origins') as HTMLInputElement
    expect(corsInput).toBeTruthy()
    expect(corsInput.value).toContain('https://app.novatech.ai')

    const saveBtn = host.querySelector('.cx-save-prefs-btn') as HTMLButtonElement
    expect(saveBtn).toBeTruthy()
    expect(saveBtn.textContent).toContain('Save Preferences')
  })

  it('saves updated preferences to localStorage and displays success notice', async () => {
    await renderSettings()

    const limitInput = host.querySelector('#cx-monthly-limit') as HTMLInputElement
    await act(async () => {
      setInputValue(limitInput, '25000')
    })

    const saveBtn = host.querySelector('.cx-save-prefs-btn') as HTMLButtonElement
    await act(async () => {
      saveBtn.click()
    })

    expect(host.textContent).toContain('Workspace preferences saved successfully.')

    const stored = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}')
    expect(stored.spendingLimit).toBe('25000')
  })

  it('does not mix personal profile/password inputs into the Workspace Settings tab', async () => {
    await renderSettings()

    expect(host.textContent).not.toContain('Change Account Password')
    expect(host.textContent).not.toContain('Profile Credentials')
    expect(host.querySelector('.cx-update-pwd-btn')).toBeNull()
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(host.querySelector('input[autocomplete="name"]')).toBeNull()
  })

  it('shows organization & account details with sign-out', async () => {
    await renderSettings()

    expect(host.textContent).toContain('Organization & Account')
    expect(host.textContent).toContain('Organization Name')
    expect(host.textContent).toContain('Customer Workspace')
    expect(host.textContent).toContain('Account limits')
    expect(host.textContent).toContain('Default limits')
    expect(host.textContent).toContain('Created')

    const signOut = Array.from(host.querySelectorAll('button')).find((b) => /Sign out/.test(b.textContent ?? ''))
    expect(signOut).toBeTruthy()
  })

  it('toggles notification preferences by clicking the whole row and saves them', async () => {
    await renderSettings()

    const weekly = host.querySelector('#cx-weekly-report') as HTMLInputElement
    expect(weekly.checked).toBe(false)
    const row = weekly.closest('label') as HTMLLabelElement
    await act(async () => {
      ;(row.querySelector('.cx-settings-check-title') as HTMLElement).click()
    })
    expect(weekly.checked).toBe(true)

    await act(async () => {
      ;(host.querySelector('.cx-save-prefs-btn') as HTMLButtonElement).click()
    })
    const stored = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}')
    expect(stored.weeklyReport).toBe(true)
  })

  it('includes Chatbot & Help tab beside Workspace Settings and switches cleanly without duplicate headings', async () => {
    await renderSettings('/dashboard/app/settings')

    const tabs = [...host.querySelectorAll('[role="tablist"][aria-label="Settings sections"] [role="tab"]')]
    expect(tabs.map((t) => t.textContent?.trim())).toEqual([
      'Account Settings',
      'Workspace Settings',
      'Chatbot & Help',
    ])

    const helpTab = host.querySelector('#cx-settings-tab-help') as HTMLButtonElement
    await act(async () => {
      helpTab.click()
    })

    expect(helpTab.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector('.cx-page-breadcrumb__curr')?.textContent).toBe('Chatbot & Help')
    expect(host.querySelectorAll('h1')).toHaveLength(1)
    expect(host.textContent).toContain('Frequently Asked Questions & Support Hub')
    expect(host.textContent).toContain('Need instant answers? Ask our AI Chatbot')

    await renderSettings('/dashboard/app/settings?section=help')
    expect(host.querySelector('#cx-settings-tab-help')?.getAttribute('aria-selected')).toBe('true')
    expect(host.textContent).toContain('Frequently Asked Questions & Support Hub')
  })
})
