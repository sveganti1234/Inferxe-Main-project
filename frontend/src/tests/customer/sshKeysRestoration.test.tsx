import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import SshKeysPage, { LEGACY_SSH_STORAGE_KEY } from '../../features/customer/pages/SshKeysPage'
import * as sshKeyService from '../../lib/sshKeyService'
import type { BackendSshKey } from '../../lib/sshKeyService'
import { WorkspaceProvider } from '../../features/customer/data/WorkspaceContext'
import type { CustomerWorkspace } from '../../features/customer/data/types'

const mockWorkspace: CustomerWorkspace = {
  customer: { id: 'cust-1', name: 'Test Customer', email: 'customer@example.test', status: 'active' },
  profile: {
    id: 'prof-1',
    customer_id: 'cust-1',
    user_id: 'usr-1',
    full_name: 'Test Customer',
    email: 'customer@example.test',
    avatar_url: null,
    is_active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  organizations: [],
  wallet_accounts: [{ id: 'w-1', balance: 10000, currency: 'INR' }],
  deployments: [],
  instances: [],
  user_access_policies: [],
  gpu_providers: [],
  saved_gpu_listings: [],
  gpu_listings: [],
  inference_requests: [],
}

// Keys as the backend returns them (real UUIDs, server fingerprints).
const BACKEND_KEYS: BackendSshKey[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Workstation ed25519',
    public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO9w8z7Y6x5W4v3U2t1S0rQpOnMlKjIhGfEdCbA workstation@inferxe',
    fingerprint: 'SHA256:7mP4e2x9...yK9',
    key_type: 'ssh-ed25519',
    created_at: '2026-10-02T06:00:00Z',
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'CI/CD Deployer key',
    public_key: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC8v1e4X7g8H9jK3mN5pQrStUvWxYz0123456789 deployer@inferxe-ci',
    fingerprint: 'SHA256:3aF8x11q...9wQ',
    key_type: 'ssh-rsa',
    created_at: '2026-10-08T06:00:00Z',
  },
]

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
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
  vi.restoreAllMocks()
})

const mockList = (keys: BackendSshKey[] = BACKEND_KEYS) =>
  vi.spyOn(sshKeyService, 'fetchBackendSshKeys').mockResolvedValue({ ok: true, keys })

const renderSshKeys = async () => {
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={['/dashboard/app/ssh-keys']}>
        <WorkspaceProvider loader={async () => mockWorkspace}>
          <Routes>
            <Route path="/dashboard/app/ssh-keys" element={<SshKeysPage />} />
          </Routes>
        </WorkspaceProvider>
      </MemoryRouter>
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })
}

const rows = () => host.querySelectorAll('.cx-ssh-table tbody tr')

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

async function submitNewKey(name: string, key: string) {
  await act(async () => {
    (host.querySelector('.cx-add-ssh-btn') as HTMLButtonElement).click()
  })
  await act(async () => {
    setInputValue(host.querySelector('#cx-ssh-name-input') as HTMLInputElement, name)
    setInputValue(host.querySelector('#cx-ssh-key-input') as HTMLTextAreaElement, key)
    ;(host.querySelector('.cx-ssh-modal-actions button[type="submit"]') as HTMLButtonElement).click()
  })
}

async function confirmRemoveFirstKey() {
  await act(async () => {
    (host.querySelectorAll('.cx-ssh-btn--remove')[0] as HTMLButtonElement).click()
  })
  await act(async () => {
    (host.querySelector('.cx-ssh-modal-actions button.cx-btn--danger') as HTMLButtonElement).click()
  })
}

describe('SSH Public Keys Vault Feature', () => {
  it('renders breadcrumb, page header, description, and backlink', async () => {
    mockList()
    await renderSshKeys()

    const breadcrumb = host.querySelector('.cx-page-breadcrumb')
    expect(breadcrumb?.textContent).toContain('Customer Portal')
    expect(breadcrumb?.textContent).toContain('SSH Public Keys')

    const header = host.querySelector('.cx-page-header')
    expect(header?.querySelector('h1')?.textContent).toBe('SSH Public Keys')
    expect(header?.textContent).toContain('Register the SSH public keys your GPU deployments accept.')
    expect(header?.textContent).not.toMatch(/demo/i)

    const backlink = header?.querySelector('a')
    expect(backlink?.textContent).toContain('Back to overview')
    expect(backlink?.getAttribute('href')).toBe('/dashboard/app')
  })

  it('renders section toolbar and sovereign security notice', async () => {
    mockList()
    await renderSshKeys()

    const toolbar = host.querySelector('.cx-ssh-toolbar')
    expect(toolbar).not.toBeNull()
    expect(toolbar?.querySelector('h2')?.textContent).toBe('SSH Public Keys Vault')
    expect(toolbar?.textContent).toContain(
      'Register public keys to enable secure terminal and container shell pairing with dedicated GPU nodes.'
    )

    const notice = host.querySelector('.cx-ssh-notice')
    expect(notice?.textContent).toContain('Sovereign Security Notice:')
    expect(notice?.textContent).toContain('Never upload private keys.')
    expect(notice?.textContent).not.toMatch(/stored locally|demo session/i)
  })

  it('renders the keys the backend returns', async () => {
    mockList()
    await renderSshKeys()

    expect(rows().length).toBe(2)
    expect(rows()[0].textContent).toContain('Workstation ed25519')
    expect(rows()[0].textContent).toContain(BACKEND_KEYS[0].id)
    expect(rows()[0].textContent).toContain('SHA256:7mP4e2x9...yK9')
    expect(rows()[0].textContent).toContain('02 Oct 2026')
    expect(rows()[1].textContent).toContain('CI/CD Deployer key')
    expect(rows()[1].textContent).toContain('SHA256:3aF8x11q...9wQ')
    expect(rows()[1].textContent).toContain('08 Oct 2026')
    expect(host.querySelector('.cx-ssh-table-head')?.textContent).toContain('2 keys')
  })

  it('shows a loading state until the backend answers', async () => {
    let answer: (v: Awaited<ReturnType<typeof sshKeyService.fetchBackendSshKeys>>) => void = () => {}
    vi.spyOn(sshKeyService, 'fetchBackendSshKeys').mockReturnValue(new Promise((r) => { answer = r }))
    await renderSshKeys()

    expect(host.textContent).toContain('Loading your SSH keys…')
    expect(rows().length).toBe(0)
    expect(host.textContent).not.toContain('No SSH Keys Configured')

    await act(async () => {
      answer({ ok: true, keys: BACKEND_KEYS })
    })
    expect(host.textContent).not.toContain('Loading your SSH keys…')
    expect(rows().length).toBe(2)
  })

  it('a customer with no keys sees the empty state, never demo keys', async () => {
    mockList([])
    await renderSshKeys()

    expect(rows().length).toBe(0)
    expect(host.textContent).toContain('No SSH Keys Configured')
    expect(host.textContent).not.toContain('Workstation ed25519')
    expect(host.textContent).not.toContain('CI/CD Deployer key')
    expect(host.querySelector('.cx-ssh-table-head')?.textContent).toContain('0 keys')
  })

  it('ignores and clears keys a previous session left in browser storage', async () => {
    localStorage.setItem(LEGACY_SSH_STORAGE_KEY, JSON.stringify([{ id: 'ssh-1', name: 'Another account key' }]))
    mockList([])
    await renderSshKeys()

    expect(host.textContent).not.toContain('Another account key')
    expect(localStorage.getItem(LEGACY_SSH_STORAGE_KEY)).toBeNull()
  })

  it('shows the load error with a working Retry, not an empty or invented list', async () => {
    const list = vi
      .spyOn(sshKeyService, 'fetchBackendSshKeys')
      .mockResolvedValueOnce({ ok: false, error: 'Failed to fetch SSH keys from backend.' })
      .mockResolvedValueOnce({ ok: true, keys: BACKEND_KEYS })
    await renderSshKeys()

    expect(host.querySelector('.cx-ssh-load-error')?.textContent).toContain('Failed to fetch SSH keys from backend.')
    expect(host.textContent).not.toContain('No SSH Keys Configured')
    expect(rows().length).toBe(0)

    await act(async () => {
      (host.querySelector('.cx-ssh-load-error button') as HTMLButtonElement).click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(list).toHaveBeenCalledTimes(2)
    expect(host.querySelector('.cx-ssh-load-error')).toBeNull()
    expect(rows().length).toBe(2)
  })

  it('copies key to clipboard when Copy action is clicked', async () => {
    mockList()
    await renderSshKeys()

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    await act(async () => {
      (host.querySelectorAll('.cx-ssh-btn--copy')[0] as HTMLButtonElement).click()
    })

    expect(writeText).toHaveBeenCalledWith(BACKEND_KEYS[0].public_key)
    expect(host.textContent).toContain('Public SSH key for "Workstation ed25519" copied to clipboard.')
  })

  it('rejects a private key, then adds a key exactly as the backend confirms it', async () => {
    mockList()
    const confirmed: BackendSshKey = {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'My Key',
      public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGitHubTestKey123 user@inferxe',
      fingerprint: 'SHA256:server',
      key_type: 'ssh-ed25519',
      created_at: '2026-11-26T00:00:00Z',
    }
    const createSpy = vi.spyOn(sshKeyService, 'createBackendSshKey').mockResolvedValue({ ok: true, data: confirmed })
    await renderSshKeys()

    await submitNewKey('My Key', '-----BEGIN OPENSSH PRIVATE KEY-----')
    expect(host.textContent).toContain('Private keys are strictly forbidden.')
    expect(createSpy).not.toHaveBeenCalled()

    await act(async () => {
      setInputValue(host.querySelector('#cx-ssh-key-input') as HTMLTextAreaElement, confirmed.public_key)
      ;(host.querySelector('.cx-ssh-modal-actions button[type="submit"]') as HTMLButtonElement).click()
    })

    expect(createSpy).toHaveBeenCalledWith('My Key', confirmed.public_key)
    expect(host.textContent).toContain('Successfully registered public SSH key "My Key".')
    expect(rows().length).toBe(3)
    expect(rows()[0].textContent).toContain('My Key')
    expect(rows()[0].textContent).toContain(confirmed.id)
    expect(rows()[0].textContent).toContain('SHA256:server')
  })

  it('does not list a key the backend rejected', async () => {
    mockList()
    vi.spyOn(sshKeyService, 'createBackendSshKey').mockResolvedValue({ ok: false, error: 'Invalid SSH public key format.' })
    await renderSshKeys()

    await submitNewKey('Bad Key', 'ssh-ed25519 not-a-key')
    expect(host.textContent).toContain('Invalid SSH public key format.')
    expect(host.textContent).not.toContain('Successfully registered')
    expect(rows().length).toBe(2)
  })

  it('opens remove dialog and deletes an SSH key on confirmation', async () => {
    mockList()
    const del = vi.spyOn(sshKeyService, 'deleteBackendSshKey').mockResolvedValue({ ok: true })
    await renderSshKeys()

    await act(async () => {
      (host.querySelectorAll('.cx-ssh-btn--remove')[0] as HTMLButtonElement).click()
    })
    expect(host.textContent).toContain('Remove SSH Key')
    expect(host.textContent).toContain('Are you sure you want to remove public key Workstation ed25519')
    await act(async () => {
      (host.querySelector('.cx-ssh-modal-actions button.cx-btn--danger') as HTMLButtonElement).click()
    })

    expect(del).toHaveBeenCalledWith(BACKEND_KEYS[0].id)
    expect(host.textContent).toContain('Removed SSH key "Workstation ed25519".')
    expect(rows().length).toBe(1)
    expect(rows()[0].textContent).toContain('CI/CD Deployer key')
    expect(host.querySelector('.cx-ssh-table-head')?.textContent).toContain('1 key')
  })

  it('drops a key the backend no longer has (already removed)', async () => {
    mockList()
    vi.spyOn(sshKeyService, 'deleteBackendSshKey').mockResolvedValue({ ok: false, notFound: true, error: 'SSH key not found.' })
    await renderSshKeys()

    await confirmRemoveFirstKey()
    expect(host.textContent).toContain('Removed SSH key "Workstation ed25519".')
    expect(rows().length).toBe(1)
  })

  it('keeps a key listed and reports the error when the backend delete fails', async () => {
    mockList()
    vi.spyOn(sshKeyService, 'deleteBackendSshKey').mockResolvedValue({ ok: false, error: 'Failed to delete SSH key.' })
    await renderSshKeys()

    await confirmRemoveFirstKey()
    expect(host.textContent).toContain('Failed to delete SSH key.')
    expect(host.textContent).not.toContain('Removed SSH key')
    expect(rows().length).toBe(2)
  })
})
