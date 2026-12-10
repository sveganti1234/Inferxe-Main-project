import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Bot, Loader2, Plus, Send, Square, TriangleAlert, User } from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import {
  CHAT_MAX_MESSAGE_CHARS,
  ChatError,
  fetchChatAvailability,
  fetchRoutedModels,
  fetchUsage,
  formatPrice,
  modelName,
  sendChat,
  type ChatAvailability,
  type ChatMessage,
  type ChatReply,
  type Route,
  type RoutedModel,
  type UsageSummary,
} from '../data/chatClient'

type Turn = ChatMessage & { meta?: Omit<ChatReply, 'reply'> }

const EXAMPLES = [
  'What is an LLM gateway?',
  'Write a Python function that removes duplicates from a list',
  'Explain step by step why the sky is blue',
]

/**
 * The Playground chat on the unified inference gateway: model picker, conversation log and composer. Calls are made
 * with the customer's session token and recorded as their usage; the conversation itself lives only in component state.
 * `model` preselects a model picked on the Models page; the customer can switch models at any point in the chat.
 */
export function ChatPanel({ model: initialModel }: { model?: string }) {
  const [availability, setAvailability] = useState<ChatAvailability | null>(null)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  const [model, setModel] = useState(initialModel ?? '')
  const [routed, setRouted] = useState<RoutedModel[]>([])
  const [route, setRoute] = useState<Route>('cheapest')
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [streamed, setStreamed] = useState('')
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const refreshUsage = (signal?: AbortSignal) =>
    fetchUsage(signal)
      .then(setUsage)
      .catch(() => undefined) // usage is informative only; the chat works without it

  useEffect(() => {
    const controller = new AbortController()
    // Routed models are optional: without them the picker still lists every provider's models.
    Promise.all([fetchChatAvailability(controller.signal), fetchRoutedModels(controller.signal).catch(() => [])])
      .then(([a, r]) => {
        setRouted(r)
        setAvailability(a)
        setModel((m) => m || a.defaultModel)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setAvailabilityError(err instanceof ChatError ? err.message : 'The model list is unavailable.')
      })
    void refreshUsage(controller.signal)
    return () => {
      controller.abort()
      abortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [turns, sending, streamed])

  const enabledModels = availability?.models.filter((m) => m.enabled) ?? []
  const routedSelected = routed.find((m) => m.id === model)
  const selected = enabledModels.find((m) => m.id === model) ?? routedSelected
  const unavailable =
    availabilityError ??
    (availability && !availability.enabled
      ? 'No model provider is configured on the server, so the Playground cannot answer yet.'
      : availability && model && !selected
        ? `${model} is not available right now. Pick another model.`
        : null)
  const canSend = !sending && !unavailable && !!selected && draft.trim().length > 0

  const send = async (text = draft) => {
    const content = text.trim()
    if (!content || sending || unavailable || !selected) return
    const history: Turn[] = [...turns, { role: 'user', content }]
    setTurns(history)
    setDraft('')
    setError(null)
    setStreamed('')
    setSending(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const { reply, ...meta } = await sendChat(history.map(({ role, content }) => ({ role, content })), selected.id, controller.signal, {
        route,
        onText: setStreamed,
      })
      setTurns((t) => [...t, { role: 'assistant', content: reply, meta }])
      void refreshUsage()
    } catch (err) {
      setError(err instanceof ChatError ? err.message : 'The model could not answer this message.')
    } finally {
      abortRef.current = null
      setStreamed('')
      setSending(false)
      inputRef.current?.focus()
    }
  }

  const stop = () => abortRef.current?.abort()

  const newChat = () => {
    abortRef.current?.abort()
    setTurns([])
    setError(null)
    setDraft('')
    inputRef.current?.focus()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void send()
    }
  }

  const currency = availability?.currency ?? 'INR'

  return (
    <>
      <div className="chat-model">
        <label htmlFor="chat-model" className="chat-model__label">
          Model
        </label>
        <select
          id="chat-model"
          className="select chat-model__select"
          value={selected ? model : ''}
          onChange={(e) => setModel(e.target.value)}
          disabled={!enabledModels.length || sending}
        >
          {!selected && <option value="">{availability ? 'Choose a model' : 'Loading models…'}</option>}
          {enabledModels.map((m) => (
            <option key={m.id} value={m.id}>
              {m.provider} · {modelName(m)} — {formatPrice(m.inputPer1m, currency)} in / {formatPrice(m.outputPer1m, currency)} out per 1M tokens
            </option>
          ))}
          {routed.length > 0 && (
            <optgroup label="Any provider (routed, with fallback)">
              {routed.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id === 'auto' ? 'Auto · any model' : `Any provider · ${m.id}`} ({m.providers.map((p) => p.split('/')[0]).filter((p, i, all) => all.indexOf(p) === i).join(', ')})
                </option>
              ))}
            </optgroup>
          )}
        </select>
        {routedSelected && (
          <>
            <label htmlFor="chat-route" className="chat-model__label">
              Route by
            </label>
            <select id="chat-route" className="select" value={route} onChange={(e) => setRoute(e.target.value as Route)} disabled={sending}>
              <option value="cheapest">Cheapest</option>
              <option value="fastest">Fastest (last 24 h)</option>
            </select>
          </>
        )}
      </div>

      <div className="glass glass--deep chat-panel">
        <div className="chat-panel__bar">
          <span className="dim">
            {turns.length ? `${turns.length} message${turns.length === 1 ? '' : 's'}` : 'New conversation'}
            {usage && (
              <>
                {' · '}Your usage: {usage.requests} request{usage.requests === 1 ? '' : 's'}, {usage.tokens.toLocaleString('en-IN')} tokens,{' '}
                {formatPrice(usage.cost, currency)}
              </>
            )}
          </span>
          <Button variant="ghost" size="sm" icon={<Plus aria-hidden />} onClick={newChat} disabled={!turns.length && !draft}>
            New chat
          </Button>
        </div>

        {availability?.demo && selected?.id === availability.defaultModel && (
          <p className="chat-notice" role="status">
            <TriangleAlert aria-hidden /> Demo mode: the server has no model key for this model, so replies are simulated and no model is called.
          </p>
        )}
        {unavailable && (
          <p className="chat-notice chat-notice--bad" role="alert">
            <TriangleAlert aria-hidden /> {unavailable}
          </p>
        )}

        <div className="chat-log" ref={listRef} aria-live="polite">
          {turns.length === 0 && !sending ? (
            <div className="chat-empty">
              <Bot aria-hidden />
              <p className="muted">Try one of these.</p>
              <div className="chat-empty__examples">
                {EXAMPLES.map((example) => (
                  <button key={example} type="button" className="chat-example" onClick={() => void send(example)} disabled={!!unavailable || !selected}>
                    <span>{example}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            turns.map((t, i) => (
              <article key={i} className={`chat-msg chat-msg--${t.role}`}>
                <span className="chat-msg__avatar" aria-hidden>
                  {t.role === 'user' ? <User /> : <Bot />}
                </span>
                <div className="chat-msg__body">
                  <span className="sr-only">{t.role === 'user' ? 'You' : 'Inferxe'}:</span>
                  <p className="chat-msg__text">
                    {t.content || (
                      <span className="dim">The model returned no text (reasoning models can spend the whole token budget thinking). Try again or pick another model.</span>
                    )}
                  </p>
                  {t.meta && (
                    <p className="chat-msg__meta">
                      <span className="tag">{t.meta.provider}</span>
                      <span>
                        Answered by <code>{t.meta.model}</code>
                      </span>
                      <span className="dim">
                        {t.meta.usage.promptTokens} in + {t.meta.usage.completionTokens} out tokens
                      </span>
                      {t.meta.latencyMs !== null && <span className="dim">{(t.meta.latencyMs / 1000).toFixed(2)} s</span>}
                      {t.meta.cost !== null && <span className="dim">{formatPrice(t.meta.cost, t.meta.currency)}</span>}
                      {t.meta.fallbackFrom.length > 0 && <span className="dim">after {t.meta.fallbackFrom.join(', ')} failed</span>}
                    </p>
                  )}
                </div>
              </article>
            ))
          )}
          {sending && (
            <article className="chat-msg chat-msg--assistant">
              <span className="chat-msg__avatar" aria-hidden>
                <Bot />
              </span>
              <div className="chat-msg__body">
                {streamed ? (
                  <p className="chat-msg__text">{streamed}</p>
                ) : (
                  <p className="chat-msg__text dim">
                    <Loader2 className="spin" aria-hidden /> Thinking…
                  </p>
                )}
              </div>
            </article>
          )}
        </div>

        {error && (
          <p className="chat-notice chat-notice--bad" role="alert">
            <TriangleAlert aria-hidden /> {error}
          </p>
        )}

        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <label htmlFor="chat-input" className="sr-only">
            Message
          </label>
          <textarea
            id="chat-input"
            ref={inputRef}
            className="textarea chat-composer__input"
            rows={2}
            value={draft}
            maxLength={CHAT_MAX_MESSAGE_CHARS}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={unavailable ? 'The Playground is unavailable' : 'Message Inferxe…  (Enter to send, Shift+Enter for a new line)'}
            disabled={!!unavailable}
          />
          {sending ? (
            <Button type="button" variant="glass" icon={<Square aria-hidden />} onClick={stop}>
              Stop
            </Button>
          ) : (
            <Button type="submit" icon={<Send aria-hidden />} disabled={!canSend}>
              Send
            </Button>
          )}
        </form>
        <p className="chat-fine dim">
          Conversations are not saved; each request (model, tokens, cost) is recorded in your usage. Do not share passwords or personal data.
        </p>
      </div>
    </>
  )
}
