import { usePageMeta } from '../../../lib/hooks'
import { ChatPanel } from '../components/ChatPanel'

export default function ChatPage() {
  usePageMeta('Chat · LLM Portal', 'One chat where each message is routed to the model that fits it best.')

  return (
    <>
      <header className="llm-head">
        <h1 className="llm-head__title">Chat</h1>
        <p className="llm-head__sub">One chat where each message is routed to the model that fits it best. Every reply shows which model answered.</p>
      </header>
      <ChatPanel />
    </>
  )
}
