/**
 * Order numbers are UNIQUE in the database, so they come from the CSPRNG: 4 random bytes as 8 hex characters.
 * crypto.getRandomValues works on plain-HTTP pages too; crypto.randomUUID only exists in secure contexts
 * (HTTPS, localhost), so using it broke checkout on a LAN address. There is deliberately no Math.random fallback.
 */
export class SecureRandomUnavailableError extends Error {
  constructor() {
    super('This browser cannot generate a secure order number. Please use an up-to-date browser.')
    this.name = 'SecureRandomUnavailableError'
  }
}

export function newOrderNumber(cryptoImpl: Pick<Crypto, 'getRandomValues'> | undefined = globalThis.crypto): string {
  if (typeof cryptoImpl?.getRandomValues !== 'function') throw new SecureRandomUnavailableError()
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(4))
  return `ORD-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`
}
