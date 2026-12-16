import { AnimatePresence, MotionConfig, motion } from 'framer-motion'
import { lazy, Suspense, useCallback, useEffect, useRef } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate, type Location } from 'react-router-dom'
import { getSession, getPortalRole } from './lib/authStore'
import { AuthModal } from './components/auth/AuthModal'
import { Footer } from './components/layout/Footer'
import { Navbar } from './components/layout/Navbar'
import { Ambient, ScrollProgress } from './components/layout/Ambient'
import { CommandPalette } from './components/layout/CommandPalette'
import { isLlmPortalPath } from './features/llm/paths'
// Loaded after first paint: the assistant (and its avatar library) is not needed to render a page.
const GlobalBotCompanion = lazy(() =>
  import('./components/bot/GlobalBotCompanion').then((m) => ({ default: m.GlobalBotCompanion })),
)

const Home = lazy(() => import('./pages/Home'))
const Platform = lazy(() => import('./pages/Platform'))
const HowItWorks = lazy(() => import('./pages/HowItWorks'))
const Gpus = lazy(() => import('./pages/Gpus'))
const Solutions = lazy(() => import('./pages/Solutions'))
const Pricing = lazy(() => import('./pages/Pricing'))
const Security = lazy(() => import('./pages/Security'))
const Company = lazy(() => import('./pages/Company'))
const Contact = lazy(() => import('./pages/Contact'))
const Legal = lazy(() => import('./pages/Legal'))
const Developers = lazy(() => import('./pages/Developers'))
const Roadmap = lazy(() => import('./pages/Roadmap'))
const Docs = lazy(() => import('./pages/Docs'))
const NotFound = lazy(() => import('./pages/NotFound'))

// Dashboard pages — statically imported for instantaneous 0ms tab switching without suspension or skeleton flicker
// Admin/superadmin pages load on demand: they are not part of the public entry bundle.
const AddUser = lazy(() => import('./pages/dashboard/AddUser'))
const UsersList = lazy(() => import('./pages/dashboard/UsersList'))
const DashboardOverview = lazy(() => import('./pages/dashboard/DashboardOverview'))
const MarketplaceWorkspace = lazy(() => import('./pages/dashboard/MarketplaceWorkspace'))
const CustomerManagement = lazy(() => import('./pages/dashboard/CustomerManagement'))
const AdminKeyMonitoring = lazy(() => import('./pages/dashboard/AdminKeyMonitoring'))
const AdminNotificationsPage = lazy(() => import('./pages/dashboard/AdminNotificationsPage'))
const CustomerVerdeloWorkspace = lazy(() => import('./components/dashboard/CustomerVerdeloWorkspace'))
const CustomerApp = lazy(() => import('./features/customer/CustomerApp'))
// LLM portal (part 2): a portal of its own, loaded only when /llm is opened.
const LlmPortalApp = lazy(() => import('./features/llm/LlmPortalApp'))
const LlmGuard = lazy(() => import('./features/llm/LlmGuard').then((m) => ({ default: m.LlmGuard })))
const CustomerEntryRedirect = lazy(() => import('./features/customer/CustomerEntryRedirect'))
const LegacyWorkspaceRedirect = lazy(() => import('./features/customer/LegacyWorkspaceRedirect'))
const SuperadminOverview = lazy(() => import('./pages/dashboard/superadmin/SuperadminOverview'))
const AdminManagement = lazy(() => import('./pages/dashboard/superadmin/AdminManagement'))
const AuditLogs = lazy(() => import('./pages/dashboard/superadmin/AuditLogs'))
const InfrastructureTelemetry = lazy(() => import('./pages/dashboard/superadmin/InfrastructureTelemetry'))
const KeyManagement = lazy(() => import('./pages/dashboard/superadmin/KeyManagement'))
const SuperAdminOverview = lazy(() => import('./pages/dashboard/SuperAdminOverview'))
const AdminAccounts = lazy(() => import('./pages/dashboard/AdminAccounts'))
const AdminRoles = lazy(() => import('./pages/dashboard/AdminRoles'))
const AdminPermissions = lazy(() => import('./pages/dashboard/AdminPermissions'))
const AdminActivity = lazy(() => import('./pages/dashboard/AdminActivity'))
const AdminAudit = lazy(() => import('./pages/dashboard/AdminAudit'))
const SuperAdminFutureModule = lazy(() => import('./pages/dashboard/SuperAdminFutureModule'))
const GpuHealthDashboard = lazy(() => import('./pages/dashboard/GpuHealthDashboard'))
const LlmHealthDashboard = lazy(() => import('./pages/dashboard/LlmHealthDashboard'))
import { CustomerHeartbeat } from './components/dashboard/CustomerHeartbeat'
// Admin-only chrome: kept out of the public entry bundle (rendered inside the route Suspense boundary).
const AdminShell = lazy(() => import('./components/dashboard/AdminShell').then((m) => ({ default: m.AdminShell })))
const loadLogin = () => import('./pages/Login')
const Login = lazy(loadLogin)
import { AdminGuard } from './components/auth/AdminGuard'
import { SuperadminGuard } from './components/auth/SuperadminGuard'
import { CustomerGuard } from './components/auth/CustomerGuard'

function AdminOnlyGpuHealthRoute() {
  const session = getSession()
  if (getPortalRole(session?.user?.role) === 'superadmin') {
    return <Navigate to="/dashboard/super-admin" replace />
  }
  return <GpuHealthDashboard />
}

function AdminOnlyLlmHealthRoute() {
  const session = getSession()
  if (getPortalRole(session?.user?.role) === 'superadmin') {
    return <Navigate to="/dashboard/super-admin" replace />
  }
  return <LlmHealthDashboard />
}

/** Scroll to top on route change, or to the #hash target when present. */
function ScrollManager({ at }: { at?: Location }) {
  const current = useLocation()
  // `at` is the page actually on screen, so opening or closing the sign-in popup does not scroll it.
  const { pathname, hash } = at ?? current
  useEffect(() => {
    if (hash) {
      const id = decodeURIComponent(hash.slice(1))
      let tries = 0
      const tick = () => {
        const el = document.getElementById(id)
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        else if (tries++ < 20) window.setTimeout(tick, 80)
      }
      window.setTimeout(tick, 380)
    } else {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior })
    }
  }, [pathname, hash])
  return null
}

function PageFallback() {
  return (
    <div className="page-loading" aria-label="Loading">
      <span className="page-loading__spinner" />
    </div>
  )
}

export default function App() {
  const location = useLocation()
  const navigate = useNavigate()
  const isDashboard = location.pathname.startsWith('/dashboard')
  const isLlmPortal = isLlmPortalPath(location.pathname)
  // /login/callback: Cognito hosted-UI return URL (Login finishes the sign-in from ?code=); an alias of /login
  const isAuth = location.pathname === '/login' || location.pathname === '/login/callback' || location.pathname === '/signup' || location.pathname === '/forgot-password'

  // Sign-in, sign-up and reset open as a popup over the public page the visitor came from.
  // A direct visit, a refresh, or a redirect from a protected dashboard page has no such page, so it gets the full screen.
  const lastPublicPage = useRef<Location | null>(null)
  if (isDashboard || isLlmPortal) lastPublicPage.current = null
  else if (!isAuth) lastPublicPage.current = location
  const background = isAuth ? lastPublicPage.current : null
  const closeAuthModal = useCallback(() => {
    if (background) navigate(`${background.pathname}${background.search}${background.hash}`)
  }, [background, navigate])
  // Load the sign-in form in the background on public pages, so the popup opens with it already rendered.
  const onPublicPage = !isDashboard && !isLlmPortal && !isAuth
  useEffect(() => {
    if (!onPublicPage) return
    const id = window.setTimeout(() => void loadLogin(), 150)
    return () => window.clearTimeout(id)
  }, [onPublicPage])

  if (isLlmPortal) {
    return (
      <MotionConfig reducedMotion="user">
        <ScrollManager />
        <Suspense fallback={<PageFallback />}>
          <LlmGuard>
            <Routes location={location}>
              <Route path="/llm/*" element={<LlmPortalApp />} />
            </Routes>
          </LlmGuard>
        </Suspense>
        <Suspense fallback={null}>
          <GlobalBotCompanion />
        </Suspense>
      </MotionConfig>
    )
  }

  if (isDashboard) {
    return (
      <MotionConfig reducedMotion="user">
        <ScrollManager />
        <CommandPalette />
        <Suspense fallback={<PageFallback />}>
          <Routes location={location}>
            {/* ── Admin & Super Admin Portal Routes (Integrated inside persistent AdminShell) ── */}
            <Route
              element={
                <AdminGuard>
                  <AdminShell />
                </AdminGuard>
              }
            >
              {/* Super Admin Governance Modules (Strictly protected by SuperadminGuard inside persistent AdminShell) */}
              <Route element={<SuperadminGuard />}>
                <Route path="/dashboard/super-admin" element={<SuperAdminOverview />} />
                <Route path="/dashboard/super-admin/accounts" element={<AdminAccounts />} />
                <Route path="/dashboard/super-admin/roles" element={<AdminRoles />} />
                <Route path="/dashboard/super-admin/permissions" element={<AdminPermissions />} />
                <Route path="/dashboard/super-admin/activity" element={<AdminActivity />} />
                <Route path="/dashboard/super-admin/audit" element={<AdminAudit />} />
                <Route path="/dashboard/super-admin/:module" element={<SuperAdminFutureModule />} />
              </Route>

              {/* Superadmin direct routes (Protected by SuperadminGuard inside persistent AdminShell) */}
              <Route
                path="/dashboard/superadmin"
                element={
                  <SuperadminGuard>
                    <SuperadminOverview />
                  </SuperadminGuard>
                }
              />
              <Route
                path="/dashboard/superadmin/admins"
                element={
                  <SuperadminGuard>
                    <AdminManagement />
                  </SuperadminGuard>
                }
              />
              <Route
                path="/dashboard/superadmin/audit-logs"
                element={
                  <SuperadminGuard>
                    <AuditLogs />
                  </SuperadminGuard>
                }
              />
              <Route
                path="/dashboard/superadmin/telemetry"
                element={
                  <SuperadminGuard>
                    <InfrastructureTelemetry />
                  </SuperadminGuard>
                }
              />
              <Route
                path="/dashboard/superadmin/keys"
                element={
                  <SuperadminGuard>
                    <KeyManagement />
                  </SuperadminGuard>
                }
              />

              <Route path="/dashboard" element={<DashboardOverview />} />
              <Route path="/dashboard/notifications" element={<AdminNotificationsPage />} />
              <Route path="/dashboard/gpu-health" element={<AdminOnlyGpuHealthRoute />} />
              <Route path="/dashboard/llm-health" element={<AdminOnlyLlmHealthRoute />} />
              <Route path="/dashboard/customers" element={<CustomerManagement />} />
              <Route path="/dashboard/users" element={<UsersList />} />
              <Route path="/dashboard/users/add" element={<AddUser />} />
              <Route path="/dashboard/users/map" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/keys" element={<AdminKeyMonitoring />} />
              <Route path="/dashboard/provider" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/listings" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/capacity" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/workloads" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/analytics" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/earnings" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/profile" element={<MarketplaceWorkspace />} />
              <Route path="/dashboard/provider/integrations" element={<Navigate to="/dashboard/provider/listings" replace />} />
              <Route path="/dashboard/provider/*" element={<MarketplaceWorkspace />} />
            </Route>
            <Route
              path="/dashboard/customer"
              element={
                <CustomerGuard>
                  <CustomerEntryRedirect />
                </CustomerGuard>
              }
            />
            <Route
              path="/dashboard/customer/*"
              element={
                <CustomerGuard>
                  <CustomerEntryRedirect />
                </CustomerGuard>
              }
            />
            {/* Explicit, guarded legacy/rollback route: the previous Verdelo iframe dashboard, unchanged. Never a login destination. */}
            <Route
              path="/dashboard/legacy"
              element={
                <CustomerGuard>
                  <CustomerVerdeloWorkspace />
                </CustomerGuard>
              }
            />
            <Route
              path="/dashboard/legacy/*"
              element={
                <CustomerGuard>
                  <CustomerVerdeloWorkspace />
                </CustomerGuard>
              }
            />
            {/* Inferxe Console: the native customer dashboard. */}
            <Route
              path="/dashboard/app/*"
              element={
                <CustomerGuard>
                  <CustomerApp />
                </CustomerGuard>
              }
            />
            {/* Customer catch-all: old /dashboard/<page> workspace pages go to their native console equivalent. */}
            <Route
              path="/dashboard/*"
              element={
                <CustomerGuard>
                  <LegacyWorkspaceRedirect />
                </CustomerGuard>
              }
            />
          </Routes>
        </Suspense>
        <CustomerHeartbeat />
        <Suspense fallback={null}>
          <GlobalBotCompanion />
        </Suspense>
      </MotionConfig>
    )
  }

  if (isAuth && !background) {
    return (
      <MotionConfig reducedMotion="user">
        <ScrollManager />
        <Suspense fallback={<PageFallback />}>
          <Routes location={location}>
            <Route path="/login" element={<Login />} />
            <Route path="/login/callback" element={<Login />} />
            <Route path="/signup" element={<Login initialMode="signup" />} />
            <Route path="/forgot-password" element={<Login initialMode="forgot" />} />
          </Routes>
        </Suspense>
        <CustomerHeartbeat />
        <Suspense fallback={null}>
          <GlobalBotCompanion />
        </Suspense>
      </MotionConfig>
    )
  }

  const page = background ?? location

  return (
    <MotionConfig reducedMotion="user">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <Ambient />
      <ScrollProgress />
      <Navbar />
      <CommandPalette />
      <ScrollManager at={page} />
      <AnimatePresence
        mode="wait"
        initial={false}
        onExitComplete={() => {
          if (!page.hash) window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior })
        }}
      >
        <motion.main
          id="main"
          key={page.pathname}
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
        >
          <Suspense fallback={<PageFallback />}>
            <Routes location={page}>
              <Route path="/" element={<Home />} />
              <Route path="/platform" element={<Platform />} />
              <Route path="/how-it-works" element={<HowItWorks />} />
              <Route path="/gpus" element={<Gpus />} />
              <Route path="/solutions" element={<Solutions />} />
              <Route path="/pricing" element={<Pricing />} />
              <Route path="/security" element={<Security />} />
              <Route path="/company" element={<Company />} />
              <Route path="/company/:section" element={<Company />} />
              <Route path="/contact" element={<Contact />} />
              <Route path="/privacy" element={<Legal kind="privacy" />} />
              <Route path="/terms" element={<Legal kind="terms" />} />
              <Route path="/developers" element={<Developers />} />
              <Route path="/roadmap" element={<Roadmap />} />
              <Route path="/docs" element={<Docs />} />
              <Route path="/docs/:slug" element={<Docs />} />
              <Route path="/login" element={<Login />} />
              <Route path="/login/callback" element={<Login />} />
              <Route path="/signup" element={<Login initialMode="signup" />} />
              <Route path="/forgot-password" element={<Login initialMode="forgot" />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </motion.main>
      </AnimatePresence>
      <Footer />
      <AnimatePresence>
        {background && (
          <AuthModal key="auth-modal" onClose={closeAuthModal}>
            <Suspense fallback={<PageFallback />}>
              <Login
                modal
                initialMode={location.pathname === '/signup' ? 'signup' : location.pathname === '/forgot-password' ? 'forgot' : 'login'}
              />
            </Suspense>
          </AuthModal>
        )}
      </AnimatePresence>
      <CustomerHeartbeat />
        <Suspense fallback={null}>
          <GlobalBotCompanion />
        </Suspense>
    </MotionConfig>
  )
}
