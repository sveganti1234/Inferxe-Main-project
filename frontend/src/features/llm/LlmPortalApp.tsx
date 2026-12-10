/**
 * Inferxe LLM Portal (part 2). A portal of its own, next to the admin and customer portals, mounted by App.tsx
 * at /llm/* inside <LlmGuard>. It shares sign-in with the other portals and nothing else: its API is the LLM portal
 * service (/api/llm), not the GPU inference API.
 */
import { Navigate, Route, Routes } from 'react-router-dom'
import { BookOpen, ChartColumn, KeyRound, LayoutDashboard, LifeBuoy, Wallet, Waypoints } from 'lucide-react'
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
        <Route
          index
          element={<PlannedPage title="Overview" icon={LayoutDashboard} sub="Your inference activity and account summary." empty="No inference activity yet." />}
        />
        <Route path={sub(LLM_PATHS.models)} element={<MarketplacePage />} />
        <Route path={sub(LLM_PATHS.playground)} element={<ChatPage />} />
        <Route
          path={sub(LLM_PATHS.routing)}
          element={<PlannedPage title="Routing" icon={Waypoints} sub="Auto routing and your provider preferences." empty="No routing preferences set." />}
        />
        <Route
          path={sub(LLM_PATHS.apiKeys)}
          element={<PlannedPage title="API Keys" icon={KeyRound} sub="One key for every model and provider on Inferxe." empty="You have no API keys." />}
        />
        <Route
          path={sub(LLM_PATHS.usage)}
          element={<PlannedPage title="Usage & Analytics" icon={ChartColumn} sub="Token consumption, cost and performance by model and provider." empty="No usage recorded yet." />}
        />
        <Route
          path={sub(LLM_PATHS.billing)}
          element={<PlannedPage title="Billing" icon={Wallet} sub="Credits, per-token pricing and transactions." empty="No transactions yet." />}
        />
        <Route
          path={sub(LLM_PATHS.docs)}
          element={<PlannedPage title="Documentation" icon={BookOpen} sub="API integration and SDK guides." empty="Documentation is being written." />}
        />
        <Route path={sub(LLM_PATHS.settings)} element={<SettingsPage />} />
        <Route
          path={sub(LLM_PATHS.support)}
          element={<PlannedPage title="Support" icon={LifeBuoy} sub="Get help with the LLM portal." empty="Support requests are not open yet." />}
        />
        <Route path="*" element={<Navigate to={LLM_PORTAL_PATH} replace />} />
      </Route>
    </Routes>
  )
}
