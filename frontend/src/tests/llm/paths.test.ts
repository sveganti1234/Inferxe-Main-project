/** The home-page button, the sign-in redirect and the portal route agree on where the LLM portal lives. */
import { describe, it, expect } from 'vitest'
import { LLM_NAV } from '../../features/llm/navigation'
import { isLlmPortalPath, LLM_PATHS, LLM_PORTAL_LOGIN_PATH, LLM_PORTAL_PATH } from '../../features/llm/paths'
import { safeNextPath } from '../../lib/signInNext'

describe('LLM portal paths', () => {
  it('the home-page button signs in and returns to the portal', () => {
    expect(LLM_PORTAL_LOGIN_PATH).toBe('/login?next=%2Fllm')
    const next = new URLSearchParams(LLM_PORTAL_LOGIN_PATH.split('?')[1]).get('next')
    expect(safeNextPath(next)).toBe(LLM_PORTAL_PATH)
  })

  it('recognises portal paths only', () => {
    expect(isLlmPortalPath('/llm')).toBe(true)
    expect(isLlmPortalPath('/llm/chat')).toBe(true)
    expect(isLlmPortalPath('/llmx')).toBe(false)
    expect(isLlmPortalPath('/dashboard/app')).toBe(false)
  })

  it('lists Orders & History in the customer portal sidebar', () => {
    expect(LLM_PATHS.ordersHistory).toBe('/llm/orders-history')
    expect(LLM_NAV.flat().find((item) => item.to === LLM_PATHS.ordersHistory)?.label).toBe('Orders & History')
  })
})

describe('post-sign-in destination', () => {
  it('accepts only the customer console and the LLM portal', () => {
    expect(safeNextPath('/llm')).toBe('/llm')
    expect(safeNextPath('/llm/anything')).toBe('/llm/anything')
    expect(safeNextPath('/dashboard/app')).toBe('/dashboard/app')
    expect(safeNextPath('/dashboard/app/usage?range=7d')).toBe('/dashboard/app/usage?range=7d')
    expect(safeNextPath('/llmx')).toBeNull()
    expect(safeNextPath('https://evil.example/llm')).toBeNull()
    expect(safeNextPath('//evil.example')).toBeNull()
    expect(safeNextPath('/llm/../dashboard/super-admin')).toBeNull()
    expect(safeNextPath('/dashboard/super-admin')).toBeNull()
    expect(safeNextPath('/dashboard')).toBeNull()
    expect(safeNextPath('/llm\\evil')).toBeNull()
    expect(safeNextPath('')).toBeNull()
    expect(safeNextPath(null)).toBeNull()
  })
})
