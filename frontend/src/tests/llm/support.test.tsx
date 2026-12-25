import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MemoryRouter, Outlet, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom'
import { CustomerApiError } from '../../features/customer/data/http'
import type { SupportMessage, SupportThread, SupportTicket } from '../../features/llm/data/supportClient'
import {
  createSupportTicket,
  fetchSupportTicket,
  fetchSupportTickets,
  replyToSupportTicket,
} from '../../features/llm/data/supportClient'
import SupportPage from '../../features/llm/pages/SupportPage'
import { SUPPORT_CONTACT, telHref } from '../../features/llm/data/supportContact'

vi.mock('../../features/llm/data/supportClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/llm/data/supportClient')>()),
  fetchSupportTickets: vi.fn(),
  fetchSupportTicket: vi.fn(),
  createSupportTicket: vi.fn(),
  replyToSupportTicket: vi.fn(),
}))

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const ticket = (id: string, fields: Partial<SupportTicket> = {}): SupportTicket => ({
  id, subject: `Ticket ${id.slice(0, 4)}`, category: 'billing', status: 'open',
  createdAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z', ...fields,
})
const message = (id: string, authorType: SupportMessage['authorType'], body: string, createdAt: string): SupportMessage =>
  ({ id, authorType, body, createdAt })
const thread = (t: SupportTicket, messages: SupportMessage[] = [message('m1', 'customer', 'First message', '2026-12-20T10:00:00Z')]): SupportThread =>
  ({ ticket: t, messages })

let root: Root | null = null
let host: HTMLDivElement
let navigate: NavigateFunction
let location = ''
function Probe() {
  navigate = useNavigate()
  const l = useLocation()
  location = `${l.pathname}${l.search}`
  return null
}
const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}
async function render(path = '/llm/support') {
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(<MemoryRouter initialEntries={[path]}><Probe /><SupportPage /></MemoryRouter>)
  })
  await flush()
}
const text = () => host.textContent ?? ''
const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector)
const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim().includes(label)) as HTMLButtonElement | undefined
const field = (label: string) => {
  const el = [...host.querySelectorAll('label')].find((l) => l.textContent === label)
  return host.querySelector<HTMLInputElement>(`#${CSS.escape(el!.htmlFor)}`)!
}
async function type(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : el instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}
const click = async (el: HTMLElement | undefined) => { await act(async () => { el!.click() }); await flush() }
const submitForm = async () => {
  await act(async () => { $<HTMLFormElement>('form')!.requestSubmit() })
  await flush()
}
async function fillNewTicket(subject = 'API key not working', category = 'api_keys', body = 'My key returns 401.') {
  await type(field('Subject'), subject)
  await type(field('Category') as unknown as HTMLSelectElement, category)
  await type(field('Message') as unknown as HTMLTextAreaElement, body)
}

beforeEach(() => {
  vi.mocked(fetchSupportTickets).mockReset().mockResolvedValue([])
  vi.mocked(fetchSupportTicket).mockReset()
  vi.mocked(createSupportTicket).mockReset()
  vi.mocked(replyToSupportTicket).mockReset()
  HTMLFormElement.prototype.requestSubmit ??= function (this: HTMLFormElement) {
    this.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  host.remove()
})

describe('Support page: list states', () => {
  it('keeps the h1 "Support" and shows loading, then the tickets with status and category', async () => {
    let resolve!: (rows: SupportTicket[]) => void
    vi.mocked(fetchSupportTickets).mockReturnValue(new Promise((r) => { resolve = r }))
    await render()
    expect($('h1')!.textContent).toBe('Support')
    expect(text()).toContain('Loading your support tickets')

    await act(async () => resolve([ticket(ID_A, { subject: 'Invoice missing', status: 'in_progress' }), ticket(ID_B, { status: 'resolved', category: 'models' })]))
    await flush()
    const rows = [...host.querySelectorAll('.llm-support__ticket')].map((r) => r.textContent)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('Invoice missing')
    expect(rows[0]).toContain('In progress')
    expect(rows[0]).toContain('Billing')
    expect(rows[1]).toContain('Resolved')
    expect(rows[1]).toContain('Models')
    expect(text()).toContain('2 tickets')
  })

  it('shows the empty state; "Create a ticket" focuses the subject field', async () => {
    await render()
    expect(text()).toContain('No support tickets yet')
    await click(button('Create a ticket'))
    await flush()
    expect(document.activeElement).toBe(field('Subject'))
  })

  it('shows a load error with a retry that loads again', async () => {
    vi.mocked(fetchSupportTickets).mockRejectedValueOnce(new CustomerApiError('unavailable', 'Support is down.', 503))
    await render()
    expect($('[role="alert"]')!.textContent).toContain('Support is down.')
    vi.mocked(fetchSupportTickets).mockResolvedValueOnce([ticket(ID_A)])
    await click(button('Try again'))
    expect(fetchSupportTickets).toHaveBeenCalledTimes(2)
    expect(host.querySelectorAll('.llm-support__ticket')).toHaveLength(1)
  })

  it('shows a friendly unavailable message for SUPPORT_NOT_READY without leaking internals and preserves the form', async () => {
    vi.mocked(fetchSupportTickets).mockRejectedValueOnce(
      new CustomerApiError('unavailable', 'Support tickets are not yet available. Please try again later.', 503, 'SUPPORT_NOT_READY'),
    )
    await render()
    expect(text()).toContain('Support tickets are not yet available')
    expect(text()).toContain('Our support ticket system is currently being set up.')
    expect(text()).not.toContain('PGRST205')
    expect(text()).not.toContain('050')
    expect(text()).not.toContain('support_tickets')
    expect(field('Subject')).toBeTruthy()
    expect($('[role="alert"]')).toBeNull()
  })
})

describe('Support page: creating a ticket', () => {
  it('validates before sending, with errors as alerts', async () => {
    await render()
    await type(field('Subject'), 'Hi')
    await submitForm()
    const alerts = [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent)
    expect(alerts).toEqual(['Enter a subject of 3 to 200 characters.', 'Choose a category.', 'Describe the problem.'])
    expect(field('Subject').getAttribute('aria-invalid')).toBe('true')
    expect(createSupportTicket).not.toHaveBeenCalled()
  })

  it('shows character counts', async () => {
    await render()
    await type(field('Message') as unknown as HTMLTextAreaElement, 'Hello')
    expect(text()).toContain('5/5000 characters')
    expect(text()).toContain('0/200 characters')
  })

  it('sends once on a double submit, then opens the new ticket with a success message', async () => {
    let resolve!: (value: SupportThread & { duplicate: boolean }) => void
    vi.mocked(createSupportTicket).mockReturnValue(new Promise((r) => { resolve = r }))
    await render()
    await fillNewTicket('  API key not working  ')
    await act(async () => {
      $<HTMLFormElement>('form')!.requestSubmit()
      $<HTMLFormElement>('form')!.requestSubmit()
    })
    expect(createSupportTicket).toHaveBeenCalledTimes(1)
    expect(createSupportTicket).toHaveBeenCalledWith({ subject: 'API key not working', category: 'api_keys', message: 'My key returns 401.' })
    expect(button('Sending')!.disabled).toBe(true)

    const created = ticket(ID_A, { subject: 'API key not working', category: 'api_keys' })
    await act(async () => resolve({ ...thread(created, [message('m1', 'customer', 'My key returns 401.', created.createdAt)]), duplicate: false }))
    await flush()
    expect(location).toBe(`/llm/support?ticket=${ID_A}`)
    expect(text()).toContain('Ticket created.')
    expect($('#llm-support-detail-title')!.textContent).toBe('API key not working')
    expect($('.llm-support__ticket')!.textContent).toContain('API key not working')
    expect(fetchSupportTicket).not.toHaveBeenCalled() // the page already holds the new thread
  })

  it('opens the existing ticket for a duplicate submission', async () => {
    vi.mocked(createSupportTicket).mockResolvedValue({ ...thread(ticket(ID_A)), duplicate: true })
    await render()
    await fillNewTicket()
    await submitForm()
    expect(text()).toContain('You already sent this ticket')
    expect(location).toBe(`/llm/support?ticket=${ID_A}`)
  })

  it('shows the open-ticket limit (429) and keeps what was typed', async () => {
    vi.mocked(createSupportTicket).mockRejectedValue(new CustomerApiError('bad_request', 'You can have at most 10 open tickets.', 429))
    await render()
    await fillNewTicket()
    await submitForm()
    expect($('[role="alert"]')!.textContent).toContain('You can have at most 10 open tickets.')
    expect(field('Subject').value).toBe('API key not working')
    expect(button('Submit ticket')!.disabled).toBe(false)
  })
})

describe('Support page: ticket details and navigation', () => {
  it('opens a ticket from the list (URL updates), shows the conversation oldest first, and Back returns', async () => {
    vi.mocked(fetchSupportTickets).mockResolvedValue([ticket(ID_A, { subject: 'Slow responses' })])
    vi.mocked(fetchSupportTicket).mockResolvedValue(thread(ticket(ID_A, { subject: 'Slow responses' }), [
      message('m1', 'customer', 'It is slow', '2026-12-20T10:00:00Z'),
      message('m2', 'admin', 'Looking into it', '2026-12-20T11:00:00Z'),
    ]))
    await render()
    await click($('.llm-support__ticket') as HTMLElement)
    expect(location).toBe(`/llm/support?ticket=${ID_A}`)
    expect(fetchSupportTicket).toHaveBeenCalledWith(ID_A, expect.any(AbortSignal))
    const items = [...host.querySelectorAll('ol[aria-label="Conversation"] > li')]
    expect(items.map((li) => li.querySelector('strong')!.textContent)).toEqual(['You', 'Inferxe Support'])
    expect(items.map((li) => li.querySelector('.llm-support__message-body')!.textContent)).toEqual(['It is slow', 'Looking into it'])
    expect(items[0].querySelector('time')!.getAttribute('dateTime')).toBe('2026-12-20T10:00:00Z')
    expect($('.llm-support__ticket')!.getAttribute('aria-current')).toBe('true')
    expect(document.activeElement).toBe($('#llm-support-detail-title'))

    await act(async () => navigate(-1))
    await flush()
    expect(location).toBe('/llm/support')
    expect(text()).toContain('Open a support ticket')
  })

  it('treats an invalid ticket id as not found without calling the API', async () => {
    await render('/llm/support?ticket=not-a-uuid')
    expect(text()).toContain('Ticket not found')
    expect(fetchSupportTicket).not.toHaveBeenCalled()
    await click(button('Back to support'))
    expect(location).toBe('/llm/support')
  })

  it('shows not found when the API answers 404 (unknown or another customer\'s ticket)', async () => {
    vi.mocked(fetchSupportTicket).mockRejectedValue(new CustomerApiError('not_found', 'Support ticket not found.', 404))
    await render(`/llm/support?ticket=${ID_B}`)
    expect(text()).toContain('Ticket not found')
  })

  it('shows a load error for the ticket with a retry', async () => {
    vi.mocked(fetchSupportTicket).mockRejectedValueOnce(new CustomerApiError('network', 'Offline.'))
    await render(`/llm/support?ticket=${ID_A}`)
    expect(text()).toContain('Offline.')
    vi.mocked(fetchSupportTicket).mockResolvedValueOnce(thread(ticket(ID_A)))
    await click(button('Try again'))
    expect($('#llm-support-detail-title')!.textContent).toBe(ticket(ID_A).subject)
  })

  it('renders message bodies as plain text, never HTML', async () => {
    vi.mocked(fetchSupportTicket).mockResolvedValue(thread(ticket(ID_A), [message('m1', 'customer', '<img src=x onerror=alert(1)><script>bad()</script>', '2026-12-20T10:00:00Z')]))
    await render(`/llm/support?ticket=${ID_A}`)
    const body = $('.llm-support__message-body')!
    expect(body.textContent).toBe('<img src=x onerror=alert(1)><script>bad()</script>')
    expect(body.querySelector('img, script')).toBeNull()
  })
})

describe('Support page: replies', () => {
  it('appends a reply, clears the box and updates the status', async () => {
    vi.mocked(fetchSupportTickets).mockResolvedValue([ticket(ID_A)])
    vi.mocked(fetchSupportTicket).mockResolvedValue(thread(ticket(ID_A)))
    vi.mocked(replyToSupportTicket).mockResolvedValue({
      ticket: ticket(ID_A, { status: 'in_progress', updatedAt: '2026-12-22T10:00:00Z' }),
      message: message('m2', 'customer', 'More detail', '2026-12-22T10:00:00Z'),
    })
    await render(`/llm/support?ticket=${ID_A}`)
    await type(field('Your reply') as unknown as HTMLTextAreaElement, '  More detail ')
    await submitForm()
    expect(replyToSupportTicket).toHaveBeenCalledWith(ID_A, 'More detail')
    expect([...host.querySelectorAll('.llm-support__message-body')].map((b) => b.textContent)).toEqual(['First message', 'More detail'])
    expect(field('Your reply').value).toBe('')
    expect($('.llm-support__ticket')!.textContent).toContain('In progress')
  })

  it('keeps the typed reply when sending fails, and refuses an empty reply', async () => {
    vi.mocked(fetchSupportTicket).mockResolvedValue(thread(ticket(ID_A)))
    vi.mocked(replyToSupportTicket).mockRejectedValue(new CustomerApiError('unavailable', 'Try again shortly.', 503))
    await render(`/llm/support?ticket=${ID_A}`)
    await submitForm()
    expect($('[role="alert"]')!.textContent).toBe('Write a reply first.')
    expect(replyToSupportTicket).not.toHaveBeenCalled()

    await type(field('Your reply') as unknown as HTMLTextAreaElement, 'Still broken')
    await submitForm()
    expect($('[role="alert"]')!.textContent).toBe('Try again shortly.')
    expect(field('Your reply').value).toBe('Still broken')
  })

  it('tells the customer that replying reopens a resolved ticket', async () => {
    vi.mocked(fetchSupportTicket).mockResolvedValue(thread(ticket(ID_A, { status: 'resolved' })))
    await render(`/llm/support?ticket=${ID_A}`)
    expect(text()).toContain('Replying reopens it.')
    expect(field('Your reply')).toBeTruthy()
  })

  it('hides the reply form on a closed ticket', async () => {
    vi.mocked(fetchSupportTicket).mockResolvedValue(thread(ticket(ID_A, { status: 'closed' })))
    await render(`/llm/support?ticket=${ID_A}`)
    expect(text()).toContain('This ticket is closed.')
    expect(host.querySelector('textarea')).toBeNull()
    expect(text()).toContain('Closed')
  })

  it('reloads the ticket and shows it closed when the server answers 409', async () => {
    vi.mocked(fetchSupportTickets).mockResolvedValue([ticket(ID_A)])
    vi.mocked(fetchSupportTicket).mockResolvedValueOnce(thread(ticket(ID_A)))
    vi.mocked(replyToSupportTicket).mockRejectedValue(new CustomerApiError('bad_request', 'This ticket is closed.', 409))
    await render(`/llm/support?ticket=${ID_A}`)
    vi.mocked(fetchSupportTicket).mockResolvedValueOnce(thread(ticket(ID_A, { status: 'closed' })))
    await type(field('Your reply') as unknown as HTMLTextAreaElement, 'Hello?')
    await submitForm()
    expect(fetchSupportTicket).toHaveBeenCalledTimes(2)
    expect(host.querySelector('textarea')).toBeNull()
    expect(text()).toContain('This ticket is closed. Open a new ticket')
    expect($('.llm-support__ticket')!.textContent).toContain('Closed')
  })
})

describe('Support page: accessibility', () => {
  it('labels every field and control', async () => {
    await render()
    for (const control of host.querySelectorAll('input, select, textarea')) {
      expect(host.querySelector(`label[for="${CSS.escape(control.id)}"]`), control.outerHTML).not.toBeNull()
    }
    expect($('ul[aria-label="Support tickets"]') ?? $('.cx-state')).not.toBeNull()
  })
})

describe('Support page: contact section', () => {
  async function renderThemed(theme: 'forest' | 'light') {
    host = document.createElement('div')
    document.body.appendChild(host)
    await act(async () => {
      root = createRoot(host)
      root.render(
        <MemoryRouter initialEntries={['/llm/support']}>
          <Routes><Route element={<Outlet context={theme} />}><Route path="/llm/support" element={<SupportPage />} /></Route></Routes>
        </MemoryRouter>,
      )
    })
    await flush()
  }
  const section = () => $('.llm-support-contact')!

  it('renders the three contact options under the ticket area, below the form', async () => {
    await render()
    expect($('#llm-support-contact-title')!.textContent).toBe('Still need help? Contact our support team.')
    expect([...section().querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['Email support', 'Phone support', 'Support availability'])
    expect(section().textContent).toContain('For technical issues, billing and account queries.')
    expect(section().textContent).toContain('Available during published support hours.')
    // Secondary to tickets: it comes after the ticket grid and the new-ticket form.
    const grid = $('.llm-support')!
    expect(grid.compareDocumentPosition(section()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the unconfirmed email as plain text, and as a mailto: link only once confirmed', async () => {
    await render()
    expect(section().querySelector('a')).toBeNull()
    expect(section().querySelector('.llm-support-contact__value')!.textContent).toBe('support@inferxe.comTo be confirmed')

    const saved = { ...SUPPORT_CONTACT.email }
    try {
      await act(async () => root?.unmount()); host.remove()
      Object.assign(SUPPORT_CONTACT.email, { confirmed: true })
      await render()
      const link = section().querySelector<HTMLAnchorElement>('a[href^="mailto:"]')!
      expect(link.getAttribute('href')).toBe('mailto:support@inferxe.com')
      expect(link.textContent).toBe('support@inferxe.com')
      expect(section().querySelectorAll('.cx-pill')).toHaveLength(2) // phone and hours still unconfirmed
    } finally {
      Object.assign(SUPPORT_CONTACT.email, saved)
    }
  })

  it('does not link the unconfirmed phone number, and labels every unconfirmed detail', async () => {
    await render()
    expect(section().querySelector('a[href^="tel:"]')).toBeNull()
    expect(section().textContent).toContain('Phone number to be confirmed')
    expect(section().textContent).toContain('Business hours to be confirmed (IST)')
    expect([...section().querySelectorAll('.cx-pill')].map((p) => p.textContent)).toEqual(['To be confirmed', 'To be confirmed', 'To be confirmed'])
  })

  it('links the phone with tel: only once a number is set and confirmed', async () => {
    const saved = { ...SUPPORT_CONTACT.phone }
    try {
      Object.assign(SUPPORT_CONTACT.phone, { value: '+91 80 0000 0000', confirmed: false })
      await render()
      expect(section().querySelector('a[href^="tel:"]')).toBeNull()
      await act(async () => root?.unmount()); host.remove()

      Object.assign(SUPPORT_CONTACT.phone, { confirmed: true })
      await render()
      expect(section().querySelector('a[href^="tel:"]')!.getAttribute('href')).toBe('tel:+918000000000')
    } finally {
      Object.assign(SUPPORT_CONTACT.phone, saved)
    }
    expect(telHref('+1 (555) 010-0000')).toBe('tel:+15550100000')
  })

  it.each(['forest', 'light'] as const)('shows the contact details in the %s theme', async (theme) => {
    await renderThemed(theme)
    expect($('.cx-app')!.getAttribute('data-cx-theme')).toBe(theme)
    expect(section().closest('.cx-app')).toBe($('.cx-app'))
    expect(section().textContent).toContain('support@inferxe.com')
    expect(section().textContent).toContain('Phone number to be confirmed')
  })

  it('keeps the Support page CSS scoped to .llm-support', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/features/llm/styles/llm.css'), 'utf8') // vitest runs from frontend/
    const block = css.slice(css.indexOf('/* ── Support (tickets list'))
    expect(block.length).toBeGreaterThan(100)
    const selectors = block.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{};]+(?=\{)/g)!.map((s) => s.trim()).filter((s) => !s.startsWith('@media'))
    expect(selectors.length).toBeGreaterThan(20)
    for (const group of selectors) {
      for (const selector of group.split(',')) expect(selector.trim(), group).toMatch(/^\.llm-support/)
    }
    // Columns collapse on narrow screens.
    expect(block).toMatch(/@media \(max-width: 760px\)\s*\{\s*\.llm-support-contact__list/)
  })
})
