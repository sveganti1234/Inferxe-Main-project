import { useCallback, useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { ArrowLeft, LogOut, PanelLeft, X } from 'lucide-react'
import { Logo } from '../../../components/Logo'
import { decodeJwt, getSession, performSignOut } from '../../../lib/authStore'
import { useMediaQuery } from '../../../lib/hooks'
import { ConsoleSignalsContext, useConsoleSignals } from '../../customer/shell/useConsoleSignals'
import { useConsoleTheme } from '../../customer/shell/useConsoleTheme'
import { CustomerToastViewport } from '../../customer/ui/CustomerToast'
import { SidebarWalletCard } from '../../customer/ui/SidebarWalletCard'
import { LLM_NAV } from '../navigation'
import { LLM_PATHS, LLM_PORTAL_PATH } from '../paths'
import { LlmWishlistProvider } from '../data/LlmWishlistContext'
import { LlmTopbar } from './LlmTopbar'

const LLM_SIDEBAR_KEY = 'inferxe_llm_sidebar_collapsed'

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(LLM_SIDEBAR_KEY) === '1'
  } catch {
    return false
  }
}

/** The LLM portal frame: sidebar, topbar (search / theme / account) and page outlet. */
export function LlmShell() {
  const { pathname } = useLocation()
  const isMobile = useMediaQuery('(max-width: 860px)')
  const [session, setSession] = useState(() => getSession())
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [mobileOpen, setMobileOpen] = useState(false)
  const { theme, toggleTheme } = useConsoleTheme()
  const signals = useConsoleSignals('llm')

  const showCollapsed = collapsed && !isMobile

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem(LLM_SIDEBAR_KEY, next ? '1' : '0')
      } catch {
        // storage unavailable: preference lasts for this session only
      }
      return next
    })
  }, [])

  const handleToggleNav = useCallback(() => {
    if (isMobile) {
      setMobileOpen((prev) => !prev)
    } else {
      toggleCollapsed()
    }
  }, [isMobile, toggleCollapsed])

  useEffect(() => {
    setMobileOpen(false)
  }, [pathname])

  useEffect(() => {
    if (!isMobile && mobileOpen) setMobileOpen(false)
  }, [isMobile, mobileOpen])

  useEffect(() => {
    if (!mobileOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [mobileOpen])

  useEffect(() => {
    const refresh = () => setSession(getSession())
    window.addEventListener('inferxe_auth_change', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener('inferxe_auth_change', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  const name = session?.user.fullName || session?.user.email || 'Account'
  const email = session?.user.email || null
  const initials = name.charAt(0).toUpperCase()
  const sessionUserId = session?.user?.id || (session?.token ? String(decodeJwt(session.token)?.sub || '') : '') || null

  return (
    <ConsoleSignalsContext.Provider value={signals}>
    <div className={`llm-app${showCollapsed ? ' is-collapsed' : ''}${mobileOpen ? ' is-mobile-open' : ''}`} data-llm-theme={theme}>
      <div className="llm-frame">
        <aside
          className={`llm-side${mobileOpen ? ' is-open' : ''}`}
          aria-label="LLM portal"
          aria-hidden={isMobile && !mobileOpen ? true : undefined}
        >
          <div className="llm-side__top">
            <Link
              to={LLM_PORTAL_PATH}
              className="llm-brand"
              aria-label="Inferxe LLM portal"
              onClick={() => setMobileOpen(false)}
            >
              <Logo />
              <span className="llm-brand__tag">LLM Portal</span>
            </Link>
            <button
              type="button"
              className="llm-side__toggle"
              onClick={toggleCollapsed}
              aria-pressed={showCollapsed}
              aria-label={showCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={showCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <PanelLeft aria-hidden />
            </button>
            <button
              type="button"
              className="llm-side__close"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
            >
              <X size={18} aria-hidden />
            </button>
          </div>

          {!showCollapsed && <SidebarWalletCard onNavigate={() => setMobileOpen(false)} billingHref={LLM_PATHS.billing} addCreditsHref={`${LLM_PATHS.billing}?add=money`} />}

          <nav className="llm-nav" aria-label="LLM portal pages">
            {LLM_NAV.map((group, i) => (
              <div key={i} className="llm-nav__group">
                {group.map(({ to, label, icon: Icon, end }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    title={showCollapsed ? label : undefined}
                    aria-label={showCollapsed ? label : undefined}
                    onClick={() => setMobileOpen(false)}
                    className={({ isActive }) => `llm-nav__item${isActive ? ' is-active' : ''}`}
                  >
                    <Icon aria-hidden />
                    <span className="llm-nav__label">{label}</span>
                  </NavLink>
                ))}
              </div>
            ))}
          </nav>

          <div className="llm-side__foot">
            <div className="llm-account">
              <span className="llm-account__avatar" aria-hidden>
                {initials}
              </span>
              <span className="llm-account__text">
                <strong className="llm-account__name">{name}</strong>
                {email && <small>{email}</small>}
              </span>
            </div>
            <Link to="/" className="llm-side__link" onClick={() => setMobileOpen(false)}>
              <ArrowLeft aria-hidden /> <span className="llm-side__link-label">Back to Inferxe</span>
            </Link>
            <button type="button" className="llm-side__link" onClick={() => void performSignOut('/')}>
              <LogOut aria-hidden /> <span className="llm-side__link-label">Sign out</span>
            </button>
          </div>
        </aside>
        {isMobile && mobileOpen ? (
          <div className="llm-scrim" onClick={() => setMobileOpen(false)} aria-hidden="true" />
        ) : null}

        <LlmWishlistProvider key={sessionUserId ?? 'anonymous'} userId={sessionUserId}>
          <div className="llm-stage">
            <LlmTopbar
              displayName={name}
              email={email}
              initials={initials}
              unreadCount={signals.unreadCount}
              theme={theme}
              onToggleTheme={toggleTheme}
              onToggleNav={handleToggleNav}
              navCollapsed={isMobile ? !mobileOpen : showCollapsed}
              onSignOut={() => void performSignOut('/')}
            />
            <div className="llm-scroll">
              <main className="llm-main" id="llm-main">
                <Outlet context={theme} />
              </main>
            </div>
          </div>
        </LlmWishlistProvider>
      </div>
      <CustomerToastViewport userId={sessionUserId} portal="llm" />
    </div>
    </ConsoleSignalsContext.Provider>
  )
}
