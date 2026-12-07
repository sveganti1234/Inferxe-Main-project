import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Bot, Code2, Loader2, Plus, Send, Sparkles, Square, TriangleAlert, User, Zap } from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import {
  CHAT_MAX_MESSAGE_CHARS,
  ChatError,
  fetchChatAvailability,
  sendChat,
  type ChatAvailability,
  type ChatMessage,
  type ChatReply,
  type ChatRoute,
} from '../data/chatClient'

type Turn = ChatMessage & { meta?: Pick<ChatReply, 'model' | 'route' | 'routeLabel' | 'usage'> }

const ROUTE_INFO: Record<ChatRoute, { label: string; hint: string; icon: typeof Zap; example: string }> = {
  fast: { label: 'Quick answer', hint: 'Short questions and everyday chat', icon: Zap, example: 'What is an LLM gateway?' },
  code: { label: 'Code', hint: 'Code, bugs and stack traces', icon: Code2, example: 'Write a Python function that removes duplicates from a list' },
  reasoning: { label: 'Reasoning', hint: 'Maths and step-by-step explanations', icon: Sparkles, example: 'Explain step by step why the sky is blue' },
}

/**
 * The multi-model chat: route cards, conversation log and composer. It calls the LLM portal chat API with
 * the customer's session token and keeps the conversation only in component state.
 * `model` pins every message to one model picked in the marketplace instead of routing.
 */
export function ChatPanel({ model }: { model?: string }) {
  const [availability, setAvailability] = useState<ChatAvailability | null>(null)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchChatAvailability(controller.signal)
      .then(setAvailability)
      .catch((err) => {
        if (!controller.signal.aborted) setAvailabilityError(err instanceof ChatError ? err.message : 'The chat service is unavailable.')
      })
    return () => {
      controller.abort()
      abortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [turns, sending])

  const unavailable = availabilityError ?? (availability && !availability.enabled ? 'No model provider is configured on the server, so the chat cannot answer yet.' : null)
  const canSend = !sending && !unavailable && draft.trim().length > 0

  const send = async (text = draft) => {
    const content = text.trim()
    if (!content || sending || unavailable) return
    const history: Turn[] = [...turns, { role: 'user', content }]
    setTurns(history)
    setDraft('')
    setError(null)
    setSending(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const r = await sendChat(history.map(({ role, content }) => ({ role, content })), controller.signal, model)
      setTurns((t) => [...t, { role: 'assistant', content: r.reply, meta: r }])
    } catch (err) {
      setError(err instanceof ChatError ? err.message : 'The chat could not answer this message.')
    } finally {
      abortRef.current = null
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

  return (
    <>
      {!model && (
      <ul className="chat-routes" aria-label="How messages are routed">
        {(Object.keys(ROUTE_INFO) as ChatRoute[]).map((route) => {
          const { label, hint, icon: Icon } = ROUTE_INFO[route]
          return (
            <li key={route} className="chat-routes__item">
              <Icon aria-hidden />
              <span>
                <strong>{label}</strong>
                <small>{hint}</small>
                {availability?.routes?.[route] && <code>{availability.routes[route]}</code>}
              </span>
            </li>
          )
        })}
      </ul>
      )}

      <div className="glass glass--deep chat-panel">
        <div className="chat-panel__bar">
          <span className="dim">{turns.length ? `${turns.length} message${turns.length === 1 ? '' : 's'}` : 'New conversation'}</span>
          <Button variant="ghost" size="sm" icon={<Plus aria-hidden />} onClick={newChat} disabled={!turns.length && !draft}>
            New chat
          </Button>
        </div>

        {availability?.demo && (
          <p className="chat-notice" role="status">
            <TriangleAlert aria-hidden /> Demo mode: the server has no model key, so replies are simulated and no model is called.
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
              <p className="muted">{model ? 'Try one of these.' : 'Try one of these — each goes to a different model.'}</p>
              <div className="chat-empty__examples">
                {(Object.keys(ROUTE_INFO) as ChatRoute[]).map((route) => (
                  <button key={route} type="button" className="chat-example" onClick={() => void send(ROUTE_INFO[route].example)} disabled={!!unavailable}>
                    <span className="tag">{ROUTE_INFO[route].label}</span>
                    <span>{ROUTE_INFO[route].example}</span>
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
                  <p className="chat-msg__text">{t.content}</p>
                  {t.meta && (
                    <p className="chat-msg__meta">
                      <span className="tag">{t.meta.routeLabel}</span>
                      <span>
                        Answered by <code>{t.meta.model}</code>
                      </span>
                      <span className="dim">{t.meta.usage.totalTokens} tokens</span>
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
                <p className="chat-msg__text dim">
                  <Loader2 className="spin" aria-hidden /> {model ? 'Thinking…' : 'Choosing a model and thinking…'}
                </p>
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
            placeholder={unavailable ? 'Chat is unavailable' : 'Message Inferxe…  (Enter to send, Shift+Enter for a new line)'}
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
        <p className="chat-fine dim">Conversations are not saved. Do not share passwords or personal data.</p>
      </div>
    </>
  )
}
