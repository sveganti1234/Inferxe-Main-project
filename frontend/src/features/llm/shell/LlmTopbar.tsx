import { useEffect, useRef, useState, type RefObject } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { AnimatePresence, motion } from 'framer-motion'
import {
  Bell,
  BookOpen,
  ChevronRight,
  FlaskConical,
  Heart,
  LogOut,
  Menu,
  Moon,
  Plus,
  Search,
  Settings2,
  ShoppingBag,
  Sun,
} from 'lucide-react'
import type { ConsoleTheme } from '../../customer/shell/useConsoleTheme'
import { LLM_NAV } from '../navigation'
import { LLM_PATHS } from '../paths'
import { useLlmWishlist } from '../data/LlmWishlistContext'

const MENU_MOTION = {
  initial: { opacity: 0, scale: 0.96, y: -6 },
  animate: { opacity: 1, scale: 1, y: 0, transition: { duration: 0.18, ease: [0.22, 1, 0.36, 1] } },
  exit: { opacity: 0, scale: 0.97, y: -4, transition: { duration: 0.12, ease: [0.4, 0, 1, 1] } },
} as const

const GROUP_LABELS = ['Browse', 'Account'] as const

const QUICK_ACTIONS = [
  { to: LLM_PATHS.models, label: 'Browse models', hint: 'Open-weight catalog and GPU fit estimator', icon: ShoppingBag },
  { to: LLM_PATHS.playground, label: 'Open the playground', hint: 'Chat with Auto or a pinned model', icon: FlaskConical },
  { to: LLM_PATHS.settings, label: 'Open settings & account', hint: 'Profile, password and security', icon: Settings2 },
] as const

function useDismiss(open: boolean, close: () => void, ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, close, ref])
}

export function crumbForPath(pathname: string): { group: string; label: string } {
  if (pathname === LLM_PATHS.notifications || pathname.startsWith(`${LLM_PATHS.notifications}/`)) {
    return { group: 'Account', label: 'Notifications' }
  }
  for (let i = 0; i < LLM_NAV.length; i++) {
    const group = LLM_NAV[i]
    for (const item of group) {
      const match = item.end ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`)
      if (match) return { group: GROUP_LABELS[i] ?? 'LLM Portal', label: item.label }
    }
  }
  return { group: 'LLM Portal', label: 'Overview' }
}

export function LlmTopbar({
  displayName,
  email,
  initials,
  unreadCount = null,
  theme,
  onToggleTheme,
  onToggleNav,
  navCollapsed,
  onSignOut,
}: {
  displayName: string
  email: string | null
  initials: string
  unreadCount?: number | null
  theme: ConsoleTheme
  onToggleTheme: () => void
  onToggleNav: () => void
  navCollapsed: boolean
  onSignOut: () => void
}) {
  const { pathname } = useLocation()
  const { items } = useLlmWishlist()
  const crumb = crumbForPath(pathname)
  const [menuOpen, setMenuOpen] = useState(false)
  const [quickOpen, setQuickOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const quickRef = useRef<HTMLDivElement>(null)
  useDismiss(menuOpen, () => setMenuOpen(false), menuRef)
  useDismiss(quickOpen, () => setQuickOpen(false), quickRef)

  const openPalette = () => window.dispatchEvent(new Event('inferxe:palette'))
  const unreadLabel =
    unreadCount == null ? 'Notifications' : unreadCount === 0 ? 'Notifications, none unread' : `Notifications, ${unreadCount} unread`
  const themeLabel = theme === 'forest' ? 'Switch to the light theme' : 'Switch to the dark theme'

  return (
    <header className="llm-topbar">
      <button
        type="button"
        className="llm-iconbtn llm-topbar__menu"
        onClick={onToggleNav}
        aria-label={navCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        aria-pressed={navCollapsed}
      >
        <Menu size={18} />
      </button>

      <nav className="llm-crumbs" aria-label="Breadcrumb">
        <span>{crumb.group}</span>
        <ChevronRight size={14} aria-hidden="true" />
        <strong aria-current="page">{crumb.label}</strong>
      </nav>

      <div className="llm-topbar__spacer" />

      <button type="button" className="llm-search" onClick={openPalette} aria-label="Search Inferxe">
        <Search size={16} aria-hidden="true" />
        <span className="llm-search__text">Search models, pages…</span>
        <kbd className="llm-kbd">Ctrl K</kbd>
      </button>

      <Link
        to={LLM_PATHS.wishlist}
        className="llm-iconbtn llm-topbar__wishlist"
        aria-label={`Wishlist${items.length ? `, ${items.length} saved` : ''}`}
        data-tip={`Wishlist${items.length ? ` (${items.length})` : ''}`}
        title={`Wishlist${items.length ? ` (${items.length})` : ''}`}
      >
        <Heart size={18} />
        <span className="llm-topbar__wishlist-label">Wishlist</span>
        {items.length > 0 ? (
          <span className="cx-iconbtn__count" aria-hidden="true">{items.length > 99 ? '99+' : items.length}</span>
        ) : null}
      </Link>

      <div className="llm-quick" ref={quickRef}>
        <button
          type="button"
          className="llm-quickbtn"
          onClick={() => setQuickOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={quickOpen}
          aria-label="Quick actions"
        >
          <Plus size={18} strokeWidth={2.4} />
        </button>
        <AnimatePresence>
          {quickOpen ? (
            <motion.div key="quick" className="llm-menu llm-menu--quick" role="menu" aria-label="Quick actions" style={{ transformOrigin: 'top right' }} {...MENU_MOTION}>
              {QUICK_ACTIONS.map(({ to, label, hint, icon: Icon }) => (
                <Link key={to} to={to} className="llm-menu__item llm-menu__item--rich" role="menuitem" onClick={() => setQuickOpen(false)}>
                  <span className="llm-menu__icon" aria-hidden="true">
                    <Icon size={16} />
                  </span>
                  <span className="llm-menu__label">
                    <strong>{label}</strong>
                    <small>{hint}</small>
                  </span>
                </Link>
              ))}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>

      <span className="llm-topbar__divider" aria-hidden="true" />

      <button type="button" className="llm-iconbtn" onClick={onToggleTheme} aria-label={themeLabel}>
        {theme === 'forest' ? <Sun size={18} /> : <Moon size={18} />}
      </button>

      <Link to={LLM_PATHS.notifications} className="llm-iconbtn" aria-label={unreadLabel} data-tip={unreadLabel} title={unreadLabel}>
        <Bell size={18} />
        {typeof unreadCount === 'number' && unreadCount > 0 ? (
          <span className="cx-iconbtn__count" aria-hidden="true">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        ) : null}
      </Link>

      <div className="llm-account-menu" ref={menuRef}>
        <button
          type="button"
          className="llm-account-menu__trigger"
          onClick={() => setMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="Account menu"
        >
          <span className="llm-account-menu__avatar" aria-hidden="true">
            {initials}
          </span>
          <span className="llm-account-menu__name">{displayName}</span>
        </button>
        <AnimatePresence>
          {menuOpen ? (
            <motion.div key="account" className="llm-menu" role="menu" style={{ transformOrigin: 'top right' }} {...MENU_MOTION}>
              <div className="llm-menu__head">
                <span className="llm-account-menu__avatar" aria-hidden="true">
                  {initials}
                </span>
                <div className="llm-menu__who">
                  <strong>{displayName}</strong>
                  {email ? <span>{email}</span> : null}
                </div>
              </div>
              <Link to={LLM_PATHS.settings} className="llm-menu__item" role="menuitem" onClick={() => setMenuOpen(false)}>
                <Settings2 size={16} /> Settings
              </Link>
              <Link to="/developers" className="llm-menu__item" role="menuitem" onClick={() => setMenuOpen(false)}>
                <BookOpen size={16} /> Developer docs
              </Link>
              <button
                type="button"
                className="llm-menu__item"
                role="menuitem"
                onClick={() => {
                  onToggleTheme()
                  setMenuOpen(false)
                }}
              >
                {theme === 'forest' ? <Sun size={16} /> : <Moon size={16} />} {theme === 'forest' ? 'Light theme' : 'Dark theme'}
              </button>
              <button type="button" className="llm-menu__item llm-menu__item--danger" role="menuitem" onClick={onSignOut}>
                <LogOut size={16} /> Sign out
              </button>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </header>
  )
}
