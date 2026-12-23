import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Markdown } from './Markdown'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import {
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  Copy,
  FileText,
  Globe2,
  Loader2,
  Mic,
  Plus,
  RotateCcw,
  Search,
  Send,
  Square,
  Terminal,
  TriangleAlert,
  User,
  Wrench,
  X,
} from 'lucide-react'
import {
  CHAT_MAX_MESSAGE_CHARS,
  ChatError,
  fetchChatAvailability,
  fetchRoutedModels,
  formatPrice,
  groupBySpeciality,
  modelName,
  sendChat,
  type ChatContent,
  type ChatAvailability,
  type ChatMessage,
  type ChatReply,
  type GatewayModel,
  type RoutedModel,
} from '../data/chatClient'
import { announceNotificationsChanged } from '../../customer/data/serviceClients'
import {
  attachmentContentParts,
  attachmentPromptText,
  CHAT_MAX_ATTACHMENTS,
  CHAT_MAX_TOTAL_IMAGE_BYTES,
  processChatAttachment,
  type ChatAttachment,
} from '../data/chatAttachments'
import { LLM_PATHS } from '../paths'

function shortModel(id: string) {
  const slash = id.lastIndexOf('/')
  return slash >= 0 ? id.slice(slash + 1) : id
}

type Turn = ChatMessage & {
  meta?: Omit<ChatReply, 'reply'>
  displayText?: string
  attachments?: ChatAttachment[]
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
/** Copies a reply's raw text (its Markdown source) to the clipboard. */
function CopyReply({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setState('copied')
    } catch {
      setState('failed')
    }
    window.setTimeout(() => setState('idle'), 1800)
  }
  return (
    <button type="button" className="chat-copy" onClick={() => void copy()} aria-label="Copy response">
      {state === 'copied' ? <Check size={13} /> : <Copy size={13} />}
      <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}</span>
    </button>
  )
}

export function ChatPanel({ model: pinnedModel }: { model?: string }) {
  const [availability, setAvailability] = useState<ChatAvailability | null>(null)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  const [routed, setRouted] = useState<RoutedModel[]>([])
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [processingFiles, setProcessingFiles] = useState(false)
  const [sending, setSending] = useState(false)
  const [streamed, setStreamed] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [chosen, setChosen] = useState<string | undefined>(pinnedModel)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [modelQuery, setModelQuery] = useState('')
  const [menuBox, setMenuBox] = useState<{ bottom: number; right: number } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const autoBtnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    // Routed models are optional: without them the picker still lists every provider's models.
    Promise.all([fetchChatAvailability(controller.signal), fetchRoutedModels(controller.signal).catch(() => [])])
      .then(([a, r]) => {
        setRouted(r)
        setAvailability(a)
      })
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
  }, [turns, sending, streamed])

  const placeMenu = () => {
    const btn = autoBtnRef.current
    if (!btn) return
    const rect = btn.getBoundingClientRect()
    setMenuBox({
      bottom: window.innerHeight - rect.top + 8,
      right: Math.max(12, window.innerWidth - rect.right),
    })
  }

  const openPicker = () => {
    setModelQuery('')
    placeMenu()
    setPickerOpen(true)
  }

  useEffect(() => {
    if (!pickerOpen) return
    searchRef.current?.focus()
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || autoBtnRef.current?.contains(target)) return
      setPickerOpen(false)
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setPickerOpen(false)
    }
    const onLayout = () => placeMenu()
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onLayout)
    window.addEventListener('scroll', onLayout, true)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onLayout)
      window.removeEventListener('scroll', onLayout, true)
    }
  }, [pickerOpen])

  const enabledModels = availability?.models.filter((m) => m.enabled) ?? []
  const routedChoices = routed.filter((r) => r.id !== 'auto')
  const targetModel =
    (chosen
      ? (enabledModels.find((m) => m.id === chosen) ?? routed.find((m) => m.id === chosen))
      : undefined) ??
    routed.find((m) => m.id === 'auto') ??
    enabledModels.find((m) => m.id === availability?.defaultModel) ??
    enabledModels[0]
  const unavailable =
    availabilityError ??
    (availability && !availability.enabled
      ? 'No model provider is configured on the server, so the chat cannot answer yet.'
      : availability && chosen && !enabledModels.some((m) => m.id === chosen) && !routedChoices.some((m) => m.id === chosen)
        ? `${chosen} is not available right now. Pick another model.`
        : null)
  const modelLabel = chosen || 'Auto routing'
  const autoLabel = chosen ? shortModel(chosen) : 'Auto'
  const modelChoices = enabledModels.filter((m) => {
    const q = modelQuery.trim().toLowerCase()
    return !q || m.id.toLowerCase().includes(q) || modelName(m).toLowerCase().includes(q) || m.provider.toLowerCase().includes(q)
  })
  // Searching is a direct hunt for a model, so it shows one flat list; browsing shows the tasks instead. Models with
  // no tag (and every model, when none is tagged) stay reachable under "All models".
  const searching = modelQuery.trim().length > 0
  const groups = searching ? [] : groupBySpeciality(modelChoices)
  const grouped = new Set(groups.flatMap((g) => g.models.map((m) => m.id)))
  const untagged = searching ? modelChoices : modelChoices.filter((m) => !grouped.has(m.id))
  // modelName() drops the provider, so two providers serving one model render the same. Name the provider on those.
  const nameCount = new Map<string, number>()
  for (const m of modelChoices) nameCount.set(modelName(m), (nameCount.get(modelName(m)) ?? 0) + 1)
  const modelRow = (m: GatewayModel, recommended: boolean) => {
    const selected = chosen === m.id
    const ambiguous = (nameCount.get(modelName(m)) ?? 0) > 1
    return (
      <li key={m.id}>
        <button
          type="button"
          className={`model-picker__row ${selected ? 'is-selected' : ''}`}
          onClick={() => {
            setChosen(m.id)
            setPickerOpen(false)
          }}
        >
          <span className="model-picker__name" title={m.id}>
            {modelName(m)}
            {ambiguous && <span className="model-picker__provider"> · {m.provider}</span>}
          </span>
          {recommended && <span className="model-picker__badge">Recommended</span>}
          {/* Shared capacity that can rate-limit: say so, since the customer is choosing it deliberately. */}
          {m.free && <span className="model-picker__badge model-picker__badge--free">Free</span>}
          {m.id === availability?.defaultModel && <span className="model-picker__badge">Default</span>}
          {selected && <Check aria-hidden size={16} strokeWidth={2.5} />}
        </button>
      </li>
    )
  }
  const hasImages = attachments.some((attachment) => attachment.kind === 'image')
  const visionModelAvailable = chosen
    ? availability?.models.some((m) => m.id === chosen && m.enabled && m.tags.includes('vision')) === true
    : availability?.models.some((m) => m.enabled && m.tags.includes('vision')) === true
  const attachmentModelError = hasImages && !visionModelAvailable
    ? chosen
      ? 'This model does not support images. Choose a vision-capable model or Auto.'
      : 'No vision-capable model is available right now.'
    : null
  const canSend =
    !sending &&
    !processingFiles &&
    !unavailable &&
    !attachmentModelError &&
    !!targetModel &&
    (draft.trim().length > 0 || attachments.length > 0)
  const placeholder = unavailable
    ? 'Chat is unavailable'
    : turns.length
      ? 'Send follow-up'
      : `Message ${modelLabel}`

  const addAttachments = async (files: File[]) => {
    if (!files.length) return
    const room = CHAT_MAX_ATTACHMENTS - attachments.length
    const selected = files.slice(0, room)
    const errors: string[] = []
    if (files.length > room) errors.push(`You can attach up to ${CHAT_MAX_ATTACHMENTS} files per message.`)
    if (!selected.length) {
      setError(errors.join(' '))
      return
    }

    setProcessingFiles(true)
    const accepted: ChatAttachment[] = []
    let imageBytes = attachments.reduce((sum, attachment) => sum + (attachment.kind === 'image' ? attachment.size : 0), 0)
    try {
      for (const file of selected) {
        try {
          const attachment = await processChatAttachment(file)
          if (attachment.kind === 'image' && imageBytes + attachment.size > CHAT_MAX_TOTAL_IMAGE_BYTES) {
            throw new Error(`Images must total no more than ${Math.floor(CHAT_MAX_TOTAL_IMAGE_BYTES / 1024 / 1024)} MB per message.`)
          }
          if (attachment.kind === 'image') imageBytes += attachment.size
          accepted.push(attachment)
        } catch (err) {
          errors.push(err instanceof Error ? err.message : `Could not read ${file.name}.`)
        }
      }
      if (accepted.length) setAttachments((current) => [...current, ...accepted])
      setError(errors.length ? errors.join(' ') : null)
    } finally {
      setProcessingFiles(false)
    }
  }

  const send = async (text = draft) => {
    const prompt = text.trim()
    const selectedAttachments = attachments
    if ((!prompt && !selectedAttachments.length) || !canSend || !targetModel) return
    const displayText = prompt || 'Please analyze the attached file(s).'
    const documentText = attachmentPromptText(selectedAttachments)
    const textContent = [displayText, documentText].filter(Boolean).join('\n\n')
    const imageParts = attachmentContentParts(selectedAttachments)
    const content: ChatContent = selectedAttachments.length
      ? [{ type: 'text', text: textContent }, ...imageParts]
      : textContent
    const history: Turn[] = [
      ...turns,
      { role: 'user', content, displayText: prompt || displayText, attachments: selectedAttachments },
    ]
    setTurns(history)
    setDraft('')
    setAttachments([])
    setError(null)
    setStreamed('')
    setSending(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const { reply, ...meta } = await sendChat(
        history.map(({ role, content: c }) => ({ role, content: c })),
        hasImages && !chosen ? 'vision' : targetModel.id,
        controller.signal,
        { route: 'cheapest', onText: setStreamed },
      )
      setTurns((t) => [...t, { role: 'assistant', content: reply, meta }])
      announceNotificationsChanged()
    } catch (err) {
      const stopped = err instanceof ChatError && err.message === 'Stopped.'
      if (!stopped) announceNotificationsChanged()
      setError(err instanceof ChatError ? err.message : 'The chat could not answer this message.')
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
    setAttachments([])
    inputRef.current?.focus()
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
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
          <button
            type="button"
            className="chat-composer__new-chat"
            onClick={newChat}
            disabled={processingFiles || (!turns.length && !draft && !attachments.length)}
            aria-label="New chat"
            title="New chat"
          >
            <RotateCcw aria-hidden size={14} />
            New chat
          </button>
        </div>

        {availability?.demo && (!chosen || chosen === availability.defaultModel) && (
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
                      disabled={!!unavailable || !targetModel}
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
                  {t.role === 'assistant' && t.content ? (
                    <div className="chat-msg__text chat-msg__text--md">
                      <Markdown text={typeof t.content === 'string' ? t.content : ''} />
                    </div>
                  ) : (
                    <p className="chat-msg__text">
                      {(t.role === 'user'
                        ? t.displayText ?? (typeof t.content === 'string' ? t.content : '')
                        : typeof t.content === 'string' ? t.content : '') || (
                        <span className="dim">
                          The model returned no text (reasoning models can spend the whole token budget thinking). Try again or pick another model.
                        </span>
                      )}
                    </p>
                  )}
                  {t.role === 'user' && t.attachments?.length ? (
                    <div className="chat-msg__attachments" aria-label="Attached files">
                      {t.attachments.map((attachment) => (
                        <span className="chat-attachment chat-attachment--sent" key={attachment.id}>
                          {attachment.imageUrl
                            ? <img src={attachment.imageUrl} alt={attachment.name} />
                            : <FileText aria-hidden size={15} />}
                          <span>{attachment.name}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {t.meta && (
                    <p className="chat-msg__meta">
                      {typeof t.content === 'string' && t.content && <CopyReply text={t.content} />}
                      {t.meta.provider && <span className="tag">{t.meta.provider}</span>}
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
                  <div className="chat-msg__text chat-msg__text--md">
                    <Markdown text={streamed} />
                  </div>
                ) : (
                  <p className="chat-msg__text dim">
                    <Loader2 className="spin" aria-hidden /> {chosen ? 'Thinking…' : 'Choosing a model and thinking…'}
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
          className="llm-playground__composer chat-composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <input
            ref={fileInputRef}
            className="sr-only"
            type="file"
            multiple
            accept=".jpg,.jpeg,.png,.webp,.pdf,.docx,.txt,.md,.csv"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              void addAttachments(files)
            }}
          />
          {attachments.length > 0 && (
            <div className="chat-composer__attachments" aria-label="Files to send">
              {attachments.map((attachment) => (
                <span className="chat-attachment" key={attachment.id}>
                  {attachment.imageUrl
                    ? <img src={attachment.imageUrl} alt="" />
                    : <FileText aria-hidden size={15} />}
                  <span className="chat-attachment__name" title={attachment.name}>{attachment.name}</span>
                  <button
                    type="button"
                    className="chat-attachment__remove"
                    onClick={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}
                    aria-label={`Remove ${attachment.name}`}
                    disabled={sending}
                  >
                    <X aria-hidden size={14} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {attachmentModelError && <p className="chat-notice chat-notice--bad" role="alert">{attachmentModelError}</p>}
          <div className="chat-composer__shell">
            <button
              type="button"
              className="chat-composer__attach"
              onClick={() => fileInputRef.current?.click()}
              disabled={sending || processingFiles || attachments.length >= CHAT_MAX_ATTACHMENTS}
              aria-label={processingFiles ? 'Processing attachments' : 'Add attachments'}
              title="Add images or documents"
            >
              {processingFiles
                ? <Loader2 className="spin" aria-hidden size={17} />
                : <Plus aria-hidden size={18} strokeWidth={2.25} />}
            </button>
            <label htmlFor="chat-input" className="sr-only">
              Message
            </label>
            <textarea
              id="chat-input"
              ref={inputRef}
              className="chat-composer__input"
              rows={1}
              value={draft}
              maxLength={CHAT_MAX_MESSAGE_CHARS}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={placeholder}
              disabled={!!unavailable || processingFiles}
            />
            <div className="chat-composer__tools">
              <button
                type="button"
                ref={autoBtnRef}
                className="chat-composer__auto"
                title={modelLabel}
                aria-haspopup="dialog"
                aria-expanded={pickerOpen}
                onClick={() => (pickerOpen ? setPickerOpen(false) : openPicker())}
              >
                {autoLabel}
                <ChevronDown aria-hidden size={14} strokeWidth={2.25} />
              </button>
              <button type="button" className="chat-composer__mic" disabled aria-label="Voice input" title="Voice input coming soon">
                <Mic aria-hidden size={18} strokeWidth={2} />
              </button>
              {sending ? (
                <button type="button" className="chat-composer__send" onClick={stop} aria-label="Stop">
                  <Square aria-hidden size={14} fill="currentColor" />
                </button>
              ) : (
                <button type="submit" className="chat-composer__send" disabled={!canSend} aria-label="Send">
                  <Send aria-hidden size={16} strokeWidth={2.25} />
                </button>
              )}
            </div>
          </div>
          {pickerOpen &&
            menuBox &&
            createPortal(
              <div
                ref={menuRef}
                className="model-picker"
                role="dialog"
                aria-label="Choose a model"
                style={{ bottom: menuBox.bottom, right: menuBox.right }}
              >
                <label className="model-picker__search">
                  <Search aria-hidden size={15} />
                  <span className="sr-only">Search models</span>
                  <input
                    ref={searchRef}
                    type="search"
                    value={modelQuery}
                    placeholder="Search models"
                    onChange={(e) => setModelQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.preventDefault()
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="model-picker__row model-picker__row--auto"
                  onClick={() => {
                    setChosen(undefined)
                    setPickerOpen(false)
                  }}
                >
                  <span>Auto</span>
                  <span className={`model-picker__switch ${chosen ? '' : 'is-on'}`} aria-hidden />
                </button>
                {modelChoices.length === 0 ? (
                  <ul className="model-picker__list">
                    <li className="model-picker__empty">
                      {availability
                        ? 'No models match your search.'
                        : availabilityError
                          ? 'The model list is unavailable.'
                          : 'Models are still loading.'}
                    </li>
                  </ul>
                ) : (
                  <div className="model-picker__groups">
                    {groups.map((g) => (
                      <section key={g.tag} className="model-picker__group">
                        <h3 className="model-picker__group-title">
                          {g.label}
                          <span className="model-picker__group-blurb">{g.blurb}</span>
                        </h3>
                        <ul className="model-picker__list">{g.models.map((m, i) => modelRow(m, i === 0))}</ul>
                      </section>
                    ))}
                    {untagged.length > 0 && (
                      <section className="model-picker__group">
                        {!searching && (
                          <h3 className="model-picker__group-title">
                            {groups.length > 0 ? 'Other models' : 'All models'}
                          </h3>
                        )}
                        <ul className="model-picker__list">{untagged.map((m) => modelRow(m, false))}</ul>
                      </section>
                    )}
                  </div>
                )}
                <Link to={LLM_PATHS.models} className="model-picker__more" onClick={() => setPickerOpen(false)}>
                  More Models
                </Link>
              </div>,
              autoBtnRef.current?.closest('.llm-app') ?? document.body,
            )}
        </form>
        <p className="chat-fine dim">
          Files are read in your browser and sent with your prompt to the selected model provider. Chats are not saved.
          Up to 4 files: PNG, JPG, WebP (4 MB each, 8 MB total); PDF (25 pages max), DOCX, TXT, MD, CSV (10 MB).
          Scanned PDFs are not supported.
        </p>
      </section>
    </div>
  )
}
