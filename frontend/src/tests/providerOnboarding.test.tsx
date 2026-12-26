/**
 * Provider Onboarding & Provider Overview UI tests:
 * - Form validation, loading state, successful save, failed save, duplicate submit prevention
 * - Existing profile loading & editing & submission
 * - Provider Overview real DB summary counts, status separation, approve & reject actions
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import ProviderOnboardingForm from '../components/dashboard/ProviderOnboardingForm'
import ProviderOverviewSection, { summarizeGpuIntegrations } from '../components/dashboard/ProviderOverviewSection'
import { buildLlmProviderOverviewModel } from '../components/dashboard/LlmProviderOverviewWorkspace'
import type { GpuProviderStatus } from '../features/customer/data/serviceClients'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)

function storeSuperAdminSession() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  localStorage.setItem(
    'inferxe_auth_session',
    JSON.stringify({
      token: 'admin-cookie-session',
      expiresAt: exp * 1000,
      user: {
        id: 'd9a494cb-1e8d-4bca-8142-19687fa9138b',
        fullName: 'Inferxe Super Admin',
        email: 'admin@inferxe.com',
        username: 'superadmin',
        role: 'superadmin',
      },
    }),
  )
}

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, value)
  else (el as HTMLInputElement).value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

const sampleProvider = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Yotta Sovereign Infrastructure Ltd',
  slug: 'yotta-sovereign-infrastructure-ltd',
  region: 'Mumbai NM1, Noida D1',
  status: 'pending' as const,
  company_name: 'Yotta Sovereign Infrastructure Ltd',
  contact_name: 'Anil Mehta',
  business_email: 'anil@yotta.in',
  operating_regions: ['Mumbai NM1', 'Noida D1'],
  integration_mechanism: 'REST API Adapter',
  onboarding_status: 'draft' as const,
  submitted_at: null,
  reviewed_at: null,
  reviewed_by: null,
  reviewed_by_email: null,
  rejection_reason: null,
  integration_metadata: {},
  created_at: '2026-12-16T08:00:00Z',
  updated_at: '2026-12-16T08:00:00Z',
}

describe('ProviderOnboardingForm', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    storeSuperAdminSession()
    mockFetch.mockReset()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.replaceChildren()
  })

  it('validates mandatory fields before sending request', async () => {
    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={flash} />
        </MemoryRouter>,
      )
    })

    const form = host.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushUi()

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Company / Organization Name')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('shows loading state, prevents duplicate submit, and shows success only after backend persistence', async () => {
    const flash = vi.fn()
    let resolvePost!: (res: Response) => void
    mockFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePost = resolve
        }),
    )

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={flash} />
        </MemoryRouter>,
      )
    })

    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'Sovereign Compute India')
      setFieldValue(inputs[1], 'Priya Nair')
      setFieldValue(inputs[2], 'priya@sovereign.in')
      setFieldValue(inputs[3], 'Mumbai NM1, Chennai C1')
    })

    const form = host.querySelector('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    // In-flight loading state & duplicate submit disabled
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.type === 'submit')!
    expect(saveBtn.disabled).toBe(true)
    expect(saveBtn.textContent).toContain('Saving...')

    // Second submit attempt while in flight must not trigger a second fetch
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolvePost(
        jsonResponse(201, {
          ok: true,
          provider: {
            ...sampleProvider,
            company_name: 'Sovereign Compute India',
            name: 'Sovereign Compute India',
            contact_name: 'Priya Nair',
            business_email: 'priya@sovereign.in',
            operating_regions: ['Mumbai NM1', 'Chennai C1'],
          },
        }),
      )
    })
    await flushUi()

    expect(host.textContent).toContain('Draft provider profile saved to database')
    expect(host.textContent).toContain('Draft')
    expect(flash).toHaveBeenCalledWith(
      'Provider profile saved',
      expect.stringContaining('Sovereign Compute India'),
    )
  })

  it('displays error message and does NOT show saved success when backend fails', async () => {
    const flash = vi.fn()
    mockFetch.mockResolvedValueOnce(jsonResponse(500, { ok: false, error: 'Database write failed' }))

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={flash} />
        </MemoryRouter>,
      )
    })

    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'Acme GPU')
      setFieldValue(inputs[1], 'Rajesh Kumar')
      setFieldValue(inputs[2], 'rajesh@acme.in')
      setFieldValue(inputs[3], 'Hyderabad H1')
    })

    await act(async () => {
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushUi()

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Database write failed')
    expect(host.textContent).not.toContain('saved to database')
  })

  it('loads existing provider profile and submits application to backend', async () => {
    const flash = vi.fn()
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: sampleProvider })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'PUT') {
        return jsonResponse(200, {
          ok: true,
          provider: { ...sampleProvider, contact_name: 'Anil Updated' },
        })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}/submit` && method === 'POST') {
        return jsonResponse(200, {
          ok: true,
          provider: {
            ...sampleProvider,
            contact_name: 'Anil Updated',
            onboarding_status: 'submitted',
            submitted_at: '2026-12-16T10:15:00Z',
          },
        })
      }
      return jsonResponse(404, { ok: false, error: 'Not found' })
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm providerId={sampleProvider.id} isSuperAdmin={true} flash={flash} />
        </MemoryRouter>,
      )
    })
    await flushUi()

    const inputs = host.querySelectorAll('input')
    expect(inputs[0].value).toBe('Yotta Sovereign Infrastructure Ltd')
    expect(inputs[1].value).toBe('Anil Mehta')

    await act(async () => {
      setFieldValue(inputs[1], 'Anil Updated')
    })

    const submitBtn = [...host.querySelectorAll('button')].find((b) => /Save & Submit/.test(b.textContent || ''))!
    await act(async () => {
      submitBtn.click()
    })
    await flushUi()

    expect(host.textContent).toContain('Submitted')
    expect(host.textContent).toContain('Application submitted for Super Admin review')
  })
})

describe('ProviderOverviewSection', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    storeSuperAdminSession()
    mockFetch.mockReset()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.replaceChildren()
  })

  it('renders compact directory rows without horizontal table clutter, supports search/filter/pagination, and opens Provider Details drawer', async () => {
    const submittedProvider = {
      ...sampleProvider,
      id: '22222222-2222-4222-8222-222222222222',
      company_name: 'CtrlS Datacenters',
      name: 'CtrlS Datacenters',
      contact_name: 'Vikram Rao',
      business_email: 'vikram@ctrls.in',
      operating_regions: ['Hyderabad DC1'],
      integration_mechanism: 'Kubernetes DaemonSet',
      onboarding_status: 'submitted' as const,
      submitted_at: '2026-12-16T09:00:00Z',
      reviewed_by_email: null,
      status: 'pending' as const,
    }

    const page2Provider = {
      ...sampleProvider,
      id: '33333333-3333-4333-8333-333333333333',
      company_name: 'Page Two Compute',
      name: 'Page Two Compute',
      business_email: 'page2@compute.in',
      operating_regions: ['Bengaluru E1'],
      onboarding_status: 'approved' as const,
    }

    const requestUrls: string[] = []
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      requestUrls.push(url)
      if (url.includes('onboarding_status=submitted')) {
        return jsonResponse(200, {
          ok: true,
          providers: [submittedProvider],
          total: 1,
          counts: { total: 11, draft: 9, submitted: 1, under_review: 0, approved: 1, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 1 },
        })
      }
      if (url.includes('offset=10')) {
        return jsonResponse(200, {
          ok: true,
          providers: [page2Provider],
          total: 11,
          counts: { total: 11, draft: 9, submitted: 1, under_review: 0, approved: 1, rejected: 0 },
          pagination: { limit: 10, offset: 10, total: 11 },
        })
      }
      if (url.startsWith(`/api/admin/providers/${submittedProvider.id}`)) {
        return jsonResponse(200, { ok: true, provider: submittedProvider })
      }
      if (url.startsWith('/api/admin/providers')) {
        return jsonResponse(200, {
          ok: true,
          providers: [sampleProvider, submittedProvider],
          total: 11,
          counts: { total: 11, draft: 9, submitted: 1, under_review: 0, approved: 1, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 11 },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    const sampleListings = [
      { id: 'l1', name: 'NVIDIA H100', vram: '80 GB', region: 'Mumbai', quantity: 8, price: 200, status: 'Available' },
      { id: 'l2', name: 'NVIDIA A100', vram: '80 GB', region: 'Chennai', quantity: 2, price: 150, status: 'Allocated' },
    ]
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection
            listings={sampleListings}
            money={(v) => `₹${v ?? 0}`}
            flash={vi.fn()}
            isSuperAdmin={true}
          />
        </MemoryRouter>,
      )
    })
    await flushUi()

    expect(host.textContent).toContain('GPU Provider Workspace')
    expect(host.textContent).toContain('Onboard Datacenter')
    const statGrid = host.querySelector('.mw-stat-grid')
    expect(statGrid).toBeTruthy()
    expect(statGrid?.textContent).toContain('GPU Listings')
    expect(statGrid?.textContent).toContain('2 listings · 10 total GPUs')
    expect(statGrid?.textContent).toContain('Available GPUs')
    expect(statGrid?.textContent).toContain('Monthly Gross (Est.)')
    expect(statGrid?.textContent).toContain('Integration State')
    // This test does not mock /api/v1/gpu/providers, so the card must report it honestly.
    expect(statGrid?.textContent).toContain('Status Unavailable')
    expect(statGrid?.textContent).not.toContain('Demo Mode')
    expect(host.textContent).toContain('Datacenter Providers')
    expect(host.textContent).toContain('11 Total')
    expect(host.textContent).toContain('All (11)')
    expect(host.textContent).toContain('Draft (9)')
    expect(host.textContent).toContain('Submitted (1)')
    expect(host.textContent).toContain('Under Review (0)')
    expect(host.textContent).toContain('Approved (1)')
    expect(host.textContent).toContain('Rejected (0)')

    // Compact directory shows Company Name, Business Email, Operating Region, Onboarding Status, View Details
    const directory = host.querySelector('[role="list"][aria-label="Datacenter providers"]')!
    expect(directory).toBeTruthy()
    expect(directory.textContent).toContain('CtrlS Datacenters')
    expect(directory.textContent).toContain('vikram@ctrls.in')
    expect(directory.textContent).toContain('Hyderabad DC1')
    expect(directory.textContent).toContain('Submitted')
    expect(directory.textContent).toContain('View Details')
    // Must not render cluttered columns in the compact directory rows
    expect(directory.textContent).not.toContain('Vikram Rao')
    expect(directory.textContent).not.toContain('Kubernetes DaemonSet')
    expect(directory.textContent).not.toContain('Pending Activation')

    // Pagination Next -> offset=10
    const nextBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Next')) as HTMLButtonElement
    await act(async () => { nextBtn.click() })
    await flushUi()
    expect(host.querySelector('[role="list"][aria-label="Datacenter providers"]')?.textContent).toContain('Page Two Compute')

    // Search resets offset & requests search query
    const searchInput = host.querySelector('input[aria-label="Search providers"]') as HTMLInputElement
    await act(async () => { setFieldValue(searchInput, 'CtrlS') })
    await flushUi()
    expect(requestUrls.some((u) => u.includes('search=CtrlS') && u.includes('offset=0'))).toBe(true)

    // Filter pill resets offset & requests submitted
    const submittedFilterBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Submitted (1)'))!
    await act(async () => { submittedFilterBtn.click() })
    await flushUi()
    expect(requestUrls.some((u) => u.includes('onboarding_status=submitted') && u.includes('offset=0'))).toBe(true)

    // Clicking View Details opens large centered Provider Details modal with Sections A, B, C
    const liveDirectory = host.querySelector('[role="list"][aria-label="Datacenter providers"]')!
    const viewBtn = [...liveDirectory.querySelectorAll('button')].find((b) => b.textContent?.includes('View Details'))!
    await act(async () => { viewBtn.click() })
    await flushUi()

    const modal = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    expect(modal).toBeTruthy()
    expect(modal.querySelector('.mw-provider-modal')).toBeTruthy()
    expect(modal.textContent).toContain('Company Information')
    expect(modal.textContent).toContain('Onboarding Information')
    expect(modal.textContent).toContain('Operational Information')
    expect(modal.textContent).toContain('Vikram Rao')
    expect(modal.textContent).toContain('Kubernetes DaemonSet')
    expect(modal.textContent).toContain(submittedProvider.id)
    expect(modal.textContent).toContain('Pending Activation')

    // Backdrop click closes when clean
    await act(async () => { (modal as HTMLElement).click() })
    await flushUi()
    expect(host.querySelector('[role="dialog"][aria-label="Provider Details"]')).toBeNull()
  })

  it('requires confirmation before Approve inside Details Drawer and preserves operational status', async () => {
    const submittedProvider = {
      ...sampleProvider,
      id: '22222222-2222-4222-8222-222222222222',
      company_name: 'CtrlS Datacenters',
      name: 'CtrlS Datacenters',
      contact_name: 'Vikram Rao',
      business_email: 'vikram@ctrls.in',
      onboarding_status: 'submitted' as const,
      submitted_at: '2026-12-16T09:00:00Z',
      status: 'pending' as const,
    }

    let currentRows = [submittedProvider]
    let currentCounts = { total: 1, draft: 0, submitted: 1, under_review: 0, approved: 0, rejected: 0 }

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url === `/api/admin/providers/${submittedProvider.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: currentRows[0] })
      }
      if (url.startsWith('/api/admin/providers') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          providers: currentRows,
          total: currentRows.length,
          counts: currentCounts,
          pagination: { limit: 10, offset: 0, total: currentRows.length },
        })
      }
      if (url === `/api/admin/providers/${submittedProvider.id}/approve` && method === 'POST') {
        const updated = {
          ...submittedProvider,
          onboarding_status: 'approved' as const,
          reviewed_at: '2026-12-16T10:30:00Z',
          reviewed_by_email: 'admin@inferxe.com',
        }
        currentRows = [updated]
        currentCounts = { total: 1, draft: 0, submitted: 0, under_review: 0, approved: 1, rejected: 0 }
        return jsonResponse(200, { ok: true, provider: updated })
      }
      return jsonResponse(404, { ok: false })
    })

    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()

    // Click the row itself to open Details Drawer
    const row = host.querySelector('.mw-provider-row') as HTMLElement
    await act(async () => { row.click() })
    await flushUi()

    const drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    const approveBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Approve')!
    await act(async () => { approveBtn.click() })
    await flushUi()

    // Confirmation dialog must appear before POST /approve fires
    const confirmDialog = host.querySelector('[role="dialog"][aria-label="Approve Provider Confirmation"]')!
    expect(confirmDialog).toBeTruthy()
    expect(confirmDialog.textContent).toContain('CtrlS Datacenters')
    expect(confirmDialog.textContent).toContain('preserved unchanged')
    expect(mockFetch.mock.calls.some(([u]) => String(u).endsWith('/approve'))).toBe(false)

    const confirmApproveBtn = [...confirmDialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Confirm Approval'),
    )!
    await act(async () => { confirmApproveBtn.click() })
    await flushUi()

    expect(flash).toHaveBeenCalledWith('Provider approved', expect.stringContaining('Operational status remains'))
    expect(host.textContent).toContain('Approved (1)')
    expect(drawer.textContent).toContain('admin@inferxe.com')
  })

  it('requires rejection reason when rejecting inside Details Drawer', async () => {
    const submittedProvider = {
      ...sampleProvider,
      id: '33333333-3333-4333-8333-333333333333',
      company_name: 'E2E Networks',
      name: 'E2E Networks',
      onboarding_status: 'under_review' as const,
      submitted_at: '2026-12-16T09:00:00Z',
    }
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url === `/api/admin/providers/${submittedProvider.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: submittedProvider })
      }
      if (url.startsWith('/api/admin/providers') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          providers: [submittedProvider],
          total: 1,
          counts: { total: 1, draft: 0, submitted: 0, under_review: 1, approved: 0, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 1 },
        })
      }
      if (url === `/api/admin/providers/${submittedProvider.id}/reject` && method === 'POST') {
        return jsonResponse(200, {
          ok: true,
          provider: {
            ...submittedProvider,
            onboarding_status: 'rejected',
            rejection_reason: 'Incomplete SLA docs',
            reviewed_at: '2026-12-16T10:35:00Z',
            reviewed_by_email: 'admin@inferxe.com',
          },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()

    const viewBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('View Details'))!
    await act(async () => { viewBtn.click() })
    await flushUi()

    const drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    const rejectBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Reject')!
    await act(async () => { rejectBtn.click() })
    await flushUi()

    const rejectDialog = host.querySelector('[role="dialog"][aria-label="Reject Provider Application"]')!
    const confirmBtn = [...rejectDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Confirm Rejection'))!
    await act(async () => { confirmBtn.click() })
    await flushUi()

    expect(rejectDialog.querySelector('[role="alert"]')?.textContent).toContain('rejection reason')

    const textarea = rejectDialog.querySelector('textarea')!
    await act(async () => { setFieldValue(textarea, 'Incomplete SLA docs') })
    await act(async () => { confirmBtn.click() })
    await flushUi()

    expect(flash).toHaveBeenCalledWith('Provider rejected', expect.stringContaining('E2E Networks'))
    expect(drawer.textContent).toContain('Incomplete SLA docs')
  })

  it('navigates from Details Modal Edit button to full-page ProviderOnboardingForm, auto-saves to same ID, survives reload, and refreshes Overview on Back', async () => {
    let record = {
      ...sampleProvider,
      integration_metadata: {
        gpu_infrastructure: {
          manufacturer: 'Other',
          custom_manufacturer: 'Cerebras',
          models: ['NVIDIA H100', 'Other'],
          custom_models: ['Sahith'],
        },
      },
      gpu_infrastructure: {
        manufacturer: 'Other',
        custom_manufacturer: 'Cerebras',
        models: ['NVIDIA H100', 'Other'],
        custom_models: ['Sahith'],
      },
    }
    let postCount = 0
    let putCount = 0

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/api/admin/providers' && method === 'POST') {
        postCount += 1
        return jsonResponse(201, { ok: true, provider: record })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: record })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'PUT') {
        putCount += 1
        const body = JSON.parse(String(init?.body || '{}'))
        record = {
          ...record,
          company_name: body.company_name ?? record.company_name,
          name: body.company_name ?? record.name,
          contact_name: body.contact_name ?? record.contact_name,
          business_email: body.business_email ?? record.business_email,
          operating_regions: body.operating_regions ?? record.operating_regions,
          integration_mechanism: body.integration_mechanism ?? record.integration_mechanism,
          gpu_infrastructure: body.gpu_infrastructure ?? record.gpu_infrastructure,
          integration_metadata: {
            ...(record.integration_metadata || {}),
            gpu_infrastructure: body.gpu_infrastructure ?? record.gpu_infrastructure,
          },
        }
        return jsonResponse(200, { ok: true, provider: record })
      }
      if (url.startsWith('/api/admin/providers') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          providers: [record],
          total: 1,
          counts: { total: 1, draft: 1, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 1 },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    const flash = vi.fn()
    function TestWorkspaceHarness() {
      const loc = useLocation()
      const editId = new URLSearchParams(loc.search).get('id')
      return (
        <Routes>
          <Route
            path="/dashboard/provider"
            element={<ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />}
          />
          <Route
            path="/dashboard/provider/onboarding"
            element={<ProviderOnboardingForm providerId={editId} isSuperAdmin={true} flash={flash} autoSaveDelayMs={30} />}
          />
        </Routes>
      )
    }

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard/provider']}>
          <TestWorkspaceHarness />
        </MemoryRouter>,
      )
    })
    await flushUi()

    const viewBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('View Details'))!
    await act(async () => { viewBtn.click() })
    await flushUi()

    const drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    const editBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Edit')!
    await act(async () => { editBtn.click() })
    await flushUi()

    // Must close Details Modal and navigate to full-page Edit Datacenter Provider (no nested modal!)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain('Edit Datacenter Provider')
    expect(host.textContent).toContain('Update provider information and infrastructure capabilities.')
    expect(host.textContent).toContain('Draft')

    // All existing fields (company, contact, email, regions, integration, GPU manufacturer + custom + models) are prefilled
    const companyInput = host.querySelector('input[placeholder*="Yotta"]') as HTMLInputElement
    const contactInput = host.querySelector('input[placeholder="Full Name"]') as HTMLInputElement
    const emailInput = host.querySelector('input[placeholder*="datacenter"]') as HTMLInputElement
    const mfgSelect = host.querySelector('select[aria-label="GPU Manufacturer"]') as HTMLSelectElement
    const customMfgInput = host.querySelector('input[aria-label="Specify Other Manufacturer"]') as HTMLInputElement
    expect(companyInput.value).toBe('Yotta Sovereign Infrastructure Ltd')
    expect(contactInput.value).toBe('Anil Mehta')
    expect(emailInput.value).toBe('anil@yotta.in')
    expect(mfgSelect.value).toBe('Other')
    expect(customMfgInput.value).toBe('Cerebras')
    expect(host.textContent).toContain('Sahith')

    // Edit company name & add GPU model -> auto-saves to SAME ID via PUT, never creates duplicate POST
    await act(async () => {
      setFieldValue(companyInput, 'Yotta Edited Sovereign Cloud')
      const addModelInput = host.querySelector('input[aria-label="Add Custom GPU Model"]') as HTMLInputElement
      setFieldValue(addModelInput, 'CS-3')
      addModelInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await flushUi(10)

    expect(postCount).toBe(0)
    expect(putCount).toBeGreaterThanOrEqual(1)
    expect(record.company_name).toBe('Yotta Edited Sovereign Cloud')
    expect(record.gpu_infrastructure.custom_models).toEqual(['Sahith', 'CS-3'])

    // Simulate browser refresh on /dashboard/provider/onboarding?id={id}
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[`/dashboard/provider/onboarding?id=${sampleProvider.id}`]}>
          <TestWorkspaceHarness />
        </MemoryRouter>,
      )
    })
    await flushUi()
    expect((host.querySelector('input[placeholder*="Yotta"]') as HTMLInputElement).value).toBe('Yotta Edited Sovereign Cloud')
    expect(host.textContent).toContain('CS-3')

    // Click Back to Overview -> navigates back to Datacenter Providers directory with updated details
    const backBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back to Overview') as HTMLButtonElement
    await act(async () => { backBtn.click() })
    await flushUi()

    expect(host.textContent).toContain('Datacenter Providers')
    expect(host.textContent).toContain('Yotta Edited Sovereign Cloud')

    // Reopen View Details -> updated company name & GPU model visible
    const refreshedViewBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('View Details'))!
    await act(async () => { refreshedViewBtn.click() })
    await flushUi()
    const refreshedDrawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    expect(refreshedDrawer.textContent).toContain('Yotta Edited Sovereign Cloud')
    expect(refreshedDrawer.textContent).toContain('CS-3')
  })

  it('handles Delete / Safe Archival inside Details Drawer (deletes draft, blocks submitted, archives approved) and refreshes list', async () => {
    const submittedProvider = {
      ...sampleProvider,
      id: '22222222-2222-4222-8222-222222222222',
      company_name: 'Locked Submitted Cloud',
      name: 'Locked Submitted Cloud',
      onboarding_status: 'submitted' as const,
      submitted_at: '2026-12-16T09:00:00Z',
    }
    const approvedProvider = {
      ...sampleProvider,
      id: '33333333-3333-4333-8333-333333333333',
      company_name: 'Approved Sovereign Cloud',
      name: 'Approved Sovereign Cloud',
      onboarding_status: 'approved' as const,
      status: 'active' as const,
      submitted_at: '2026-12-16T09:00:00Z',
    }

    let rows = [sampleProvider, submittedProvider, approvedProvider]
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const single = rows.find((r) => url === `/api/admin/providers/${r.id}`)
      if (single && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: single })
      }
      if (url.startsWith('/api/admin/providers') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          providers: rows,
          total: rows.length,
          counts: {
            total: rows.length,
            draft: rows.filter((r) => r.onboarding_status === 'draft').length,
            submitted: rows.filter((r) => r.onboarding_status === 'submitted').length,
            under_review: 0,
            approved: rows.filter((r) => r.onboarding_status === 'approved').length,
            rejected: 0,
          },
          pagination: { limit: 10, offset: 0, total: rows.length },
        })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'DELETE') {
        rows = rows.filter((r) => r.id !== sampleProvider.id)
        return jsonResponse(200, {
          ok: true,
          action: 'deleted',
          provider_id: sampleProvider.id,
          reasons: [],
          message: `Provider "${sampleProvider.company_name}" was permanently deleted.`,
        })
      }
      if (url === `/api/admin/providers/${approvedProvider.id}` && method === 'DELETE') {
        rows = rows.filter((r) => r.id !== approvedProvider.id)
        return jsonResponse(200, {
          ok: true,
          action: 'archived',
          provider_id: approvedProvider.id,
          reasons: ['approved onboarding status'],
          message: `Provider "${approvedProvider.company_name}" was safely archived (approved onboarding status). All GPU listings, rentals, billing records, and audit history were preserved.`,
        })
      }
      return jsonResponse(404, { ok: false })
    })

    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()

    // 1. Open Submitted row -> Delete is blocked
    const viewButtons = [...host.querySelectorAll('.mw-provider-view-btn')] as HTMLButtonElement[]
    expect(viewButtons).toHaveLength(3)
    await act(async () => { viewButtons[1].click() })
    await flushUi()

    let drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    let drawerDelBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Delete')!
    await act(async () => { drawerDelBtn.click() })
    await flushUi()

    let dialog = host.querySelector('[role="dialog"][aria-label="Delete Provider Confirmation"]')!
    expect(dialog.textContent).toContain('Locked Submitted Cloud')
    expect(dialog.textContent).toContain('cannot be deleted')
    const blockedConfirmBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Confirm Delete')) as HTMLButtonElement
    expect(blockedConfirmBtn.disabled).toBe(true)
    await act(async () => {
      ([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement).click()
    })
    await act(async () => {
      ([...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Close') as HTMLButtonElement).click()
    })

    // 2. Open Draft row -> Delete permanently, closes drawer & refreshes list
    await act(async () => { (host.querySelectorAll('.mw-provider-view-btn')[0] as HTMLButtonElement).click() })
    await flushUi()
    drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    drawerDelBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Delete')!
    await act(async () => { drawerDelBtn.click() })
    await flushUi()
    dialog = host.querySelector('[role="dialog"][aria-label="Delete Provider Confirmation"]')!
    await act(async () => {
      ([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Confirm Delete') as HTMLButtonElement).click()
    })
    await flushUi()

    expect(flash).toHaveBeenCalledWith('Provider deleted', expect.stringContaining('permanently deleted'))
    expect(host.querySelector('[role="dialog"][aria-label="Provider Details"]')).toBeNull()
    expect(host.querySelector('[role="list"][aria-label="Datacenter providers"]')?.textContent).not.toContain(sampleProvider.company_name)

    // 3. Open Approved row -> Safe archival, closes drawer & refreshes list
    const remainingViewBtns = [...host.querySelectorAll('.mw-provider-view-btn')] as HTMLButtonElement[]
    await act(async () => { remainingViewBtns[1].click() })
    await flushUi()
    drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    drawerDelBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Delete')!
    await act(async () => { drawerDelBtn.click() })
    await flushUi()
    dialog = host.querySelector('[role="dialog"][aria-label="Delete Provider Confirmation"]')!
    expect(dialog.textContent).toContain('Approved Sovereign Cloud')
    expect(dialog.textContent).toContain('safely archive')
    await act(async () => {
      ([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Archive Provider') as HTMLButtonElement).click()
    })
    await flushUi()

    expect(flash).toHaveBeenCalledWith('Provider archived', expect.stringContaining('safely archived'))
    expect(host.querySelector('[role="list"][aria-label="Datacenter providers"]')?.textContent).not.toContain('Approved Sovereign Cloud')
  })

  it('disables Delete button inside Details Drawer for non-Super Admin users', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url === `/api/admin/providers/${sampleProvider.id}`) {
        return jsonResponse(200, { ok: true, provider: sampleProvider })
      }
      return jsonResponse(200, {
        ok: true,
        providers: [sampleProvider],
        total: 1,
        counts: { total: 1, draft: 1, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
        pagination: { limit: 10, offset: 0, total: 1 },
      })
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={vi.fn()} isSuperAdmin={false} />
        </MemoryRouter>,
      )
    })
    await flushUi()

    const viewBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('View Details'))!
    await act(async () => { viewBtn.click() })
    await flushUi()

    const drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    const delBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Delete') as HTMLButtonElement
    expect(delBtn).toBeTruthy()
    expect(delBtn.disabled).toBe(true)
    expect(drawer.textContent).not.toContain('Operational Controls')
  })

  it('lets Super Admin activate an approved provider from Operational Information without changing onboarding status', async () => {
    const approved = { ...sampleProvider, onboarding_status: 'approved' as const, status: 'pending' as const }
    let current: typeof approved | (typeof approved & { status: 'active' }) = approved
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url === `/api/admin/providers/${approved.id}/operational-status` && method === 'POST') {
        current = { ...approved, status: 'active' as const }
        return jsonResponse(200, { ok: true, provider: current })
      }
      if (url === `/api/admin/providers/${approved.id}`) return jsonResponse(200, { ok: true, provider: current })
      return jsonResponse(200, {
        ok: true,
        providers: [current],
        total: 1,
        counts: { total: 1, draft: 0, submitted: 0, under_review: 0, approved: 1, rejected: 0 },
        pagination: { limit: 10, offset: 0, total: 1 },
      })
    })

    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()
    await act(async () => { (host.querySelector('.mw-provider-row') as HTMLElement).click() })
    await flushUi()

    const drawer = host.querySelector('[role="dialog"][aria-label="Provider Details"]')!
    const ops = drawer.querySelector('[aria-label="Operational Information"]')!
    expect(ops.textContent).toContain('Pending Activation')
    const activate = [...ops.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Activate') as HTMLButtonElement
    expect(activate.disabled).toBe(false)
    await act(async () => { activate.click() })
    await flushUi()

    const call = mockFetch.mock.calls.find(([u]) => String(u).endsWith('/operational-status'))!
    expect(JSON.parse(String(call[1]?.body))).toEqual({ status: 'active' })
    expect(flash).toHaveBeenCalledWith('Operational status updated', expect.stringContaining('Active'))
    const opsAfter = host.querySelector('[aria-label="Operational Information"]')!
    expect(opsAfter.textContent).toContain('Active')
    expect(opsAfter.textContent).not.toContain('Pending Activation')
    expect(([...opsAfter.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Activate') as HTMLButtonElement).disabled).toBe(true)
  })

  it('disables Activate for providers that are not approved', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url === `/api/admin/providers/${sampleProvider.id}`) return jsonResponse(200, { ok: true, provider: sampleProvider })
      return jsonResponse(200, {
        ok: true,
        providers: [sampleProvider],
        total: 1,
        counts: { total: 1, draft: 1, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
        pagination: { limit: 10, offset: 0, total: 1 },
      })
    })
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={vi.fn()} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()
    await act(async () => { (host.querySelector('.mw-provider-row') as HTMLElement).click() })
    await flushUi()
    const ops = host.querySelector('[aria-label="Operational Information"]')!
    const activate = [...ops.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Activate') as HTMLButtonElement
    expect(activate.disabled).toBe(true)
    expect(ops.textContent).toContain('Activation is available once onboarding is approved.')
  })

  it('Deactivate stores "suspended" (042): the drawer shows Suspended and Deactivate is then disabled', async () => {
    const approved = { ...sampleProvider, onboarding_status: 'approved' as const, status: 'active' as const }
    let current: Omit<typeof approved, 'status'> & { status: 'active' | 'suspended' } = approved
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url === `/api/admin/providers/${approved.id}/operational-status` && method === 'POST') {
        current = { ...approved, status: 'suspended' as const }  // the backend stores Deactivate ('inactive') as 'suspended'
        return jsonResponse(200, { ok: true, provider: current })
      }
      if (url === `/api/admin/providers/${approved.id}`) return jsonResponse(200, { ok: true, provider: current })
      return jsonResponse(200, {
        ok: true,
        providers: [current],
        total: 1,
        counts: { total: 1, draft: 0, submitted: 0, under_review: 0, approved: 1, rejected: 0 },
        pagination: { limit: 10, offset: 0, total: 1 },
      })
    })
    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()
    await act(async () => { (host.querySelector('.mw-provider-row') as HTMLElement).click() })
    await flushUi()

    const deactivate = () => [...host.querySelector('[aria-label="Operational Information"]')!.querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === 'Deactivate') as HTMLButtonElement
    expect(deactivate().disabled).toBe(false)
    await act(async () => { deactivate().click() })
    await flushUi()

    const call = mockFetch.mock.calls.find(([u]) => String(u).endsWith('/operational-status'))!
    expect(JSON.parse(String(call[1]?.body))).toEqual({ status: 'inactive' })
    const ops = host.querySelector('[aria-label="Operational Information"]')!
    expect(ops.querySelector('.mw-status--suspended')?.textContent).toBe('Suspended')
    expect(flash).toHaveBeenCalledWith('Operational status updated', expect.stringContaining('Suspended'))
    expect(deactivate().disabled).toBe(true)
    expect(deactivate().title).toBe('This provider is already suspended')
  })

  it('shows the 409 STATUS_CONFLICT message when a status change conflicts, without a fake success', async () => {
    const approved = { ...sampleProvider, onboarding_status: 'approved' as const, status: 'active' as const }
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/operational-status') && (init?.method || 'GET').toUpperCase() === 'POST') {
        return jsonResponse(409, {
          ok: false,
          code: 'STATUS_CONFLICT',
          error: 'This provider status change conflicts with its current status. Reload the provider and try again.',
        })
      }
      if (url === `/api/admin/providers/${approved.id}`) return jsonResponse(200, { ok: true, provider: approved })
      return jsonResponse(200, {
        ok: true, providers: [approved], total: 1,
        counts: { total: 1, draft: 0, submitted: 0, under_review: 0, approved: 1, rejected: 0 },
        pagination: { limit: 10, offset: 0, total: 1 },
      })
    })
    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={flash} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi()
    await act(async () => { (host.querySelector('.mw-provider-row') as HTMLElement).click() })
    await flushUi()
    const ops = host.querySelector('[aria-label="Operational Information"]')!
    await act(async () => {
      ([...ops.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Maintenance') as HTMLButtonElement).click()
    })
    await flushUi()
    expect(flash).toHaveBeenCalledWith('Status update failed', expect.stringContaining('conflicts with its current status'))
    expect(flash).not.toHaveBeenCalledWith('Operational status updated', expect.anything())
  })
})

describe('ProviderOnboardingForm Auto-Save', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    storeSuperAdminSession()
    mockFetch.mockReset()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.replaceChildren()
  })

  it('auto-creates draft on typing, debounces subsequent PUT updates without duplicates, and never auto-submits', async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = []
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      calls.push({ method, url, body })
      if (url === '/api/admin/providers' && method === 'POST') {
        return jsonResponse(201, {
          ok: true,
          provider: {
            ...sampleProvider,
            company_name: body.company_name,
            name: body.company_name,
            contact_name: body.contact_name || '',
            business_email: body.business_email || '',
            operating_regions: body.operating_regions || [],
            onboarding_status: 'draft',
          },
        })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'PUT') {
        return jsonResponse(200, {
          ok: true,
          provider: {
            ...sampleProvider,
            company_name: body.company_name,
            name: body.company_name,
            contact_name: body.contact_name || '',
            business_email: body.business_email || '',
            operating_regions: body.operating_regions || [],
            onboarding_status: 'draft',
          },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={30} />
        </MemoryRouter>,
      )
    })

    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'AutoSave Cloud')
    })
    expect(host.textContent).toContain('Unsaved changes')

    await flushUi(8)

    expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/admin/providers')).toHaveLength(1)
    expect(calls[0].body.is_draft).toBe(true)
    expect(host.textContent).toContain('Saved')

    // Subsequent edit must use PUT on existing ID, never a second POST
    await act(async () => {
      setFieldValue(inputs[1], 'Neha Kapoor')
    })
    await flushUi(8)

    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'PUT' && c.url === `/api/admin/providers/${sampleProvider.id}`)).toHaveLength(1)
    expect(calls.some((c) => c.url.endsWith('/submit'))).toBe(false)
    expect(host.textContent).toContain('Draft')
  })

  it('flushes pending draft on Back to Overview and restores draft when reopening without ?id=', async () => {
    let storedRecord: typeof sampleProvider | null = null
    let resolvePost!: (res: Response) => void
    let postCount = 0

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url === '/api/admin/providers' && method === 'POST') {
        postCount += 1
        storedRecord = {
          ...sampleProvider,
          company_name: body.company_name,
          name: body.company_name,
          contact_name: body.contact_name || '',
          business_email: body.business_email || '',
          operating_regions: body.operating_regions || [],
          onboarding_status: 'draft',
        }
        return new Promise<Response>((resolve) => { resolvePost = resolve })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'GET') {
        return storedRecord
          ? jsonResponse(200, { ok: true, provider: storedRecord })
          : jsonResponse(404, { ok: false })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard/provider/onboarding']}>
          <Routes>
            <Route path="/dashboard/provider/onboarding" element={<ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={5000} />} />
            <Route path="/dashboard/provider" element={<div data-testid="overview-page">Overview Page</div>} />
          </Routes>
        </MemoryRouter>,
      )
    })

    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'Flush On Back Cloud')
    })

    // Click Back to Overview before debounce fires -> must flush and WAIT for POST before navigating
    const backBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Back to Overview'))!
    await act(async () => { backBtn.click() })
    await flushUi(3)

    expect(postCount).toBe(1)
    expect(host.querySelector('[data-testid="overview-page"]')).toBeNull() // still waiting on save!

    await act(async () => {
      resolvePost(jsonResponse(201, { ok: true, provider: storedRecord }))
    })
    await flushUi(6)

    expect(host.querySelector('[data-testid="overview-page"]')).not.toBeNull()

    // Simulate browser close/reopen to /dashboard/provider/onboarding (no ?id= in URL)
    await act(async () => { root.unmount() })
    host.replaceChildren()
    root = createRoot(host)

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard/provider/onboarding']}>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={5000} />
        </MemoryRouter>,
      )
    })
    await flushUi(6)

    const restoredInputs = host.querySelectorAll('input')
    expect(restoredInputs[0].value).toBe('Flush On Back Cloud')
  })

  it('prevents slow in-flight POST from overwriting newer edits and avoids duplicate POSTs', async () => {
    let resolveSlowPost!: (res: Response) => void
    const methods: string[] = []
    const putBodies: Array<Record<string, unknown>> = []

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      methods.push(`${method} ${url}`)
      if (url === '/api/admin/providers' && method === 'POST') {
        return new Promise<Response>((resolve) => { resolveSlowPost = resolve })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'PUT') {
        putBodies.push(body)
        return jsonResponse(200, {
          ok: true,
          provider: {
            ...sampleProvider,
            company_name: body.company_name,
            name: body.company_name,
            contact_name: body.contact_name || '',
            onboarding_status: 'draft',
          },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={20} />
        </MemoryRouter>,
      )
    })

    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'First Name')
    })
    await flushUi(4) // Slow POST is now in-flight

    // User types newer edits while POST is still pending
    await act(async () => {
      setFieldValue(inputs[0], 'Newer Name')
      setFieldValue(inputs[1], 'Newer Contact')
    })
    await flushUi(4)

    // Still only 1 POST (no duplicate POST!)
    expect(methods.filter((m) => m.startsWith('POST '))).toHaveLength(1)

    // Resolve slow POST with old 'First Name' -> input MUST keep 'Newer Name' and follow up with PUT
    await act(async () => {
      resolveSlowPost(jsonResponse(201, {
        ok: true,
        provider: { ...sampleProvider, company_name: 'First Name', name: 'First Name', contact_name: '' },
      }))
    })
    await flushUi(8)

    expect(inputs[0].value).toBe('Newer Name')
    expect(inputs[1].value).toBe('Newer Contact')
    expect(methods.filter((m) => m.startsWith('POST '))).toHaveLength(1)
    expect(putBodies.length).toBeGreaterThanOrEqual(1)
    expect(putBodies[putBodies.length - 1].company_name).toBe('Newer Name')
    expect(putBodies[putBodies.length - 1].contact_name).toBe('Newer Contact')
  })

  it('preserves user input on failed auto-save, shows Save failed, retries cleanly, and survives refresh mid-dirty', async () => {
    let failFirst = true
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url === '/api/admin/providers' && method === 'POST') {
        if (failFirst) {
          failFirst = false
          return jsonResponse(503, { ok: false, error: 'Temporary outage' })
        }
        return jsonResponse(201, {
          ok: true,
          provider: { ...sampleProvider, company_name: body.company_name, name: body.company_name },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={20} />
        </MemoryRouter>,
      )
    })

    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'Resilient Cloud')
    })
    await flushUi(6)

    expect(host.textContent).toContain('Save failed')
    expect(inputs[0].value).toBe('Resilient Cloud')

    // Simulate browser refresh while dirty/failed backup exists
    await act(async () => { root.unmount() })
    host.replaceChildren()
    root = createRoot(host)

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={20} />
        </MemoryRouter>,
      )
    })
    await flushUi(8)

    expect(host.querySelectorAll('input')[0].value).toBe('Resilient Cloud')
    expect(host.textContent).toContain('Saved')
  })

  it('supports GPU Infrastructure Details multi-select, custom Other model, auto-save, refresh restore, and Provider Details display', async () => {
    let savedRecord: Record<string, unknown> | null = null
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : {}

      if (url === '/api/admin/providers' && method === 'POST') {
        savedRecord = {
          ...sampleProvider,
          company_name: body.company_name || '',
          name: body.company_name || 'Untitled Provider Draft',
          contact_name: body.contact_name || '',
          business_email: body.business_email || '',
          operating_regions: body.operating_regions || [],
          integration_metadata: { gpu_infrastructure: body.gpu_infrastructure },
          gpu_infrastructure: body.gpu_infrastructure,
          onboarding_status: 'draft',
        }
        return jsonResponse(201, { ok: true, provider: savedRecord })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'PUT') {
        savedRecord = {
          ...savedRecord!,
          integration_metadata: { gpu_infrastructure: body.gpu_infrastructure },
          gpu_infrastructure: body.gpu_infrastructure,
        }
        return jsonResponse(200, { ok: true, provider: savedRecord })
      }
      if (url === `/api/admin/providers/${sampleProvider.id}` && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: savedRecord || sampleProvider })
      }
      if (url.startsWith('/api/admin/providers') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          providers: savedRecord ? [savedRecord] : [sampleProvider],
          total: 1,
          counts: { total: 1, draft: 1, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 1 },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={25} />
        </MemoryRouter>,
      )
    })

    expect(host.textContent).toContain('GPU Infrastructure Details')
    expect(host.querySelector('input[aria-label="Specify Other Manufacturer"]')).toBeNull()
    expect(host.querySelector('input[aria-label="Add Custom GPU Model"]')).toBeNull()

    const mfgSelect = host.querySelector('select[aria-label="GPU Manufacturer"]') as HTMLSelectElement
    const checkboxes = [...host.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[]
    const findModelCheckbox = (label: string) =>
      checkboxes.find((cb) => cb.parentElement?.textContent?.trim() === label)!

    // Selecting Manufacturer = Other shows "Specify Other Manufacturer" independently of model selection
    await act(async () => {
      setFieldValue(mfgSelect, 'Other')
    })
    const customMfgInput = host.querySelector('input[aria-label="Specify Other Manufacturer"]') as HTMLInputElement
    expect(customMfgInput).toBeTruthy()
    expect(customMfgInput.placeholder).toBe('Enter manufacturer name (e.g. Cerebras, Intel, Huawei)')
    expect(host.querySelector('input[aria-label="Add Custom GPU Model"]')).toBeNull()

    await act(async () => {
      setFieldValue(customMfgInput, 'Cerebras')
      findModelCheckbox('NVIDIA H100').click()
      findModelCheckbox('NVIDIA A100').click()
      findModelCheckbox('Other').click()
    })

    const addCustomInput = host.querySelector('input[aria-label="Add Custom GPU Model"]') as HTMLInputElement
    expect(addCustomInput).toBeTruthy()

    // Empty entry rejected without adding chip
    const addBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Add') as HTMLButtonElement
    await act(async () => { addBtn.click() })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('enter a GPU model name')

    // Pressing Enter adds chip & clears input without submitting outer form
    await act(async () => { setFieldValue(addCustomInput, 'Sahith') })
    await act(async () => {
      addCustomInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(addCustomInput.value).toBe('')
    expect(host.querySelector('form')).toBeTruthy() // outer form stayed mounted in edit mode (did not manual-submit!)

    // Duplicate (case-insensitive) prevented
    await act(async () => { setFieldValue(addCustomInput, 'sahith') })
    await act(async () => {
      addCustomInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('already included')

    // Adding second and third custom models via Enter & Add button
    await act(async () => { setFieldValue(addCustomInput, 'Cerebras CS-3') })
    await act(async () => { addBtn.click() })
    await act(async () => { setFieldValue(addCustomInput, 'Custom-X') })
    await act(async () => {
      addCustomInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    // Remove button (X) removes 'Custom-X' cleanly
    const removeCustomX = host.querySelector('button[aria-label="Remove Custom-X"]') as HTMLButtonElement
    await act(async () => { removeCustomX.click() })

    await flushUi(10)
    expect(host.textContent).toContain('Saved')
    expect((savedRecord?.gpu_infrastructure as { manufacturer: string })?.manufacturer).toBe('Other')
    expect((savedRecord?.gpu_infrastructure as { custom_manufacturer: string })?.custom_manufacturer).toBe('Cerebras')
    expect((savedRecord?.gpu_infrastructure as { models: string[] })?.models).toEqual([
      'NVIDIA H100',
      'NVIDIA A100',
      'Other',
    ])
    expect((savedRecord?.gpu_infrastructure as { custom_models: string[] })?.custom_models).toEqual([
      'Sahith',
      'Cerebras CS-3',
    ])

    // Unchecking "Other" prompts confirmation when custom models exist; Keep preserves them
    await act(async () => { findModelCheckbox('Other').click() })
    const removeOtherDialog = host.querySelector('[role="dialog"][aria-label="Remove Custom GPU Models Confirmation"]')!
    expect(removeOtherDialog).toBeTruthy()
    expect(removeOtherDialog.textContent).toContain('Sahith, Cerebras CS-3')
    await act(async () => {
      ([...removeOtherDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Keep')) as HTMLButtonElement).click()
    })
    expect(findModelCheckbox('Other').checked).toBe(true)

    // Simulate page refresh and verify manufacturer + custom manufacturer + predefined + multiple custom chips restore
    await act(async () => { root.unmount() })
    host.replaceChildren()
    root = createRoot(host)

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={vi.fn()} autoSaveDelayMs={25} />
        </MemoryRouter>,
      )
    })
    await flushUi(8)

    expect((host.querySelector('select[aria-label="GPU Manufacturer"]') as HTMLSelectElement).value).toBe('Other')
    expect((host.querySelector('input[aria-label="Specify Other Manufacturer"]') as HTMLInputElement).value).toBe('Cerebras')
    const restoredCbs = [...host.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[]
    expect(restoredCbs.find((c) => c.parentElement?.textContent?.trim() === 'NVIDIA H100')?.checked).toBe(true)
    expect(restoredCbs.find((c) => c.parentElement?.textContent?.trim() === 'NVIDIA A100')?.checked).toBe(true)
    expect(restoredCbs.find((c) => c.parentElement?.textContent?.trim() === 'Other')?.checked).toBe(true)
    const chipsContainer = host.querySelector('[role="list"][aria-label="Added Custom GPU Models"]')!
    expect(chipsContainer.textContent).toContain('Sahith')
    expect(chipsContainer.textContent).toContain('Cerebras CS-3')

    // Confirming removal of "Other" clears custom models
    await act(async () => {
      restoredCbs.find((c) => c.parentElement?.textContent?.trim() === 'Other')!.click()
    })
    const confirmClearDialog = host.querySelector('[role="dialog"][aria-label="Remove Custom GPU Models Confirmation"]')!
    await act(async () => {
      ([...confirmClearDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Remove Custom Models')) as HTMLButtonElement).click()
    })
    await flushUi(6)
    expect(host.querySelector('[role="list"][aria-label="Added Custom GPU Models"]')).toBeNull()

    // Verify ProviderOverviewSection renders compact GPU summary & Provider Details modal displays predefined & custom models
    await act(async () => { root.unmount() })
    host.replaceChildren()
    root = createRoot(host)
    savedRecord = {
      ...sampleProvider,
      gpu_infrastructure: {
        manufacturer: 'Other',
        custom_manufacturer: 'Cerebras',
        models: ['NVIDIA H100', 'NVIDIA A100', 'Other'],
        custom_models: ['Sahith', 'Cerebras CS-3'],
      },
    }

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOverviewSection listings={[]} money={(v) => `₹${v ?? 0}`} flash={vi.fn()} isSuperAdmin={true} />
        </MemoryRouter>,
      )
    })
    await flushUi(6)

    const directory = host.querySelector('[role="list"][aria-label="Datacenter providers"]')!
    expect(directory.textContent).toContain('H100, A100 + 2 more')

    const viewBtn = directory.querySelector('.mw-provider-view-btn') as HTMLButtonElement
    await act(async () => { viewBtn.click() })
    await flushUi(6)

    const gpuSection = host.querySelector('section[aria-label="GPU Infrastructure"]')!
    expect(gpuSection).toBeTruthy()
    expect(gpuSection.textContent).toContain('Other (Cerebras)')
    expect(gpuSection.textContent).toContain('Predefined GPU Models')
    expect(gpuSection.textContent).toContain('Custom GPU Models')
    expect(gpuSection.textContent).toContain('NVIDIA H100')
    expect(gpuSection.textContent).toContain('NVIDIA A100')
    expect(gpuSection.textContent).toContain('Sahith')
    expect(gpuSection.textContent).toContain('Cerebras CS-3')
  })

  it('renders Company Info and full-width GPU sections cleanly, auto-saves incomplete drafts with blank contact/email, and restores them', async () => {
    let persistedDraft: Record<string, unknown> | null = null
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url === '/api/admin/providers' && method === 'POST') {
        persistedDraft = {
          ...sampleProvider,
          id: 'draft-partial-1',
          company_name: body.company_name || '',
          name: body.company_name || '',
          contact_name: body.contact_name || '',
          business_email: body.business_email || '',
          operating_regions: body.operating_regions || [],
          integration_mechanism: body.integration_mechanism || 'Inferxe Agent + WireGuard / mTLS',
          onboarding_status: 'draft',
          gpu_infrastructure: body.gpu_infrastructure || null,
        }
        return jsonResponse(201, { ok: true, provider: persistedDraft })
      }
      if (url === '/api/admin/providers/draft-partial-1' && method === 'GET') {
        return jsonResponse(200, { ok: true, provider: persistedDraft })
      }
      return jsonResponse(404, { error: 'Not found' })
    })

    const flash = vi.fn()
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm
            isSuperAdmin={true}
            flash={flash}
            autoSaveDelayMs={30}
          />
        </MemoryRouter>,
      )
    })

    const companySection = host.querySelector('section[aria-label="Provider Company Information"]')
    const gpuSection = host.querySelector('section[aria-label="GPU Infrastructure Details"]')
    expect(companySection).toBeTruthy()
    expect(gpuSection).toBeTruthy()
    expect(gpuSection?.classList.contains('mw-onboarding-section--full')).toBe(true)
    expect(companySection?.contains(gpuSection!)).toBe(false)

    // Enter ONLY company name (leave Primary Infrastructure Contact and Business Email blank)
    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[0], 'Partial Draft Cloud')
    })

    // Pressing Enter inside regular text input must NOT trigger form submission or validation errors
    await act(async () => {
      inputs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(host.querySelectorAll('.mw-field-error')).toHaveLength(0)
    expect(host.querySelector('[role="alert"]')).toBeNull()

    await flushUi(10)
    expect(host.textContent).toContain('Saved')
    expect(persistedDraft).toBeTruthy()
    expect(persistedDraft?.company_name).toBe('Partial Draft Cloud')
    expect(persistedDraft?.contact_name).toBe('')
    expect(host.querySelectorAll('.mw-field-error')).toHaveLength(0)
    expect(host.querySelector('[role="alert"]')).toBeNull()

    // Reopen the saved incomplete draft cleanly with zero validation banners
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm
            providerId="draft-partial-1"
            isSuperAdmin={true}
            flash={flash}
          />
        </MemoryRouter>,
      )
    })
    await flushUi()
    const restoredInputs = host.querySelectorAll('input')
    expect(restoredInputs[0].value).toBe('Partial Draft Cloud')
    expect(restoredInputs[1].value).toBe('')
    expect(host.querySelectorAll('.mw-field-error')).toHaveLength(0)
  })

  it('validates mandatory fields only on explicit Save/Submit and clears field errors as user fixes them', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { ok: true, provider: sampleProvider }))
    const flash = vi.fn()

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ProviderOnboardingForm isSuperAdmin={true} flash={flash} />
        </MemoryRouter>,
      )
    })

    // Click explicit "Save Provider Profile" with empty required fields
    const saveBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save Provider Profile',
    ) as HTMLButtonElement
    await act(async () => {
      saveBtn.click()
    })

    const errorsAfterSave = [...host.querySelectorAll('.mw-field-error')].map((el) => el.textContent)
    expect(errorsAfterSave).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Company / Organization Name'),
        expect.stringContaining('Primary Infrastructure Contact'),
        expect.stringContaining('valid Business Email'),
      ]),
    )
    expect(mockFetch).not.toHaveBeenCalled()

    // Click explicit "Save & Submit for Review" -> also requires Operating Region
    const submitBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save & Submit for Review',
    ) as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })
    const errorsAfterSubmit = [...host.querySelectorAll('.mw-field-error')].map((el) => el.textContent)
    expect(errorsAfterSubmit).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Operating Region'),
      ]),
    )

    // Fix Primary Infrastructure Contact -> only its field error clears, others remain
    const inputs = host.querySelectorAll('input')
    await act(async () => {
      setFieldValue(inputs[1], 'Arjun Mehta')
    })
    const errorsAfterFixingContact = [...host.querySelectorAll('.mw-field-error')].map((el) => el.textContent)
    expect(errorsAfterFixingContact.some((msg) => msg?.includes('Primary Infrastructure Contact'))).toBe(false)
    expect(errorsAfterFixingContact.some((msg) => msg?.includes('Company / Organization Name'))).toBe(true)

    // Fix remaining fields -> all field errors clear immediately
    await act(async () => {
      setFieldValue(inputs[0], 'Sovereign Compute India')
      setFieldValue(inputs[2], 'arjun@sovereign.in')
      setFieldValue(inputs[3], 'Mumbai NM1')
    })
    expect(host.querySelectorAll('.mw-field-error')).toHaveLength(0)
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('switches cleanly between GPU Providers and LLM Providers tabs without showing both dashboards simultaneously', async () => {
    localStorage.setItem(
      'inferxe_auth_session',
      JSON.stringify({
        token: 'admin-cookie-session',
        expiresAt: Date.now() + 3600_000,
        user: {
          id: 'super-1',
          fullName: 'Super Admin',
          email: 'super@inferxe.com',
          username: 'super',
          role: 'superadmin',
        },
      }),
    )

    let healthCheckPostCount = 0
    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = (init?.method || 'GET').toUpperCase()
      if (url.startsWith('/api/admin/providers?')) {
        return jsonResponse(200, {
          ok: true,
          providers: [sampleProvider],
          total: 1,
          counts: { total: 1, draft: 1, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 1 },
        })
      }
      if (url.startsWith('/api/admin/data/console/llm')) {
        return jsonResponse(200, {
          ok: true,
          range: '24H',
          generated_at: '2026-12-18T10:00:00Z',
          kpis: {
            active_models: 3,
            catalog_models: 5,
            total_models: 5,
            total_requests: 1284,
            raw_requests: 1284,
            success_requests: 1260,
            failed_requests: 24,
            success_rate_pct: 98.1,
            failure_rate_pct: 1.9,
            total_input_tokens: 45000,
            total_output_tokens: 32000,
            total_tokens: 77000,
            avg_latency_ms: 412,
            p95_latency_ms: 890,
            avg_throughput_tok_s: 84.5,
            total_llm_cost: 42.5,
          },
          telemetry_points: [],
          providers: [
            {
              provider_id: 'nvidia',
              display_name: 'NVIDIA NIM',
              configured: true,
              in_catalog: true,
              requests: 1000,
              success_requests: 995,
              failed_requests: 5,
              success_rate_pct: 99.5,
              avg_latency_ms: 380,
              p95_latency_ms: 720,
              throughput_tok_s: 92,
              input_tokens: 30000,
              output_tokens: 22000,
              total_cost: 30,
            },
            {
              provider_id: 'groq',
              display_name: 'Groq Cloud',
              configured: true,
              in_catalog: true,
              requests: 284,
              success_requests: 265,
              failed_requests: 19,
              success_rate_pct: 93.3,
              avg_latency_ms: 520,
              p95_latency_ms: 1120,
              throughput_tok_s: 110,
              input_tokens: 15000,
              output_tokens: 10000,
              total_cost: 12.5,
            },
            {
              provider_id: 'cerebras',
              display_name: 'Cerebras',
              configured: false,
              in_catalog: true,
              requests: 0,
              success_requests: 0,
              failed_requests: 0,
              success_rate_pct: null,
              avg_latency_ms: null,
              p95_latency_ms: null,
              throughput_tok_s: null,
              input_tokens: 0,
              output_tokens: 0,
              total_cost: 0,
            },
          ],
          models: [
            { id: 'nvidia/llama-3.3-70b', provider: 'nvidia', enabled: true, in_catalog: true, requests: 600, success_requests: 598, failed_requests: 2, success_rate_pct: 99.7, avg_latency_ms: 350, total_tokens: 30000, cost: 18 },
            { id: 'nvidia/mixtral-8x22b', provider: 'nvidia', enabled: true, in_catalog: true, requests: 400, success_requests: 397, failed_requests: 3, success_rate_pct: 99.3, avg_latency_ms: 410, total_tokens: 22000, cost: 12 },
            { id: 'groq/llama-3.1-8b', provider: 'groq', enabled: true, in_catalog: true, requests: 284, success_requests: 265, failed_requests: 19, success_rate_pct: 93.3, avg_latency_ms: 520, total_tokens: 25000, cost: 12.5 },
            { id: 'cerebras/llama-3.1-70b', provider: 'cerebras', enabled: false, in_catalog: true, requests: 0, success_requests: 0, failed_requests: 0, success_rate_pct: null, avg_latency_ms: null, total_tokens: 0, cost: 0 },
            { id: 'cerebras/qwen-2.5-32b', provider: 'cerebras', enabled: false, in_catalog: true, requests: 0, success_requests: 0, failed_requests: 0, success_rate_pct: null, avg_latency_ms: null, total_tokens: 0, cost: 0 },
          ],
          recent_requests: [],
          warnings: [],
        })
      }
      if (url === '/api/v1/llm/health/') {
        return jsonResponse(200, {
          overall_status: 'degraded',
          total_providers: 3,
          healthy_count: 1,
          degraded_count: 0,
          unhealthy_count: 1,
          unknown_count: 1,
          providers: [
            {
              provider_id: 'nvidia',
              display_name: 'NVIDIA NIM',
              status: 'healthy',
              score: 99,
              latency_ms: 340,
              configured: true,
              enabled: true,
              check_results: [],
              errors: [],
              checked_at: '2026-12-18T09:59:00Z',
            },
            {
              provider_id: 'groq',
              display_name: 'Groq Cloud',
              status: 'unhealthy',
              score: 30,
              latency_ms: 910,
              configured: true,
              enabled: true,
              check_results: [],
              errors: ['Upstream HTTP 503'],
              checked_at: '2026-12-18T09:59:00Z',
            },
            {
              provider_id: 'openai_compatible',
              display_name: 'OpenAI Compatible',
              status: 'unknown',
              score: null,
              latency_ms: null,
              configured: true,
              enabled: false,
              check_results: [],
              errors: [],
              checked_at: '2026-12-18T09:59:00Z',
            },
          ],
        })
      }
      if (url === '/api/v1/llm/health/providers/nvidia') {
        return jsonResponse(200, {
          provider_id: 'nvidia',
          display_name: 'NVIDIA NIM',
          status: 'healthy',
          score: 99,
          latency_ms: 340,
          configured: true,
          enabled: true,
          check_results: [{ check_name: 'models_endpoint', status: 'healthy', message: 'HTTP 200 OK', latency_ms: 340 }],
          errors: [],
          checked_at: '2026-12-18T09:59:00Z',
        })
      }
      if (url === '/api/v1/llm/health/check' && method === 'POST') {
        healthCheckPostCount += 1
        return jsonResponse(200, {
          overall_status: 'healthy',
          total_providers: 3,
          healthy_count: 3,
          degraded_count: 0,
          unhealthy_count: 0,
          unknown_count: 0,
          providers: [
            { provider_id: 'nvidia', display_name: 'NVIDIA NIM', status: 'healthy', score: 99, latency_ms: 300, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-18T10:00:00Z' },
            { provider_id: 'groq', display_name: 'Groq Cloud', status: 'healthy', score: 95, latency_ms: 250, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-18T10:00:00Z' },
            { provider_id: 'openai_compatible', display_name: 'OpenAI Compatible', status: 'healthy', score: 92, latency_ms: 400, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-18T10:00:00Z' },
          ],
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard/provider']}>
          <ProviderOverviewSection
            listings={[{ id: 'l1', name: 'NVIDIA H100', vram: '80 GB', region: 'Mumbai', quantity: 4, price: 220, status: 'Available' }]}
            money={(v) => `₹${v ?? 0}`}
            flash={vi.fn()}
            isSuperAdmin={true}
          />
        </MemoryRouter>,
      )
    })
    await flushUi()

    // No side-by-side workspace grid; top-level segmented tabs shown instead
    expect(host.querySelector('.mw-provider-workspaces-grid')).toBeNull()
    const tablist = host.querySelector('[role="tablist"][aria-label="Provider Categories"]')!
    expect(tablist).toBeTruthy()
    const gpuTab = [...tablist.querySelectorAll('button')].find((b) => b.textContent?.includes('GPU Providers'))!
    const llmTab = [...tablist.querySelectorAll('button')].find((b) => b.textContent?.includes('LLM Providers'))!
    expect(gpuTab.getAttribute('aria-selected')).toBe('true')
    expect(llmTab.getAttribute('aria-selected')).toBe('false')

    // GPU tab active -> ONLY full GPU dashboard visible, NO LLM dashboard visible simultaneously
    expect(host.querySelector('[role="tabpanel"][aria-label="GPU Providers Dashboard"]')).toBeTruthy()
    expect(host.querySelector('[role="tabpanel"][aria-label="LLM Providers Dashboard"]')).toBeNull()
    expect(host.textContent).toContain('GPU Provider Workspace')
    expect(host.textContent).toContain('Datacenter Providers')
    expect(host.textContent).toContain('GPU Inventory Summary')
    expect(host.textContent).toContain('Provider Operations')

    // Switch to LLM Providers tab
    await act(async () => {
      llmTab.click()
    })
    await flushUi()

    expect(gpuTab.getAttribute('aria-selected')).toBe('false')
    expect(llmTab.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector('[role="tabpanel"][aria-label="GPU Providers Dashboard"]')).toBeNull()
    const llmDashboard = host.querySelector('[role="tabpanel"][aria-label="LLM Providers Dashboard"]')!
    expect(llmDashboard).toBeTruthy()

    // Dedicated LLM Provider Management dashboard metrics, telemetry strip, providers & catalogue
    expect(llmDashboard.textContent).toContain('LLM Provider Workspace')
    expect(llmDashboard.textContent).toContain('Configured Providers')
    expect(llmDashboard.textContent).toContain('0 configured (not checked) · 1 unhealthy')
    expect(llmDashboard.textContent).toContain('5 catalog · 5 observed')
    expect(llmDashboard.textContent).toContain('1,284')
    expect(llmDashboard.textContent).toContain('77.0K') // total tokens
    expect(llmDashboard.textContent).toContain('412 ms')
    expect(llmDashboard.textContent).toContain('84.5 tok/s')
    expect(llmDashboard.textContent).toContain('NVIDIA NIM')
    expect(llmDashboard.textContent).toContain('Groq Cloud')
    expect(llmDashboard.textContent).toContain('Unhealthy')
    expect(llmDashboard.textContent).toContain('OpenAI Compatible')
    expect(llmDashboard.textContent).toContain('Cerebras')
    expect(llmDashboard.textContent).toContain('Available Model Catalogue')
    expect(llmDashboard.textContent).toContain('nvidia/llama-3.3-70b')

    // Click Inspect on NVIDIA NIM -> opens LLM Provider Details modal with probe checks & models
    const nvidiaInspect = [...llmDashboard.querySelectorAll('.mw-llm-row button')][0] as HTMLButtonElement
    await act(async () => {
      nvidiaInspect.click()
    })
    await flushUi()
    const detailDialog = host.querySelector('[role="dialog"][aria-label="LLM Provider Details"]')!
    expect(detailDialog).toBeTruthy()
    expect(detailDialog.textContent).toContain('models_endpoint')
    expect(detailDialog.textContent).toContain('nvidia/mixtral-8x22b')

    const closeBtn = detailDialog.querySelector('button[aria-label="Close provider details"]') as HTMLButtonElement
    await act(async () => {
      closeBtn.click()
    })
    await flushUi()

    // Run Health Check triggers real POST /api/v1/llm/health/check
    const checkBtn = [...llmDashboard.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Run Health Check'),
    ) as HTMLButtonElement
    await act(async () => {
      checkBtn.click()
    })
    await flushUi()
    expect(healthCheckPostCount).toBe(1)
    expect(llmDashboard.textContent).toContain('Health check complete: 3 healthy, 0 degraded, 0 unhealthy (mock excluded).')

    // Switch back to GPU Providers tab -> restores full GPU dashboard without LLM dashboard
    await act(async () => {
      gpuTab.click()
    })
    await flushUi()
    expect(host.querySelector('[role="tabpanel"][aria-label="GPU Providers Dashboard"]')).toBeTruthy()
    expect(host.querySelector('[role="tabpanel"][aria-label="LLM Providers Dashboard"]')).toBeNull()
  })

  it('shows honest unavailable state when LLM Providers tab endpoints fail without breaking GPU Providers', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.startsWith('/api/admin/providers?')) {
        return jsonResponse(200, {
          ok: true,
          providers: [sampleProvider],
          total: 1,
          counts: { total: 1, draft: 1, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 1 },
        })
      }
      return jsonResponse(503, { ok: false, error: 'Service unavailable' })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard/provider?tab=llm']}>
          <ProviderOverviewSection
            listings={[{ id: 'l1', name: 'NVIDIA H100', vram: '80 GB', region: 'Mumbai', quantity: 4, price: 220, status: 'Available' }]}
            money={(v) => `₹${v ?? 0}`}
            flash={vi.fn()}
            isSuperAdmin={false}
          />
        </MemoryRouter>,
      )
    })
    await flushUi()

    const llmDashboard = host.querySelector('[role="tabpanel"][aria-label="LLM Providers Dashboard"]')!
    expect(llmDashboard).toBeTruthy()
    expect(llmDashboard.textContent).toContain('Registry unavailable')
    expect(llmDashboard.textContent).toContain('Catalogue unavailable')
    expect(llmDashboard.textContent).toContain('LLM Provider Data Unavailable')
    expect(llmDashboard.textContent).toContain('Model Catalogue Unavailable')

    // Switching back to GPU Providers still renders GPU supply intact
    const gpuTab = [...host.querySelectorAll('[role="tablist"] button')].find((b) =>
      b.textContent?.includes('GPU Providers'),
    ) as HTMLButtonElement
    await act(async () => {
      gpuTab.click()
    })
    await flushUi()
    expect(host.querySelector('[role="tabpanel"][aria-label="GPU Providers Dashboard"]')?.textContent).toContain('4 total GPUs')
  })
})

describe('Integration State card', () => {
  const p = (over: Partial<GpuProviderStatus>): GpuProviderStatus => ({
    provider_id: 'runpod',
    display_name: 'RunPod',
    status: 'enabled',
    enabled: true,
    configured: true,
    is_mock: false,
    ...over,
  })
  const mock = p({ provider_id: 'mock', display_name: 'Mock', is_mock: true })

  it('derives Healthy, Configured, Degraded, Mock Only and Not Configured from provider statuses', () => {
    expect(summarizeGpuIntegrations([p({ status: 'connected' }), mock])).toMatchObject({
      label: 'Healthy',
      detail: '1 of 1 provider healthy',
      tone: 'ok',
    })
    expect(summarizeGpuIntegrations([p({}), mock])).toMatchObject({
      label: 'Configured',
      detail: '1 of 1 provider configured (health not probed)',
      tone: 'warn',
    })
    expect(
      summarizeGpuIntegrations([p({}), p({ provider_id: 'jarvislabs', display_name: 'JarvisLabs', status: 'missing_credentials', configured: false })]),
    ).toMatchObject({ label: 'Degraded', detail: '1 of 2 providers configured · JarvisLabs: credentials missing', tone: 'warn' })
    expect(summarizeGpuIntegrations([p({ status: 'missing_credentials', configured: false })])).toMatchObject({
      label: 'Degraded',
      tone: 'error',
    })
    expect(summarizeGpuIntegrations([mock, p({ enabled: false, status: 'disabled' })])).toMatchObject({ label: 'Mock Only' })
    expect(summarizeGpuIntegrations([p({ enabled: false, status: 'disabled' })])).toMatchObject({ label: 'Not Configured' })
    expect(summarizeGpuIntegrations([])).toMatchObject({ label: 'Not Configured' })
  })

  describe('rendering', () => {
    let host: HTMLDivElement
    let root: Root

    beforeEach(() => {
      localStorage.clear()
      storeSuperAdminSession()
      mockFetch.mockReset()
      host = document.createElement('div')
      document.body.appendChild(host)
      root = createRoot(host)
    })

    afterEach(async () => {
      await act(async () => root.unmount())
      document.body.replaceChildren()
    })

    async function renderCard(gpuProvidersResponse: () => Promise<Response>) {
      mockFetch.mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : (input as Request).url
        if (url.includes('/api/v1/gpu/providers')) return gpuProvidersResponse()
        return jsonResponse(200, {
          ok: true,
          providers: [],
          total: 0,
          counts: { total: 0, draft: 0, submitted: 0, under_review: 0, approved: 0, rejected: 0 },
          pagination: { limit: 10, offset: 0, total: 0 },
        })
      })
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/dashboard/provider']}>
            <ProviderOverviewSection
              listings={[{ id: 'l1', name: 'NVIDIA H100', vram: '80 GB', region: 'Mumbai', quantity: 4, price: 220, status: 'Available' }]}
              money={(v) => `₹${v ?? 0}`}
              flash={vi.fn()}
              isSuperAdmin={false}
            />
          </MemoryRouter>,
        )
      })
    }

    const cardText = (host: HTMLElement, title: string) =>
      [...host.querySelectorAll('.mw-metric')].find((el) => el.textContent?.includes(title))?.textContent ?? ''

    it('shows Configured status (not Live) when only config is verified, and labels listing cards clearly', async () => {
      await renderCard(async () => jsonResponse(200, { success: true, count: 2, providers: [p({}), mock] }))
      await flushUi()

      const integration = cardText(host, 'Integration State')
      expect(integration).toContain('Configured')
      expect(integration).toContain('1 of 1 provider configured (health not probed)')
      expect(integration).not.toContain('Demo Mode')
      expect(integration).not.toContain('Adapter contract verified')
      expect(cardText(host, 'GPU Listings')).toContain('1 listing · 4 total GPUs')
      expect(cardText(host, 'Available GPUs')).toContain('Rentable in customer catalogue')
      expect(cardText(host, 'Monthly Gross')).toContain('qty × hourly list price × 8 hrs/day × 30 days (not actual revenue)')
      expect(host.textContent).toContain('Showing 1 of 1 listing')
      expect(host.textContent).toContain('Unassigned / Platform-owned')
      expect(host.textContent).not.toContain('demo data')
      expect(host.textContent).not.toContain('Live for placement')
    })

    it('separates non-INR currencies from INR Monthly Gross and shows Showing 3 of N listings', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, providers: [], total: 0, counts: {}, pagination: {} }))
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/dashboard/provider']}>
            <ProviderOverviewSection
              listings={[
                { id: 'l1', name: 'NVIDIA H100', vram: '80 GB', region: 'Mumbai', quantity: 2, price: 200, currency: 'INR', status: 'Available', providerId: 'p1', providerName: 'CtrlS', customerVisible: true },
                { id: 'l2', name: 'NVIDIA A100', vram: '80 GB', region: 'US-East', quantity: 1, price: 2, currency: 'USD', status: 'Available', providerId: null, customerVisible: true },
                { id: 'l3', name: 'NVIDIA L4', vram: '24 GB', region: 'Hyderabad', quantity: 1, price: 60, currency: 'INR', status: 'Available', providerId: null, customerVisible: true },
                { id: 'l4', name: 'NVIDIA L40S', vram: '48 GB', region: 'Hyderabad', quantity: 1, price: 100, currency: 'INR', status: 'Available', providerId: null, customerVisible: true },
              ]}
              listingsStatus="ready"
              money={(v) => `₹${v ?? 0}`}
              flash={vi.fn()}
              isSuperAdmin={false}
            />
          </MemoryRouter>,
        )
      })
      await flushUi(2)

      // INR only: (2*200 + 1*60 + 1*100) * 8 * 30 = 560 * 240 = 134400
      const gross = cardText(host, 'Monthly Gross')
      expect(gross).toContain('₹134400')
      expect(gross).toContain('Excluded non-INR: USD 480')
      expect(host.textContent).toContain('Showing 3 of 4 listings')
      expect(host.textContent).toContain('CtrlS')
      expect(host.textContent).toContain('Unassigned / Platform-owned')
    })

    it('counts only customer-rentable GPUs as available and shows placeholders until listings load', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, { success: true, providers: [], total: 0, counts: {}, pagination: {} }))
      const listing = (id: string, quantity: number, customerVisible: boolean) =>
        ({ id, name: 'NVIDIA L4', vram: '24 GB', region: 'Mumbai', quantity, price: 60, status: 'Available', customerVisible })
      const render = async (props: { listingsStatus: 'loading' | 'ready' | 'error' }) => {
        await act(async () => {
          root.render(
            <MemoryRouter initialEntries={['/dashboard/provider']}>
              <ProviderOverviewSection
                listings={[listing('a', 4, true), listing('b', 6, false)]}
                listingsStatus={props.listingsStatus}
                money={(v) => `₹${v ?? 0}`}
                flash={vi.fn()}
                isSuperAdmin={false}
              />
            </MemoryRouter>,
          )
        })
        await flushUi(2)
      }

      await render({ listingsStatus: 'ready' })
      expect(cardText(host, 'GPU Listings')).toContain('2 listings · 10 total GPUs')
      expect(cardText(host, 'Available GPUs')).toMatch(/Available GPUs4Rentable/)
      expect(cardText(host, 'Monthly Gross')).toContain('₹57600') // 4 × 60 × 8 × 30, the hidden listing excluded

      await render({ listingsStatus: 'loading' })
      expect(cardText(host, 'GPU Listings')).toContain('Loading listings…')
      expect(cardText(host, 'Monthly Gross')).toContain('—')

      await render({ listingsStatus: 'error' })
      expect(cardText(host, 'Available GPUs')).toContain('Listings unavailable')
      expect(host.textContent).toContain('Listings unavailable')
    })

    it('shows Status Unavailable when the provider endpoint fails, and Checking while loading', async () => {
      let resolve!: (r: Response) => void
      await renderCard(() => new Promise<Response>((r) => (resolve = r)))
      await flushUi(2)
      expect(cardText(host, 'Integration State')).toContain('Checking…')

      await act(async () => resolve(jsonResponse(503, { detail: 'Service unavailable' })))
      await flushUi()
      expect(cardText(host, 'Integration State')).toContain('Status Unavailable')
    })
  })
})

describe('LLM Provider Overview status accuracy & mock exclusion', () => {
  const baseConsole = (providers: Array<Record<string, unknown>>) => ({
    range: '24H' as const,
    generated_at: '2026-12-21T09:00:00Z',
    kpis: {
      active_models: 0,
      catalog_models: 0,
      total_models: 0,
      total_requests: 0,
      raw_requests: 0,
      success_requests: 0,
      failed_requests: 0,
      success_rate_pct: null,
      failure_rate_pct: null,
      total_input_tokens: 0,
      total_output_tokens: 0,
      total_tokens: 0,
      avg_latency_ms: null,
      p95_latency_ms: null,
      avg_throughput_tok_s: null,
      total_llm_cost: 0,
    },
    telemetry_points: [],
    providers: providers as any,
    models: [],
    recent_requests: [],
    health_probe: { status: 'online' as const, overall_status: 'healthy', error: null },
    warnings: [],
  })

  it('excludes mock provider from real health totals and reports Mock Only when only mock is checked', () => {
    const model = buildLlmProviderOverviewModel(
      baseConsole([
        { provider_id: 'nvidia', display_name: 'NVIDIA NIM', configured: true, requests: 0, success_count: 0, failed_count: 0, success_rate_pct: null, avg_latency_ms: null, p95_latency_ms: null, throughput_tok_s: null, input_tokens: 0, output_tokens: 0, total_cost: 0, health_status: null, health_score: null, health_latency_ms: null },
      ]),
      {
        overall_status: 'healthy',
        total_providers: 1,
        healthy_count: 1,
        degraded_count: 0,
        unhealthy_count: 0,
        unknown_count: 0,
        providers: [
          { provider_id: 'mock', display_name: 'Mock LLM Provider', status: 'healthy', score: 100, latency_ms: 1, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-21T08:00:00Z' },
        ],
      },
    )

    expect(model.apiHealthLabel).toBe('Mock Only')
    expect(model.mockOnlyHealth).toBe(true)
    expect(model.totalTracked).toBe(1) // only nvidia; mock excluded
    expect(model.configuredCount).toBe(1)
    expect(model.healthyCount).toBe(0) // mock must NOT count as healthy
    expect(model.configuredNotCheckedCount).toBe(1)
    expect(model.mockCount).toBe(1)
    expect(model.providers.find((p) => p.providerId === 'nvidia')?.operationalState).toBe('configured')
    expect(model.providers.find((p) => p.providerId === 'mock')?.operationalState).toBe('mock')
  })

  it('shows Configured (Not Checked) for NVIDIA when API key exists without a recorded health check', () => {
    const model = buildLlmProviderOverviewModel(
      baseConsole([
        { provider_id: 'nvidia', display_name: 'NVIDIA NIM', configured: true, requests: 0, success_count: 0, failed_count: 0, success_rate_pct: null, avg_latency_ms: null, p95_latency_ms: null, throughput_tok_s: null, input_tokens: 0, output_tokens: 0, total_cost: 0, health_status: null, health_score: null, health_latency_ms: null },
        { provider_id: 'groq', display_name: 'Groq', configured: false, requests: 0, success_count: 0, failed_count: 0, success_rate_pct: null, avg_latency_ms: null, p95_latency_ms: null, throughput_tok_s: null, input_tokens: 0, output_tokens: 0, total_cost: 0, health_status: null, health_score: null, health_latency_ms: null },
      ]),
      { overall_status: 'unknown', total_providers: 0, healthy_count: 0, degraded_count: 0, unhealthy_count: 0, unknown_count: 0, providers: [] },
    )

    expect(model.apiHealthLabel).toBe('Configured (Not Checked)')
    expect(model.configuredCount).toBe(1)
    expect(model.healthyCount).toBe(0)
    expect(model.configuredNotCheckedCount).toBe(1)
    expect(model.unconfiguredCount).toBe(1)
  })

  it('reports Healthy and Unhealthy accurately for real providers and ignores mock', () => {
    const healthyModel = buildLlmProviderOverviewModel(null, {
      overall_status: 'healthy',
      total_providers: 2,
      healthy_count: 2,
      degraded_count: 0,
      unhealthy_count: 0,
      unknown_count: 0,
      providers: [
        { provider_id: 'nvidia', display_name: 'NVIDIA NIM', status: 'healthy', score: 98, latency_ms: 210, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-21T08:00:00Z' },
        { provider_id: 'mock', display_name: 'Mock LLM Provider', status: 'healthy', score: 100, latency_ms: 1, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-21T08:00:00Z' },
      ],
    })
    expect(healthyModel.apiHealthLabel).toBe('Healthy')
    expect(healthyModel.apiHealthSubtext).toBe('1/1 real provider healthy')
    expect(healthyModel.healthyCount).toBe(1)

    const unhealthyModel = buildLlmProviderOverviewModel(null, {
      overall_status: 'degraded',
      total_providers: 2,
      healthy_count: 1,
      degraded_count: 0,
      unhealthy_count: 1,
      unknown_count: 0,
      providers: [
        { provider_id: 'nvidia', display_name: 'NVIDIA NIM', status: 'unhealthy', score: 0, latency_ms: 1200, configured: true, enabled: true, check_results: [], errors: ['HTTP 401'], checked_at: '2026-12-21T08:00:00Z' },
        { provider_id: 'mock', display_name: 'Mock LLM Provider', status: 'healthy', score: 100, latency_ms: 1, configured: true, enabled: true, check_results: [], errors: [], checked_at: '2026-12-21T08:00:00Z' },
      ],
    })
    expect(unhealthyModel.apiHealthLabel).toBe('Unhealthy')
    expect(unhealthyModel.healthyCount).toBe(0)
    expect(unhealthyModel.failedHealthCount).toBe(1)
  })
})
