import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  fetchFleetHealth,
  fetchGpuHealthReport,
  checkGpuReadiness,
  fetchHealthAuditHistory,
  matchHealthItemForListing,
} from '../lib/gpuHealthApi'

const mockFetch = vi.mocked(globalThis.fetch)

describe('gpuHealthApi real-first with mock fallback', () => {
  beforeEach(() => {
    mockFetch.mockReset()
  })

  it('uses live backend telemetry when a real GPU provider is present', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          total_gpus: 1,
          healthy_count: 1,
          warning_count: 0,
          critical_count: 0,
          unavailable_count: 0,
          items: [
            {
              gpu_id: 'nvidia-gpu-0',
              overall_status: 'healthy',
              health_score: 100.0,
              is_deployment_ready: true,
              source: 'hardware',
              device_info: {
                gpu_id: 'nvidia-gpu-0',
                model: 'NVIDIA H100 PCIe',
                vendor: 'NVIDIA',
                total_vram_bytes: 80 * 1024 * 1024 * 1024,
              },
              metrics: {
                temperature_celsius: 46.5,
                vram_used_bytes: 8 * 1024 * 1024 * 1024,
                usage_pct: 10.0,
                gpu_utilization_pct: 22.0,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const fleet = await fetchFleetHealth()
    expect(fleet.total_gpus).toBe(1)
    expect(fleet.gpus[0].gpu_id).toBe('nvidia-gpu-0')
    expect(fleet.gpus[0].source).toBe('hardware')
    expect(fleet.gpus[0].temperature_c).toBe(46.5)
    expect(fleet.gpus[0].memory_total_mb).toBe(81920)
  })

  it('falls back to clearly labeled mock fleet when backend returns 0 GPUs or is offline', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Connection refused'))

    const fleet = await fetchFleetHealth()
    expect(fleet.total_gpus).toBeGreaterThanOrEqual(4)
    expect(fleet.gpus.every((g) => g.source === 'mock')).toBe(true)
  })

  it('falls back to realistic mock readiness & audit history when backend is unavailable', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const readiness = await checkGpuReadiness('mock-gpu-2', { min_vram_mb: 24 * 1024 })
    expect(readiness.is_ready).toBe(false)
    expect(readiness.evaluated_metrics.source).toBe('mock')

    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const report = await fetchGpuHealthReport('mock-gpu-2')
    expect(report.source).toBe('mock')
    expect(report.status).toBe('warning')

    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const hist = await fetchHealthAuditHistory({ status: 'warning' })
    expect(hist.records.length).toBeGreaterThan(0)
    expect(hist.records.every((r) => r.source === 'mock' && r.health_status === 'warning')).toBe(true)
  })

  it('forwards min_compute_capability and distinguishes hardware vs mock readiness', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          gpu_id: 'nvidia-gpu-0',
          is_ready: true,
          is_mock: false,
          source: 'hardware',
          overall_status: 'healthy',
          availability_status: 'available',
          reasons: ['All deployment requirements satisfied.'],
          missing_requirements: [],
          current_vram_available_bytes: 76 * 1024 * 1024 * 1024,
          current_temp_celsius: 40.0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const liveRes = await checkGpuReadiness('nvidia-gpu-0', {
      min_vram_mb: 16 * 1024,
      min_compute_cap: '8.9',
    })
    expect(liveRes.is_ready).toBe(true)
    expect(liveRes.is_mock).toBe(false)
    expect(liveRes.source).toBe('hardware')
    const sentBody = JSON.parse(String(mockFetch.mock.calls[0]?.[1]?.body || '{}'))
    expect(sentBody.min_compute_capability).toBe('8.9')
  })

  it('rejects busy/unhealthy/low-SM mock GPUs and unknown UUIDs when backend is offline', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const busyMock = await checkGpuReadiness('sample-gpu-103', { min_vram_mb: 4 * 1024 })
    expect(busyMock.is_ready).toBe(false)
    expect(busyMock.is_mock).toBe(true)
    expect(busyMock.reasons.some((r) => r.includes('Mock Readiness'))).toBe(true)

    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const lowCap = await checkGpuReadiness('sample-gpu-101', {
      min_vram_mb: 8 * 1024,
      min_compute_cap: '9.0',
    })
    expect(lowCap.is_ready).toBe(false)
    expect(lowCap.is_mock).toBe(true)
    expect(lowCap.evaluated_metrics.missing_requirements).toContain('compute_capability')

    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const unknownOffline = await checkGpuReadiness('550e8400-e29b-41d4-a716-446655440000', {
      min_vram_mb: 8 * 1024,
    })
    expect(unknownOffline.is_ready).toBe(false)
    expect(unknownOffline.evaluated_metrics.missing_requirements).toContain('device_telemetry')
  })

  it('matches marketplace GPUs strictly without substring collisions or false fallbacks', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Offline'))
    const fleet = await fetchFleetHealth()

    const l4Match = matchHealthItemForListing(
      { id: 'db-l4-uuid', gpu_model: 'NVIDIA L4', provider_id: 'prov-eu-green' },
      fleet.gpus,
    )
    expect(l4Match?.gpu_id).toBe('sample-gpu-102')
    expect(l4Match?.name).toBe('NVIDIA L4')

    const l40sMatch = matchHealthItemForListing(
      { id: 'db-l40s-uuid', gpu_model: 'NVIDIA L40S', provider_id: 'prov-neocloud-us' },
      fleet.gpus,
    )
    expect(l40sMatch?.gpu_id).toBe('sample-gpu-101')

    const unknownUuid = matchHealthItemForListing(
      { id: '99999999-aaaa-bbbb-cccc-111111111111', gpu_model: 'AMD MI300X', provider_id: 'prov-unknown' },
      fleet.gpus,
    )
    expect(unknownUuid).toBeUndefined()
  })

  it('surfaces backend DB errors in audit history instead of hiding them behind mock data', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          gpu_id: null,
          total: 0,
          limit: 50,
          offset: 0,
          history: [],
          persisted_backend: 'supabase',
          error: 'Supabase history query failed (HTTP 500)',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const hist = await fetchHealthAuditHistory()
    expect(hist.persisted_backend).toBe('supabase')
    expect(hist.error).toContain('HTTP 500')
    expect(hist.records).toEqual([])
  })

  it('returns honest unavailable report on HTTP 404 instead of masking with mock telemetry', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "GPU with ID 'unknown-db-uuid' not found." }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    const report = await fetchGpuHealthReport('unknown-db-uuid')
    expect(report.status).toBe('unavailable')
    expect(report.score).toBeNull()
    expect(report.source).toBe('hardware')
    expect(report.checks[0].message).toContain('not found')
  })
})
