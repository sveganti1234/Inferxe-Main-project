import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import DashboardOverview from '../pages/dashboard/DashboardOverview'
import { CUSTOMER_HOME_PATH } from '../features/customer/home'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)

function storeAdminSession(role: 'admin' | 'superadmin' | 'customer' = 'admin') {
  const exp = Math.floor(Date.now() / 1000) + 3600
  localStorage.setItem(
    'inferxe_auth_session',
    JSON.stringify({
      token: 'admin-cookie-session',
      expiresAt: exp * 1000,
      user: {
        id: 'admin-user-1',
        fullName: 'Inferxe Operator',
        email: 'ops@inferxe.com',
        username: 'ops',
        role,
      },
    }),
  )
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

const sampleGpuPayload = {
  ok: true,
  range: '24H',
  generated_at: '2026-12-17T10:00:00Z',
  data_source: 'live',
  kpis: {
    total_deployments: 2,
    active_deployments: 1,
    running_deployments: 1,
    provisioning_deployments: 0,
    total_capacity_gpus: 10,
    available_gpus: 8,
    occupied_gpus: 1,
    maintenance_gpus: 2,
    capacity_utilization_pct: 10,
    active_hourly_spend_inr: 275,
    avg_utilization_pct: null,
    avg_vram_pct: null,
    avg_temperature_c: null,
    hardware_samples_count: 0,
    total_rentals: 2,
    active_rentals: 1,
    total_gpu_cost_inr: 4200,
    active_providers: 1,
    total_providers: 2,
  },
  telemetry_points: [
    {
      time: '09:00',
      timestamp: '2026-12-17T09:00:00Z',
      utilization: 10,
      vram: 0,
      temperature: 0,
      power: 0,
      spend: 275,
      activeNodes: 1,
      status: 'Nominal',
    },
    {
      time: '10:00',
      timestamp: '2026-12-17T10:00:00Z',
      utilization: 10,
      vram: 0,
      temperature: 0,
      power: 0,
      spend: 275,
      activeNodes: 1,
      status: 'Nominal',
    },
  ],
  deployments: [
    {
      id: 'dep-live-1',
      name: 'prod-h100-cluster',
      model_name: 'Llama 3.3 70B',
      gpu_model: 'NVIDIA H100',
      region: 'Mumbai NM1',
      status: 'running',
      hourly_rate: 275,
      currency: 'INR',
      started_at: '2026-12-17T08:00:00Z',
      stopped_at: null,
      created_at: '2026-12-17T08:00:00Z',
      listing_id: 'list-1',
    },
  ],
  listings: [],
  providers: [
    {
      id: 'prov-1',
      name: 'Yotta NM1 Infrastructure',
      region: 'Mumbai NM1',
      status: 'active',
      onboarding_status: 'approved',
      listing_count: 2,
      total_gpus: 10,
    },
  ],
  rentals: [
    {
      id: 'ord-1',
      order_number: 'ORD-5501',
      item_name: 'NVIDIA H100 SXM5',
      provider_name: 'Yotta NM1 Infrastructure',
      duration_minutes: 120,
      total_cost: 4200,
      currency: 'INR',
      status: 'running',
      created_at: '2026-12-17T08:00:00Z',
    },
  ],
  warnings: [],
}

const sampleLlmPayload = {
  ok: true,
  range: '24H',
  generated_at: '2026-12-17T10:00:00Z',
  data_source: 'live',
  kpis: {
    active_models: 3,
    catalog_models: 4,
    total_models: 4,
    total_requests: 12,
    raw_requests: 12,
    success_requests: 11,
    failed_requests: 1,
    success_rate_pct: 91.7,
    failure_rate_pct: 8.3,
    total_input_tokens: 18400,
    total_output_tokens: 6200,
    total_tokens: 24600,
    avg_latency_ms: 420,
    p95_latency_ms: 890,
    avg_throughput_tok_s: 145.6,
    total_llm_cost: 48.75,
  },
  telemetry_points: [
    {
      time: '09:00',
      timestamp: '2026-12-17T09:00:00Z',
      requests: 5,
      input_tokens: 8000,
      output_tokens: 2500,
      total_tokens: 10500,
      avg_latency_ms: 410,
      throughput_tok_s: 138.2,
      success_rate_pct: 100,
      cost: 19.25,
      utilization: 100,
      vram: 0,
      temperature: 0,
      power: 0,
      throughput: 138.2,
      load: 5,
      spend: 19.25,
      status: 'Optimal',
    },
    {
      time: '10:00',
      timestamp: '2026-12-17T10:00:00Z',
      requests: 7,
      input_tokens: 10400,
      output_tokens: 3700,
      total_tokens: 14100,
      avg_latency_ms: 430,
      throughput_tok_s: 152.0,
      success_rate_pct: 85.7,
      cost: 29.5,
      utilization: 85.7,
      vram: 0,
      temperature: 0,
      power: 0,
      throughput: 152.0,
      load: 7,
      spend: 29.5,
      status: 'Degraded',
    },
  ],
  providers: [
    {
      provider_id: 'nvidia',
      display_name: 'NVIDIA NIM',
      configured: true,
      requests: 8,
      success_count: 8,
      failed_count: 0,
      success_rate_pct: 100,
      avg_latency_ms: 390,
      p95_latency_ms: 610,
      throughput_tok_s: 162.4,
      input_tokens: 12400,
      output_tokens: 4600,
      total_cost: 36.5,
    },
    {
      provider_id: 'groq',
      display_name: 'Groq',
      configured: true,
      requests: 4,
      success_count: 3,
      failed_count: 1,
      success_rate_pct: 75,
      avg_latency_ms: 480,
      p95_latency_ms: 890,
      throughput_tok_s: 112.0,
      input_tokens: 6000,
      output_tokens: 1600,
      total_cost: 12.25,
    },
  ],
  models: [
    {
      id: 'nvidia/llama-3.1-8b',
      model: 'llama-3.1-8b',
      provider: 'nvidia',
      enabled: true,
      is_free: false,
      input_usd_per_1m: 0.05,
      output_usd_per_1m: 0.08,
      tags: ['fast'],
      requests: 8,
      success_rate_pct: 100,
      avg_latency_ms: 390,
      total_tokens: 17000,
      total_cost: 36.5,
    },
  ],
  recent_requests: [
    {
      id: 'req-1',
      model_name: 'nvidia/llama-3.1-8b',
      provider_name: 'nvidia',
      status: 'success',
      input_tokens: 1500,
      output_tokens: 600,
      latency_ms: 380,
      cost: 4.5,
      currency: 'INR',
      error_message: null,
      created_at: '2026-12-17T09:50:00Z',
    },
  ],
  warnings: [],
}

describe('Admin Console (GPU Admin Console & LLM Admin Console tabs)', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    }
    storeAdminSession('admin')
    mockFetch.mockReset()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.replaceChildren()
  })

  it('renders GPU Admin Console with real deployments, capacity, rentals/costs and strips mock hardware telemetry', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.startsWith('/api/admin/data/console/gpu')) {
        return jsonResponse(200, sampleGpuPayload)
      }
      if (url.startsWith('/api/v1/gpu/health')) {
        // Return one mock device (must be filtered!) and one real NVML device
        return jsonResponse(200, {
          items: [
            {
              gpu_id: 'mock-gpu-1',
              name: 'Fake Mock GPU',
              vendor: 'NVIDIA (Mock)',
              overall_status: 'healthy',
              health_score: 99,
              temperature_c: 99,
              gpu_utilization_pct: 99,
              memory_utilization_pct: 99,
              source: 'mock',
            },
            {
              gpu_id: 'nvml-0',
              name: 'NVIDIA H100 PCIe',
              vendor: 'NVIDIA',
              overall_status: 'healthy',
              health_score: 98,
              temperature_c: 58,
              gpu_utilization_pct: 72.5,
              memory_total_mb: 81920,
              memory_used_mb: 40960,
              memory_utilization_pct: 50,
              source: 'nvml',
            },
          ],
        })
      }
      return jsonResponse(200, { ok: true })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard']}>
          <Routes>
            <Route path="/dashboard" element={<DashboardOverview />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    // Two tabs exist and sidebar does NOT add GPU/LLM Console nav links
    const tabs = [...host.querySelectorAll('[role="tab"][class*="dash-console-tab"]')]
    expect(tabs.map((t) => t.textContent)).toEqual(['GPU Admin Console', 'LLM Admin Console'])
    expect(host.textContent).toContain('prod-h100-cluster')
    expect(host.textContent).toContain('8 / 10')
    expect(host.textContent).toContain('ORD-5501')
    expect(host.textContent).toContain('Yotta NM1 Infrastructure')
    expect(host.textContent).toContain('NVIDIA H100 PCIe')
    expect(host.textContent).toContain('58°C')
    expect(host.textContent).not.toContain('Fake Mock GPU')
  })

  it('shows Hardware telemetry unavailable/Unsupported instead of fabricated metrics when /api/v1/gpu/health only returns mock or fails', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.startsWith('/api/admin/data/console/gpu')) {
        return jsonResponse(200, sampleGpuPayload)
      }
      if (url.startsWith('/api/v1/gpu/health')) {
        return jsonResponse(503, { detail: 'No NVML driver detected' })
      }
      return jsonResponse(200, { ok: true })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard']}>
          <Routes>
            <Route path="/dashboard" element={<DashboardOverview />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    expect(host.textContent).toContain('Unsupported')
    expect(host.textContent).toContain('Hardware telemetry unavailable')
  })

  it('switches to LLM Admin Console, displays real inference metrics and gateway health, and handles API errors with Retry', async () => {
    let failLlmFirst = true
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.startsWith('/api/admin/data/console/gpu')) {
        return jsonResponse(200, sampleGpuPayload)
      }
      if (url.startsWith('/api/v1/gpu/health')) {
        return jsonResponse(200, { items: [] })
      }
      if (url.startsWith('/api/admin/data/console/llm')) {
        if (failLlmFirst) {
          failLlmFirst = false
          return jsonResponse(503, { error: 'LLM telemetry store temporarily unavailable' })
        }
        return jsonResponse(200, sampleLlmPayload)
      }
      if (url.startsWith('/api/v1/llm/health')) {
        return jsonResponse(200, {
          overall_status: 'healthy',
          total_providers: 1,
          healthy_count: 1,
          degraded_count: 0,
          unhealthy_count: 0,
          unknown_count: 0,
          providers: [
            {
              provider_id: 'nvidia',
              display_name: 'NVIDIA NIM',
              status: 'healthy',
              score: 100,
              latency_ms: 210,
              configured: true,
              enabled: true,
              check_results: [],
              errors: [],
            },
          ],
        })
      }
      return jsonResponse(200, { ok: true })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard']}>
          <Routes>
            <Route path="/dashboard" element={<DashboardOverview />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    const llmTab = [...host.querySelectorAll('[role="tab"]')].find((b) => b.textContent?.includes('LLM Admin Console')) as HTMLButtonElement
    await act(async () => {
      llmTab.click()
    })
    await flushUi()

    // First call failed -> shows honest error + Retry button
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('temporarily unavailable')
    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry') as HTMLButtonElement
    await act(async () => {
      retryBtn.click()
    })
    await flushUi()

    // Recovered with real LLM metrics
    expect(host.textContent).toContain('NVIDIA NIM')
    expect(host.textContent).toContain('nvidia/llama-3.1-8b')
    expect(host.textContent).toContain('145.6 tok/s')
    expect(host.textContent).toContain('91.7%')
    expect(host.textContent).toContain('420 ms')
    expect(host.textContent).toContain('890 ms')
  })

  it('does not hang in loading state if /api/v1/llm/health stalls and handles empty LLM telemetry cleanly', async () => {
    vi.useFakeTimers()
    try {
      mockFetch.mockImplementation((input, init) => {
        const url = String(input)
        if (url.startsWith('/api/admin/data/console/llm')) {
          return Promise.resolve(
            jsonResponse(200, {
              ok: true,
              range: '24H',
              generated_at: '2026-12-17T10:00:00Z',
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
              providers: [],
              models: [],
              recent_requests: [],
              warnings: [],
            }),
          )
        }
        if (url.startsWith('/api/v1/llm/health')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          })
        }
        return Promise.resolve(jsonResponse(200, { ok: true }))
      })

      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={['/dashboard?tab=llm']}>
            <Routes>
              <Route path="/dashboard" element={<DashboardOverview />} />
            </Routes>
          </MemoryRouter>,
        )
      })

      expect(host.textContent).toContain('Loading LLM gateway models')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2600)
      })

      expect(host.textContent).not.toContain('Loading LLM gateway models')
      expect(host.textContent).toContain('No LLM inference requests recorded in the last 24H')
      expect(host.textContent).toContain('No active LLM models configured in database or telemetry')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not show a 100% failed bar when requests are only pending', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input)
      if (url.startsWith('/api/admin/data/console/llm')) {
        return jsonResponse(200, {
          ...sampleLlmPayload,
          kpis: {
            ...sampleLlmPayload.kpis,
            total_requests: 2,
            raw_requests: 2,
            success_requests: 0,
            failed_requests: 0,
            success_rate_pct: 0,
            failure_rate_pct: 0,
          },
        })
      }
      if (url.startsWith('/api/v1/llm/health')) {
        return jsonResponse(200, { overall_status: 'unknown', providers: [] })
      }
      return jsonResponse(200, { ok: true })
    })

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard?tab=llm']}>
          <Routes>
            <Route path="/dashboard" element={<DashboardOverview />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()

    const outcomeBar = host.querySelector('[aria-label^="Success "]')
    expect(outcomeBar?.getAttribute('aria-label')).toBe('Success 0%, Failed 0%')
    expect(outcomeBar?.querySelector('.dash-cap-seg--danger')).toBeNull()
  })

  it('redirects customer role out of Admin Console to customer portal', async () => {
    storeAdminSession('customer')
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/dashboard']}>
          <Routes>
            <Route path="/dashboard" element={<DashboardOverview />} />
            <Route path={CUSTOMER_HOME_PATH} element={<div>Customer Home Redirected</div>} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await flushUi()
    expect(host.textContent).toContain('Customer Home Redirected')
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
