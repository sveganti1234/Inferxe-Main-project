import { useSearchParams } from 'react-router-dom'
import { usePageMeta } from '../../../lib/hooks'
import { ChatPanel } from '../components/ChatPanel'

export default function ChatPage() {
  usePageMeta('Playground · LLM Portal', 'Try a prompt or type your own in the Inferxe LLM playground.')
  const model = useSearchParams()[0].get('model') || undefined

  return (
    <div className="llm-page llm-playground-page">
      {/* key: a new pinned model starts a fresh conversation */}
      <ChatPanel key={model ?? 'auto'} model={model} />
    </div>
  )
}
