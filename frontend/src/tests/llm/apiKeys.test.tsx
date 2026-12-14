/** LLM portal API Keys: lists the customer's real keys, shows a new secret once, revokes after confirmation. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { createBackendApiKey, fetchBackendApiKeys, revokeBackendApiKey } from '../../lib/apiKeyService'
import ApiKeysPage from '../../features/llm/pages/ApiKeysPage'

vi.mock('../../lib/apiKeyService', () => ({
  fetchBackendApiKeys: vi.fn(),
  createBackendApiKey: vi.fn(),
  revokeBackendApiKey: vi.fn(),
}))

const active = { id: 'k1', name: 'Prod', key_prefix: 'inf_live_abcde', environment: 'live', is_active: true, created_at: '2026-12-01T10:00:00Z', last_used_at: null, revoked_at: null }
const revoked = { ...active, id: 'k2', name: 'Old', key_prefix: 'inf_live_zzzzz', is_active: false, revoked_at: '2026-12-02T10:00:00Z' }

let root: Root | null = null
let host: HTMLDivElement
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)) }) }
const text = () => document.body.textContent ?? ''
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label)!
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click() }); await flush() }

beforeEach(async () => {
  vi.mocked(fetchBackendApiKeys).mockResolvedValue({ ok: true, keys: [active, revoked] as never })
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter><ApiKeysPage /></MemoryRouter>)
  })
  await flush()
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.clearAllMocks()
})

describe('LLM portal API keys', () => {
  it('lists name, prefix, last used and status; only active keys can be revoked', () => {
    const rows = [...host.querySelectorAll('tbody tr')].map((r) => r.textContent)
    expect(rows[0]).toContain('Prod')
    expect(rows[0]).toContain('inf_live_abcde…')
    expect(rows[0]).toContain('Never')
    expect(rows[0]).toContain('Active')
    expect(rows[1]).toContain('Revoked')
    expect(host.querySelectorAll('button[aria-label^="Revoke"]')).toHaveLength(1)
  })

  it('creates a named key and shows its secret once', async () => {
    const onChange = vi.fn()
    window.addEventListener('inferxe_notifications_change', onChange)
    vi.mocked(createBackendApiKey).mockResolvedValue({ ok: true, data: { id: 'k3', name: 'CI', key_prefix: 'inf_live_qqqqq', api_key: 'inf_live_SECRET', environment: 'live', created_at: '' } })
    await click(button('Create API key'))
    const input = document.getElementById('llm-key-name') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'CI')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button('Create key'))
    window.removeEventListener('inferxe_notifications_change', onChange)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(createBackendApiKey).toHaveBeenCalledWith('CI', 'live')
    expect(text()).toContain('inf_live_SECRET')
    expect(button('Done').disabled).toBe(true) // must acknowledge first
    await click(document.querySelector('.cx-check input')!)
    await click(button('Done'))
    expect(text()).not.toContain('inf_live_SECRET')
  })

  it('revokes only after confirmation', async () => {
    const onChange = vi.fn()
    window.addEventListener('inferxe_notifications_change', onChange)
    vi.mocked(revokeBackendApiKey).mockResolvedValue({ ok: true })
    await click(button('Revoke Prod'))
    expect(revokeBackendApiKey).not.toHaveBeenCalled()
    await click(button('Revoke key'))
    window.removeEventListener('inferxe_notifications_change', onChange)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(revokeBackendApiKey).toHaveBeenCalledWith('k1')
    expect(fetchBackendApiKeys).toHaveBeenCalledTimes(2)
  })

  it('does not trigger notification refresh when create or revoke fails', async () => {
    const onChange = vi.fn()
    window.addEventListener('inferxe_notifications_change', onChange)

    vi.mocked(createBackendApiKey).mockResolvedValue({ ok: false, error: 'Create failed' })
    await click(button('Create API key'))
    const input = document.getElementById('llm-key-name') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'FailKey')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button('Create key'))
    expect(onChange).not.toHaveBeenCalled()
    await click(button('Cancel'))

    vi.mocked(revokeBackendApiKey).mockResolvedValue({ ok: false, error: 'Revoke failed' })
    await click(button('Revoke Prod'))
    await click(button('Revoke key'))
    window.removeEventListener('inferxe_notifications_change', onChange)
    expect(onChange).not.toHaveBeenCalled()
  })
})
