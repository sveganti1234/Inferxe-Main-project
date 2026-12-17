import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  BookOpen,
  Bot,
  Globe2,
  Loader2,
  Plus,
  Send,
  Square,
  Terminal,
  TriangleAlert,
  User,
  Wrench,
} from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import {
  CHAT_MAX_MESSAGE_CHARS,
  ChatError,
  fetchChatAvailability,
  sendChat,
  type ChatAvailability,
  type ChatContent,
  type ChatMessage,
  type ChatReply,
} from '../data/chatClient'

type Turn = ChatMessage & { meta?: Pick<ChatReply, 'model' | 'provider' | 'usage'> }

function contentAsText(content: ChatContent): string {
  if (typeof content === 'string') return content
  return content
    .map((part) => (part.type === 'text' ? part.text : '[image]'))
    .join('\n')
    .trim()
}

const SUGGESTIONS: { icon: typeof Globe2; tone: string; text: string }[] = [
  { icon: Globe2, tone: 'travel', text: '7-day Japan trip itinerary with key highlights' },
  { icon: BookOpen, tone: 'lit', text: "Themes and characters in Shakespeare's Hamlet" },
  { icon: Terminal, tone: 'code', text: 'Python script for TensorFlow image classification' },
  { icon: Wrench, tone: 'tune', text: 'Fine-tuning a BERT model for sentiment analysis' },
]

/**
 * Playground chat stage: suggestion grid + conversation + composer.
 * Model / token / temperature controls live elsewhere (to be re-added later).
 */
export function ChatPanel({ model: pinnedModel }: { model?: string }) {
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
        if (!controller.signal.aborted) {
          setAvailabilityError(err instanceof ChatError ? err.message : 'The chat service is unavailable.')
        }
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

  const unavailable =
    availabilityError ??
    (availability && !availability.enabled ? 'No model provider is configured on the server, so the chat cannot answer yet.' : null)
  const modelLabel = pinnedModel || 'Auto routing'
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
      const r = await sendChat(
        history.map(({ role, content: c }) => ({ role, content: c })),
        pinnedModel || 'auto',
        controller.signal,
      )
      setTurns((t) => [
        ...t,
        {
          role: 'assistant',
          content: r.reply,
          meta: { model: r.model, provider: r.provider, usage: r.usage },
        },
      ])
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
    <div className="llm-playground">
      <section className="llm-playground__stage" aria-label="Chat">
        <div className="llm-playground__stage-bar">
          <span className="dim">
            {turns.length ? `${turns.length} message${turns.length === 1 ? '' : 's'}` : 'New conversation'}
            {' · '}
            {modelLabel}
          </span>
          <Button variant="ghost" size="sm" icon={<Plus aria-hidden />} onClick={newChat} disabled={!turns.length && !draft}>
            New chat
          </Button>
        </div>

        {availability?.demo && (
          <p className="chat-notice" role="status">
            <TriangleAlert aria-hidden /> Demo mode: the server has no model key, so replies are simulated and no model is
            called.
          </p>
        )}
        {unavailable && (
          <p className="chat-notice chat-notice--bad" role="alert">
            <TriangleAlert aria-hidden /> {unavailable}
          </p>
        )}

        <div className="llm-playground__log chat-log" ref={listRef} aria-live="polite">
          {turns.length === 0 && !sending ? (
            <div className="llm-playground__empty">
              <p className="llm-playground__empty-title">Try a prompt to get started</p>
              <div className="llm-playground__suggestions" role="list">
                {SUGGESTIONS.map((s) => {
                  const Icon = s.icon
                  return (
                    <button
                      key={s.text}
                      type="button"
                      role="listitem"
                      className={`llm-playground__suggestion llm-playground__suggestion--${s.tone}`}
                      onClick={() => void send(s.text)}
                      disabled={!!unavailable}
                    >
                      <span className="llm-playground__suggestion-icon" aria-hidden>
                        <Icon size={18} />
                      </span>
                      <span>{s.text}</span>
                    </button>
                  )
                })}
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
                  <p className="chat-msg__text">{contentAsText(t.content)}</p>
                  {t.meta && (
                    <p className="chat-msg__meta">
                      {t.meta.provider ? <span className="tag">{t.meta.provider}</span> : null}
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
                  <Loader2 className="spin" aria-hidden /> {pinnedModel ? 'Thinking…' : 'Choosing a model and thinking…'}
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
          className="llm-playground__composer chat-composer"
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
            placeholder={unavailable ? 'Chat is unavailable' : `Message ${modelLabel}`}
            disabled={!!unavailable}
          />
          {sending ? (
            <Button type="button" variant="glass" icon={<Square aria-hidden />} onClick={stop} aria-label="Stop">
              Stop
            </Button>
          ) : (
            <Button type="submit" icon={<Send aria-hidden />} disabled={!canSend} aria-label="Send">
              Send
            </Button>
          )}
        </form>
        <p className="chat-fine dim">Conversations are not saved. Do not share passwords or personal data.</p>
      </section>
    </div>
  )
}
