/**
 * Security & trust page (/security): the seven sections render, every capability carries an honest status, the
 * calls to action keep their destinations, and the page makes none of the claims the platform cannot back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import Security from '../pages/Security'
import { ACCESS_CONTROLS, PRIVACY_CARDS, SECURITY_CONTROLS } from '../data/content'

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

async function render() {
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter initialEntries={['/security']}><Security /></MemoryRouter>)
  })
}

describe('Security & trust page', () => {
  it('renders the seven sections in order', async () => {
    await render()
    const text = host.textContent ?? ''
    const markers = ['least privilege', 'Who can do', 'Six layers of', 'Store the', 'six functions', 'What happens to a', 'Security starts with the right questions.']
    let last = -1
    for (const m of markers) {
      const at = text.indexOf(m)
      expect(at, m).toBeGreaterThan(last)
      last = at
    }
    for (const id of ['control', 'layers', 'privacy', 'risk', 'how', 'request-access']) expect(host.querySelector(`#${id}`), id).not.toBeNull()
  })

  it('shows a status on every capability card, including partial and pending ones', async () => {
    await render()
    const pills = [...host.querySelectorAll('.sec-status')].map((p) => p.textContent)
    // legend (3) + six controls + four privacy cards + role-based access + three access controls
    expect(pills).toHaveLength(3 + SECURITY_CONTROLS.length + PRIVACY_CARDS.length + 1 + ACCESS_CONTROLS.length)
    expect(pills).toContain('Partial')
    expect(pills).toContain('Rolling out')
    expect(SECURITY_CONTROLS.find((c) => c.title === 'Audit trail')?.status).toBe('partial')
  })

  it('makes no claims the platform cannot back', async () => {
    await render()
    // The risk register (existing RiskMatrix data) names risks of the planned architecture; it is not a claim.
    const page = host.cloneNode(true) as HTMLElement
    page.querySelectorAll('.risk').forEach((el) => el.remove())
    const text = (page.textContent ?? '').toLowerCase()
    for (const claim of ['vllm', 'with rotation', 'soc 2', 'iso 27001', 'hipaa', 'gdpr compliant', 'certified', 'encrypted at rest', 'end-to-end encrypted']) {
      expect(text, claim).not.toContain(claim)
    }
    expect(text).toContain('no certification is claimed')
    expect(text).toContain('not a certification')
  })

  it('keeps the calls to action and their destinations', async () => {
    await render()
    const links = [...host.querySelectorAll('a')].map((a) => [a.textContent?.trim(), a.getAttribute('href')])
    expect(links).toContainEqual(['Explore security', '#layers'])
    expect(links.filter(([label, href]) => label?.toLowerCase() === 'request access' && href === '/contact').length).toBeGreaterThanOrEqual(2)
  })

  it('switches the access map between roles without granting more than each role has', async () => {
    await render()
    const area = (name: string) => [...host.querySelectorAll('.sec-access__panel li')].find((li) => li.textContent?.startsWith(name))!
    const pick = (label: string) => act(async () => [...host.querySelectorAll<HTMLButtonElement>('.sec-access__role')].find((b) => b.textContent === label)!.click())
    expect(area('Own API keys').className).toBe('is-on')
    expect(area('Customers').className).not.toBe('is-on')
    await pick('Admin')
    expect(area('Customers').className).toBe('is-on')
    expect(area('Audit logs').className).not.toBe('is-on')
    expect(area('Own API keys').className).not.toBe('is-on')
    await pick('Super admin')
    expect(area('Audit logs').className).toBe('is-on')
    expect(area('Customers').className).toBe('is-on')
  })

  it('shows example risks for the selected framework function and the five request stages', async () => {
    await render()
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.sec-csfw__fn')].find((b) => b.textContent === 'Protect')!.click())
    // the panel cross-fades: the new function mounts once the old one has faded out
    await act(() => new Promise((r) => setTimeout(r, 700)))
    const panel = host.querySelector('.sec-csfw__panel')?.textContent ?? ''
    expect(panel).toContain('R-04')
    expect(panel).toContain('Credential compromise')
    const stages = [...host.querySelectorAll('.sec-journey__stop h3')].map((h) => h.textContent)
    expect(stages).toEqual(['Authentication', 'Validation', 'Routing', 'Inference', 'Response'])
  })
})
