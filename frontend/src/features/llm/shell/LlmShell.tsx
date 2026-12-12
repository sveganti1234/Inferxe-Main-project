import { useEffect, useState } from 'react'
import { Link, NavLink, Outlet } from 'react-router-dom'
import { ArrowLeft, LogOut, PanelLeft } from 'lucide-react'
import { Logo } from '../../../components/Logo'
import { getSession, performSignOut } from '../../../lib/authStore'
import { useConsoleTheme } from '../../customer/shell/useConsoleTheme'
import { LLM_NAV } from '../navigation'
import { LLM_PORTAL_PATH } from '../paths'
import { LlmTopbar } from './LlmTopbar'

/** The LLM portal frame: sidebar, topbar (search / theme / account) and page outlet. */
export function LlmShell() {
  const [session, setSession] = useState(() => getSession())
  const [collapsed, setCollapsed] = useState(false)
  const { theme, toggleTheme } = useConsoleTheme()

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

  return (
    <div className={`llm-app${collapsed ? ' is-collapsed' : ''}`} data-llm-theme={theme}>
      <div className="llm-frame">
        <aside className="llm-side" aria-label="LLM portal">
          <div className="llm-side__top">
            <Link to={LLM_PORTAL_PATH} className="llm-brand" aria-label="Inferxe LLM portal">
              <Logo />
              <span className="llm-brand__tag">LLM Portal</span>
            </Link>
            <button
              type="button"
              className="llm-side__toggle"
              onClick={() => setCollapsed((c) => !c)}
              aria-pressed={collapsed}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <PanelLeft aria-hidden />
            </button>
          </div>

          <nav className="llm-nav" aria-label="LLM portal pages">
            {LLM_NAV.map((group, i) => (
              <div key={i} className="llm-nav__group">
                {group.map(({ to, label, icon: Icon, end }) => (
                  <NavLink
                    key={to}
                    to={to}
                    end={end}
                    title={collapsed ? label : undefined}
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
            <Link to="/" className="llm-side__link">
              <ArrowLeft aria-hidden /> Back to Inferxe
            </Link>
            <button type="button" className="llm-side__link" onClick={() => void performSignOut('/')}>
              <LogOut aria-hidden /> Sign out
            </button>
          </div>
        </aside>

        <div className="llm-stage">
          <LlmTopbar
            displayName={name}
            email={email}
            initials={initials}
            theme={theme}
            onToggleTheme={toggleTheme}
            onToggleNav={() => setCollapsed((c) => !c)}
            navCollapsed={collapsed}
            onSignOut={() => void performSignOut('/')}
          />
          <div className="llm-scroll">
            <main className="llm-main" id="llm-main">
              <Outlet context={theme} />
            </main>
          </div>
        </div>
      </div>
    </div>
  )
}
