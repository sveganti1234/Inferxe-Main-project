import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import MarketplaceWorkspace from '../pages/dashboard/MarketplaceWorkspace'
import { ADMIN_PROVIDER_NAV } from '../components/dashboard/adminProviderNav'
import { PAGE_INDEX } from '../data/site'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)

function storeAdminSession(role: 'admin' | 'superadmin' = 'admin') {
  const exp = Math.floor(Date.now() / 1000) + 3600
  localStorage.setItem(
    'inferxe_auth_session',
    JSON.stringify({
      token: 'admin-cookie-session',
      expiresAt: exp * 1000,
      user: {
        id: 'admin-1',
        fullName: 'Inferxe Admin',
        email: 'admin@inferxe.com',
        username: 'admin',
        role,
      },
    }),
  )
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15))
    })
  }
}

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
  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  vi.stubGlobal('IntersectionObserver', NoopObserver)
  vi.stubGlobal('ResizeObserver', NoopObserver)
  mockFetch.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  host.remove()
})

describe('Listings Page (GPU Listings & LLM Listings Tabs)', () => {
  it('switches between GPU Listings and LLM Listings tabs, preserves GPU listing actions, and renders real LLM catalogue data', async () => {
    storeAdminSession('admin')
    let healthCheckPosts = 0

    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = (init?.method || 'GET').toUpperCase()
      if (url.endsWith('/verify')) {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'admin-1', email: 'admin@inferxe.com', role: 'admin', fullName: 'Inferxe Admin', username: 'admin' },
        })
      }
      if (url.startsWith('/api/admin/data/console/llm')) {
        return jsonResponse(200, {
          ok: true,
          range: '24H',
          generated_at: '2026-12-18T11:00:00Z',
          kpis: {
            active_models: 2,
            catalog_models: 3,
            total_models: 4,
            total_requests: 640,
            raw_requests: 640,
            success_requests: 630,
            failed_requests: 10,
            success_rate_pct: 98.4,
            failure_rate_pct: 1.6,
            total_input_tokens: 20000,
            total_output_tokens: 12000,
            total_tokens: 32000,
            avg_latency_ms: 390,
            p95_latency_ms: 780,
            avg_throughput_tok_s: 95,
            total_llm_cost: 28.5,
          },
          telemetry_points: [],
          providers: [
            {
              provider_id: 'groq',
              display_name: 'Groq Cloud',
              configured: true,
              in_catalog: true,
              requests: 500,
              success_rate_pct: 99.0,
              avg_latency_ms: 280,
              p95_latency_ms: 520,
              throughput_tok_s: 140,
              input_tokens: 14000,
              output_tokens: 9000,
              total_cost: 18,
            },
            {
              provider_id: 'gemini',
              display_name: 'Google Gemini',
              configured: false,
              in_catalog: true,
              requests: 0,
              success_rate_pct: null,
              avg_latency_ms: null,
              p95_latency_ms: null,
              throughput_tok_s: null,
              input_tokens: 0,
              output_tokens: 0,
              total_cost: 0,
            },
            {
              provider_id: 'openrouter',
              display_name: 'OpenRouter',
              configured: true,
              in_catalog: true,
              requests: 140,
              success_rate_pct: 96.4,
              avg_latency_ms: 610,
              p95_latency_ms: 1050,
              throughput_tok_s: 65,
              input_tokens: 6000,
              output_tokens: 3000,
              total_cost: 10.5,
            },
          ],
          models: [
            {
              id: 'groq/openai/gpt-oss-20b',
              model: 'openai/gpt-oss-20b',
              provider: 'groq',
              in_catalog: true,
              enabled: true,
              is_free: false,
              input_usd_per_1m: 0.17,
              output_usd_per_1m: 0.36,
              tags: ['reasoning', 'fast'],
              requests: 500,
              success_rate_pct: 99.0,
              avg_latency_ms: 280,
              total_tokens: 23000,
              total_cost: 18,
            },
            {
              id: 'gemini/gemini-3.5-flash',
              model: 'gemini-3.5-flash',
              provider: 'gemini',
              in_catalog: true,
              enabled: true,
              is_free: false,
              input_usd_per_1m: 1.5,
              output_usd_per_1m: 9.0,
              tags: ['vision', 'reasoning'],
              requests: 0,
              success_rate_pct: null,
              avg_latency_ms: null,
              total_tokens: 0,
              total_cost: 0,
            },
            {
              id: 'openrouter/nvidia/nemotron-3.5-lightning:free',
              model: 'nvidia/nemotron-3.5-lightning:free',
              provider: 'openrouter',
              in_catalog: true,
              enabled: false,
              is_free: true,
              input_usd_per_1m: 0,
              output_usd_per_1m: 0,
              tags: ['fast', 'reasoning'],
              requests: 140,
              success_rate_pct: 96.4,
              avg_latency_ms: 610,
              total_tokens: 9000,
              total_cost: 10.5,
            },
            {
              id: 'nvidia/llama-3.3-70b-instruct',
              model: 'nvidia/llama-3.3-70b-instruct',
              provider: 'nvidia',
              in_catalog: false,
              enabled: null,
              is_free: null,
              input_usd_per_1m: null,
              output_usd_per_1m: null,
              tags: [],
              requests: 12,
              success_rate_pct: 100,
              avg_latency_ms: 450,
              total_tokens: 1800,
              total_cost: 0,
            },
          ],
          recent_requests: [],
          warnings: [],
        })
      }
      if (url === '/api/v1/llm/health/') {
        return jsonResponse(200, {
          overall_status: 'healthy',
          total_providers: 2,
          healthy_count: 2,
          degraded_count: 0,
          unhealthy_count: 0,
          unknown_count: 0,
          providers: [
            {
              provider_id: 'groq',
              display_name: 'Groq Cloud',
              status: 'healthy',
              score: 99,
              latency_ms: 210,
              configured: true,
              enabled: true,
              check_results: [],
              errors: [],
              checked_at: '2026-12-18T10:59:00Z',
            },
            {
              provider_id: 'openrouter',
              display_name: 'OpenRouter',
              status: 'healthy',
              score: 95,
              latency_ms: 310,
              configured: true,
              enabled: true,
              check_results: [],
              errors: [],
              checked_at: '2026-12-18T10:59:00Z',
            },
          ],
        })
      }
      if (url.startsWith('/api/v1/llm/health/providers/')) {
        return jsonResponse(200, {
          provider_id: 'groq',
          display_name: 'Groq Cloud',
          status: 'healthy',
          score: 99,
          latency_ms: 210,
          configured: true,
          enabled: true,
          check_results: [],
          errors: [],
          checked_at: '2026-12-18T10:59:00Z',
        })
      }
      if (url === '/api/v1/llm/health/check' && method === 'POST') {
        healthCheckPosts += 1
        return jsonResponse(200, {
          overall_status: 'healthy',
          total_providers: 2,
          healthy_count: 2,
          degraded_count: 0,
          unhealthy_count: 0,
          unknown_count: 0,
          providers: [],
        })
      }
      if (url === '/api/admin/data/gpu-listings' && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          listings: [{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'NVIDIA L40S', gpu_model: 'L40S', vram: '48 GB',
            region: 'Mumbai, IN', quantity: 8, price: 100, currency: 'INR', status: 'available',
            provider_id: 'p1', provider_name: 'Live DC', customer_visible: true, updated_at: null,
          }],
          eligible_providers: [{ id: 'p1', name: 'Live DC' }],
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/dashboard/provider/listings']}>
          <Routes>
            <Route path="/dashboard/*" element={<MarketplaceWorkspace />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    // Top-level Listings tabs exist below heading; GPU Listings is active by default
    const tablist = host.querySelector('[role="tablist"][aria-label="Listing Categories"]')!
    expect(tablist).toBeTruthy()
    const gpuTab = [...tablist.querySelectorAll('button')].find((b) => b.textContent?.includes('GPU Listings'))!
    const llmTab = [...tablist.querySelectorAll('button')].find((b) => b.textContent?.includes('LLM Listings'))!
    expect(gpuTab.getAttribute('aria-selected')).toBe('true')
    expect(llmTab.getAttribute('aria-selected')).toBe('false')

    // GPU Listings preserves existing controls (Add GPU Listing, Edit, Pause, table columns)
    const gpuPanel = host.querySelector('[role="tabpanel"][aria-label="GPU Listings Workspace"]')!
    expect(gpuPanel).toBeTruthy()
    expect(gpuPanel.textContent).toContain('GPU Inventory & Listings')
    expect(gpuPanel.textContent).toContain('Add GPU Listing')
    expect(gpuPanel.textContent).toContain('Rate / hr')
    expect(host.querySelector('[role="tabpanel"][aria-label="LLM Listings Workspace"]')).toBeNull()

    // Switch to LLM Listings tab
    await act(async () => {
      llmTab.click()
    })
    await flushUi()

    expect(gpuTab.getAttribute('aria-selected')).toBe('false')
    expect(llmTab.getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector('[role="tabpanel"][aria-label="GPU Listings Workspace"]')).toBeNull()

    const llmPanel = host.querySelector('[role="tabpanel"][aria-label="LLM Listings Workspace"]')!
    expect(llmPanel).toBeTruthy()
    expect(llmPanel.textContent).toContain('LLM Model Listings')
    // Live CRUD controls are available
    expect(llmPanel.textContent).toContain('Add LLM Listing')
    expect(llmPanel.textContent).not.toContain('Read-only backend catalogue')

    // Real backend counts and distinction between provider connection vs listing enabled state
    expect(llmPanel.textContent).toContain('Catalogue Listings')
    expect(llmPanel.textContent).toContain('openai/gpt-oss-20b')
    expect(llmPanel.textContent).toContain('$0.17 in / $0.36 out')
    expect(llmPanel.textContent).toContain('gemini-3.5-flash')
    expect(llmPanel.textContent).toContain('Not Configured')
    expect(llmPanel.textContent).toContain('Free Tier ($0.00 / $0.00)')
    expect(llmPanel.textContent).toContain('Disabled in Catalogue')
    expect(llmPanel.textContent).toContain('Not Listed')

    // Search filters down to matching model
    const searchInput = llmPanel.querySelector('input[aria-label="Search LLM listings"]') as HTMLInputElement
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setVal.call(searchInput, 'gemini')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flushUi()
    expect(llmPanel.textContent).toContain('gemini-3.5-flash')
    expect(llmPanel.textContent).not.toContain('openai/gpt-oss-20b')

    // Reset search & test provider select filter
    await act(async () => {
      setVal.call(searchInput, '')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const providerSelect = llmPanel.querySelector('select[aria-label="Filter by LLM provider"]') as HTMLSelectElement
    const setSelectVal = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setSelectVal.call(providerSelect, 'groq')
      providerSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flushUi()
    expect(llmPanel.textContent).toContain('openai/gpt-oss-20b')
    expect(llmPanel.textContent).not.toContain('gemini-3.5-flash')

    // Click View Details opens LLM Model Details modal with token pricing & missing write endpoint info
    const viewDetailsBtn = [...llmPanel.querySelectorAll('tbody button')][0] as HTMLButtonElement
    await act(async () => {
      viewDetailsBtn.click()
    })
    await flushUi()
    const modal = document.querySelector('[role="dialog"][aria-label="LLM Model Details"]')!
    expect(modal).toBeTruthy()
    expect(modal.textContent).toContain('groq/openai/gpt-oss-20b')
    expect(modal.textContent).toContain('$0.17')
    expect(modal.textContent).toContain('Edit Listing')

    // Close modal & trigger Refresh Provider Health
    await act(async () => {
      ;(modal.querySelector('button[aria-label="Close model details"]') as HTMLButtonElement).click()
    })
    await flushUi()
    const refreshHealthBtn = [...llmPanel.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Refresh Provider Health'),
    ) as HTMLButtonElement
    await act(async () => {
      refreshHealthBtn.click()
    })
    await flushUi()
    expect(healthCheckPosts).toBe(1)

    // Switch back to GPU Listings tab cleanly
    await act(async () => {
      gpuTab.click()
    })
    await flushUi()
    expect(host.querySelector('[role="tabpanel"][aria-label="GPU Listings Workspace"]')).toBeTruthy()
    expect(host.querySelector('[role="tabpanel"][aria-label="LLM Listings Workspace"]')).toBeNull()
  })

  it('preserves LLM Listings tab when loaded directly at /dashboard/provider/listings?tab=llm and handles unavailable backend honestly', async () => {
    storeAdminSession('admin')
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.endsWith('/verify')) {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'admin-1', email: 'admin@inferxe.com', role: 'admin', fullName: 'Inferxe Admin', username: 'admin' },
        })
      }
      return jsonResponse(503, { ok: false, error: 'Backend offline' })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/dashboard/provider/listings?tab=llm']}>
          <Routes>
            <Route path="/dashboard/*" element={<MarketplaceWorkspace />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    const tablist = host.querySelector('[role="tablist"][aria-label="Listing Categories"]')!
    const llmTab = [...tablist.querySelectorAll('button')].find((b) => b.textContent?.includes('LLM Listings'))!
    expect(llmTab.getAttribute('aria-selected')).toBe('true')
    const llmPanel = host.querySelector('[role="tabpanel"][aria-label="LLM Listings Workspace"]')!
    expect(llmPanel).toBeTruthy()
    expect(llmPanel.textContent).toContain('LLM Catalogue Unavailable')
    expect(llmPanel.textContent).toContain('Catalogue unavailable')
  })

  it('uses Listings as the sidebar, search index, and page heading label for /dashboard/provider/listings', async () => {
    const navEntry = ADMIN_PROVIDER_NAV.find((item) => item.to === '/dashboard/provider/listings')
    expect(navEntry?.label).toBe('Listings')
    const searchEntry = PAGE_INDEX.find((item) => item.to === '/dashboard/provider/listings')
    expect(searchEntry?.title).toBe('Listings')

    storeAdminSession('admin')
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.endsWith('/verify')) {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'admin-1', email: 'admin@inferxe.com', role: 'admin', fullName: 'Inferxe Admin', username: 'admin' },
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/dashboard/provider/listings']}>
          <Routes>
            <Route path="/dashboard/*" element={<MarketplaceWorkspace />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    const heading = host.querySelector('h1')
    expect(heading?.textContent?.trim()).toBe('Listings')
    const tablist = host.querySelector('[role="tablist"][aria-label="Listing Categories"]')!
    expect(tablist.textContent).toContain('GPU Listings')
    expect(tablist.textContent).toContain('LLM Listings')
  })

  it('switches 24H / 7D / 30D time range, persists selection via sessionStorage, and renders pricing metadata safely', async () => {
    storeAdminSession('admin')
    const requestedRanges: string[] = []

    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.endsWith('/verify')) {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'admin-1', email: 'admin@inferxe.com', role: 'admin', fullName: 'Inferxe Admin', username: 'admin' },
        })
      }
      if (url.startsWith('/api/admin/data/console/llm')) {
        const parsed = new URL(url, 'http://localhost')
        const range = parsed.searchParams.get('range') || '24H'
        requestedRanges.push(range)
        const requestsForRange = range === '30D' ? 300 : range === '7D' ? 70 : 10
        return jsonResponse(200, {
          ok: true,
          range,
          generated_at: '2026-12-21T10:00:00Z',
          kpis: {
            active_models: 2,
            catalog_models: 2,
            total_models: 2,
            total_requests: requestsForRange,
            raw_requests: requestsForRange,
            success_requests: requestsForRange,
            failed_requests: 0,
            success_rate_pct: 100,
            failure_rate_pct: 0,
            total_input_tokens: requestsForRange * 100,
            total_output_tokens: requestsForRange * 50,
            total_tokens: requestsForRange * 150,
            avg_latency_ms: 250,
            p95_latency_ms: 400,
            avg_throughput_tok_s: 120,
            total_llm_cost: 5,
          },
          telemetry_points: [],
          providers: [
            {
              provider_id: 'openrouter',
              display_name: 'OpenRouter',
              configured: true,
              in_catalog: true,
              requests: requestsForRange,
              success_rate_pct: 100,
              avg_latency_ms: 250,
              p95_latency_ms: 400,
              throughput_tok_s: 120,
              input_tokens: requestsForRange * 100,
              output_tokens: requestsForRange * 50,
              total_cost: 5,
            },
          ],
          models: [
            {
              id: 'openrouter/meta/llama-3.3-70b',
              model: 'meta/llama-3.3-70b',
              provider: 'openrouter',
              in_catalog: true,
              enabled: true,
              is_free: false,
              input_usd_per_1m: 0.59,
              output_usd_per_1m: 0.79,
              commission_pct: 15,
              source_url: 'https://openrouter.ai/models/meta/llama-3.3-70b',
              updated_at: '2026-12-20T09:15:00Z',
              tags: [],
              requests: requestsForRange,
              success_rate_pct: 100,
              avg_latency_ms: 250,
              total_tokens: requestsForRange * 150,
              total_cost: 5,
            },
            {
              id: 'groq/openai/gpt-oss-20b',
              model: 'openai/gpt-oss-20b',
              provider: 'groq',
              in_catalog: true,
              enabled: true,
              is_free: false,
              input_usd_per_1m: 0.17,
              output_usd_per_1m: 0.36,
              commission_pct: null,
              source_url: null,
              updated_at: null,
              tags: [],
              requests: 0,
              success_rate_pct: null,
              avg_latency_ms: null,
              total_tokens: 0,
              total_cost: 0,
            },
          ],
          recent_requests: [],
          warnings: [],
        })
      }
      if (url === '/api/v1/llm/health/') {
        return jsonResponse(200, {
          overall_status: 'healthy',
          total_providers: 1,
          healthy_count: 1,
          degraded_count: 0,
          unhealthy_count: 0,
          unknown_count: 0,
          providers: [
            {
              provider_id: 'openrouter',
              display_name: 'OpenRouter',
              status: 'healthy',
              score: 99,
              latency_ms: 200,
              configured: true,
              enabled: true,
              check_results: [],
              errors: [],
              checked_at: '2026-12-21T09:59:00Z',
            },
          ],
        })
      }
      return jsonResponse(404, { ok: false })
    })

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/dashboard/provider/listings?tab=llm']}>
          <Routes>
            <Route path="/dashboard/*" element={<MarketplaceWorkspace />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    expect(requestedRanges).toContain('24H')

    // Click 7D pill
    const btn7d = [...host.querySelectorAll('.dash-range-pills button')].find((b) => b.textContent?.trim() === '7D') as HTMLButtonElement
    expect(btn7d).toBeTruthy()
    await act(async () => {
      btn7d.click()
    })
    await flushUi()

    expect(requestedRanges).toContain('7D')
    expect(sessionStorage.getItem('inferxe_admin_llm_range_v1')).toBe('7D')
    expect(host.textContent).toContain('7D usage')

    // Open details for model with metadata populated
    const openDetailsBtns = [...host.querySelectorAll('tbody button')].filter((b) => b.textContent?.includes('View Details')) as HTMLButtonElement[]
    await act(async () => {
      openDetailsBtns[0].click()
    })
    await flushUi()
    let modal = document.querySelector('[role="dialog"][aria-label="LLM Model Details"]')!
    expect(modal.textContent).toContain('15%')
    expect(modal.textContent).toContain('https://openrouter.ai/models/meta/llama-3.3-70b')
    expect(modal.textContent).toContain('7D Requests')
    expect(modal.textContent).toContain('7D Tokens & Billed Cost')
    await act(async () => {
      ;(modal.querySelector('button[aria-label="Close model details"]') as HTMLButtonElement).click()
    })
    await flushUi()

    // Open details for model with null metadata -> safe fallbacks, no invented defaults
    await act(async () => {
      openDetailsBtns[1].click()
    })
    await flushUi()
    modal = document.querySelector('[role="dialog"][aria-label="LLM Model Details"]')!
    expect(modal.textContent).toContain('Not set')
    expect(modal.textContent).toContain('Not provided')
    await act(async () => {
      ;(modal.querySelector('button[aria-label="Close model details"]') as HTMLButtonElement).click()
    })
    await flushUi()

    // Switch to 30D and verify persistence
    const btn30d = [...host.querySelectorAll('.dash-range-pills button')].find((b) => b.textContent?.trim() === '30D') as HTMLButtonElement
    await act(async () => {
      btn30d.click()
    })
    await flushUi()

    expect(requestedRanges).toContain('30D')
    expect(sessionStorage.getItem('inferxe_admin_llm_range_v1')).toBe('30D')
    expect(host.textContent).toContain('30D usage')
  })

  it('supports creating, validating, editing, disabling (with confirmation), enabling, and surfacing API errors', async () => {
    storeAdminSession('admin')
    const catalogStore = [
      {
        id: 'groq/openai/gpt-oss-20b',
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        input_usd_per_1m: 0.17,
        output_usd_per_1m: 0.36,
        commission_pct: null as number | null,
        is_free: false,
        enabled: true,
        source_url: null as string | null,
        tags: null as string[] | null,
        updated_at: '2026-12-20T10:00:00Z',
      },
    ]
    const apiCalls: Array<{ method: string; url: string; body: unknown }> = []
    let forceConflictOnNextPost = false

    mockFetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      const method = (init?.method || 'GET').toUpperCase()
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined

      if (url.endsWith('/verify')) {
        return jsonResponse(200, {
          ok: true,
          valid: true,
          user: { id: 'admin-1', email: 'admin@inferxe.com', role: 'admin', fullName: 'Inferxe Admin', username: 'admin' },
        })
      }
      if (url === '/api/admin/data/llm-listings') {
        apiCalls.push({ method, url, body: parsedBody })
        if (method === 'GET') {
          return jsonResponse(200, {
            ok: true,
            listings: catalogStore.map((r) => ({ ...r })),
            approved_providers: ['groq', 'openrouter', 'gemini', 'cerebras'],
            allowed_tags: ['code', 'reasoning', 'vision', 'audio', 'fast'],
            warnings: ['The optional tags column is not present in this environment.'],
          })
        }
        if (method === 'POST') {
          if (forceConflictOnNextPost) {
            forceConflictOnNextPost = false
            return jsonResponse(409, { ok: false, error: 'LLM model already exists on server.' })
          }
          const created = {
            id: parsedBody.id,
            provider: String(parsedBody.id).split('/')[0],
            model: parsedBody.model ?? null,
            input_usd_per_1m: parsedBody.input_usd_per_1m,
            output_usd_per_1m: parsedBody.output_usd_per_1m,
            commission_pct: parsedBody.commission_pct ?? null,
            is_free: Boolean(parsedBody.is_free),
            enabled: parsedBody.enabled !== false,
            source_url: parsedBody.source_url ?? null,
            tags: null,
            updated_at: '2026-12-21T10:00:00Z',
          }
          catalogStore.push(created)
          return jsonResponse(201, { ok: true, listing: created, warnings: [] })
        }
        if (method === 'PATCH') {
          const target = catalogStore.find((r) => r.id === parsedBody.id)
          if (!target) return jsonResponse(404, { ok: false, error: 'Not found' })
          Object.assign(target, parsedBody, { updated_at: '2026-12-21T10:05:00Z' })
          return jsonResponse(200, { ok: true, listing: { ...target }, warnings: [] })
        }
        if (method === 'DELETE') {
          const target = catalogStore.find((r) => r.id === parsedBody.id)
          if (!target) return jsonResponse(404, { ok: false, error: 'Not found' })
          target.enabled = false
          target.updated_at = '2026-12-21T10:06:00Z'
          return jsonResponse(200, { ok: true, disabled: true, listing: { ...target }, warnings: [] })
        }
      }
      if (url.startsWith('/api/admin/data/console/llm')) {
        return jsonResponse(200, {
          ok: true,
          range: '24H',
          generated_at: '2026-12-21T10:00:00Z',
          kpis: {
            active_models: catalogStore.filter((m) => m.enabled).length,
            catalog_models: catalogStore.length,
            total_models: catalogStore.length,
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
          providers: [],
          models: catalogStore.map((r) => ({
            id: r.id,
            model: r.model || r.id,
            provider: r.provider,
            in_catalog: true,
            enabled: r.enabled,
            is_free: r.is_free,
            input_usd_per_1m: r.input_usd_per_1m,
            output_usd_per_1m: r.output_usd_per_1m,
            commission_pct: r.commission_pct,
            source_url: r.source_url,
            updated_at: r.updated_at,
            tags: [],
            requests: 0,
            success_rate_pct: null,
            avg_latency_ms: null,
            total_tokens: 0,
            total_cost: 0,
          })),
          recent_requests: [],
          warnings: [],
        })
      }
      if (url === '/api/v1/llm/health/') {
        return jsonResponse(200, {
          overall_status: 'unknown',
          total_providers: 0,
          healthy_count: 0,
          degraded_count: 0,
          unhealthy_count: 0,
          unknown_count: 0,
          providers: [],
        })
      }
      return jsonResponse(404, { ok: false })
    })

    const setInput = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const setSelect = (el: HTMLSelectElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(el, value)
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }

    await act(async () => {
      root!.render(
        <MemoryRouter initialEntries={['/dashboard/provider/listings?tab=llm']}>
          <Routes>
            <Route path="/dashboard/*" element={<MarketplaceWorkspace />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    // Open Add LLM Listing dialog
    const addBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Add LLM Listing')) as HTMLButtonElement
    await act(async () => { addBtn.click() })
    await flushUi()

    let dialog = document.querySelector('[role="dialog"][aria-label="Add LLM Listing"]') as HTMLElement
    expect(dialog).toBeTruthy()
    // Rendered via portal to document.body with fixed viewport centering, internal scroll, and background scroll lock
    expect(dialog.parentElement).toBe(document.body)
    expect(dialog.style.position).toBe('fixed')
    expect(dialog.style.alignItems).toBe('center')
    expect(dialog.style.justifyContent).toBe('center')
    expect(Number(dialog.style.zIndex)).toBeGreaterThanOrEqual(1200)
    expect(document.body.style.overflow).toBe('hidden')
    const modalBody = dialog.querySelector('.mw-modal-body') as HTMLElement
    expect(modalBody.style.overflowY).toBe('auto')
    expect(modalBody.style.minHeight).toBe('0px')
    // Tags omitted when backend reports tags column absent
    expect(dialog.textContent).not.toContain('Tags (optional)')

    // Validation: zero-priced without Is Free -> blocked
    await act(async () => {
      setSelect(dialog.querySelector('select[aria-label="Provider"]') as HTMLSelectElement, 'openrouter')
      setInput(dialog.querySelector('input[aria-label="Model ID"]') as HTMLInputElement, 'meta-llama/llama-3.3-70b')
      setInput(dialog.querySelector('input[aria-label="Input USD per 1M tokens"]') as HTMLInputElement, '0')
      setInput(dialog.querySelector('input[aria-label="Output USD per 1M tokens"]') as HTMLInputElement, '0')
    })
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    expect(dialog.textContent).toContain('must be marked as Free')

    // Validation: bad commission & source_url -> blocked
    await act(async () => {
      setInput(dialog.querySelector('input[aria-label="Input USD per 1M tokens"]') as HTMLInputElement, '0.59')
      setInput(dialog.querySelector('input[aria-label="Output USD per 1M tokens"]') as HTMLInputElement, '0.79')
      setInput(dialog.querySelector('input[aria-label="Commission percentage"]') as HTMLInputElement, '120')
    })
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    expect(dialog.textContent).toContain('Commission percentage must be between 0 and 100')

    await act(async () => {
      setInput(dialog.querySelector('input[aria-label="Commission percentage"]') as HTMLInputElement, '12')
      setInput(dialog.querySelector('input[aria-label="Source URL"]') as HTMLInputElement, 'ftp://bad-url')
    })
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    expect(dialog.textContent).toContain('http:// or https://')

    // API 409 error stays visible and does not claim success
    forceConflictOnNextPost = true
    await act(async () => {
      setInput(dialog.querySelector('input[aria-label="Source URL"]') as HTMLInputElement, 'https://openrouter.ai/models/llama-3.3-70b')
    })
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    await flushUi()
    expect(dialog.textContent).toContain('LLM model already exists on server.')

    // Valid POST succeeds and refreshes table
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    await flushUi()
    expect(document.querySelector('[role="dialog"][aria-label="Add LLM Listing"]')).toBeNull()
    expect(document.body.style.overflow).toBe('')
    expect(host.textContent).toContain('Created LLM listing "openrouter/meta-llama/llama-3.3-70b"')
    expect(host.textContent).toContain('openrouter/meta-llama/llama-3.3-70b')

    // Edit existing row -> sends PATCH with changed field only
    const editBtn = host.querySelector('button[aria-label="Edit groq/openai/gpt-oss-20b"]') as HTMLButtonElement
    await act(async () => { editBtn.click() })
    await flushUi()
    dialog = document.querySelector('[role="dialog"][aria-label="Edit LLM Listing"]') as HTMLElement
    expect(dialog.parentElement).toBe(document.body)
    expect(document.body.style.overflow).toBe('hidden')
    await act(async () => {
      setInput(dialog.querySelector('input[aria-label="Commission percentage"]') as HTMLInputElement, '15')
    })
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    await flushUi()
    const patchCall = apiCalls.find((c) => c.method === 'PATCH')
    expect(patchCall?.body).toEqual({ id: 'groq/openai/gpt-oss-20b', commission_pct: 15 })
    expect(host.textContent).toContain('Updated LLM listing "groq/openai/gpt-oss-20b"')

    // Disable requires confirmation modal, then soft-disables via DELETE
    const disableBtn = host.querySelector('button[aria-label="Disable groq/openai/gpt-oss-20b"]') as HTMLButtonElement
    await act(async () => { disableBtn.click() })
    await flushUi()
    const confirmModal = document.querySelector('[role="dialog"][aria-label="Confirm Disable LLM Listing"]') as HTMLElement
    expect(confirmModal.parentElement).toBe(document.body)
    expect(confirmModal.style.position).toBe('fixed')
    expect(document.body.style.overflow).toBe('hidden')
    expect(confirmModal).toBeTruthy()
    expect(confirmModal.textContent).toContain('enabled = false')
    const confirmBtn = [...confirmModal.querySelectorAll('button')].find((b) => b.textContent?.includes('Confirm Disable')) as HTMLButtonElement
    await act(async () => { confirmBtn.click() })
    await flushUi()
    const deleteCall = apiCalls.find((c) => c.method === 'DELETE')
    expect(deleteCall?.body).toEqual({ id: 'groq/openai/gpt-oss-20b' })
    expect(host.textContent).toContain('Disabled LLM listing "groq/openai/gpt-oss-20b"')

    // Re-enable sends PATCH { id, enabled: true }
    const enableBtn = host.querySelector('button[aria-label="Enable groq/openai/gpt-oss-20b"]') as HTMLButtonElement
    await act(async () => { enableBtn.click() })
    await flushUi()
    expect(host.textContent).toContain('Enabled LLM listing "groq/openai/gpt-oss-20b"')
    const enablePatch = apiCalls.filter((c) => c.method === 'PATCH').pop()
    expect(enablePatch?.body).toEqual({ id: 'groq/openai/gpt-oss-20b', enabled: true })
  })
})
