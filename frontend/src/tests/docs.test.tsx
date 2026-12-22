/** /docs: sidebar, GPU/LLM switcher, article, search filter, "Soon" items, pager and unknown pages. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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

const sidebarLinks = () => Array.from(host.querySelectorAll('.docs-side a.docs-link')).map((a) => a.textContent)
const pager = () => Array.from(host.querySelectorAll('.docs-pager__link')).map((a) => a.lastChild?.textContent)
const tab = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('.docs-switch button')).find((b) => b.textContent === label)!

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
    await renderApp('/docs/choosing-a-gpu')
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

  it('every /docs/<slug> link in the app opens a real docs page', () => {
    const src = resolve(__dirname, '..')
    const pages = new Set(DOC_PAGES.map((p) => p.slug))
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !/(^|[\\/])tests[\\/]/.test(f))
    let links = 0
    for (const f of files)
      for (const [, slug] of readFileSync(join(src, f), 'utf8').matchAll(/['"`]\/docs\/([a-z0-9]+(?:-[a-z0-9]+)*)['"`#?]/g)) {
        links++
        expect(pages.has(slug), `${f} links to /docs/${slug}`).toBe(true)
      }
    expect(links).toBeGreaterThan(0)
  })

  it('every group is shared or belongs to gpu/llm, and slugs are unique', () => {
    for (const g of DOC_GROUPS) expect([undefined, 'gpu', 'llm']).toContain(g.product)
    const slugs = DOC_GROUPS.flatMap((g) => g.items.map((i) => i.slug))
    expect(new Set(slugs).size).toBe(slugs.length)
  })

  it('a GPU page shows GPU and shared groups only, and its pager stays in GPU docs', async () => {
    await renderApp('/docs/ssh-keys')
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'SSH keys')).toBe(true)
    expect(host.querySelector('.docs-switch .is-active')?.textContent).toBe('GPU Docs')
    const links = sidebarLinks()
    expect(links).toContain('Choosing a GPU')
    expect(links).toContain('Quick Start Guide')
    expect(links).toContain('FAQ')
    expect(links).not.toContain('Inference API')
    expect(pager()).toEqual(['Choosing a GPU', 'FAQ'])
  })

  it('an LLM page shows LLM and shared groups only, and its pager stays in LLM docs', async () => {
    await renderApp('/docs/inference-api')
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'Inference API')).toBe(true)
    expect(host.querySelector('.docs-switch .is-active')?.textContent).toBe('LLM Docs')
    const links = sidebarLinks()
    expect(links).toEqual(expect.arrayContaining(['Overview', 'Model catalogue', 'Playground', 'API keys', 'Usage & billing', 'Pricing', 'Quick Start Guide', 'Support']))
    expect(links).not.toContain('SSH keys')
    expect(pager()).toEqual(['Playground', 'API keys'])
    // Unavailable LLM features are listed as "Soon", not links.
    const soon = Array.from(host.querySelectorAll('.docs-link.is-soon')).map((el) => el.firstChild?.textContent)
    expect(soon).toEqual(expect.arrayContaining(['Fine-tuning', 'Model deployment']))
  })

  it('switching tabs from a product page opens the other product; on a shared page it keeps the page', async () => {
    await renderApp('/docs/ssh-keys')
    expect(await waitFor(() => !!host.querySelector('.docs-switch'))).toBe(true)
    await act(async () => tab('LLM Docs').click())
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'LLM portal overview')).toBe(true)

    // Shared page: the tab stays on LLM, and the pager leads into LLM docs.
    await act(async () => host.querySelector<HTMLAnchorElement>('.docs-pager__link')!.click())
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'Billing & wallet')).toBe(true)
    expect(host.querySelector('.docs-switch .is-active')?.textContent).toBe('LLM Docs')
    expect(pager()).toEqual(['Console overview', 'LLM portal overview'])

    await act(async () => tab('GPU Docs').click())
    expect(host.querySelector('.docs-title')?.textContent).toBe('Billing & wallet')
    expect(pager()).toEqual(['Console overview', 'Choosing a GPU'])
  })

  it('sends an unknown page to the quick start', async () => {
    await renderApp('/docs/nope')
    expect(await waitFor(() => host.querySelector('.docs-title')?.textContent === 'Quick Start Guide')).toBe(true)
  })
})
