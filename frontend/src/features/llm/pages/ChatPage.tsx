import { Link, useSearchParams } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { ChatPanel } from '../components/ChatPanel'
import { LLM_PATHS } from '../paths'

export default function ChatPage() {
  usePageMeta('Playground · LLM Portal', 'Configure a model, try a prompt, and chat in one place.')
  const model = useSearchParams()[0].get('model') || undefined

  return (
    <div className="llm-page llm-playground-page">
      <header className="llm-page-header llm-playground-page__head">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Playground</h1>
          <p className="llm-page-header__sub">
            {model ? (
              <>
                Pinned to <code>{model}</code>. <Link to={LLM_PATHS.playground}>Use automatic routing</Link> or{' '}
                <Link to={LLM_PATHS.models}>browse the catalog</Link>.
              </>
            ) : (
              <>Try a prompt or type your own. Auto routing picks a model per message unless one is pinned.</>
            )}
          </p>
        </div>
      </header>

      {/* key: a new pinned model starts a fresh conversation */}
      <ChatPanel key={model ?? 'auto'} model={model} />
    </div>
  )
}
