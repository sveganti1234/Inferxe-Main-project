import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LlmPricing from '../pages/LlmPricing'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)

const LLM_PRICING_MODELS = [
  {
    id: 'groq/openai/gpt-oss-20b',
    model: 'openai/gpt-oss-20b',
    provider: 'groq',
    enabled: true,
    free: false,
    priced: true,
    tags: ['reasoning', 'fast'],
    input_inr_per_1m: 18.093525,
    output_inr_per_1m: 38.3157,
  },
  {
    id: 'openrouter/meta-llama/llama-3.1-8b-instruct',
    model: 'meta-llama/llama-3.1-8b-instruct',
    provider: 'openrouter',
    enabled: true,
    free: false,
    priced: true,
    tags: ['fast'],
    input_inr_per_1m: 5.321625,
    output_inr_per_1m: 8.5146,
  },
  {
    id: 'openrouter/recursive/flint-v1.1:free',
    model: 'recursive/flint-v1.1:free',
    provider: 'openrouter',
    enabled: true,
    free: true,
    priced: true,
    tags: ['code', 'reasoning'],
    input_inr_per_1m: 0,
    output_inr_per_1m: 0,
  },
  {
    id: 'gemini/gemini-3.5-flash',
    model: 'gemini-3.5-flash',
    provider: 'gemini',
    enabled: false,
    free: false,
    priced: true,
    tags: ['vision', 'reasoning'],
    input_inr_per_1m: 159.64875,
    output_inr_per_1m: 957.8925,
  },
  {
    id: 'nvidia/nemotron-3.5-bolt-e4b',
    model: 'nvidia/nemotron-3.5-bolt-e4b',
    provider: 'nvidia',
    enabled: false,
    free: false,
    priced: false,
    tags: [],
    input_inr_per_1m: null,
    output_inr_per_1m: null,
  },
]

let root: Root | null = null
let host: HTMLDivElement

async function flushUi(ticks = 5) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

function LoginRouteProbe() {
  const location = useLocation()
  return (
    <div data-testid="login-route">
      {location.pathname}
      {location.search}
    </div>
  )
}

async function renderLlmPricing() {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={['/llm-pricing']}>
        <Routes>
          <Route path="/llm-pricing" element={<LlmPricing />} />
          <Route path="/login" element={<LoginRouteProbe />} />
          <Route path="/llm" element={<div data-testid="llm-portal-route">LLM portal</div>} />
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

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
  setter.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  mockFetch.mockReset()
  mockFetch.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]
    if (path.endsWith('/api/v1/llm/pricing')) {
      return jsonResponse(200, {
        success: true,
        currency: 'INR',
        unit: 'per_1m_tokens',
        count: LLM_PRICING_MODELS.length,
        models: LLM_PRICING_MODELS,
      })
    }
    return jsonResponse(404, { detail: 'Not mocked' })
  })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('LLM Pricing page', () => {
  it('renders heading, controls, table headers, and actual INR pricing including unpriced and free models', async () => {
    await renderLlmPricing()

    expect(host.querySelector('h1')?.textContent?.trim()).toBe('Find Your Model. Know Your Price.')
    expect(host.textContent).toContain('Explore available AI models, compare input and output token rates, and choose the right model for your workload.')
    expect(host.textContent).toContain('Launch Model')
    expect(host.querySelector('a[href="#rates"]')?.textContent).toBe('See model rates')
    expect(host.textContent).toContain('1M Input Tokens')
    expect(host.textContent).toContain('1M Output Tokens')
    expect(host.textContent).toContain('4 priced models · 5 total')

    const headers = [...host.querySelectorAll('thead th')].map((th) => th.textContent?.trim())
    expect(headers).toEqual(['Model Name', 'Description', 'Provider', 'Price / 1M Input'])

    // 5 rows total, unpriced NVIDIA model sorted last and clearly labeled Unavailable (never ₹0.00)
    const rows = [...host.querySelectorAll('tbody tr.lpr-row')]
    expect(rows.length).toBe(5)
    expect(rows[0].textContent).toContain('flint-v1.1:free')
    expect(rows[0].textContent).toContain('Free')
    expect(rows[0].textContent).toContain('₹0.00')

    expect(rows[1].textContent).toContain('Llama 3.1 8B Instruct')
    expect(rows[1].textContent).toContain('₹5.32')
    expect(rows[1].textContent).toContain('Output: ₹8.51/1M')

    expect(rows[4].textContent).toContain('nemotron-3.5-bolt-e4b')
    expect(rows[4].textContent).toContain('Unavailable')
    expect(rows[4].textContent).not.toContain('₹0.00')

    // Launch Model redirects to the existing LLM Portal sign-in route
    const launchBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Launch Model'),
    ) as HTMLButtonElement
    await act(async () => {
      launchBtn.click()
    })
    expect(host.querySelector('[data-testid="login-route"]')?.textContent).toBe('/login?next=%2Fllm')
  })

  it('switches displayed prices and sorting between 1M Input Tokens and 1M Output Tokens', async () => {
    await renderLlmPricing()

    const outputTab = [...host.querySelectorAll('button[role="tab"]')].find(
      (b) => b.textContent?.trim() === '1M Output Tokens',
    ) as HTMLButtonElement
    expect(outputTab.getAttribute('aria-selected')).toBe('false')

    await act(async () => {
      outputTab.click()
    })

    expect(outputTab.getAttribute('aria-selected')).toBe('true')
    const headers = [...host.querySelectorAll('thead th')].map((th) => th.textContent?.trim())
    expect(headers[3]).toBe('Price / 1M Output')

    const rows = [...host.querySelectorAll('tbody tr.lpr-row')]
    expect(rows[1].textContent).toContain('₹8.51')
    expect(rows[1].textContent).toContain('Input: ₹5.32/1M')
    expect(rows[3].textContent).toContain('₹957.89')
    expect(rows[3].textContent).toContain('Input: ₹159.65/1M')

    // Sort highest first via table header
    const sortBtn = host.querySelector('button.prx-sort-header') as HTMLButtonElement
    await act(async () => {
      sortBtn.click()
    })
    const descRows = [...host.querySelectorAll('tbody tr.lpr-row')]
    expect(descRows[0].textContent).toContain('gemini-3.5-flash')
    expect(descRows[0].textContent).toContain('₹957.89')
    // Unpriced model still remains last
    expect(descRows[4].textContent).toContain('nemotron-3.5-bolt-e4b')
    expect(descRows[4].textContent).toContain('Unavailable')
  })

  it('filters by provider and search query, and clears filters cleanly', async () => {
    await renderLlmPricing()

    const providerSelect = host.querySelector('select[aria-label="Filter by provider"]') as HTMLSelectElement
    await act(async () => {
      setSelectValue(providerSelect, 'groq')
    })
    expect(host.querySelectorAll('tbody tr.lpr-row').length).toBe(1)
    expect(host.textContent).toContain('gpt-oss-20b')

    const searchInput = host.querySelector('input[aria-label="Search LLM models"]') as HTMLInputElement
    await act(async () => {
      setInputValue(searchInput, 'NoSuchModel999')
    })
    expect(host.textContent).toContain('No matching models')

    const clearBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Clear filters'))!
    await act(async () => {
      clearBtn.click()
    })
    expect(host.querySelectorAll('tbody tr.lpr-row').length).toBe(5)
  })

  it('expands a row to display separate input and output pricing details', async () => {
    await renderLlmPricing()

    const llamaRow = [...host.querySelectorAll('tbody tr.lpr-row')].find((tr) =>
      tr.textContent?.includes('Llama 3.1 8B Instruct'),
    ) as HTMLTableRowElement
    expect(llamaRow).toBeTruthy()

    await act(async () => {
      llamaRow.click()
    })

    const detail = host.querySelector('tr.prx-detail-row')
    expect(detail).toBeTruthy()
    expect(detail?.textContent).toContain('Input Tokens (1M)')
    expect(detail?.textContent).toContain('₹5.32')
    expect(detail?.textContent).toContain('Output Tokens (1M)')
    expect(detail?.textContent).toContain('₹8.51')
    expect(detail?.textContent).toContain('openrouter/meta-llama/llama-3.1-8b-instruct')
  })

  it('handles API errors gracefully with retry and empty state', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(503, { detail: 'Pricing service offline' }))
    await renderLlmPricing()

    expect(host.textContent).toContain('Unable to load live LLM pricing')
    expect(host.textContent).toContain('Pricing service offline')

    mockFetch.mockImplementation(async () =>
      jsonResponse(200, { success: true, currency: 'INR', unit: 'per_1m_tokens', count: 0, models: [] }),
    )
    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Try again'))!
    await act(async () => {
      retryBtn.click()
    })
    await flushUi()

    expect(host.textContent).toContain('No LLM models listed')
  })
})
