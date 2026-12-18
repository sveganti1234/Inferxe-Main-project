import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { InteractiveTelemetryGraph, type TelemetryPoint } from '../components/dashboard/InteractiveTelemetryGraph'

const point = (time: string, over: Partial<TelemetryPoint>): TelemetryPoint => ({
  time,
  timestamp: `2026-12-17T${time}:00Z`,
  utilization: null,
  vram: null,
  temperature: null,
  power: null,
  spend: null,
  status: 'Nominal',
  ...over,
})

let root: Root | null = null
let host: HTMLDivElement | null = null

async function renderGraph(data: TelemetryPoint[], defaultMetric: 'utilization' | 'spend') {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <InteractiveTelemetryGraph
        dataSource="live"
        data={{ '24H': data }}
        timeRange="24H"
        defaultMetric={defaultMetric}
        availableMetrics={['spend', 'utilization']}
        emptyMessage="no-samples-for-metric"
      />,
    )
  })
  return host
}

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

describe('InteractiveTelemetryGraph missing samples', () => {
  it('shows the empty state, not a 0% line, when no bucket has a sample for the metric', async () => {
    const el = await renderGraph([point('09:00', { spend: 120 }), point('10:00', { spend: 80 })], 'utilization')
    expect(el.textContent).toContain('no-samples-for-metric')
    expect(el.textContent).not.toContain('0.0%')
  })

  it('plots only buckets that have a value and labels missing readings n/a', async () => {
    const el = await renderGraph([point('09:00', { spend: 120 }), point('10:00', {})], 'spend')
    expect(el.textContent).not.toContain('no-samples-for-metric')
    expect(el.textContent).toContain('₹120/hr')
    expect(el.textContent).toContain('n/a')
  })
})
