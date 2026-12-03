import { afterEach, describe, expect, it, vi } from 'vitest'
import { newOrderNumber, SecureRandomUnavailableError } from '../../features/customer/data/orderNumber'
import { webcrypto } from 'node:crypto'

// What window.crypto exposes in each kind of page. randomUUID/subtle exist only in secure contexts.
const httpsCrypto = { getRandomValues: webcrypto.getRandomValues.bind(webcrypto), randomUUID: () => webcrypto.randomUUID() }
const localhostCrypto = httpsCrypto // localhost is a secure context too
const plainHttpCrypto = { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } // e.g. http://192.168.1.20:5173

afterEach(() => vi.restoreAllMocks())

describe('newOrderNumber', () => {
  it.each([
    ['HTTPS', httpsCrypto],
    ['localhost', localhostCrypto],
    ['plain HTTP (no randomUUID)', plainHttpCrypto],
  ])('works on %s with the CSPRNG and the ORD-XXXXXXXX format', (_label, impl) => {
    const random = vi.spyOn(Math, 'random')
    const value = newOrderNumber(impl as Crypto)
    expect(value).toMatch(/^ORD-[0-9A-F]{8}$/)
    expect(random).not.toHaveBeenCalled()
  })

  it('takes its bytes from getRandomValues', () => {
    const getRandomValues = vi.fn((arr: Uint8Array) => arr.fill(0xab))
    expect(newOrderNumber({ getRandomValues } as unknown as Crypto)).toBe('ORD-ABABABAB')
    expect(getRandomValues).toHaveBeenCalledTimes(1)
  })

  it('does not repeat across many draws', () => {
    const seen = new Set(Array.from({ length: 2000 }, () => newOrderNumber(plainHttpCrypto as Crypto)))
    expect(seen.size).toBe(2000)
  })

  it('refuses, with no predictable fallback, when no CSPRNG exists', () => {
    const random = vi.spyOn(Math, 'random')
    vi.stubGlobal('crypto', undefined)
    try {
      expect(() => newOrderNumber()).toThrow(SecureRandomUnavailableError)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(() => newOrderNumber({} as Crypto)).toThrow(SecureRandomUnavailableError)
    expect(random).not.toHaveBeenCalled()
  })
})
