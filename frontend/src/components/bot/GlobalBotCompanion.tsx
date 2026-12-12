import React, { useState, useRef, useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { BotAvatar } from 'bot-avatars'
import { Send, Sparkles, X, RotateCcw } from 'lucide-react'
import { getSession, getPortalRole, isAdminPortalRole } from '../../lib/authStore'
import { isLlmPortalPath } from '../../features/llm/paths'
import {
  ChatScope,
  ChatMessage,
  resolveChatScope,
  loadScopeMessages,
  saveScopeMessages,
  clearScopeMessages,
  loadScopeSession,
  saveScopeSession,
  getQuickPromptsForScope,
} from '../../lib/chatStore'
import { askVerifiedAssistant, ASSISTANT_UNAVAILABLE } from '../../lib/verifiedChat'
import { CHATBOT_STATUS_LABEL, useChatbotStatus } from '../../lib/chatHealth'

export function FormattedMessage({ text }: { text: string }) {
  // Parse inline markdown tokens: **bold**, `code`, [label](url), *italic*
  const parseInline = (line: string): React.ReactNode[] => {
    let normalized = line
    if (!normalized.includes('**')) {
      const labelMatch = normalized.match(/^([A-Za-z0-9\s/&,–—-]+):(\s+.+)$/)
      if (labelMatch) {
        normalized = `**${labelMatch[1]}**:${labelMatch[2]}`
      }
    }

    const regex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g
    const parts = normalized.split(regex)

    return parts.map((part, index) => {
      if (!part) return null

      // **bold** -> <strong>
      if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
        return (
          <strong key={index} className="bot-msg-strong">
            {part.slice(2, -2)}
          </strong>
        )
      }

      // `code` -> <code>
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return (
          <code key={index} className="bot-msg-code">
            {part.slice(1, -1)}
          </code>
        )
      }

      // *italic* -> <em>
      if (part.startsWith('*') && part.endsWith('*') && part.length >= 2) {
        return <em key={index}>{part.slice(1, -1)}</em>
      }

      // [label](url) -> internal Link or external <a>
      const linkMatch = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (linkMatch) {
        const [, label, url] = linkMatch
        if (url.startsWith('/')) {
          return (
            <Link key={index} to={url} className="bot-msg-link">
              {label}
            </Link>
          )
        }
        return (
          <a
            key={index}
            href={url}
            className="bot-msg-link"
            target="_blank"
            rel="noreferrer"
          >
            {label}
          </a>
        )
      }

      return part
    })
  }

  const rawLines = text.split('\n')
  const elements: React.ReactNode[] = []
  let currentList: { type: 'ul' | 'ol'; items: React.ReactNode[] } | null = null
  let inCodeBlock = false
  let codeBlockLines: string[] = []
  let tableLines: string[] = []

  // Markdown pipe tables (GPU comparisons): a header row, a |---| separator, then body rows. Rendered as a real
  // table in a horizontally scrollable region, so wide comparisons stay readable on phones.
  const isTableSeparator = (cells: string[]) => cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c))
  const flushTable = () => {
    if (tableLines.length === 0) return
    const lines = tableLines
    tableLines = []
    if (lines.length < 2) { // a lone "| ... |" line is text, not a table
      lines.forEach((l, i) => elements.push(<p key={`tp-${elements.length}-${i}`} className="bot-msg-p">{parseInline(l)}</p>))
      return
    }
    const rows = lines.map((l) => l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()))
    const hasHeader = isTableSeparator(rows[1])
    const header = hasHeader ? rows[0] : null
    const body = rows.slice(hasHeader ? 2 : 0).filter((r) => !isTableSeparator(r))
    elements.push(
      <div key={`table-${elements.length}`} className="bot-msg-table-wrap" role="region" aria-label="Comparison table" tabIndex={0}>
        <table className="bot-msg-table">
          {header && (
            <thead>
              <tr>{header.map((c, i) => <th key={i} scope="col">{parseInline(c)}</th>)}</tr>
            </thead>
          )}
          <tbody>
            {body.map((r, ri) => (
              <tr key={ri}>
                {r.map((c, ci) => (ci === 0 && header
                  ? <th key={ci} scope="row">{parseInline(c)}</th>
                  : <td key={ci}>{parseInline(c)}</td>))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  const flushList = () => {
    if (!currentList) return
    if (currentList.type === 'ul') {
      elements.push(
        <ul key={`ul-${elements.length}`} className="bot-msg-list bot-msg-list--ul">
          {currentList.items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ul>
      )
    } else {
      elements.push(
        <ol key={`ol-${elements.length}`} className="bot-msg-list bot-msg-list--ol">
          {currentList.items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
        </ol>
      )
    }
    currentList = null
  }

  rawLines.forEach((rawLine, idx) => {
    const line = rawLine.trim()

    // Code block fences ```
    if (line.startsWith('```')) {
      flushList()
      flushTable()
      if (inCodeBlock) {
        elements.push(
          <pre key={`code-${idx}`} className="bot-msg-pre">
            <code className="bot-msg-codeblock">{codeBlockLines.join('\n')}</code>
          </pre>
        )
        codeBlockLines = []
        inCodeBlock = false
      } else {
        inCodeBlock = true
        codeBlockLines = []
      }
      return
    }

    if (inCodeBlock) {
      codeBlockLines.push(rawLine)
      return
    }

    if (/^\|.*\|$/.test(line)) {
      flushList()
      tableLines.push(line)
      return
    }
    flushTable()

    if (!line) {
      flushList()
      return
    }

    // Heading 3: starts with ###
    if (line.startsWith('### ')) {
      flushList()
      elements.push(
        <h4 key={`h-${idx}`} className="bot-msg-heading">
          {parseInline(line.replace(/^###\s+/, ''))}
        </h4>
      )
      return
    }

    // Bullet list item: starts with •, -, or *
    const bulletMatch = line.match(/^[•\-*]\s+(.+)$/)
    if (bulletMatch) {
      if (currentList && currentList.type !== 'ul') flushList()
      if (!currentList) currentList = { type: 'ul', items: [] }
      currentList.items.push(parseInline(bulletMatch[1]))
      return
    }

    // Numbered list item: starts with 1., 2., etc.
    const numberedMatch = line.match(/^(\d+)\.\s+(.+)$/)
    if (numberedMatch) {
      if (currentList && currentList.type !== 'ol') flushList()
      if (!currentList) currentList = { type: 'ol', items: [] }
      currentList.items.push(parseInline(numberedMatch[2]))
      return
    }

    flushList()
    elements.push(
      <p key={`p-${idx}`} className="bot-msg-p">
        {parseInline(line)}
      </p>
    )
  })

  flushList()
  flushTable()
  if (inCodeBlock && codeBlockLines.length > 0) {
    elements.push(
      <pre key="code-final" className="bot-msg-pre">
        <code className="bot-msg-codeblock">{codeBlockLines.join('\n')}</code>
      </pre>
    )
  }

  return <div className="bot-chat-msg__formatted">{elements}</div>
}

export function GlobalBotCompanion() {
  const location = useLocation()
  const activeScope = resolveChatScope(location.pathname)
  const currentScopeRef = useRef<ChatScope>(activeScope)

  const [isOpen, setIsOpen] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem('inferxe_chat_open') === '1'
    } catch {
      return false
    }
  })
  const [inputVal, setInputVal] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadScopeMessages(activeScope))
  const [isTyping, setIsTyping] = useState(false)
  const { status: botStatus, report: reportBotStatus } = useChatbotStatus(isOpen)

  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const chatWindowRef = useRef<HTMLDivElement>(null)
  const launcherRef = useRef<HTMLDivElement>(null)

  // Switch chat scope when navigating between public, customer, and admin portals
  useEffect(() => {
    const nextScope = resolveChatScope(location.pathname)
    if (nextScope !== currentScopeRef.current) {
      saveScopeMessages(currentScopeRef.current, messages)
      currentScopeRef.current = nextScope
      const freshMessages = loadScopeMessages(nextScope)
      setMessages(freshMessages)
      setInputVal('')
      setIsTyping(false)
    }
  }, [location.pathname])

  // Also listen for authentication state changes (login, logout, portal switch)
  useEffect(() => {
    const handleAuthChange = () => {
      const nextScope = resolveChatScope(location.pathname)
      currentScopeRef.current = nextScope
      const freshMessages = loadScopeMessages(nextScope)
      setMessages(freshMessages)
      setInputVal('')
      setIsTyping(false)
    }

    const handleOpenBot = () => {
      setIsOpen(true)
      try {
        sessionStorage.setItem('inferxe_chat_open', '1')
      } catch {}
    }

    window.addEventListener('inferxe_open_bot', handleOpenBot)
    window.addEventListener('inferxe_auth_change', handleAuthChange)
    window.addEventListener('storage', handleAuthChange)
    return () => {
      window.removeEventListener('inferxe_open_bot', handleOpenBot)
      window.removeEventListener('inferxe_auth_change', handleAuthChange)
      window.removeEventListener('storage', handleAuthChange)
    }
  }, [location.pathname])

  // Automatically save messages for the active scope whenever they change
  useEffect(() => {
    if (messages && messages.length > 0) {
      saveScopeMessages(currentScopeRef.current, messages)
    }
  }, [messages])

  const [isLight, setIsLight] = useState<boolean>(() => {
    if (typeof document !== 'undefined') {
      return (
        document.documentElement.getAttribute('data-theme') === 'light' ||
        document.documentElement.classList.contains('light')
      )
    }
    return false
  })

  useEffect(() => {
    const updateTheme = () => {
      const light =
        document.documentElement.getAttribute('data-theme') === 'light' ||
        document.documentElement.classList.contains('light')
      setIsLight(light)
    }
    updateTheme()
    const observer = new MutationObserver(updateTheme)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    })
    return () => observer.disconnect()
  }, [])

  // Console mint (forest accent #6ee0a1); a deeper mint keeps contrast on light pages.
  const botColor = isLight ? '#49c27f' : '#6ee0a1'

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }

  useEffect(() => {
    if (isOpen) {
      scrollToBottom()
      setTimeout(() => inputRef.current?.focus(), 150)
    }
  }, [isOpen, messages, isTyping])

  const handleSend = async (textToSend?: string) => {
    const text = (textToSend || inputVal).trim()
    if (!text || isTyping) return

    const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const nowTs = Date.now()
    const userMsg: ChatMessage = {
      id: `usr-${nowTs}`,
      sender: 'user',
      text,
      time: now,
      timestamp: nowTs,
    }

    const updatedMessages = [...messages, userMsg]
    setMessages(updatedMessages)
    saveScopeMessages(currentScopeRef.current, updatedMessages)
    setInputVal('')
    setIsTyping(true)

    try {
      const isInsideWorkspace = location.pathname.startsWith('/dashboard') || isLlmPortalPath(location.pathname)
      const session = getSession()
      const portalRole = getPortalRole(session?.user?.role)
      const isAdmin = isInsideWorkspace && (
        isAdminPortalRole(session?.user?.role) ||
        portalRole === 'admin' ||
        location.pathname.startsWith('/dashboard/provider') ||
        location.pathname.startsWith('/dashboard/users')
      )
      const userRole = !session ? 'guest' : (isAdmin ? 'admin' : 'customer')

      // Every message goes to the backend, which applies the privacy, security and verified-RAG safeguards; the
      // widget has no answers of its own (only a plain greeting is answered locally, see lib/verifiedChat.ts).
      const history = messages.slice(-6).map((m) => ({
        role: (m.sender === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m.text,
      }))
      // One server session per scope and account: sent back with each message, replaced by whatever the
      // server returns (a new session after sign-in, an account switch, an organization change or expiry).
      const scope = currentScopeRef.current
      const owner = session?.user?.id ?? 'guest'
      const result = await askVerifiedAssistant(text, history, { userRole, currentPath: location.pathname },
        { session: loadScopeSession(scope, owner) })
      const replyText = result.text
      const replySources = undefined as ChatMessage['sources']
      const replyIsError =
        result.status === 'backend_unreachable' ||
        result.status === 'timeout' ||
        result.status.startsWith('http_')
      if (result.session) saveScopeSession(scope, { ...result.session, owner })
      if (result.status === 'backend_unreachable') reportBotStatus('offline')
      else if (result.status !== 'greeting' && result.status !== 'timeout') reportBotStatus('online')

      const botTs = Date.now()
      const botMsg: ChatMessage = {
        id: `bot-${botTs}`,
        sender: 'bot',
        text: replyText,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        timestamp: botTs,
        ...(replySources && replySources.length > 0 ? { sources: replySources } : {}),
        ...(replyIsError ? { isError: true } : {}),
      }
      setMessages((prev) => {
        const next = [...prev, botMsg]
        saveScopeMessages(currentScopeRef.current, next)
        return next
      })
    } catch {
      const botTs = Date.now()
      // An unexpected error never falls back to hardcoded product answers.
      const botMsg: ChatMessage = {
        id: `bot-${botTs}`,
        sender: 'bot',
        text: ASSISTANT_UNAVAILABLE,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        timestamp: botTs,
        isError: true,
      }
      setMessages((prev) => {
        const next = [...prev, botMsg]
        saveScopeMessages(currentScopeRef.current, next)
        return next
      })
    } finally {
      setIsTyping(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleSend()
    }
  }

  const handleReset = () => {
    const fresh = clearScopeMessages(currentScopeRef.current)
    setMessages(fresh)
  }

  const toggleOpen = () => {
    setIsOpen((prev) => {
      const next = !prev
      try {
        sessionStorage.setItem('inferxe_chat_open', next ? '1' : '0')
      } catch {
        /* storage unavailable */
      }
      return next
    })
  }

  const closeChat = () => {
    setIsOpen(false)
    try {
      sessionStorage.setItem('inferxe_chat_open', '0')
    } catch {
      /* storage unavailable */
    }
  }

  // Close chat window on outside click or Escape key (Existing Main Design interaction)
  useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null
      if (!target) return

      // Do nothing if clicking inside the chat window
      if (chatWindowRef.current && chatWindowRef.current.contains(target)) {
        return
      }

      // Do nothing if clicking on the launcher itself (launcher onClick handles toggling)
      if (launcherRef.current && launcherRef.current.contains(target)) {
        return
      }

      closeChat()
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeChat()
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('touchstart', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('touchstart', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  const quickPrompts = getQuickPromptsForScope(activeScope, location.pathname)

  const headerTitle =
    activeScope === 'admin'
      ? 'Inferxe Admin Assistant'
      : activeScope === 'customer'
      ? 'Inferxe Customer Assistant'
      : 'Inferxe AI Assistant'

  // Live backend status (lib/chatHealth.ts), not a fixed "Online".
  const statusLabel = CHATBOT_STATUS_LABEL[botStatus]
  const headerStatus =
    activeScope === 'admin'
      ? `Admin Console • ${statusLabel}`
      : activeScope === 'customer'
      ? `Customer Portal • ${statusLabel}`
      : statusLabel

  return (
    <>
      {/* Backdrop overlay: clicking on the side / outside closes the chat window */}
      {isOpen && (
        <div
          className="bot-chat-backdrop"
          onClick={closeChat}
          aria-hidden="true"
        />
      )}

      <div className="bot-chat-wrapper" aria-label="Inferxe Chatbot" data-theme={isLight ? 'light' : 'dark'}>
        {/* ── Chat Window ────────────────────────────────────────────── */}
        {isOpen && (
          <div
            ref={chatWindowRef}
            className="bot-chat-window"
            role="dialog"
            aria-modal="true"
            aria-label="Inferxe AI Chat Window"
            data-theme={isLight ? 'light' : 'dark'}
          >
            {/* Header */}
            <div className="bot-chat-header">
              <div className="bot-chat-header__profile">
                <div className="bot-chat-header__avatar">
                  <BotAvatar
                    type="ghost"
                    state={isTyping ? 'working' : 'default'}
                    face="mouth"
                    size={38}
                    color={botColor}
                    shading="fabric"
                    interactive={true}
                  />
                </div>
                <div className="bot-chat-header__info">
                  <div className="bot-chat-header__name">{headerTitle}</div>
                  <div className="bot-chat-header__status" role="status" aria-live="polite" data-status={botStatus}>
                    <span className={`bot-dot-static bot-dot-static--${botStatus}`} aria-hidden="true" />
                    <span>{headerStatus}</span>
                  </div>
                </div>
              </div>

              <div className="bot-chat-header__actions">
                <button
                  type="button"
                  className="bot-chat-icon-btn"
                  onClick={handleReset}
                  title="Restart conversation"
                  aria-label="Restart conversation"
                >
                  <RotateCcw size={14} />
                </button>
                <button
                  type="button"
                  className="bot-chat-icon-btn"
                  onClick={closeChat}
                  title="Close chat"
                  aria-label="Close chat"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* Messages Area */}
            <div className="bot-chat-messages">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`bot-chat-msg ${m.sender === 'user' ? 'bot-chat-msg--user' : 'bot-chat-msg--bot'}${m.isError ? ' bot-chat-msg--error' : ''}`}
                >
                  {m.sender === 'bot' && (
                    <div className="bot-chat-msg__bot-avatar">
                      <BotAvatar
                        type="ghost"
                        state="default"
                        face="mouth"
                        size={26}
                        color={botColor}
                        shading="fabric"
                        interactive={false}
                      />
                    </div>
                  )}
                  <div className="bot-chat-msg__bubble">
                    <FormattedMessage text={m.text} />
                    <span className="bot-chat-msg__time">{m.time}</span>
                  </div>
                </div>
              ))}

              {/* Thinking / Typing indicator */}
              {isTyping && (
                <div className="bot-chat-msg bot-chat-msg--bot">
                  <div className="bot-chat-msg__bot-avatar">
                    <BotAvatar
                      type="ghost"
                      state="working"
                      face="mouth"
                      size={26}
                      color={botColor}
                      shading="fabric"
                      interactive={false}
                    />
                  </div>
                  <div className="bot-chat-msg__bubble bot-chat-msg__bubble--typing">
                    <span className="bot-typing-dot" />
                    <span className="bot-typing-dot" />
                    <span className="bot-typing-dot" />
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Quick Prompt Suggestions */}
            {messages.length <= 2 && (
              <div className="bot-chat-quick-prompts">
                {quickPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="bot-quick-chip"
                    onClick={() => handleSend(prompt)}
                  >
                    <Sparkles size={11} className="bot-quick-chip__icon" />
                    <span>{prompt}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Input Box */}
            <div className="bot-chat-footer">
              <input
                ref={inputRef}
                type="text"
                className="bot-chat-input"
                placeholder="Ask a question or enter prompt..."
                aria-label="Message the Inferxe assistant"
                value={inputVal}
                onChange={(e) => setInputVal(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={isTyping}
              />
              <button
                type="button"
                className="bot-chat-send-btn"
                onClick={() => handleSend()}
                disabled={!inputVal.trim() || isTyping}
                aria-label="Send prompt"
              >
                <Send size={15} />
              </button>
            </div>
          </div>
        )}

        {/* ── Persistent Floating Bot Launcher (Only the Bot - Existing Main Design) ── */}
        <div
          ref={launcherRef}
          className="bot-chat-launcher"
          onClick={toggleOpen}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              toggleOpen()
            }
          }}
          title={isOpen ? 'Close AI Chat' : 'Chat with Inferxe AI'}
          role="button"
          tabIndex={0}
          aria-label={isOpen ? 'Close AI Chat' : 'Chat with Inferxe AI'}
        >
          <BotAvatar
            type="ghost"
            state={isTyping ? 'working' : 'default'}
            face="mouth"
            size={64}
            color={botColor}
            shading="fabric"
            interactive={true}
          />
        </div>
      </div>
    </>
  )
}
