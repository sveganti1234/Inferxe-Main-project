import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useOutletContext, useSearchParams } from 'react-router-dom'
import { ArrowLeft, CheckCircle2, Clock, LifeBuoy, Lock, Mail, Phone, Plus, Send, TriangleAlert } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError, defaultMessage } from '../../customer/data/http'
import { formatDateTime, formatRelativeTime } from '../../customer/data/selectors'
import type { ConsoleTheme } from '../../customer/shell/useConsoleTheme'
import { Field, Select, TextArea, TextInput } from '../../customer/ui/controls'
import { Button, Card, CardHeader, Notice, PageHeader, StatusPill, type PillTone } from '../../customer/ui/primitives'
import { EmptyState, ErrorState, LoadingBlock } from '../../customer/ui/states'
import {
  SUPPORT_CATEGORIES,
  SUPPORT_LIMITS,
  charCount,
  createSupportTicket,
  fetchSupportTicket,
  fetchSupportTickets,
  isSupportNotReadyError,
  replyToSupportTicket,
  type SupportCategory,
  type SupportStatus,
  type SupportThread,
  type SupportTicket,
} from '../data/supportClient'
import { SUPPORT_CONTACT, telHref, type SupportContactDetail } from '../data/supportContact'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATUS: Record<SupportStatus, { label: string; tone: PillTone }> = {
  open: { label: 'Open', tone: 'info' },
  in_progress: { label: 'In progress', tone: 'warning' },
  resolved: { label: 'Resolved', tone: 'success' },
  closed: { label: 'Closed', tone: 'neutral' },
}
const categoryLabel = (value: string) => SUPPORT_CATEGORIES.find((c) => c.value === value)?.label ?? value
const asApiError = (err: unknown) =>
  err instanceof CustomerApiError ? err : new CustomerApiError('server', defaultMessage('server'))
const isAbort = (err: unknown) => (err as { name?: string })?.name === 'AbortError'

function TicketStatus({ status }: { status: SupportStatus }) {
  return <StatusPill tone={STATUS[status].tone} dot>{STATUS[status].label}</StatusPill>
}

type ThreadState =
  | { state: 'idle' }
  | { state: 'loading'; id: string }
  | { state: 'ready'; id: string; data: SupportThread }
  | { state: 'missing'; id: string }
  | { state: 'error'; id: string; error: CustomerApiError }

export default function SupportPage() {
  usePageMeta('Support · LLM Portal', 'Get help with the LLM portal.')
  const theme = useOutletContext<ConsoleTheme | undefined>() ?? 'forest'
  const [searchParams, setSearchParams] = useSearchParams()
  const ticketId = searchParams.get('ticket')

  const [tickets, setTickets] = useState<SupportTicket[] | null>(null)
  const [listError, setListError] = useState<CustomerApiError | null>(null)
  const [listAttempt, setListAttempt] = useState(0)
  const [thread, setThread] = useState<ThreadState>({ state: 'idle' })
  const [threadAttempt, setThreadAttempt] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const seeded = useRef<string | null>(null) // a thread the page already holds (just created), not fetched again
  const formRef = useRef<HTMLFormElement>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    setListError(null)
    fetchSupportTickets(controller.signal)
      .then(setTickets)
      .catch((err) => { if (!isAbort(err)) setListError(asApiError(err)) })
    return () => controller.abort()
  }, [listAttempt])

  useEffect(() => {
    if (!ticketId) { setThread({ state: 'idle' }); return }
    if (!UUID_RE.test(ticketId)) { setThread({ state: 'missing', id: ticketId }); return }
    if (seeded.current === ticketId) { seeded.current = null; return }
    const controller = new AbortController()
    setThread({ state: 'loading', id: ticketId })
    fetchSupportTicket(ticketId, controller.signal)
      .then((data) => {
        setThread({ state: 'ready', id: ticketId, data })
        // Keep the list's status in step (e.g. closed by support meanwhile) without reordering it.
        setTickets((current) => current?.map((t) => (t.id === data.ticket.id ? data.ticket : t)) ?? current)
      })
      .catch((err) => {
        if (isAbort(err)) return
        const error = asApiError(err)
        setThread(error.kind === 'not_found' || error.kind === 'bad_request'
          ? { state: 'missing', id: ticketId }
          : { state: 'error', id: ticketId, error })
      })
    return () => controller.abort()
  }, [ticketId, threadAttempt])

  // Opening a ticket moves focus to it: keyboard and screen-reader users land on the conversation, and on narrow
  // screens (list above the detail) the browser scrolls it into view.
  useEffect(() => {
    if (thread.state === 'ready' || thread.state === 'missing') detailHeadingRef.current?.focus()
  }, [thread.state, ticketId])

  const openTicket = (id: string) => {
    setNotice(null)
    setSearchParams({ ticket: id }) // a history entry: Back returns to the previous view
  }
  const startNewTicket = () => {
    setNotice(null)
    if (ticketId) setSearchParams({})
    setTimeout(() => formRef.current?.querySelector('input')?.focus(), 0)
  }

  /** Put a ticket the server returned at the top of the list, replacing an older copy. */
  const upsertTicket = useCallback((ticket: SupportTicket) => {
    setTickets((current) => [ticket, ...(current ?? []).filter((t) => t.id !== ticket.id)])
  }, [])

  const onCreated = (created: SupportThread & { duplicate: boolean }) => {
    upsertTicket(created.ticket)
    seeded.current = created.ticket.id
    setThread({ state: 'ready', id: created.ticket.id, data: created })
    setSearchParams({ ticket: created.ticket.id })
    setNotice(created.duplicate
      ? 'You already sent this ticket, so here it is. No second ticket was created.'
      : 'Ticket created. Our support team will reply here, and you will get a notification.')
  }

  const onReplied = (updated: SupportThread) => {
    upsertTicket(updated.ticket)
    setThread({ state: 'ready', id: updated.ticket.id, data: updated })
  }

  return (
    <div className="llm-page">
      <div className="cx-app llm-models-host" data-cx-theme={theme}>
        <div className="cx-content llm-models-content">
          <PageHeader
            title="Support"
            description="Ask our team about billing, API keys, models or your account. Replies appear here."
            actions={<Button variant="primary" onClick={startNewTicket}><Plus size={15} aria-hidden /> New ticket</Button>}
          />

          {notice ? (
            <Notice icon={<CheckCircle2 size={17} />}><span>{notice}</span></Notice>
          ) : null}

          <div className="llm-support">
            <Card className="llm-support__list" aria-labelledby="llm-support-list-title">
              <CardHeader
                id="llm-support-list-title"
                title="My support tickets"
                description={tickets && tickets.length > 0 ? `${tickets.length} ${tickets.length === 1 ? 'ticket' : 'tickets'}` : undefined}
              />
              {listError ? (
                isSupportNotReadyError(listError) ? (
                  <EmptyState
                    compact
                    icon={<LifeBuoy size={24} />}
                    title="Support tickets are not yet available"
                    body="Our support ticket system is currently being set up. Please check back soon."
                    actions={<Button variant="secondary" size="sm" onClick={() => setListAttempt((n) => n + 1)}>Retry</Button>}
                  />
                ) : (
                  <ErrorState compact error={listError} what="your support tickets" onRetry={() => setListAttempt((n) => n + 1)} />
                )
              ) : tickets === null ? (
                <LoadingBlock lines={4} label="Loading your support tickets" />
              ) : tickets.length === 0 ? (
                <EmptyState
                  compact
                  icon={<LifeBuoy size={24} />}
                  title="No support tickets yet"
                  body="Tickets you open appear here with every reply from our team."
                  actions={<Button variant="primary" size="sm" onClick={startNewTicket}>Create a ticket</Button>}
                />
              ) : (
                <ul className="llm-support__tickets" aria-label="Support tickets">
                  {tickets.map((ticket) => {
                    const selected = ticket.id === ticketId
                    return (
                      <li key={ticket.id}>
                        <button
                          type="button"
                          className={`llm-support__ticket${selected ? ' is-selected' : ''}`}
                          aria-current={selected ? 'true' : undefined}
                          onClick={() => openTicket(ticket.id)}
                        >
                          <span className="llm-support__ticket-subject">{ticket.subject}</span>
                          <span className="llm-support__ticket-meta">
                            <TicketStatus status={ticket.status} />
                            <span>{categoryLabel(ticket.category)}</span>
                            <span>Updated <time dateTime={ticket.updatedAt}>{formatRelativeTime(ticket.updatedAt)}</time></span>
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </Card>

            <div className="llm-support__main">
              {thread.state === 'idle' ? (
                <NewTicketForm formRef={formRef} onCreated={onCreated} />
              ) : thread.state === 'loading' ? (
                <Card><LoadingBlock lines={5} label="Loading the ticket" /></Card>
              ) : thread.state === 'error' ? (
                <Card>
                  <ErrorState error={thread.error} what="this ticket" onRetry={() => setThreadAttempt((n) => n + 1)} />
                </Card>
              ) : thread.state === 'missing' ? (
                <Card>
                  <EmptyState
                    icon={<TriangleAlert size={24} />}
                    title={<span ref={detailHeadingRef} tabIndex={-1}>Ticket not found</span>}
                    body="This ticket does not exist or is not on your account."
                    actions={<Button variant="secondary" onClick={() => setSearchParams({})}><ArrowLeft size={15} aria-hidden /> Back to support</Button>}
                  />
                </Card>
              ) : (
                <TicketDetail
                  key={thread.data.ticket.id}
                  thread={thread.data}
                  headingRef={detailHeadingRef}
                  onReplied={onReplied}
                  onClosedConflict={() => setThreadAttempt((n) => n + 1)}
                  onBack={() => setSearchParams({})}
                  onNewTicket={startNewTicket}
                />
              )}
            </div>
          </div>

          <ContactSupport />
        </div>
      </div>
    </div>
  )
}

/** Email, phone and hours from data/supportContact.ts; anything not confirmed is labelled as such. */
function ContactSupport() {
  const { email, phone, hours } = SUPPORT_CONTACT
  const pending = <StatusPill tone="warning">To be confirmed</StatusPill>
  const shown = (detail: SupportContactDetail) => detail.value ?? detail.placeholder
  return (
    <Card className="llm-support-contact" aria-labelledby="llm-support-contact-title">
      <CardHeader
        id="llm-support-contact-title"
        title="Still need help? Contact our support team."
        description="Opening a ticket is the fastest way to reach us. You can also email or call."
      />
      <ul className="llm-support-contact__list">
        <li className="llm-support-contact__item">
          <span className="llm-support-contact__icon" aria-hidden="true"><Mail size={18} /></span>
          <div className="llm-support-contact__text">
            <h3>Email support</h3>
            <p className="llm-support-contact__value">
              {email.confirmed ? <a href={`mailto:${email.value}`}>{email.value}</a> : <span>{email.value}</span>}
              {email.confirmed ? null : pending}
            </p>
            <p className="llm-support-contact__desc">For technical issues, billing and account queries.</p>
          </div>
        </li>
        <li className="llm-support-contact__item">
          <span className="llm-support-contact__icon" aria-hidden="true"><Phone size={18} /></span>
          <div className="llm-support-contact__text">
            <h3>Phone support</h3>
            <p className="llm-support-contact__value">
              {phone.value && phone.confirmed ? <a href={telHref(phone.value)}>{phone.value}</a> : <span>{shown(phone)}</span>}
              {phone.confirmed ? null : pending}
            </p>
            <p className="llm-support-contact__desc">Available during published support hours.</p>
          </div>
        </li>
        <li className="llm-support-contact__item">
          <span className="llm-support-contact__icon" aria-hidden="true"><Clock size={18} /></span>
          <div className="llm-support-contact__text">
            <h3>Support availability</h3>
            <p className="llm-support-contact__value">
              <span>{shown(hours)}</span>
              {hours.confirmed ? null : pending}
            </p>
          </div>
        </li>
      </ul>
    </Card>
  )
}

function NewTicketForm({
  formRef,
  onCreated,
}: {
  formRef: React.RefObject<HTMLFormElement | null>
  onCreated: (created: SupportThread & { duplicate: boolean }) => void
}) {
  const [subject, setSubject] = useState('')
  const [category, setCategory] = useState<SupportCategory | ''>('')
  const [message, setMessage] = useState('')
  const [errors, setErrors] = useState<{ subject?: string; category?: string; message?: string }>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inFlight = useRef(false) // state updates are async: a double click must not send twice

  const subjectLength = charCount(subject.trim())
  const messageLength = charCount(message.trim())

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (inFlight.current) return
    const next: typeof errors = {}
    if (subjectLength < SUPPORT_LIMITS.subjectMin || subjectLength > SUPPORT_LIMITS.subjectMax) {
      next.subject = `Enter a subject of ${SUPPORT_LIMITS.subjectMin} to ${SUPPORT_LIMITS.subjectMax} characters.`
    }
    if (!category) next.category = 'Choose a category.'
    if (messageLength < SUPPORT_LIMITS.messageMin) next.message = 'Describe the problem.'
    else if (messageLength > SUPPORT_LIMITS.messageMax) next.message = `Keep the message to ${SUPPORT_LIMITS.messageMax} characters.`
    setErrors(next)
    setFormError(null)
    if (Object.keys(next).length > 0 || !category) return

    inFlight.current = true
    setSubmitting(true)
    try {
      const created = await createSupportTicket({ subject: subject.trim(), category, message: message.trim() })
      setSubject(''); setCategory(''); setMessage('')
      onCreated(created)
    } catch (err) {
      setFormError(asApiError(err).message)
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  return (
    <Card aria-labelledby="llm-support-new-title">
      <CardHeader id="llm-support-new-title" title="Open a support ticket" description="Our team usually replies within one business day." />
      <form ref={formRef} className="llm-support__form" onSubmit={submit} noValidate>
        {formError ? <Notice tone="danger" icon={<TriangleAlert size={17} />}><span>{formError}</span></Notice> : null}
        <Field label="Subject" error={errors.subject} hint={`${subjectLength}/${SUPPORT_LIMITS.subjectMax} characters`}>
          {({ inputId, describedBy, invalid }) => (
            <TextInput
              id={inputId}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Short summary of the problem"
              disabled={submitting}
            />
          )}
        </Field>
        <Field label="Category" error={errors.category}>
          {({ inputId, describedBy, invalid }) => (
            <Select
              id={inputId}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              value={category}
              onChange={(e) => setCategory(e.target.value as SupportCategory | '')}
              disabled={submitting}
            >
              <option value="">Choose a category</option>
              {SUPPORT_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Message" error={errors.message} hint={`${messageLength}/${SUPPORT_LIMITS.messageMax} characters`}>
          {({ inputId, describedBy, invalid }) => (
            <TextArea
              id={inputId}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              rows={6}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="What happened, what you expected, and any request IDs or model names."
              disabled={submitting}
            />
          )}
        </Field>
        <div className="llm-support__actions">
          <Button type="submit" variant="primary" disabled={submitting} aria-busy={submitting || undefined}>
            <Send size={15} aria-hidden /> {submitting ? 'Sending…' : 'Submit ticket'}
          </Button>
        </div>
      </form>
    </Card>
  )
}

function TicketDetail({
  thread,
  headingRef,
  onReplied,
  onClosedConflict,
  onBack,
  onNewTicket,
}: {
  thread: SupportThread
  headingRef: React.RefObject<HTMLHeadingElement | null>
  onReplied: (thread: SupportThread) => void
  onClosedConflict: () => void
  onBack: () => void
  onNewTicket: () => void
}) {
  const { ticket, messages } = thread
  const [reply, setReply] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const inFlight = useRef(false)
  const replyLength = charCount(reply.trim())

  const send = async (event: FormEvent) => {
    event.preventDefault()
    if (inFlight.current) return
    if (replyLength < SUPPORT_LIMITS.messageMin) { setError('Write a reply first.'); return }
    if (replyLength > SUPPORT_LIMITS.messageMax) { setError(`Keep the reply to ${SUPPORT_LIMITS.messageMax} characters.`); return }
    inFlight.current = true
    setSending(true)
    setError(null)
    try {
      const saved = await replyToSupportTicket(ticket.id, reply.trim())
      setReply('')
      onReplied({ ticket: saved.ticket, messages: [...messages, saved.message] })
    } catch (err) {
      const apiError = asApiError(err)
      if (apiError.status === 409) onClosedConflict() // closed meanwhile: reload to show the closed state
      else setError(apiError.message) // the typed reply is kept
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  return (
    <Card className="llm-support__detail" aria-labelledby="llm-support-detail-title">
      <div className="llm-support__detail-head">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft size={15} aria-hidden /> All tickets</Button>
        <h2 className="cx-card__title llm-support__detail-title" id="llm-support-detail-title" ref={headingRef} tabIndex={-1}>
          {ticket.subject}
        </h2>
        <p className="llm-support__ticket-meta">
          <TicketStatus status={ticket.status} />
          <span>{categoryLabel(ticket.category)}</span>
          <span>Opened <time dateTime={ticket.createdAt}>{formatDateTime(ticket.createdAt)}</time></span>
        </p>
      </div>

      <ol className="llm-support__conversation" aria-label="Conversation" aria-live="polite">
        {messages.map((message) => {
          const mine = message.authorType === 'customer'
          return (
            <li key={message.id} className={`llm-support__message llm-support__message--${mine ? 'customer' : 'support'}`}>
              <p className="llm-support__message-head">
                <strong>{mine ? 'You' : 'Inferxe Support'}</strong>
                <time dateTime={message.createdAt}>{formatDateTime(message.createdAt)}</time>
              </p>
              {/* Plain text only: React escapes it; line breaks are kept by CSS. */}
              <p className="llm-support__message-body">{message.body}</p>
            </li>
          )
        })}
      </ol>

      {ticket.status === 'closed' ? (
        <div className="llm-support__closed" role="status">
          <Lock size={16} aria-hidden />
          <span>This ticket is closed. Open a new ticket if you still need help.</span>
          <Button variant="secondary" size="sm" onClick={onNewTicket}>New ticket</Button>
        </div>
      ) : (
        <form className="llm-support__form" onSubmit={send} noValidate>
          {ticket.status === 'resolved' ? (
            <p className="cx-muted cx-small">This ticket is marked resolved. Replying reopens it.</p>
          ) : null}
          <Field label="Your reply" error={error} hint={`${replyLength}/${SUPPORT_LIMITS.messageMax} characters`}>
            {({ inputId, describedBy, invalid }) => (
              <TextArea
                id={inputId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                rows={4}
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                disabled={sending}
              />
            )}
          </Field>
          <div className="llm-support__actions">
            <Button type="submit" variant="primary" disabled={sending} aria-busy={sending || undefined}>
              <Send size={15} aria-hidden /> {sending ? 'Sending…' : 'Send reply'}
            </Button>
          </div>
        </form>
      )}
    </Card>
  )
}
