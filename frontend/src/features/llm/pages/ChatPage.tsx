import { ArrowLeft, FlaskConical } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { ChatPanel } from '../components/ChatPanel'
import { LLM_PATHS, LLM_PORTAL_PATH } from '../paths'

export default function ChatPage() {
  usePageMeta('Playground · LLM Portal', 'Chat with any model on Inferxe through one gateway.')
  const model = useSearchParams()[0].get('model') || undefined

  return (
    <div className="llm-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Playground</h1>
          <p className="llm-page-header__sub">
            Chat with any model from Groq, OpenRouter, Gemini or NVIDIA through one gateway, and switch models at any
            time. Every reply shows the provider, tokens, latency and cost. <Link to={LLM_PATHS.models}>Compare models</Link>.
          </p>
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
            <p className="llm-page-card__sub">Pick a model, then send a message</p>
          </div>
        </header>

        {/* key: opening another model from the Models page starts a new conversation */}
        <ChatPanel key={model ?? 'default'} model={model} />
      </section>
    </div>
  )
}
