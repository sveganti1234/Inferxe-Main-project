/** Public LLM Portal page (/llm-portal): the four steps render as the scroll story and the CTAs reach the portal. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import LlmPortal from '../pages/LlmPortal'
import Platform from '../pages/Platform'
import HowItWorks from '../pages/HowItWorks'
import Gpus from '../pages/Gpus'
import Home from '../pages/Home'

let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } } as unknown as typeof IntersectionObserver
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  host.remove()
})

describe('LLM Portal page', () => {
  it('shows the four steps as the animated story, not boxes', async () => {
    await act(async () => {
      root = createRoot(host)
      root.render(<MemoryRouter initialEntries={['/llm-portal']}><LlmPortal /></MemoryRouter>)
    })
    const steps = [...host.querySelectorAll('.hw-story__steps h3')].map((h) => h.textContent)
    expect(steps).toEqual(['Sign in', 'Add credit', 'Try a model', 'Call the API'])
    expect(host.querySelector('.hw-stage__head')?.textContent).toContain('Step 1 of 4')
    expect(host.querySelector('a[href="/llm/models"]')).toBeTruthy()
    expect(host.querySelectorAll('.pf-tiles--3 .pf-tile__screen')).toHaveLength(6)
  })

  it.each([
    ['Platform', Platform, 'Call an LLM'],
    ['How it works', HowItWorks, 'Charge only what was used'],
    ['GPU catalogue', Gpus, 'Call an LLM'],
    ['Home', Home, 'Call an LLM'],
  ])('the %s page explains the LLM side too', async (_name, Page, marker) => {
    await act(async () => {
      root = createRoot(host)
      root.render(<MemoryRouter><Page /></MemoryRouter>)
    })
    expect(host.textContent).toContain(marker)
    expect(host.querySelector('a[href="/llm-portal"]')).toBeTruthy()
    if (Page === Platform) expect(host.querySelectorAll('.pf-tiles--3 .pf-tile__screen')).toHaveLength(6)
  })
})
