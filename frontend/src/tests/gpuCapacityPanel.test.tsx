/**
 * Capacity tab (GpuCapacityPanel) against /api/v1/gpu/offerings and /api/admin/capacity-overrides (migration 048):
 * offer-key mapping, create vs versioned update, 409 refresh, history, and view-only admins.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { GpuCapacityPanel } from '../components/dashboard/GpuCapacityPanel'
import { buildCapacityRows, type CapacityOverride } from '../lib/capacityOverridesApi'
import { jsonResponse } from './customer/fixtures'

const mockFetch = vi.mocked(globalThis.fetch)
const OV = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const offering = (over: Record<string, unknown> = {}) => ({
  provider_id: 'mock', provider_name: 'Mock Cloud', gpu_id: 'h100-sxm5', gpu_model: 'H100 SXM5', region: 'us-east',
  pricing_type: 'on_demand', available_quantity: 4, is_available: true, ...over,
})
const override = (over: Partial<CapacityOverride> = {}): CapacityOverride => ({
  id: OV, provider_id: 'mock', gpu_id: 'h100-sxm5', region: 'us-east', status: 'paused', reason: 'rack swap',
  updated_by: 'admin-1', version: 2, created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-21T10:00:00Z', ...over,
})

type Call = { url: string; method: string; body: Record<string, unknown> | null }
let calls: Call[] = []
let root: Root
let host: HTMLDivElement
let overrides: CapacityOverride[] = []
let writeResponse: ((call: Call) => Response) | null = null

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

function signIn(role: 'admin' | 'superadmin') {
  localStorage.setItem('inferxe_auth_session', JSON.stringify({
    token: 'admin-cookie-session',
    expiresAt: Date.now() + 3_600_000,
    user: { id: 'admin-1', fullName: 'Inferxe Admin', email: 'admin@inferxe.com', username: 'admin', role },
  }))
}

function mockApi(offerings: unknown[] = [offering(), offering({ gpu_id: 'h100-sxm5-spot', pricing_type: 'spot' })]) {
  mockFetch.mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url
    const method = (init?.method || 'GET').toUpperCase()
    const call = { url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null }
    calls.push(call)
    if (url.endsWith('/api/v1/gpu/offerings')) return jsonResponse(200, { success: true, offerings })
    if (url === '/api/admin/capacity-overrides' && method === 'GET') return jsonResponse(200, { ok: true, overrides })
    if (url === `/api/admin/capacity-overrides/${OV}` && method === 'GET') {
      return jsonResponse(200, {
        ok: true,
        override: overrides[0],
        history: [{
          id: 'h1', override_id: OV, action: 'update', previous_status: 'maintenance', new_status: 'paused',
          old_version: 1, new_version: 2, reason: 'rack swap', changed_by: 'admin-1', changed_at: '2026-12-21T10:00:00Z',
        }],
      })
    }
    if (writeResponse && method !== 'GET') return writeResponse(call)
    return jsonResponse(404, { ok: false })
  })
}

async function render() {
  await act(async () => {
    root.render(<GpuCapacityPanel />)
  })
  await flushUi()
}

const rowEl = () => host.querySelector('[data-testid="capacity-row-mock|h100-sxm5|us-east"]') as HTMLElement
const button = (scope: Element, text: string) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined
const writes = () => calls.filter((c) => c.method !== 'GET')

beforeEach(() => {
  calls = []
  overrides = []
  writeResponse = null
  localStorage.clear()
  mockFetch.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('buildCapacityRows', () => {
  it('maps on-demand and spot to one (provider_id, base gpu_id, region) row and keeps unlisted overrides', () => {
    const rows = buildCapacityRows(
      [offering(), offering({ gpu_id: 'h100-sxm5-spot', pricing_type: 'spot' })],
      [override(), override({ id: 'x', gpu_id: 'a100', region: 'eu-west', status: 'maintenance' })],
    )
    expect(rows.map((r) => [r.key, r.status, r.offered])).toEqual([
      ['mock|a100|eu-west', 'maintenance', false],
      ['mock|h100-sxm5|us-east', 'paused', true],
    ])
  })
})

describe('GpuCapacityPanel', () => {
  it('shows the persisted status, reason and timestamp; a superadmin creates an override when none exists', async () => {
    signIn('superadmin')
    mockApi()
    writeResponse = (call) => {
      overrides = [override({ status: 'maintenance', reason: String(call.body?.reason), version: 1 })]
      return jsonResponse(201, { ok: true, override: overrides[0] })
    }
    await render()
    expect(rowEl().textContent).toContain('Available')
    expect(rowEl().textContent).toContain('No override')

    await act(async () => button(rowEl(), 'Set Maintenance')!.click())
    const input = rowEl().querySelector('input') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'firmware update')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => button(rowEl(), 'Confirm Maintenance')!.click())
    await flushUi()

    expect(writes()).toEqual([{
      url: '/api/admin/capacity-overrides',
      method: 'POST',
      body: { provider_id: 'mock', gpu_id: 'h100-sxm5', region: 'us-east', status: 'maintenance', reason: 'firmware update' },
    }])
    expect(rowEl().textContent).toContain('Maintenance')
    expect(rowEl().textContent).toContain('Reason: firmware update')
  })

  it('updates an existing override at its loaded version and reloads the row after a 409 conflict', async () => {
    signIn('superadmin')
    overrides = [override()]
    mockApi()
    writeResponse = () => {
      overrides = [override({ status: 'maintenance', reason: 'changed elsewhere', version: 3 })]
      return jsonResponse(409, { ok: false, code: 'STALE_VERSION', error: 'This override was changed by someone else; reload it and try again.', override: overrides[0] })
    }
    await render()
    await act(async () => button(rowEl(), 'Set Available')!.click())
    await act(async () => button(rowEl(), 'Confirm Available')!.click())
    await flushUi()

    expect(writes()).toEqual([{
      url: `/api/admin/capacity-overrides/${OV}`,
      method: 'PATCH',
      body: { status: 'available', reason: null, expected_version: 2 },
    }])
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('changed by someone else')
    expect(rowEl().textContent).toContain('Reason: changed elsewhere')
    expect(rowEl().textContent).toContain('v3')
  })

  it('shows history; an ordinary admin sees capacity but has no controls that change it', async () => {
    signIn('admin')
    overrides = [override()]
    mockApi()
    await render()
    expect(rowEl().textContent).toContain('Paused')
    expect(button(rowEl(), 'Pause')).toBeUndefined()
    expect(button(rowEl(), 'Set Available')).toBeUndefined()
    expect(host.textContent).toContain('View only')

    await act(async () => button(rowEl(), 'History')!.click())
    await flushUi()
    expect(rowEl().querySelector('[aria-label="Capacity history"]')?.textContent).toContain('Maintenance → Paused by admin-1 (rack swap)')
    expect(writes()).toEqual([])
  })

  it('reports a failed overrides load instead of showing invented state', async () => {
    signIn('superadmin')
    mockFetch.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : (input as Request).url
      if (url.endsWith('/api/v1/gpu/offerings')) return jsonResponse(200, { success: true, offerings: [offering()] })
      return jsonResponse(409, { ok: false, code: 'MIGRATION_048_REQUIRED', error: 'GPU capacity overrides need database migration 048.' })
    })
    await render()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('migration 048')
    expect(rowEl()).toBeNull()
  })
})
