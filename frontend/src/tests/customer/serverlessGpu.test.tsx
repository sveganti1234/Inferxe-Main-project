/**
 * Comprehensive unit & integration tests for Serverless GPU & removal of Inferxe Hub:
 * - Main sidebar has only Dedicated GPU and Serverless GPU under GPU Marketplace
 * - 5 internal horizontal tabs (Overview, My Endpoints, GPU Profiles, Jobs, Usage & Billing)
 * - Complete removal of Inferxe Hub (/hub and /gpus/serverless/hub)
 * - Honest unintegrated boundary state (never reuses Dedicated GPU inventory or fabricates pricing/deployments)
 * - Complete Create Endpoint workflow (11 fields, validation, env vars, review card)
 * - End-to-end capability-gated flow when a serverless-capable provider adapter is connected
 * - Endpoint Details, Jobs (with logs & statuses), and provider-reported Usage & Billing
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CustomerApp from '../../features/customer/CustomerApp'
import ServerlessGpusPage from '../../features/customer/pages/ServerlessGpusPage'
import { ensureFreshSession } from '../../lib/authStore'
import { SESSION, emptyWorkspace, jsonResponse, workspaceEnvelope } from './fixtures'

vi.mock('../../lib/authStore', () => ({
  ensureFreshSession: vi.fn(),
  signOutCurrentUser: vi.fn(async () => {}),
}))

const mockSession = vi.mocked(ensureFreshSession)
const mockFetch = vi.mocked(globalThis.fetch)

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  mockSession.mockReset()
  mockSession.mockResolvedValue(SESSION)
  mockFetch.mockReset()
  mockFetch.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]
    if (path === '/api/customer/workspace') return jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
    if (path === '/api/notifications/unread-count') return jsonResponse(200, { unread_count: 0 })
    if (path === '/api/v1/health') return jsonResponse(200, { status: 'ok', nvidia_provider: 'configured' })
    if (path === '/api/v1/serverless/capabilities') {
      return jsonResponse(200, {
        success: true,
        backend_integrated: false,
        supported_providers: [],
        providers: [
          {
            provider_id: 'mock',
            display_name: 'Inferxe Mock Provider',
            status: 'enabled',
            enabled: true,
            configured: true,
            supports_serverless: false,
            supported_operations: [],
            regions: [],
          },
        ],
        profiles: [],
      })
    }
    if (path === '/api/v1/serverless/endpoints') {
      return jsonResponse(200, { success: true, backend_integrated: false, supported_providers: [], endpoints: [] })
    }
    if (path === '/api/v1/serverless/jobs') {
      return jsonResponse(200, { success: true, backend_integrated: false, jobs: [] })
    }
    if (path === '/api/v1/serverless/usage') {
      return jsonResponse(200, {
        success: true,
        backend_integrated: false,
        usage: null,
        endpoint_usage: [],
        billing_history: [],
      })
    }
    return jsonResponse(404, {})
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

async function flush(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
  }
}

async function renderConsole(path: string, readyText?: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/dashboard/app/*" element={<CustomerApp />} />
        </Routes>
      </MemoryRouter>,
    )
  })
  for (let i = 0; i < 100; i++) {
    await flush(1)
    const content = host.textContent ?? ''
    if (!content.endsWith('Loading…') && (!readyText || content.includes(readyText))) break
  }
}

async function renderServerlessTab(tab: 'overview' | 'endpoints' | 'profiles' | 'jobs' | 'usage' = 'overview') {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[`/dashboard/app/gpus/serverless${tab === 'overview' ? '' : `/${tab}`}`]}>
        <Routes>
          <Route path="/dashboard/app/gpus/serverless/*" element={<ServerlessGpusPage activeTab={tab} />} />
          <Route path="/dashboard/app/gpus" element={<div>Dedicated GPU Page</div>} />
          <Route path="/dashboard/app/billing" element={<div>Billing Page</div>} />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flush()
}

async function clickEl(el: Element | null | undefined) {
  expect(el, 'expected element to click').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}

async function setControlValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await flush(3)
}

describe('Serverless GPU Workspace & Hub Removal', () => {
  it('shows only Dedicated GPU and Serverless GPU in sidebar and switches across the 5 internal tabs', async () => {
    await renderConsole('/dashboard/app/gpus/serverless', 'Monitor your serverless endpoints')

    const sidebarTexts = [...host.querySelectorAll('.cx-nav__item .cx-nav__text')].map((n) => n.textContent)
    expect(sidebarTexts).toContain('Dedicated GPU')
    expect(sidebarTexts).toContain('Serverless GPU')
    for (const forbidden of ['Inferxe Hub', 'My Endpoints', 'GPU Profiles', 'Jobs', 'Usage & Billing']) {
      expect(sidebarTexts).not.toContain(forbidden)
    }

    const internalTabs = [...host.querySelectorAll<HTMLAnchorElement>('.cx-serverless-tabs a')]
    expect(internalTabs.map((t) => t.textContent?.trim())).toEqual([
      'Overview',
      'My Endpoints',
      'GPU Profiles',
      'Jobs',
      'Usage & Billing',
    ])

    const tabExpectations = [
      ['/dashboard/app/gpus/serverless', 'Serverless GPU'],
      ['/dashboard/app/gpus/serverless/endpoints', 'My Endpoints'],
      ['/dashboard/app/gpus/serverless/profiles', 'GPU Profiles'],
      ['/dashboard/app/gpus/serverless/jobs', 'Jobs'],
      ['/dashboard/app/gpus/serverless/usage', 'Usage & Billing'],
    ] as const

    for (const [href, heading] of tabExpectations) {
      await clickEl(host.querySelector(`.cx-serverless-tabs a[href="${href}"]`))
      for (let i = 0; i < 60 && host.querySelector('h1')?.textContent !== heading; i++) {
        await flush(1)
      }
      expect(host.querySelector('h1')?.textContent).toBe(heading)
      expect(host.querySelector(`.cx-serverless-tabs a[href="${href}"]`)?.classList.contains('is-active')).toBe(true)
      expect(host.querySelector('.cx-nav a[href="/dashboard/app/gpus/serverless"]')?.getAttribute('aria-current')).toBe(
        'page',
      )
      expect(host.querySelector('.cx-nav a[href="/dashboard/app/gpus"]')?.getAttribute('aria-current')).toBeNull()
    }
  })

  it('completely removes Inferxe Hub routes', async () => {
    await renderConsole('/dashboard/app/gpus/serverless/hub', 'Page not found')
    expect(host.textContent).toContain('Page not found')
    expect(host.textContent).not.toContain('Inferxe Hub')

    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()

    await renderConsole('/dashboard/app/hub', 'Page not found')
    expect(host.textContent).toContain('Page not found')
  })

  it('shows one consolidated provider warning, gates Create Endpoint on GPU Profiles, preserves Dedicated GPU links, and validates form honestly', async () => {
    await renderServerlessTab('profiles')
    expect(host.textContent).toContain('No verified serverless GPU profiles available')
    expect(host.textContent).toContain('Dedicated GPU offerings are not reused without provider verification')

    // Consolidated single provider integration banner (no duplicate banner)
    const notices = [...host.querySelectorAll('.cx-notice')]
    expect(notices).toHaveLength(1)
    expect(notices[0].textContent).toContain('Serverless provider integration pending:')
    expect(notices[0].textContent).toContain('GPU profile availability cannot be verified until a compatible provider is integrated')
    expect(notices[0].textContent).toContain('Dedicated GPU')
    expect(host.textContent).not.toContain('No serverless provider adapter is currently active')

    // Create Endpoint in header is disabled on GPU Profiles when no provider supports endpoint creation
    const profileHeaderCreateBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Create Endpoint'),
    )!
    expect(profileHeaderCreateBtn.disabled).toBe(true)
    expect(profileHeaderCreateBtn.getAttribute('title')).toBe(
      'Endpoint creation is unavailable until a serverless GPU provider is integrated.',
    )
    expect(host.textContent).toContain('Endpoint creation is unavailable until a serverless GPU provider is integrated.')
    await clickEl(profileHeaderCreateBtn)
    expect(host.querySelector('[role="dialog"]')).toBeNull()

    // Dedicated GPU navigation remains active and unblocked
    const dedicatedLinks = [...host.querySelectorAll<HTMLAnchorElement>('a[href="/dashboard/app/gpus"]')]
    expect(dedicatedLinks.some((a) => a.textContent?.includes('Dedicated GPU'))).toBe(true)
    expect(dedicatedLinks.some((a) => a.textContent?.includes('Browse Dedicated GPU'))).toBe(true)

    // Existing Create Endpoint modal form validation remains intact from My Endpoints
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    await renderServerlessTab('endpoints')

    // Shared header Create Endpoint is disabled on My Endpoints too; validate modal via empty-state action
    const headerCreateOnEndpoints = [...host.querySelectorAll<HTMLButtonElement>('.cx-page-header button')].find((b) =>
      b.textContent?.includes('Create Endpoint'),
    )!
    expect(headerCreateOnEndpoints.disabled).toBe(true)

    const createBtn = [...host.querySelectorAll<HTMLButtonElement>('.cx-state__actions button')].find((b) =>
      b.textContent?.includes('Create Endpoint'),
    )
    expect(createBtn?.disabled).toBe(false)
    await clickEl(createBtn)

    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('Create Serverless Endpoint')
    expect(dialog.textContent).toContain('Serverless provider integration required')
    expect(dialog.textContent).toContain('Environment Variables')
    expect(dialog.textContent).toContain('Minimum Workers')
    expect(dialog.textContent).toContain('Maximum Workers')
    expect(dialog.textContent).toContain('Execution Timeout')

    // Add environment variable row cleanly
    const addEnvBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Add Variable'),
    )
    await clickEl(addEnvBtn)
    const keyInput = dialog.querySelector<HTMLInputElement>('input[aria-label="Environment variable 1 key"]')!
    const valInput = dialog.querySelector<HTMLInputElement>('input[aria-label="Environment variable 1 value"]')!
    await setControlValue(keyInput, 'MODEL_ID')
    await setControlValue(valInput, 'secret-token-value')

    // Click Deploy Endpoint -> validates missing fields honestly and never fakes deployment
    const deployBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Deploy Endpoint'),
    )
    await clickEl(deployBtn)
    expect(dialog.textContent).toContain('Endpoint name is required.')
    expect(dialog.textContent).toContain('Select a serverless-capable GPU provider.')
    expect(dialog.textContent).toContain('Docker image reference is required')
  })

  it('executes full deployment, details inspection, jobs/logs, and usage flow when a serverless-capable provider exists', async () => {
    let createdEndpoints: Array<Record<string, unknown>> = []

    mockFetch.mockImplementation(async (input, init) => {
      const path = String(input).split('?')[0]
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'srv-cloud',
              display_name: 'Serverless Cloud',
              status: 'enabled',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: [
                'serverless_profiles',
                'serverless_endpoints',
                'serverless_create_endpoint',
                'serverless_update_endpoint',
                'serverless_delete_endpoint',
                'serverless_pause_resume_endpoint',
                'serverless_test_endpoint',
                'serverless_job_status',
                'serverless_logs',
                'serverless_usage',
              ],
              regions: ['in-mumbai-1'],
            },
          ],
          providers: [
            {
              provider_id: 'srv-cloud',
              display_name: 'Serverless Cloud',
              status: 'enabled',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles', 'serverless_endpoints', 'serverless_create_endpoint'],
              regions: ['in-mumbai-1'],
            },
          ],
          profiles: [
            {
              profile_id: 'srv-l40s',
              gpu_model: 'NVIDIA L40S',
              vram_gb: 48,
              provider_id: 'srv-cloud',
              provider_name: 'Serverless Cloud',
              region: 'in-mumbai-1',
              currency: 'INR',
              price_per_second: 0.032,
              price_per_hour_equiv: 115.2,
              available: true,
              capabilities: ['serverless_create_endpoint'],
            },
          ],
        })
      }

      if (path === '/api/v1/serverless/endpoints' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        const row = {
          id: 'ep-live-1',
          provider_endpoint_id: 'rp-ep-live-1',
          name: body.name,
          provider_id: body.provider_id,
          provider_name: 'Serverless Cloud',
          region: body.region,
          gpu_profile_id: body.gpu_profile_id,
          gpu_model: 'NVIDIA L40S',
          endpoint_url: 'https://srv.inferxe.test/v1/ep-live-1',
          status: 'active',
          active_workers: 1,
          min_workers: body.min_workers,
          max_workers: body.max_workers,
          request_count: 42,
          created_at: '2026-12-16T10:00:00Z',
          container_image: body.container_image,
          workload_config: body.workload_config,
          env_var_keys: Object.keys(body.env_vars || {}),
          autoscaling: body.autoscaling,
          execution_timeout_seconds: body.execution_timeout_seconds,
          supported_actions: ['test', 'submit_job', 'update', 'pause', 'delete'],
          recent_events: [
            {
              id: 'ev-1',
              event_type: 'endpoint_created',
              message: 'Endpoint provisioned and healthy',
              created_at: '2026-12-16T10:00:00Z',
            },
          ],
        }
        createdEndpoints = [row]
        return jsonResponse(201, { success: true, endpoint: row })
      }

      if (path === '/api/v1/serverless/endpoints' && method === 'GET') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: ['srv-cloud'],
          endpoints: createdEndpoints,
        })
      }

      if (path === '/api/v1/serverless/endpoints/ep-live-1' && method === 'GET') {
        return jsonResponse(200, { success: true, endpoint: createdEndpoints[0] })
      }

      if (path === '/api/v1/serverless/jobs' && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'))
        expect(body.idempotency_key).toBeTruthy()
        return jsonResponse(201, {
          success: true,
          job: {
            job_id: 'rp-job-999',
            provider_job_id: 'rp-job-999',
            endpoint_id: 'ep-live-1',
            endpoint_name: 'llama-worker',
            provider_id: 'srv-cloud',
            submitted_at: '2026-12-16T10:10:00Z',
            duration_seconds: null,
            status: 'Queued',
            result: null,
            error: null,
            logs_supported: false,
          },
        })
      }

      if (path === '/api/v1/serverless/jobs' && method === 'GET') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          jobs: [
            {
              job_id: 'job-101',
              endpoint_id: 'ep-live-1',
              endpoint_name: 'llama-worker',
              provider_id: 'srv-cloud',
              submitted_at: '2026-12-16T10:05:00Z',
              duration_seconds: 12.4,
              status: 'Completed',
              result: '{"tokens":128}',
              error: null,
              logs_supported: true,
            },
            {
              job_id: 'job-102',
              endpoint_id: 'ep-live-1',
              endpoint_name: 'llama-worker',
              provider_id: 'srv-cloud',
              submitted_at: '2026-12-16T10:06:00Z',
              duration_seconds: null,
              status: 'Timed Out',
              result: null,
              error: 'Exceeded 300s timeout',
              logs_supported: false,
            },
          ],
        })
      }

      if (path === '/api/v1/serverless/jobs/job-101/logs') {
        return jsonResponse(200, { success: true, job_id: 'job-101', logs: ['[INFO] Worker booted', '[INFO] Done'] })
      }

      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          usage: {
            gpu_consumption_seconds: 360.0,
            execution_duration_seconds: 340.0,
            worker_hours: 0.1,
            storage_charge: 12.5,
            network_charge: 2.5,
            currency: 'INR',
          },
          endpoint_usage: [
            {
              endpoint_id: 'ep-live-1',
              endpoint_name: 'llama-worker',
              gpu_consumption_seconds: 360.0,
              execution_duration_seconds: 340.0,
              worker_hours: 0.1,
              requests: 42,
              cost: 26.52,
              currency: 'INR',
            },
          ],
          billing_history: [
            {
              id: 'bill-1',
              period_label: 'Dec 16',
              endpoint_name: 'llama-worker',
              description: 'Serverless GPU compute + storage',
              amount: 26.52,
              currency: 'INR',
              recorded_at: '2026-12-16T10:15:00Z',
            },
          ],
        })
      }

      return jsonResponse(404, {})
    })

    // 1. Verify GPU Profiles renders verified profile and pre-fills Create Endpoint
    await renderServerlessTab('profiles')
    expect(host.textContent).toContain('NVIDIA L40S')
    expect(host.textContent).toContain('Serverless Cloud')
    expect(host.textContent).toContain('INR 0.0320/sec')

    const deployProfileBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Use Profile'),
    )
    await clickEl(deployProfileBtn)

    const dialog = host.querySelector('[role="dialog"]')!
    const nameInput = dialog.querySelectorAll<HTMLInputElement>('input')[0]
    const imageInput = dialog.querySelectorAll<HTMLInputElement>('input')[1]
    await setControlValue(nameInput, 'llama-worker')
    await setControlValue(imageInput, 'ghcr.io/inferxe/llama-worker:v1')

    const submitBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Deploy Endpoint'),
    )
    await clickEl(submitBtn)

    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain('Serverless endpoint "llama-worker" deployed')

    // 2. Switch to My Endpoints and inspect deployed row & View Details modal
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    await renderServerlessTab('endpoints')

    expect(host.textContent).toContain('llama-worker')
    expect(host.textContent).toContain('rp-ep-live-1')

    await clickEl(host.querySelector('button[aria-label="View details for llama-worker"]'))
    const detailsDialog = host.querySelector('[role="dialog"]')!
    expect(detailsDialog.textContent).toContain('PROVIDER ENDPOINT ID')
    expect(detailsDialog.textContent).toContain('rp-ep-live-1')
    expect(detailsDialog.textContent).toContain('https://srv.inferxe.test/v1/ep-live-1')
    expect(detailsDialog.textContent).toContain('Worker Configuration')
    expect(detailsDialog.textContent).toContain('Endpoint provisioned and healthy')
    expect(detailsDialog.textContent).toContain('Recent Jobs (2)')

    await clickEl([...detailsDialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Close'))

    // 2b. Submit a real workload job from My Endpoints and verify returned job ID banner
    await clickEl(host.querySelector('button[aria-label="Run job on llama-worker"]'))
    const jobDialog = host.querySelector('[role="dialog"]')!
    expect(jobDialog.textContent).toContain('Submit Serverless Job')
    await clickEl([...jobDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Submit Job')))
    expect(host.textContent).toContain('Job rp-job-999 submitted (Queued).')

    // 3. Switch to Jobs and verify statuses + Logs dialog
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    await renderServerlessTab('jobs')

    expect(host.textContent).toContain('job-101')
    expect(host.textContent).toContain('Completed')
    expect(host.textContent).toContain('Timed Out')
    await clickEl(host.querySelector('button[aria-label="Logs for job-101"]'))
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('[INFO] Worker booted')

    // 4. Switch to Usage & Billing and verify provider-reported values
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    await renderServerlessTab('usage')

    expect(host.textContent).toContain('6m 0s') // 360s GPU consumption
    expect(host.textContent).toContain('0.100 hrs')
    expect(host.textContent).toContain('INR 15.00') // storage + network charges
    expect(host.textContent).toContain('Serverless GPU compute + storage')
  })

  it('renders empty, loading, error, and populated Overview analytics accurately without fabricated data', async () => {
    // 1. Empty / unavailable telemetry state
    await renderServerlessTab('overview')
    expect(host.querySelector('h1')?.textContent).toBe('Serverless GPU')
    expect(host.textContent).toContain(
      'Monitor your serverless endpoints, workload executions, GPU consumption and infrastructure activity.',
    )
    expect(host.textContent).toContain('Not reported')
    expect(host.textContent).toContain('No endpoints to visualize')
    expect(host.textContent).toContain('No provider usage telemetry reported')
    expect(host.textContent).toContain('No endpoint activity yet')
    expect(host.textContent).toContain('No recent jobs')

    // Quick actions: Submit Job hidden when no eligible endpoint exists
    const quickActionsNav = host.querySelector('nav[aria-label="Serverless quick actions"]')!
    expect(quickActionsNav.textContent).toContain('Create Endpoint')
    expect(quickActionsNav.textContent).toContain('View All Endpoints')
    expect(quickActionsNav.textContent).toContain('View All Jobs')
    expect(quickActionsNav.textContent).not.toContain('Submit Job')

    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()

    // 2. Populated state: KPIs, Donut distribution, Time-series chart with 7d/30d filters, Activity, Recent Jobs
    mockFetch.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'enabled',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_endpoints', 'serverless_submit_job', 'serverless_usage'],
              regions: ['US-KS-2'],
            },
          ],
          providers: [],
          profiles: [],
        })
      }
      if (path === '/api/v1/serverless/endpoints') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: ['runpod'],
          endpoints: [
            {
              id: 'ep-1',
              provider_endpoint_id: 'rp-1',
              name: 'ready-worker',
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-KS-2',
              gpu_profile_id: 'ADA_48_PRO::nvidia-l40s',
              gpu_model: 'NVIDIA L40S',
              endpoint_url: 'https://api.runpod.ai/v2/rp-1/run',
              status: 'active',
              active_workers: 2,
              min_workers: 1,
              max_workers: 4,
              request_count: 15,
              created_at: '2026-12-15T10:00:00Z',
              container_image: 'ghcr.io/inferxe/worker:v1',
              workload_config: null,
              env_var_keys: [],
              autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 300,
              supported_actions: ['submit_job', 'test', 'pause', 'delete'],
              recent_events: [
                { id: 'ev-ready', event_type: 'created', message: 'Endpoint ready on RunPod', created_at: '2026-12-16T09:00:00Z' },
              ],
            },
            {
              id: 'ep-2',
              provider_endpoint_id: 'rp-2',
              name: 'paused-worker',
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-KS-2',
              gpu_profile_id: 'ADA_48_PRO::nvidia-l40s',
              gpu_model: 'NVIDIA L40S',
              endpoint_url: null,
              status: 'paused',
              active_workers: 0,
              min_workers: 0,
              max_workers: 2,
              request_count: 0,
              created_at: '2026-12-14T10:00:00Z',
              container_image: 'ghcr.io/inferxe/worker:v1',
              workload_config: null,
              env_var_keys: [],
              autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 300,
              supported_actions: ['resume', 'delete'],
              recent_events: [],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/endpoints/ep-1') {
        return jsonResponse(200, { success: true, endpoint: null })
      }
      if (path === '/api/v1/serverless/jobs') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          jobs: [
            {
              job_id: 'rp-job-run',
              endpoint_id: 'ep-1',
              endpoint_name: 'ready-worker',
              provider_id: 'runpod',
              submitted_at: '2026-12-16T10:15:00Z',
              duration_seconds: null,
              status: 'Running',
              result: null,
              error: null,
              logs_supported: false,
            },
            {
              job_id: 'rp-job-q',
              endpoint_id: 'ep-1',
              endpoint_name: 'ready-worker',
              provider_id: 'runpod',
              submitted_at: '2026-12-16T10:14:00Z',
              duration_seconds: null,
              status: 'Queued',
              result: null,
              error: null,
              logs_supported: false,
            },
            {
              job_id: 'rp-job-done',
              endpoint_id: 'ep-1',
              endpoint_name: 'ready-worker',
              provider_id: 'runpod',
              submitted_at: '2026-12-16T10:00:00Z',
              duration_seconds: 4.5,
              status: 'Completed',
              result: { answer: 'ok' },
              error: null,
              logs_supported: false,
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          usage: {
            gpu_consumption_seconds: 240,
            execution_duration_seconds: 195,
            worker_hours: 0.067,
            storage_charge: 0.02,
            network_charge: 0,
            currency: 'USD',
          },
          endpoint_usage: [
            {
              endpoint_id: 'ep-1',
              endpoint_name: 'ready-worker',
              gpu_consumption_seconds: 240,
              execution_duration_seconds: 195,
              worker_hours: 0.067,
              requests: 15,
              cost: 0.14,
              currency: 'USD',
            },
          ],
          billing_history: [
            {
              id: 'b1',
              period_label: '2026-12-01 -> 2026-12-02',
              endpoint_name: 'ready-worker',
              description: 'RunPod Serverless',
              amount: 0.05,
              currency: 'USD',
              recorded_at: '2026-12-02T00:00:00Z',
            },
            {
              id: 'b2',
              period_label: '2026-12-15 -> 2026-12-16',
              endpoint_name: 'ready-worker',
              description: 'RunPod Serverless',
              amount: 0.09,
              currency: 'USD',
              recorded_at: '2026-12-16T00:00:00Z',
            },
          ],
        })
      }
      return jsonResponse(404, {})
    })

    await renderServerlessTab('overview')

    // KPI Cards & Quick Actions
    expect(host.textContent).toContain('50% ready')
    expect(host.textContent).toContain('2 active workers')
    expect(host.textContent).toContain('1 queued · 3 total recorded')
    expect(host.textContent).toContain('4m 0s')
    const populatedNav = host.querySelector('nav[aria-label="Serverless quick actions"]')!
    expect(populatedNav.textContent).toContain('Submit Job')

    // Donut Status Distribution & GPU Usage Analytics chart
    expect(host.textContent).toContain('Endpoint Status Distribution')
    expect(host.textContent).toContain('Initializing / Deploying')
    expect(host.textContent).toContain('USD/day')
    const rangeBtns = [...host.querySelectorAll('.cx-srv-ov-range-btn')].map((b) => b.textContent)
    expect(rangeBtns).toEqual(['7 days', '30 days']) // 15-day span supports 7d and 30d, not 90d

    await clickEl(host.querySelectorAll('.cx-srv-ov-range-btn')[0]) // switch to 7 days

    // Activity link -> opens Endpoint Details dialog
    expect(host.textContent).toContain('Endpoint ready on RunPod')
    await clickEl(host.querySelector('button[aria-label="View endpoint ready-worker"]'))
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('PROVIDER ENDPOINT ID')
    await clickEl([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === 'Close'))

    // Recent Jobs -> inspect details dialog
    await clickEl(host.querySelector('button[aria-label="View details for job rp-job-done"]'))
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('"answer": "ok"')
    await clickEl([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === 'Close'))

    // 3. Error state renders accessible retry states
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Service unavailable' }))
    await renderServerlessTab('overview')
    expect(host.querySelectorAll('[role="alert"]').length).toBeGreaterThanOrEqual(1)
  })

  it('supports My Endpoints summary cards, filters, sorting, copy, pause/resume, delete confirm, empty and error states', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    // 1. Empty state + Loading & Error state checks
    await renderServerlessTab('endpoints')
    expect(host.querySelector('h1')?.textContent).toBe('My Endpoints')
    expect(host.textContent).toContain('Deploy, monitor and manage your serverless GPU endpoints from one workspace.')
    expect(host.textContent).toContain('No Serverless GPU endpoints yet')
    expect(host.textContent).toContain('Browse GPU Profiles')
    // No unnecessary filter toolbar when empty
    expect(host.querySelector('input[aria-label="Search endpoints by name or ID"]')).toBeNull()

    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()

    // 2. Populated fleet across Ready, Deploying, Paused, Failed & multiple GPUs/providers
    let endpointsData = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        provider_endpoint_id: 'rp-ep-a',
        name: 'alpha-ready',
        provider_id: 'runpod',
        provider_name: 'RunPod Cloud',
        region: 'US-KS-2',
        gpu_profile_id: 'ADA_48_PRO::nvidia-l40s',
        gpu_model: 'NVIDIA L40S',
        endpoint_url: 'https://api.runpod.ai/v2/rp-ep-a/run',
        status: 'active',
        active_workers: 2,
        min_workers: 1,
        max_workers: 4,
        request_count: 18,
        created_at: '2026-12-10T10:00:00Z',
        container_image: 'ghcr.io/inferxe/alpha:v1',
        workload_config: null,
        env_var_keys: ['MODEL_ID'],
        autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
        execution_timeout_seconds: 300,
        supported_actions: ['submit_job', 'test', 'update', 'pause', 'delete'],
        recent_events: [
          { id: 'ev-a', event_type: 'created', message: 'Ready on RunPod', created_at: '2026-12-10T10:01:00Z' },
        ],
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        provider_endpoint_id: 'rp-ep-b',
        name: 'beta-paused',
        provider_id: 'runpod',
        provider_name: 'RunPod Cloud',
        region: 'EU-RO-1',
        gpu_profile_id: 'ADA_24::nvidia-rtx-4090',
        gpu_model: 'NVIDIA RTX 4090',
        endpoint_url: 'https://api.runpod.ai/v2/rp-ep-b/run',
        status: 'paused',
        active_workers: 0,
        min_workers: 0,
        max_workers: 2,
        request_count: 0,
        created_at: '2026-12-12T10:00:00Z',
        container_image: 'ghcr.io/inferxe/beta:v1',
        workload_config: null,
        env_var_keys: [],
        autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
        execution_timeout_seconds: 300,
        supported_actions: ['resume', 'delete'],
        recent_events: [],
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        provider_endpoint_id: null,
        name: 'gamma-failed',
        provider_id: 'mock-alt',
        provider_name: 'Alt Serverless',
        region: 'in-south-1',
        gpu_profile_id: 'ADA_48_PRO::nvidia-l40s',
        gpu_model: 'NVIDIA L40S',
        endpoint_url: null,
        status: 'failed',
        active_workers: 0,
        min_workers: 0,
        max_workers: 1,
        request_count: 0,
        created_at: '2026-12-15T10:00:00Z',
        container_image: 'ghcr.io/inferxe/gamma:v1',
        workload_config: null,
        env_var_keys: [],
        autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
        execution_timeout_seconds: 300,
        supported_actions: ['delete'],
        recent_events: [],
      },
    ]

    const actionCalls: string[] = []
    mockFetch.mockImplementation(async (input, init) => {
      const path = String(input).split('?')[0]
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [],
          providers: [],
          profiles: [
            {
              profile_id: 'ADA_48_PRO::nvidia-l40s',
              gpu_model: 'NVIDIA L40S',
              vram_gb: 48,
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-KS-2',
              currency: 'USD',
              price_per_second: 0.0004,
              price_per_hour_equiv: 1.44,
              available: true,
              capabilities: [],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/endpoints' && method === 'GET') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: ['runpod'],
          endpoints: endpointsData,
        })
      }
      if (path === '/api/v1/serverless/endpoints/11111111-1111-4111-8111-111111111111/pause' && method === 'POST') {
        actionCalls.push('pause:alpha')
        endpointsData = endpointsData.map((e) => (e.name === 'alpha-ready' ? { ...e, status: 'paused', active_workers: 0 } : e))
        return jsonResponse(200, { success: true, result: { status: 'paused' } })
      }
      if (path === '/api/v1/serverless/endpoints/22222222-2222-4222-8222-222222222222/resume' && method === 'POST') {
        actionCalls.push('resume:beta')
        return jsonResponse(200, { success: true, result: { status: 'active' } })
      }
      if (path === '/api/v1/serverless/endpoints/33333333-3333-4333-8333-333333333333' && method === 'DELETE') {
        actionCalls.push('delete:gamma')
        endpointsData = endpointsData.filter((e) => e.name !== 'gamma-failed')
        return jsonResponse(200, { success: true, deleted: true })
      }
      if (path === '/api/v1/serverless/jobs') return jsonResponse(200, { success: true, backend_integrated: true, jobs: [] })
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, { success: true, backend_integrated: true, usage: null, endpoint_usage: [], billing_history: [] })
      }
      return jsonResponse(404, {})
    })

    await renderServerlessTab('endpoints')

    // Summary cards: 3 total, 1 ready, 0 deploying, 2 failed/paused (1 failed · 1 paused)
    const summaryText = host.querySelector('[aria-label="My endpoints summary"]')?.textContent ?? ''
    expect(summaryText).toContain('3')
    expect(summaryText).toContain('1 failed · 1 paused')
    expect(host.textContent).toContain('48 GB VRAM')

    // Capability gating: gamma-failed has NO Copy API URL (null url) and NO Pause button
    expect(host.querySelector('button[aria-label="Copy API URL for gamma-failed"]')).toBeNull()
    expect(host.querySelector('button[aria-label="Pause endpoint gamma-failed"]')).toBeNull()

    // Copy Endpoint ID & API URL
    await clickEl(host.querySelector('button[aria-label="Copy endpoint ID for alpha-ready"]'))
    expect(writeText).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111')
    await clickEl(host.querySelector('button[aria-label="Copy API URL for alpha-ready"]'))
    expect(writeText).toHaveBeenCalledWith('https://api.runpod.ai/v2/rp-ep-a/run')

    // Search & Filters + Empty filter results + Clear filters
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Search endpoints by name or ID"]')!
    await setControlValue(searchInput, 'beta')
    let bodyRows = [...host.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '')
    expect(bodyRows).toHaveLength(1)
    expect(bodyRows[0]).toContain('beta-paused')

    await setControlValue(searchInput, 'nonexistent-xyz')
    expect(host.textContent).toContain('No endpoints match your filters')
    await clickEl(host.querySelector('button[aria-label="Clear endpoint filters"]'))
    expect(host.querySelectorAll('tbody tr')).toHaveLength(3)

    // Filter by Provider & Status
    await setControlValue(host.querySelector<HTMLSelectElement>('select[aria-label="Filter endpoints by status"]')!, 'active')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    await clickEl(host.querySelector('button[aria-label="Clear endpoint filters"]'))

    // Sort oldest first vs newest first
    const sortSel = host.querySelector<HTMLSelectElement>('select[aria-label="Sort endpoints by creation date"]')!
    await setControlValue(sortSel, 'oldest')
    bodyRows = [...host.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '')
    expect(bodyRows[0]).toContain('alpha-ready')
    await clickEl(host.querySelector('button[aria-label="Clear endpoint filters"]'))

    // Pause Ready endpoint & Resume Paused endpoint
    await clickEl(host.querySelector('button[aria-label="Pause endpoint alpha-ready"]'))
    expect(actionCalls).toContain('pause:alpha')
    await clickEl(host.querySelector('button[aria-label="Resume endpoint beta-paused"]'))
    expect(actionCalls).toContain('resume:beta')

    // Delete with ConfirmDialog
    await clickEl(host.querySelector('button[aria-label="Delete endpoint gamma-failed"]'))
    const confirmModal = host.querySelector('[role="dialog"]')!
    expect(confirmModal.textContent).toContain('Delete serverless endpoint "gamma-failed"?')
    await clickEl([...confirmModal.querySelectorAll('button')].find((b) => b.textContent?.includes('Delete endpoint')))
    expect(actionCalls).toContain('delete:gamma')
    expect(host.textContent).toContain('Deleted serverless endpoint "gamma-failed".')
    expect(host.querySelector('tbody')?.textContent).not.toContain('gamma-failed')

    // 3. Error state on My Endpoints shows ErrorState with retry
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Endpoints backend offline' }))
    await renderServerlessTab('endpoints')
    const alertsText = [...host.querySelectorAll('[role="alert"]')].map((el) => el.textContent).join(' ')
    expect(alertsText).toContain('Could not verify backend serverless provider capabilities right now')
    expect(alertsText).toContain('Endpoints backend offline')
  })

  it('Phase 3 GPU Profiles: summary stats, search, manufacturer/VRAM/provider filters, sorting, 6-section details modal, and error state', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const profilesFixture = [
      {
        profile_id: 'AMPERE_80::a100',
        gpu_model: 'NVIDIA A100 SXM',
        vram_gb: 80,
        provider_id: 'runpod',
        provider_name: 'RunPod Cloud',
        region: 'US-TX-3',
        currency: 'USD',
        price_per_second: 0.0007,
        price_per_hour_equiv: 2.52,
        available: true,
        availability_note: 'High-memory tier',
        capabilities: ['serverless_create_endpoint', 'serverless_submit_job'],
      },
      {
        profile_id: 'MI300X_192::amd',
        gpu_model: 'AMD Instinct MI300X',
        manufacturer: 'AMD',
        architecture: 'CDNA 3',
        compute_specs: '304 Compute Units · FP8/BF16',
        vram_gb: 192,
        provider_id: 'alt-cloud',
        provider_name: 'Alt Serverless',
        region: 'EU-RO-1',
        currency: 'USD',
        price_per_second: 0.0012,
        price_per_hour_equiv: 4.32,
        available: false,
        availability_note: 'Regional capacity exhausted',
        capabilities: ['serverless_profiles'],
      },
      {
        profile_id: 'ADA_24::rtx4090',
        gpu_model: 'NVIDIA RTX 4090',
        vram_gb: 24,
        provider_id: 'runpod',
        provider_name: 'RunPod Cloud',
        region: 'EU-CZ-1',
        currency: 'USD',
        price_per_second: 0.0003,
        price_per_hour_equiv: 1.08,
        available: true,
        capabilities: ['serverless_create_endpoint'],
      },
    ]

    mockFetch.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles', 'serverless_create_endpoint', 'serverless_submit_job'],
              regions: ['US-TX-3', 'EU-CZ-1'],
            },
            {
              provider_id: 'alt-cloud',
              display_name: 'Alt Serverless',
              status: 'degraded',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles'],
              regions: ['EU-RO-1'],
            },
          ],
          providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles', 'serverless_create_endpoint', 'serverless_submit_job'],
              regions: ['US-TX-3', 'EU-CZ-1'],
            },
            {
              provider_id: 'alt-cloud',
              display_name: 'Alt Serverless',
              status: 'degraded',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles'],
              regions: ['EU-RO-1'],
            },
          ],
          profiles: profilesFixture,
        })
      }
      if (path === '/api/v1/serverless/endpoints') {
        return jsonResponse(200, { success: true, backend_integrated: true, supported_providers: ['runpod'], endpoints: [] })
      }
      if (path === '/api/v1/serverless/jobs') return jsonResponse(200, { success: true, backend_integrated: true, jobs: [] })
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, { success: true, backend_integrated: true, usage: null, endpoint_usage: [], billing_history: [] })
      }
      return jsonResponse(404, {})
    })

    await renderServerlessTab('profiles')

    // Header Create Endpoint is enabled when serverless_create_endpoint capability is advertised, and no pending banner appears
    expect(host.querySelectorAll('.cx-notice')).toHaveLength(0)
    const enabledCreateBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Create Endpoint'),
    )!
    expect(enabledCreateBtn.disabled).toBe(false)
    expect(enabledCreateBtn.getAttribute('title')).toBeNull()

    // 1. Real summary card metrics (3 total, 2 available, 3 GPU models, 2 supported providers)
    const summaryText = host.querySelector('[aria-label="GPU profiles summary"]')?.textContent ?? ''
    expect(summaryText).toContain('Total GPU Profiles3')
    expect(summaryText).toContain('Available Profiles2')
    expect(summaryText).toContain('GPU Models3')
    expect(summaryText).toContain('Supported Providers2')

    // 2. Card defaults: sorted by VRAM High to Low (MI300X 192 -> A100 80 -> RTX 4090 24), plus Not reported architecture fallback
    const titlesHighToLow = [...host.querySelectorAll('.cx-serverless-profile__title')].map((el) => el.textContent)
    expect(titlesHighToLow).toEqual(['AMD Instinct MI300X', 'NVIDIA A100 SXM', 'NVIDIA RTX 4090'])
    expect(host.textContent).toContain('Not reported')
    expect(host.textContent).toContain('CDNA 3')

    // Unavailable profile has disabled Use Profile button
    const mi300UseBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Use profile AMD Instinct MI300X (MI300X_192::amd)"]',
    )!
    expect(mi300UseBtn.disabled).toBe(true)

    // 3. Search, filters, empty filter state, and Clear Filters
    await setControlValue(
      host.querySelector<HTMLSelectElement>('select[aria-label="Filter profiles by manufacturer"]')!,
      'NVIDIA',
    )
    expect([...host.querySelectorAll('.cx-serverless-profile__title')].map((el) => el.textContent)).toEqual([
      'NVIDIA A100 SXM',
      'NVIDIA RTX 4090',
    ])

    await setControlValue(
      host.querySelector<HTMLSelectElement>('select[aria-label="Filter profiles by VRAM"]')!,
      '80',
    )
    expect([...host.querySelectorAll('.cx-serverless-profile__title')].map((el) => el.textContent)).toEqual([
      'NVIDIA A100 SXM',
    ])

    await setControlValue(
      host.querySelector<HTMLInputElement>('input[aria-label="Search GPU profiles by model or ID"]')!,
      'nonexistent-gpu',
    )
    expect(host.textContent).toContain('No matching GPU profiles found')
    const clearFiltersBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Clear Filters'),
    )
    await clickEl(clearFiltersBtn)
    expect(host.querySelectorAll('.cx-serverless-profile')).toHaveLength(3)

    // Filter by provider + sort Name A-Z
    await setControlValue(
      host.querySelector<HTMLSelectElement>('select[aria-label="Filter profiles by provider"]')!,
      'runpod',
    )
    await setControlValue(
      host.querySelector<HTMLSelectElement>('select[aria-label="Sort GPU profiles"]')!,
      'name-asc',
    )
    expect([...host.querySelectorAll('.cx-serverless-profile__title')].map((el) => el.textContent)).toEqual([
      'NVIDIA A100 SXM',
      'NVIDIA RTX 4090',
    ])

    // 4. Open 6-section View Details modal, verify hardware + compatibility + Copy ID + Use Profile pre-fill
    await clickEl(host.querySelector('button[aria-label="View details for NVIDIA A100 SXM (AMPERE_80::a100)"]'))
    const detailsDialog = host.querySelector('[role="dialog"]')!
    expect(detailsDialog.querySelector('[aria-label="Profile Overview"]')).not.toBeNull()
    expect(detailsDialog.querySelector('[aria-label="Hardware Specifications"]')).not.toBeNull()
    expect(detailsDialog.querySelector('[aria-label="Memory & Compute"]')).not.toBeNull()
    expect(detailsDialog.querySelector('[aria-label="Provider Information"]')).not.toBeNull()
    expect(detailsDialog.querySelector('[aria-label="Availability and Compatibility"]')).not.toBeNull()
    expect(detailsDialog.querySelector('[aria-label="Endpoint Usage / Selection"]')).not.toBeNull()
    expect(detailsDialog.textContent).toContain('AMPERE_80::a100')
    expect(detailsDialog.textContent).toContain('US-TX-3, EU-CZ-1')
    expect(detailsDialog.textContent).toContain('Not reported')

    await clickEl(detailsDialog.querySelector('button[aria-label="Copy profile identifier"]'))
    expect(writeText).toHaveBeenCalledWith('AMPERE_80::a100')

    const useProfileModalBtn = [...detailsDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Use Profile'),
    )
    await clickEl(useProfileModalBtn)

    const createDialog = host.querySelector('[role="dialog"]')!
    expect(createDialog.textContent).toContain('Create Serverless Endpoint')
    expect(createDialog.textContent).toContain('RunPod Cloud · US-TX-3')
    expect(createDialog.textContent).toContain('NVIDIA A100 SXM (80 GB VRAM)')
    expect([...createDialog.querySelectorAll<HTMLSelectElement>('select')].some((s) => s.value === 'AMPERE_80::a100')).toBe(
      true,
    )
    await clickEl([...createDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Cancel')))

    // 4b. When provider supports serverless_create_endpoint even with empty profiles, Create Endpoint appears in both header and empty state
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    mockFetch.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles', 'serverless_create_endpoint'],
              regions: ['US-TX-3'],
            },
          ],
          providers: [],
          profiles: [],
        })
      }
      if (path === '/api/v1/serverless/endpoints') {
        return jsonResponse(200, { success: true, backend_integrated: true, supported_providers: ['runpod'], endpoints: [] })
      }
      if (path === '/api/v1/serverless/jobs') return jsonResponse(200, { success: true, backend_integrated: true, jobs: [] })
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, { success: true, backend_integrated: true, usage: null, endpoint_usage: [], billing_history: [] })
      }
      return jsonResponse(404, {})
    })
    await renderServerlessTab('profiles')
    expect(host.querySelectorAll('.cx-notice')).toHaveLength(0)
    const createButtonsWhenCapable = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => b.textContent?.includes('Create Endpoint') && !b.disabled,
    )
    expect(createButtonsWhenCapable.length).toBeGreaterThanOrEqual(2)
    expect(host.textContent).not.toContain('Endpoint creation is unavailable until a serverless GPU provider is integrated.')

    // 5. Capabilities failure state renders ErrorState with retry
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Capabilities offline' }))
    await renderServerlessTab('profiles')
    expect(host.textContent).toContain('Capabilities offline')
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].some((b) => b.textContent?.includes('Try again'))).toBe(true)
  })

  it('Phase 4 Jobs: summary cards, filters/sort, 8-section details modal, logs/results, cancel confirmation, submit gating, and error states', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    // 1. Unintegrated empty state disables Submit Job and does not show fake jobs
    await renderServerlessTab('jobs')
    expect(host.querySelector('h1')?.textContent).toBe('Jobs')
    expect(host.textContent).toContain('Submit and monitor serverless GPU workloads from one workspace.')
    expect(host.textContent).toContain('No serverless jobs recorded')
    const unintegratedSubmitBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Submit Job'),
    )!
    expect(unintegratedSubmitBtn.disabled).toBe(true)
    expect(unintegratedSubmitBtn.getAttribute('title')).toContain('Job submission is unavailable')

    // 2. Populated integrated workspace
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()

    let jobsFixture = [
      {
        job_id: 'job-run-1',
        provider_job_id: 'rp-j-1',
        job_name: 'llama-chat-batch',
        endpoint_id: 'ep-a',
        endpoint_name: 'llama-worker',
        provider_id: 'runpod',
        submitted_at: '2026-12-16T11:00:00Z',
        duration_seconds: null,
        status: 'Running',
        result: null,
        error: null,
        logs_supported: true,
      },
      {
        job_id: 'job-queue-2',
        provider_job_id: null,
        endpoint_id: 'ep-b',
        endpoint_name: 'flux-worker',
        provider_id: 'runpod',
        submitted_at: '2026-12-16T10:30:00Z',
        duration_seconds: null,
        status: 'Queued',
        result: null,
        error: null,
        logs_supported: false,
      },
      {
        job_id: 'job-done-3',
        provider_job_id: 'rp-j-3',
        endpoint_id: 'ep-a',
        endpoint_name: 'llama-worker',
        provider_id: 'runpod',
        submitted_at: '2026-12-16T09:00:00Z',
        duration_seconds: 12.5,
        status: 'Completed',
        result: { tokens: 256, text: 'Generated response' },
        error: null,
        logs_supported: true,
      },
      {
        job_id: 'job-to-4',
        provider_job_id: 'rp-j-4',
        endpoint_id: 'ep-b',
        endpoint_name: 'flux-worker',
        provider_id: 'runpod',
        submitted_at: '2026-12-16T08:00:00Z',
        duration_seconds: 300,
        status: 'Timed Out',
        result: null,
        error: 'Execution timed out at provider limit',
        logs_supported: false,
      },
    ]

    const calls: string[] = []

    mockFetch.mockImplementation(async (input, init) => {
      const path = String(input).split('?')[0]
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: [
                'serverless_profiles',
                'serverless_endpoints',
                'serverless_submit_job',
                'serverless_job_status',
                'serverless_cancel_job',
                'serverless_logs',
              ],
              regions: ['US-TX-3'],
            },
          ],
          providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: [
                'serverless_profiles',
                'serverless_endpoints',
                'serverless_submit_job',
                'serverless_job_status',
                'serverless_cancel_job',
                'serverless_logs',
              ],
              regions: ['US-TX-3'],
            },
          ],
          profiles: [
            {
              profile_id: 'A100_80',
              gpu_model: 'NVIDIA A100 SXM',
              architecture: 'Ampere',
              vram_gb: 80,
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-TX-3',
              currency: 'USD',
              price_per_second: 0.0007,
              price_per_hour_equiv: 2.52,
              available: true,
              capabilities: ['serverless_create_endpoint'],
            },
            {
              profile_id: 'L40S_48',
              gpu_model: 'NVIDIA L40S',
              vram_gb: 48,
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-TX-3',
              currency: 'USD',
              price_per_second: 0.0004,
              price_per_hour_equiv: 1.44,
              available: true,
              capabilities: ['serverless_create_endpoint'],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/endpoints') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: ['runpod'],
          endpoints: [
            {
              id: 'ep-a',
              provider_endpoint_id: 'rp-ep-a',
              name: 'llama-worker',
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-TX-3',
              gpu_profile_id: 'A100_80',
              gpu_model: 'NVIDIA A100 SXM',
              endpoint_url: 'https://api.runpod.ai/v2/rp-ep-a/run',
              status: 'active',
              active_workers: 1,
              min_workers: 0,
              max_workers: 4,
              request_count: 10,
              created_at: '2026-12-16T07:00:00Z',
              container_image: 'ghcr.io/inferxe/llama:v2',
              workload_config: 'meta-llama/Llama-3-8B',
              env_var_keys: ['HF_TOKEN', 'MAX_TOKENS'],
              autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 300,
              supported_actions: ['submit_job', 'test', 'pause', 'delete'],
              recent_events: [],
            },
            {
              id: 'ep-b',
              provider_endpoint_id: 'rp-ep-b',
              name: 'flux-worker',
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-TX-3',
              gpu_profile_id: 'L40S_48',
              gpu_model: 'NVIDIA L40S',
              endpoint_url: 'https://api.runpod.ai/v2/rp-ep-b/run',
              status: 'active',
              active_workers: 1,
              min_workers: 0,
              max_workers: 2,
              request_count: 4,
              created_at: '2026-12-16T06:00:00Z',
              container_image: 'ghcr.io/inferxe/flux:v1',
              workload_config: null,
              env_var_keys: [],
              autoscaling: { metric: 'queue-depth', target: 2, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 600,
              supported_actions: ['submit_job', 'test'],
              recent_events: [],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/jobs' && method === 'GET') {
        return jsonResponse(200, { success: true, backend_integrated: true, jobs: jobsFixture })
      }
      if (path === '/api/v1/serverless/jobs' && method === 'POST') {
        calls.push('submit-job')
        const newJob = {
          job_id: 'job-new-5',
          provider_job_id: 'rp-j-5',
          endpoint_id: 'ep-a',
          endpoint_name: 'llama-worker',
          provider_id: 'runpod',
          submitted_at: '2026-12-16T11:30:00Z',
          duration_seconds: null,
          status: 'Queued',
          result: null,
          error: null,
          logs_supported: true,
        }
        jobsFixture = [newJob, ...jobsFixture]
        return jsonResponse(201, { success: true, job: newJob })
      }
      if (path === '/api/v1/serverless/jobs/job-done-3') {
        return jsonResponse(200, { success: true, job: jobsFixture[2] })
      }
      if (path === '/api/v1/serverless/jobs/job-run-1') {
        calls.push('refresh:job-run-1')
        return jsonResponse(200, { success: true, job: { ...jobsFixture[0], status: 'Running' } })
      }
      if (path === '/api/v1/serverless/jobs/job-done-3/logs') {
        return jsonResponse(200, { success: true, logs: ['[RUNPOD] step 1 ok', '[RUNPOD] completed'] })
      }
      if (path === '/api/v1/serverless/jobs/job-run-1/cancel' && method === 'POST') {
        calls.push('cancel:job-run-1')
        jobsFixture = jobsFixture.map((j) => (j.job_id === 'job-run-1' ? { ...j, status: 'Cancelled' } : j))
        return jsonResponse(200, { success: true, job: { job_id: 'job-run-1', status: 'Cancelled' } })
      }
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, { success: true, backend_integrated: true, usage: null, endpoint_usage: [], billing_history: [] })
      }
      return jsonResponse(404, {})
    })

    await renderServerlessTab('jobs')

    // Real summary cards: 4 total, 1 running, 1 completed, 1 failed (1 timed out)
    const summaryText = host.querySelector('[aria-label="Jobs summary"]')?.textContent ?? ''
    expect(summaryText).toContain('Total Jobs4')
    expect(summaryText).toContain('Running Jobs1')
    expect(summaryText).toContain('Completed Jobs1')
    expect(summaryText).toContain('Failed Jobs1')

    // Strictly backend-supported status options (no Pending) and no fake Retry Job button
    const statusOptions = [...host.querySelectorAll('select[aria-label="Filter jobs by status"] option')].map(
      (o) => o.textContent,
    )
    expect(statusOptions).toEqual(['All statuses', 'Queued', 'Starting', 'Running', 'Completed', 'Failed', 'Timed Out', 'Cancelled'])
    expect(host.textContent).not.toContain('Retry Job')
    expect(host.textContent).toContain('Not reported') // missing job_name and null duration

    // Copy Job ID & capability gating (View Results only on Completed job-done-3; View Logs only where logs_supported)
    await clickEl(host.querySelector('button[aria-label="Copy job ID job-run-1"]'))
    expect(writeText).toHaveBeenCalledWith('job-run-1')
    expect(host.querySelector('button[aria-label="View results for job job-done-3"]')).not.toBeNull()
    expect(host.querySelector('button[aria-label="View results for job job-run-1"]')).toBeNull()
    expect(host.querySelector('button[aria-label="Logs for job-done-3"]')).not.toBeNull()
    expect(host.querySelector('button[aria-label="Logs for job-queue-2"]')).toBeNull()

    // Search, filters (status, endpoint, GPU profile), empty filter state, Clear Filters, sort
    await setControlValue(host.querySelector<HTMLInputElement>('input[aria-label="Search jobs by ID or name"]')!, 'llama-chat')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(host.querySelector('tbody')?.textContent).toContain('job-run-1')

    await setControlValue(host.querySelector<HTMLInputElement>('input[aria-label="Search jobs by ID or name"]')!, 'missing-xyz')
    expect(host.textContent).toContain('No matching jobs found')
    await clickEl(host.querySelector('button[aria-label="Clear job filters"]'))
    expect(host.querySelectorAll('tbody tr')).toHaveLength(4)

    await setControlValue(host.querySelector<HTMLSelectElement>('select[aria-label="Filter jobs by endpoint"]')!, 'ep-b')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(2)
    await setControlValue(host.querySelector<HTMLSelectElement>('select[aria-label="Filter jobs by status"]')!, 'Timed Out')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(1)
    await clickEl(host.querySelector('button[aria-label="Clear job filters"]'))

    await setControlValue(host.querySelector<HTMLSelectElement>('select[aria-label="Filter jobs by GPU profile"]')!, 'A100_80')
    expect(host.querySelectorAll('tbody tr')).toHaveLength(2)
    await clickEl(host.querySelector('button[aria-label="Clear job filters"]'))

    await setControlValue(host.querySelector<HTMLSelectElement>('select[aria-label="Sort jobs by creation date"]')!, 'oldest')
    expect(host.querySelectorAll('tbody tr')[0]?.textContent).toContain('job-to-4')
    await setControlValue(host.querySelector<HTMLSelectElement>('select[aria-label="Sort jobs by creation date"]')!, 'newest')
    expect(host.querySelectorAll('tbody tr')[0]?.textContent).toContain('job-run-1')

    // 8-section Job Details Modal: secrets hidden, outputs, inline logs fetch
    await clickEl(host.querySelector('button[aria-label="View details for job job-done-3"]'))
    const detailsDialog = host.querySelector('[role="dialog"]')!
    for (const sectionName of [
      'Job Overview',
      'Job Configuration',
      'Endpoint Information',
      'GPU Profile',
      'Execution Details',
      'Logs',
      'Results / Output',
      'Job Timeline',
    ]) {
      expect(detailsDialog.querySelector(`[aria-label="${sectionName}"]`)).not.toBeNull()
    }
    expect(detailsDialog.textContent).toContain('HF_TOKEN, MAX_TOKENS; values hidden')
    expect(detailsDialog.textContent).toContain('"text": "Generated response"')
    await clickEl([...detailsDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Fetch Logs')))
    expect(detailsDialog.textContent).toContain('[RUNPOD] step 1 ok')
    await clickEl([...detailsDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Close'))

    // Refresh active job status
    await clickEl(host.querySelector('button[aria-label="Refresh status for job-run-1"]'))
    expect(calls).toContain('refresh:job-run-1')

    // Cancel running job uses confirmation modal
    await clickEl(host.querySelector('button[aria-label="Cancel job job-run-1"]'))
    const confirmModal = host.querySelector('[role="dialog"]')!
    expect(confirmModal.textContent).toContain('Cancel serverless job "job-run-1"?')
    await clickEl([...confirmModal.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Cancel job')))
    expect(calls).toContain('cancel:job-run-1')
    expect(host.textContent).toContain('Cancellation requested for job job-run-1.')

    // Submit Job workflow from Jobs tab
    const submitBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Submit Job'),
    )!
    expect(submitBtn.disabled).toBe(false)
    await clickEl(submitBtn)
    const submitDialog = host.querySelector('[role="dialog"]')!
    await clickEl([...submitDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Submit Job')))
    expect(calls).toContain('submit-job')
    expect(host.textContent).toContain('Job job-new-5 submitted (Queued).')

    // API Error state on Jobs tab shows ErrorState with retry
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Jobs API unavailable' }))
    await renderServerlessTab('jobs')
    expect(host.textContent).toContain('Jobs API unavailable')
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].some((b) => b.textContent?.includes('Try again'))).toBe(true)
  })

  it('Phase 5 Usage & Billing: real summary metrics, GPU & spend analytics, breakdown, search/filters, 8-section details dialog, billing separation, and error states', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    // 1. Unintegrated / unavailable usage shows "Not reported" (never 0 or fake spend/invoices)
    await renderServerlessTab('usage')
    expect(host.querySelector('h1')?.textContent).toBe('Usage & Billing')
    expect(host.textContent).toContain(
      'Monitor serverless GPU consumption, track workload costs, and review your usage records.',
    )
    const unintegratedSummary = host.querySelector('[aria-label="Provider-reported serverless usage"]')?.textContent ?? ''
    expect(unintegratedSummary).toContain('Total GPU Compute TimeNot reported')
    expect(unintegratedSummary).toContain('Total Worker HoursNot reported')
    expect(unintegratedSummary).toContain('Total Jobs ProcessedNot reported')
    expect(unintegratedSummary).toContain('Total Reported SpendNot reported')
    expect(host.textContent).toContain('No GPU usage time-series reported')
    expect(host.textContent).toContain('No provider spending trend available')
    expect(host.textContent).toContain('Billing information is not yet available from an integrated serverless provider')
    expect(host.textContent).toContain('Managed in Billing & Wallet')
    expect(host.querySelector('a[href="/dashboard/app/billing"]')).not.toBeNull()

    // 2. Populated integrated Usage & Billing view
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()

    mockFetch.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'runpod',
              display_name: 'RunPod Cloud',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles', 'serverless_endpoints', 'serverless_usage'],
              regions: ['US-TX-3'],
            },
          ],
          providers: [],
          profiles: [
            {
              profile_id: 'A100_80',
              gpu_model: 'NVIDIA A100 SXM',
              vram_gb: 80,
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-TX-3',
              currency: 'USD',
              price_per_second: 0.001,
              price_per_hour_equiv: 3.6,
              available: true,
              capabilities: ['serverless_create_endpoint'],
            },
            {
              profile_id: 'L40S_48',
              gpu_model: 'NVIDIA L40S',
              vram_gb: 48,
              provider_id: 'alt-cloud',
              provider_name: 'Alt Serverless',
              region: 'EU-RO-1',
              currency: 'USD',
              price_per_second: 0.0005,
              price_per_hour_equiv: 1.8,
              available: true,
              capabilities: ['serverless_create_endpoint'],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/endpoints') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: ['runpod'],
          endpoints: [
            {
              id: 'ep-u1',
              name: 'llama-prod',
              provider_id: 'runpod',
              provider_name: 'RunPod Cloud',
              region: 'US-TX-3',
              gpu_profile_id: 'A100_80',
              gpu_model: 'NVIDIA A100 SXM',
              endpoint_url: 'https://api.runpod.ai/v2/rp-1/run',
              status: 'active',
              active_workers: 1,
              min_workers: 0,
              max_workers: 4,
              request_count: 18,
              created_at: '2026-12-01T00:00:00Z',
              container_image: 'ghcr.io/inferxe/llama:v1',
              workload_config: null,
              env_var_keys: [],
              autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 300,
              supported_actions: ['submit_job'],
              recent_events: [],
            },
            {
              id: 'ep-u2',
              name: 'embed-worker',
              provider_id: 'alt-cloud',
              provider_name: 'Alt Serverless',
              region: 'EU-RO-1',
              gpu_profile_id: 'L40S_48',
              gpu_model: 'NVIDIA L40S',
              endpoint_url: null,
              status: 'active',
              active_workers: 1,
              min_workers: 0,
              max_workers: 2,
              request_count: 6,
              created_at: '2026-12-05T00:00:00Z',
              container_image: 'ghcr.io/inferxe/embed:v1',
              workload_config: null,
              env_var_keys: [],
              autoscaling: { metric: 'queue-depth', target: 2, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 300,
              supported_actions: ['submit_job'],
              recent_events: [],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/jobs') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          jobs: [
            {
              job_id: 'j-1',
              endpoint_id: 'ep-u1',
              endpoint_name: 'llama-prod',
              provider_id: 'runpod',
              submitted_at: '2026-12-15T10:00:00Z',
              duration_seconds: 30,
              status: 'Completed',
              result: null,
              error: null,
              logs_supported: false,
            },
            {
              job_id: 'j-2',
              endpoint_id: 'ep-u2',
              endpoint_name: 'embed-worker',
              provider_id: 'alt-cloud',
              submitted_at: '2026-12-15T11:00:00Z',
              duration_seconds: 15,
              status: 'Completed',
              result: null,
              error: null,
              logs_supported: false,
            },
            {
              job_id: 'j-3',
              endpoint_id: 'ep-u1',
              endpoint_name: 'llama-prod',
              provider_id: 'runpod',
              submitted_at: '2026-12-16T09:00:00Z',
              duration_seconds: null,
              status: 'Running',
              result: null,
              error: null,
              logs_supported: false,
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          usage: {
            gpu_consumption_seconds: 480,
            execution_duration_seconds: 410,
            worker_hours: 0.1333,
            storage_charge: 1.25,
            network_charge: 0.75,
            currency: 'USD',
          },
          endpoint_usage: [
            {
              record_id: 'ur-llama-1',
              endpoint_id: 'ep-u1',
              endpoint_name: 'llama-prod',
              job_id: 'j-1',
              gpu_consumption_seconds: 360,
              execution_duration_seconds: 310,
              worker_hours: 0.1,
              requests: 18,
              cost: 3.2,
              currency: 'USD',
              usage_period: '2026-12-01 -> 2026-12-15',
              recorded_at: '2026-12-15T00:00:00Z',
            },
            {
              endpoint_id: 'ep-u2',
              endpoint_name: 'embed-worker',
              gpu_consumption_seconds: 120,
              execution_duration_seconds: 100,
              worker_hours: 0.0333,
              requests: 6,
              cost: null,
              currency: 'USD',
              usage_period: '2026-12-05 -> 2026-12-16',
              recorded_at: '2026-12-16T00:00:00Z',
            },
          ],
          billing_history: [
            {
              id: 'bill-r1',
              period_label: '2026-12-01 -> 2026-12-15',
              endpoint_name: 'llama-prod',
              description: 'RunPod Serverless compute',
              amount: 3.2,
              currency: 'USD',
              recorded_at: '2026-12-15T00:00:00Z',
            },
            {
              id: 'bill-r2',
              period_label: '2026-12-16 -> 2026-12-16',
              endpoint_name: 'llama-prod',
              description: 'RunPod Serverless network/storage',
              amount: 2.0,
              currency: 'USD',
              recorded_at: '2026-12-16T00:00:00Z',
            },
          ],
        })
      }
      return jsonResponse(404, {})
    })

    await renderServerlessTab('usage')

    // Real summary cards (8m 0s, 0.133 hrs, 2 processed of 3 recorded, USD 5.20 billing + USD 2.00 storage/network)
    const populatedSummary = host.querySelector('[aria-label="Provider-reported serverless usage"]')?.textContent ?? ''
    expect(populatedSummary).toContain('8m 0s')
    expect(populatedSummary).toContain('0.133 hrs')
    expect(populatedSummary).toContain('Total Jobs Processed2')
    expect(populatedSummary).toContain('USD 5.20')
    expect(populatedSummary).toContain('Storage & network: USD 2.00')

    // Analytics: GPU Usage Trend shows honest total without fake series; Spending Trend renders chart
    expect(host.textContent).toContain('Historical GPU time-series buckets unavailable')
    expect(host.textContent).toContain('USD/day')
    expect(host.querySelector('[aria-label="Spending trend range"]')).not.toBeNull()

    // Breakdown sections
    expect(host.querySelector('[aria-label="Breakdown by Endpoint"]')?.textContent).toContain('llama-prod')
    expect(host.querySelector('[aria-label="Breakdown by GPU Profile"]')?.textContent).toContain('NVIDIA A100 SXM')
    expect(host.querySelector('[aria-label="Breakdown by Provider"]')?.textContent).toContain('Alt Serverless')

    // Usage Records table: horizontal scroll wrapper without stacked class + filters/sort
    const usageSection = host.querySelector('[aria-labelledby="cx-serverless-endpoint-usage"]')!
    const usageTable = usageSection.querySelector('table')!
    expect(usageTable.classList.contains('cx-table--stack')).toBe(false)
    expect(usageSection.querySelector('tbody')?.textContent).toContain('ur-llama-1')
    expect(usageSection.querySelector('tbody')?.textContent).toContain('Not reported') // missing record_id/cost on embed-worker

    await setControlValue(
      host.querySelector<HTMLInputElement>('input[aria-label="Search usage records by endpoint or job ID"]')!,
      'j-1',
    )
    expect(usageSection.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(usageSection.querySelector('tbody')?.textContent).toContain('llama-prod')

    await setControlValue(
      host.querySelector<HTMLInputElement>('input[aria-label="Search usage records by endpoint or job ID"]')!,
      'no-match',
    )
    expect(host.textContent).toContain('No matching usage records')
    await clickEl(host.querySelector('button[aria-label="Clear usage filters"]'))
    expect(usageSection.querySelectorAll('tbody tr')).toHaveLength(2)

    await setControlValue(
      host.querySelector<HTMLSelectElement>('select[aria-label="Filter usage records by GPU profile"]')!,
      'L40S_48',
    )
    expect(usageSection.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(usageSection.querySelector('tbody')?.textContent).toContain('embed-worker')
    await clickEl(host.querySelector('button[aria-label="Clear usage filters"]'))

    await setControlValue(
      host.querySelector<HTMLSelectElement>('select[aria-label="Filter usage records by period"]')!,
      '2026-12-01 -> 2026-12-15',
    )
    expect(usageSection.querySelectorAll('tbody tr')).toHaveLength(1)
    await clickEl(host.querySelector('button[aria-label="Clear usage filters"]'))

    // Inspect 8-section Usage Details Dialog & Copy Record ID
    await clickEl(host.querySelector('button[aria-label="View usage details for llama-prod"]'))
    const usageDialog = host.querySelector('[role="dialog"]')!
    for (const sec of [
      'Usage Overview',
      'Endpoint Information',
      'Job Information',
      'GPU Profile',
      'Compute Consumption',
      'Provider Information',
      'Reported Cost',
      'Usage Period',
    ]) {
      expect(usageDialog.querySelector(`[aria-label="${sec}"]`)).not.toBeNull()
    }
    await clickEl(usageDialog.querySelector('button[aria-label="Copy usage record ID"]'))
    expect(writeText).toHaveBeenCalledWith('ur-llama-1')
    await clickEl([...usageDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Close'))

    // Clear billing separation notice present
    expect(host.textContent).toContain('GPU consumption, provider-reported spend, and customer wallet billing are tracked separately')

    // 3. API error state shows ErrorState with retry
    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Usage telemetry offline' }))
    await renderServerlessTab('usage')
    expect(host.textContent).toContain('Usage telemetry offline')
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].some((b) => b.textContent?.includes('Try again'))).toBe(true)
  })

  it('shared header Create Endpoint gating applies consistently across all 5 Serverless tabs in disabled and enabled states', async () => {
    const tabs = ['overview', 'endpoints', 'profiles', 'jobs', 'usage'] as const
    const expectedTooltip = 'Endpoint creation is unavailable until a serverless GPU provider is integrated.'

    // 1. Capability absent: Create Endpoint disabled with tooltip on every tab, Dedicated GPU unaffected
    for (const tab of tabs) {
      act(() => {
        if (root) {
          root.unmount()
          root = null
        }
      })
      document.body.replaceChildren()
      await renderServerlessTab(tab)

      const headerCreateBtn = [...host.querySelectorAll<HTMLButtonElement>('.cx-page-header button')].find((b) =>
        b.textContent?.includes('Create Endpoint'),
      )!
      expect(headerCreateBtn.disabled).toBe(true)
      expect(headerCreateBtn.getAttribute('aria-disabled')).toBe('true')
      expect(headerCreateBtn.getAttribute('title')).toBe(expectedTooltip)

      await clickEl(headerCreateBtn)
      expect(host.querySelector('[role="dialog"]')).toBeNull()

      const dedicatedHeaderLink = host.querySelector<HTMLAnchorElement>(
        '.cx-page-header a[href="/dashboard/app/gpus"]',
      )
      expect(dedicatedHeaderLink).not.toBeNull()
      expect(dedicatedHeaderLink?.textContent).toContain('Dedicated GPU')
    }

    // 2. Capability enabled: Create Endpoint enabled with no disabled tooltip and opens dialog on every tab
    mockFetch.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'srv-a',
              display_name: 'Provider A',
              status: 'active',
              enabled: true,
              configured: true,
              supports_serverless: true,
              supported_operations: ['serverless_profiles', 'serverless_endpoints', 'serverless_create_endpoint'],
              regions: ['us-east-1'],
            },
          ],
          providers: [],
          profiles: [],
        })
      }
      if (path === '/api/v1/serverless/endpoints') {
        return jsonResponse(200, { success: true, backend_integrated: true, supported_providers: ['srv-a'], endpoints: [] })
      }
      if (path === '/api/v1/serverless/jobs') return jsonResponse(200, { success: true, backend_integrated: true, jobs: [] })
      if (path === '/api/v1/serverless/usage') {
        return jsonResponse(200, { success: true, backend_integrated: true, usage: null, endpoint_usage: [], billing_history: [] })
      }
      return jsonResponse(404, {})
    })

    for (const tab of tabs) {
      act(() => {
        if (root) {
          root.unmount()
          root = null
        }
      })
      document.body.replaceChildren()
      await renderServerlessTab(tab)

      const headerCreateBtn = [...host.querySelectorAll<HTMLButtonElement>('.cx-page-header button')].find((b) =>
        b.textContent?.includes('Create Endpoint'),
      )!
      expect(headerCreateBtn.disabled).toBe(false)
      expect(headerCreateBtn.getAttribute('title')).toBeNull()

      await clickEl(headerCreateBtn)
      const dialog = host.querySelector('[role="dialog"]')
      expect(dialog?.textContent).toContain('Create Serverless Endpoint')
    }
  })

  it('uses provider-neutral cURL preview, filters provider scaling metrics, and preserves blank masked secrets on edit', async () => {
    const patchBodies: Array<Record<string, unknown>> = []
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input)
      const path = url.split('?')[0]
      const method = (init?.method ?? 'GET').toUpperCase()
      if (path === '/api/customer/workspace') return jsonResponse(200, workspaceEnvelope(emptyWorkspace()))
      if (path === '/api/notifications/unread-count') return jsonResponse(200, { unread_count: 0 })
      if (path === '/api/v1/health') return jsonResponse(200, { status: 'ok', nvidia_provider: 'configured' })
      if (path === '/api/v1/serverless/capabilities') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: [
            {
              provider_id: 'mock',
              display_name: 'Inferxe Mock Provider',
              status: 'enabled',
              enabled: true,
              configured: true,
              is_mock: true,
              supports_serverless: true,
              supported_operations: [
                'serverless_profiles',
                'serverless_endpoints',
                'serverless_create_endpoint',
                'serverless_update_endpoint',
                'serverless_delete_endpoint',
              ],
              supported_scaling_metrics: ['queue-depth', 'concurrency'],
              regions: ['in-south-1'],
            },
          ],
          providers: [
            {
              provider_id: 'mock',
              display_name: 'Inferxe Mock Provider',
              status: 'enabled',
              enabled: true,
              configured: true,
              is_mock: true,
              supports_serverless: true,
              supported_operations: [
                'serverless_profiles',
                'serverless_endpoints',
                'serverless_create_endpoint',
                'serverless_update_endpoint',
                'serverless_delete_endpoint',
              ],
              supported_scaling_metrics: ['queue-depth', 'concurrency'],
              regions: ['in-south-1'],
            },
          ],
          profiles: [
            {
              profile_id: 'mock-l4::in-south-1',
              gpu_model: 'NVIDIA L4 Tensor Core',
              vram_gb: 24,
              provider_id: 'mock',
              provider_name: 'Inferxe Mock Provider',
              region: 'in-south-1',
              currency: 'INR',
              price_per_second: 0.015,
              price_per_hour_equiv: 54.0,
              available: true,
              capabilities: ['serverless_profiles', 'serverless_endpoints'],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/endpoints' && method === 'GET') {
        return jsonResponse(200, {
          success: true,
          backend_integrated: true,
          supported_providers: ['mock'],
          endpoints: [
            {
              id: 'ep-mock-1',
              provider_endpoint_id: 'mock-ep-1234',
              name: 'mock-ep',
              provider_id: 'mock',
              provider_name: 'Inferxe Mock Provider',
              region: 'in-south-1',
              gpu_profile_id: 'mock-l4::in-south-1',
              gpu_model: 'NVIDIA L4 Tensor Core',
              endpoint_url: 'https://mock.serverless.inferxe.local/v1/mock-ep-1234/run',
              status: 'active',
              active_workers: 1,
              min_workers: 0,
              max_workers: 2,
              request_count: 3,
              created_at: '2026-12-17T00:00:00Z',
              container_image: 'ghcr.io/inferxe/worker:v1',
              workload_config: null,
              env_var_keys: ['HF_TOKEN', 'MODEL_KEY'],
              autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
              execution_timeout_seconds: 300,
              supported_actions: ['update', 'delete'],
              recent_events: [],
            },
          ],
        })
      }
      if (path === '/api/v1/serverless/endpoints/ep-mock-1' && method === 'GET') {
        return jsonResponse(200, {
          success: true,
          endpoint: {
            id: 'ep-mock-1',
            provider_endpoint_id: 'mock-ep-1234',
            name: 'mock-ep',
            provider_id: 'mock',
            provider_name: 'Inferxe Mock Provider',
            region: 'in-south-1',
            gpu_profile_id: 'mock-l4::in-south-1',
            gpu_model: 'NVIDIA L4 Tensor Core',
            endpoint_url: 'https://mock.serverless.inferxe.local/v1/mock-ep-1234/run',
            status: 'active',
            active_workers: 1,
            min_workers: 0,
            max_workers: 2,
            request_count: 3,
            created_at: '2026-12-17T00:00:00Z',
            container_image: 'ghcr.io/inferxe/worker:v1',
            workload_config: null,
            env_var_keys: ['HF_TOKEN', 'MODEL_KEY'],
            autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
            execution_timeout_seconds: 300,
            supported_actions: ['update', 'delete'],
            recent_events: [],
          },
        })
      }
      if (path === '/api/v1/serverless/endpoints/ep-mock-1' && method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return jsonResponse(200, {
          success: true,
          endpoint: {
            id: 'ep-mock-1',
            provider_endpoint_id: 'mock-ep-1234',
            name: 'mock-ep',
            provider_id: 'mock',
            provider_name: 'Inferxe Mock Provider',
            region: 'in-south-1',
            gpu_profile_id: 'mock-l4::in-south-1',
            gpu_model: 'NVIDIA L4 Tensor Core',
            endpoint_url: 'https://mock.serverless.inferxe.local/v1/mock-ep-1234/run',
            status: 'active',
            active_workers: 1,
            min_workers: 0,
            max_workers: 2,
            request_count: 3,
            created_at: '2026-12-17T00:00:00Z',
            container_image: 'ghcr.io/inferxe/worker:v1',
            workload_config: null,
            env_var_keys: ['HF_TOKEN', 'MODEL_KEY'],
            autoscaling: { metric: 'queue-depth', target: 4, idle_timeout_seconds: 60 },
            execution_timeout_seconds: 300,
            supported_actions: ['update', 'delete'],
            recent_events: [],
          },
        })
      }
      if (path === '/api/v1/serverless/jobs') return jsonResponse(200, { success: true, backend_integrated: true, jobs: [] })
      if (path === '/api/v1/serverless/usage') return jsonResponse(200, { success: true, backend_integrated: true, usage: null, endpoint_usage: [], billing_history: [] })
      return jsonResponse(404, {})
    })

    await renderServerlessTab('endpoints')

    // 1. Endpoint Details uses provider-neutral <API_KEY> cURL preview for any endpoint URL
    await clickEl(host.querySelector('button[aria-label="View details for mock-ep"]'))
    const detailsDialog = host.querySelector('[role="dialog"]')!
    expect(detailsDialog.textContent).toContain('Authorization: Bearer <API_KEY>')
    expect(detailsDialog.textContent).not.toContain('RUNPOD_API_KEY')

    // 2. Edit dialog filters scaling metrics per provider & preserves unchanged masked env vars when changing another
    const editBtn = [...detailsDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Edit Config'),
    )!
    await clickEl(editBtn)
    const editDialog = host.querySelector('[role="dialog"]')!
    const metricSelect = [...editDialog.querySelectorAll<HTMLSelectElement>('select')].find((s) =>
      [...s.options].some((o) => o.value === 'queue-depth'),
    )!
    const metricValues = [...metricSelect.options].map((o) => o.value)
    expect(metricValues).toEqual(['queue-depth', 'concurrency'])

    // Change only MODEL_KEY (2nd env var), leave HF_TOKEN (1st) blank
    const secondValInput = editDialog.querySelector<HTMLInputElement>('input[aria-label="Environment variable 2 value"]')!
    await setControlValue(secondValInput, 'rotated-model-secret')

    const saveBtn = [...editDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Save Configuration'),
    )!
    await clickEl(saveBtn)
    expect(patchBodies.length).toBe(1)
    expect(patchBodies[0].env_vars).toEqual({ MODEL_KEY: 'rotated-model-secret' })
  })
})
