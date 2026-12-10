import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Pricing from '../pages/Pricing'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)

const CATALOG_GPUS = [
  {
    id: 'l4',
    name: 'NVIDIA L4',
    architecture: 'Ada Lovelace',
    vram_gb: 24,
    memory_type: 'GDDR6',
    memory_bandwidth_gbps: 300,
    fp16_tflops: 242,
    form_factor: 'PCIe Gen4 1-Slot Low Profile',
    recommended_workloads: 'Cost-effective small LLM inference (7B-8B quantized)',
    list_rate_inr_hr: 60,
    benchmarks: [
      {
        model_id: 'qwen2.5-7b',
        serving_engine: 'vLLM',
        concurrency: 8,
        ttft_ms: 42,
        throughput_tokens_per_sec: 510,
        cost_per_1m_tokens_inr: 32.4,
      },
    ],
    offers: [
      {
        id: 'jarvislabs-ai:l4',
        provider_id: 'jarvislabs-ai',
        provider_name: 'JarvisLabs.ai',
        gpu_id: 'l4',
        gpu_count: 1,
        vram_gb: 24,
        vcpu: 32,
        system_ram_gb: 124,
        region: 'India (Noida)',
        sovereign_india_hosted: true,
        billing_unit: 'Per-minute',
        on_demand_hourly_inr: 36.74,
        spot_hourly_inr: 18.37,
        storage_inr_per_gb_month: 8.35,
        price_source: 'JarvisLabs Live Rate Card',
      },
      {
        id: 'e2e-networks:l4',
        provider_id: 'e2e-networks',
        provider_name: 'E2E Networks',
        gpu_id: 'l4',
        gpu_count: 1,
        vram_gb: 24,
        vcpu: 16,
        system_ram_gb: 64,
        region: 'India (Noida / Delhi-NCR)',
        sovereign_india_hosted: true,
        billing_unit: 'Per-hour',
        on_demand_hourly_inr: 54,
        spot_hourly_inr: 29,
        storage_inr_per_gb_month: 6.65,
        price_source: 'E2E Public Catalog',
      },
    ],
  },
  {
    id: 'h100',
    name: 'NVIDIA H100 SXM',
    architecture: 'Hopper',
    vram_gb: 80,
    memory_type: 'HBM3',
    memory_bandwidth_gbps: 3350,
    fp16_tflops: 1979,
    form_factor: 'SXM5',
    recommended_workloads: 'Frontier LLM inference (70B+) and high concurrency',
    list_rate_inr_hr: 275,
    benchmarks: [],
    offers: [
      {
        id: 'e2e-networks:h100',
        provider_id: 'e2e-networks',
        provider_name: 'E2E Networks',
        gpu_id: 'h100',
        gpu_count: 1,
        vram_gb: 80,
        vcpu: 32,
        system_ram_gb: 256,
        region: 'India (Noida / Delhi-NCR)',
        sovereign_india_hosted: true,
        billing_unit: 'Per-hour',
        on_demand_hourly_inr: 267,
        spot_hourly_inr: 158,
        storage_inr_per_gb_month: 6.65,
        price_source: 'E2E Public Catalog',
      },
    ],
  },
]

const LIVE_OFFERINGS = [
  {
    gpu_id: 'rtx-4090-mock',
    name: 'NVIDIA Mock Exclusive 4090',
    provider_id: 'mock',
    vram_gb: 24,
    memory_bandwidth_gbps: 1008,
    architecture: 'Ada Lovelace',
    tensor_tflops_fp16: 330,
    tensor_tflops_fp8: 660,
    hourly_price_inr: 65,
    hourly_price_usd: 0.75,
    pricing_type: 'on_demand',
    region: 'mock-region-1',
    available_quantity: 32,
    is_available: true,
    supports_notebooks: true,
  },
  {
    gpu_id: 'l4',
    name: 'NVIDIA L4 Tensor Core',
    provider_id: 'jarvislabs',
    vram_gb: 24,
    memory_bandwidth_gbps: 300,
    architecture: 'Ada Lovelace',
    tensor_tflops_fp16: 242,
    tensor_tflops_fp8: 485,
    hourly_price_inr: 41,
    hourly_price_usd: 0.44,
    pricing_type: 'on_demand',
    region: 'in-south-1',
    available_quantity: 10,
    is_available: true,
    supports_notebooks: false,
  },
  {
    gpu_id: 'a100-80gb',
    name: 'NVIDIA A100 PCIe 80GB',
    provider_id: 'jarvislabs',
    vram_gb: 80,
    memory_bandwidth_gbps: 2039,
    architecture: 'Ampere',
    tensor_tflops_fp16: 312,
    tensor_tflops_fp8: 624,
    hourly_price_inr: 235,
    hourly_price_usd: 2.49,
    pricing_type: 'on_demand',
    region: 'in-south-1',
    available_quantity: 0,
    is_available: false,
    supports_notebooks: false,
  },
]

let root: Root | null = null
let host: HTMLDivElement

function b64url(obj: object) {
  return btoa(JSON.stringify(obj)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

function storeCustomerSession() {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const token = [
    b64url({ alg: 'RS256' }),
    b64url({
      sub: 'cust-1',
      token_use: 'id',
      iss: 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TestPool01',
      aud: 'testappclient0000000000000',
      exp,
    }),
    'sig',
  ].join('.')
  localStorage.setItem(
    'inferxe_auth_session',
    JSON.stringify({
      token,
      expiresAt: exp * 1000,
      user: {
        id: 'cust-1',
        fullName: 'Test Customer',
        email: 'cust@example.test',
        username: 'cust',
        role: 'customer',
      },
    }),
  )
}

async function flushUi(ticks = 5) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

async function renderPricing() {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={['/pricing']}>
        <Routes>
          <Route path="/pricing" element={<Pricing />} />
          <Route path="/login" element={<div data-testid="login-route">Sign in route</div>} />
          <Route path="/dashboard/app/deployments" element={<div data-testid="deploy-route">Deploy route</div>} />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flushUi()
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  mockFetch.mockReset()
  mockFetch.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]
    if (path.endsWith('/api/v1/gpus')) {
      return jsonResponse(200, { success: true, count: CATALOG_GPUS.length, gpus: CATALOG_GPUS })
    }
    if (path.endsWith('/api/v1/gpu/offerings')) {
      return jsonResponse(200, { success: true, count: LIVE_OFFERINGS.length, offerings: LIVE_OFFERINGS })
    }
    return jsonResponse(404, { detail: 'Not mocked' })
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('Pricing page redesign', () => {
  it('renders the compact hero and live GPU catalog table without legacy sections', async () => {
    await renderPricing()

    expect(host.textContent).toContain('GPU PRICING')
    expect(host.textContent).toContain('Find Your GPU. Know Your Price.')
    expect(host.textContent).toContain('Explore high-performance GPUs, compare provider rates, and find the right compute for your AI workloads — all in one marketplace.')
    expect(host.textContent).toContain('Launch a GPU')
    expect(host.querySelector('a[href="#rates"]')?.textContent).toBe('See live rates')

    // Legacy sections removed
    expect(host.textContent).not.toContain('Estimate a month of GPU time')
    expect(host.textContent).not.toContain('Effective cost per 1M tokens')
    expect(host.textContent).not.toContain('Questions about pricing')

    // Table headers
    const headers = [...host.querySelectorAll('thead th')].map((th) => th.textContent?.trim())
    expect(headers).toEqual(['GPU', 'VRAM', 'Region', 'Availability', 'Price / GPU', 'Action'])

    // Mock provider is excluded; 4 real rows remain (JarvisLabs L4, E2E L4, E2E H100, JarvisLabs A100 80GB = 4 rows)
    const rows = host.querySelectorAll('tbody tr.prx-row')
    expect(rows.length).toBe(4)
    expect(host.textContent).not.toContain('NVIDIA Mock Exclusive 4090')
    expect(host.textContent).not.toContain('mock-region-1')
    expect(host.textContent).toContain('3 GPU configurations available')
    expect(host.textContent).toContain('Available (10)')
    expect(host.textContent).toContain('Rate card')
    expect(host.textContent).toContain('Unavailable')
  })

  it('searches by GPU model and sorts by hourly price via table header', async () => {
    await renderPricing()

    // Default sort is price ascending: ₹41.00 (JarvisLabs L4 live override), ₹54.00 (E2E L4), ₹235.00 (JarvisLabs A100), ₹267.00 (E2E H100)
    const firstOrder = [...host.querySelectorAll('tbody tr.prx-row .prx-price')].map((el) => el.textContent)
    expect(firstOrder).toEqual(['₹41.00/hr', '₹54.00/hr', '₹235.00/hr', '₹267.00/hr'])

    // Sort high to low via Price / GPU header button
    const sortHeaderBtn = host.querySelector('button.prx-sort-header') as HTMLButtonElement
    await act(async () => {
      sortHeaderBtn.click()
    })
    const descOrder = [...host.querySelectorAll('tbody tr.prx-row .prx-price')].map((el) => el.textContent)
    expect(descOrder).toEqual(['₹267.00/hr', '₹235.00/hr', '₹54.00/hr', '₹41.00/hr'])

    // Search by GPU model
    const searchInput = host.querySelector('input[aria-label="Search GPUs by model name"]') as HTMLInputElement
    await act(async () => {
      setInputValue(searchInput, 'H100')
    })
    expect(host.querySelectorAll('tbody tr.prx-row').length).toBe(1)
    expect(host.textContent).toContain('NVIDIA H100 SXM')

    // No match state + Clear search
    await act(async () => {
      setInputValue(searchInput, 'NonExistentGpu999')
    })
    expect(host.textContent).toContain('No matching GPU configurations')

    const clearBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Clear search'))!
    await act(async () => {
      clearBtn.click()
    })
    expect(host.querySelectorAll('tbody tr.prx-row').length).toBe(4)
  })

  it('expands a GPU row to show real hardware specifications and benchmarks', async () => {
    await renderPricing()

    const l4Row = [...host.querySelectorAll('tbody tr.prx-row')].find((tr) =>
      Boolean(tr.querySelector('button[aria-label="Deploy NVIDIA L4 on JarvisLabs.ai"]')),
    ) as HTMLTableRowElement
    expect(l4Row).toBeTruthy()

    await act(async () => {
      l4Row.click()
    })

    const detail = host.querySelector('tr.prx-detail-row')
    expect(detail).toBeTruthy()
    expect(detail?.textContent).toContain('JarvisLabs.ai')
    expect(detail?.textContent).toContain('Hardware Specifications')
    expect(detail?.textContent).toContain('300 GB/s')
    expect(detail?.textContent).toContain('485 TFLOPS')
    expect(detail?.textContent).toContain('qwen2.5-7b')
    expect(detail?.textContent).toContain('510 tok/s')
  })

  it('routes guests to /login and signed-in customers to /dashboard/app/deployments on Deploy click', async () => {
    await renderPricing()

    const unavailableBtn = host.querySelector(
      'button[aria-label="Deploy NVIDIA A100 PCIe 80GB on JarvisLabs.ai"]',
    ) as HTMLButtonElement
    expect(unavailableBtn.disabled).toBe(true)

    const guestDeployBtn = host.querySelector(
      'button[aria-label="Deploy NVIDIA L4 on JarvisLabs.ai"]',
    ) as HTMLButtonElement
    await act(async () => {
      guestDeployBtn.click()
    })
    expect(host.querySelector('[data-testid="login-route"]')).toBeTruthy()

    // Re-render with authenticated customer session
    if (root) act(() => root!.unmount())
    host.remove()
    storeCustomerSession()
    await renderPricing()

    const customerDeployBtn = host.querySelector(
      'button[aria-label="Deploy NVIDIA L4 on JarvisLabs.ai"]',
    ) as HTMLButtonElement
    await act(async () => {
      customerDeployBtn.click()
    })
    expect(host.querySelector('[data-testid="deploy-route"]')).toBeTruthy()
  })

  it('handles empty backend data and API errors gracefully with retry', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Backend offline' }))
    await renderPricing()

    expect(host.textContent).toContain('Unable to load live GPU pricing')

    mockFetch.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]
      if (path.endsWith('/api/v1/gpus')) return jsonResponse(200, { success: true, count: 0, gpus: [] })
      if (path.endsWith('/api/v1/gpu/offerings')) return jsonResponse(200, { success: true, count: 0, offerings: [] })
      return jsonResponse(404, {})
    })

    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Try again'))!
    await act(async () => {
      retryBtn.click()
    })
    await flushUi()

    expect(host.textContent).toContain('No GPU configurations listed')
  })
})
