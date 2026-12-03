/** /docs: sidebar, article, search filter, "Soon" items and unknown pages. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { DOC_GROUPS, DOC_PAGES } from '../data/docs'
import { jsonResponse } from './customer/fixtures'

let root: Root | null = null
let host: HTMLDivElement

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500 && !check(); i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
  return check()
}

async function renderApp(path: string) {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>)
  })
}

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo
  class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } }
  vi.stubGlobal('IntersectionObserver', NoopObserver)
  vi.stubGlobal('ResizeObserver', NoopObserver)
  vi.mocked(globalThis.fetch).mockReset()
  vi.mocked(globalThis.fetch).mockImplementation(async () => jsonResponse(404, { ok: false }))
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})

describe('docs', () => {
  it('every sidebar page that is not "soon" has content, and soon items have none', () => {
    const slugs = new Set(DOC_PAGES.map((p) => p.slug))
    for (const g of DOC_GROUPS)
      for (const i of g.items) expect(slugs.has(i.slug)).toBe(!i.soon)
  })

  it('every page has a screenshot, and every screenshot file exists in public/', () => {
    for (const page of DOC_PAGES) {
      const shots = page.sections.flatMap((s) => s.blocks).flatMap((b) => ('shot' in b ? [b.shot] : []))
      expect(shots.length, page.slug).toBeGreaterThan(0)
      for (const src of shots) expect(existsSync(resolve(__dirname, '../../public', `.${src}`)), src).toBe(true)
    }
  })

  it('renders the quick start with steps, sidebar and on-this-page', async () => {
    await renderApp('/docs')
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'Quick Start Guide')).toBe(true)
    expect(host.querySelectorAll('.docs-step').length).toBe(7)
    expect(host.querySelector('.docs-link.is-active')?.textContent).toBe('Quick Start Guide')
    expect(host.querySelectorAll('.docs-toc button').length).toBe(7)
    // "Soon" items are not links.
    const soon = Array.from(host.querySelectorAll('.docs-link.is-soon'))
    expect(soon.length).toBeGreaterThan(0)
    expect(soon.every((el) => el.tagName !== 'A')).toBe(true)
  })

  it('filters the sidebar by search', async () => {
    await renderApp('/docs/inference-api')
    expect(await waitFor(() => !!host.querySelector('.docs-search input'))).toBe(true)
    const input = host.querySelector<HTMLInputElement>('.docs-search input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'ssh')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const links = Array.from(host.querySelectorAll('.docs-side .docs-link')).map((a) => a.textContent)
    expect(links).toEqual(['SSH keys'])
  })

  it('sends an unknown page to the quick start', async () => {
    await renderApp('/docs/nope')
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'Quick Start Guide')).toBe(true)
  })
})
