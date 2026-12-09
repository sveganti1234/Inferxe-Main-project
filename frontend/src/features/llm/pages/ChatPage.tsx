import { ArrowLeft, FlaskConical } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { ChatPanel } from '../components/ChatPanel'
import { LLM_PATHS, LLM_PORTAL_PATH } from '../paths'

export default function ChatPage() {
  usePageMeta('Playground · LLM Portal', 'One chat where each message is routed to the model that fits it best.')
  const model = useSearchParams()[0].get('model') || undefined

  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Playground</h1>
          {model ? (
            <p className="llm-page-header__sub">
              Every message goes to <code>{model}</code>.{' '}
              <Link to={LLM_PATHS.playground}>Switch to automatic routing</Link> or{' '}
              <Link to={LLM_PATHS.models}>pick another model</Link>.
            </p>
          ) : (
            <p className="llm-page-header__sub">
              One chat where each message is routed to the model that fits it best. Every reply shows which model
              answered.
            </p>
          )}
        </div>
        <Link to={LLM_PORTAL_PATH} className="llm-backlink">
          <ArrowLeft size={15} aria-hidden /> Back to overview
        </Link>
      </header>

      <section className="llm-panel llm-page-card" aria-labelledby="llm-play-title">
        <header className="llm-page-card__head">
          <div>
            <h2 id="llm-play-title" className="llm-page-card__title">
              <FlaskConical size={17} aria-hidden /> Chat session
            </h2>
            <p className="llm-page-card__sub">
              {model ? `Pinned to ${model}` : 'Auto routing picks a model per message'}
            </p>
          </div>
          <span className="llm-pill">{model ? 'Pinned' : 'Auto'}</span>
        </header>

        {/* key: a new model starts a new conversation */}
        <ChatPanel key={model ?? 'auto'} model={model} />
      </section>
    </div>
  )
}
