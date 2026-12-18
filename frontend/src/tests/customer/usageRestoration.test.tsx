import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import UsagePage from '../../features/customer/pages/UsagePage'
import OverviewPage from '../../features/customer/pages/OverviewPage'
import { WorkspaceProvider } from '../../features/customer/data/WorkspaceContext'
import type { CustomerWorkspace } from '../../features/customer/data/types'
import { emptyWorkspace, TEST_SUB } from './fixtures'

const mockWorkspace: CustomerWorkspace = emptyWorkspace({
  wallet_accounts: [
    {
      id: 'w-1',
      user_id: TEST_SUB,
      organization_id: null,
      balance: 10000,
      currency: 'INR',
      status: 'active',
      created_at: null,
      updated_at: null,
    },
  ],
  deployments: [
    {
      id: 'dep-1',
      user_id: TEST_SUB,
      organization_id: null,
      listing_id: null,
      name: 'batch-worker',
      model_name: null,
      gpu_model: 'L4',
      region: 'Mumbai, IN',
      status: 'running',
      hourly_rate: 80,
      currency: 'INR',
      endpoint_url: null,
      started_at: '2026-01-01T00:00:00Z',
      stopped_at: null,
      metadata: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: null,
    },
    {
      id: 'dep-2',
      user_id: TEST_SUB,
      organization_id: null,
      listing_id: null,
      name: 'train-job',
      model_name: null,
      gpu_model: 'L40S',
      region: 'Mumbai, IN',
      status: 'running',
      hourly_rate: 80,
      currency: 'INR',
      endpoint_url: null,
      started_at: '2026-01-01T00:00:00Z',
      stopped_at: null,
      metadata: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: null,
    },
    {
      id: 'dep-3',
      user_id: TEST_SUB,
      organization_id: null,
      listing_id: null,
      name: 'idle-a100',
      model_name: null,
      gpu_model: 'A100',
      region: 'Mumbai, IN',
      status: 'stopped',
      hourly_rate: 160,
      currency: 'INR',
      endpoint_url: null,
      started_at: null,
      stopped_at: '2026-01-02T00:00:00Z',
      metadata: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: null,
    },
  ],
  inference_requests: [],
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => {
    root?.unmount()
  })
  root = null
  host.remove()
  vi.restoreAllMocks()
})

async function renderUsage() {
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={['/dashboard/app/usage']}>
        <WorkspaceProvider loader={async () => mockWorkspace}>
          <Routes>
            <Route path="/dashboard/app/usage" element={<UsagePage />} />
          </Routes>
        </WorkspaceProvider>
      </MemoryRouter>,
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
}

describe('Usage & Analytics GPU-only restoration', () => {
  it('renders breadcrumb, page title, and backlink', async () => {
    await renderUsage()

    expect(host.querySelector('.cx-page-breadcrumb')?.textContent).toContain('Usage & Analytics')
    expect(host.querySelector('.cx-page-header h1')?.textContent).toBe('Usage & Analytics')
    expect(host.querySelector('.cx-page-header a')?.getAttribute('href')).toBe('/dashboard/app')
  })

  it('shows burn and runway without repeating overview KPIs or a fleet table', async () => {
    await renderUsage()

    expect(host.querySelector('.cx-analytics-toolbar h2')?.textContent).toBe('Usage & Analytics')
    const metrics = host.querySelectorAll('.cx-analytics-grid--2 .cx-analytics-metric')
    expect(metrics.length).toBe(2)
    expect(metrics[0].textContent).toContain('Current burn')
    expect(metrics[0].textContent).toContain('₹160.00/hr')
    expect(metrics[1].textContent).toContain('Wallet time left')
    expect(metrics[1].textContent).toContain('62.5 hrs')

    expect(host.textContent).toContain('GPUs by type')
    expect(host.textContent).toContain('L4')
    expect(host.textContent).toContain('L40S')
    expect(host.textContent).toContain('A100')
    expect(host.textContent).not.toMatch(/Your GPU fleet|Running GPUs|Spend this month|batch-worker|Tokens Processed|128\.4k/i)
  })

  it('embeds the slim Usage & Analytics block on Overview without duplicating the top cards', async () => {
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={['/dashboard/app']}>
          <WorkspaceProvider loader={async () => mockWorkspace}>
            <Routes>
              <Route path="/dashboard/app" element={<OverviewPage />} />
            </Routes>
          </WorkspaceProvider>
        </MemoryRouter>,
      )
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    const section = host.querySelector('#usage-analytics')
    expect(section?.textContent).toContain('Current burn')
    expect(section?.textContent).toContain('GPUs by type')
    expect(section?.textContent).not.toMatch(/Your GPU fleet|Utilization and temperature not available/i)
    // Overview still owns the primary Running GPUs / Spend cards above the section.
    expect(host.textContent).toContain('Running GPUs')
    expect(host.textContent).toContain('Spend this month')
  })
})
