/**
 * Inferxe LLM Portal (part 2). A portal of its own, next to the admin and customer portals, mounted by App.tsx
 * at /llm/* inside <LlmGuard>. It shares sign-in with the other portals and nothing else: its API is the LLM portal
 * service (/api/llm), not the GPU inference API.
 */
import { Navigate, Route, Routes, useOutletContext } from 'react-router-dom'
import { ChartColumn, LifeBuoy, Wallet } from 'lucide-react'
import '../customer/styles/customer.css'
import './styles/llm.css'
import './styles/chat.css'
import NotificationsPage from '../customer/pages/NotificationsPage'
import type { ConsoleTheme } from '../customer/shell/useConsoleTheme'
import { LlmShell } from './shell/LlmShell'
import ApiKeysPage from './pages/ApiKeysPage'
import ChatPage from './pages/ChatPage'
import ModelsPage from './pages/ModelsPage'
import ModelDetailPage from './pages/ModelDetailPage'
import WishlistPage from './pages/WishlistPage'
import OrdersHistoryPage from './pages/OrdersHistoryPage'
import OverviewPage from './pages/OverviewPage'
import SettingsPage from './pages/SettingsPage'
import PlannedPage from './pages/PlannedPage'
import { LLM_PATHS, LLM_PORTAL_PATH } from './paths'

/** Route path relative to /llm. */
const sub = (path: string) => path.slice(LLM_PORTAL_PATH.length + 1)

/** Hosts the shared customer NotificationsPage inside the LLM portal theme context. */
function LlmNotificationsRoute() {
  const theme = useOutletContext<ConsoleTheme | undefined>() ?? 'forest'
  return (
    <div className="llm-page">
      <div className="cx-app llm-models-host" data-cx-theme={theme}>
        <div className="cx-content llm-models-content">
          <NotificationsPage portal="llm" />
        </div>
      </div>
    </div>
  )
}

export default function LlmPortalApp() {
  return (
    <Routes>
      <Route element={<LlmShell />}>
        <Route index element={<OverviewPage />} />
        <Route path={sub(LLM_PATHS.models)} element={<ModelsPage />} />
        <Route path={`${sub(LLM_PATHS.models)}/:modelId`} element={<ModelDetailPage />} />
        <Route path={sub(LLM_PATHS.wishlist)} element={<WishlistPage />} />
        <Route path={sub(LLM_PATHS.playground)} element={<ChatPage />} />
        <Route path={sub(LLM_PATHS.apiKeys)} element={<ApiKeysPage />} />
        <Route path={sub(LLM_PATHS.ordersHistory)} element={<OrdersHistoryPage />} />
        <Route
          path={sub(LLM_PATHS.usage)}
          element={<PlannedPage title="Usage & Analytics" icon={ChartColumn} sub="Token consumption, cost and performance by model and provider." empty="No usage recorded yet." />}
        />
        <Route
          path={sub(LLM_PATHS.billing)}
          element={<PlannedPage title="Billing" icon={Wallet} sub="Credits, per-token pricing and transactions." empty="No transactions yet." />}
        />
        <Route path={sub(LLM_PATHS.settings)} element={<SettingsPage />} />
        <Route path={sub(LLM_PATHS.notifications)} element={<LlmNotificationsRoute />} />
        <Route
          path={sub(LLM_PATHS.support)}
          element={<PlannedPage title="Support" icon={LifeBuoy} sub="Get help with the LLM portal." empty="Support requests are not open yet." />}
        />
        <Route path="*" element={<Navigate to={LLM_PORTAL_PATH} replace />} />
      </Route>
    </Routes>
  )
}
