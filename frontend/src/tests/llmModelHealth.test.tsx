/** Model-level LLM health (migration 049): API client and the dashboard's Model Health tab. Mocked fetch only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LlmModelHealthPanel } from '../components/dashboard/LlmModelHealthPanel'
import { fetchLlmModelHealth, fetchLlmModelHealthHistory, runLlmHealthCheck } from '../lib/llmHealthApi'
import { jsonResponse } from './customer/fixtures'

const record = (over: Record<string, unknown> = {}) => ({
  id: 'r1', provider_id: 'mock', model_id: 'mock-llm-7b', display_name: 'Mock 7B', status: 'healthy', score: 100,
  latency_ms: 2.4, configured: true, enabled: true, errors: [], checked_at: '2026-12-23T10:00:00Z',
  check_results: [{ check_name: 'availability', status: 'passed', message: 'Model is listed and enabled.' }], ...over,
})

type Call = { url: string; method: string; body: unknown }
let calls: Call[] = []
let root: Root
let host: HTMLDivElement

function stubFetch(handler: (url: string, method: string) => Response) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method || 'GET').toUpperCase()
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null })
    return handler(url, method)
  }))
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

beforeEach(() => {
  calls = []
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('llmHealthApi model endpoints', () => {
  it('calls GET /models, GET /models/history with filters, and POST /check?include_models=true', async () => {
    stubFetch((url) => {
      if (url.includes('/check')) {
        return jsonResponse(200, {
          overall_status: 'healthy', total_providers: 1, healthy_count: 1, degraded_count: 0, unhealthy_count: 0,
          unknown_count: 0, providers: [], models: [record()], checked_at: '2026-12-23T10:00:00Z', persisted: true,
        })
      }
      if (url.includes('/models/history')) return jsonResponse(200, { total_returned: 1, limit: 5, offset: 0, items: [record()] })
      return jsonResponse(200, { total_models: 1, items: [record()] })
    })
    expect((await fetchLlmModelHealth('mock')).items[0].model_id).toBe('mock-llm-7b')
    expect((await fetchLlmModelHealthHistory({ provider_id: 'mock', model_id: 'a/b', limit: 5 })).total_returned).toBe(1)
    const report = await runLlmHealthCheck({ include_models: true })
    expect(report.models[0].provider_id).toBe('mock')
    expect(calls.map((c) => [c.method, c.url.replace(/^.*\/api\/v1\/llm\/health/, '')])).toEqual([
      ['GET', '/models?provider_id=mock'],
      ['GET', '/models/history?provider_id=mock&model_id=a%2Fb&limit=5'],
      ['POST', '/check?include_models=true'],
    ])
  })

  it('a plain check keeps the existing POST /check request', async () => {
    stubFetch(() => jsonResponse(200, { overall_status: 'unknown', providers: [], models: [] }))
    await runLlmHealthCheck()
    expect(calls[0].url.endsWith('/api/v1/llm/health/check')).toBe(true)
    expect(calls[0].body).toEqual({ include_disabled: false, include_unconfigured: true, persist_history: true })
  })
})

describe('LlmModelHealthPanel', () => {
  it('shows model, provider, status, score and latency, runs a model check and shows history', async () => {
    let latest = [record(), record({ id: 'r2', model_id: 'mock-llm-70b', display_name: 'Mock 70B', status: 'unhealthy', score: 50, latency_ms: null, errors: ['availability: Model not listed by provider.'] })]
    stubFetch((url, method) => {
      if (method === 'POST') {
        latest = [record({ checked_at: '2026-12-23T11:00:00Z' })]
        return jsonResponse(200, { overall_status: 'healthy', providers: [], models: latest, persisted: true })
      }
      if (url.includes('/models/history')) {
        return jsonResponse(200, { total_returned: 2, limit: 20, offset: 0, items: [record(), record({ id: 'r0', status: 'degraded', score: 80 })] })
      }
      return jsonResponse(200, { total_models: latest.length, items: latest })
    })
    await act(async () => root.render(<LlmModelHealthPanel />))
    await flushUi()

    const row7b = host.querySelector('[data-testid="model-row-mock/mock-llm-7b"]')!
    expect(row7b.textContent).toContain('Mock 7B')
    expect(row7b.textContent).toContain('mock')
    expect(row7b.textContent).toContain('Healthy')
    expect(row7b.textContent).toContain('100')
    expect(row7b.textContent).toContain('2 ms')
    expect(host.querySelector('[data-testid="model-row-mock/mock-llm-70b"]')!.textContent).toContain('Unhealthy')

    const historyButton = [...row7b.querySelectorAll('button')].find((b) => b.textContent === 'History')!
    await act(async () => historyButton.click())
    await flushUi(3)
    expect(host.querySelector('[aria-label="History of mock-llm-7b"]')!.textContent).toContain('Degraded')

    const check = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Check models')!
    await act(async () => check.click())
    await flushUi()
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/check?include_models=true'))).toBe(true)
    expect(host.querySelector('[role="status"]')!.textContent).toContain('1 model(s) checked')
    expect(host.querySelector('[data-testid="model-row-mock/mock-llm-70b"]')).toBeNull()
  })

  it('reports a load failure instead of showing an empty table', async () => {
    stubFetch(() => jsonResponse(403, { detail: 'Admin session required.' }))
    await act(async () => root.render(<LlmModelHealthPanel />))
    await flushUi()
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('403')
    expect(host.querySelector('[aria-label="Model health"]')).toBeNull()
  })

  it('shows an empty state when no model has been checked yet', async () => {
    stubFetch(() => jsonResponse(200, { total_models: 0, items: [] }))
    await act(async () => root.render(<LlmModelHealthPanel />))
    await flushUi()
    expect(host.textContent).toContain('No model health has been recorded yet')
  })
})
