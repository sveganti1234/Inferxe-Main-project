import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import DeploymentsPage from '../../features/customer/pages/DeploymentsPage'
import WishlistPage from '../../features/customer/pages/WishlistPage'
import { WorkspaceProvider } from '../../features/customer/data/WorkspaceContext'
import type { CustomerWorkspace } from '../../features/customer/data/types'
import { clearResourceCache } from '../../features/customer/data/resourceCache'
import type { GpuDeployment, GpuDeploymentEvent, GpuOffering, GpuProviderStatus } from '../../features/customer/data/serviceClients'
import { formatDate, formatDeploymentTimestamp, formatTime } from '../../features/customer/data/selectors'
import { ensureFreshSession, getSession } from '../../lib/authStore'

vi.mock('../../lib/authStore', () => ({
  ensureFreshSession: vi.fn(),
  getSession: vi.fn(),
}))

const dep = (over: Partial<GpuDeployment>): GpuDeployment => ({
  id: 'dep-id',
  name: 'dep',
  model_name: 'Model',
  gpu_id: 'l4',
  gpu_model: 'NVIDIA L4',
  provider_id: 'mock',
  provider_instance_id: 'mock-inst-1',
  region: 'in-south-1',
  status: 'running',
  hourly_rate: 41,
  currency: 'INR',
  endpoint_url: null,
  ssh: null,
  ssh_key_ids: [],
  error_message: null,
  started_at: null,
  stopped_at: null,
  created_at: '2026-02-01T09:30:00Z',
  ...over,
})

const DEPLOYMENTS: GpuDeployment[] = [
  dep({
    id: 'dep-h100-prod',
    name: 'llama3-70b-v1',
    model_name: 'Llama 3.1 70B Instruct',
    gpu_model: 'NVIDIA H100 SXM5',
    region: 'Mumbai, IN',
    hourly_rate: 100,
    endpoint_url: 'http://10.244.1.42:8000/v1',
    ssh: { host: '10.244.1.42', port: 2222, username: 'ubuntu', command: 'ssh -p 2222 ubuntu@10.244.1.42' },
  }),
  dep({
    id: 'dep-l4-test',
    name: 'mistral-7b-v0.2',
    model_name: 'Mistral 7B Instruct v0.3',
    gpu_model: 'NVIDIA L4',
    region: 'Hyderabad, IN',
    hourly_rate: 60,
  }),
  dep({
    id: 'dep-a100-qwen',
    name: 'qwen2.5-32b-endpoint',
    model_name: 'Qwen2.5 32B Instruct',
    gpu_model: 'NVIDIA A100',
    region: 'Chennai, IN',
    status: 'provisioning',
    hourly_rate: 210,
  }),
]

const OFFERINGS: Partial<GpuOffering>[] = [
  { gpu_id: 'l4', name: 'NVIDIA L4 Tensor Core', provider_id: 'mock', vram_gb: 24, hourly_price_inr: 41, pricing_type: 'on_demand', region: 'in-south-1', available_quantity: 16, is_available: true },
  { gpu_id: 'l40s', name: 'NVIDIA L40S Tensor Core', provider_id: 'mock', vram_gb: 48, hourly_price_inr: 118, pricing_type: 'on_demand', region: 'in-south-1', available_quantity: 24, is_available: true },
]

const SSH_KEYS = [
  { id: 'key-1', name: 'laptop', public_key: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:abc', key_type: 'ssh-ed25519', created_at: '2026-01-01T00:00:00Z' },
]

type Call = { method: string; url: string; body: unknown }
let calls: Call[] = []
let deploymentsResponse: GpuDeployment[] = DEPLOYMENTS
let offeringsResponse: Partial<GpuOffering>[] = OFFERINGS
let providersResponse: GpuProviderStatus[] = [
  { provider_id: 'mock', display_name: 'Mock Provider', status: 'ready', enabled: true, configured: true, is_mock: true },
  { provider_id: 'jarvislabs', display_name: 'JarvisLabs.ai', status: 'disabled', enabled: false, configured: false, is_mock: false, message: 'Provider is disabled.' },
  { provider_id: 'runpod', display_name: 'RunPod Cloud', status: 'disabled', enabled: false, configured: false, is_mock: false, message: 'Provider is disabled.' },
]
let createResponse: { status: number; body: unknown } = { status: 201, body: DEPLOYMENTS[1] }
let walletAvailableInr = 25000
let quoteHandler: ((req: Record<string, unknown>) => Response) | null = null
let createHandler: ((req: Record<string, unknown>) => Promise<Response> | Response) | null = null
let terminateHandler: ((id: string) => Promise<Response> | Response) | null = null
let eventsResponse: { events: GpuDeploymentEvent[]; has_more: boolean } = { events: [], has_more: false }
let walletBalanceResponse: { balance: number; currency: string; updated_at: string | null } = {
  balance: 1000,
  currency: 'INR',
  updated_at: null,
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  const session = {
    token: 'valid-test-token',
    user: { id: 'cust-101', fullName: 'Manya Sri', email: 'manya@inferxe.com', username: 'manya', role: 'customer' },
    expiresAt: Date.now() + 3600000,
  }
  vi.mocked(ensureFreshSession).mockResolvedValue(session as never)
  vi.mocked(getSession).mockReturnValue(session as never)
  clearResourceCache()
  calls = []
  deploymentsResponse = DEPLOYMENTS
  offeringsResponse = OFFERINGS
  createResponse = { status: 201, body: DEPLOYMENTS[1] }
  walletAvailableInr = 25000
  quoteHandler = null
  createHandler = null
  terminateHandler = null
  eventsResponse = { events: [], has_more: false }
  walletBalanceResponse = { balance: 1000, currency: 'INR', updated_at: null }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, url, body: parsedBody })
      if (url.endsWith('/api/v1/gpu/offerings')) return json(200, { success: true, offerings: offeringsResponse })
      if (url.endsWith('/api/v1/gpu/providers')) return json(200, { success: true, providers: providersResponse })
      if (url.endsWith('/api/v1/ssh-keys')) return json(200, { success: true, keys: SSH_KEYS })
      if (url.endsWith('/api/v1/gpu/deployments/quote') && method === 'POST') {
        const req = (parsedBody ?? {}) as Record<string, unknown>
        if (quoteHandler) return quoteHandler(req)
        const matching = offeringsResponse.find(
          (o) =>
            o.gpu_id === req.gpu_id &&
            (!req.provider_id || o.provider_id === req.provider_id) &&
            (!req.region || o.region === req.region),
        ) ?? offeringsResponse[0]
        const rate = Number(matching?.hourly_price_inr ?? 41)
        const hours = Number(req.duration_hours ?? 24)
        const base = Number((rate * hours).toFixed(2))
        const couponCode = typeof req.coupon_code === 'string' ? req.coupon_code.trim().toUpperCase() : ''
        if (couponCode && couponCode !== 'INFERXE10' && couponCode !== 'FRIEND15') {
          return json(400, { detail: `Invalid or expired coupon code '${couponCode}'.` })
        }
        const discount = couponCode === 'INFERXE10' ? Number((base * 0.1).toFixed(2)) : couponCode === 'FRIEND15' ? Number((base * 0.15).toFixed(2)) : 0
        const taxable = Number(Math.max(0, base - discount).toFixed(2))
        const tax = Number((taxable * 0.18).toFixed(2))
        const total = Number((taxable + tax).toFixed(2))
        return json(200, {
          success: true,
          offer_id: String(req.offer_id || `${matching?.provider_id}:${matching?.gpu_id}:${matching?.region}:on_demand`),
          gpu_id: String(matching?.gpu_id || req.gpu_id || 'l4'),
          gpu_model: String(matching?.name || 'NVIDIA L4 Tensor Core'),
          provider_id: String(matching?.provider_id || 'mock'),
          provider_name: 'Inferxe Mock Provider',
          region: String(matching?.region || 'in-south-1'),
          pricing_type: 'on_demand',
          hourly_rate_inr: rate,
          currency: 'INR',
          duration_hours: hours,
          base_cost_inr: base,
          discount_inr: discount,
          coupon: couponCode ? { code: couponCode, discount_type: 'percent', discount_value: couponCode === 'INFERXE10' ? 10 : 15, description: '10% promotional compute discount' } : null,
          taxable_inr: taxable,
          tax_rate: 0.18,
          tax_inr: tax,
          total_inr: total,
          wallet_balance_inr: walletAvailableInr,
          available_balance_inr: walletAvailableInr,
          held_amount_inr: 0,
          sufficient_balance: walletAvailableInr >= total,
        })
      }
      if (url.endsWith('/api/v1/gpu/deployments') && method === 'GET') return json(200, { success: true, deployments: deploymentsResponse })
      if (url.endsWith('/api/v1/gpu/deployments') && method === 'POST') {
        if (createHandler) return await createHandler((parsedBody ?? {}) as Record<string, unknown>)
        return json(createResponse.status, createResponse.body)
      }
      const evMatch = url.match(/\/api\/v1\/gpu\/deployments\/([^/?]+)\/events/)
      if (evMatch && method === 'GET') {
        return json(200, {
          success: true,
          deployment_id: evMatch[1],
          limit: 20,
          offset: 0,
          has_more: eventsResponse.has_more,
          events: eventsResponse.events,
        })
      }
      const action = url.match(/\/api\/v1\/gpu\/deployments\/([^/]+)(?:\/(stop|resume))?$/)
      if (action) {
        if (!action[2] && method === 'DELETE' && terminateHandler) {
          return await terminateHandler(action[1])
        }
        const status = action[2] === 'stop' ? 'stopped' : action[2] === 'resume' ? 'running' : 'terminated'
        return json(200, dep({ id: action[1], status }))
      }
      return json(404, { detail: 'not mocked' })
    }),
  )
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function flush(times = 5) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15))
    })
  }
}

async function renderDeployments(route = '/dashboard/app/deployments') {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path="/dashboard/app/deployments" element={<DeploymentsPage />} />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flush()
}

async function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

const click = async (el: Element | null) => {
  expect(el).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}

const buttonByText = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) ?? null

describe('Customer Deployments (GPU provider API)', () => {
  it('renders all four summary cards with accurate calculations', async () => {
    await renderDeployments()
    const text = document.body.textContent ?? ''
    const summaryGrid = document.querySelector('[aria-label="Deployments summary"]')
    expect(summaryGrid?.classList.contains('cx-grid')).toBe(true)
    expect(summaryGrid?.classList.contains('cx-grid--4')).toBe(true)
    expect(text).toContain('TOTAL DEPLOYMENTS')
    expect(text).toContain('RUNNING ENDPOINTS')
    expect(text).toContain('PROVISIONING')
    expect(text).toContain('HOURLY SPEND')
    expect(text).toContain('₹160/hr') // running only: 100 + 60
    expect(calls[0]).toMatchObject({ method: 'GET' })
    expect(calls[0].url).toMatch(/\/api\/v1\/gpu\/deployments$/)
  })

  it('renders the deployment table with real lifecycle actions', async () => {
    await renderDeployments()
    const text = document.body.textContent ?? ''
    for (const s of ['ENDPOINT NAME', 'MODEL', 'GPU', 'REGION', 'RATE', 'STATUS']) expect(text).toContain(s)
    expect(text).toContain('llama3-70b-v1')
    expect(text).toContain('NVIDIA H100 SXM5')
    expect(text).toContain('₹100/hr')
    expect(text).toContain('qwen2.5-32b-endpoint')
    expect(text).toContain('Provisioning')

    expect(document.querySelector('button[aria-label="Stop deployment llama3-70b-v1"]')).toBeTruthy()
    expect(document.querySelector('button[aria-label="Restart deployment llama3-70b-v1"]')).toBeNull()
    expect(document.querySelector('button[aria-label="Terminate deployment llama3-70b-v1"]')).toBeTruthy()
  })

  it('filters deployments using search input and status pills', async () => {
    await renderDeployments()
    await setValue(document.querySelector('input[placeholder*="Search by name"]') as HTMLInputElement, 'Mistral')
    await flush()
    expect(document.body.textContent).toContain('mistral-7b-v0.2')
    expect(document.body.textContent).not.toContain('llama3-70b-v1')

    await setValue(document.querySelector('input[placeholder*="Search by name"]') as HTMLInputElement, '')
    await click([...document.querySelectorAll('button.cx-deploy-pill-btn')].find((b) => b.textContent?.includes('Provisioning')) ?? null)
    expect(document.body.textContent).toContain('qwen2.5-32b-endpoint')
    expect(document.body.textContent).not.toContain('mistral-7b-v0.2')
  })

  it('shows the real endpoint and SSH command in the details dialog', async () => {
    await renderDeployments()
    await click(document.querySelector('button[aria-label="View details for llama3-70b-v1"]'))
    const text = document.body.textContent ?? ''
    expect(text).toContain('http://10.244.1.42:8000/v1')
    expect(text).toContain('ssh -p 2222 ubuntu@10.244.1.42')
    expect(text).toContain('QUICK START (cURL)')
    expect(text).not.toContain('endpoints.inferxe.com') // no invented URLs
  })

  it('launches with server-priced offering, selected SSH key and an idempotency key (no client price)', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L40S')
    expect(document.body.textContent).toContain('Deploy New Model Endpoint')
    expect(document.body.textContent).toContain('₹118/hr') // pre-selected L40S offering price

    const gpuSelect = document.querySelector('select#cx-deploy-gpu')
    expect(gpuSelect).toBeNull()
    const gpuInput = document.querySelector<HTMLInputElement>('input#cx-deploy-gpu')
    expect(gpuInput).toBeTruthy()
    expect(gpuInput?.readOnly).toBe(true)
    expect(gpuInput?.value).toBe('NVIDIA L40S Tensor Core')
    expect(document.body.textContent).not.toContain('NVIDIA L4 Tensor Core')

    const modelSelect = document.querySelector<HTMLSelectElement>('select#cx-deploy-model')
    expect(modelSelect).toBeTruthy()
    expect([...(modelSelect?.options ?? [])].map((o) => o.value)).toEqual([
      'Qwen2.5 7B Instruct',
      'Llama 3.1 8B Instruct',
    ])

    await click(document.querySelector('.cx-check input[type="checkbox"]'))
    await click(buttonByText('Confirm & Deploy'))

    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments'))!
    expect(post.body).toMatchObject({ gpu_id: 'l40s', provider_id: 'mock', duration_hours: 24, ssh_key_ids: ['key-1'] })
    expect((post.body as Record<string, unknown>).idempotency_key).toEqual(expect.any(String))
    expect(post.body).not.toHaveProperty('hourly_rate')
    expect(document.body.textContent).toContain('launched')
  })

  it('shows unavailable state without falling back to another GPU when ?gpu= has no matching offering', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20H200')
    expect(document.querySelector('select#cx-deploy-gpu')).toBeNull()
    const gpuInput = document.querySelector<HTMLInputElement>('input#cx-deploy-gpu')
    expect(gpuInput?.readOnly).toBe(true)
    expect(gpuInput?.value).toBe('NVIDIA H200')
    expect(document.body.textContent).toContain('NVIDIA H200 is not available right now.')
    expect(document.body.textContent).not.toContain('NVIDIA L4 Tensor Core')
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(true)
  })

  it('allows selecting GPUs when opened via New Deployment after closing a marketplace-selected popup', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L40S')
    expect(document.querySelector('input#cx-deploy-gpu')).toBeTruthy()
    await click(buttonByText('Cancel'))
    await click(document.querySelector('button[aria-label="New deployment"]'))
    const gpuSelect = document.querySelector<HTMLSelectElement>('select#cx-deploy-gpu')
    expect(gpuSelect).toBeTruthy()
    expect(gpuSelect?.options.length).toBe(2)
  })

  it('shows the provider failure message and keeps the dialog open', async () => {
    createResponse = { status: 502, body: { detail: { message: 'The GPU provider returned an error.', deployment: DEPLOYMENTS[2] } } }
    await renderDeployments('/dashboard/app/deployments?action=new')
    await click(buttonByText('Confirm & Deploy'))
    expect(document.body.textContent).toContain('The GPU provider returned an error.')
    expect(document.body.textContent).toContain('Deploy New Model Endpoint')
  })

  it('keeps the idempotency key after a gateway error and replaces it after a refusal', async () => {
    const keys = () =>
      calls
        .filter((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments'))
        .map((c) => (c.body as Record<string, unknown>).idempotency_key)
    createResponse = { status: 504, body: { detail: 'The GPU provider did not respond in time.' } }
    await renderDeployments('/dashboard/app/deployments?action=new')
    await click(buttonByText('Confirm & Deploy'))
    await click(buttonByText('Confirm & Deploy'))
    createResponse = { status: 409, body: { detail: 'The requested GPU is not available right now.' } }
    await click(buttonByText('Confirm & Deploy'))
    await click(buttonByText('Confirm & Deploy'))
    const [first, retry, refused, afterRefusal] = keys()
    expect(retry).toBe(first)
    expect(refused).toBe(first)
    expect(afterRefusal).not.toBe(first)
  })

  it('reports a retried launch that returns a failed record as an error', async () => {
    createResponse = { status: 201, body: { ...DEPLOYMENTS[2], status: 'failed' } }
    await renderDeployments('/dashboard/app/deployments?action=new')
    await click(buttonByText('Confirm & Deploy'))
    expect(document.body.textContent).toContain('could not be launched')
    expect(document.body.textContent).toContain('Deploy New Model Endpoint')
  })

  it('stops and terminates through the provider API', async () => {
    await renderDeployments()
    await click(document.querySelector('button[aria-label="Stop deployment llama3-70b-v1"]'))
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments/dep-h100-prod/stop'))).toBe(true)

    await click(document.querySelector('button[aria-label="Terminate deployment llama3-70b-v1"]'))
    await click(buttonByText('Terminate deployment'))
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/v1/gpu/deployments/dep-h100-prod'))).toBe(true)
  })

  it('shows proper empty state when there are no deployments', async () => {
    deploymentsResponse = []
    await renderDeployments()
    expect(document.body.textContent).toContain('No deployment records')
    expect(document.querySelector('button[aria-label="New deployment"]')).toBeTruthy()
  })

  it('matches marketplace RTX 4090 24GB listing to real rtx-4090 offering, shows price/provider/region, and deploys', async () => {
    offeringsResponse = [
      ...OFFERINGS,
      {
        gpu_id: 'rtx-4090',
        name: 'NVIDIA GeForce RTX 4090',
        provider_id: 'mock',
        vram_gb: 24,
        hourly_price_inr: 32,
        pricing_type: 'on_demand',
        region: 'in-west-1',
        available_quantity: 12,
        is_available: true,
      },
    ]
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20GeForce%20RTX%204090%2024GB&provider=mock&region=in-west-1')
    const gpuInput = document.querySelector<HTMLInputElement>('input#cx-deploy-gpu')
    expect(gpuInput?.value).toBe('NVIDIA GeForce RTX 4090')
    expect(document.body.textContent).toContain('rtx-4090')
    expect(document.body.textContent).toContain('mock · in-west-1')
    expect(document.body.textContent).toContain('₹32/hr')
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(false)

    await click(buttonByText('Confirm & Deploy'))
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments'))!
    expect(post.body).toMatchObject({ gpu_id: 'rtx-4090', provider_id: 'mock', region: 'in-west-1' })
  })

  it('unlocks GPU chooser from unavailable state when user clicks Choose another available GPU and refreshes stale 409 offers', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20H200')
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(true)
    await click(buttonByText('Choose another available GPU'))
    const select = document.querySelector<HTMLSelectElement>('select#cx-deploy-gpu')
    expect(select).toBeTruthy()
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(false)

    createResponse = { status: 409, body: { detail: 'Offer just sold out.' } }
    const offeringsBefore = calls.filter((c) => c.url.endsWith('/api/v1/gpu/offerings')).length
    await click(buttonByText('Confirm & Deploy'))
    expect(document.body.textContent).toContain('Offer just sold out.')
    const offeringsAfter = calls.filter((c) => c.url.endsWith('/api/v1/gpu/offerings')).length
    expect(offeringsAfter).toBeGreaterThan(offeringsBefore)
  })

  it('cancels termination without calling API, prevents duplicate calls, and keeps modal open on failure', async () => {
    await renderDeployments()
    await click(document.querySelector('button[aria-label="Terminate deployment llama3-70b-v1"]'))
    expect(document.body.textContent).toContain('Terminate deployment "llama3-70b-v1"?')
    await click(buttonByText('Cancel'))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    terminateHandler = () => json(502, { detail: 'Provider release failed for instance.' })
    await click(document.querySelector('button[aria-label="Terminate deployment llama3-70b-v1"]'))
    await click(buttonByText('Terminate deployment'))
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog?.textContent).toContain('Provider release failed for instance.')
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true)

    let resolveDelete: ((res: Response) => void) | null = null
    terminateHandler = () =>
      new Promise<Response>((resolve) => {
        resolveDelete = resolve
      })
    await act(async () => {
      buttonByText('Terminate deployment')?.click()
      buttonByText('Terminate deployment')?.click()
    })
    expect(calls.filter((c) => c.method === 'DELETE').length).toBe(2)
    await act(async () => {
      resolveDelete!(json(200, dep({ id: 'dep-h100-prod', status: 'terminated' })))
    })
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('formats deployment history Date and Time in Asia/Kolkata IST and preserves history in details dialog', async () => {
    expect(formatDate('2026-12-14T12:00:00Z')).toBe('14 Dec 2026')
    expect(formatTime('2026-12-14T12:00:00Z')).toBe('05:30 PM IST')
    expect(formatDeploymentTimestamp('2026-12-14T12:00:00Z')).toBe('14 Dec 2026 · 05:30 PM IST')
    expect(formatDeploymentTimestamp(null)).toBe('Timestamp unavailable')
    expect(formatDeploymentTimestamp('not-a-date')).toBe('Timestamp unavailable')

    eventsResponse = {
      has_more: true,
      events: [
        {
          id: 'ev-2',
          deployment_id: 'dep-h100-prod',
          event_type: 'terminated',
          previous_status: 'running',
          new_status: 'terminated',
          provider_id: 'mock',
          provider_instance_id: 'mock-inst-1',
          message: 'GPU resources permanently released.',
          metadata: {},
          created_at: '2026-12-14T12:00:00Z',
        },
        {
          id: 'ev-1',
          deployment_id: 'dep-h100-prod',
          event_type: 'initiated',
          previous_status: null,
          new_status: 'provisioning',
          provider_id: 'mock',
          provider_instance_id: null,
          message: 'Deployment requested.',
          metadata: {},
          created_at: '2026-12-14T11:30:00Z',
        },
        {
          id: 'ev-0',
          deployment_id: 'dep-h100-prod',
          event_type: 'provisioning',
          previous_status: 'provisioning',
          new_status: 'provisioning',
          provider_id: 'mock',
          provider_instance_id: null,
          message: 'Missing timestamp test.',
          metadata: {},
          created_at: null,
        },
      ],
    }

    await renderDeployments()
    expect(document.body.textContent).toContain('CREATED (IST)')
    const detailsBtn = document.querySelector<HTMLButtonElement>('button[aria-label="View details for llama3-70b-v1"]')
    expect(detailsBtn?.textContent?.trim()).toBe('')
    expect([...document.querySelectorAll('.cx-deploy-actions button')].some((b) => b.textContent?.includes('History'))).toBe(false)
    await click(detailsBtn)
    const history = document.querySelector('[aria-label="Deployment History"]')
    expect(history).toBeTruthy()
    expect(history?.textContent).toContain('Deployment Terminated')
    expect(history?.textContent).toContain('14 Dec 2026 · 05:30 PM IST')
    expect(history?.textContent).toContain('Deployment Initiated')
    expect(history?.textContent).toContain('14 Dec 2026 · 05:00 PM IST')
    expect(history?.textContent).toContain('Timestamp unavailable')
    expect(history?.textContent).toContain('GPU resources permanently released.')
    expect(buttonByText('Load older events')).toBeTruthy()
  })

  it('rejects unintegrated Azure A30 and Lambda A100 40GB listings with exact provider reason and never cross-matches mock', async () => {
    offeringsResponse = [
      ...OFFERINGS,
      { gpu_id: 'a100-80gb', name: 'NVIDIA A100 PCIe 80GB', provider_id: 'mock', vram_gb: 80, hourly_price_inr: 220, pricing_type: 'on_demand', region: 'in-south-1', available_quantity: 12, is_available: true },
    ]
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20A30%20Tensor%20Core%2024GB&provider=prov_azure&region=India%20(Noida)&vram_gb=24')
    expect(document.body.textContent).toContain("Provider 'prov_azure' has no active backend adapter/integration")
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(true)

    act(() => root!.unmount())
    root = null
    document.body.replaceChildren()
    clearResourceCache()

    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20A100%2040GB&provider=prov_lambda&region=US%20East%20(Virginia)&vram_gb=40')
    expect(document.body.textContent).toContain("Provider 'prov_lambda' has no active backend adapter/integration")
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(true)
  })

  it('revalidates live offering availability before calling POST create', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L40S&provider=mock&region=in-south-1')
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(false)

    // Offer disappears between modal open and submit
    offeringsResponse = [
      { ...OFFERINGS[1], is_available: false, available_quantity: 0 },
    ]
    await click(buttonByText('Confirm & Deploy'))
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments'))).toBe(false)
    expect(document.body.textContent).toContain('is no longer available')
  })

  it('surfaces HTTP 402 wallet balance refusal when backend rejects deployment', async () => {
    walletAvailableInr = 25000
    createResponse = {
      status: 402,
      body: { detail: 'Insufficient available wallet balance for deployment hold.' },
    }
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L40S&provider=mock&region=in-south-1')
    await click(buttonByText('Confirm & Deploy'))
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments'))).toBe(true)
    expect(document.body.textContent).toContain('Insufficient available wallet balance for deployment hold.')
  })

  it('supports duration selection, promotional coupon application/removal, and authoritative quote breakdown', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L4&provider=mock&region=in-south-1')
    expect(document.body.textContent).toContain('24 Hours')
    await click(buttonByText('72 Hours'))
    await setValue(document.querySelector('input#cx-deploy-coupon') as HTMLInputElement, 'INFERXE10')
    await click(buttonByText('Apply'))
    expect(document.body.textContent).toContain('INFERXE10 applied')
    expect(document.body.textContent).toContain('GST (18%)')
    await click(buttonByText('Confirm & Deploy'))
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments'))!
    expect(post.body).toMatchObject({ gpu_id: 'l4', duration_hours: 72, coupon_code: 'INFERXE10' })
  })

  it('blocks Confirm & Deploy when wallet balance is insufficient and shows shortfall link to Billing & Wallet', async () => {
    walletAvailableInr = 200
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L40S&provider=mock&region=in-south-1')
    expect(document.body.textContent).toContain('Insufficient wallet balance')
    expect(document.body.textContent).toContain('Add Money in Billing & Wallet')
    expect(document.querySelector('a[href="/dashboard/app/billing"]')).toBeTruthy()
    expect((buttonByText('Confirm & Deploy') as HTMLButtonElement | null)?.disabled).toBe(true)
  })

  it('prevents duplicate POST /api/v1/gpu/deployments on double-click and supports invalid coupon removal + custom duration', async () => {
    await renderDeployments('/dashboard/app/deployments?gpu=NVIDIA%20L4&provider=mock&region=in-south-1')
    await click(buttonByText('Custom'))
    await setValue(document.querySelector('input#cx-deploy-custom-duration') as HTMLInputElement, '10')
    await flush()
    expect(document.body.textContent).toContain('10 Hours')

    await setValue(document.querySelector('input#cx-deploy-coupon') as HTMLInputElement, 'EXPIRED99')
    await click(buttonByText('Apply'))
    expect(document.body.textContent).toContain("Invalid or expired coupon code 'EXPIRED99'")
    await setValue(document.querySelector('input#cx-deploy-coupon') as HTMLInputElement, '')
    await click(buttonByText('4 Hours'))
    await flush()

    let resolveCreate: ((res: Response) => void) | null = null
    createHandler = () =>
      new Promise<Response>((resolve) => {
        resolveCreate = resolve
      })

    await act(async () => {
      buttonByText('Confirm & Deploy')?.click()
      buttonByText('Confirm & Deploy')?.click()
    })
    await flush(3)
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/v1/gpu/deployments')).length).toBe(1)

    await act(async () => {
      resolveCreate!(json(201, DEPLOYMENTS[1]))
    })
    await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('forwards exact offer_id, gpu_id, provider, region, vram_gb, and listing_id from Wishlist Select & Deploy', async () => {
    function LocationProbe() {
      const loc = useLocation()
      return <div data-testid="dest-search">{`${loc.pathname}${loc.search}`}</div>
    }
    const workspace: CustomerWorkspace = {
      customer: { id: 'cust-1', name: 'Manya', email: 'manya@inferxe.com', status: 'active' },
      profile: { id: 'prof-1', customer_id: 'cust-1', user_id: 'usr-1', full_name: 'Manya', email: 'manya@inferxe.com', avatar_url: null, is_active: true, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' },
      organizations: [{ id: 'org-1', name: 'WS', slug: 'ws', status: 'active', billing_email: 'manya@inferxe.com', created_at: '2026-01-01T00:00:00Z' }],
      wallet_accounts: [{ id: 'w-1', balance: 25000, currency: 'INR' }],
      deployments: [],
      instances: [],
      user_access_policies: [],
      gpu_providers: [{ id: 'mock', name: 'Inferxe Mock', slug: 'mock', status: 'active' } as never],
      saved_gpu_listings: [{ id: 'save-1', listing_id: 'listing-l40s', customer_id: 'cust-1', created_at: '2026-01-01T00:00:00Z' } as never],
      gpu_listings: [
        {
          id: 'listing-l40s',
          provider_id: 'mock',
          gpu_id: 'l40s',
          offer_id: 'mock:l40s:in-south-1:on_demand',
          name: 'NVIDIA L40S Tensor Core',
          gpu_model: 'NVIDIA L40S Tensor Core',
          vram: '48 GB',
          region: 'in-south-1',
          hourly_price: 118,
          currency: 'INR',
          quantity: 12,
          status: 'Available',
        } as never,
      ],
    }

    host = document.createElement('div')
    document.body.appendChild(host)
    await act(async () => {
      root = createRoot(host)
      root.render(
        <MemoryRouter initialEntries={['/dashboard/app/wishlist']}>
          <WorkspaceProvider loader={async () => workspace}>
            <Routes>
              <Route path="/dashboard/app/wishlist" element={<WishlistPage />} />
              <Route path="/dashboard/app/deployments" element={<LocationProbe />} />
            </Routes>
          </WorkspaceProvider>
        </MemoryRouter>,
      )
    })
    await flush()

    await click(buttonByText('Select & Deploy'))
    const dest = document.querySelector('[data-testid="dest-search"]')?.textContent ?? ''
    expect(dest).toContain('/dashboard/app/deployments?')
    const params = new URLSearchParams(dest.split('?')[1] ?? '')
    expect(params.get('gpu')).toBe('NVIDIA L40S Tensor Core')
    expect(params.get('offer_id')).toBe('mock:l40s:in-south-1:on_demand')
    expect(params.get('gpu_id')).toBe('l40s')
    expect(params.get('provider')).toBe('mock')
    expect(params.get('region')).toBe('in-south-1')
    expect(params.get('vram_gb')).toBe('48')
    expect(params.get('listing_id')).toBe('listing-l40s')
  })
})
