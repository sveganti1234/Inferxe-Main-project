/**
 * Inferxe Console — native customer dashboard (preview at /dashboard/app/*).
 *
 * Mounted by App.tsx inside <CustomerGuard>, so every route here requires an authenticated
 * customer session. All data is loaded through the authenticated data layer; nothing is
 * stored in localStorage except UI preferences.
 */
import { lazy } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { Compass } from 'lucide-react'
import './styles/customer.css'
import { WorkspaceProvider } from './data/WorkspaceContext'
import { CONSOLE_BASE, CONSOLE_SECTIONS } from './navigation'
import { CustomerShell } from './shell/CustomerShell'
import { LLM_PATHS } from '../llm/paths'
// Overview is the landing page, so it stays in the console chunk; the rest load on demand
// (CustomerShell renders them inside a Suspense boundary).
import OverviewPage from './pages/OverviewPage'
const ApiKeysPage = lazy(() => import('./pages/ApiKeysPage'))
const NotificationsPage = lazy(() => import('./pages/NotificationsPage'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const BillingPage = lazy(() => import('./pages/BillingPage'))
const UsagePage = lazy(() => import('./pages/UsagePage'))
const DeveloperPage = lazy(() => import('./pages/DeveloperPage'))
const GpusPage = lazy(() => import('./pages/GpusPage'))
const ServerlessGpusPage = lazy(() => import('./pages/ServerlessGpusPage'))
const PlaygroundPage = lazy(() => import('./pages/PlaygroundPage'))
const DeploymentsPage = lazy(() => import('./pages/DeploymentsPage'))
const WishlistPage = lazy(() => import('./pages/WishlistPage'))
const StoragePage = lazy(() => import('./pages/StoragePage'))
const SshKeysPage = lazy(() => import('./pages/SshKeysPage'))
const OrdersPage = lazy(() => import('./pages/OrdersPage'))
const CheckoutPage = lazy(() => import('./pages/CheckoutPage'))
const RewardsPage = lazy(() => import('./pages/RewardsPage'))
const HelpPage = lazy(() => import('./pages/HelpPage'))
const SectionPreview = lazy(() => import('./pages/SectionPreview'))
import type { SectionId } from './navigation'
import type { ReactElement } from 'react'

/** Sections implemented natively so far; the rest show an honest in-progress preview. */
const IMPLEMENTED: Partial<Record<SectionId, () => ReactElement>> = {
  'api-keys': () => <ApiKeysPage />,
  notifications: () => <NotificationsPage portal="gpu" />,
  settings: () => <SettingsPage />,
  billing: () => <BillingPage />,
  usage: () => <UsagePage />,
  developer: () => <DeveloperPage />,
  gpus: () => <GpusPage />,
  'serverless-gpus': () => <ServerlessGpusPage activeTab="overview" />,
  'serverless-endpoints': () => <ServerlessGpusPage activeTab="endpoints" />,
  'serverless-profiles': () => <ServerlessGpusPage activeTab="profiles" />,
  'serverless-jobs': () => <ServerlessGpusPage activeTab="jobs" />,
  'serverless-usage': () => <ServerlessGpusPage activeTab="usage" />,
  playground: () => <PlaygroundPage />,
  deployments: () => <DeploymentsPage />,
  wishlist: () => <WishlistPage />,
  storage: () => <StoragePage />,
  'ssh-keys': () => <SshKeysPage />,
  orders: () => <OrdersPage />,
  checkout: () => <CheckoutPage />,
  rewards: () => <RewardsPage />,
  profile: () => <Navigate to={`${CONSOLE_BASE}/settings?section=account`} replace />,
  help: () => <HelpPage />,
}
import { ButtonLink, Card } from './ui/primitives'
import { EmptyState } from './ui/states'

function ConsoleNotFound() {
  return (
    <Card>
      <EmptyState
        icon={<Compass size={24} />}
        title="Page not found"
        body="This page doesn't exist in the Inferxe console."
        actions={<ButtonLink to={CONSOLE_BASE} variant="primary">Go to console</ButtonLink>}
      />
    </Card>
  )
}

export default function CustomerApp() {
  return (
    <WorkspaceProvider>
      <Routes>
        <Route element={<CustomerShell />}>
          <Route index element={<OverviewPage />} />
          {/* LLM catalog moved to the LLM portal */}
          <Route path="models" element={<Navigate to={LLM_PATHS.models} replace />} />
          {CONSOLE_SECTIONS.filter((s) => s.path !== '').map((section) => {
            const Page = IMPLEMENTED[section.id]
            return <Route key={section.id} path={section.path} element={Page ? <Page /> : <SectionPreview id={section.id} />} />
          })}
          <Route path="gpus/dedicated" element={<Navigate to={`${CONSOLE_BASE}/gpus`} replace />} />
          <Route path="dedicated-gpu" element={<Navigate to={`${CONSOLE_BASE}/gpus`} replace />} />
          <Route path="serverless-gpu" element={<Navigate to={`${CONSOLE_BASE}/gpus/serverless`} replace />} />
          <Route path="gpus/serverless/overview" element={<Navigate to={`${CONSOLE_BASE}/gpus/serverless`} replace />} />
          <Route path="faq" element={<HelpPage />} />
          <Route path="chatbot" element={<HelpPage />} />
          <Route path="workspace" element={<Navigate to={`${CONSOLE_BASE}/settings?section=workspace`} replace />} />
          <Route path="quotas" element={<Navigate to={`${CONSOLE_BASE}/settings?section=workspace`} replace />} />
          <Route path="*" element={<ConsoleNotFound />} />
        </Route>
      </Routes>
    </WorkspaceProvider>
  )
}
