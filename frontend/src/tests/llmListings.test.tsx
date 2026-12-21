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
    // No fake Add LLM Listing action; honest read-only disclosure present
    expect(llmPanel.textContent).not.toContain('Add LLM Listing')
    expect(llmPanel.textContent).toContain('Read-only backend catalogue')

    // Real backend counts and distinction between provider connection vs listing enabled state
    expect(llmPanel.textContent).toContain('Catalogue Listings')
    expect(llmPanel.textContent).toContain('openai/gpt-oss-20b')
    expect(llmPanel.textContent).toContain('$0.17 in / $0.36 out')
    expect(llmPanel.textContent).toContain('gemini-3.5-flash')
    expect(llmPanel.textContent).toContain('Key Not Configured')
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
    const modal = host.querySelector('[role="dialog"][aria-label="LLM Model Details"]')!
    expect(modal).toBeTruthy()
    expect(modal.textContent).toContain('groq/openai/gpt-oss-20b')
    expect(modal.textContent).toContain('$0.17')
    expect(modal.textContent).toContain('POST /api/admin/llm-listings')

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
})
