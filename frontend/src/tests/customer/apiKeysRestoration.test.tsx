/** Customer API Keys page: backend-only keys. No demo keys, no browser-generated secrets, nothing about keys in storage. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import ApiKeysPage from '../../features/customer/pages/ApiKeysPage'
import { LEGACY_API_KEYS_STORAGE_KEY, listApiKeys, createApiKey, revokeApiKey } from '../../features/customer/data/apiKeys'
import { CustomerApiError } from '../../features/customer/data/http'
import { WorkspaceProvider } from '../../features/customer/data/WorkspaceContext'
import type { CustomerWorkspace } from '../../features/customer/data/types'
import { ensureFreshSession } from '../../lib/authStore'
import { createBackendApiKey, fetchBackendApiKeys, revokeBackendApiKey } from '../../lib/apiKeyService'

vi.mock('../../lib/authStore', async (orig) => ({
  ...(await orig<typeof import('../../lib/authStore')>()),
  ensureFreshSession: vi.fn(),
}))
vi.mock('../../lib/apiKeyService', () => ({
  fetchBackendApiKeys: vi.fn(),
  createBackendApiKey: vi.fn(),
  revokeBackendApiKey: vi.fn(),
}))

const mockWorkspace = {
  customer: { id: 'cust-1', name: 'Test Customer', email: 'customer@example.test', status: 'active' },
  profile: { user_id: 'usr-1', full_name: 'Test Customer', email: 'customer@example.test', organization_id: null },
  organizations: [],
  wallet_accounts: [],
  deployments: [],
  instances: [],
  user_access_policies: [],
  gpu_providers: [],
  saved_gpu_listings: [],
  gpu_listings: [],
  inference_requests: [],
} as unknown as CustomerWorkspace

const live = { id: 'k1', name: 'Production Backend API', key_prefix: 'inf_live_abcde', environment: 'live', is_active: true, created_at: '2026-10-01T09:00:00Z', last_used_at: null, revoked_at: null }
const test = { id: 'k2', name: 'Staging Evaluation Key', key_prefix: 'inf_test_fghij', environment: 'test', is_active: true, created_at: '2026-10-06T11:30:00Z', last_used_at: null, revoked_at: null }
const SECRET = 'inf_live_' + 'S'.repeat(43)

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  vi.mocked(ensureFreshSession).mockResolvedValue({ token: 'customer-token' } as never)
  vi.mocked(fetchBackendApiKeys).mockResolvedValue({ ok: true, keys: [live, test] as never })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  if (root) {
    act(() => root?.unmount())
    root = null
  }
  host.remove()
  vi.clearAllMocks()
})

const settle = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
}

const renderApiKeys = async () => {
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={['/dashboard/app/api-keys']}>
        <WorkspaceProvider loader={async () => mockWorkspace}>
          <Routes>
            <Route path="/dashboard/app/api-keys" element={<ApiKeysPage />} />
          </Routes>
        </WorkspaceProvider>
      </MemoryRouter>,
    )
  })
  await settle()
}

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const storageMentionsKeys = () =>
  Object.keys(localStorage).some((k) => /api_?key/i.test(k) || (localStorage.getItem(k) ?? '').includes('inf_'))

describe('Customer API keys (backend only)', () => {
  it('renders the page without demo wording', async () => {
    await renderApiKeys()
    const header = host.querySelector('.cx-page-header')
    expect(header?.textContent).toContain('API Keys & JWT Tokens')
    expect(header?.querySelector('a')?.getAttribute('href')).toBe('/dashboard/app')
    expect(host.querySelector('.cx-add-key-btn')?.textContent).toContain('Create API key')
    expect(host.textContent).not.toMatch(/demo/i)
  })

  it('lists the backend keys with masked prefixes and never writes them to storage', async () => {
    await renderApiKeys()
    const card = host.querySelector('.cx-api-card')
    expect(card?.textContent).toContain('2 active')
    expect(card?.textContent).toContain('Production Backend API')
    expect(card?.textContent).toContain('inf_live_abcde…')
    expect(card?.textContent).toContain('inf_test_fghij…')
    expect(card?.textContent).toContain('01 Oct 2026')
    expect(storageMentionsKeys()).toBe(false)
  })

  it('removes the legacy demo key store on load', async () => {
    localStorage.setItem(LEGACY_API_KEYS_STORAGE_KEY, JSON.stringify([{ id: 'key-1', secretToken: 'inf_demo_live_x' }]))
    await renderApiKeys()
    expect(localStorage.getItem(LEGACY_API_KEYS_STORAGE_KEY)).toBeNull()
  })

  it('Copy explains the secret is shown only once and copies nothing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    await renderApiKeys()
    await act(async () => {
      ;(host.querySelector('.cx-key-copy-btn') as HTMLButtonElement).click()
    })
    expect(writeText).not.toHaveBeenCalled()
    expect(host.querySelector('.cx-alert--error')?.textContent).toContain('only shown once')
  })

  it('creates a key through the backend, reveals the backend secret once and stores nothing', async () => {
    vi.mocked(createBackendApiKey).mockResolvedValue({
      ok: true,
      data: { id: 'k9', name: 'Inference Microservice Key', key_prefix: 'inf_live_SSSSS', api_key: SECRET, environment: 'live', created_at: '2026-12-16T10:00:00Z' },
    } as never)
    await renderApiKeys()
    await act(async () => {
      ;(host.querySelector('.cx-add-key-btn') as HTMLButtonElement).click()
    })
    const dialog = document.body.querySelector('.cx-dialog')!
    await act(async () => {
      setInputValue(dialog.querySelector('input[placeholder="Production Backend API"]') as HTMLInputElement, 'Inference Microservice Key')
    })
    await act(async () => {
      ;(dialog.querySelector('button[type="submit"]') as HTMLButtonElement).click()
    })
    await settle()
    expect(createBackendApiKey).toHaveBeenCalledWith('Inference Microservice Key', 'live')
    const reveal = document.body.querySelector('.cx-dialog')
    expect(reveal?.textContent).toContain('Copy your new API key')
    expect(reveal?.textContent).toContain(SECRET)
    expect(storageMentionsKeys()).toBe(false)
  })

  it('revokes through the backend', async () => {
    vi.mocked(revokeBackendApiKey).mockResolvedValue({ ok: true } as never)
    await renderApiKeys()
    await act(async () => {
      ;(host.querySelector('[aria-label="Revoke Production Backend API"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(document.body.querySelector('.cx-dialog button.cx-btn--danger') as HTMLButtonElement).click()
    })
    await settle()
    expect(revokeBackendApiKey).toHaveBeenCalledWith('k1')
  })

  it('without a session: refuses instead of falling back to demo keys', async () => {
    vi.mocked(ensureFreshSession).mockResolvedValue(null as never)
    await expect(listApiKeys()).rejects.toMatchObject({ kind: 'unauthenticated' })
    await expect(createApiKey('x', 'live')).rejects.toBeInstanceOf(CustomerApiError)
    await expect(revokeApiKey('k1')).rejects.toBeInstanceOf(CustomerApiError)
    expect(createBackendApiKey).not.toHaveBeenCalled()
    expect(storageMentionsKeys()).toBe(false)
  })

  it('a backend failure is an error, not demo data', async () => {
    vi.mocked(fetchBackendApiKeys).mockResolvedValue({ ok: false, error: 'Inference API server is unreachable' } as never)
    await expect(listApiKeys()).rejects.toMatchObject({ kind: 'server' })
    vi.mocked(createBackendApiKey).mockResolvedValue({ ok: true, data: { id: 'k9', name: 'x' } } as never)
    await expect(createApiKey('x', 'live')).rejects.toMatchObject({ kind: 'server' })
  })

  it('renders quick start section with curl and python instructions', async () => {
    await renderApiKeys()
    const quickstart = host.querySelector('[aria-labelledby="cx-quickstart-title"]')
    expect(quickstart?.textContent).toContain('POST /api/v1/inference')
    expect(quickstart?.textContent).toContain('INFERXE_API_KEY')
  })
})
