import { beforeEach, vi } from 'vitest'

// Mock fetch globally
globalThis.fetch = vi.fn()

// jsdom lacks these; the homepage (also shown behind the sign-in popup) uses them.
class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }
globalThis.IntersectionObserver ??= NoopObserver as unknown as typeof IntersectionObserver
globalThis.ResizeObserver ??= NoopObserver as unknown as typeof ResizeObserver

// Every test signs in as the same fixture user: start each one with an empty page-data cache.
// Imported lazily so the cache's auth-store import never loads before a test file's vi.mock().
beforeEach(async () => {
  const { clearResourceCache } = await import('../features/customer/data/resourceCache')
  clearResourceCache()
})
