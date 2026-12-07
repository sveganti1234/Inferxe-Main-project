import { Link, useSearchParams } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { ChatPanel } from '../components/ChatPanel'
import { LLM_PATHS, LLM_PORTAL_PATH } from '../paths'

export default function ChatPage() {
  usePageMeta('Playground · LLM Portal', 'One chat where each message is routed to the model that fits it best.')
  const model = useSearchParams()[0].get('model') || undefined

  return (
    <>
      <header className="llm-head">
        <h1 className="llm-head__title">Playground</h1>
        {model ? (
          <p className="llm-head__sub">
            Every message goes to <code>{model}</code>. <Link to={LLM_PATHS.playground}>Switch to automatic routing</Link> or{' '}
            <Link to={LLM_PORTAL_PATH}>pick another model</Link>.
          </p>
        ) : (
          <p className="llm-head__sub">One chat where each message is routed to the model that fits it best. Every reply shows which model answered.</p>
        )}
      </header>
      {/* key: a new model starts a new conversation */}
      <ChatPanel key={model ?? 'auto'} model={model} />
    </>
  )
}
