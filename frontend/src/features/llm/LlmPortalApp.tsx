/**
 * Inferxe LLM Portal (part 2). A portal of its own, next to the admin and customer portals, mounted by App.tsx
 * at /llm/* inside <LlmGuard>. It shares sign-in with the other portals and nothing else: its API is the LLM portal
 * service (/api/llm), not the GPU inference API.
 */
import { Navigate, Route, Routes } from 'react-router-dom'
import { Box, KeyRound, Rocket, ScrollText, SlidersVertical } from 'lucide-react'
import './styles/llm.css'
import './styles/chat.css'
import { LlmShell } from './shell/LlmShell'
import ChatPage from './pages/ChatPage'
import MarketplacePage from './pages/MarketplacePage'
import SettingsPage from './pages/SettingsPage'
import PlannedPage from './pages/PlannedPage'
import { LLM_PATHS, LLM_PORTAL_PATH } from './paths'

/** Route path relative to /llm. */
const sub = (path: string) => path.slice(LLM_PORTAL_PATH.length + 1)

export default function LlmPortalApp() {
  return (
    <Routes>
      <Route element={<LlmShell />}>
        <Route index element={<MarketplacePage />} />
        <Route path={sub(LLM_PATHS.playground)} element={<ChatPage />} />
        <Route
          path={sub(LLM_PATHS.fineTuning)}
          element={<PlannedPage title="Fine Tuning" icon={SlidersVertical} sub="Adapt a marketplace model to your own data." empty="You have no fine-tuning jobs." />}
        />
        <Route
          path={sub(LLM_PATHS.models)}
          element={<PlannedPage title="Models" icon={Box} sub="Your own models: fine-tuned results and models you upload." empty="You have no models yet." />}
        />
        <Route
          path={sub(LLM_PATHS.deployments)}
          element={<PlannedPage title="Deployments" icon={Rocket} sub="Dedicated endpoints serving a model for your applications." empty="You have no deployments." />}
        />
        <Route
          path={sub(LLM_PATHS.secrets)}
          element={<PlannedPage title="Secrets" icon={KeyRound} sub="API keys and credentials your deployments and fine-tuning jobs use." empty="You have no secrets stored." />}
        />
        <Route path={sub(LLM_PATHS.settings)} element={<SettingsPage />} />
        <Route
          path={sub(LLM_PATHS.auditLogs)}
          element={<PlannedPage title="Audit Logs" icon={ScrollText} sub="A record of who did what in your LLM portal account." empty="No activity has been recorded." />}
        />
        <Route path="*" element={<Navigate to={LLM_PORTAL_PATH} replace />} />
      </Route>
    </Routes>
  )
}
