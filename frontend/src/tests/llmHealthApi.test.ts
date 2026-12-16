import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchLlmHealthHistory,
  fetchLlmHealthSummary,
  fetchLlmProviderHealth,
  runLlmHealthCheck,
} from '../lib/llmHealthApi'

describe('llmHealthApi', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('fetches latest LLM health summary', async () => {
    const payload = {
      overall_status: 'healthy',
      total_providers: 1,
      healthy_count: 1,
      degraded_count: 0,
      unhealthy_count: 0,
      unknown_count: 0,
      providers: [
        {
          provider_id: 'mock',
          display_name: 'Mock LLM Provider',
          status: 'healthy',
          score: 100,
          latency_ms: 1.0,
          configured: true,
          enabled: true,
          check_results: [],
          errors: [],
        },
      ],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 })),
    )

    const res = await fetchLlmHealthSummary()
    expect(res.overall_status).toBe('healthy')
    expect(res.providers).toHaveLength(1)
  })

  it('runs on-demand health check and fetches history', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            overall_status: 'healthy',
            total_providers: 1,
            healthy_count: 1,
            degraded_count: 0,
            unhealthy_count: 0,
            unknown_count: 0,
            providers: [],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ total_returned: 0, limit: 50, offset: 0, items: [] }),
          { status: 200 },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)

    const checkRes = await runLlmHealthCheck({ persist_history: true })
    expect(checkRes.healthy_count).toBe(1)

    const histRes = await fetchLlmHealthHistory({ provider_id: 'mock', limit: 50, offset: 0 })
    expect(histRes.total_returned).toBe(0)
  })

  it('propagates 401/403/500 errors cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Admin required' }), { status: 403 })),
    )
    await expect(fetchLlmProviderHealth('mock')).rejects.toThrow(/403/)
  })
})
