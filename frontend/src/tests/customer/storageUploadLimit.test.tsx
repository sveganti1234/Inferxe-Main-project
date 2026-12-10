import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ensureFreshSession } from '../../lib/authStore'
import StoragePage from '../../features/customer/pages/StoragePage'
import { SESSION, jsonResponse } from './fixtures'

// The Storage page shows and pre-checks the single-upload limit the server reports (usage.max_upload_bytes):
// 50 MB in development, 500 MB in production. The server still enforces it (backend/tests/uploadLimit.test.mjs).
vi.mock('../../lib/authStore', () => ({ ensureFreshSession: vi.fn() }))

const mockSession = vi.mocked(ensureFreshSession)
const mockFetch = vi.mocked(globalThis.fetch)
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const MB = 1024 * 1024
let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  mockSession.mockReset()
  mockFetch.mockReset()
  mockSession.mockResolvedValue(SESSION)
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

async function renderWithLimit(maxUploadBytes?: number) {
  mockFetch.mockResolvedValue(jsonResponse(200, {
    ok: true,
    items: [],
    folder: '/',
    usage: {
      used_bytes: 0, total_bytes: 10737418240, available_bytes: 10737418240, total_files: 0, quota_percent: 0,
      ...(maxUploadBytes === undefined ? {} : { max_upload_bytes: maxUploadBytes }),
    },
  }))
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={['/dashboard/app/storage']}>
        <Routes><Route path="/dashboard/app/storage" element={<StoragePage />} /></Routes>
      </MemoryRouter>,
    )
  })
  await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
  const open = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Upload File'))
  await act(async () => { open?.click() })
}

async function choose(sizeBytes: number) {
  const file = new File(['x'], 'model.bin', { type: 'application/octet-stream' })
  Object.defineProperty(file, 'size', { value: sizeBytes }) // the size is all the page checks; no real 50 MB buffer
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
}

describe('Workspace Storage — upload size limit', () => {
  it('development: shows 50 MB, accepts 10 MB and exactly 50 MB, refuses more', async () => {
    await renderWithLimit(50 * MB)
    expect(document.body.textContent).toContain('Up to 50 MB per file')

    await choose(10 * MB)
    expect(document.body.textContent).not.toContain('upload limit')
    await choose(50 * MB)
    expect(document.body.textContent).not.toContain('upload limit')
    await choose(50 * MB + 1)
    expect(document.body.textContent).toContain('File exceeds the 50 MB upload limit.')
  })

  it('production: keeps 500 MB', async () => {
    await renderWithLimit(500 * MB)
    expect(document.body.textContent).toContain('Up to 500 MB per file')

    await choose(51 * MB)
    expect(document.body.textContent).not.toContain('upload limit')
    await choose(500 * MB + 1)
    expect(document.body.textContent).toContain('File exceeds the 500 MB upload limit.')
  })

  it('a server that does not report a limit keeps the previous 500 MB behaviour', async () => {
    await renderWithLimit(undefined)
    expect(document.body.textContent).toContain('Up to 500 MB per file')
  })
})
