/**
 * Inferxe LLM Portal (part 2). A portal of its own, next to the admin and customer portals, mounted by App.tsx
 * at /llm/* inside <LlmGuard>. It shares sign-in with the other portals and nothing else: its API is the LLM portal
 * service (/api/llm), not the GPU inference API.
 */
import { Navigate, Route, Routes } from 'react-router-dom'
import './styles/llm.css'
import './styles/chat.css'
import { LlmShell } from './shell/LlmShell'
import ChatPage from './pages/ChatPage'
import { LLM_PORTAL_PATH } from './paths'

export default function LlmPortalApp() {
  return (
    <Routes>
      <Route element={<LlmShell />}>
        <Route index element={<ChatPage />} />
        <Route path="*" element={<Navigate to={LLM_PORTAL_PATH} replace />} />
      </Route>
    </Routes>
  )
}
