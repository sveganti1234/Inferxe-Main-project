import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ensureFreshSession } from '../../lib/authStore'
import {
  DIRECT_UPLOAD_MAX_BYTES,
  uploadStorageFileViaSignedUrl,
} from '../../features/customer/data/serviceClients'
import { CustomerApiError } from '../../features/customer/data/http'
import { SESSION, jsonResponse } from './fixtures'

vi.mock('../../lib/authStore', () => ({ ensureFreshSession: vi.fn() }))

const mockSession = vi.mocked(ensureFreshSession)
const mockFetch = vi.mocked(globalThis.fetch)
const SIGNED = 'https://project.supabase.example/storage/v1/object/upload/sign/workspace-files/sub/data/big.csv?token=t'

const bigFile = () => new File([new Uint8Array(DIRECT_UPLOAD_MAX_BYTES + 1)], 'big.csv', { type: 'text/csv' })
const headersOf = (i: number) => new Headers((mockFetch.mock.calls[i][1] as RequestInit).headers)
const jsonBody = (i: number) => JSON.parse(String((mockFetch.mock.calls[i][1] as RequestInit).body))

beforeEach(() => {
  mockSession.mockReset()
  mockFetch.mockReset()
  mockSession.mockResolvedValue(SESSION)
})

describe('workspace upload through a signed URL', () => {
  it('asks for a URL with the size and names, sends the file to Storage without Inferxe credentials, then registers it', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, signed_url: SIGNED, path: 'sub/data/big.csv' }))
      .mockResolvedValueOnce(new Response('{"Key":"workspace-files/sub/data/big.csv"}', { status: 200 }))
      .mockResolvedValueOnce(jsonResponse(201, { ok: true, item: { id: 'f1', name: 'big.csv', size_bytes: 8193 } }))

    const item = await uploadStorageFileViaSignedUrl('/data', bigFile())
    expect(item.id).toBe('f1')

    expect(String(mockFetch.mock.calls[0][0])).toContain('/api/customer/storage/signed-url')
    expect(jsonBody(0)).toEqual({ bucket: 'workspace-files', action: 'upload', folder_path: '/data', name: 'big.csv', size_bytes: DIRECT_UPLOAD_MAX_BYTES + 1 })

    expect(mockFetch.mock.calls[1][0]).toBe(SIGNED)
    expect((mockFetch.mock.calls[1][1] as RequestInit).method).toBe('PUT')
    expect(headersOf(1).get('authorization')).toBeNull() // the customer's Cognito token never goes to Storage
    expect((mockFetch.mock.calls[1][1] as RequestInit).body).toBeInstanceOf(FormData)

    expect(String(mockFetch.mock.calls[2][0])).toContain('/api/customer/storage/register-file')
    const registered = jsonBody(2)
    expect(registered).toEqual({ folder_path: '/data', name: 'big.csv', storage_path: 'sub/data/big.csv', mime_type: 'text/csv' })
    expect(registered).not.toHaveProperty('size_bytes') // the server reads the size from Storage
  })

  it('registers nothing when the Storage upload fails', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(200, { ok: true, signed_url: SIGNED, path: 'sub/data/big.csv' }))
      .mockResolvedValueOnce(new Response('{"error":"Payload too large"}', { status: 413 }))
    await expect(uploadStorageFileViaSignedUrl('/data', bigFile())).rejects.toMatchObject({ message: 'File exceeds the storage upload size limit.' })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('surfaces the server refusal (quota, or 016 not applied) without uploading', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(503, { ok: false, error: 'Storage usage cannot be verified right now. Please try again later.' }))
    await expect(uploadStorageFileViaSignedUrl('/data', bigFile())).rejects.toBeInstanceOf(CustomerApiError)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('refuses empty files before any request', async () => {
    await expect(uploadStorageFileViaSignedUrl('/', new File([], 'empty.bin'))).rejects.toBeInstanceOf(CustomerApiError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
